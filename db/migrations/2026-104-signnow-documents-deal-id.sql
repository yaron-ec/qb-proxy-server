-- =====================================================================
-- 2026-104: signnow_documents.deal_id — per-project SignNow document
-- scoping (the "Send Completion Form" / Notice of Completion feature).
--
-- ROOT CAUSE FIXED: signnow_documents only ever had lead_id — correct
-- while every lead had at most one real contract (the sale HIC), but
-- broken the moment a second, genuinely per-PROJECT SignNow document
-- (the Notice of Completion, sent once a specific project/deal is
-- physically complete) exists for a customer with more than one deal.
-- Confirmed via code read:
--   - routes/signnow.js's POST /by-external/:externalRef/prepare already
--     accepted an optional `deal_id` in its request body (used only to
--     resolve deal.* CRM_SOURCES for field prefill) but never stored it,
--     and its own duplicate-prevention check
--     (`WHERE lead_id = $1 AND template_id = $2 AND status NOT IN (...)`)
--     had no deal awareness at all — a second project's Notice of
--     Completion would have been incorrectly rejected as a "duplicate"
--     of the first project's.
--   - routes/dealTimeline.js's `SELECT * FROM signnow_documents WHERE
--     lead_id = $1` (feeding the Deal Activity timeline's "Contract
--     Signed" event) would show every one of a lead's SignNow documents
--     on EVERY one of that lead's deal timelines, not just the one
--     actually belonging to that project.
--
-- Nullable and ON DELETE SET NULL, by design: every EXISTING document
-- (the sale contract, addenda, waivers — none of which this fix touches)
-- keeps deal_id = NULL, which routes/dealTimeline.js's updated query
-- (deal_id = $2 OR deal_id IS NULL) continues to surface exactly as
-- before — zero behavior change for any already-created document. Only
-- a NEW document created with an explicit deal_id (the Notice of
-- Completion workflow) gets real per-project scoping.
--
-- Startup-safe: additive only, ADD COLUMN IF NOT EXISTS + a plain index.
-- =====================================================================

ALTER TABLE signnow_documents
  ADD COLUMN IF NOT EXISTS deal_id UUID REFERENCES deals(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS signnow_documents_deal_idx ON signnow_documents (deal_id);
