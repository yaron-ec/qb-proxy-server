/* eslint-disable no-undef */
'use strict';

/**
 * handoffEstimatePdf.int.test.js — real-Postgres, real-HTTP coverage for
 * the December 2026 "stuck Saving PDF..." fix: GET /api/v1/handoff-estimates/:id/pdf
 * (routes/handoffEstimates.js) and lib/estimatePdfSync.js together.
 *
 * Runs only when TEST_DATABASE_URL points at a disposable, migrated
 * Postgres instance:
 *   TEST_DATABASE_URL=postgres://postgres@localhost:5432/crm_int \
 *     node --test test/integration/handoffEstimatePdf.int.test.js
 */
process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'int-test-secret-int-test-secret-0123456789';

const test = require('node:test');
const assert = require('node:assert');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;

let db, server, base, token, rda, r2Client, estimatePdfSync, testLeadId;
const ADMIN = { id: '00000000-0000-0000-0000-00000000a001', email: 'yaron@ecconstructiongroup.com', role: 'admin' };

async function request(path, opts = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let body = null;
  try { body = await res.json(); } catch { /* no body */ }
  return { status: res.status, body };
}

test.before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = DB_URL;
  const express = require('express');
  db = require('../../db/client');
  rda = require('../../lib/railwayDataAccess');
  r2Client = require('../../lib/r2Client');
  estimatePdfSync = require('../../lib/estimatePdfSync');
  const { issueAccessToken } = require('../../lib/authService');
  await db.query(`INSERT INTO company_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`).catch(() => {});
  const { rows: ownerRows } = await db.query(
    `INSERT INTO owners (email, display_name) VALUES ('handoff-pdf-test@ecconstructiongroup.com', 'Handoff PDF Test')
     ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`);
  const { rows: leadRows } = await db.query(
    `INSERT INTO leads (first_name, last_name, owner_id, status) VALUES ('Test', 'Lead', $1, 'New') RETURNING id`,
    [ownerRows[0].id]);
  testLeadId = leadRows[0].id;
  token = issueAccessToken(ADMIN);
  const app = express();
  app.use(express.json());
  app.use('/api/v1/handoff-estimates', require('../../routes/handoffEstimates'));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (skip) return;
  await new Promise(r => server.close(r));
});

test('GET /:id/pdf — 404 for an estimate that does not exist', { skip }, async () => {
  const { status, body } = await request('/api/v1/handoff-estimates/00000000-0000-0000-0000-000000000000/pdf');
  assert.strictEqual(status, 404);
  assert.strictEqual(body.error, 'not_found');
});

test('GET /:id/pdf — 409 pdf_not_ready for a genuinely pending estimate (never a silent empty success)', { skip }, async () => {
  const { rows } = await db.query(
    `INSERT INTO handoff_estimates (customer_name, qb_estimate_id, pdf_status)
     VALUES ('Test Customer', 'qb-pending-1', 'pending') RETURNING id`);
  const id = rows[0].id;
  const { status, body } = await request(`/api/v1/handoff-estimates/${id}/pdf`);
  assert.strictEqual(status, 409);
  assert.strictEqual(body.error, 'pdf_not_ready');
  assert.strictEqual(body.pdf_status, 'pending');
});

test('GET /:id/pdf — 409 with a failed-specific message for a genuinely failed estimate', { skip }, async () => {
  const { rows } = await db.query(
    `INSERT INTO handoff_estimates (customer_name, qb_estimate_id, pdf_status)
     VALUES ('Test Customer', 'qb-failed-1', 'failed') RETURNING id`);
  const id = rows[0].id;
  const { status, body } = await request(`/api/v1/handoff-estimates/${id}/pdf`);
  assert.strictEqual(status, 409);
  assert.ok(/retry/i.test(body.message));
});

test('GET /:id/pdf — a ready estimate with a stored key returns a real signed URL (storage stubbed configured)', { skip }, async () => {
  const { rows } = await db.query(
    `INSERT INTO handoff_estimates (customer_name, qb_estimate_id, pdf_status, pdf_storage_key)
     VALUES ('Test Customer', 'qb-ready-1', 'ready', 'estimates/qb-ready-1/estimate.pdf') RETURNING id`);
  const id = rows[0].id;
  const origIsConfigured = r2Client.isConfigured;
  const origGetSigned = r2Client.getSignedDownloadUrl;
  let calledWith = null;
  r2Client.isConfigured = () => true;
  r2Client.getSignedDownloadUrl = async (key, disposition) => { calledWith = { key, disposition }; return 'https://signed.example.com/x?sig=abc'; };
  try {
    const { status, body } = await request(`/api/v1/handoff-estimates/${id}/pdf?disposition=attachment`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.url, 'https://signed.example.com/x?sig=abc');
    assert.deepStrictEqual(calledWith, { key: 'estimates/qb-ready-1/estimate.pdf', disposition: 'attachment' });
  } finally {
    r2Client.isConfigured = origIsConfigured;
    r2Client.getSignedDownloadUrl = origGetSigned;
  }
});

