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
  originalResult = { ok: true, buffer: Buffer.from('%PDF-1.4 fake original pdf') },
  onFetchOriginal = null,
} = {}) {
  return stubModule('lib/brandedEstimatePdf', {
    fetchFullQbEstimate: async () => fetchResult,
    extractEstimateDetail: () => FAKE_DETAIL,
    fetchLogoBuffer: async () => null,
    renderBrandedEstimatePdf: async () => {
      if (renderError) throw renderError;
      return renderBuffer;
    },
    fetchOriginalQbPdfBuffer: async (...args) => {
      if (onFetchOriginal) onFetchOriginal(...args);
      return originalResult;
    },
    originalStorageKeyFor: (qbId) => `estimates/${qbId}/original.pdf`,
    buildPdfFilename: ({ customerName, estimateNumber }) => `EC-Construction-Group-${customerName || 'Customer'}-${estimateNumber || 'Estimate'}.pdf`,
    BRANDED_PDF_VERSION: 1,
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
    assert.strictEqual(readyUpdate.pdf_rendering_version, 1, 'a successful render must tag the row with the current BRANDED_PDF_VERSION');
    assert.strictEqual(readyUpdate.pdf_original_storage_key, 'estimates/qb-42/original.pdf', 'the original PDF must be archived under its own, separate key on first processing');
    assert.ok(readyUpdate.pdf_original_fetched_at, 'the original-archive timestamp must be recorded');
    assert.strictEqual(uploads.length, 2, 'both the branded PDF and the original PDF must be uploaded as separate objects');
    assert.strictEqual(uploads[0].buf.toString(), '%PDF-1.4 fake branded pdf');
    assert.strictEqual(uploads[0].key, 'estimates/qb-42/estimate.pdf');
    assert.strictEqual(uploads[1].buf.toString(), '%PDF-1.4 fake original pdf');
    assert.strictEqual(uploads[1].key, 'estimates/qb-42/original.pdf');
  } finally { unstubs.forEach((u) => u()); }
});

test('original PDF already archived: never re-fetched or re-uploaded on a later branded regeneration', async () => {
  const updates = [];
  const uploads = [];
  let originalFetchCalls = 0;
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', {
      isConfigured: () => true,
      uploadBufferAtKey: async (key, buf) => { uploads.push({ key, buf }); },
    }),
    stubBrandedPdf({ onFetchOriginal: () => { originalFetchCalls++; } }),
    stubCompanyConfig(),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: {
        id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 1,
        pdf_original_storage_key: 'estimates/qb-42/original.pdf', // already archived
      },
      qbApiRequest: async () => ({}),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(originalFetchCalls, 0, 'must never re-fetch an already-archived original');
    assert.strictEqual(uploads.length, 1, 'only the branded PDF is re-uploaded; the original is left untouched');
    const readyUpdate = updates.find((u) => u.pdf_status === 'ready');
    assert.strictEqual(readyUpdate.pdf_original_storage_key, undefined,
      'the update must not overwrite the already-set pdf_original_storage_key with anything, including itself');
  } finally { unstubs.forEach((u) => u()); }
});

test('original PDF archive fails: the branded PDF still succeeds (best-effort, never blocks the primary deliverable)', async () => {
  const updates = [];
  const uploads = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', {
      isConfigured: () => true,
      uploadBufferAtKey: async (key, buf) => { uploads.push({ key, buf }); },
    }),
    stubBrandedPdf({ originalResult: { ok: false, reason: 'qb_original_pdf_fetch_failed_500: boom' } }),
    stubCompanyConfig(),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 0 },
      qbApiRequest: async () => ({}),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, true, 'a failed original-archive attempt must never fail the branded PDF');
    assert.strictEqual(uploads.length, 1, 'only the branded PDF uploads when the original fetch fails');
    const readyUpdate = updates.find((u) => u.pdf_status === 'ready');
    assert.strictEqual(readyUpdate.pdf_original_storage_key, undefined, 'no original key is recorded on a failed archive attempt');
  } finally { unstubs.forEach((u) => u()); }
});

test('original PDF archive hits an open circuit breaker: silently skipped, no warning, branded PDF still succeeds', async () => {
  const updates = [];
  const unstubs = [
    stubModule('lib/railwayDataAccess', { update: async (type, id, fields) => { updates.push(fields); } }),
    stubModule('lib/r2Client', { isConfigured: () => true, uploadBufferAtKey: async () => {} }),
    stubBrandedPdf({ originalResult: { ok: false, skipped: true, reason: 'circuit_open' } }),
    stubCompanyConfig(),
  ];
  try {
    const mod = freshModule();
    const result = await mod.fetchAndStoreEstimatePdf({
      estimateRow: { id: 'rec-1', qb_estimate_id: 'qb-42', pdf_retry_count: 0 },
      qbApiRequest: async () => ({}),
      qbApiBase: 'https://x', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, true);
    const readyUpdate = updates.find((u) => u.pdf_status === 'ready');
    assert.strictEqual(readyUpdate.pdf_original_storage_key, undefined, 'a breaker skip never records a key — still eligible for the original archive on a later tick');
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

test('the original-PDF storage key is a distinct path from the branded PDF key, for the same estimate', () => {
  const brandedEstimatePdf = require(path.join(ROOT, 'lib/brandedEstimatePdf'));
  const mod = freshModule();
  const brandedKey = mod.storageKeyFor('qb-42');
  const originalKey = brandedEstimatePdf.originalStorageKeyFor('qb-42');
  assert.notStrictEqual(brandedKey, originalKey);
  assert.strictEqual(originalKey, 'estimates/qb-42/original.pdf');
});
