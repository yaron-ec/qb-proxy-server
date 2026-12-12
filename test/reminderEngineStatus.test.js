/* eslint-disable no-undef */
'use strict';

/**
 * reminderEngineStatus.test.js — pure unit coverage for
 * lib/reminderEngineStatus.js (December 2026 Appointment Reminder Engine
 * Status redesign). Proves the health-state classification mirrors
 * lib/monitoring/healthProbes.js#checkReminderHeartbeat's own thresholds
 * exactly (never a second, independently-drifting definition of
 * "healthy"), that a DB failure in the pending-counts query degrades
 * gracefully rather than taking down the whole status response, and that
 * runSafeDiagnosticCheck always forces dryRun=true regardless of what
 * (if anything) a caller might try to pass.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

function loadFresh({ healthRow, queryImpl, service } = {}) {
  const unstubs = [
    stubModule('db/client', {
      query: queryImpl || (async () => ({ rows: [{ processing: 0, awaiting_retry: 0 }] })),
    }),
    stubModule('lib/reminderHealth', {
      getHealth: async () => healthRow || {},
    }),
    stubModule('lib/monitoring/serviceInventory', {
      getService: (id) => (id === 'reminder-worker' ? (service || { staleThresholdMs: 70 * 60 * 1000 }) : undefined),
    }),
  ];
  delete require.cache[require.resolve(path.join(ROOT, 'lib/reminderEngineStatus'))];
  const mod = require(path.join(ROOT, 'lib/reminderEngineStatus'));
  return { mod, restore: () => unstubs.forEach((u) => u()) };
}

test('getEngineStatus: never run yet -> state "unknown", never falsely "healthy" or "unhealthy"', async () => {
  const { mod, restore } = loadFresh({ healthRow: {} });
  try {
    const status = await mod.getEngineStatus();
    assert.strictEqual(status.state, 'unknown');
    assert.strictEqual(status.hasEverRun, false);
  } finally { restore(); }
});

test('getEngineStatus: recent successful run, zero failures, no Gmail lock -> "healthy"', async () => {
  const { mod, restore } = loadFresh({
    healthRow: {
      last_run_at: new Date().toISOString(),
      last_run_status: 'success',
      last_successful_run_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(), // 5 min ago
      consecutive_failures: 0,
      gmail_credentials_lock: false,
      gmail_status: 'ok',
    },
  });
  try {
    const status = await mod.getEngineStatus();
    assert.strictEqual(status.state, 'healthy');
  } finally { restore(); }
});

test('getEngineStatus: last successful run older than the stale threshold -> "unhealthy" (mirrors the watchdog\'s own cutoff)', async () => {
  const { mod, restore } = loadFresh({
    healthRow: {
      last_run_at: new Date().toISOString(),
      last_successful_run_at: new Date(Date.now() - 80 * 60 * 1000).toISOString(), // 80 min ago, > 70 min threshold
      consecutive_failures: 0,
      gmail_credentials_lock: false,
    },
    service: { staleThresholdMs: 70 * 60 * 1000 },
  });
  try {
    const status = await mod.getEngineStatus();
    assert.strictEqual(status.state, 'unhealthy');
    assert.ok(status.ageMs > status.staleThresholdMs);
  } finally { restore(); }
});

test('getEngineStatus: 3+ consecutive failures -> "unhealthy" even with a recent last_successful_run_at (mirrors checkReminderHeartbeat\'s own cutoff of 3)', async () => {
  const { mod, restore } = loadFresh({
    healthRow: {
      last_run_at: new Date().toISOString(),
      last_successful_run_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      consecutive_failures: 3,
    },
  });
  try {
    const status = await mod.getEngineStatus();
    assert.strictEqual(status.state, 'unhealthy');
  } finally { restore(); }
});

test('getEngineStatus: 2 consecutive failures (below the cutoff) with a recent success -> still "healthy"', async () => {
  const { mod, restore } = loadFresh({
    healthRow: {
      last_run_at: new Date().toISOString(),
      last_successful_run_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      consecutive_failures: 2,
    },
  });
  try {
    const status = await mod.getEngineStatus();
    assert.strictEqual(status.state, 'healthy');
  } finally { restore(); }
});

test('getEngineStatus: Gmail credentials lock active -> "unhealthy" regardless of a recent successful run', async () => {
  const { mod, restore } = loadFresh({
    healthRow: {
      last_run_at: new Date().toISOString(),
      last_successful_run_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      consecutive_failures: 0,
      gmail_credentials_lock: true,
      gmail_status: 'credentials_invalid',
    },
  });
  try {
    const status = await mod.getEngineStatus();
    assert.strictEqual(status.state, 'unhealthy');
    assert.strictEqual(status.gmailCredentialsLock, true);
  } finally { restore(); }
});

test('getEngineStatus: real failure/error detail is surfaced verbatim, never discarded', async () => {
  const { mod, restore } = loadFresh({
    healthRow: {
      last_run_at: new Date().toISOString(),
      consecutive_failures: 4,
      last_run_error: 'ECONNREFUSED to Gmail API',
      last_run_error_type: 'network_error',
    },
  });
  try {
    const status = await mod.getEngineStatus();
    assert.strictEqual(status.lastRunError, 'ECONNREFUSED to Gmail API');
    assert.strictEqual(status.lastRunErrorType, 'network_error');
    assert.strictEqual(status.state, 'unhealthy');
  } finally { restore(); }
});

test('getEngineStatus: pending counts come from a real query, surfaced as processing/awaitingRetry', async () => {
  const { mod, restore } = loadFresh({
    healthRow: { last_run_at: new Date().toISOString(), last_successful_run_at: new Date().toISOString(), consecutive_failures: 0 },
    queryImpl: async () => ({ rows: [{ processing: 2, awaiting_retry: 1 }] }),
  });
  try {
    const status = await mod.getEngineStatus();
    assert.deepStrictEqual(status.pending, { processing: 2, awaitingRetry: 1, available: true });
  } finally { restore(); }
});

test('getEngineStatus: a failure in the pending-counts query degrades gracefully (available:false) rather than throwing and losing the rest of the status', async () => {
  const { mod, restore } = loadFresh({
    healthRow: { last_run_at: new Date().toISOString(), last_successful_run_at: new Date().toISOString(), consecutive_failures: 0 },
    queryImpl: async () => { throw new Error('relation "reminder_claims" does not exist'); },
  });
  try {
    const status = await mod.getEngineStatus();
    assert.strictEqual(status.pending.available, false);
    assert.strictEqual(status.state, 'healthy'); // the primary signal is unaffected
  } finally { restore(); }
});

test('getEngineStatus: falls back to a sane default stale threshold when the service-inventory entry is missing (never throws)', async () => {
  const { mod, restore } = loadFresh({
    healthRow: { last_run_at: new Date().toISOString(), last_successful_run_at: new Date().toISOString(), consecutive_failures: 0 },
    service: undefined,
  });
  try {
    const status = await mod.getEngineStatus();
    assert.strictEqual(status.staleThresholdMs, 70 * 60 * 1000);
  } finally { restore(); }
});

test('runSafeDiagnosticCheck: always calls both engines with dryRun forced true, regardless of caller input', async () => {
  const calls = [];
  const unstubEngine = stubModule('lib/reminderEngine', {
    processReminders: async (opts) => { calls.push(['appointment', opts]); return { ok: true, dryRun: true, stats: { scanned: 5, eligible: 1 } }; },
  });
  const unstubPhone = stubModule('lib/phoneCallReminders', {
    processPhoneCallReminders: async (opts) => { calls.push(['phone', opts]); return { ok: true, dryRun: true, stats: { scanned: 5, eligible: 0 } }; },
  });
  delete require.cache[require.resolve(path.join(ROOT, 'lib/reminderEngineStatus'))];
  const mod = require(path.join(ROOT, 'lib/reminderEngineStatus'));
  try {
    // Even if something tried to sneak dryRun:false through, it must be ignored.
    const result = await mod.runSafeDiagnosticCheck({ triggeredBy: 'test-admin', dryRun: false });
    assert.strictEqual(calls[0][1].dryRun, true);
    assert.strictEqual(calls[1][1].dryRun, true);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.appointment.stats.eligible, 1);
  } finally {
    unstubEngine();
    unstubPhone();
  }
});
