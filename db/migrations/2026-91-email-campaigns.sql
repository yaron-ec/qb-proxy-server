-- Email Campaigns (December 2026) — a permanent, reusable bulk-email
-- campaign system (holiday greetings, birthdays, announcements, customer
-- appreciation, etc.), modeled directly on the proven
-- estimate_followup_sequences/steps architecture (atomic claim-based send
-- queue, versioned reusable templates, deterministic unsubscribe tokens,
-- permanent email-keyed suppression) rather than inventing a new pattern.
--
-- Scope boundary: this is a SEPARATE suppression/unsubscribe surface from
-- estimate_followup_suppressions (that one is specific to the estimate
-- follow-up sequence's own unsubscribe link) — conflating the two would
-- mean unsubscribing from one email type silently unsubscribes from an
-- unrelated one, which this codebase has never done for any two email
-- types (see SMS vs. estimate-followup's own independent suppression
-- tables for the same precedent).

-- ── Reusable template library ("Create and reuse email templates") ───────
CREATE TABLE IF NOT EXISTS email_campaign_templates (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL,
  category    TEXT, -- 'holiday' | 'birthday' | 'announcement' | 'appreciation' | 'other' — free text, not enforced
  subject     TEXT NOT NULL,
  body_html   TEXT NOT NULL,
  body_text   TEXT NOT NULL,
  preheader   TEXT,
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE OR REPLACE FUNCTION email_campaign_templates_touch_updated_at()
RETURNS TRIGGER AS $$ BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS email_campaign_templates_set_updated_at ON email_campaign_templates;
CREATE TRIGGER email_campaign_templates_set_updated_at BEFORE UPDATE ON email_campaign_templates
  FOR EACH ROW EXECUTE FUNCTION email_campaign_templates_touch_updated_at();

-- ── The campaign itself ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS email_campaigns (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                   TEXT NOT NULL,
  subject                TEXT NOT NULL,
  body_html              TEXT NOT NULL,
  body_text              TEXT NOT NULL,
  preheader              TEXT,
  source_template_id     UUID REFERENCES email_campaign_templates(id),
  recipient_filter       JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Manual per-recipient exclusions layered on top of recipient_filter —
  -- keyed by lead_id, applied at both list-build time and immediately
  -- before each send (never only one or the other).
  -- Approval is folded into the single "confirm send/schedule" action
  -- (approved_by/approved_at/approved_content_hash below are set AT THAT
  -- MOMENT, by whichever of the two campaign managers clicks confirm —
  -- "approval from either one of us is sufficient") rather than a separate
  -- standalone pre-approval status, since the spec's own "require explicit
  -- final confirmation before sending" describes the identical gesture.
  status                 TEXT NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft','scheduled','sending','completed','cancelled','failed')),
  scheduled_at           TIMESTAMPTZ, -- NULL = send immediately once confirmed
  approved_by            TEXT,
  approved_at            TIMESTAMPTZ,
  -- sha256 of (subject, body_html, recipient_filter, excluded lead ids) at
  -- the moment of approval — ANY later change to content or recipients
  -- must not match this hash, which is what forces renewed approval
  -- ("Changes to approved content or recipients must require renewed
  -- approval") without a second, separately-maintained "is this stale"
  -- boolean that could drift from the actual content.
  approved_content_hash  TEXT,
  created_by             TEXT NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sending_started_at     TIMESTAMPTZ,
  completed_at           TIMESTAMPTZ,
  cancelled_at           TIMESTAMPTZ,
  cancelled_by           TEXT,
  completion_notified_at TIMESTAMPTZ
);
CREATE OR REPLACE FUNCTION email_campaigns_touch_updated_at()
RETURNS TRIGGER AS $$ BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS email_campaigns_set_updated_at ON email_campaigns;
CREATE TRIGGER email_campaigns_set_updated_at BEFORE UPDATE ON email_campaigns
  FOR EACH ROW EXECUTE FUNCTION email_campaigns_touch_updated_at();
CREATE INDEX IF NOT EXISTS email_campaigns_status_idx ON email_campaigns (status);
-- Scheduler scan target: campaigns whose scheduled time has arrived.
CREATE INDEX IF NOT EXISTS email_campaigns_scheduled_idx ON email_campaigns (scheduled_at) WHERE status = 'scheduled';

-- ── One row per recipient per campaign — the actual send queue, a fixed
-- snapshot built once (and rebuildable while still a draft) so "display
-- the complete recipient list and exact count before sending" always shows
-- EXACTLY what will be sent, not a live-recomputed query that could shift
-- between review and send. ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS email_campaign_recipients (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id        UUID NOT NULL REFERENCES email_campaigns(id) ON DELETE CASCADE,
  lead_id            UUID NOT NULL REFERENCES leads(id),
  email              TEXT NOT NULL, -- normalized (trimmed, lowercased) snapshot at build time
  first_name         TEXT,
  status             TEXT NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued','processing','sent','delivered','failed','bounced','unsubscribed','skipped')),
  skip_reason        TEXT, -- 'invalid_email' | 'unsubscribed' | 'suppressed' | 'hard_bounce' | 'duplicate_email' | 'manually_excluded' | 'opted_out_of_reminders'
  excluded_manually  BOOLEAN NOT NULL DEFAULT FALSE,
  excluded_by        TEXT,
  excluded_at        TIMESTAMPTZ,
  attempts           INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  gmail_message_id   TEXT,
  idempotency_key    TEXT UNIQUE,
  -- No stored unsubscribe-token column: the token is a deterministic
  -- HMAC-SHA256 of this row's own id (lib/emailCampaignEngine.js), verified
  -- by recomputation from the id already carried in the unsubscribe URL —
  -- nothing to store or look up by hash.
  sent_at            TIMESTAMPTZ,
  delivered_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (campaign_id, lead_id)
);
CREATE OR REPLACE FUNCTION email_campaign_recipients_touch_updated_at()
RETURNS TRIGGER AS $$ BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS email_campaign_recipients_set_updated_at ON email_campaign_recipients;
CREATE TRIGGER email_campaign_recipients_set_updated_at BEFORE UPDATE ON email_campaign_recipients
  FOR EACH ROW EXECUTE FUNCTION email_campaign_recipients_touch_updated_at();
-- The send loop's own due-scan target: eligible, unclaimed recipients.
CREATE INDEX IF NOT EXISTS email_campaign_recipients_queued_idx
  ON email_campaign_recipients (campaign_id, status) WHERE status = 'queued' AND excluded_manually = FALSE;
CREATE INDEX IF NOT EXISTS email_campaign_recipients_email_idx ON email_campaign_recipients (lower(email));
CREATE INDEX IF NOT EXISTS email_campaign_recipients_campaign_idx ON email_campaign_recipients (campaign_id);

-- ── Permanent, email-keyed suppression — campaign-specific (see header
-- note above for why this is NOT shared with estimate_followup_suppressions
-- or any other feature's own unsubscribe surface). ────────────────────────
CREATE TABLE IF NOT EXISTS email_campaign_suppressions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email              TEXT NOT NULL,
  reason             TEXT NOT NULL CHECK (reason IN ('unsubscribe','hard_bounce','manual')),
  source_campaign_id UUID REFERENCES email_campaigns(id),
  note               TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS email_campaign_suppressions_email_idx ON email_campaign_suppressions (lower(email));

-- ── Daily send counter — this codebase has NEVER needed outbound-volume
-- pacing before (every prior email path sends at most one message per
-- logical event: a reminder, a reply notification). A bulk campaign is the
-- first caller that can plausibly approach Gmail API's documented ~2,000
-- recipients/24h per-sending-user limit, especially stacked on top of the
-- SAME account's existing transactional traffic (reminders, estimate
-- follow-ups, notifications) — this table lets the campaign send loop see
-- today's REAL total (campaign + everything else going through
-- lib/emailService.js) before deciding whether it's safe to send more.
CREATE TABLE IF NOT EXISTS email_daily_send_counts (
  send_date  DATE PRIMARY KEY,
  sent_count INTEGER NOT NULL DEFAULT 0
);
