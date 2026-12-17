-- Automatic async Gmail bounce detection — durable checkpoint.
--
-- A pre-send suppression gate (migration 2026-99) alone only ever blocks
-- an address that has ALREADY been recorded as a confirmed hard bounce —
-- it does nothing to discover a NEW bounce on its own. A real bounce
-- notification (a "Delivery Status Notification (Failure)" from
-- mailer-daemon@googlemail.com) arrives asynchronously, well after the
-- original send already succeeded from Gmail's own point of view — and
-- live production evidence confirmed these land in TRASH, not INBOX (an
-- existing Gmail filter auto-trashes automated mail), so
-- lib/estimateFollowupReplyDetection.js's own INBOX-only history.list
-- poll would never see them even if reused as-is.
--
-- lib/emailBounceDetection.js polls the WHOLE mailbox (no labelId filter)
-- via the exact same checkpointed users.history.list pattern
-- estimateFollowupReplyDetection.js already proved safe in production —
-- one row per mailbox, advanced only after a page is fully processed, so
-- a worker restart/outage resumes from the last confirmed point rather
-- than re-scanning or silently skipping.
CREATE TABLE IF NOT EXISTS email_bounce_gmail_checkpoint (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox                TEXT NOT NULL UNIQUE,
  history_id             TEXT,
  status                 TEXT NOT NULL DEFAULT 'unhealthy'
                           CHECK (status IN ('healthy', 'degraded', 'unhealthy')),
  consecutive_failures   INTEGER NOT NULL DEFAULT 0,
  last_checked_at        TIMESTAMPTZ,
  last_success_at        TIMESTAMPTZ,
  last_error             TEXT,
  -- Running, cumulative observability counters (System Health display
  -- only — never used for any suppression/send decision).
  bounces_seen_total     BIGINT NOT NULL DEFAULT 0,
  bounces_processed_total BIGINT NOT NULL DEFAULT 0,
  bounces_unparsed_total BIGINT NOT NULL DEFAULT 0,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION email_bounce_gmail_checkpoint_touch_updated_at()
RETURNS TRIGGER AS $$ BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS email_bounce_gmail_checkpoint_touch_updated_at ON email_bounce_gmail_checkpoint;
CREATE TRIGGER email_bounce_gmail_checkpoint_touch_updated_at
  BEFORE UPDATE ON email_bounce_gmail_checkpoint
  FOR EACH ROW EXECUTE FUNCTION email_bounce_gmail_checkpoint_touch_updated_at();

-- A bounce whose failed-recipient address could not be reliably extracted
-- from its body text is NEVER guessed or silently dropped — it is recorded
-- here for manual review, mirroring estimate_followup_ambiguous_replies'
-- established "never guess on ambiguity" convention.
CREATE TABLE IF NOT EXISTS email_bounce_unparsed (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gmail_message_id  TEXT NOT NULL UNIQUE,
  gmail_thread_id   TEXT,
  subject           TEXT,
  snippet           TEXT,
  received_at       TIMESTAMPTZ,
  reviewed          BOOLEAN NOT NULL DEFAULT false,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
