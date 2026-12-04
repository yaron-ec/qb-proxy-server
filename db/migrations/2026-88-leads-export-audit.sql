-- =====================================================================
-- 2026-88-leads-export-audit.sql — "CRM — Final Estimate Follow-Up
-- Business Logic and Leads Export" business directive, Part B §18's
-- explicit audit requirement: "record an export audit event (user,
-- timestamp, filters, count, format, success/failure)".
--
-- Append-only, never read back by the export feature itself — purely an
-- audit trail an admin can query directly against this table (no UI was
-- requested for it). filters_json is the exact filter set the export was
-- run with (status/ownerId/source/projectType/dateFrom/dateTo/leadIds),
-- recorded verbatim for after-the-fact review of who exported what.
-- =====================================================================

CREATE TABLE IF NOT EXISTS leads_export_audit (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID,
  user_email      TEXT NOT NULL,
  format          TEXT NOT NULL CHECK (format IN ('csv', 'google_sheets')),
  filters_json    JSONB,
  row_count       INTEGER,
  success         BOOLEAN NOT NULL,
  error_message   TEXT,
  sheet_url       TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_leads_export_audit_user_created ON leads_export_audit (user_email, created_at DESC);
