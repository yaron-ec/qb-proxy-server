/* eslint-disable no-undef */
'use strict';

/**
 * signnowDealScoping.int.test.js — REAL-Postgres proof of the "Send
 * Completion Form" / Notice of Completion per-PROJECT scoping fix
 * (db/migrations/2026-104-signnow-documents-deal-id.sql).
 *
 * ROOT CAUSE this closes: signnow_documents only ever had lead_id, so a
 * customer with TWO projects/deals could never have two independent
 * per-project SignNow documents from the same template (e.g. a Notice of
 * Completion for each) — the second /prepare call was always incorrectly
 * rejected as a "duplicate" of the first project's, and the Deal Activity
 * timeline for one project would show a signed document that actually
 * belonged to a completely different project for the same lead.
 *
 * Proves:
 *   1. /prepare stores the (ownership-validated) deal_id on the new row,
 *      and returns it in both the 201 response and the document list.
 *   2. A SECOND /prepare for the SAME lead+template but a DIFFERENT deal_id
 *      is NOT rejected as a duplicate — two independent documents exist.
 *   3. A SECOND /prepare for the SAME lead+template+SAME deal_id IS still
 *      rejected 409 duplicate — the per-project idempotency guarantee.
 *   4. A /prepare call with NO deal_id at all (every pre-existing,
 *      lead-level template — HIC, Waiver, Addendum) is completely
 *      unaffected: still rejected as a duplicate against ANY existing
 *      non-terminal document for that lead+template, exactly as before
 *      this column existed.
 *   5. GET /api/v1/deals/:id/timeline only ever surfaces a signed SignNow
 *      document that belongs to THIS deal (or a legacy, pre-migration
 *      NULL-deal_id row) — never a different deal's own document for the
 *      same lead.
 *
 * Stubs lib/signnowClient entirely. Skipped without TEST_DATABASE_URL.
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
  process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'int-test-secret-int-test-secret-0123456789';
}

let base, server, timelineServer, db, adminToken, leadId, dealAId, dealBId, companyConfig, insertedCompanySettingsId;

async function api(srv, method, url, body, token) {
  const res = await fetch(srv + url, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* empty */ }
  return { status: res.status, body: json };
}

async function setSignNowEnabled() {
  const existing = (await db.query('SELECT id, enabled_modules FROM company_settings ORDER BY created_at ASC LIMIT 1')).rows[0];
  const modules = { ...(existing ? existing.enabled_modules : {}), signnow: true };
  if (existing) {
    await db.query('UPDATE company_settings SET enabled_modules = $1 WHERE id = $2', [JSON.stringify(modules), existing.id]);
  } else {
    const ins = await db.query(
      `INSERT INTO company_settings (company_name, enabled_modules) VALUES ('SignNow Deal Scoping Test Co', $1) RETURNING id`,
      [JSON.stringify(modules)]
    );
    insertedCompanySettingsId = ins.rows[0].id;
  }
  companyConfig.invalidate();
}

if (DB_URL) {
  const p = require.resolve(path.join(ROOT, 'lib/signnowClient'));
  require.cache[p] = {
    id: p, filename: p, loaded: true,
    exports: {
      getAuthMethod: () => 'api_key',
      getUserInfo: async () => ({ email: 'account@example-signnow.test' }),
      listTemplates: async () => [{ id: 'tmpl-noc-scoping', name: 'Notice of Completion' }],
      createDocumentFromTemplate: async (templateId, name) => ({ id: `doc-dealscope-${require('crypto').randomUUID()}`, document_name: name }),
      uploadDocument: async (buf, name) => ({ id: `uploaded-doc-dealscope-${require('crypto').randomUUID()}`, name }),
      sendInvite: async (docId, signers, fromEmail) => ({ id: docId, result: 'ok' }),
      getDocumentStatus: async () => ({ field_invites: [], signatures: [] }),
      getDocumentFields: async () => ({ fields: [], roles: [], approverRoles: [], viewerRoles: [], raw: {} }),
      prefillTexts: async () => ({ ok: true }),
      downloadSignedPdf: async () => Buffer.from('fake-pdf'),
    },
  };
}

test.before(async () => {
  if (skip) return;
  delete require.cache[require.resolve(path.join(ROOT, 'db/client'))];
  db = require(path.join(ROOT, 'db/client'));
  companyConfig = require(path.join(ROOT, 'lib/companyConfig'));

  await setSignNowEnabled();

  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/signnow', require(path.join(ROOT, 'routes/signnow')));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;

  const timelineApp = express();
  timelineApp.use(express.json());
  timelineApp.use('/api/v1/deals', require(path.join(ROOT, 'routes/dealTimeline')));
  await new Promise((r) => { timelineServer = timelineApp.listen(0, '127.0.0.1', r); });

  const { issueAccessToken } = require(path.join(ROOT, 'lib/authService'));
  const stamp = Date.now();
  adminToken = issueAccessToken({ id: '00000000-0000-0000-0000-00000000dd02', email: `admin-dealscope-${stamp}@test.example`, role: 'admin' });

  const ownerRes = await db.query(
    `INSERT INTO owners (email, display_name) VALUES ($1, 'Deal Scoping Test Owner') RETURNING id`,
    [`owner-dealscope-${stamp}@test.example`]
  );
  const { rows } = await db.query(
    `INSERT INTO leads (first_name, last_name, email, phone, source, status, owner_id)
     VALUES ('MultiProject', 'Customer', $1, '5551110000', 'Referral', 'Sold', $2)
     RETURNING id`,
    [`dealscope-lead-${stamp}@test.example`, ownerRes.rows[0].id]
  );
  leadId = rows[0].id;

  const dealARes = await db.query(
    `INSERT INTO deals (lead_id, name, amount, stage) VALUES ($1, 'Roof Replacement', 20000, 'Sold / Estimate Approved') RETURNING id`,
    [leadId]
  );
  dealAId = dealARes.rows[0].id;
  const dealBRes = await db.query(
    `INSERT INTO deals (lead_id, name, amount, stage) VALUES ($1, 'Bathroom Remodel', 15000, 'Sold / Estimate Approved') RETURNING id`,
    [leadId]
  );
  dealBId = dealBRes.rows[0].id;
});

