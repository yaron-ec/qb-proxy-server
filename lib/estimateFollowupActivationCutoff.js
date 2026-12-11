/* eslint-disable no-undef */
/**
 * estimateFollowupActivationCutoff — durable historical-estimate
 * protection for the automated estimate follow-up sequence.
 *
 * Problem this closes: lib/estimateFollowupEngine.js#runAutoEnrollmentScan
 * (and lib/postAppointmentEstimateSync.js's own automatic enrollment call)
 * previously enrolled ANY Pending estimate the instant QuickBooks reported
 * EmailStatus='EmailSent' for it, with no bound on how old that estimate
 * — or its verified-sent evidence — actually was. A delayed QuickBooks
 * sync, a backlog estimate whose EmailSent status is only now observed,
 * or a historical record touched by an unrelated data correction could
 * all silently auto-enroll a customer who was never meant to receive this
 * brand-new automated sequence.
 *
 * Two independent, persisted (app_settings key-value, survives every
 * deploy/restart/dry-run toggle) safeguards:
 *
 *   1. ACTIVATION CUTOFF — an explicit, operator-approved timestamp
 *      (`cutoffAt`). Automatic enrollment is only permitted for an
 *      estimate whose VERIFIED send evidence (never creation/import/sync/
 *      modification timestamps — see lib/estimateSentDetection.js, which
 *      this module never overrides) is on or after this instant. Until an
 *      operator explicitly sets one, NOTHING may auto-enroll — this is the
 *      literal meaning of "explicitly approved."
 *
 *   2. MAX EVIDENCE AGE — `maxAgeDays` (default DEFAULT_MAX_AGE_DAYS = 14).
 *      Even an estimate sent after the cutoff is excluded from automatic
 *      enrollment once its verified-sent evidence is older than this many
 *      days relative to the moment it's evaluated — this is what catches
 *      a DELAYED QuickBooks sync surfacing genuinely old evidence long
 *      after the fact, independent of the cutoff timestamp itself.
 *
 * "Historical" (classifyEnrollmentTiming's `isHistorical`) is broader than
 * "ineligible for the automatic scan" — it also governs MANUAL enrollment:
 * lib/estimateFollowupEngine.js#enroll() requires an explicit
 * `acknowledgeHistorical: true` before enrolling a historical estimate
 * through a human-triggered method, and skips (rather than sends) any
 * step whose computed due date already falls in the past at enrollment
 * time — see that function's own header for why ("never an immediate
 * catch-up flood caused by a historical sent date").
 *
 * Fails CLOSED by design (no cutoff configured -> nothing is autoEligible)
 * — the opposite of this codebase's usual "fail open on a config read
 * error" convention for optional, best-effort subsystems, because the
 * cost of a wrongly-withheld automatic enrollment (a human can always
 * manually enroll) is far lower than the cost of a wrongly-sent customer
 * email. A genuine app_settings READ failure, however, still fails
 * closed the same way (propagates, rather than silently defaulting to
 * "eligible") — callers (runAutoEnrollmentScan, enroll()) must not treat
 * a thrown error from this module as "cutoff satisfied."
 */
'use strict';

const db = require('../db/client');
const { pacificToUtcMs } = require('./reminderTime');

const KEY = 'estimate_followup_activation_cutoff';
const DEFAULT_MAX_AGE_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Reads the persisted cutoff configuration. Returns
 * { cutoffAt: ISOString|null, maxAgeDays: number, setBy: string|null, setAt: ISOString|null }
 * — `cutoffAt: null` means no cutoff has ever been explicitly approved;
 * `maxAgeDays` always has a real value (DEFAULT_MAX_AGE_DAYS when unset).
 */
