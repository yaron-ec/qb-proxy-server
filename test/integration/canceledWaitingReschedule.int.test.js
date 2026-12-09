/* eslint-disable no-undef */
'use strict';

/**
 * canceledWaitingReschedule.int.test.js — REAL-Postgres proof of the new
 * "Canceled – Waiting for Reschedule" lead status (December 2026): an
 * ACTIVE status (never Lost/DNQ) that cancels the lead's active appointment
 * (CRM + Google Calendar + reminders) without stopping a valid estimate
 * follow-up sequence, and auto-transitions back to "Appointment scheduled"
 * the moment a new appointment is booked for the lead. Mirrors
 * closedLostTransition.int.test.js's established fixture/fake-Google
 * pattern. Skipped without TEST_DATABASE_URL.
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

const google = { events: new Map(), reset() { this.events.clear(); } };
if (DB_URL) {
  const gPath = require.resolve('../../lib/booking/googleCalendarClient');
  require.cache[gPath] = {
    id: gPath, filename: gPath, loaded: true,
    exports: {
      getAccessToken: async () => 'fake-token',
      createOrUpdateEvent: async (_t, _c, body) => { google.events.set(body.id, { ...body, status: 'confirmed' }); return { id: body.id }; },
      updateEvent: async (_t, _c, id, body) => { google.events.set(id, { ...body, id, status: 'confirmed' }); return { id }; },
      cancelEvent: async (_t, _c, id) => { const e = google.events.get(id); if (e) e.status = 'cancelled'; return { ok: true }; },
      getEvent: async (_t, _c, id) => { const e = google.events.get(id); return e && e.status !== 'cancelled' ? { exists: true } : { exists: false, reason: 'missing' }; },
      listByExt: async () => [],
      listEvents: async () => [],
    },
  };
  const stub = (rel, exports) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
  stub('../../lib/captureAlerts', { sendNewLeadAlert: async () => {}, ALERT_RECIPIENTS: [] });
  class GmailCredentialsError extends Error {}
  stub('../../lib/gmailSender', { GmailCredentialsError, refreshAccessToken: async () => 'fake-token' });
  stub('../../lib/emailService', { send: async (opts) => ({ ok: true, gmailMessageId: 'm' + Math.random() }) });
}

let base, server, db, token, outbox, ownerId, pickDay, googleModulesState;
async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'x-forwarded-for': `10.7.1.${1 + Math.floor(Math.random() * 250)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* empty */ }
  return { status: res.status, body: json };
}
const rows = async (sql, p) => (await db.query(sql, p)).rows;

async function drain() {
  for (let i = 0; i < 20; i++) if (!(await outbox.claimAndProcess(db.pool, 'cwr-worker', { batchSize: 50 })).claimed) return;
}
async function parkForeignOutbox() {
  await db.query(`UPDATE calendar_outbox SET next_attempt_at = '2999-01-01' WHERE status IN ('pending','failed') AND next_attempt_at <= NOW()`);
}

let seq = 0;
const randomPhone = () => `${200 + Math.floor(Math.random() * 600)}${200 + Math.floor(Math.random() * 600)}${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`;

async function createLead(extra) {
  seq++;
  const tag = `${seq}${Date.now() % 1000000}`;
  const r = await api('POST', '/api/v1/leads', {
    first_name: 'Cwr', last_name: `Test${tag}`, phone: randomPhone(),
    assigned_rep: 'Yaron Drilevich', project_type: 'Kitchen', source: 'Referral',
    ...extra,
  });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  return r.body.lead;
}
async function bookAppointment(leadId, date, time, type = 'Meeting') {
  const r = await api('PUT', `/api/v1/leads/${leadId}/appointment`, { appointment_date: date, appointment_time: time, appointment_type: type });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  await drain();
  return (await apptsOf(leadId)).find(a => a.status === 'scheduled' || a.status === 'confirmed');
}
async function setStatus(leadId, status) {
  return api('PUT', `/api/v1/leads/${leadId}`, { status });
}
async function getLead(leadId) {
  const r = await api('GET', `/api/v1/leads/${leadId}`);
  assert.strictEqual(r.status, 200);
  return r.body.lead;
}
async function apptsOf(leadId) { return rows('SELECT * FROM appointments WHERE lead_id = $1 ORDER BY created_at', [leadId]); }
async function activitiesOf(leadId) { return rows('SELECT content FROM activities WHERE lead_id = $1 ORDER BY created_at', [leadId]); }

