/* eslint-disable no-undef */
'use strict';

/**
 * leadByExternalRefAuthorization.int.test.js — REAL-Postgres, real-HTTP
 * proof of the December 2026 ownership-policy audit's two most serious
 * findings in routes/leads.js:
 *
 *   1. GET /by-external/:externalRef previously performed NO authorization
 *      check at all — any authenticated role, including sales_rep, could
 *      fetch ANY lead's full record by external_ref, bypassing
 *      resolveOwnerScope entirely (the SAME scoping every other
 *      lead-reading route already enforces).
 *   2. GET /by-external/:externalRef/detail (the composite Lead Detail
 *      page's own primary fetch) had the identical gap, PLUS returned the
 *      lead's embedded `deals` array completely unfiltered — exposing
 *      financial deal data to a role (office) or a user (any sales_rep/
 *      manager not assigned to that specific deal) who could never see it
 *      via routes/deals.js directly.
 *
 * Also proves the revised, explicitly-agreed ownership policy end to end
 * through BOTH routes: admin unrestricted; manager scoped to only their
 * own assigned leads (no longer unrestricted); sales_rep scoped to their
 * own leads (unchanged); office denied by default (no longer
 * company-wide read-only).
 *
 * Skipped without TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
  if (!process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'false';
  process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'int-test-secret-int-test-secret-0123456789';
}

let base, server, db;
const RUN = `extref${Date.now().toString(36)}`;

async function api(token, method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* empty */ }
  return { status: res.status, body: json };
}

let seq = 0;
async function createLead(adminToken, ownerFullName) {
  const r = await api(adminToken, 'POST', '/api/v1/leads', {
    first_name: 'Test', last_name: `ExtRef${++seq}${Date.now() % 100000}`,
    phone: `555${String(1000000 + seq).padStart(7, '0')}`.slice(0, 10),
    project_type: 'Kitchen', source: 'Referral', property_address: '1 Main St', city: 'Los Angeles',
    assigned_rep: ownerFullName,
  });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  return { id: r.body.lead.id, externalRef: r.body.lead.external_ref || r.body.lead.id };
}

test.before(async () => {
  if (skip) return;
  const express = require('express');
  db = require('../../db/client');
  const { issueAccessToken } = require('../../lib/authService');

  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, $2, true) ON CONFLICT DO NOTHING`, [`${RUN}.repA@example.com`, `${RUN} Rep A`]);
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, $2, true) ON CONFLICT DO NOTHING`, [`${RUN}.repB@example.com`, `${RUN} Rep B`]);

  global.__t = {
    admin: issueAccessToken({ id: '00000000-0000-0000-0000-0000000eb001', email: `${RUN}.admin@example.com`, role: 'admin' }),
    managerA: issueAccessToken({ id: '00000000-0000-0000-0000-0000000eb002', email: `${RUN}.repA@example.com`, role: 'manager' }),
    repB: issueAccessToken({ id: '00000000-0000-0000-0000-0000000eb003', email: `${RUN}.repB@example.com`, role: 'sales_rep' }),
    office: issueAccessToken({ id: '00000000-0000-0000-0000-0000000eb004', email: `${RUN}.office@example.com`, role: 'office' }),
  };

  const app = express();
  app.use(express.json());
  app.use('/api/v1/leads', require('../../routes/leads'));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (skip) return;
  server.close();
  await db.pool.end();
});

test('GET /by-external/:externalRef: previously had NO scoping — a manager assigned to lead A cannot fetch lead B (owned by a different rep) by its external_ref', { skip }, async () => {
  const { admin, managerA } = global.__t;
  const leadB = await createLead(admin, `${RUN} Rep B`);
  const r = await api(managerA, 'GET', `/api/v1/leads/by-external/${leadB.externalRef}`);
  assert.strictEqual(r.status, 403, 'a manager must never fetch another owner\'s lead by external_ref, even unscoped before this fix');
});