async function getActivationCutoff() {
  const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = $1`, [KEY]);
  const v = rows[0] && rows[0].value;
  const maxAgeDays = v && Number.isFinite(Number(v.maxAgeDays)) && Number(v.maxAgeDays) > 0 ? Number(v.maxAgeDays) : DEFAULT_MAX_AGE_DAYS;
  if (!v || !v.cutoffAt) {
    return { cutoffAt: null, maxAgeDays, setBy: (v && v.setBy) || null, setAt: (v && v.setAt) || null };
  }
  return { cutoffAt: v.cutoffAt, maxAgeDays, setBy: v.setBy || null, setAt: v.setAt || null };
}

/**
 * Persists an explicitly-approved activation cutoff. `setBy` is required —
 * this is a deliberate, attributable operator action, not a default.
 *
 * Accepts EITHER `cutoffDate`+`cutoffTime` (the business's own wall-clock
 * Pacific date/time, e.g. "2026-12-11"/"09:05" — PREFERRED, converted
 * DST-safely via the same lib/reminderTime.js#pacificToUtcMs every other
 * Pacific-wall-clock input in this codebase already uses, e.g. the Email
 * Campaign scheduler) OR a raw `cutoffAt` ISO instant (kept for backward
 * compatibility with any existing script/API caller that already computes
 * its own UTC instant).
 *
 * December 2026 production incident: the CRM's own admin control only ever
 * collected a bare calendar date (no time) and built `cutoffAt` as literal
 * UTC MIDNIGHT of that date — "December 11" silently stored as 2026-12-11
 * 00:00 UTC, which is 4:00 PM PACIFIC on December 10 (the business's own
 * timezone, UTC-8 in December) — a ~17-hour-earlier cutoff than the admin
 * who typed "December 11, 9:05 AM Pacific" actually intended, and (via the
 * display's own un-timezoned `toLocaleDateString()`) rendered back as
 * "December 10" to a Pacific-timezone viewer. Fixed at the source: a
 * cutoff is now always computed from the business's own wall-clock Pacific
 * time, never literal-UTC-midnight-of-a-bare-date — the exact same
 * DATE-ONLY-FIELD-VS-REAL-INSTANT bug class this codebase already
 * documents and fixes for `sold_date`/`dateOnlyLiteral`/`fmtBusinessDate`.
 * A caller may omit `maxAgeDays` to keep/accept DEFAULT_MAX_AGE_DAYS.
 */
async function setActivationCutoff({ cutoffAt, cutoffDate, cutoffTime, maxAgeDays, setBy }) {
  if (!setBy) throw new Error('setBy is required — the activation cutoff must be attributable to a real authorized user');

  let cutoffMs;
  if (cutoffDate) {
    try {
      cutoffMs = pacificToUtcMs(cutoffDate, cutoffTime || '00:00');
    } catch (_e) {
      throw new Error('cutoffDate/cutoffTime could not be parsed');
    }
  } else {
    cutoffMs = new Date(cutoffAt).getTime();
  }
  if (!Number.isFinite(cutoffMs)) throw new Error('cutoffAt must be a valid timestamp');

  const resolvedMaxAgeDays = maxAgeDays == null ? DEFAULT_MAX_AGE_DAYS : Number(maxAgeDays);
  if (!Number.isFinite(resolvedMaxAgeDays) || resolvedMaxAgeDays <= 0) {
    throw new Error('maxAgeDays must be a positive number of days');
  }

  const value = {
    cutoffAt: new Date(cutoffMs).toISOString(),
    maxAgeDays: resolvedMaxAgeDays,
    setBy,
    setAt: new Date().toISOString(),
  };
  await db.query(
    `INSERT INTO app_settings (key, value, type) VALUES ($1, $2::jsonb, 'json')
     ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = NOW()`,
    [KEY, JSON.stringify(value)]
  );
  return value;
}

/**
 * Pure classification — never reads the DB itself, so a caller evaluating
 * many estimates in one scan can fetch `cutoff` ONCE (getActivationCutoff)
 * and reuse it. Returns:
 *   - autoEligible: true only when a cutoff IS configured AND sentAtMs is
 *     on/after it AND its age (relative to nowMs) is within maxAgeDays.
 *   - isHistorical: true when sentAtMs predates a CONFIGURED cutoff, or
 *     when its age exceeds maxAgeDays — regardless of whether a cutoff
 *     exists at all. Deliberately NOT true merely because no cutoff is
 *     configured (that alone blocks automatic enrollment via autoEligible,
 *     but a brand-new estimate sent minutes ago isn't "historical" just
 *     because nobody has approved a cutoff yet).
 *   - reasons: machine-readable codes explaining any exclusion.
 *   - ageDays: real age of the evidence, for display/logging.
 */
function classifyEnrollmentTiming({ sentAtMs, nowMs = Date.now(), cutoff }) {
  const maxAgeDays = cutoff && Number.isFinite(Number(cutoff.maxAgeDays)) && Number(cutoff.maxAgeDays) > 0
    ? Number(cutoff.maxAgeDays) : DEFAULT_MAX_AGE_DAYS;
  const cutoffMs = cutoff && cutoff.cutoffAt ? new Date(cutoff.cutoffAt).getTime() : null;
  const ageDays = (nowMs - sentAtMs) / MS_PER_DAY;

  const reasons = [];
  let autoEligible = true;

  if (cutoffMs == null || !Number.isFinite(cutoffMs)) {
    autoEligible = false;
    reasons.push('activation_cutoff_not_configured');
  } else if (sentAtMs < cutoffMs) {
    autoEligible = false;
    reasons.push('before_activation_cutoff');
  }

  if (ageDays > maxAgeDays) {
    autoEligible = false;
    reasons.push('verified_send_evidence_exceeds_max_age');
  }

  const isHistorical = reasons.includes('before_activation_cutoff') || reasons.includes('verified_send_evidence_exceeds_max_age');

  return { autoEligible, isHistorical, reasons, ageDays, maxAgeDays, cutoffAt: cutoff ? cutoff.cutoffAt : null };
}

/** Convenience single-call wrapper: fetches the cutoff, then classifies. */
async function evaluateEnrollmentTiming({ sentAtMs, nowMs = Date.now() }) {
  const cutoff = await getActivationCutoff();
  return classifyEnrollmentTiming({ sentAtMs, nowMs, cutoff });
}

module.exports = {
  KEY,
  DEFAULT_MAX_AGE_DAYS,
  getActivationCutoff,
  setActivationCutoff,
  classifyEnrollmentTiming,
  evaluateEnrollmentTiming,
};