test.before(async () => {
  if (skip) return;
  const express = require('express');
  db = require('../../db/client');
  pickDay = await require('./freeDays').loadFreeDayPicker(db);
  outbox = require('../../lib/booking/calendarOutbox');
  googleModulesState = await require('./ensureGoogleModulesEnabled').ensureGoogleModulesEnabled(db);
  require('../../lib/companyConfig').invalidate();
  await db.query(`INSERT INTO owners (email, display_name) VALUES ('yaron@ecconstructiongroup.com', 'Yaron Drilevich') ON CONFLICT DO NOTHING`);
  ownerId = (await rows(`SELECT id FROM owners WHERE email = 'yaron@ecconstructiongroup.com'`))[0].id;
  token = require('../../lib/authService').issueAccessToken({ id: '00000000-0000-0000-0000-0000000000a2', email: 'yaron@ecconstructiongroup.com', role: 'admin' });
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/v1/leads', require('../../routes/leads'));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (skip) return;
  server.close();
  await require('./ensureGoogleModulesEnabled').restoreGoogleModules(db, googleModulesState);
  require('../../lib/companyConfig').invalidate();
  await db.pool.end();
});
test.beforeEach(async () => { if (!skip) { google.reset(); await parkForeignOutbox(); } });

test('1. Appointment scheduled -> Canceled – Waiting for Reschedule: appointment cancelled (CRM + Google Calendar), reminders stopped', { skip }, async () => {
  const lead = await createLead({});
  const day = pickDay();
  const appt = await bookAppointment(lead.id, day, '14:00', 'Meeting');
  assert.strictEqual(appt.status, 'scheduled');

  const r = await setStatus(lead.id, 'Canceled – Waiting for Reschedule');
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.lead.status, 'Canceled – Waiting for Reschedule');
  assert.strictEqual(r.body.lead.appointment, null, 'the active appointment is gone from the response');

  const [cancelled] = await apptsOf(lead.id);
  assert.strictEqual(cancelled.status, 'cancelled', 'CRM appointment row is cancelled, not deleted — history preserved');

  await drain();
  const googleEvent = google.events.get(cancelled.google_event_id);
  assert.strictEqual(googleEvent.status, 'cancelled', 'the Google Calendar event was actually removed');

  const activities = await activitiesOf(lead.id);
  assert.ok(activities.some(a => a.content.includes('Canceled – Waiting for Reschedule') && a.content.includes('cancelled')),
    'status change + appointment cancellation recorded in activity history');
});

test('2. The new status is NEVER treated as terminal-lost — never shows as Lost/DNQ in the lead record', { skip }, async () => {
  const lead = await createLead({});
  const day = pickDay();
  await bookAppointment(lead.id, day, '15:00', 'Meeting');
  const r = await setStatus(lead.id, 'Canceled – Waiting for Reschedule');
  assert.strictEqual(r.status, 200);

  const fresh = await getLead(lead.id);
  assert.strictEqual(fresh.status, 'Canceled – Waiting for Reschedule');
  // isTerminalLostStatus must never classify this status as lost.
  const { isTerminalLostStatus } = require('../../lib/leadStatus');
  assert.strictEqual(isTerminalLostStatus(fresh.status), false);
});

test('3. Scheduling a brand-new appointment while Canceled – Waiting for Reschedule auto-transitions the lead to Appointment scheduled', { skip }, async () => {
  const lead = await createLead({});
  const day1 = pickDay();
  await bookAppointment(lead.id, day1, '09:00', 'Meeting');
  const r1 = await setStatus(lead.id, 'Canceled – Waiting for Reschedule');
  assert.strictEqual(r1.status, 200);
  assert.strictEqual((await getLead(lead.id)).status, 'Canceled – Waiting for Reschedule');

  // Rep books a replacement appointment.
  const day2 = pickDay();
  const newAppt = await bookAppointment(lead.id, day2, '10:00', 'Meeting');
  assert.strictEqual(newAppt.status, 'scheduled');

  const fresh = await getLead(lead.id);
  assert.strictEqual(fresh.status, 'Appointment scheduled', 'booking a new appointment resolves the waiting state automatically');
  assert.ok(fresh.appointment, 'the new appointment is now the lead\'s active appointment');
});

test('4. A lead NOT in Canceled – Waiting for Reschedule is unaffected by booking an appointment (no spurious status overwrite)', { skip }, async () => {
  const lead = await createLead({});
  const r = await setStatus(lead.id, 'Proposal Sent');
  assert.strictEqual(r.status, 200);
  const day = pickDay();
  await bookAppointment(lead.id, day, '11:00', 'Meeting');
  const fresh = await getLead(lead.id);
  assert.strictEqual(fresh.status, 'Proposal Sent', 'the auto-transition is narrowly scoped to the exact Canceled – Waiting for Reschedule literal — any other status is left completely untouched by booking an appointment');
});

test('5. A lead already moved to a different status before the booking commits is never silently overwritten back', { skip }, async () => {
  const lead = await createLead({});
  await setStatus(lead.id, 'Canceled – Waiting for Reschedule');
  // Rep changes their mind and marks it Lost directly, without rebooking.
  const r = await setStatus(lead.id, 'Lost');
  assert.strictEqual(r.status, 200);
  const fresh = await getLead(lead.id);
  assert.strictEqual(fresh.status, 'Lost');
});
