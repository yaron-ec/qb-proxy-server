/* eslint-disable no-undef */
'use strict';

/**
 * emailHardBouncesRoute.test.js — HTTP-level coverage for
 * routes/emailHardBounces.js (December 2026 "holiday campaign invalid
 * addresses" request): the new admin/manager-visible, admin-only-resolve
 * universal hard-bounce suppression routes.
 *
 * Same convention as test/reminderDiagnosticsRoute.test.js — a real
 * Express server, real HTTP requests via fetch, no TEST_DATABASE_URL
 * needed. lib/rbac and db/client are stubbed; the real
 * lib/emailSuppression.js module is used so its own role in building the
 * response is exercised, with only its db calls faked via the stubbed
 * db/client.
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

const activeServers = [];

async function startServer({ role = 'admin', queryImpl } = {}) {
  const unstubs = [
    stubModule('lib/rbac', {
      requireAuth: (req, res, next) => { req.user = { role, email: 'test@example.com' }; next(); },
      requireRole: (...roles) => (req, res, next) => {
        if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'forbidden: insufficient role' });
        next();
      },
      requireAdmin: (req, res, next) => {
        if (req.user.role !== 'admin') return res.status(403).json({ error: 'forbidden: insufficient role' });
        next();
      },
    }),
    stubModule('db/client', {
      query: queryImpl || (async () => ({ rows: [] })),
    }),
  ];

  delete require.cache[require.resolve(path.join(ROOT, 'lib/emailSuppression'))];
  delete require.cache[require.resolve(path.join(ROOT, 'routes/emailHardBounces'))];
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/v1', require(path.join(ROOT, 'routes/emailHardBounces')));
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

test('GET /api/v1/email-hard-bounces: admin can list active suppressions', async () => {
  const base = await startServer({
    role: 'admin',
    queryImpl: async (sql) => {
      if (/FROM email_hard_bounces b/.test(sql)) {
        return { rows: [{ id: '1', email: 'bad@example.com', status: 'active' }] };
      }
      return { rows: [] };
    },
  });
  const res = await fetch(`${base}/api/v1/email-hard-bounces`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.count, 1);
  assert.strictEqual(body.items[0].email, 'bad@example.com');
});

test('GET /api/v1/email-hard-bounces: manager can also list (read-only visibility)', async () => {
  const base = await startServer({ role: 'manager', queryImpl: async () => ({ rows: [] }) });
  const res = await fetch(`${base}/api/v1/email-hard-bounces`);
  assert.strictEqual(res.status, 200);
});

test('GET /api/v1/email-hard-bounces: sales_rep is forbidden', async () => {
  const base = await startServer({ role: 'sales_rep' });
  const res = await fetch(`${base}/api/v1/email-hard-bounces`);
  assert.strictEqual(res.status, 403);
});

test('POST /api/v1/email-hard-bounces/:id/resolve: manager is forbidden — resolving requires admin', async () => {
  const base = await startServer({ role: 'manager' });
  const res = await fetch(`${base}/api/v1/email-hard-bounces/some-id/resolve`, { method: 'POST' });
  assert.strictEqual(res.status, 403);
});

test('POST /api/v1/email-hard-bounces/:id/resolve: admin resolving an unknown id returns 404', async () => {
  const base = await startServer({ role: 'admin', queryImpl: async () => ({ rows: [] }) });
  const res = await fetch(`${base}/api/v1/email-hard-bounces/missing-id/resolve`, { method: 'POST' });
  assert.strictEqual(res.status, 404);
});

test('POST /api/v1/leads/:id/email-suppression/resolve: lead with no email on file returns 400', async () => {
  const base = await startServer({
    role: 'admin',
    queryImpl: async (sql) => {
      if (/SELECT email FROM leads WHERE id/.test(sql)) return { rows: [{ email: null }] };
      return { rows: [] };
    },
  });
  const res = await fetch(`${base}/api/v1/leads/lead-1/email-suppression/resolve`, { method: 'POST' });
  assert.strictEqual(res.status, 400);
  const body = await res.json();
  assert.strictEqual(body.error, 'no_email_on_lead');
});

test('POST /api/v1/leads/:id/email-suppression/resolve: sales_rep is forbidden — resolving requires admin', async () => {
  const base = await startServer({ role: 'sales_rep' });
  const res = await fetch(`${base}/api/v1/leads/lead-1/email-suppression/resolve`, { method: 'POST' });
  assert.strictEqual(res.status, 403);
});
