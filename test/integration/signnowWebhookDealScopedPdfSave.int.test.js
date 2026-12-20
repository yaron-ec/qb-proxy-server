/* eslint-disable no-undef */
'use strict';

/**
 * signnowWebhookDealScopedPdfSave.int.test.js — REAL-Postgres proof that
 * routes/signnowWebhook.js's automatic signed-PDF save now carries the
 * signing signnow_documents row's own deal_id onto the created
 * lead_attachments row (db/migrations/2026-104-signnow-documents-deal-id.sql).
 *
 * Before this fix, the webhook's lead_attachments INSERT never set deal_id
 * or attachment_kind at all — a signed per-project document (e.g. a Notice
 * of Completion) would land as a bare, lead-level attachment with no way
 * to tell which project it actually belonged to.
 *
 * Proves:
 *   1. A signed document WITH a deal_id produces a lead_attachments row
 *      carrying that same deal_id and attachment_kind='signed_contract'.
 *   2. A signed document with NO deal_id (every pre-existing, lead-level
 *      template) is completely unaffected — deal_id/attachment_kind both
 *      NULL, exactly as before this column existed.
 *
 * Stubs lib/signnowClient, lib/r2Client and lib/emailService entirely —
 * never a real network call. Skipped without TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;
const ROOT = path.join(__dirname, '..', '..');

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
  if (!process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'false';
}

let base, server, db, leadId, dealId;

if (DB_URL) {
  const signnowClientPath = require.resolve(path.join(ROOT, 'lib/signnowClient'));
  require.cache[signnowClientPath] = {
    id: signnowClientPath, filename: signnowClientPath, loaded: true,
    exports: {
      getDocumentStatus: async () => ({ signatures: [{ id: 'sig-1' }], field_invites: [] }),
      downloadSignedPdf: async () => Buffer.from('%PDF-fake'),
    },
  };
  const r2ClientPath = require.resolve(path.join(ROOT, 'lib/r2Client'));
  require.cache[r2ClientPath] = {
    id: r2ClientPath, filename: r2ClientPath, loaded: true,
    exports: {
      isConfigured: () => true,
      uploadBuffer: async (buf, contentType, fileName) => ({ url: `https://fake-r2.test/${fileName}` }),
    },
  };
  const emailServicePath = require.resolve(path.join(ROOT, 'lib/emailService'));
  require.cache[emailServicePath] = {
    id: emailServicePath, filename: emailServicePath, loaded: true,
    exports: { send: async () => ({ ok: true }) },
  };
}

async function postWebhook(body) {
  const res = await fetch(`${base}/api/v1/signnow-webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* empty */ }
  return { status: res.status, body: json };
}

test.before(async () => {
  if (skip) return;
  delete require.cache[require.resolve(path.join(ROOT, 'db/client'))];
  db = require(path.join(ROOT, 'db/client'));

  const express = require('express');
  const app = express();
  app.use('/api/v1/signnow-webhook', require(path.join(ROOT, 'routes/signnowWebhook')));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;

  const stamp = Date.now();
  const ownerRes = await db.query(
    `INSERT INTO owners (email, display_name) VALUES ($1, 'Webhook PDF Save Test Owner') RETURNING id`,
    [`webhook-pdf-owner-${stamp}@test.example`]
  );
  const leadRes = await db.query(
    `INSERT INTO leads (first_name, last_name, email, phone, source, status, owner_id)
     VALUES ('WebhookPdf', 'TestLead', $1, '5559871234', 'Referral', 'Sold', $2)
     RETURNING id`,
    [`webhook-pdf-lead-${stamp}@test.example`, ownerRes.rows[0].id]
  );
  leadId = leadRes.rows[0].id;
  const dealRes = await db.query(
    `INSERT INTO deals (lead_id, name, amount, stage) VALUES ($1, 'Webhook PDF Project', 10000, 'Sold / Estimate Approved') RETURNING id`,
    [leadId]
  );
  dealId = dealRes.rows[0].id;
});

test.after(async () => {
  if (skip) return;
  server.close();
  await db.pool.end();
});

test('1. a signed document WITH a deal_id saves the PDF as a lead_attachments row carrying that deal_id + attachment_kind=signed_contract', { skip }, async () => {
  const docId = `webhook-pdf-deal-${Date.now()}`;
  await db.query(
    `INSERT INTO signnow_documents (lead_id, deal_id, document_id, document_name, status, signers)
     VALUES ($1, $2, $3, 'Deal-Scoped Notice Of Completion', 'sent', '[]'::jsonb)`,
    [leadId, dealId, docId]
  );

  const r = await postWebhook({ event: 'document.complete', document_id: docId });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.processed, true, JSON.stringify(r.body));

  const att = await db.query(
    `SELECT deal_id, attachment_kind FROM lead_attachments WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  assert.strictEqual(att.rows.length, 1);
  assert.strictEqual(att.rows[0].deal_id, dealId);
  assert.strictEqual(att.rows[0].attachment_kind, 'signed_contract');
});

test('2. a signed document with NO deal_id (a legacy, lead-level template) produces a lead_attachments row with deal_id/attachment_kind both NULL, unchanged from before', { skip }, async () => {
  const docId = `webhook-pdf-nodeal-${Date.now()}`;
  await db.query(
    `INSERT INTO signnow_documents (lead_id, document_id, document_name, status, signers)
     VALUES ($1, $2, 'Home Improvement Contract Addendum', 'sent', '[]'::jsonb)`,
    [leadId, docId]
  );

  const r = await postWebhook({ event: 'document.complete', document_id: docId });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.processed, true, JSON.stringify(r.body));

  const att = await db.query(
    `SELECT deal_id, attachment_kind FROM lead_attachments WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  assert.strictEqual(att.rows.length, 1);
  assert.strictEqual(att.rows[0].deal_id, null);
  assert.strictEqual(att.rows[0].attachment_kind, null);
});