test('GET / (list) — pdf_available is false for a legacy "ready" row with no pdf_storage_key (the exact Deena Novak production shape), never just mirroring pdf_status', { skip }, async () => {
  const { rows } = await db.query(
    `INSERT INTO handoff_estimates (customer_name, lead_id, qb_estimate_id, pdf_status, pdf_url)
     VALUES ('Deena Novak', $1, 'qb-stale-ready-1', 'ready', '/estimates/qb-stale-ready-1/pdf') RETURNING id`,
    [testLeadId]);
  const id = rows[0].id;
  const { status, body } = await request(`/api/v1/handoff-estimates?lead_id=${testLeadId}`);
  assert.strictEqual(status, 200);
  const item = body.items.find((i) => i.id === id);
  assert.ok(item, 'expected the inserted estimate in the list response');
  assert.strictEqual(item.pdf_status, 'ready', 'pdf_status itself is unchanged — still the legacy, misleading value');
  assert.strictEqual(item.pdf_available, false, 'pdf_available must be false when pdf_storage_key is missing, regardless of pdf_status');

  // And the existing PDF-serving route already correctly refuses it —
  // confirming this is a display/badge fix, not a change to that gate.
  const pdfRes = await request(`/api/v1/handoff-estimates/${id}/pdf`);
  assert.strictEqual(pdfRes.status, 409);
  assert.strictEqual(pdfRes.body.error, 'pdf_not_ready');
});

test('GET / (list) — pdf_available is true only once pdf_storage_key is actually set', { skip }, async () => {
  const { rows } = await db.query(
    `INSERT INTO handoff_estimates (customer_name, lead_id, qb_estimate_id, pdf_status, pdf_storage_key)
     VALUES ('Test Customer', $1, 'qb-genuinely-ready-1', 'ready', 'estimates/qb-genuinely-ready-1/estimate.pdf') RETURNING id`,
    [testLeadId]);
  const id = rows[0].id;
  const { body } = await request(`/api/v1/handoff-estimates?lead_id=${testLeadId}`);
  const item = body.items.find((i) => i.id === id);
  assert.strictEqual(item.pdf_available, true);
});

test('fetchAndStoreEstimatePdf end-to-end: real DB row transitions pending -> ready with a real BRANDED stored key (December 2026 branded-PDF follow-up)', { skip }, async () => {
  const { rows } = await db.query(
    `INSERT INTO handoff_estimates (customer_name, qb_estimate_id, pdf_status)
     VALUES ('Test Customer', 'qb-e2e-1', 'pending') RETURNING *`);
  const estimateRow = rows[0];
  const origIsConfigured = r2Client.isConfigured;
  const origUpload = r2Client.uploadBufferAtKey;
  let uploadedBuffer = null;
  r2Client.isConfigured = () => true;
  r2Client.uploadBufferAtKey = async (key, buf) => { uploadedBuffer = buf; };
  try {
    // The real Estimate JSON QuickBooks returns — no raw PDF bytes at all
    // anymore; fetchAndStoreEstimatePdf now renders the branded PDF itself
    // from this data via lib/brandedEstimatePdf.js.
    const fakeEstimateJson = {
      Estimate: {
        Id: 'qb-e2e-1', DocNumber: 'HNDF-EST-E2E', TxnDate: '2026-12-06',
        CustomerRef: { name: 'Test Customer' },
        Line: [{ DetailType: 'SalesItemLineDetail', Description: 'Work', Amount: 500, SalesItemLineDetail: { Qty: 1, UnitPrice: 500 } }],
        TotalAmt: 500,
      },
    };
    const result = await estimatePdfSync.fetchAndStoreEstimatePdf({
      estimateRow,
      qbApiRequest: async () => ({
        res: { ok: true, status: 200, json: async () => fakeEstimateJson },
      }),
      qbApiBase: 'https://fake-qb', qbEnvironment: 'sandbox',
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.pdf_status, 'ready');
    const { rows: after } = await db.query('SELECT pdf_status, pdf_storage_key, pdf_url FROM handoff_estimates WHERE id = $1', [estimateRow.id]);
    assert.strictEqual(after[0].pdf_status, 'ready');
    assert.strictEqual(after[0].pdf_storage_key, 'estimates/qb-e2e-1/estimate.pdf');
    assert.ok(after[0].pdf_url.includes('/handoff-estimates/'));
    // Confirm a REAL, valid PDF was rendered and uploaded — not QuickBooks'
    // own bytes (there were none to pass through), and not empty.
    assert.ok(Buffer.isBuffer(uploadedBuffer));
    assert.strictEqual(uploadedBuffer.subarray(0, 5).toString(), '%PDF-');
    assert.ok(uploadedBuffer.length > 500);
  } finally {
    r2Client.isConfigured = origIsConfigured;
    r2Client.uploadBufferAtKey = origUpload;
  }
});