test('GET /by-external/:externalRef: a manager CAN still fetch their own lead', { skip }, async () => {
  const { admin, managerA } = global.__t;
  const leadA = await createLead(admin, `${RUN} Rep A`);
  const r = await api(managerA, 'GET', `/api/v1/leads/by-external/${leadA.externalRef}`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.lead.id, leadA.id);
});

test('GET /by-external/:externalRef: office is denied (no unrestricted company-wide access)', { skip }, async () => {
  const { admin, office } = global.__t;
  const leadA = await createLead(admin, `${RUN} Rep A`);
  const r = await api(office, 'GET', `/api/v1/leads/by-external/${leadA.externalRef}`);
  assert.strictEqual(r.status, 403);
});

test('GET /by-external/:externalRef: admin is unaffected — can fetch any lead', { skip }, async () => {
  const { admin } = global.__t;
  const leadB = await createLead(admin, `${RUN} Rep B`);
  const r = await api(admin, 'GET', `/api/v1/leads/by-external/${leadB.externalRef}`);
  assert.strictEqual(r.status, 200);
});

test('GET /by-external/:externalRef/detail: previously had NO scoping — sales_rep B cannot fetch lead A\'s full composite detail (lead+activities+deals) by external_ref', { skip }, async () => {
  const { admin, repB } = global.__t;
  const leadA = await createLead(admin, `${RUN} Rep A`);
  const r = await api(repB, 'GET', `/api/v1/leads/by-external/${leadA.externalRef}/detail`);
  assert.strictEqual(r.status, 403);
});

test('GET /by-external/:externalRef/detail: office is denied (previously company-wide read-only)', { skip }, async () => {
  const { admin, office } = global.__t;
  const leadA = await createLead(admin, `${RUN} Rep A`);
  const r = await api(office, 'GET', `/api/v1/leads/by-external/${leadA.externalRef}/detail`);
  assert.strictEqual(r.status, 403);
});

test('GET /by-external/:externalRef/detail: the owner CAN still fetch their own lead\'s full composite detail', { skip }, async () => {
  const { admin, managerA } = global.__t;
  const leadA = await createLead(admin, `${RUN} Rep A`);
  const r = await api(managerA, 'GET', `/api/v1/leads/by-external/${leadA.externalRef}/detail`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.lead.id, leadA.id);
  assert.ok(Array.isArray(r.body.deals));
});

test('GET /by-external/:externalRef/detail: the embedded deals array is filtered through dealModel.canAccessDeal — a deal assigned to a DIFFERENT rep is never leaked even when the lead itself is accessible', { skip }, async () => {
  const { admin, managerA } = global.__t;
  const leadA = await createLead(admin, `${RUN} Rep A`);
  // A deal on lead A, but assigned to Rep B — managerA owns the LEAD but
  // must never see this specific DEAL via the composite detail endpoint,
  // matching exactly what routes/deals.js itself would deny them directly.
  await db.query(
    `INSERT INTO deals (lead_id, name, assigned_rep, created_by) VALUES ($1, $2, $3, $4)`,
    [leadA.id, 'Someone Else\'s Deal', `${RUN} Rep B`, `${RUN}.repB@example.com`]
  );
  const r = await api(managerA, 'GET', `/api/v1/leads/by-external/${leadA.externalRef}/detail`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.deals.length, 0, 'a deal assigned to a different rep must never appear in the composite detail response, even though the lead itself is accessible');
});

test('GET /by-external/:externalRef/detail: admin sees every deal on the lead, unaffected', { skip }, async () => {
  const { admin } = global.__t;
  const leadA = await createLead(admin, `${RUN} Rep A`);
  await db.query(
    `INSERT INTO deals (lead_id, name, assigned_rep, created_by) VALUES ($1, $2, $3, $4)`,
    [leadA.id, 'Admin Sees This', `${RUN} Rep B`, `${RUN}.repB@example.com`]
  );
  const r = await api(admin, 'GET', `/api/v1/leads/by-external/${leadA.externalRef}/detail`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.deals.length, 1);
});
