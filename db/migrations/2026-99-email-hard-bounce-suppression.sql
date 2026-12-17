-- ============================================================================
-- Email hard-bounce suppression (December 2026)
--
-- Production incident: the Dec 14, 2026 holiday email campaign (migration
-- 2026-91/2026-95) produced dozens of real, permanent "address not found"
-- bounces (confirmed against the real Gmail Delivery Status Notification
-- (Failure) messages, not guessed) — none of which were ever recorded
-- anywhere in this database. Two pre-existing suppression tables already
-- existed (email_campaign_suppressions, estimate_followup_suppressions),
-- but BOTH are feature-scoped — a hard bounce recorded in one never
-- protected the other, and NEITHER protected appointment reminders, the
-- Sold welcome email, or any other automated send at all, since those
-- paths never consulted either table.
--
-- This migration adds the ONE universal, cross-feature suppression table —
-- email_hard_bounces — checked directly inside lib/emailService.js#send(),
-- the single canonical Gmail-send path every email in this codebase already
-- goes through (campaigns, estimate follow-ups, appointment/phone/task
-- reminders, the Sold welcome email, staff notifications, everything).
-- Suppressing it there means every current and future caller is protected
-- automatically, with no per-feature wiring and no way for a new feature to
-- accidentally skip the check.
--
-- Deliberately does NOT replace or merge with email_campaign_suppressions /
-- estimate_followup_suppressions — "unsubscribed from marketing emails" and
-- "this address is permanently undeliverable" are different facts (the
-- former is a preference, scoped to campaigns by design; the latter means
-- NOTHING should ever be sent, to ANY address, for ANY reason). A hard
-- bounce recorded here is additive on top of those, not instead of them.
--
-- A hard bounce is a terminal, non-retried state — a TEMPORARY delivery
-- problem (Gmail's own "Delivery Status Notification (Delay)" — mailbox
-- congestion, a greylisting delay, a transient MX issue) must NEVER be
-- recorded here; only a genuine permanent SMTP failure (5xx "Address not
-- found" / domain does not exist) qualifies. See lib/emailSuppression.js
-- for the one function (recordHardBounce) that writes this table.
-- ============================================================================

CREATE TABLE IF NOT EXISTS email_hard_bounces (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email          TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
  reason         TEXT NOT NULL DEFAULT 'hard_bounce',
  bounce_detail  TEXT,          -- truncated raw SMTP response, for admin review — never logged as a reason to doubt the classification itself
  source         TEXT,          -- e.g. 'holiday_campaign_2026-12-14', free text, for audit trail only
  lead_id        UUID REFERENCES leads(id) ON DELETE SET NULL, -- best-effort link at detection time; NEVER the authoritative suppression key (email is) — a lead can be renamed/merged/deleted without weakening the block
  detected_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at    TIMESTAMPTZ,
  resolved_by    TEXT,
  resolved_note  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One row per address, ever — re-detecting an already-active bounce updates
-- the existing row in place (lib/emailSuppression.js's ON CONFLICT) rather
-- than creating a second row; a RESOLVED row can be reactivated the same
-- way if the address bounces again after an administrator thought it was
-- fixed.
CREATE UNIQUE INDEX IF NOT EXISTS email_hard_bounces_email_idx ON email_hard_bounces (lower(email));
CREATE INDEX IF NOT EXISTS email_hard_bounces_status_idx ON email_hard_bounces (status);
CREATE INDEX IF NOT EXISTS email_hard_bounces_lead_idx ON email_hard_bounces (lead_id);

-- ── Lead-level display flags — denormalized from email_hard_bounces purely
-- for the CRM UI's "clear warning on the lead profile" requirement and for
-- cheap list-page rendering (no join needed to show the badge). The REAL
-- suppression gate is always email_hard_bounces by normalized email, never
-- these columns alone — a lead whose email changes, or a second lead that
-- happens to share the same bounced address, is still correctly blocked
-- even if this specific row's flag is somehow stale. ──────────────────────
ALTER TABLE leads ADD COLUMN IF NOT EXISTS email_invalid BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS email_invalid_reason TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS email_invalid_detail TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS email_invalid_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS leads_email_invalid_idx ON leads (email_invalid) WHERE email_invalid = true;

-- ── Widen email_send_claims' status enum to add a new terminal outcome:
-- a send that was never even attempted because the recipient is suppressed.
-- Distinct from 'failed' (a REAL Gmail attempt that failed, which some
-- callers interpret as retryable) — 'suppressed' must never be retried,
-- ever, and must never trigger failure alerting the way a genuine 'failed'
-- claim might. Additive only — every existing status value is preserved,
-- so no existing row or caller is affected. ────────────────────────────────
ALTER TABLE email_send_claims DROP CONSTRAINT IF EXISTS email_send_claims_status_check;
ALTER TABLE email_send_claims ADD CONSTRAINT email_send_claims_status_check
  CHECK (status IN ('processing', 'sent', 'failed', 'suppressed'));
