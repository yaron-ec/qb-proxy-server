/* eslint-disable no-undef */
'use strict';

/**
 * emailCampaignsAuthScoping.test.js — HTTP-level regression coverage for a
 * severe production incident (December 2026): routes/emailCampaigns.js's
 * `router` applied `router.use(requireAuth)` with NO path argument. Since
 * this router is mounted at the BARE `/api/v1` prefix in server.js —
 * the SAME prefix several completely unrelated, non-JWT-authenticated
 * routers also share (routes/cronJobs.js's worker-secret-gated internal
 * cron self-calls; every inbound webhook) — an unscoped `router.use()`
 * with no path matches EVERY request reaching this router instance,
 * including ones it defines no route for. Since requireAuth terminates
 * the chain with a 401 instead of calling next() when there's no valid
 * Bearer JWT, this silently 401'd EVERY `/api/v1/*` request mounted AFTER
 * emailCampaigns.js in server.js that doesn't carry one — confirmed live:
 * every QB inbound-reconcile cron tick failed "missing bearer token" from
 * the moment this shipped (PR #102, Dec 8 2026) until this fix.
 *
 * This test reproduces the exact production shape: both routers mounted
 * at the identical bare prefix, in the SAME order server.js uses, and
 * proves a worker-secret-authenticated request to the cron-shaped route
 * is no longer swallowed by emailCampaigns' own auth gate — while
 * emailCampaigns' own routes still correctly require a Bearer JWT.
 */
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

// A minimal stand-in for routes/cronJobs.js's own shape: router.use'd
// worker-secret gate, mounted AFTER emailCampaigns at the same bare prefix
// — exactly server.js's real mount order (lines 1421 then 1457).
function makeCronStandIn() {
  const router = express.Router();
  router.use((req, res, next) => {
    if (req.headers['x-worker-secret'] !== 'test-worker-secret') return res.status(401).json({ error: 'unauthorized' });
    next();
  });
  router.post('/cron/qb-inbound-reconcile-incremental', (req, res) => res.json({ success: true, ok: true }));
  return router;
}

async function startServer() {
  const unstubs = [
    stubModule('lib/authService', { verifyAccessToken: () => { throw new Error('invalid token'); } }),
    stubModule('lib/notificationRecipients', { getProtectedAdminEmails: async () => new Set() }),
  ];
  delete require.cache[require.resolve(path.join(ROOT, 'routes/emailCampaigns'))];
  const { router: emailCampaignsRouter, publicRouter } = require(path.join(ROOT, 'routes/emailCampaigns'));
  const express2 = require('express');
  const app = express2();
  app.use(express2.json());
  // Exact server.js order: emailCampaigns (public then authenticated),
  // THEN the unrelated cron router — both at the bare /api/v1 prefix.
  app.use('/api/v1', publicRouter);
  app.use('/api/v1', emailCampaignsRouter);
  app.use('/api/v1', makeCronStandIn());
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { base: `http://127.0.0.1:${server.address().port}`, server, unstubs };
}

test('a worker-secret-authenticated cron request reaches its own route — never 401s with "missing bearer token" from an unrelated router sharing the same mount prefix', async () => {
  const { base, server, unstubs } = await startServer();
  try {
    const res = await fetch(`${base}/api/v1/cron/qb-inbound-reconcile-incremental`, {
      method: 'POST',
      headers: { 'x-worker-secret': 'test-worker-secret', 'Content-Type': 'application/json' },
    });
    assert.strictEqual(res.status, 200, 'the cron route must be reachable, not swallowed by emailCampaigns\' own auth gate');
    const body = await res.json();
    assert.strictEqual(body.ok, true);
  } finally {
    unstubs.forEach((u) => u());
    await new Promise((r) => server.close(r));
  }
});

test('emailCampaigns\' own routes still correctly require a Bearer JWT (the fix only narrows the SCOPE, never removes the auth)', async () => {
  const { base, server, unstubs } = await startServer();
  try {
    const res = await fetch(`${base}/api/v1/email-campaigns`, { method: 'GET' });
    assert.strictEqual(res.status, 401);
    const body = await res.json();
    assert.strictEqual(body.error, 'missing bearer token');
  } finally {
    unstubs.forEach((u) => u());
    await new Promise((r) => server.close(r));
  }
});

test('emailCampaign-templates path is also covered by the scoped auth gate', async () => {
  const { base, server, unstubs } = await startServer();
  try {
    const res = await fetch(`${base}/api/v1/email-campaign-templates`, { method: 'GET' });
    assert.strictEqual(res.status, 401);
  } finally {
    unstubs.forEach((u) => u());
    await new Promise((r) => server.close(r));
  }
});

test('source-level guard: routes/emailCampaigns.js never reverts to an unscoped router.use(requireAuth)', () => {
  const fs = require('fs');
  const src = fs.readFileSync(path.join(ROOT, 'routes/emailCampaigns.js'), 'utf8');
  assert.ok(!/^router\.use\(requireAuth\);/m.test(src), 'router.use(requireAuth) must always be scoped to a path — an unscoped call here blocks every other /api/v1 router mounted later in server.js');
  assert.ok(/router\.use\(\['\/email-campaigns', '\/email-campaign-templates'\], requireAuth\)/.test(src));
});
