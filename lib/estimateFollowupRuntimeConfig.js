/**
 * estimateFollowupRuntimeConfig — single, durable source of truth for the
 * three estimate-followup runtime flags, shared by BOTH Railway services
 * that need them: artistic-determination (reminder-worker, which actually
 * runs the send loop and the Gmail reply poll) and qb-proxy-server (the
 * API backend, which only ever READS these for CRM status display —
 * GET /estimate-followups/admin/automation-status,
 * GET /leads/:id/estimate-followup — it never gates a real send itself).
 *
 * Root cause this replaces (December 2026): each flag was previously read
 * independently via process.env on both services. Nothing kept the two
 * copies in sync, so the worker could be correctly configured while the
 * API backend's own copy silently defaulted/diverged — exactly what
 * happened: ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED was 'true' and
 * healthy on the worker but absent on qb-proxy-server, so the CRM reported
 * "reply detection not yet enabled" for every lead while the real engine
 * was running fine. Backing this with one Postgres row (app_settings,
 * the same key-value table lib/estimateFollowupActivationCutoff.js
 * already uses for a sibling piece of this subsystem's own config)
 * closes that gap structurally: both services connect to the same
 * database, so there is only one place either of them can read these
 * three values from, going forward.
 *
 * Backward-compatible by design: when the app_settings row is absent (a
 * fresh install, or before this migration has run), every getter falls
 * back to the ORIGINAL env var with its ORIGINAL default — byte-for-byte
 * the same behavior as before this module existed. Once the row is
 * seeded (db/migrations/2026-93-estimate-followup-runtime-config-seed.sql),
 * the DB value wins; the per-service env vars become inert leftovers that
 * are safe to leave in place or remove, never read again by either flag.
 *
 * Fails open to the env-var fallback on a DB read error — these are
 * reporting/activation gates, not a safety-critical write path; a
 * transient DB hiccup must never make the worker's OWN send loop (which
 * reads this via the exact same functions) throw instead of falling back
 * to its prior, safe, env-var-derived behavior.
 */
'use strict';

const db = require('../db/client');

const KEY = 'estimate_followup_runtime_flags';

function envDryRunDefault() {
  return process.env.ESTIMATE_FOLLOWUP_DRY_RUN !== 'false'; // default true (safe)
}
function envReplyDetectionDefault() {
  return process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED === 'true'; // default false
}
function envReplyNotificationsDefault() {
  return process.env.ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED === 'true'; // default false
}

async function readRow() {
  try {
    const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = $1`, [KEY]);
    return (rows[0] && rows[0].value) || null;
  } catch {
    return null; // fails open to the env-var fallback below
  }
}

/**
 * Returns the three effective flags in one call (one DB round-trip),
 * each falling back independently to its own env var when the DB row — or
 * that specific field within it — is absent. `source` marks which path
 * supplied each value, so the CRM can show definitively which one is
 * governing instead of just the resolved boolean.
 */
async function getRuntimeFlags() {
  const row = await readRow();
  const dryRun = row && typeof row.dryRun === 'boolean' ? row.dryRun : envDryRunDefault();
  const replyDetectionEnabled = row && typeof row.replyDetectionEnabled === 'boolean'
    ? row.replyDetectionEnabled : envReplyDetectionDefault();
  const replyNotificationsEnabled = row && typeof row.replyNotificationsEnabled === 'boolean'
    ? row.replyNotificationsEnabled : envReplyNotificationsDefault();
  return {
    dryRun,
    replyDetectionEnabled,
    replyNotificationsEnabled,
    source: row ? 'app_settings' : 'env_fallback',
    setBy: row ? row.setBy || null : null,
    setAt: row ? row.setAt || null : null,
  };
}

async function isDryRunEnabled() {
  return (await getRuntimeFlags()).dryRun;
}
async function isReplyDetectionEnabled() {
  return (await getRuntimeFlags()).replyDetectionEnabled;
}
async function isReplyNotificationsEnabled() {
  return (await getRuntimeFlags()).replyNotificationsEnabled;
}

/**
 * Persists an explicit operator change to one or more flags, merging onto
 * whatever is currently stored (or the env-derived defaults, if the row
 * doesn't exist yet) — never silently resets a flag the caller didn't
 * mention. `setBy` is required: this is a deliberate, attributable
 * operator action.
 */
async function setRuntimeFlags({ dryRun, replyDetectionEnabled, replyNotificationsEnabled, setBy }) {
  if (!setBy) throw new Error('setBy is required — a runtime-flag change must be attributable to a real authorized user');
  const current = await getRuntimeFlags();
  const value = {
    dryRun: typeof dryRun === 'boolean' ? dryRun : current.dryRun,
    replyDetectionEnabled: typeof replyDetectionEnabled === 'boolean' ? replyDetectionEnabled : current.replyDetectionEnabled,
    replyNotificationsEnabled: typeof replyNotificationsEnabled === 'boolean' ? replyNotificationsEnabled : current.replyNotificationsEnabled,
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

module.exports = {
  KEY,
  getRuntimeFlags,
  isDryRunEnabled,
  isReplyDetectionEnabled,
  isReplyNotificationsEnabled,
  setRuntimeFlags,
};
