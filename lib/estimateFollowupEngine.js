/* eslint-disable no-undef */
/**
 * estimateFollowupEngine — scheduling, processing, and lifecycle control
 * for the automated 14-day estimate follow-up email sequence.
 *
 * Design summary (see db/migrations/2026-70-estimate-followup-sequence.sql
 * for the schema this operates on):
 *
 *   - Enrollment (confirmEstimateSent / manualEnroll) is the ONLY way a
 *     sequence starts. There is no automatic/retroactive enrollment job —
 *     a lead becomes eligible (estimate Pending, lead not disqualified,
 *     etc.) but stays unenrolled until an authorized user explicitly
 *     confirms the estimate was sent. All 6 steps are pre-computed at
 *     enrollment time with fixed due_at timestamps.
 *
 *   - processEstimateFollowups() is the per-tick worker, called from
 *     reminderWorker.js on the SAME 15-minute cadence as the existing
 *     email/SMS/task reminder engines. For each active sequence with a
 *     due step: re-check eligibility FRESH (never trust the enrollment-
 *     time snapshot), collapse any backlog of multiple overdue steps down
 *     to the single most-recent one (never a catch-up flood), enforce at
 *     most one estimate-followup email per lead per calendar day, then
 *     send via the EXISTING lib/emailService.js (which already owns
 *     idempotency/retry/audit-logging — this module does not duplicate
 *     that, it only tracks per-step SCHEDULING state).
 *
 *   - ESTIMATE_FOLLOWUP_DRY_RUN defaults to 'true' (mirrors
 *     REMINDER_DRY_RUN's own safe-by-default precedent) — independent of
 *     every other reminder/SMS dry-run flag, per this codebase's "one flag
 *     per independent concern" doctrine. In dry-run, processEstimateFollowups
 *     computes and logs what WOULD happen but writes nothing and sends
 *     nothing. getDryRunEligibilityReport() is a SEPARATE, broader,
 *     always-read-only report (which leads would even qualify for
 *     enrollment, and why/why not) — it has no dry-run flag because it
 *     never sends regardless.
 *
 *   - Auto-stop (lead status -> Sold/Lost/DNQ/Cancelled, estimate no
 *     longer Pending, unsubscribe) is fully automatic, re-checked fresh
 *     before every send.
 *
 *   - UPDATED (November 2026, "REQUIRED CHANGE: Fully Automatic Estimate
 *     Detection and Customer Reply Tracking"): enrollment and reply-stop
 *     are now BOTH fully automatic by default, superseding the manual-only
 *     design above —
 *       - runAutoEnrollmentScan() (called from reminderWorker.js on the
 *         same tick) finds every Pending estimate QuickBooks itself
 *         confirms was emailed (lib/estimateSentDetection.js's
 *         EmailStatus='EmailSent' classifier — never estimate creation or
 *         import alone) and auto-enrolls via this same enroll() function,
 *         `method: 'auto_qb_email_status'`, `sentAt` = QuickBooks' own
 *         verified delivery instant. manualEnroll/confirmEstimateSent
 *         remain as explicit, human-triggered escape hatches for
 *         exceptional cases (per the explicit requirement that manual
 *         override controls may remain, just never be required).
 *       - lib/estimateFollowupReplyDetection.js polls Gmail (the SAME
 *         mailbox/OAuth grant already used for sending — no scope change)
 *         for inbound replies, correlates them to a sequence via Gmail
 *         thread id (preferred) or recipient address, and PERMANENTLY
 *         STOPS (never merely pauses — November 2026 refinement, see that
 *         module's own header) the sequence automatically the moment a
 *         genuine reply is detected — no rep action required. This is now
 *         possible because
 *         gmail.readonly is ALREADY granted for this mailbox (confirmed:
 *         lib/gmailOAuthRouter.js's SCOPES already includes it, added for
 *         routes/leadEmails.js) — no OAuth change was needed.
 *       - processEstimateFollowups() below now checks
 *         replyDetection.isReplyMonitoringHealthy() BEFORE sending any real
 *         email on every tick — fail-closed: if reply monitoring is
 *         disabled, never polled, stale, or erroring, EVERY due step across
 *         EVERY sequence is held (not sent, not consumed, retried next
 *         tick) rather than risk sending a 7th/8th email into a thread the
 *         customer already replied to but this process can't currently
 *         see. This is a stricter, tick-wide gate — not merely
 *         per-affected-lead — per the explicit "fail closed... hold
 *         outgoing follow-up emails until reply monitoring is restored"
 *         requirement.
 *
 *   - UPDATED (December 2026, historical-estimate protection): both
 *     runAutoEnrollmentScan() AND lib/postAppointmentEstimateSync.js's own
 *     automatic enrollment are additionally gated by
 *     lib/estimateFollowupActivationCutoff.js — a persisted (app_settings,
 *     survives every deploy/restart/dry-run toggle), explicitly
 *     operator-approved activation cutoff timestamp PLUS a configurable
 *     max evidence age (default 14 days). An estimate's verified-sent
 *     evidence (never creation/import/sync/modification timestamps —
 *     unchanged) must be on/after the cutoff AND no older than the max
 *     age to auto-enroll; this is what prevents a delayed QuickBooks sync
 *     or a historical backlog record from silently auto-enrolling a
 *     customer who was never meant to receive this new sequence. A
 *     historical estimate may still be enrolled MANUALLY
 *     (confirmEstimateSent/manualEnroll), but enroll() requires the
 *     caller's explicit `acknowledgeHistorical: true` first, and — for
 *     ANY historical enrollment — pre-marks any step whose fixed due date
 *     already fell in the past as 'skipped' at insertion time rather than
 *     'pending', so a historical sent date can never trigger an immediate
 *     catch-up flood. See that module's own header for the complete
 *     design and lib/estimateFollowupEngine.js#enroll's own comment for
 *     exactly how it's enforced.
 */
'use strict';

const crypto = require('crypto');
const db = require('../db/client');
const companyConfig = require('./companyConfig');
const reminderTime = require('./reminderTime');
const eligibility = require('./estimateFollowupEligibility');
const templates = require('./estimateFollowupTemplates');
const emailService = require('./emailService');
const crmUrl = require('./crmUrl');
const alerts = require('./estimateFollowupAlerts');
const estimateSentDetection = require('./estimateSentDetection');
const replyDetection = require('./estimateFollowupReplyDetection');
const { logFollowupActivity } = require('./estimateFollowupActivityLog');
const activationCutoff = require('./estimateFollowupActivationCutoff');
const revisionDetection = require('./estimateRevisionDetection');
const runtimeConfig = require('./estimateFollowupRuntimeConfig');

// Enrollment methods lib/estimateFollowupEngine.js#runAutoEnrollmentScan
// and lib/postAppointmentEstimateSync.js use for a FULLY-AUTOMATIC
// enrollment (no human in the loop) — enroll() below enforces the
// activation-cutoff/max-age safeguard unconditionally for these, as a
// defense-in-depth backstop independent of each caller's own pre-check.
const AUTO_ENROLLMENT_METHODS = new Set(['auto_qb_email_status', 'auto_post_appointment_sync', 'auto_qb_sync_revision']);

const MAX_STEP_ATTEMPTS = 5;

function isDryRunDefault() {
  return process.env.ESTIMATE_FOLLOWUP_DRY_RUN !== 'false'; // default true
}

// Shared, DB-backed source of truth (lib/estimateFollowupRuntimeConfig.js) —
// see that module's header for why a single app_settings row replaces the
// per-service env var this function used to read directly. Falls back to
// isDryRunDefault()'s own env-var behavior whenever the DB row (or this
// specific field) is absent, so this is a pure additive change: nothing
// regresses for an install that hasn't run migration 2026-93 yet.
async function isDryRunEffective() {
  try {
    return await runtimeConfig.isDryRunEnabled();
  } catch {
    return isDryRunDefault();
  }
}

