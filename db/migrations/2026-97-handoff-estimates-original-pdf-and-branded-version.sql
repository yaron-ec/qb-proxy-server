-- December 2026 follow-up to 2026-96 (the CRM's own branded estimate PDF):
-- preserve the ORIGINAL, raw QuickBooks-rendered PDF separately from the
-- new branded rendering, and track which rendering template version a
-- row's current stored PDF was generated under, so a one-time, automatic,
-- rate-limited backfill can regenerate every pre-existing 'ready' estimate
-- under the new branded template without ever re-running for an
-- already-branded row (idempotent, no infinite loop, no duplicate files).
--
-- pdf_original_storage_key: the R2/S3 key for the UNMODIFIED, original
-- QuickBooks PDF (never a public URL). Fetched and stored at most ONCE per
-- estimate, the first time either the original PDF sync (legacy) or the
-- branded-PDF sync (current) processes this row — never overwritten by a
-- later branded regeneration, so the original document is always
-- recoverable even after the branded version has been rendered/re-rendered
-- any number of times.
-- pdf_original_fetched_at: when the original was captured.
-- pdf_rendering_version: which branded-template version (see
-- lib/brandedEstimatePdf.js#BRANDED_PDF_VERSION) the row's current
-- pdf_storage_key PDF was rendered under. NULL/0 means either never
-- rendered, or rendered by the OLD, pre-branding code path (the raw
-- QuickBooks PDF stored verbatim) — both cases are backfill-eligible.
ALTER TABLE handoff_estimates ADD COLUMN IF NOT EXISTS pdf_original_storage_key TEXT;
ALTER TABLE handoff_estimates ADD COLUMN IF NOT EXISTS pdf_original_fetched_at TIMESTAMPTZ;
ALTER TABLE handoff_estimates ADD COLUMN IF NOT EXISTS pdf_rendering_version INTEGER;
