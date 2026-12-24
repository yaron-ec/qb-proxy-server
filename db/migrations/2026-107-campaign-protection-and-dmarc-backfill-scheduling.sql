-- Strengthened campaign protection (December 2026, round 2) — the first
-- circuit breaker (migration 2026-106) used a single 30% generic-failure
-- threshold. The business's own reference point — the Dec 14 holiday
-- campaign's ~26% confirmed permanent-bounce rate — would NOT have been
-- caught by that threshold, so this adds a SEPARATE, much tighter,
-- hard-bounce-specific pair of thresholds (2% warn+throttle, 5% suspend),
-- async (post-acceptance) bounce association back to the originating
-- campaign, dynamic throttling, and an explicit, human-reviewed resume
-- path for a suspended campaign.
ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS last_batch_sent_at TIMESTAMPTZ;
ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS throttle_multiplier INTEGER NOT NULL DEFAULT 1;
ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS resumed_by TEXT;
ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS resumed_at TIMESTAMPTZ;
ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS resume_review_note TEXT;

-- Lets an async (post-acceptance) bounce be timestamped distinctly from
-- the generic updated_at trigger, and lets the breaker tell "we already
-- knew this address was bad before we tried it" (skip_reason='hard_bounce',
-- unchanged) apart from "Gmail accepted this send and it bounced later"
-- (status='bounced', new write path) without guessing from timestamps alone.
ALTER TABLE email_campaign_recipients ADD COLUMN IF NOT EXISTS bounce_detected_at TIMESTAMPTZ;

-- DMARC historical backfill self-scheduling (closes "requires my
-- intervention" from the December 2026 round-1 fix — Gmail's own
-- per-user API quota means a single backfill pass can't always finish in
-- one attempt; this lets the system retry itself, with real backoff, on
-- its own schedule, until it genuinely can't make further progress).
ALTER TABLE dmarc_report_gmail_checkpoint ADD COLUMN IF NOT EXISTS backfill_complete BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dmarc_report_gmail_checkpoint ADD COLUMN IF NOT EXISTS backfill_last_attempted_at TIMESTAMPTZ;
ALTER TABLE dmarc_report_gmail_checkpoint ADD COLUMN IF NOT EXISTS backfill_attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dmarc_report_gmail_checkpoint ADD COLUMN IF NOT EXISTS backfill_last_result JSONB;