/**
 * A one-off, operator-controlled safety net for a controlled live-sending
 * test (November 2026) — layered ON TOP of ESTIMATE_FOLLOWUP_DRY_RUN, never
 * a replacement for it. When
 * ESTIMATE_FOLLOWUP_LIVE_SEND_ALLOWLIST is unset/empty (the default), this
 * is a complete no-op and every sequence sends exactly as before — existing
 * behavior is byte-for-byte unchanged. When set (a comma-separated list of
 * sequence ids and/or recipient email addresses, case-insensitive), it
 * becomes an ADDITIONAL requirement: a sequence may only actually send,
 * while ESTIMATE_FOLLOWUP_DRY_RUN is 'false', if its own id OR its own
 * recipient_email appears on this list — every other active, due sequence
 * is held exactly like a dry-run entry (never sent, never stopped, never
 * marked skipped/superseded, step stays 'pending' for a normal retry once
 * the allowlist is removed or the sequence is added to it). This is what
 * lets an operator flip the global dry-run flag off for one approved test
 * sequence without exposing every other currently-active sequence (today:
 * none, but this must hold structurally, not by coincidence) to a real send
 * during the same window.
 */
function getLiveSendAllowlist() {
  const raw = process.env.ESTIMATE_FOLLOWUP_LIVE_SEND_ALLOWLIST;
  if (!raw || !raw.trim()) return null;
  const entries = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return entries.length ? new Set(entries) : null;
}

function isAllowedToLiveSend(sequence, allowlist) {
  if (!allowlist) return true; // no allowlist configured — unrestricted, existing behavior
  const seqId = String(sequence.id || '').toLowerCase();
  const recipient = String(sequence.recipient_email || '').toLowerCase();
  return allowlist.has(seqId) || allowlist.has(recipient);
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** { year, month, day, hour, minute } for `ms` in the given IANA zone. */
function localDateTimeParts(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(ms).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour, minute: Number(parts.minute) };
}

/** Clamp a local hour/minute into the 9:00 AM - 5:00 PM business window. */
function businessHourClamp(hour, minute) {
  if (hour < 9) return { hour: 9, minute: 0 };
  if (hour >= 17) return { hour: 16, minute: 30 };
  return { hour, minute };
}

/**
 * Compute the 6 fixed due_at timestamps from the verified sent instant,
 * calendar-day-correct and DST-safe (final conversion via
 * lib/reminderTime.js#pacificToUtcMs — the same function this codebase
 * already fixed a real DST bug in, reused rather than re-derived).
 */
function computeStepDueDates(sentAtMs, tz, schedule = templates.DEFAULT_SCHEDULE) {
  const sentParts = localDateTimeParts(sentAtMs, tz);
  const clamped = businessHourClamp(sentParts.hour, sentParts.minute);
  const timeStr = `${pad2(clamped.hour)}:${pad2(clamped.minute)}`;
  return schedule.map(({ stepNumber, dayOffset, templateKey }) => {
    const targetUtc = new Date(Date.UTC(sentParts.year, sentParts.month - 1, sentParts.day));
    targetUtc.setUTCDate(targetUtc.getUTCDate() + dayOffset);
    const dateStr = `${targetUtc.getUTCFullYear()}-${pad2(targetUtc.getUTCMonth() + 1)}-${pad2(targetUtc.getUTCDate())}`;
    const dueMs = reminderTime.pacificToUtcMs(dateStr, timeStr, tz);
    return { stepNumber, dayOffset, templateKey, dueAt: new Date(dueMs).toISOString() };
  });
}

/**
 * The unsubscribe token is deterministic — HMAC-SHA256 of the sequence's own
 * (app-generated, see enroll()) UUID, keyed by a server-only secret — rather
 * than a one-time random value. This is what lets `unsubscribeUrlFor()`
 * reconstruct the SAME working link on demand for every one of the 6 emails
 * (step 2-6 are rendered long after enroll() returned, when a one-time
 * random token generated back at enrollment would no longer be available
 * anywhere but the DB's hash of it, which is one-way by design). The HMAC
 * key makes the token unguessable even though the sequence id itself is a
 * UUID a recipient's own email headers/links will contain — without the
 * server secret, knowing the sequence id alone is not enough to forge a
 * valid unsubscribe token for it.
 */
function unsubscribeSecret() {
  const secret = process.env.RAILWAY_JWT_SECRET || process.env.PROXY_SECRET;
  if (!secret) {
    throw new Error('No server secret configured (RAILWAY_JWT_SECRET/PROXY_SECRET) — cannot generate a secure unsubscribe token');
  }
  return secret;
}

function unsubscribeTokenForSequence(sequenceId) {
  return crypto.createHmac('sha256', unsubscribeSecret()).update(String(sequenceId)).digest('base64url');
}

function hashUnsubscribeToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

/**
 * Enroll a lead into the sequence. The ONLY entry point that creates a
 * sequence — called by both the "Confirm Estimate Sent" action, the
 * "manually enroll an eligible lead" UI control, and every automatic
 * enrollment path (same underlying operation; `method` only labels which
 * caller triggered it, for audit). Re-validates eligibility itself — never
 * trusts a caller's own check.
 *
 * `sentAt` defaults to the moment of this call. A caller may pass an
 * earlier ISO timestamp ONLY when they have genuine, specific knowledge
 * of when the estimate was actually sent (e.g. "I emailed it last
 * Tuesday") — this function never computes or guesses one itself.
 *
 * HISTORICAL-ESTIMATE PROTECTION (see lib/estimateFollowupActivationCutoff.js
 * for the full design): every enrollment attempt is classified against
 * the persisted, operator-approved activation cutoff + max evidence age.
 *   - An AUTOMATIC method (AUTO_ENROLLMENT_METHODS) is BLOCKED outright
 *     (throws, code 'historical_auto_enrollment_blocked') when not
 *     autoEligible — this is the actual backstop; each automatic caller
 *     also pre-checks the same thing itself so it can produce a clean
 *     summary without parsing a thrown error, but this function's own
 *     guard is what makes the safeguard correct even if a FUTURE
 *     automatic caller forgets to pre-check.
 *   - A MANUAL method (confirm_sent/manual_enroll) enrolling a historical
 *     estimate (isHistorical) is blocked UNLESS the caller passes
 *     `acknowledgeHistorical: true` (throws, code
 *     'historical_confirmation_required', otherwise) — this is the
 *     "require confirmation" safeguard enforced server-side, not merely
 *     a frontend courtesy.
 *   - Whenever the resulting enrollment IS historical (acknowledged
 *     manual, or — defensively — an automatic one that somehow reached
 *     here), every step whose computed due_at already falls at/before
 *     "now" is inserted as already 'skipped'
 *     (skipped_reason='skipped_historical_enrollment_backfill') instead of
 *     'pending' — this is what prevents an immediate multi-email
 *     catch-up flood purely because the real sent date is far in the
 *     past; only steps still due in the future keep their normal schedule.
 */
