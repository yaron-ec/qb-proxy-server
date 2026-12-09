/* eslint-disable no-undef */
'use strict';

/**
 * estimatePdfSync.test.js — pure unit coverage (DB + R2 stubbed) for
 * lib/estimatePdfSync.js: the shared fetch-and-persist function replacing
 * the two broken PDF-save code paths found in the December 2026
 * "stuck Saving PDF..." investigation. Every branch must end in a
 * terminal pdf_status write — 'ready' or 'failed' — except the one
 * circuit-breaker-open skip, which must leave the row untouched (never
 * burn a retry, never mark it failed for an unrelated condition).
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

function freshModule() {
  delete require.cache[require.resolve(path.join(ROOT, 'lib/estimatePdfSync'))];
  return require(path.join(ROOT, 'lib/estimatePdfSync'));
}

function fakePdfResponse({ ok = true, status = 200, bytes = Buffer.from('%PDF-1.4 fake') } = {}) {
  return {
    ok,
    status,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    text: async () => 'error body',
  };
}

test('success: fetches, uploads to R2, and marks the row ready with a served URL', async () => {
  const updates = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', {
      isConfigured: () => true,
      uploadBufferAtKey: async () => {},
    }),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 0 },
      qbApiRequest: async () => ({ res: fakePdfResponse() }),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.pdf_status, 'ready');
    const readyUpdate = updates.find((u) => u.pdf_status === 'ready');
    assert.ok(readyUpdate, 'must write a terminal ready status');
    assert.ok(readyUpdate.pdf_url.includes('/handoff-estimates/rec-1/pdf'));
    assert.ok(readyUpdate.pdf_storage_key.includes('qb-42'));
  } finally { unstubs.forEach((u) => u()); }
});

test('circuit breaker open: skipped, never marked failed, never burns a retry', async () => {
  const updates = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', { isConfigured: () => true, uploadBufferAtKey: async () => {} }),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 0 },
      qbApiRequest: async () => ({ res: { status: 'circuit_open' } }),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.skipped, true);
    assert.strictEqual(result.reason, 'circuit_open');
    assert.ok(!updates.some((u) => u.pdf_status === 'failed'), 'a breaker skip must never be recorded as a real failure');
  } finally { unstubs.forEach((u) => u()); }
});

test('QuickBooks returns a non-ok status: marked failed, retry count incremented', async () => {
  const updates = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', { isConfigured: () => true, uploadBufferAtKey: async () => {} }),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 2 },
      qbApiRequest: async () => ({ res: fakePdfResponse({ ok: false, status: 404 }) }),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.pdf_status, 'failed');
    const failedUpdate = updates.find((u) => u.pdf_status === 'failed');
    assert.strictEqual(failedUpdate.pdf_retry_count, 3);
  } finally { unstubs.forEach((u) => u()); }
});

test('R2/S3 not configured: a real, terminal failure — never left stuck at pending/syncing', async () => {
  const updates = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', { isConfigured: () => false }),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 0 },
      qbApiRequest: async () => ({ res: fakePdfResponse() }),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'storage_not_configured');
    assert.ok(updates.some((u) => u.pdf_status === 'failed'));
  } finally { unstubs.forEach((u) => u()); }
});

test('no qb_estimate_id on the row: failed immediately, no network call attempted', async () => {
  let called = false;
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async () => {} }),
    stubModule('lib/r2Client', { isConfigured: () => true }),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: null },
      qbApiRequest: async () => { called = true; return { res: fakePdfResponse() }; },
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.pdf_status, 'failed');
    assert.strictEqual(result.reason, 'no_qb_estimate_id');
    assert.strictEqual(called, false);
  } finally { unstubs.forEach((u) => u()); }
});

test('deterministic storage key: the same qb_estimate_id always maps to the same key (overwrites on re-fetch, never accumulates)', () => {
  const mod = freshModule();
  assert.strictEqual(mod.storageKeyFor('qb-42'), mod.storageKeyFor('qb-42'));
  assert.strictEqual(mod.storageKeyFor('qb-42'), 'estimates/qb-42/estimate.pdf');
});
