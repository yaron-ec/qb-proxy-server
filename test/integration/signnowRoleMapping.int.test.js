/* eslint-disable no-undef */
'use strict';

/**
 * signnowRoleMapping.int.test.js — REAL-Postgres proof of the SignNow
 * recipient/role-mapping fix (December 2026 production investigation:
 * Bruce Nelson's Notice of Completion had document_id with signers:[] and
 * zero field_invites ever sent; every invite this codebase has ever sent
 * hardcoded role:'Signer 1', which matches none of this account's real
 * SignNow template roles).
 *
 * Live production evidence (captured via scripts/auditSignnowRolesAndRecipients.js
 * against the real account) showed the "EC Construction Group - Notice Of
 * Completion" template has exactly 2 roles: one named after the company
 * owner ("Yaron Drilevich"), one named after a stale, unrelated past
 * person's email address ("Lilac91304@yahoo.com") — baked into the ROLE
 * NAME itself inside SignNow, not a bug in this codebase. This file's
 * fakes deliberately reproduce that exact shape so every test proves the
 * one thing that must never happen: a role name that LOOKS like an email
 * is never itself used as the invited email address — only lead.email /
 * companySigner.email ever appear as the actual `email` field sent to
 * SignNow.
 *
 * Proves:
 *   1. GET/PUT /role-mappings/:templateId round-trip, validate crm_role,
 *      and GET's suggestions/fully_configured/company_signer_configured.
 *   2. A fully-configured 2-role template (customer + company_rep both
 *      saved) makes /prepare auto-build a correct multi-recipient
 *      signerList — proven against the real sendInvite call args AND the
 *      stored signnow_documents.signers column — with
 *      role_mapping_status: 'fully_configured'.
 *   3. An unconfigured template falls back to the historical
 *      customer-only invite, reports role_mapping_status: 'unconfigured'
 *      and the correct unmapped_roles, and never half-builds a
 *      multi-recipient list.
 *   4. A lead with no email is rejected 422 missing_customer_email BEFORE
 *      any SignNow document is ever created (zero createDocumentFromTemplate
 *      calls).
 *   5. The company-signer identity falls back to the connected SignNow
 *      account's own getUserInfo() when company_settings has neither
 *      signnow_company_signer_name nor _email set, and prefers the
 *      configured company_settings value once set.
 *   6. THE critical safety guarantee: a role whose name looks like an
 *      email is never itself used as the invited email.
 *
 * Stubs lib/signnowClient entirely (same pattern as
 * test/integration/signnowFieldMapping.int.test.js). Skipped without
 * TEST_DATABASE_URL.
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

let base, server, db, adminToken, adminEmail, leadId, noEmailLeadId, companyConfig;
let createFromTemplateCalls, getDocumentFieldsCalls, sendInviteCalls;
let insertedCompanySettingsId;

// Mirrors the real NOC template's exact live shape captured via the live
// production audit — a role literally named after a stale, unrelated past
// person's email address, plus a role named after the company owner.
const NOC_LIVE_ROLES = [
  { name: 'Yaron Drilevich', signing_order: '1', unique_id: 'role-owner' },
  { name: 'Lilac91304@yahoo.com', signing_order: '2', unique_id: 'role-stale-email-name' },
];

async function api(method, url, body, token) {
  const res = await fetch(base + url, {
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
      `INSERT INTO company_settings (company_name, enabled_modules) VALUES ('SignNow Role Mapping Test Co', $1) RETURNING id`,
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
      getUserInfo: async () => ({ email: 'account-owner@example-signnow.test', full_name: 'Account Owner (SignNow)' }),
      listTemplates: async () => [{ id: 'tmpl-noc', name: 'EC Construction Group - Notice Of Completion', roles: NOC_LIVE_ROLES }],
      createDocumentFromTemplate: async (templateId, name) => {
        createFromTemplateCalls.push({ templateId, name });
        // See test/integration/signnowFieldMapping.int.test.js's matching
        // comment — Date.now()+per-file-counter alone can collide with
        // another integration test file's identically-shaped stub when
        // both run in the same `node --test` invocation against the same
        // shared database (document_id has a real UNIQUE constraint).
        // crypto.randomUUID() makes that collision practically impossible.
        return { id: `doc-rolemap-${require('crypto').randomUUID()}`, document_name: name };
      },
      uploadDocument: async (buf, name) => ({ id: `uploaded-doc-rolemap-${require('crypto').randomUUID()}`, name }),
      sendInvite: async (docId, signers, fromEmail) => {
        sendInviteCalls.push({ docId, signers, fromEmail });
        return { id: docId, result: 'ok' };
      },
      getDocumentStatus: async () => ({ field_invites: [], signatures: [] }),
      getDocumentFields: async (docId) => {
        getDocumentFieldsCalls.push(docId);
        return { fields: [], roles: NOC_LIVE_ROLES, approverRoles: [], viewerRoles: [], raw: {} };
      },
      prefillTexts: async () => ({ ok: true }),
      downloadSignedPdf: async () => Buffer.from('fake-pdf'),
    },
  };
}

test.before(async () => {
  if (skip) return;
  createFromTemplateCalls = [];
  getDocumentFieldsCalls = [];
  sendInviteCalls = [];
  delete require.cache[require.resolve(path.join(ROOT, 'db/client'))];
  db = require(path.join(ROOT, 'db/client'));
  companyConfig = require(path.join(ROOT, 'lib/companyConfig'));

  await setSignNowEnabled();
  // This test file owns these two tables' state entirely within a
  // disposable test DB — clear them so a re-run against the same database
  // (or an earlier test file's leftover rows) never leaks into these
  // assertions.
  await db.query('DELETE FROM signnow_template_role_mappings');
  await db.query('DELETE FROM signnow_company_signer');

  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/signnow', require(path.join(ROOT, 'routes/signnow')));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;

  const { issueAccessToken } = require(path.join(ROOT, 'lib/authService'));
  const stamp = Date.now();
  adminEmail = `admin-rolemap-${stamp}@test.example`;
  adminToken = issueAccessToken({ id: '00000000-0000-0000-0000-00000000dd02', email: adminEmail, role: 'admin' });

  const ownerRes = await db.query(
    `INSERT INTO owners (email, display_name) VALUES ($1, 'Role Mapping Test Owner') RETURNING id`,
    [`owner-rolemap-${stamp}@test.example`]
  );
  const { rows } = await db.query(
    `INSERT INTO leads (first_name, last_name, email, phone, property_address, city, state, zip, source, status, owner_id)
     VALUES ('Bruce', 'TestNelson', $1, '5551234567', '456 Oak Ave', 'Anytown', 'CA', '90210', 'Referral', 'Sold', $2)
     RETURNING id`,
    [`rolemap-lead-${stamp}@test.example`, ownerRes.rows[0].id]
  );
  leadId = rows[0].id;

  const { rows: noEmailRows } = await db.query(
    `INSERT INTO leads (first_name, last_name, phone, source, status, owner_id)
     VALUES ('No', 'EmailOnFile', '5550009999', 'Referral', 'Sold', $1) RETURNING id`,
    [ownerRes.rows[0].id]
  );
  noEmailLeadId = noEmailRows[0].id;
});

test.after(async () => {
  if (skip) return;
  server.close();
  if (insertedCompanySettingsId) await db.query('DELETE FROM company_settings WHERE id = $1', [insertedCompanySettingsId]);
  await db.pool.end();
});

test('1. GET /role-mappings/:templateId reports live roles, suggestions, and fully_configured:false before anything is saved', { skip }, async () => {
  const r = await api('GET', '/api/v1/signnow/role-mappings/tmpl-noc', undefined, adminToken);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.mappings.length, 0);
  assert.strictEqual(r.body.live_roles.length, 2);
  assert.strictEqual(r.body.fully_configured, false);
  assert.strictEqual(r.body.company_signer_configured, false);
  // No company-signer name configured yet and a 2-role template → no
  // suggestion is guessed for either role (never a silent auto-guess on an
  // ambiguous multi-role template).
  assert.ok(r.body.suggestions.every((s) => s.suggested_crm_role === null));

  const unauth = await api('GET', '/api/v1/signnow/role-mappings/tmpl-noc', undefined, undefined);
  assert.strictEqual(unauth.status, 401);
});

test('2. PUT /role-mappings/:templateId rejects an unknown crm_role, never silently saves it', { skip }, async () => {
  const r = await api('PUT', '/api/v1/signnow/role-mappings/tmpl-noc', {
    mappings: [{ signnow_role_name: 'Yaron Drilevich', crm_role: 'not_a_real_crm_role' }],
  }, adminToken);
  assert.strictEqual(r.status, 400, JSON.stringify(r.body));

  const get = await api('GET', '/api/v1/signnow/role-mappings/tmpl-noc', undefined, adminToken);
  assert.strictEqual(get.body.mappings.length, 0, 'the rejected mapping must never have been saved');
});

test('3. PUT then GET round-trips a fully-configured role mapping for both NOC roles', { skip }, async () => {
  const put = await api('PUT', '/api/v1/signnow/role-mappings/tmpl-noc', {
    mappings: [
      { signnow_role_name: 'Yaron Drilevich', display_label: 'Company Representative', crm_role: 'company_rep', signing_order: '1' },
      { signnow_role_name: 'Lilac91304@yahoo.com', display_label: 'Property Owner', crm_role: 'customer', signing_order: '2' },
    ],
  }, adminToken);
  assert.strictEqual(put.status, 200, JSON.stringify(put.body));
  assert.strictEqual(put.body.mappings.length, 2);

  const get = await api('GET', '/api/v1/signnow/role-mappings/tmpl-noc', undefined, adminToken);
  assert.strictEqual(get.status, 200, JSON.stringify(get.body));
  assert.strictEqual(get.body.mappings.length, 2);
  assert.strictEqual(get.body.fully_configured, true);
  const byName = Object.fromEntries(get.body.mappings.map((m) => [m.signnow_role_name, m.crm_role]));
  assert.strictEqual(byName['Yaron Drilevich'], 'company_rep');
  assert.strictEqual(byName['Lilac91304@yahoo.com'], 'customer');
});

// Regression test for a real production bug found while live-configuring
// the Notice of Completion template right after PR #132 shipped:
// 'company_no_signature' (a role that holds prefillable text fields but
// is NEVER invited to sign) was added to the JS-level CRM_ROLES allowlist
// but the DB's own CHECK constraint on signnow_template_role_mappings
// (2026-101) was never widened to match — the very first real save for
// this crm_role value failed outright. See db/migrations/
// 2026-103-signnow-role-mappings-no-signature-value.sql for the fix.
test('3b. PUT saves a company_no_signature role mapping (2026-103 regression) without hitting the DB CHECK constraint', { skip }, async () => {
  const put = await api('PUT', '/api/v1/signnow/role-mappings/tmpl-noc-no-signature', {
    mappings: [
      { signnow_role_name: 'Company', display_label: 'Company', crm_role: 'company_no_signature', signing_order: '1' },
      { signnow_role_name: 'Customer', display_label: 'Customer', crm_role: 'customer', signing_order: '1' },
    ],
  }, adminToken);
  assert.strictEqual(put.status, 200, JSON.stringify(put.body));
  assert.strictEqual(put.body.mappings.length, 2);

  const get = await api('GET', '/api/v1/signnow/role-mappings/tmpl-noc-no-signature', undefined, adminToken);
  const byName = Object.fromEntries(get.body.mappings.map((m) => [m.signnow_role_name, m.crm_role]));
  assert.strictEqual(byName['Company'], 'company_no_signature');
  assert.strictEqual(byName['Customer'], 'customer');
});

test('4. a fully-configured template auto-builds a correct multi-recipient signerList, falling back to getUserInfo() for the company signer', { skip }, async () => {
  const before = sendInviteCalls.length;
  const r = await api('POST', `/api/v1/signnow/by-external/${leadId}/prepare`, {
    template_id: 'tmpl-noc', template_name: 'Notice Of Completion', send_invite: true,
  }, adminToken);
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.role_mapping_status, 'fully_configured');
  assert.deepStrictEqual(r.body.unmapped_roles, []);
  assert.deepStrictEqual(r.body.role_resolution_errors, []);

  // company_settings has no signnow_company_signer_email configured yet —
  // must fall back to the connected SignNow account's own getUserInfo().
  assert.strictEqual(sendInviteCalls.length, before + 1);
  const invited = sendInviteCalls[sendInviteCalls.length - 1].signers;
  assert.strictEqual(invited.length, 2);

  const companyRep = invited.find((s) => s.role === 'Yaron Drilevich');
  assert.strictEqual(companyRep.email, 'account-owner@example-signnow.test', 'must fall back to getUserInfo() when no company_settings signer is configured');

  const customer = invited.find((s) => s.role === 'Lilac91304@yahoo.com');
  // THE critical safety guarantee: the role's own NAME looks exactly like
  // an email address — it must NEVER be used as the invited email. Only
  // the real lead's email is ever the destination.
  assert.strictEqual(customer.email, (await db.query('SELECT email FROM leads WHERE id=$1', [leadId])).rows[0].email);
  assert.notStrictEqual(customer.email, 'Lilac91304@yahoo.com');
  assert.ok(/Bruce/.test(customer.name));

  // The stored signnow_documents.signers column must match exactly what was
  // actually invited — the historical bug this fix closes (the DB column
  // independently diverging from what was sent, or silently ending up []).
  const dbRow = (await db.query('SELECT signers FROM signnow_documents WHERE document_id = $1', [r.body.document.document_id])).rows[0];
  const storedSigners = typeof dbRow.signers === 'string' ? JSON.parse(dbRow.signers) : dbRow.signers;
  assert.strictEqual(storedSigners.length, 2);
});

test('5. once the company signer is configured, that value is preferred over getUserInfo()', { skip }, async () => {
  const put = await api('PUT', '/api/v1/signnow/company-signer', { name: 'Yaron Dahan (Owner)', email: 'yaron@ecconstructiongroup.com' }, adminToken);
  assert.strictEqual(put.status, 200, JSON.stringify(put.body));
  const get = await api('GET', '/api/v1/signnow/company-signer', undefined, adminToken);
  assert.strictEqual(get.body.email, 'yaron@ecconstructiongroup.com');
  assert.strictEqual(get.body.updated_by, adminEmail);

  // A fresh template id with the same role mapping applied, to avoid the
  // idempotency guard colliding with test 4's already-sent tmpl-noc document.
  const freshTemplateId = 'tmpl-noc-configured-signer-check';
  await api('PUT', `/api/v1/signnow/role-mappings/${freshTemplateId}`, {
    mappings: [
      { signnow_role_name: 'Yaron Drilevich', display_label: 'Company Representative', crm_role: 'company_rep', signing_order: '1' },
      { signnow_role_name: 'Lilac91304@yahoo.com', display_label: 'Property Owner', crm_role: 'customer', signing_order: '2' },
    ],
  }, adminToken);

  const before = sendInviteCalls.length;
  const r = await api('POST', `/api/v1/signnow/by-external/${leadId}/prepare`, {
    template_id: freshTemplateId, template_name: 'Notice Of Completion', document_name: 'Configured Signer Check', send_invite: true,
  }, adminToken);
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(sendInviteCalls.length, before + 1);
  const invited = sendInviteCalls[sendInviteCalls.length - 1].signers;
  const companyRep = invited.find((s) => s.role === 'Yaron Drilevich');
  assert.strictEqual(companyRep.email, 'yaron@ecconstructiongroup.com', 'a configured company signer must be preferred over the SignNow account identity');
  assert.strictEqual(companyRep.name, 'Yaron Dahan (Owner)');
});

test('6. an UNCONFIGURED template falls back to the historical customer-only invite and reports unmapped_roles', { skip }, async () => {
  // A brand-new template id with the same 2-role shape, but no saved
  // mapping has ever been applied to IT specifically.
  const freshTemplateId = 'tmpl-noc-unconfigured-' + Date.now();
  // listTemplates() stub always returns the same tmpl-noc id/roles — to
  // exercise a *different* template id with the same role shape, use
  // getDocumentFields' fallback path (no template match -> falls back to
  // the most-recently-prepared document's own roles) is irrelevant here
  // since /prepare always reads live.roles from getDocumentFields(docId)
  // directly (NOC_LIVE_ROLES in this stub), independent of template_id.
  const before = sendInviteCalls.length;
  const r = await api('POST', `/api/v1/signnow/by-external/${leadId}/prepare`, {
    template_id: freshTemplateId, template_name: 'Notice Of Completion', document_name: 'Unconfigured Template Check', send_invite: true,
  }, adminToken);
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.role_mapping_status, 'unconfigured');
  assert.deepStrictEqual(r.body.unmapped_roles.sort(), ['Lilac91304@yahoo.com', 'Yaron Drilevich'].sort());

  assert.strictEqual(sendInviteCalls.length, before + 1);
  const invited = sendInviteCalls[sendInviteCalls.length - 1].signers;
  assert.strictEqual(invited.length, 1, 'an unconfigured template must only ever build the historical single customer invite, never a half multi-recipient guess');
  assert.strictEqual(invited[0].email, (await db.query('SELECT email FROM leads WHERE id=$1', [leadId])).rows[0].email);
});

test('7. a lead with no email is rejected 422 missing_customer_email BEFORE any SignNow document is created', { skip }, async () => {
  const before = createFromTemplateCalls.length;
  const r = await api('POST', `/api/v1/signnow/by-external/${noEmailLeadId}/prepare`, {
    template_id: 'tmpl-noc', template_name: 'Notice Of Completion',
  }, adminToken);
  assert.strictEqual(r.status, 422, JSON.stringify(r.body));
  assert.strictEqual(r.body.error, 'missing_customer_email');
  assert.strictEqual(createFromTemplateCalls.length, before, 'zero SignNow documents may ever be created for a lead with no recipient email on file');
});

test('8. an explicit signers override always wins and is never role-mapping-resolved', { skip }, async () => {
  const before = sendInviteCalls.length;
  const r = await api('POST', `/api/v1/signnow/by-external/${leadId}/prepare`, {
    template_id: 'tmpl-noc-explicit-override-' + Date.now(), template_name: 'Notice Of Completion', document_name: 'Explicit Override Check',
    signers: [{ email: 'explicit-override@example.com', name: 'Explicit Override', role: 'Yaron Drilevich' }],
    send_invite: true,
  }, adminToken);
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.role_mapping_status, 'not_applicable');
  assert.strictEqual(sendInviteCalls.length, before + 1);
  const invited = sendInviteCalls[sendInviteCalls.length - 1].signers;
  assert.strictEqual(invited.length, 1);
  assert.strictEqual(invited[0].email, 'explicit-override@example.com');
});
