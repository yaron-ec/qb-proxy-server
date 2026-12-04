/* eslint-disable no-undef */
'use strict';

/**
 * routingAuthorization.int.test.js — REAL-Postgres, real-HTTP proof of the
 * December 2026 safety-review fix to GET /api/v1/routing/daily-schedule.
 *
 * CONFIRMED PRODUCTION GAP (code read + live Railway traffic, December
 * 2026 authorization audit): this route previously applied NO ownership
 * scoping of any kind — any authenticated role, including sales_rep,
 * could pass owner=all (or another rep's own display name/email) and
 * receive every lead's name/address/phone/email/project type scheduled
 * for a given date, company-wide, bypassing routes/leads.js's
 * resolveOwnerScope entirely (the SAME authorization every other
 * lead-reading route — list, detail, CSV/Sheets export — already
 * enforces). The frontend's own code comment in MobileDayView.jsx
 * ("Railway API handles owner-scoping server-side") had assumed this was
 * already true — it was not.
 *
 * Fix (routes/routing.js#daily-schedule): resolveOwnerScope is now called
 * first. admin/manager/office keep unrestricted owner=all / owner=<any>
 * access, unchanged. A sales_rep's own `owner` query param is IGNORED and
 * forced to their own identity, so a raw API call (bypassing the
 * frontend's own UI entirely) can never see another rep's day or the
 * whole company's schedule, regardless of what the client sends.
 *
 * Exercises the real HTTP route end to end — only Google Maps is stubbed
 * (deterministic, no network access), matching
 * test/integration/currentActionRouting.int.test.js's own established
 * convention for this exact route. Skipped without TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
  if (!process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'false';
  process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'int-test-secret-int-test-secret-0123456789';
  const p = require.resolve('../../lib/googleMapsClient');
  require.cache[p] = {
    id: p, filename: p, loaded: true,
    exports: {
      isConfigured: () => true,
      normalizeAddress: (a, c) => [a, c].filter(Boolean).join(', '),
      geocodeAddress: async () => null,
      computeRoute: async () => null,
    },
  };
  const captureAlertsPath = require.resolve('../../lib/captureAlerts');
  require.cache[captureAlertsPath] = {
    id: captureAlertsPath, filename: captureAlertsPath, loaded: true,
    exports: { sendNewLeadAlert: async () => {}, ALERT_RECIPIENTS: [] },
  };
}

let base, server, db, pickDay;
let ipSeq = 1;
const RUN = `routeauth${Date.now().toString(36)}`;

async function api(token, method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `10.12.${Math.floor(ipSeq / 250) % 250}.${(ipSeq++ % 250) + 1}`,
      authorization: 'Bearer ' + token,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* empty */ }
  return { status: res.status, body: json };
}

const rnd = (lo, n) => lo + Math.floor(Math.random() * n);
const randomPhone = () => `${rnd(200, 800)}${rnd(200, 800)}${String(rnd(0, 10000)).padStart(4, '0')}`;
let seq = 0;
async function createLead(adminToken, repName, lastName) {
  const r = await api(adminToken, 'POST', '/api/v1/leads', {
    first_name: 'Test', last_name: `${lastName}${++seq}${Date.now() % 100000}`, phone: randomPhone(),
    project_type: 'Kitchen', source: 'Referral', property_address: '1 Main St', city: 'Los Angeles',
    assigned_rep: repName,
  });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  return r.body.lead.id;
}
async function setFollowUp(adminToken, leadId, date, time) {
  const r = await api(adminToken, 'PUT', `/api/v1/leads/${leadId}/follow-up`, { follow_up_date: date, follow_up_time: time, follow_up_type: 'Meeting', follow_up_status: 'pending' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
}

test.before(async () => {
  if (skip) return;
  const express = require('express');
  db = require('../../db/client');
  pickDay = await require('./freeDays').loadFreeDayPicker(db);
  const { issueAccessToken } = require('../../lib/authService');

  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, $2, true) ON CONFLICT DO NOTHING`, [`${RUN}.repA@example.com`, `${RUN} Rep A`]);
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, $2, true) ON CONFLICT DO NOTHING`, [`${RUN}.repB@example.com`, `${RUN} Rep B`]);

  global.__routeauth_tokens = {
    admin: issueAccessToken({ id: '00000000-0000-0000-0000-00000000a001', email: `${RUN}.admin@example.com`, role: 'admin' }),
    repA: issueAccessToken({ id: '00000000-0000-0000-0000-00000000a002', email: `${RUN}.repA@example.com`, role: 'sales_rep' }),
    repB: issueAccessToken({ id: '00000000-0000-0000-0000-00000000a003', email: `${RUN}.repB@example.com`, role: 'sales_rep' }),
  };

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/v1/leads', require('../../routes/leads'));
  app.use('/api/v1/routing', require('../../routes/routing'));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (skip) return;
  server.close();
  await db.pool.end();
});

