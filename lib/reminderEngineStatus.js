/* eslint-disable no-undef */
/**
 * reminderEngineStatus — real, CRM-facing operational status for the
 * appointment reminder engine (December 2026 — Settings > Automations >
 * Appointment Reminders redesign).
 *
 * Previously the "Reminder Engine Status" card always showed a static red
 * warning ("Reminder delivery is handled by the Railway reminder service")
 * regardless of whether the engine was actually healthy, and its "Run
 * Reminder Check Now" button called a nonexistent `/reminders/test`
 * endpoint (a leftover from a pre-Railway/Base44-era implementation — this
 * backend has never had that route) — meaning the button always failed and
 * the card carried zero real operational information.
 *
 * This module reuses, rather than reinvents, the EXISTING monitoring data:
 *   - `lib/reminderHealth.js`'s `reminder_runs` singleton row, the same
 *     table `lib/monitoring/healthProbes.js#checkReminderHeartbeat` already
 *     reads for the production watchdog.
 *   - The exact same staleness threshold and consecutive-failure cutoff the
 *     watchdog uses (read from `lib/monitoring/serviceInventory.js`'s own
 *     `reminder-worker` entry), so this card and the watchdog can never
 *     silently disagree about what "healthy" means.
 *
 * `runSafeDiagnosticCheck` is the one new piece of logic: a CRM-admin-JWT
 * reachable equivalent of the pre-existing, X-Worker-Secret-gated
 * `POST /api/v1/cron/run-reminder-engine` (routes/cronJobs.js) — which the
 * browser can never call directly, since exposing WORKER_SECRET to the
 * browser is never acceptable. It calls the exact same two engine
 * functions with the exact same unconditional `dryRun: true` forced,
 * matching that route's own safety comment verbatim: `artistic-
 * determination` (reminderWorker.js) remains the ONE canonical execution
 * path for a real send; this is diagnostic-only and never provides a
 * second production send path, so clicking "Run Reminder Check Now"
 * repeatedly can never send a duplicate customer reminder.
 */
'use strict';

const db = require('../db/client');
const health = require('./reminderHealth');
const { getService } = require('./monitoring/serviceInventory');

const REMINDER_WORKER_SERVICE_ID = 'reminder-worker';
const DEFAULT_STALE_THRESHOLD_MS = 70 * 60 * 1000; // mirrors serviceInventory.js's own fallback shape

async function getPendingCounts() {
  // "Pending" here means genuine retry/in-flight work right now. This table
  // has no literal 'pending' status in practice -- every real claim is
  // inserted straight into 'processing' (lib/reminderEngine.js#claimFresh),
  // so a raw COUNT(status='pending') would always read zero and mislead an
  // operator into thinking nothing is ever queued. Instead this counts the
  // two states that actually represent outstanding work: a claim currently
  // being worked (a live lease) and a claim that failed and is waiting out
  // its backoff before the next retry attempt.
  try {
    const { rows } = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'processing' AND lease_expires_at > NOW()) AS processing,
         COUNT(*) FILTER (WHERE status = 'failed' AND lease_expires_at > NOW()) AS awaiting_retry
       FROM reminder_claims`
    );
    return {
      processing: Number(rows[0]?.processing || 0),
      awaitingRetry: Number(rows[0]?.awaiting_retry || 0),
      available: true,
    };
  } catch (e) {
    // Never let a failure here take down the rest of the status response --
    // the reminder_runs-derived fields above are the primary signal.
    return { processing: 0, awaitingRetry: 0, available: false, error: e.message };
  }
}

async function getEngineStatus() {
  const runRow = await health.getHealth();
  const service = getService(REMINDER_WORKER_SERVICE_ID);
  const staleThresholdMs = (service && service.staleThresholdMs) || DEFAULT_STALE_THRESHOLD_MS;

  const hasEverRun = !!runRow.last_run_at;
  const lastSuccessMs = runRow.last_successful_run_at ? new Date(runRow.last_successful_run_at).getTime() : 0;
  const ageMs = lastSuccessMs ? Date.now() - lastSuccessMs : null;
  const consecutiveFailures = runRow.consecutive_failures || 0;
  const gmailCredentialsLock = !!runRow.gmail_credentials_lock;

  const isStale = ageMs == null || ageMs > staleThresholdMs;
  // Mirrors healthProbes.js#checkReminderHeartbeat's own cutoff exactly --
  // this card must never report "healthy" in a case the watchdog itself
  // would flag.
  const hasExcessiveFailures = consecutiveFailures >= 3;

  let state;
  if (!hasEverRun) state = 'unknown';
  else if (isStale || hasExcessiveFailures || gmailCredentialsLock) state = 'unhealthy';
  else state = 'healthy';

  const pending = await getPendingCounts();

  return {
    state, // 'healthy' | 'unhealthy' | 'unknown'
    hasEverRun,
    lastRunAt: runRow.last_run_at || null,
    lastRunStatus: runRow.last_run_status || null,
    lastSuccessfulRunAt: runRow.last_successful_run_at || null,
    ageMs,
    staleThresholdMs,
    lastReminderSentAt: runRow.last_reminder_sent_at || null,
    lastReminderLeadId: runRow.last_reminder_lead_id || null,
    lastReminderWindow: runRow.last_reminder_window || null,
    consecutiveFailures,
    lastRunError: runRow.last_run_error || null,
    lastRunErrorType: runRow.last_run_error_type || null,
    gmailStatus: runRow.gmail_status || 'unknown',
    gmailCredentialsLock,
    pending,
  };
}

async function runSafeDiagnosticCheck({ triggeredBy = 'admin-ui' } = {}) {
  const engine = require('./reminderEngine');
  const phoneEngine = require('./phoneCallReminders');
  // FORCED dryRun=true, unconditionally -- never accepts a caller-supplied
  // override. See this file's own header for why.
  const appointment = await engine.processReminders({ dryRun: true, triggeredBy });
  const phone = await phoneEngine.processPhoneCallReminders({ dryRun: true, triggeredBy });
  return { ok: true, appointment, phone };
}

module.exports = { getEngineStatus, runSafeDiagnosticCheck };