test.after(async () => {
  if (skip) return;
  server.close();
  timelineServer.close();
  if (insertedCompanySettingsId) await db.query('DELETE FROM company_settings WHERE id = $1', [insertedCompanySettingsId]);
  await db.pool.end();
});

let docAId, docBId;

test('1. /prepare with deal_id persists it on the row and returns it in the response', { skip }, async () => {
  const r = await api(base, 'POST', `/api/v1/signnow/by-external/${leadId}/prepare`, {
    template_id: 'tmpl-noc-scoping', template_name: 'Notice of Completion', deal_id: dealAId,
  }, adminToken);
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.document.deal_id, dealAId);
  docAId = r.body.document.document_id;

  const list = await api(base, 'GET', `/api/v1/signnow/by-external/${leadId}`, undefined, adminToken);
  const row = list.body.documents.find((d) => d.document_id === docAId);
  assert.ok(row, 'created document must appear in the list');
  assert.strictEqual(row.deal_id, dealAId);
});

test('2. a second /prepare for the SAME template but a DIFFERENT deal_id is NOT a duplicate', { skip }, async () => {
  const r = await api(base, 'POST', `/api/v1/signnow/by-external/${leadId}/prepare`, {
    template_id: 'tmpl-noc-scoping', template_name: 'Notice of Completion', deal_id: dealBId,
  }, adminToken);
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.document.deal_id, dealBId);
  docBId = r.body.document.document_id;
  assert.notStrictEqual(docAId, docBId);
});

test('3. a THIRD /prepare for the SAME template+SAME deal_id (deal A, already has one) IS still a 409 duplicate', { skip }, async () => {
  const r = await api(base, 'POST', `/api/v1/signnow/by-external/${leadId}/prepare`, {
    template_id: 'tmpl-noc-scoping', template_name: 'Notice of Completion', deal_id: dealAId,
  }, adminToken);
  assert.strictEqual(r.status, 409, JSON.stringify(r.body));
  assert.strictEqual(r.body.error, 'duplicate');
  assert.strictEqual(r.body.document.deal_id, dealAId);
});

test('4. a /prepare call with NO deal_id at all is unaffected — still rejected as a duplicate against any existing non-terminal document for this lead+template', { skip }, async () => {
  // Both deal A and deal B already have a non-terminal 'tmpl-noc-scoping'
  // document; omitting deal_id must still find (and 409 against) one of
  // them, exactly as every pre-2026-104 lead-level template already did.
  const r = await api(base, 'POST', `/api/v1/signnow/by-external/${leadId}/prepare`, {
    template_id: 'tmpl-noc-scoping', template_name: 'Notice of Completion',
  }, adminToken);
  assert.strictEqual(r.status, 409, JSON.stringify(r.body));
  assert.strictEqual(r.body.error, 'duplicate');
});

test('5. GET /api/v1/deals/:id/timeline only ever shows THIS deal\'s own signed SignNow document, never a different deal\'s for the same lead', { skip }, async () => {
  // Mark both documents signed directly (bypassing the webhook, which is
  // tested elsewhere) so each deal has its own distinct signed document.
  await db.query(`UPDATE signnow_documents SET status = 'completed' WHERE document_id = $1`, [docAId]);
  await db.query(`UPDATE signnow_documents SET status = 'completed' WHERE document_id = $1`, [docBId]);

  const timelineA = await api(timelineServer.address() ? `http://127.0.0.1:${timelineServer.address().port}` : '', 'GET', `/api/v1/deals/${dealAId}/timeline`, undefined, adminToken);
  assert.strictEqual(timelineA.status, 200, JSON.stringify(timelineA.body));
  const contractEventsA = timelineA.body.events.filter((e) => e.category === 'contract');
  assert.strictEqual(contractEventsA.length, 1, 'deal A must see exactly its own signed document');

  const timelineB = await api(`http://127.0.0.1:${timelineServer.address().port}`, 'GET', `/api/v1/deals/${dealBId}/timeline`, undefined, adminToken);
  assert.strictEqual(timelineB.status, 200, JSON.stringify(timelineB.body));
  const contractEventsB = timelineB.body.events.filter((e) => e.category === 'contract');
  assert.strictEqual(contractEventsB.length, 1, 'deal B must see exactly its own signed document, never deal A\'s');

  // Confirm cross-isolation at the row level too (not just the count):
  // deal A's own signnow_documents row must be the one tied to docAId,
  // never docBId, and vice versa.
  const rowAMatchesDealA = await db.query('SELECT 1 FROM signnow_documents WHERE deal_id = $1 AND document_id = $2', [dealAId, docAId]);
  const rowBLeaksIntoDealA = await db.query('SELECT 1 FROM signnow_documents WHERE deal_id = $1 AND document_id = $2', [dealAId, docBId]);
  assert.strictEqual(rowAMatchesDealA.rows.length, 1);
  assert.strictEqual(rowBLeaksIntoDealA.rows.length, 0);
});