async function enroll({ leadId, handoffEstimateId, confirmedBy, sentAt, note, method, acknowledgeHistorical, proposalFingerprint }) {
  if (!confirmedBy) throw new Error('confirmedBy is required — every enrollment must be attributable to a real user');
  const sentAtMs = sentAt ? new Date(sentAt).getTime() : Date.now();
  const nowMs = Date.now();
  if (!Number.isFinite(sentAtMs) || sentAtMs > nowMs + 60000) {
    throw new Error('sentAt must be a valid, non-future timestamp');
  }

  const resolvedMethod = ['manual_enroll', 'auto_qb_email_status', 'auto_post_appointment_sync', 'auto_qb_sync_revision'].includes(method) ? method : 'confirm_sent';
  const isAutoMethod = AUTO_ENROLLMENT_METHODS.has(resolvedMethod);

  const cutoff = await activationCutoff.getActivationCutoff();
  const timing = activationCutoff.classifyEnrollmentTiming({ sentAtMs, nowMs, cutoff });

  if (isAutoMethod && !timing.autoEligible) {
    const err = new Error(`automatic enrollment blocked by the activation-cutoff safeguard: ${timing.reasons.join(', ')}`);
    err.code = 'historical_auto_enrollment_blocked';
    err.reasons = timing.reasons;
    err.ageDays = timing.ageDays;
    throw err;
  }
  if (!isAutoMethod && timing.isHistorical && !acknowledgeHistorical) {
    const err = new Error(
      `this estimate's verified send date (${new Date(sentAtMs).toISOString()}, ~${Math.round(timing.ageDays)} days ago) is historical ` +
      `(${timing.reasons.join(', ')}) — enrolling it requires explicit confirmation (acknowledgeHistorical: true)`
    );
    err.code = 'historical_confirmation_required';
    err.reasons = timing.reasons;
    err.ageDays = timing.ageDays;
    err.sentAt = new Date(sentAtMs).toISOString();
    throw err;
  }
  const isHistorical = timing.isHistorical;

  const elig = await eligibility.checkEligibilityForEnrollment({ leadId, handoffEstimateId });
  if (!elig.eligible) {
    const err = new Error(`lead is not eligible for enrollment: ${elig.reasons.join(', ')}`);
    err.code = 'not_eligible';
    err.reasons = elig.reasons;
    throw err;
  }

  const tz = await companyConfig.getTimezone();
  // December 2026 directive §8: an 'additional_work' enrollment uses the
  // SEPARATE co_day* template schedule — see lib/estimateFollowupTemplates.js's
  // own header for why this is both context-appropriate AND structurally
  // safe (nothing sends until a human saves real, approved content under
  // those keys).
  const steps = computeStepDueDates(sentAtMs, tz, templates.scheduleForRole(elig.proposalRole));
  // The sequence id is generated here, in application code, rather than left
  // to the column's DEFAULT gen_random_uuid() — the deterministic unsubscribe
  // token (see unsubscribeTokenForSequence) is an HMAC of this id, so the id
  // must be known BEFORE the row is inserted.
  const sequenceId = crypto.randomUUID();
  const unsubscribeRaw = unsubscribeTokenForSequence(sequenceId);
  const unsubscribeHash = hashUnsubscribeToken(unsubscribeRaw);

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: seqRows } = await client.query(
      `INSERT INTO estimate_followup_sequences
         (id, lead_id, handoff_estimate_id, qb_estimate_id, recipient_email, sales_rep_owner_id,
          estimate_sent_confirmed_at, estimate_sent_confirmed_by, estimate_sent_confirmation_note,
          enrollment_method, unsubscribe_token_hash, is_historical, historical_reasons,
          proposal_fingerprint, proposal_role)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       RETURNING *`,
      [sequenceId, leadId, handoffEstimateId, (elig.estimate && elig.estimate.qb_estimate_id) || null,
        elig.lead.email, elig.lead.owner_id,
        new Date(sentAtMs).toISOString(), confirmedBy, note || null,
        resolvedMethod, unsubscribeHash, isHistorical, isHistorical ? timing.reasons.join(',') : null,
        proposalFingerprint || null, elig.proposalRole || 'original_sale']
    );
    const sequence = seqRows[0];

    for (const step of steps) {
      // A historical enrollment never fires an immediate catch-up: any
      // step whose fixed due date already fell in the past AT ENROLLMENT
      // TIME is pre-marked skipped, never 'pending' (which the normal
      // processing loop would otherwise immediately treat as overdue).
      const dueMs = new Date(step.dueAt).getTime();
      const alreadyDue = isHistorical && dueMs <= nowMs;
      await client.query(
        `INSERT INTO estimate_followup_steps (sequence_id, step_number, day_offset, template_key, due_at, idempotency_key, status, skipped_reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [sequence.id, step.stepNumber, step.dayOffset, step.templateKey, step.dueAt,
          `estimate-followup:${sequence.id}:${step.stepNumber}`,
          alreadyDue ? 'skipped' : 'pending',
          alreadyDue ? 'skipped_historical_enrollment_backfill' : null]
      );
    }
    await client.query('COMMIT');
    // Best-effort, outside the transaction — a logging failure must never
    // roll back a real enrollment. Satisfies the explicit requirement that
    // confirmation method + activity history both be recorded on the lead.
    const historicalNote = isHistorical
      ? ` HISTORICAL enrollment (${timing.reasons.join(', ')}, ~${Math.round(timing.ageDays)} days old) — any already-past-due step was skipped, never sent as an immediate catch-up.`
      : '';
    await logFollowupActivity(
      leadId,
      `Estimate follow-up sequence started — estimate ${sequence.qb_estimate_id || '(unlinked)'} confirmed sent to ${sequence.recipient_email} by ${confirmedBy} (${sequence.enrollment_method}).${historicalNote}`,
      { author: confirmedBy }
    );
    // All 6 steps may already have fallen due-in-the-past for a historical
    // enrollment (pre-marked 'skipped' above, never 'pending') — without
    // this, such a sequence would sit 'active' forever with nothing left
    // for processEstimateFollowups to ever pick up.
    if (isHistorical) {
      await maybeCompleteSequence(sequence.id).catch(() => {});
    }
    return { sequence, unsubscribeToken: unsubscribeRaw, isHistorical, historicalReasons: isHistorical ? timing.reasons : [] };
  } catch (e) {
    await client.query('ROLLBACK');
    // A concurrent enrollment attempt races one of the partial unique
    // indexes — surface it as the same "competing sequence" eligibility
    // failure rather than a raw constraint-violation message.
    // estimate_followup_sequences_one_live_per_estimate (migration 2026-74
    // — the HNDF-EST-10260 cross-lead fix) and the NEWER
    // estimate_followup_sequences_one_per_fingerprint (migration 2026-87 —
    // the SAME exact content snapshot of this estimate was already
    // enrolled, whatever its current status) both map to the SAME reason —
    // either way, this exact proposal is already spoken for. The old
    // LEAD-WIDE index (estimate_followup_sequences_one_live_per_lead) was
    // dropped in migration 2026-87 — multiple independent proposals per
    // lead are now allowed — so 'competing_sequence_already_active' below
    // is now unreachable via this specific catch (kept only as a safe
    // fallback for an unrecognized constraint name, never guessed).
    if (e && e.code === '23505') {
      const reason = (e.constraint === 'estimate_followup_sequences_one_live_per_estimate' || e.constraint === 'estimate_followup_sequences_one_per_fingerprint')
        ? 'competing_sequence_for_same_estimate'
        : 'competing_sequence_already_active';
      const err = new Error(`lead is not eligible for enrollment: ${reason}`);
      err.code = 'not_eligible';
      err.reasons = [reason];
      throw err;
    }
    throw e;
  } finally {
    client.release();
  }
}

async function manualEnroll(args) {
  return enroll({ ...args, method: 'manual_enroll' });
}
async function confirmEstimateSent(args) {
  return enroll({ ...args, method: 'confirm_sent' });
}

/**
 * The fully-automatic enrollment path. Scans every Pending, lead-linked
 * handoff_estimates row for QuickBooks' own confirmed-sent evidence
 * (EmailStatus='EmailSent' — lib/estimateSentDetection.js's classifier;
 * never estimate creation/import alone) and enrolls each one that isn't
 * already enrolled, via the SAME enroll() function every other enrollment
 * path uses — `sentAt` is QuickBooks' own verified delivery instant, never
 * the scan's own run time. Called from reminderWorker.js on the same tick
 * as processEstimateFollowups(); re-checks eligibility itself (via
 * enroll() -> checkEligibilityForEnrollment) so a lead that is otherwise
 * disqualified (Sold/Lost/no valid email/suppressed/a competing sequence
 * already active) is correctly skipped, never force-enrolled.
 */
async function runAutoEnrollmentScan({ triggeredBy = 'cron' } = {}) {
  const { rows: estimates } = await db.query(
    `SELECT id AS estimate_id, lead_id, qb_email_status, qb_email_delivery_time
       FROM handoff_estimates
      WHERE estimate_status = 'Pending' AND lead_id IS NOT NULL AND qb_email_status = 'EmailSent'`
  );

  // Fetched ONCE per tick (not per estimate) — classifyEnrollmentTiming is
  // a pure function reused for every row below. See
  // lib/estimateFollowupActivationCutoff.js for the full design: nothing
  // auto-enrolls at all until an operator has explicitly approved a
  // cutoff, and even after that, evidence older than maxAgeDays (default
  // 14) is still excluded — this is what stops a delayed QuickBooks sync
  // or a historical backlog record from silently auto-enrolling.
  const cutoff = await activationCutoff.getActivationCutoff();

  const summary = {
    scanned: estimates.length, enrolled: 0, alreadyEnrolled: 0, notEligible: 0, noUsableTimestamp: 0,
    historicalExcluded: 0, historicalExclusionReasons: {}, errors: [],
  };

  for (const est of estimates) {
    try {
      // No MetaData.LastUpdatedTime fallback here: this codebase only
      // persists qb_email_status/qb_email_delivery_time (the two columns
      // migration 2026-71 actually added) — NOT a copy of QuickBooks'
      // MetaData block. If EmailSent carries no delivery timestamp, this
      // classifies as not-yet-confirmed rather than inventing a "sent at"
      // from this row's own last_synced_at (OUR sync time, never a
      // QuickBooks-reported instant — the classifier's own header is
      // explicit that it must never backdate further than what QuickBooks
      // itself reports). A future sync tick that populates DeliveryTime
      // picks this estimate up automatically; manual enrollment remains
      // available as an escape hatch in the meantime.
      const evidence = estimateSentDetection.classifyQbSentEvidence({
        EmailStatus: est.qb_email_status,
        DeliveryInfo: { DeliveryTime: est.qb_email_delivery_time },
      });
      if (!evidence.confirmed) {
        summary.noUsableTimestamp++;
        continue;
      }

      const sentAtMs = new Date(evidence.sentAt).getTime();
      const timing = activationCutoff.classifyEnrollmentTiming({ sentAtMs, cutoff });
      if (!timing.autoEligible) {
        // NEVER auto-enroll — this estimate predates the approved cutoff,
        // or its evidence is older than the configured max age (or no
        // cutoff has been approved at all yet). It may only be enrolled
        // through an explicit, acknowledged MANUAL action
        // (Lead Detail's "Confirm Estimate Sent"/"Manually Enroll"), which
        // is unaffected by this check — only the AUTOMATIC path is gated.
        summary.historicalExcluded++;
        for (const r of timing.reasons) summary.historicalExclusionReasons[r] = (summary.historicalExclusionReasons[r] || 0) + 1;
        continue;
      }

      try {
        await enroll({
          leadId: est.lead_id,
          handoffEstimateId: est.estimate_id,
          confirmedBy: 'system:auto_qb_email_status',
          sentAt: evidence.sentAt,
          method: 'auto_qb_email_status',
          note: `Automatically enrolled — QuickBooks EmailStatus=EmailSent (evidence: ${evidence.evidence})`,
        });
        summary.enrolled++;
      } catch (e) {
        if (e && e.code === 'not_eligible') {
          if (e.reasons.includes('competing_sequence_already_active') || e.reasons.includes('competing_sequence_for_same_estimate')) summary.alreadyEnrolled++;
          else summary.notEligible++;
        } else if (e && e.code === 'historical_auto_enrollment_blocked') {
          // Defense-in-depth: enroll()'s own guard caught something this
          // scan's pre-check above should already have excluded. Counted
          // the same way, never a thrown/unhandled error.
          summary.historicalExcluded++;
          for (const r of e.reasons || []) summary.historicalExclusionReasons[r] = (summary.historicalExclusionReasons[r] || 0) + 1;
        } else {
          throw e;
        }
      }
    } catch (e) {
      summary.errors.push(`estimate ${est.estimate_id}: ${e.message}`);
    }
  }

  console.log(JSON.stringify({ event: 'ESTIMATE_FOLLOWUP_AUTO_ENROLLMENT_TICK', triggeredBy, ...summary }));
  return { ok: true, triggeredBy, ...summary };
}

/**
 * THE NEW PRIMARY TRIGGER (December 2026 "Fully Automatic Estimate and
 * Change Order Follow-Up" business directive) — supersedes
 * runAutoEnrollmentScan above as the active automatic-enrollment path
 * (that function's CODE remains, untouched, for historical rows already
 * enrolled under it, but reminderWorker.js no longer calls it — see that
 * file's own comment). "Successful synchronization of a qualifying new or
 * substantively revised proposal" is now the approved business trigger —
 * never QuickBooks EmailStatus/DeliveryInfo.DeliveryTime, never manual
 * confirmation. See lib/estimateRevisionDetection.js for the full content-
 * fingerprint design and lib/estimateFollowupActivationCutoff.js (PR #94,
 * reused UNCHANGED) for the persisted, explicitly-approved gate this still
 * sits behind — nothing here auto-enrolls until an operator sets a cutoff.
 *
 * Called from BOTH the sync write path (recordRevisionIfQualifying, below
 * — invoked by server.js/lib/qbSyncTrigger.js/lib/leadEstimateSync.js
 * immediately after persisting a new fingerprint) AND this periodic scan
 * (same reminder-worker cadence as every other follow-up engine):
 *   1. The sync path detects a qualifying transition (a brand-new
 *      qb_estimate_id, or a genuine content-fingerprint change on an
 *      already-known one — never a mere resync, never a legacy row's
 *      first-ever baseline) and records ONE estimate_revision_events row,
 *      outcome='pending_enrollment' — idempotent via
 *      UNIQUE(qb_estimate_id, new_fingerprint), so a duplicate/concurrent
 *      sync tick can never create two rows for the identical content.
 *   2. This scan picks up every 'pending_enrollment' event and attempts
 *      the real enrollment, gated by the SAME activation-cutoff check
 *      every other automatic path uses. A cutoff-blocked event is left
 *      exactly as 'pending_enrollment' — naturally retried every future
 *      tick, with NO possibility of being silently absorbed as "the new
 *      normal" (the sync path's own fingerprint-on-`handoff_estimates`
 *      bookkeeping is a SEPARATE, always-current fact column, never used
 *      as the "already handled" gate — only estimate_revision_events/
 *      estimate_followup_sequences are). A durably-ineligible event
 *      (lead_status_disqualifying for a reason OTHER than the Sold
 *      exemption; invalid email; suppressed; the estimate itself no
 *      longer Pending) is marked 'blocked_ineligible' and never retried.
 */
async function runSyncRevisionEnrollmentScan({ triggeredBy = 'cron' } = {}) {
  const cutoff = await activationCutoff.getActivationCutoff();
  const { rows: pendingEvents } = await db.query(
    `SELECT * FROM estimate_revision_events WHERE outcome = 'pending_enrollment' ORDER BY detected_at ASC`
  );

  const summary = {
    scanned: pendingEvents.length, enrolled: 0, alreadyEnrolled: 0, notEligible: 0,
    historicalExcluded: 0, historicalExclusionReasons: {}, errors: [],
  };

  for (const ev of pendingEvents) {
    try {
      // The timing/cutoff/max-age check (and, below, enroll()'s own
      // sentAt) is anchored to WHEN THE REVISION WAS DETECTED
      // (ev.detected_at — set at sync time, by recordRevisionIfQualifying),
      // never to "now" when this scan happens to run. Using "now" would
      // (a) let a backlog of events recorded DURING the pre-approval
      // baseline-establishment window all qualify the instant a cutoff is
      // finally approved — exactly the "catch-up flood" this safeguard
      // exists to prevent — and (b) make a sequence enrolled late (because
      // the cutoff wasn't approved yet) silently start its Day 1/3/5/8/11/14
      // cadence from the wrong anchor instant.
      const detectedAtMs = new Date(ev.detected_at).getTime();
      const timing = activationCutoff.classifyEnrollmentTiming({ sentAtMs: detectedAtMs, cutoff });
      if (!timing.autoEligible) {
        summary.historicalExcluded++;
        for (const r of timing.reasons) summary.historicalExclusionReasons[r] = (summary.historicalExclusionReasons[r] || 0) + 1;
        continue; // left as 'pending_enrollment' — retried next tick once a cutoff is approved
      }

      // Supersede any currently-live sequence for the SAME qb_estimate_id
      // (the prior revision of THIS exact estimate) before enrolling the
      // new one — the previous sequence and its full activity history are
      // preserved, never deleted, only marked stopped/superseded.
      const { rows: liveRows } = await db.query(
        `SELECT id FROM estimate_followup_sequences WHERE qb_estimate_id = $1 AND status IN ('active','paused')`,
        [ev.qb_estimate_id]
      );
      const supersededId = liveRows.length ? liveRows[0].id : null;
      if (supersededId) {
        await stopSequence({ sequenceId: supersededId, reason: 'superseded_by_revision', stoppedBy: 'system:qb_sync_revision' });
      }

      try {
        const result = await enroll({
          leadId: ev.lead_id,
          handoffEstimateId: ev.handoff_estimate_id,
          confirmedBy: 'system:qb_sync_revision',
          sentAt: ev.detected_at,
          method: 'auto_qb_sync_revision',
          note: supersededId
            ? `Automatically enrolled — a substantive revision of estimate ${ev.qb_estimate_number || ev.qb_estimate_id} synced from QuickBooks (this is a SYNC EVENT, not a verified email delivery). The prior sequence for this estimate was superseded.`
            : `Automatically enrolled — a new proposal (estimate ${ev.qb_estimate_number || ev.qb_estimate_id}) synced from QuickBooks (this is a SYNC EVENT, not a verified email delivery).`,
          proposalFingerprint: ev.new_fingerprint,
        });
        await db.query(
          `UPDATE estimate_revision_events SET outcome = $2, resulting_sequence_id = $3 WHERE id = $1`,
          [ev.id, supersededId ? 'superseded_previous_and_enrolled' : 'enrolled', result.sequence.id]
        );
        // Durable pointer from the OLD sequence to its replacement — never
        // deletes/mutates the old sequence's own history otherwise.
        if (supersededId) {
          await db.query(`UPDATE estimate_followup_sequences SET superseded_by_sequence_id = $2 WHERE id = $1`, [supersededId, result.sequence.id]);
        }
        summary.enrolled++;
      } catch (e) {
        if (e && e.code === 'not_eligible') {
          if (e.reasons.includes('competing_sequence_already_active') || e.reasons.includes('competing_sequence_for_same_estimate')) {
            // A sequence for this exact fingerprint already exists (e.g. a
            // concurrent tick/process won the race) — resolved, not an error.
            summary.alreadyEnrolled++;
            await db.query(`UPDATE estimate_revision_events SET outcome = 'enrolled' WHERE id = $1 AND outcome = 'pending_enrollment'`, [ev.id]);
          } else {
            // Durably ineligible for a reason unrelated to the cutoff —
            // retrying forever would never resolve it. Recorded, not retried.
            summary.notEligible++;
            await db.query(`UPDATE estimate_revision_events SET outcome = 'blocked_ineligible', outcome_detail = $2 WHERE id = $1`, [ev.id, e.reasons.join(',')]);
          }
        } else {
          throw e;
        }
      }
    } catch (e) {
      summary.errors.push(`event ${ev.id}: ${e.message}`);
    }
  }

  console.log(JSON.stringify({ event: 'ESTIMATE_FOLLOWUP_SYNC_REVISION_SCAN', triggeredBy, ...summary }));
  return { ok: true, triggeredBy, ...summary };
}

/**
 * Called by every sync write path (server.js#runQbEstimateSyncInner,
 * lib/qbSyncTrigger.js, lib/leadEstimateSync.js) immediately after
 * persisting a new proposal_fingerprint onto handoff_estimates — the ONE
 * place the fingerprint-transition classification
 * (lib/estimateRevisionDetection.js#classifyFingerprintTransition) is
 * turned into a durable record. Writes NOTHING for 'unchanged' (routine
 * resync — the overwhelming majority of ticks) or when there is no
 * matched lead yet (nothing to follow up on until a human/automatic match
 * resolves it). 'baseline_established' is recorded so the Dry-Run
 * Report's "not yet baselined" count can go to zero and stay there, but
 * NEVER triggers enrollment. 'first_proposal'/'revised' are recorded as
 * 'pending_enrollment' for runSyncRevisionEnrollmentScan (above) to pick
 * up — this function itself never calls enroll() directly, so a sync tick
 * (which may process hundreds of estimates) never blocks on, or is
 * slowed by, the cutoff/eligibility/stop-the-old-sequence work.
 */
async function recordRevisionIfQualifying({ leadId, handoffEstimateId, qbEstimateId, qbEstimateNumber, isNewRow, previousFingerprint, newFingerprint, previousAmount, newAmount, qbSyncToken }) {
  if (!leadId || !qbEstimateId || !newFingerprint) return;
  const transition = revisionDetection.classifyFingerprintTransition({ isNewRow, previousFingerprint, newFingerprint });
  if (transition === 'unchanged') return;
  const outcome = transition === 'baseline_established' ? 'baseline_established' : 'pending_enrollment';
  try {
    // Deduped on (qb_estimate_id, qb_sync_token) — QuickBooks' own
    // optimistic-concurrency counter, which strictly increases on every
    // real save — never on (qb_estimate_id, new_fingerprint). Content
    // alone is NOT a safe identity: a genuine A -> B -> A revision
    // sequence revisits fingerprint A twice, under two different
    // SyncTokens, and must record two separate qualifying events. A
    // retried/duplicate sync of the SAME unchanged QuickBooks state
    // reports the SAME SyncToken and is still correctly deduped here. A
    // qbSyncToken of null (should not happen — QuickBooks always returns
    // one) is excluded from the unique index entirely (migration 2026-89),
    // so that row is still recorded, just without duplicate protection for
    // that one write — see lib/estimateRevisionDetection.js's header.
    await db.query(
      `INSERT INTO estimate_revision_events
         (lead_id, handoff_estimate_id, qb_estimate_id, qb_estimate_number, previous_fingerprint, new_fingerprint, previous_amount, new_amount, outcome, qb_sync_token)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (qb_estimate_id, qb_sync_token) WHERE qb_sync_token IS NOT NULL DO NOTHING`,
      [leadId, handoffEstimateId, qbEstimateId, qbEstimateNumber || null, previousFingerprint || null, newFingerprint,
        previousAmount == null ? null : previousAmount, newAmount == null ? null : newAmount, outcome, qbSyncToken || null]
    );
  } catch (e) {
    console.warn('[estimate-followup] recordRevisionIfQualifying failed (non-blocking — sync itself must never fail on this):', e.message);
  }
}

async function getSequenceForLead(leadId) {
  const { rows } = await db.query(
    `SELECT * FROM estimate_followup_sequences WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  return rows[0] || null;
}

async function getStepsForSequence(sequenceId) {
  const { rows } = await db.query(
    `SELECT * FROM estimate_followup_steps WHERE sequence_id = $1 ORDER BY step_number ASC`,
    [sequenceId]
  );
  return rows;
}

async function pauseSequence({ sequenceId, reason, pausedBy }) {
  const { rows } = await db.query(
    `UPDATE estimate_followup_sequences SET status='paused', paused_reason=$2, paused_at=NOW(), paused_by=$3
       WHERE id=$1 AND status='active' RETURNING *`,
    [sequenceId, reason || null, pausedBy || null]
  );
  if (!rows.length) throw new Error('sequence not found or not active');
  await logFollowupActivity(rows[0].lead_id, `Estimate follow-up paused: ${reason || 'manual_pause'} (by ${pausedBy || 'unknown'}).`, { author: pausedBy || 'system' });
  return rows[0];
}

async function resumeSequence({ sequenceId, resumedBy }) {
  const { rows } = await db.query(
    `UPDATE estimate_followup_sequences SET status='active', paused_reason=NULL, paused_at=NULL, paused_by=NULL
       WHERE id=$1 AND status='paused' RETURNING *`,
    [sequenceId]
  );
  if (!rows.length) throw new Error('sequence not found or not paused');
  await logFollowupActivity(rows[0].lead_id, `Estimate follow-up resumed (by ${resumedBy || 'unknown'}).`, { author: resumedBy || 'system' });
  return rows[0];
}

async function stopSequence({ sequenceId, reason, stoppedBy }) {
  const { rows } = await db.query(
    `UPDATE estimate_followup_sequences SET status='stopped', stopped_reason=$2, stopped_at=NOW(), stopped_by=$3
       WHERE id=$1 AND status IN ('active','paused') RETURNING *`,
    [sequenceId, reason || 'manual_stop', stoppedBy || null]
  );
  if (!rows.length) return null; // already terminal — stopping twice is a no-op, not an error
  await db.query(
    `UPDATE estimate_followup_steps SET status='cancelled' WHERE sequence_id=$1 AND status IN ('pending','processing')`,
    [sequenceId]
  );
  await logFollowupActivity(
    rows[0].lead_id,
    `Estimate follow-up stopped: ${reason || 'manual_stop'} (by ${stoppedBy || 'unknown'}). No further automated follow-up emails will be sent.`,
    { author: stoppedBy || 'system' }
  );
  return rows[0];
}

/** Called from routes/leads.js's terminal-lost-status transition hook. */
/**
 * Stops every live sequence for a lead on a disqualifying status change —
 * OR, when `onlyRole` is given, only sequences enrolled with that
 * proposal_role. Used with `onlyRole: 'original_sale'` specifically for
 * the Sold transition (December 2026 "change orders for a Sold customer"
 * requirement): Sold must stop the ORIGINAL sales proposal's follow-up,
 * but must NEVER stop an independent 'additional_work' proposal (a
 * change order/addendum issued after the sale) — that one keeps running
 * on its own schedule until its OWN approval/rejection/reply/unsubscribe.
 * Called with no `onlyRole` (stops everything regardless of role) for
 * Lost/DNQ/Cancelled, which remain disqualifying for every proposal on
 * the lead, per explicit requirement.
 */
async function stopActiveSequencesForLead(leadId, reason, { onlyRole } = {}) {
  const { rows } = await db.query(
    onlyRole
      ? `SELECT id FROM estimate_followup_sequences WHERE lead_id = $1 AND status IN ('active','paused') AND proposal_role = $2`
      : `SELECT id FROM estimate_followup_sequences WHERE lead_id = $1 AND status IN ('active','paused')`,
    onlyRole ? [leadId, onlyRole] : [leadId]
  );
  for (const row of rows) {
    await stopSequence({ sequenceId: row.id, reason, stoppedBy: 'system:lead_status_change' });
  }
  return rows.length;
}

async function unsubscribeByToken(rawToken) {
  const hash = hashUnsubscribeToken(rawToken);
  const { rows } = await db.query(
    `SELECT * FROM estimate_followup_sequences WHERE unsubscribe_token_hash = $1`,
    [hash]
  );
  const sequence = rows[0];
  if (!sequence) return { ok: false, reason: 'invalid_token' };

  await db.query(
    `INSERT INTO estimate_followup_suppressions (email, reason, source, sequence_id)
     VALUES ($1, 'customer_unsubscribe_link', 'customer_unsubscribe', $2)
     ON CONFLICT (email) DO NOTHING`,
    [String(sequence.recipient_email).toLowerCase(), sequence.id]
  );
  if (sequence.status === 'active' || sequence.status === 'paused') {
    await stopSequence({ sequenceId: sequence.id, reason: 'customer_unsubscribed', stoppedBy: 'system:unsubscribe_link' });
  }
  return { ok: true, email: sequence.recipient_email };
}

async function hasSentToLeadToday(leadId, tz) {
  const nowParts = localDateTimeParts(Date.now(), tz);
  const dateStr = `${nowParts.year}-${pad2(nowParts.month)}-${pad2(nowParts.day)}`;
  const startOfDayMs = reminderTime.pacificToUtcMs(dateStr, '00:00', tz);
  const { rows } = await db.query(
    `SELECT 1 FROM estimate_followup_steps s
       JOIN estimate_followup_sequences seq ON seq.id = s.sequence_id
      WHERE seq.lead_id = $1 AND s.status = 'sent' AND s.sent_at >= $2
      LIMIT 1`,
    [leadId, new Date(startOfDayMs).toISOString()]
  );
  return rows.length > 0;
}

async function getDueSteps(sequenceId) {
  const { rows } = await db.query(
    `SELECT * FROM estimate_followup_steps
       WHERE sequence_id = $1 AND status = 'pending' AND due_at <= NOW()
       ORDER BY step_number DESC`,
    [sequenceId]
  );
  return rows;
}

async function maybeCompleteSequence(sequenceId) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM estimate_followup_steps WHERE sequence_id = $1 AND status IN ('pending','processing')`,
    [sequenceId]
  );
  if (rows[0].n === 0) {
    await db.query(
      `UPDATE estimate_followup_sequences SET status='completed', completed_at=NOW() WHERE id=$1 AND status='active'`,
      [sequenceId]
    );
  }
}

/**
 * Builds the unsubscribe link for a sequence. Since the token is a
 * deterministic HMAC of the sequence id (see unsubscribeTokenForSequence),
 * this can be called at any time — enrollment, step 2, step 6 — and always
 * reconstructs the exact same, already-valid token with no DB lookup and no
 * dependency on a one-time value captured elsewhere. The public unsubscribe
 * route (routes/estimateFollowups.js) hashes the incoming token and matches
 * it against the stored unsubscribe_token_hash.
 */
function unsubscribeUrlFor(sequenceId) {
  const token = unsubscribeTokenForSequence(sequenceId);
  return `${crmUrl.getCrmBaseUrl()}/api/v1/estimate-followups/public/unsubscribe/${encodeURIComponent(token)}`;
}

/**
 * Process every active sequence with at least one currently-due step.
 * Dry-run: computes and logs, writes nothing, sends nothing.
 */
async function processEstimateFollowups({ dryRun, triggeredBy = 'cron' } = {}) {
  const effectiveDryRun = dryRun != null ? dryRun : await isDryRunEffective();
  const tz = await companyConfig.getTimezone();
  const { rows: sequences } = await db.query(
    `SELECT DISTINCT seq.* FROM estimate_followup_sequences seq
       JOIN estimate_followup_steps st ON st.sequence_id = seq.id
      WHERE seq.status = 'active' AND st.status = 'pending' AND st.due_at <= NOW()`
  );

  // Fail-closed reply-monitoring gate (checked ONCE per tick, not re-checked
  // per sequence — a single tick-wide snapshot is correct here since the
  // whole point is "don't send anything this tick unless monitoring is
  // actually healthy right now"). Computed regardless of dryRun so a
  // dry-run report accurately reflects what the real gate would do once
  // live — see heldForMonitoring below.
  const monitoringHealth = await replyDetection.isReplyMonitoringHealthy();
  const liveSendAllowlist = getLiveSendAllowlist();

  const summary = {
    total: sequences.length, sent: 0, wouldSend: 0, stopped: 0, deferredOnePerDay: 0,
    heldForMonitoring: 0, heldByAllowlist: 0, failed: 0, configBlocked: false,
    replyMonitoringHealthy: monitoringHealth.healthy, replyMonitoringReason: monitoringHealth.reason,
    liveSendAllowlistActive: !!liveSendAllowlist,
    errors: [],
  };

  for (const sequence of sequences) {
    try {
      const elig = await eligibility.checkEligibilityForSend(sequence);
      if (!elig.eligible) {
        if (!effectiveDryRun) await stopSequence({ sequenceId: sequence.id, reason: elig.reason, stoppedBy: 'system:auto' });
        summary.stopped++;
        continue;
      }

      // Safety-net allowlist (see getLiveSendAllowlist's header) — checked
      // before anything else that could mutate state (the superseded-step
      // skip below included), so a held sequence is left completely
      // untouched, not partially processed.
      if (!effectiveDryRun && liveSendAllowlist && !isAllowedToLiveSend(sequence, liveSendAllowlist)) {
        summary.heldByAllowlist++;
        console.log(JSON.stringify({
          event: 'ESTIMATE_FOLLOWUP_HELD_BY_ALLOWLIST',
          sequenceId: sequence.id, leadId: sequence.lead_id,
        }));
        continue;
      }

      const dueSteps = await getDueSteps(sequence.id);
      if (dueSteps.length === 0) continue;
      const [toSend, ...toSkip] = dueSteps;

      if (!effectiveDryRun) {
        for (const skip of toSkip) {
          await db.query(
            `UPDATE estimate_followup_steps SET status='skipped', skipped_reason='superseded_by_later_step' WHERE id=$1 AND status='pending'`,
            [skip.id]
          );
        }
      }

      if (await hasSentToLeadToday(sequence.lead_id, tz)) {
        summary.deferredOnePerDay++;
        continue;
      }

      // Fail-closed reply-monitoring gate — checked for EVERY due step,
      // dry-run included (so the dry-run report reflects reality), before
      // ever counting a step as send-worthy. The step stays 'pending' —
      // never consumed, never marked processing — so it is retried on the
      // very next tick once monitoring recovers; this is a HOLD, not a
      // skip/failure.
      if (!monitoringHealth.healthy) {
        summary.heldForMonitoring++;
        console.log(JSON.stringify({
          event: 'ESTIMATE_FOLLOWUP_HELD_REPLY_MONITORING_UNHEALTHY',
          sequenceId: sequence.id, leadId: sequence.lead_id, step: toSend.step_number,
          reason: monitoringHealth.reason, dryRun: effectiveDryRun,
        }));
        continue;
      }

      if (effectiveDryRun) {
        summary.wouldSend++;
        console.log(JSON.stringify({ event: 'ESTIMATE_FOLLOWUP_DRY_RUN', sequenceId: sequence.id, leadId: sequence.lead_id, step: toSend.step_number, templateKey: toSend.template_key }));
        continue;
      }

      // Atomic claim, gated on the sequence STILL being 'active' at this
      // exact instant (November 2026 — "protect against a reply arriving
      // at the same time as a scheduled follow-up send"). pollForReplies
      // already runs strictly before this loop within one tick (see
      // reminderWorker.js), so within a single tick a reply already stops
      // its sequence before any step here could be claimed — this guard is
      // the genuine backstop for cross-tick/cross-process overlap (a slow
      // prior tick still running, or more than one worker instance), where
      // a reply could be detected and stop the sequence in between this
      // loop's own elig check above and this claim. A single atomic
      // statement leaves no check-then-act window of its own.
      const claim = await db.query(
        `UPDATE estimate_followup_steps st SET status='processing', attempts=attempts+1
           WHERE st.id=$1 AND st.status='pending'
             AND EXISTS (SELECT 1 FROM estimate_followup_sequences seq WHERE seq.id = st.sequence_id AND seq.status='active')
         RETURNING *`,
        [toSend.id]
      );
      if (!claim.rows.length) continue; // lost the race to another process/replica, or the sequence was just stopped/paused — fine, it'll be skipped or picked up correctly next tick

      const { rows: repRows } = sequence.sales_rep_owner_id
        ? await db.query(`SELECT display_name FROM owners WHERE id = $1`, [sequence.sales_rep_owner_id])
        : { rows: [] };
      const salesRepName = (repRows[0] && repRows[0].display_name) || null;

      try {
        const rendered = await templates.renderEmailForStep({
          templateKey: toSend.template_key,
          firstName: elig.lead.first_name,
          salesRepName,
          unsubscribeUrl: unsubscribeUrlFor(sequence.id),
        });
        const result = await emailService.send({
          to: elig.lead.email,
          subject: rendered.subject,
          htmlBody: rendered.html,
          textBody: rendered.text,
          idempotencyKey: `estimate-followup:${sequence.id}:${toSend.step_number}`,
          role: 'estimate_followup',
        });
        // emailService.send() does NOT throw on a refused send (a
        // confirmed hard bounce, for one) -- it returns
        // { ok: false, suppressed: true } instead. A real bug fixed here
        // (December 2026, found auditing every automated email workflow
        // against the Dec 14 campaign's 268 suppressed addresses): this
        // branch previously recorded ANY non-throwing result as 'sent'
        // (with a null gmail_message_id for a refused one) -- never
        // conflate provider acceptance with a send that was never
        // actually attempted.
        if (!result.ok) {
          await db.query(
            `UPDATE estimate_followup_steps SET status='failed', last_error=$2 WHERE id=$1`,
            [toSend.id, result.suppressed ? `suppressed: ${result.reason}` : (result.error || 'send refused')]
          );
          summary.failed++;
        } else {
          await db.query(
            `UPDATE estimate_followup_steps SET status='sent', sent_at=NOW(), gmail_message_id=$2, gmail_thread_id=$3 WHERE id=$1`,
            [toSend.id, result.gmailMessageId || null, result.threadId || null]
          );
          await maybeCompleteSequence(sequence.id);
          summary.sent++;
        }
      } catch (sendErr) {
        if (sendErr instanceof templates.ConfigurationError) {
          // Not this lead's fault — every send is doomed identically until
          // an operator fixes Company Settings. Release the claim without
          // burning an attempt and stop the whole tick rather than
          // repeating the same failure for every other sequence too.
          await db.query(`UPDATE estimate_followup_steps SET status='pending' WHERE id=$1`, [toSend.id]);
          summary.configBlocked = true;
          summary.errors.push(`config: ${sendErr.message}`);
          break;
        }
        const attemptsNow = toSend.attempts + 1;
        const terminal = attemptsNow >= MAX_STEP_ATTEMPTS;
        await db.query(
          `UPDATE estimate_followup_steps SET status=$2, last_error=$3 WHERE id=$1`,
          [toSend.id, terminal ? 'failed' : 'pending', String(sendErr.message || sendErr).slice(0, 500)]
        );
        if (terminal) summary.failed++;
        summary.errors.push(`lead ${sequence.lead_id} step ${toSend.step_number}: ${sendErr.message}`);
      }
    } catch (seqErr) {
      summary.errors.push(`sequence ${sequence.id}: ${seqErr.message}`);
    }
    if (summary.configBlocked) break;
  }

  console.log(JSON.stringify({ event: 'ESTIMATE_FOLLOWUP_TICK', dryRun: effectiveDryRun, triggeredBy, ...summary }));

  if (!effectiveDryRun && (summary.failed > 0 || summary.configBlocked)) {
    try { await alerts.notifyAutomationFailures(summary); } catch (e) { console.warn('[estimate-followup] failure alert itself failed:', e.message); }
  }

  return { ok: true, dryRun: effectiveDryRun, triggeredBy, ...summary };
}

/**
 * Broad, always-read-only report: every lead with a Pending estimate,
 * classified as already_enrolled / eligible_awaiting_sent_confirmation /
 * not_eligible (+ exact reasons). Satisfies "show which leads would
 * qualify, without sending any emails" — this never writes, regardless of
 * ESTIMATE_FOLLOWUP_DRY_RUN.
 *
 * December 2026 pre-activation review: enriched with customer name/owner/
 * lead status/estimate date/verified-sent evidence/next scheduled step so
 * an admin can review this without cross-referencing truncated UUIDs
 * against anything else. Every added field is a plain SELECT off existing
 * columns — no new QuickBooks call, no write, no schema change.
 */
async function getDryRunEligibilityReport() {
  const { rows: estimates } = await db.query(
    `SELECT he.id AS estimate_id, he.lead_id, he.estimate_status, he.qb_estimate_number,
            he.qb_estimate_id, he.estimate_date, he.estimate_amount,
            he.qb_email_status, he.qb_email_delivery_time,
            he.proposal_fingerprint, he.proposal_fingerprint_computed_at,
            l.first_name, l.last_name, l.email AS lead_email, l.status AS lead_status,
            o.display_name AS owner_display_name, o.email AS owner_email
       FROM handoff_estimates he
       JOIN leads l ON l.id = he.lead_id
       LEFT JOIN owners o ON o.id = l.owner_id
      WHERE he.estimate_status = 'Pending' AND he.lead_id IS NOT NULL
      ORDER BY he.estimate_date DESC NULLS LAST`
  );

  // Fetched once, reused per row — see lib/estimateFollowupActivationCutoff.js.
  // Shown at the report's own top level too, so the admin UI can display
  // the current cutoff/max-age configuration without a second call.
  const cutoff = await activationCutoff.getActivationCutoff();

  // December 2026 directive §9/§11: "establish a durable baseline before
  // live activation so routine sync doesn't misclassify historical
  // documents as new" must be CONFIRMABLE, not just asserted. Per
  // migration 2026-87's own header, every row that predates the new
  // sync-revision trigger has proposal_fingerprint IS NULL until the
  // first real sync tick after deploy computes one. This count is the
  // literal "has at least one full sync cycle run yet" signal an operator
  // checks before approving an activation cutoff.
  const { rows: baselineRows } = await db.query(
    `SELECT COUNT(*)::int AS n FROM handoff_estimates WHERE estimate_status = 'Pending' AND lead_id IS NOT NULL AND proposal_fingerprint IS NULL`
  );
  const pendingEstimatesWithoutBaseline = baselineRows[0].n;

  const leads = [];
  const uniqueLeadIds = new Set();
  for (const est of estimates) {
    uniqueLeadIds.add(String(est.lead_id));
    const customerName = `${est.first_name || ''} ${est.last_name || ''}`.trim() || null;
    const assignedRep = est.owner_display_name || est.owner_email || null;
    // Uses the SAME history-aware resolver enroll() itself uses
    // (eligibility.resolveProposalRole — see its own header for the
    // misclassification bug this closes) rather than re-deriving from
    // lead.status alone, so this preview matches exactly what real
    // enrollment would actually record — including correctly previewing
    // a not-yet-enrolled REVISION of an ORIGINAL proposal as
    // 'original_sale' even if the lead has since become Sold, and a
    // genuinely new, independent proposal on an already-Sold lead as
    // 'additional_work' (per the December 2026 directive §5/§6).
    const proposalType = await eligibility.resolveProposalRole(est.qb_estimate_id, est.lead_status);

    const base = {
      lead_id: est.lead_id,
      estimate_id: est.estimate_id,
      customer_name: customerName,
      assigned_rep: assignedRep,
      lead_status: est.lead_status,
      proposal_type: proposalType,
      // "estimate/change-order number" + "current revision identifier" —
      // qb_estimate_number is the human-facing QuickBooks document number;
      // current_revision_identifier is a short, stable prefix of the
      // content fingerprint (lib/estimateRevisionDetection.js) a reviewer
      // can visually compare across report refreshes to see "did this
      // proposal's content change" — never a verified-delivery claim.
      qb_estimate_number: est.qb_estimate_number,
      qb_estimate_id: est.qb_estimate_id,
      estimate_date: est.estimate_date,
      estimate_amount: est.estimate_amount,
      proposal_approval_status: est.estimate_status,
      current_revision_identifier: est.proposal_fingerprint ? est.proposal_fingerprint.slice(0, 12) : null,
      has_baseline: !!est.proposal_fingerprint,
      // Raw QuickBooks evidence from the OLD, superseded EmailStatus-based
      // trigger — kept for reference/diagnostics only; the report's own
      // `state`/enrollment fields below never derive from this alone.
      qb_email_status: est.qb_email_status || null,
      qb_email_delivery_time: est.qb_email_delivery_time || null,
    };

    const { rows: seqRows } = await db.query(
      `SELECT id, status, estimate_sent_confirmed_at, enrollment_method, proposal_role,
              stopped_reason, stopped_at, paused_reason, paused_at
         FROM estimate_followup_sequences
        WHERE lead_id = $1 AND handoff_estimate_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [est.lead_id, est.estimate_id]
    );
    if (seqRows.length) {
      const seq = seqRows[0];
      let nextStep = null;
      let lastStep = null;
      if (seq.status === 'active' || seq.status === 'paused') {
        const { rows: stepRows } = await db.query(
          `SELECT step_number, template_key, due_at FROM estimate_followup_steps
            WHERE sequence_id = $1 AND status = 'pending' ORDER BY due_at ASC LIMIT 1`,
          [seq.id]
        );
        nextStep = stepRows[0] || null;
      }
      const { rows: lastSentRows } = await db.query(
        `SELECT step_number, template_key, sent_at FROM estimate_followup_steps
          WHERE sequence_id = $1 AND status = 'sent' ORDER BY sent_at DESC LIMIT 1`,
        [seq.id]
      );
      lastStep = lastSentRows[0] || null;
      // Reverse lookup: is THIS sequence itself the replacement for an
      // earlier, superseded one (never the other direction — a sequence
      // only ever points FORWARD via its own superseded_by_sequence_id).
      const { rows: priorRows } = await db.query(
        `SELECT id FROM estimate_followup_sequences WHERE superseded_by_sequence_id = $1`,
        [seq.id]
      );
      leads.push({
        ...base,
        state: 'already_enrolled',
        sequence_id: seq.id,
        sequence_status: seq.status,
        proposal_role: seq.proposal_role,
        // "qualifying sync timestamp" — deliberately NEVER labeled
        // "verified email delivery": for the new auto_qb_sync_revision
        // method this is the sync-detection instant, not a delivery proof.
        qualifying_sync_timestamp: seq.estimate_sent_confirmed_at,
        enrollment_method: seq.enrollment_method,
        previous_superseded_sequence_id: priorRows[0] ? priorRows[0].id : null,
        stop_reason: seq.stopped_reason || null,
        stopped_at: seq.stopped_at || null,
        pause_reason: seq.paused_reason || null,
        last_follow_up: lastStep ? { stepNumber: lastStep.step_number, templateKey: lastStep.template_key, sentAt: lastStep.sent_at } : null,
        next_scheduled_step: nextStep ? { stepNumber: nextStep.step_number, templateKey: nextStep.template_key, dueAt: nextStep.due_at } : null,
      });
      continue;
    }
    const elig = await eligibility.checkEligibilityForEnrollment({ leadId: est.lead_id, handoffEstimateId: est.estimate_id });
    if (!elig.eligible) {
      leads.push({
        ...base, state: 'not_eligible', reasons: elig.reasons,
        qualifying_sync_timestamp: null, enrollment_method: null, next_scheduled_step: null,
      });
      continue;
    }

    // Eligible to enroll, AND the new sync-based trigger already has a
    // 'pending_enrollment' revision event recorded for this estimate — is
    // it actually about to be picked up by runSyncRevisionEnrollmentScan,
    // or would the activation-cutoff/max-age safeguard hold it? Checked
    // against the event's own detected_at, exactly like the real scan
    // does — never against "now."
    const { rows: pendingEventRows } = await db.query(
      `SELECT detected_at FROM estimate_revision_events WHERE qb_estimate_id = $1 AND outcome = 'pending_enrollment' ORDER BY detected_at DESC LIMIT 1`,
      [est.qb_estimate_id]
    );
    if (pendingEventRows.length) {
      const detectedAtMs = new Date(pendingEventRows[0].detected_at).getTime();
      const timing = activationCutoff.classifyEnrollmentTiming({ sentAtMs: detectedAtMs, cutoff });
      if (!timing.autoEligible) {
        leads.push({
          ...base,
          state: 'historical_excluded_requires_manual_enrollment',
          reasons: timing.reasons,
          historical_age_days: Math.round(timing.ageDays),
          qualifying_sync_timestamp: pendingEventRows[0].detected_at,
          enrollment_method: null, next_scheduled_step: null,
        });
        continue;
      }
      leads.push({
        ...base,
        state: 'pending_sync_enrollment',
        reasons: [],
        qualifying_sync_timestamp: pendingEventRows[0].detected_at,
        enrollment_method: null, next_scheduled_step: null,
      });
      continue;
    }

    // Also check the OLD EmailStatus-based trigger's own evidence — the
    // function it still feeds (runAutoEnrollmentScan) is superseded but
    // not deleted, so an estimate with real EmailSent evidence and no
    // pending sync event yet (e.g. this exact tick hasn't run) is still
    // correctly previewed as eligible/historical via that path.
    const evidence = estimateSentDetection.classifyQbSentEvidence({
      EmailStatus: est.qb_email_status,
      DeliveryInfo: { DeliveryTime: est.qb_email_delivery_time },
    });
    if (evidence.confirmed) {
      const sentAtMs = new Date(evidence.sentAt).getTime();
      const timing = activationCutoff.classifyEnrollmentTiming({ sentAtMs, cutoff });
      if (!timing.autoEligible) {
        leads.push({
          ...base,
          state: 'historical_excluded_requires_manual_enrollment',
          reasons: timing.reasons,
          historical_age_days: Math.round(timing.ageDays),
          qualifying_sync_timestamp: null, enrollment_method: null, next_scheduled_step: null,
        });
        continue;
      }
    }

    leads.push({
      ...base,
      state: 'eligible_awaiting_sent_confirmation',
      reasons: [],
      qualifying_sync_timestamp: null,
      enrollment_method: null,
      next_scheduled_step: null,
    });
  }

  const byState = leads.reduce((acc, l) => { acc[l.state] = (acc[l.state] || 0) + 1; return acc; }, {});
  return {
    generated_at: new Date().toISOString(),
    total: leads.length,
    unique_customers: uniqueLeadIds.size,
    by_state: byState,
    activation_cutoff: cutoff,
    pending_estimates_without_baseline: pendingEstimatesWithoutBaseline,
    leads,
  };
}

module.exports = {
  MAX_STEP_ATTEMPTS,
  computeStepDueDates,
  businessHourClamp,
  isDryRunDefault,
  isDryRunEffective,
  getLiveSendAllowlist,
  isAllowedToLiveSend,
  enroll,
  manualEnroll,
  confirmEstimateSent,
  getSequenceForLead,
  getStepsForSequence,
  pauseSequence,
  resumeSequence,
  stopSequence,
  stopActiveSequencesForLead,
  unsubscribeByToken,
  unsubscribeUrlFor,
  unsubscribeTokenForSequence,
  hashUnsubscribeToken,
  processEstimateFollowups,
  getDryRunEligibilityReport,
  runAutoEnrollmentScan,
  runSyncRevisionEnrollmentScan,
  recordRevisionIfQualifying,
};
