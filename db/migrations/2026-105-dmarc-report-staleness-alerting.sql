-- =====================================================================
-- 2026-105: distinguish "polling succeeded" from "a report was actually
-- ingested," and alert staff on either kind of failure.
--
-- PRODUCTION GAP FOUND (December 2026, live audit): the checkpoint row
-- for dmarc_report_gmail_checkpoint reported status='healthy' with a
-- last_success_at only minutes old, and reports_processed_total=0 —
-- every poll was succeeding (the Gmail History API call itself worked),
-- but zero DMARC reports had been found since the checkpoint's own
-- bootstrap on Dec 23. The prior design conflated the two: a poll that
-- successfully finds NOTHING NEW looks identical, in the old status
-- computation, to a poll that is actually catching a steady stream of
-- real reports. Real DMARC reports had arrived daily from Nov 26 through
-- Dec 20 (confirmed live, in Gmail), then stopped — the old design had no
-- way to distinguish "the monitor is broken" from "nothing has arrived in
-- a while," and never alerted anyone either way.
--
-- last_report_received_at is set ONLY when pollForDmarcReports actually
-- ingests at least one report (reports_processed_total advances) — never
-- merely when a poll attempt succeeds (that's what last_success_at
-- already means). The two alerted_at columns are per-condition,
-- reset-on-recovery dedup markers (mirrors this codebase's own
-- established "alert once per episode, not once per tick" convention —
-- see lib/monitoring/crashLoopDetector.js) so a sustained polling failure
-- or a sustained reports-have-stopped-arriving condition each generate
-- exactly one staff email, not one per 15-minute tick.
--
-- Startup-safe: ALTER TABLE ... ADD COLUMN IF NOT EXISTS only, no data
-- rewrite, no lock contention risk.
-- =====================================================================

ALTER TABLE dmarc_report_gmail_checkpoint
  ADD COLUMN IF NOT EXISTS last_report_received_at TIMESTAMPTZ;

ALTER TABLE dmarc_report_gmail_checkpoint
  ADD COLUMN IF NOT EXISTS poll_failure_alerted_at TIMESTAMPTZ;

ALTER TABLE dmarc_report_gmail_checkpoint
  ADD COLUMN IF NOT EXISTS report_staleness_alerted_at TIMESTAMPTZ;
