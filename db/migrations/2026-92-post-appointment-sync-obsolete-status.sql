-- =====================================================================
-- 2026-92-post-appointment-sync-obsolete-status.sql — additive fix for the
-- December 2026 "Saleem Sheriff" production report: rescheduling an
-- appointment left its post_appointment_estimate_syncs row (2026-72)
-- silently retrying forever against the OLD, now-superseded appointment
-- time — the Lead Detail page showed "QuickBooks check failed — will
-- retry" / a "Next check" date computed from an appointment that no
-- longer represents the lead's real upcoming visit.
--
-- Root cause: the row is keyed by appointment_id (UNIQUE), and nothing
-- ever re-examined that appointment's OWN status once it stopped being
-- 'scheduled'/'confirmed'/'completed' (i.e. once it was rescheduled to a
-- NEW appointment row, or cancelled outright). lib/booking/bookingService.js
-- now marks any pending/processing row for the OLD appointment_id
-- 'canceled_obsolete' the moment a reschedule or cancellation happens — the
-- NEW appointment (if any) gets its own, fresh row automatically once it
-- becomes eligible (lib/postAppointmentEstimateSync.js#enqueueEligibleAppointments),
-- exactly like any other appointment. This migration only widens the
-- status vocabulary so that marking can be stored; it changes no existing
-- row's value.
--
-- 'canceled_obsolete' is a NEW terminal status, added alongside the
-- existing 'completed'/'stopped'/'expired' — distinct from all three,
-- since this row was never resolved on its own merits, it was invalidated
-- by an external event (the appointment it tracked no longer exists in
-- that form). stopped_reason records which ('appointment_rescheduled' |
-- 'appointment_cancelled') for the Lead Detail page and the one-time
-- backfill script (scripts/auditObsoletePostAppointmentSyncs.js) to show.
-- =====================================================================

ALTER TABLE post_appointment_estimate_syncs
DROP CONSTRAINT IF EXISTS post_appointment_estimate_syncs_status_check;

ALTER TABLE post_appointment_estimate_syncs
ADD CONSTRAINT post_appointment_estimate_syncs_status_check
CHECK (status IN ('pending', 'processing', 'completed', 'stopped', 'expired', 'canceled_obsolete'));
