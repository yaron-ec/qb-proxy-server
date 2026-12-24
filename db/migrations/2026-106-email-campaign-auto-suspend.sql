-- Permanent campaign protection (December 2026) — automatic suspension
-- when a campaign's own real-time failure rate looks abnormal, so a bad
-- send (a stale/dirty list, a transport problem) can no longer run to
-- completion unattended the way the Dec 14 holiday campaign did. Reuses
-- the EXISTING 'failed' status value (already in email_campaigns'
-- status CHECK) rather than widening it — this additive column is just
-- enough to distinguish "a human cancelled this" from "the system
-- stopped this on its own" and say why, in the UI and in any later audit.
ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS failure_reason TEXT;
