/* eslint-disable no-undef */
'use strict';

/**
 * estimatePdfSync.test.js — pure unit coverage (DB, R2, QuickBooks-fetch,
 * and PDF-render all stubbed) for lib/estimatePdfSync.js: the shared
 * fetch-and-persist function that now renders the CRM's OWN branded PDF
 * from a QuickBooks Estimate's real data (December 2026 — "I want our CRM
 * to generate its own professionally branded EC Construction Group
 * estimate PDF"), rather than storing QuickBooks' own pre-rendered PDF
 * verbatim. Every branch must end in a terminal pdf_status write — 'ready'
 * or 'failed' — except the one circuit-breaker-open skip, which must leave
 * the row untouched (never burn a retry, never mark it failed for an
 * unrelated condition).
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

const FAKE_DETAIL = { items: [], total: 100 };
const FAKE_CONFIG = {
  company_name: 'EC Construction Group', legal_name: null,
  contractor_license_number: '1132619', company_phone: '555-1234',
  company_email: 'info@ecconstructiongroup.com', company_website: 'ecconstructiongroup.com',
};

function stubBrandedPdf({
  fetchResult = { ok: true, estimate: { Id: 'qb-42' } },
  renderBuffer = Buffer.from('%PDF-1.4 fake branded pdf'),
  renderError = null,
} = {}) {
  return stubModule('lib/brandedEstimatePdf', {
    fetchFullQbEstimate: async () => fetchResult,
    extractEstimateDetail: () => FAKE_DETAIL,
    fetchLogoBuffer: async () => null,
    renderBrandedEstimatePdf: async () => {
      if (renderError) throw renderError;
      return renderBuffer;
    },
  });
}

function stubCompanyConfig() {
  return stubModule('lib/companyConfig', { getCompanyConfig: async () => FAKE_CONFIG });
}

test('success: fetches the real QB estimate, renders a branded PDF, uploads to R2, and marks the row ready with a served URL', async () => {
  const updates = [];
  const uploads = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', {
      isConfigured: () => true,
      uploadBufferAtKey: async (key, buf) => { uploads.push({ key, buf }); },
    }),
    stubBrandedPdf(),
    stubCompanyConfig(),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 0 },
      qbApiRequest: async () => { throw new Error('must not be called directly — brandedEstimatePdf owns the QB call'); },
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.pdf_status, 'ready');
    const readyUpdate = updates.find((u) => u.pdf_status === 'ready');
    assert.ok(readyUpdate, 'must write a terminal ready status');
    assert.ok(readyUpdate.pdf_url.includes('/handoff-estimates/rec-1/pdf'));
    assert.ok(readyUpdate.pdf_storage_key.includes('qb-42'));
    assert.strictEqual(uploads.length, 1);
    assert.strictEqual(uploads[0].buf.toString(), '%PDF-1.4 fake branded pdf');
  } finally { unstubs.forEach((u) => u()); }
});

test('circuit breaker open during the QB estimate fetch: skipped, never marked failed, never burns a retry', async () => {
  const updates = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', { isConfigured: () => true, uploadBufferAtKey: async () => {} }),
    stubBrandedPdf({ fetchResult: { ok: false, skipped: true, reason: 'circuit_open' } }),
    stubCompanyConfig(),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 0 },
      qbApiRequest: async () => ({}),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.skipped, true);
    assert.strictEqual(result.reason, 'circuit_open');
    assert.ok(!updates.some((u) => u.pdf_status === 'failed'), 'a breaker skip must never be recorded as a real failure');
  } finally { unstubs.forEach((u) => u()); }
});

test('QuickBooks estimate fetch fails: marked failed, retry count incremented', async () => {
  const updates = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', { isConfigured: () => true, uploadBufferAtKey: async () => {} }),
    stubBrandedPdf({ fetchResult: { ok: false, reason: 'qb_estimate_fetch_failed_404: not found' } }),
    stubCompanyConfig(),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 2 },
      qbApiRequest: async () => ({}),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.pdf_status, 'failed');
    const failedUpdate = updates.find((u) => u.pdf_status === 'failed');
    assert.strictEqual(failedUpdate.pdf_retry_count, 3);
  } finally { unstubs.forEach((u) => u()); }
});

test('PDF rendering throws: a real, terminal failure, never silently swallowed', async () => {
  const updates = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', { isConfigured: () => true, uploadBufferAtKey: async () => {} }),
    stubBrandedPdf({ renderError: new Error('font load failed') }),
    stubCompanyConfig(),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 0 },
      qbApiRequest: async () => ({}),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.pdf_status, 'failed');
    assert.ok(result.reason.includes('pdf_render_failed'));
    assert.ok(result.reason.includes('font load failed'));
  } finally { unstubs.forEach((u) => u()); }
});

test('R2/S3 not configured: a real, terminal failure — never left stuck at pending/syncing', async () => {
  const updates = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', { isConfigured: () => false }),
    stubBrandedPdf(),
    stubCompanyConfig(),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 0 },
      qbApiRequest: async () => ({}),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, 'storage_not_configured');
    assert.ok(updates.some((u) => u.pdf_status === 'failed'));
  } finally { unstubs.forEach((u) => u()); }
});

test('no qb_estimate_id on the row: failed immediately, no QuickBooks call attempted', async () => {
  let called = false;
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async () => {} }),
    stubModule('lib/r2Client', { isConfigured: () => true }),
    stubModule('lib/brandedEstimatePdf', {
      fetchFullQbEstimate: async () => { called = true; return { ok: true, estimate: {} }; },
      extractEstimateDetail: () => FAKE_DETAIL,
      fetchLogoBuffer: async () => null,
      renderBrandedEstimatePdf: async () => Buffer.from('x'),
    }),
    stubCompanyConfig(),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: null },
      qbApiRequest: async () => ({}),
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