test('a sales_rep calling GET /daily-schedule?owner=all gets ONLY their own leads — the raw query param is ignored, never widened', { skip }, async () => {
  const { admin, repA } = global.__routeauth_tokens;
  const day = pickDay();
  const leadA = await createLead(admin, `${RUN} Rep A`, 'RepALead');
  const leadB = await createLead(admin, `${RUN} Rep B`, 'RepBLead');
  await setFollowUp(admin, leadA, day, '09:00');
  await setFollowUp(admin, leadB, day, '10:00');

  const r = await api(repA, 'GET', `/api/v1/routing/daily-schedule?date=${day}&owner=all`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const ids = (r.body.schedule || []).map((s) => s.id);
  assert.ok(ids.includes(leadA), 'must still see their own lead');
  assert.ok(!ids.includes(leadB), 'must NEVER see another rep\'s lead, even though the request asked for owner=all');
});

test('a sales_rep calling GET /daily-schedule?owner=<another rep\'s name> STILL only gets their own leads — the param is forced, not merely validated', { skip }, async () => {
  const { admin, repA } = global.__routeauth_tokens;
  const day = pickDay();
  const leadA = await createLead(admin, `${RUN} Rep A`, 'RepALead2');
  const leadB = await createLead(admin, `${RUN} Rep B`, 'RepBLead2');
  await setFollowUp(admin, leadA, day, '09:00');
  await setFollowUp(admin, leadB, day, '10:00');

  const r = await api(repA, 'GET', `/api/v1/routing/daily-schedule?date=${day}&owner=${encodeURIComponent(`${RUN} Rep B`)}`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const ids = (r.body.schedule || []).map((s) => s.id);
  assert.ok(ids.includes(leadA), 'must still see their own lead regardless of the requested owner param');
  assert.ok(!ids.includes(leadB), 'explicitly requesting another rep\'s name must never actually return that rep\'s leads');
});

test('admin calling GET /daily-schedule?owner=all is completely unaffected — sees every rep\'s leads, unchanged', { skip }, async () => {
  const { admin } = global.__routeauth_tokens;
  const day = pickDay();
  const leadA = await createLead(admin, `${RUN} Rep A`, 'RepALead3');
  const leadB = await createLead(admin, `${RUN} Rep B`, 'RepBLead3');
  await setFollowUp(admin, leadA, day, '09:00');
  await setFollowUp(admin, leadB, day, '10:00');

  const r = await api(admin, 'GET', `/api/v1/routing/daily-schedule?date=${day}&owner=all`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const ids = (r.body.schedule || []).map((s) => s.id);
  assert.ok(ids.includes(leadA) && ids.includes(leadB), 'admin must see every rep\'s leads, exactly as before this fix');
});

test('a sales_rep with no matching active owners row gets 200 with zero leads — fails closed, never errors open', { skip }, async () => {
  const { issueAccessToken } = require('../../lib/authService');
  const day = pickDay();
  const ghostToken = issueAccessToken({ id: '00000000-0000-0000-0000-00000000a099', email: `${RUN}.ghost@example.com`, role: 'sales_rep' });
  const r = await api(ghostToken, 'GET', `/api/v1/routing/daily-schedule?date=${day}&owner=all`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(r.body.schedule, []);
});
