-- =====================================================================
-- 2026-90-lead-closing-reasons.sql — a dedicated, durable "Closing Reason"
-- field, per the explicit business requirement that leaving Closing
-- Reason blank for every lead in the Leads Export does not fully satisfy
-- the requirement. Confirmed via exhaustive investigation (see lib/
-- leadsExport.js's own header and lib/leadClosingReasons.js's header)
-- that NO existing column or note anywhere in this codebase can be
-- reliably associated with a specific historical closing event as a true,
-- human-entered reason — the pre-existing "Lead marked <status>: ..."
-- activity note is an AUTOMATED system note, never a human reason, and no
-- existing note has any structural/timestamp guarantee of correlating to
-- a particular closing transition. Per the explicit instruction not to
-- invent, guess, or retroactively backfill historical records, this
-- migration creates NOTHING for past closings — it only gives FUTURE
-- closings (and the CURRENT one on an already-closed lead, if a rep
-- chooses to record it now) a real, structured place to live.
--
-- An INSERT-ONLY history table (never UPDATE/overwrite) — not columns on
-- `leads` — specifically so "preserve closing history when a lead is
-- reopened and subsequently closed again" falls out naturally: each
-- closing episode gets its own row, and reopening a lead never loses or
-- overwrites an earlier episode's reason. lib/leadsExport.js and the
-- Lead Detail UI both read only the MOST RECENT row at-or-after the
-- lead's current closing_date, so an older, now-superseded episode's
-- reason is never shown as if it applied to the current one.
--
-- Purely additive: no existing column, constraint, or write path is
-- touched. Writing a closing reason is always OPTIONAL — every existing
-- status-transition call site, automated workflow, import, and
-- integration that sets leads.status continues to work completely
-- unchanged whether or not a reason is ever provided.
-- =====================================================================

CREATE TABLE IF NOT EXISTS lead_closing_reasons (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id        UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  closing_status TEXT NOT NULL,
  reason         TEXT NOT NULL,
  author         TEXT,
  recorded_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_lead_closing_reasons_lead_id
  ON lead_closing_reasons (lead_id, recorded_at DESC);
