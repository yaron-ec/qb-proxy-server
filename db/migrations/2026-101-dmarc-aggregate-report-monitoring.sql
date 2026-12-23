-- Company-wide email deliverability: DMARC aggregate report ingestion.
--
-- _dmarc.ecconstructiongroup.com already publishes
-- "v=DMARC1; p=none; rua=mailto:yaron@ecconstructiongroup.com" (confirmed
-- live via DNS, December 2026) — meaning every major receiving mail
-- provider (Gmail, Yahoo, Microsoft, etc.) ALREADY emails a daily XML
-- aggregate report to that mailbox summarizing, for every message that
-- claimed to be "From: ...@ecconstructiongroup.com" anywhere on the
-- internet, whether it passed SPF/DKIM and from which source IP. This is
-- genuine, free, zero-setup, company-wide (every sender, not just one
-- mailbox) deliverability/spoofing evidence that was arriving unread.
--
-- lib/dmarcReportMonitor.js polls the SAME yaron@ mailbox (same
-- gmail.readonly scope already granted, same checkpointed history.list
-- pattern as lib/emailBounceDetection.js / lib/estimateFollowupReplyDetection.js)
-- for these report emails, extracts the ZIP/GZIP-compressed XML
-- attachment, and stores one row per <record> block (one row per
-- distinct sending source IP within one report) — never a transformed/
-- summarized value, so the raw evidence is always re-inspectable.
CREATE TABLE IF NOT EXISTS dmarc_report_gmail_checkpoint (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mailbox                TEXT NOT NULL UNIQUE,
  history_id             TEXT,
  status                 TEXT NOT NULL DEFAULT 'unhealthy'
                           CHECK (status IN ('healthy', 'degraded', 'unhealthy')),
  consecutive_failures   INTEGER NOT NULL DEFAULT 0,
  last_checked_at        TIMESTAMPTZ,
  last_success_at        TIMESTAMPTZ,
  last_error             TEXT,
  reports_processed_total BIGINT NOT NULL DEFAULT 0,
  records_processed_total BIGINT NOT NULL DEFAULT 0,
  reports_unparsed_total BIGINT NOT NULL DEFAULT 0,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION dmarc_report_gmail_checkpoint_touch_updated_at()
RETURNS TRIGGER AS $$ BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS dmarc_report_gmail_checkpoint_touch_updated_at ON dmarc_report_gmail_checkpoint;
CREATE TRIGGER dmarc_report_gmail_checkpoint_touch_updated_at
  BEFORE UPDATE ON dmarc_report_gmail_checkpoint
  FOR EACH ROW EXECUTE FUNCTION dmarc_report_gmail_checkpoint_touch_updated_at();

-- One row per <record> block per ingested report — the raw, unmodified
-- evidence. report_id + source_ip + header_from is the natural dedup key
-- (a redelivered/duplicate report email must never double-count).
CREATE TABLE IF NOT EXISTS dmarc_aggregate_records (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gmail_message_id  TEXT NOT NULL,
  report_org        TEXT,
  report_id         TEXT,
  date_range_begin  TIMESTAMPTZ,
  date_range_end    TIMESTAMPTZ,
  source_ip         TEXT,
  message_count     INTEGER NOT NULL DEFAULT 0,
  disposition       TEXT,
  dkim_result       TEXT,
  spf_result        TEXT,
  header_from       TEXT,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (report_id, source_ip, header_from, dkim_result, spf_result)
);

CREATE INDEX IF NOT EXISTS idx_dmarc_aggregate_records_received_at ON dmarc_aggregate_records (received_at);
CREATE INDEX IF NOT EXISTS idx_dmarc_aggregate_records_source_ip ON dmarc_aggregate_records (source_ip);

-- A report email whose attachment could not be reliably decompressed/
-- parsed is NEVER silently dropped — recorded here for manual review,
-- mirroring email_bounce_unparsed's established "never guess on
-- ambiguity" convention.
CREATE TABLE IF NOT EXISTS dmarc_report_unparsed (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  gmail_message_id  TEXT NOT NULL UNIQUE,
  subject           TEXT,
  reason            TEXT,
  received_at       TIMESTAMPTZ,
  reviewed          BOOLEAN NOT NULL DEFAULT false,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
