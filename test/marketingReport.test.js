/* eslint-disable no-undef */
/**
 * marketingReport.test.js — GET /api/v1/marketing/growth-report
 * (December 2026 Marketing Dashboard navigation reorganization).
 *
 * Proves the ROUTE correctly:
 *   1. Requires auth (401 with no bearer token).
 *   2. Requires admin role (403 for a non-admin token, including a
 *      campaign-manager-only user -- this is deliberately NOT gated the
 *      same way as Email Campaigns).
 *   3. Reports `not_configured` when CRM_REPORT_TOKEN is unset/too short,
 *      never attempting the upstream call.
 *   4. On a real upstream 200, forwards the parsed JSON body under `data`.
 *   5. Classifies 401/429/502/503 and an unexpected status from upstream
 *      into typed, generic reasons -- never forwarding the upstream body.
 *   6. Never includes the token value anywhere in any response.
 *   7. Clamps the `days` query param into [7, 120].
 *
 * Run: node --test test/marketingReport.test.js
 */
'use strict';

process.env.RAILWAY_JWT_SECRET = 'test-jwt-secret-at-least-32-chars-long!!';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const express = require('express');

const { issueAccessToken } = require('../lib/authService');

const router = require('../routes/marketingReport');

function buildApp() {
  const app = express();
  app.use('/api/v1/marketing', router);
  return app;
}

async function withServer(fn) {
  const server = http.createServer(buildApp());
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  try {
    return await fn(`http://localhost:${port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const adminToken = issueAccessToken({ id: 'admin-1', email: 'admin@test.example', role: 'admin', full_name: 'Test Admin' });
const repToken = issueAccessToken({ id: 'rep-1', email: 'rep@test.example', role: 'sales_rep', full_name: 'Test Rep' });

const REAL_TOKEN = 'a'.repeat(40);
let originalToken;
let originalFetch;
let lastFetchCall;

beforeEach(() => {
  originalToken = process.env.CRM_REPORT_TOKEN;
  originalFetch = global.fetch;
  lastFetchCall = null;
});

afterEach(() => {
  if (originalToken === undefined) delete process.env.CRM_REPORT_TOKEN;
  else process.env.CRM_REPORT_TOKEN = originalToken;
  global.fetch = originalFetch;
});

// global.fetch is process-wide -- the test's own HTTP client (fetching the
// local in-process server) and the route's own upstream call both go
// through it. Only intercept calls to the real upstream host; let every
// other call (the local test server) through to the real fetch.
function mockUpstream(handler) {
  global.fetch = (url, opts) => {
    if (typeof url === 'string' && url.startsWith('https://ecconstructiongroup.com')) {
      lastFetchCall = { url, opts };
      return handler(url, opts);
    }
    return originalFetch(url, opts);
  };
}

describe('GET /api/v1/marketing/growth-report', () => {
  test('rejects requests with no bearer token (401)', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/v1/marketing/growth-report`);
      assert.strictEqual(res.status, 401);
    });
  });

  test('rejects a non-admin token (403), including a sales_rep', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/v1/marketing/growth-report`, { headers: { Authorization: `Bearer ${repToken}` } });
      assert.strictEqual(res.status, 403);
    });
  });

  test('reports not_configured when CRM_REPORT_TOKEN is unset, without calling fetch', async () => {
    delete process.env.CRM_REPORT_TOKEN;
    let fetchCalled = false;
    mockUpstream(async () => { fetchCalled = true; throw new Error('should not be called'); });
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/v1/marketing/growth-report`, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.ok, false);
      assert.strictEqual(body.reason, 'not_configured');
      assert.strictEqual(fetchCalled, false);
    });
  });

  test('reports not_configured when CRM_REPORT_TOKEN is too short', async () => {
    process.env.CRM_REPORT_TOKEN = 'short';
    mockUpstream(async () => { throw new Error('should not be called'); });
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/v1/marketing/growth-report`, { headers: { Authorization: `Bearer ${adminToken}` } });
      const body = await res.json();
      assert.strictEqual(body.reason, 'not_configured');
    });
  });

  test('on a real upstream 200, forwards the parsed JSON body under data, with the correct Bearer header and days param', async () => {
    process.env.CRM_REPORT_TOKEN = REAL_TOKEN;
    const upstreamBody = { version: 1, generated_at: '2026-12-11T00:00:00Z', campaigns: [] };
    mockUpstream(async () => ({ status: 200, json: async () => upstreamBody }));
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/v1/marketing/growth-report?days=30`, { headers: { Authorization: `Bearer ${adminToken}` } });
      const body = await res.json();
      assert.strictEqual(body.ok, true);
      assert.deepStrictEqual(body.data, upstreamBody);
      assert.ok(body.fetched_at);
      assert.ok(lastFetchCall.url.includes('days=30'));
      assert.ok(lastFetchCall.url.startsWith('https://ecconstructiongroup.com/api/report/growth'));
      assert.strictEqual(lastFetchCall.opts.headers.Authorization, `Bearer ${REAL_TOKEN}`);
    });
  });

  test('defaults days to 60 and clamps out-of-range values into [7, 120]', async () => {
    process.env.CRM_REPORT_TOKEN = REAL_TOKEN;
    mockUpstream(async () => ({ status: 200, json: async () => ({}) }));
    await withServer(async (base) => {
      await fetch(`${base}/api/v1/marketing/growth-report`, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.ok(lastFetchCall.url.includes('days=60'));

      await fetch(`${base}/api/v1/marketing/growth-report?days=1`, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.ok(lastFetchCall.url.includes('days=7'));

      await fetch(`${base}/api/v1/marketing/growth-report?days=9999`, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.ok(lastFetchCall.url.includes('days=120'));
    });
  });

  for (const [status, reason] of [[401, 'upstream_unauthorized'], [429, 'upstream_rate_limited'], [502, 'upstream_unavailable'], [503, 'not_configured'], [500, 'upstream_unexpected']]) {
    test(`classifies a real upstream ${status} as reason=${reason}, without forwarding the upstream body`, async () => {
      process.env.CRM_REPORT_TOKEN = REAL_TOKEN;
      mockUpstream(async () => ({ status, json: async () => ({ secret: 'upstream-internal-detail' }) }));
      await withServer(async (base) => {
        const res = await fetch(`${base}/api/v1/marketing/growth-report`, { headers: { Authorization: `Bearer ${adminToken}` } });
        const body = await res.json();
        assert.strictEqual(body.ok, false);
        assert.strictEqual(body.reason, reason);
        assert.ok(!JSON.stringify(body).includes('upstream-internal-detail'));
      });
    });
  }

  test('a network/timeout failure is reported as a generic, typed reason, never thrown to the client', async () => {
    process.env.CRM_REPORT_TOKEN = REAL_TOKEN;
    mockUpstream(async () => { throw new Error('connect ECONNREFUSED'); });
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/v1/marketing/growth-report`, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.ok, false);
      assert.strictEqual(body.reason, 'upstream_unexpected');
    });
  });

  test('never includes the configured token value anywhere in the response body', async () => {
    process.env.CRM_REPORT_TOKEN = REAL_TOKEN;
    mockUpstream(async () => ({ status: 200, json: async () => ({ ok: true }) }));
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/v1/marketing/growth-report`, { headers: { Authorization: `Bearer ${adminToken}` } });
      const text = await res.text();
      assert.ok(!text.includes(REAL_TOKEN));
    });
  });
});
