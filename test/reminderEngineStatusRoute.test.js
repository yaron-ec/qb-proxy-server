/* eslint-disable no-undef */
'use strict';

/**
 * reminderEngineStatusRoute.test.js — HTTP-level coverage for
 * routes/reminderEngineStatus.js (December 2026): the new, CRM-admin-
 * authenticated GET /api/v1/reminder-engine-status and
 * POST /api/v1/reminder-engine-status/check routes, replacing the
 * Appointment Reminder Engine Status card's previous, nonexistent
 * `/reminders/test` call (a leftover from a pre-Railway implementation —
 * this backend never had that route, so the button always failed).
 *
 * Same convention as test/reminderDiagnosticsRoute.test.js — a real Express
 * server, real HTTP requests via fetch, lib/rbac stubbed so this file can
 * focus on proving the route is actually wired through requireAuth +
 * requireAdmin and correctly delegates to lib/reminderEngineStatus.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

const activeServers = [];

async function startServer({ authAllows = true, statusImpl, checkImpl } = {}) {
  const unstubs = [
    stubModule('lib/rbac', {
      requireAuth: (req, res, next) => {
        if (!authAllows) return res.status(401).json({ error: 'not authenticated' });
        req.user = { role: 'admin', email: 'admin@example.com' };
        next();
      },
      requireAdmin: (req, res, next) => {
        if (!authAllows) return res.status(403).json({ error: 'forbidden' });
        next();
      },
    }),
    stubModule('lib/reminderEngineStatus', {
      getEngineStatus: statusImpl || (async () => ({ state: 'healthy' })),
      runSafeDiagnosticCheck: checkImpl || (async () => ({ ok: true, appointment: {}, phone: {} })),
    }),
  ];

  delete require.cache[require.resolve(path.join(ROOT, 'routes/reminderEngineStatus'))];
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/v1', require(path.join(ROOT, 'routes/reminderEngineStatus')));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  activeServers.push({ server, unstubs });
  return `http://127.0.0.1:${server.address().port}`;
}

test.after(async () => {
  await Promise.all(activeServers.map(({ server, unstubs }) => {
    unstubs.forEach((u) => u());
    return new Promise((r) => server.close(r));
  }));
});

test('GET /api/v1/reminder-engine-status: delegates to getEngineStatus and returns its result verbatim', async () => {
  const base = await startServer({ statusImpl: async () => ({ state: 'unhealthy', consecutiveFailures: 4 }) });
  const res = await fetch(`${base}/api/v1/reminder-engine-status`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.state, 'unhealthy');
  assert.strictEqual(body.consecutiveFailures, 4);
});

test('GET /api/v1/reminder-engine-status: not authenticated -> 401, never reaches getEngineStatus', async () => {
  let called = false;
  const base = await startServer({ authAllows: false, statusImpl: async () => { called = true; return {}; } });
  const res = await fetch(`${base}/api/v1/reminder-engine-status`);
  assert.strictEqual(res.status, 401);
  assert.strictEqual(called, false);
});

test('GET /api/v1/reminder-engine-status: a thrown error surfaces as 500 reminder_engine_status_failed', async () => {
  const base = await startServer({ statusImpl: async () => { throw new Error('db unavailable'); } });
  const res = await fetch(`${base}/api/v1/reminder-engine-status`);
  assert.strictEqual(res.status, 500);
  const body = await res.json();
  assert.strictEqual(body.error, 'reminder_engine_status_failed');
});

test('POST /api/v1/reminder-engine-status/check: delegates to runSafeDiagnosticCheck and returns its result verbatim', async () => {
  let calledWith = null;
  const base = await startServer({
    checkImpl: async (opts) => { calledWith = opts; return { ok: true, appointment: { stats: { eligible: 2 } }, phone: { stats: { eligible: 0 } } }; },
  });
  const res = await fetch(`${base}/api/v1/reminder-engine-status/check`, { method: 'POST' });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.appointment.stats.eligible, 2);
  // Proves the caller's identity is threaded through for traceability, but
  // never used to vary dry-run safety (that's enforced inside the lib
  // module itself, covered by test/reminderEngineStatus.test.js).
  assert.match(calledWith.triggeredBy, /^admin-ui:admin@example\.com$/);
});

test('POST /api/v1/reminder-engine-status/check: not authenticated -> 401, never reaches runSafeDiagnosticCheck', async () => {
  let called = false;
  const base = await startServer({ authAllows: false, checkImpl: async () => { called = true; return {}; } });
  const res = await fetch(`${base}/api/v1/reminder-engine-status/check`, { method: 'POST' });
  assert.strictEqual(res.status, 401);
  assert.strictEqual(called, false);
});

test('POST /api/v1/reminder-engine-status/check: a thrown error surfaces as 500 reminder_engine_check_failed', async () => {
  const base = await startServer({ checkImpl: async () => { throw new Error('engine crashed'); } });
  const res = await fetch(`${base}/api/v1/reminder-engine-status/check`, { method: 'POST' });
  assert.strictEqual(res.status, 500);
  const body = await res.json();
  assert.strictEqual(body.error, 'reminder_engine_check_failed');
});

test('source-level: both routes are wired through requireAuth THEN requireAdmin before the handler — never reachable without both', () => {
  const source = fs.readFileSync(path.join(ROOT, 'routes/reminderEngineStatus.js'), 'utf8');
  assert.match(source, /router\.get\('\/reminder-engine-status',\s*requireAuth,\s*requireAdmin,/);
  assert.match(source, /router\.post\('\/reminder-engine-status\/check',\s*requireAuth,\s*requireAdmin,/);
});

test('source-level: the route is mounted in server.js', () => {
  const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(source, /app\.use\('\/api\/v1',\s*require\('\.\/routes\/reminderEngineStatus'\)\);/);
});

test('source-level: the frontend never references the X-Worker-Secret-gated cron endpoint or WORKER_SECRET', () => {
  const apiClientPath = path.join(ROOT, 'crm-frontend', 'src', 'api', 'railway', 'reminderEngineStatus.js');
  const apiClient = fs.readFileSync(apiClientPath, 'utf8');
  assert.doesNotMatch(apiClient, /run-reminder-engine/);
  assert.doesNotMatch(apiClient, /WORKER_SECRET/);
  assert.match(apiClient, /\/reminder-engine-status/);
});
