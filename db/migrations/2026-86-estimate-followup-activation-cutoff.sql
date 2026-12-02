-- =====================================================================
-- 2026-86-estimate-followup-activation-cutoff.sql — durable
-- historical-estimate protection for the automated estimate follow-up
-- sequence (see lib/estimateFollowupActivationCutoff.js for the full
-- design rationale).
--
-- The activation cutoff + max-evidence-age CONFIGURATION itself lives in
-- the pre-existing app_settings key-value table (key =
-- 'estimate_followup_activation_cutoff') — no new table needed for that;
-- this migration only extends estimate_followup_sequences/_steps to
-- RECORD the outcome of that check on each actual enrollment:
--
--   - is_historical: true when the enrollment's verified sentAt predated
--     the operator-approved cutoff, or exceeded the configured max
--     evidence age, at the moment of enrollment. Set for BOTH automatic
--     enrollment attempts (which are blocked entirely when true — see
--     enroll()'s AUTO_METHODS guard) and manual enrollment (which is
--     ALLOWED when true, but only with the caller's explicit
--     acknowledgeHistorical:true).
--   - historical_reasons: the machine-readable reason code(s)
--     (lib/estimateFollowupActivationCutoff.js#classifyEnrollmentTiming's
--     own vocabulary) explaining why, for audit/display — never free text.
--
-- estimate_followup_steps.skipped_reason already exists (migration
-- 2026-70) and already allows any TEXT value — no schema change needed
-- there. A historical manual enrollment pre-marks any step whose computed
-- due_at already falls in the past as 'skipped' with
-- skipped_reason='skipped_historical_enrollment_backfill' AT INSERT TIME
-- (never 'pending' then immediately caught up) — this is the mechanism
-- that prevents an immediate catch-up flood caused by a historical sent
-- date; see enroll()'s own comment for the full rationale.
-- =====================================================================

ALTER TABLE estimate_followup_sequences
  ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS historical_reasons TEXT;
