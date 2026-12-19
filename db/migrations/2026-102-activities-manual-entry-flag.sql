-- =====================================================================
-- 2026-102: activities.is_manual_entry — a deliberate, write-time flag
-- distinguishing a genuine human-typed activity (the Lead Detail
-- "Notes" composer, or a free-text message typed at lead creation) from
-- every automated/system-generated activity row (SMS consent records,
-- reminder-sent notes, status-change system notes, sync logs, SignNow
-- auto-notes, etc.) — all of which ALSO use `type='note'` and
-- `source='manual'` (there is no 'system' value in that column's CHECK
-- constraint), so neither existing column can distinguish them.
--
-- ROOT CAUSE this closes (December 2026 production report): the Leads
-- Export "Closing Reason" column previously tried to infer "is this a
-- genuine human note" from whether `author` contains '@' — but that
-- heuristic has it backwards for this codebase's real data: a genuine
-- note typed via the Lead Detail composer is stored with `author` =
-- the rep's DISPLAY NAME (no '@' — see crm-frontend's ActivityComposer,
-- which sends `currentUser?.full_name`), while several AUTOMATED
-- note-writers (SMS consent, "Lead marked <status>") stamp `author`
-- with the real staff member's own EMAIL (`req.user.email`) who
-- happened to trigger that automated side effect. The old heuristic
-- therefore systematically EXCLUDED genuine human notes and INCLUDED
-- SMS-consent/status-change notes — exactly the two symptoms reported
-- ("Closing Reason is either empty or incorrectly populated with SMS
-- consent messages").
--
-- Default FALSE — every existing automated write path in this codebase
-- (unchanged, never touched) keeps producing `is_manual_entry = false`
-- rows with zero code changes required at those ~25 call sites. Only
-- the few genuine human-entry points explicitly set it TRUE at write
-- time (lib/leadsExport.js's header lists them) — never inferred,
-- never guessed from content.
--
-- Historical rows (written before this column existed) are backfilled
-- separately and conservatively by scripts/backfillManualNoteFlag.js
-- (report-first, --apply to write) — never by blind migration-time SQL
-- guessing. See that script's own header for the exact, exhaustive,
-- source-code-grounded classification it applies, and why a MISS always
-- fails toward "leave blank" (excluded) rather than toward repeating
-- this exact bug for old data.
--
-- Startup-safe: additive only, ADD COLUMN IF NOT EXISTS.
-- =====================================================================

ALTER TABLE activities ADD COLUMN IF NOT EXISTS is_manual_entry BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS activities_manual_note_idx
  ON activities (lead_id, created_at DESC)
  WHERE type = 'note' AND is_manual_entry = true;
