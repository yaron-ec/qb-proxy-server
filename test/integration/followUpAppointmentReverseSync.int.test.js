/* eslint-disable no-undef */
'use strict';

/**
 * followUpAppointmentReverseSync.int.test.js — REAL-Postgres end-to-end
 * coverage for two December 2026 production incidents on the same
 * Follow-Up <-> Appointment sync subsystem:
 *
 *  - "Saleem Sheriff": rescheduling an appointment directly through the
 *    Appointment editor (PUT /:id/appointment) left the lead's Follow-Up /
 *    Next Update silently stale at the OLD date/time, triggering a false
 *    "doesn't match" warning. lib/booking/followUpAppointmentSync.js only
 *    ever synced Follow-Up -> Appointment; bookingService.rescheduleAppointment
 *    now also propagates Appointment -> Follow-Up, but ONLY when the
 *    Follow-Up is a dated Meeting whose date/time was an EXACT match of the
 *    appointment being moved (i.e. it was actually tracking that exact
 *    appointment) — never a coincidental match, never a different type.
 *
 *  - "Murray Davis": an active Meeting appointment plus an intentionally
 *    INDEPENDENT Phone Call follow-up on a different date was showing the
 *    same false mismatch warning. routes/leads.js#followUpAppointmentMismatch
 *    now only ever compares a Meeting-type follow-up against the
 *    appointment — a Phone Call (or Text/Email/Other) follow-up is never
 *    compared, since it can never be "the same event" as a real appointment.
 *
 * Runs only when TEST_DATABASE_URL points at a DISPOSABLE, migrated
 * Postgres database — skipped otherwise.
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

const google = {
  events: new Map(),
  reset() { this.events.clear(); },
};
if (DB_URL) {
  const gPath = require.resolve('../../lib/booking/googleCalendarClient');
  require.cache[gPath] = {
    id: gPath, filename: gPath, loaded: true,
    exports: {
      getAccessToken: async () => 'fake-token',
      createOrUpdateEvent: async (_t, _cal, body) => {
        const existed = google.events.has(body.id) && google.events.get(body.id).status !== 'cancelled';
        google.events.set(body.id, { ...body, status: 'confirmed' });
        return { id: body.id, alreadyExisted: existed };
      },
      updateEvent: async (_t, _cal, id, body) => {
        google.events.set(id, { ...body, id, status: 'confirmed' });
        return { id };
      },
      cancelEvent: async (_t, _cal, id) => {
        const e = google.events.get(id);
        if (e) e.status = 'cancelled';
        return { ok: true, alreadyGone: !e };
      },
      getEvent: async (_t, _cal, id) => {
        const e = google.events.get(id);
        return e && e.status !== 'cancelled' ? { exists: true } : { exists: false, reason: 'missing' };
      },
      listByExt: async () => [],
      listEvents: async () => [],
    },
  };
}

let base, server, db, token;
const ADMIN = { id: '00000000-0000-0000-0000-0000000000a1', email: 'yaron@ecconstructiongroup.com', role: 'admin' };
let ipSeq = 1;

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `10.1.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`,
      authorization: 'Bearer ' + token,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* empty */ }
  return { status: res.status, body: json };
}

let seq = 0;
const rnd = (lo, n) => lo + Math.floor(Math.random() * n);
const randomPhone = () => `${rnd(200, 800)}${rnd(200, 800)}${String(rnd(0, 10000)).padStart(4, '0')}`;
function capturePayload(extra) {
  seq++;
  return {
    first_name: 'ReverseSync', last_name: `Test${seq}${Date.now() % 100000}`,
    phone: randomPhone(), project_type: 'Kitchen', source: 'Referral', assigned_rep: 'Yaron Drilevich',
    ...extra,
  };
}

let pickDay;
async function getLead(id) {
  const r = await api('GET', `/api/v1/leads/${id}`);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  return r.body.lead;
}

let googleModulesState;

test.before(async () => {
  if (skip) return;
  const express = require('express');
  db = require('../../db/client');
  pickDay = await require('./freeDays').loadFreeDayPicker(db);
  const { issueAccessToken } = require('../../lib/authService');
  googleModulesState = await require('./ensureGoogleModulesEnabled').ensureGoogleModulesEnabled(db);
  require('../../lib/companyConfig').invalidate();
  await db.query(
    `INSERT INTO owners (email, display_name) VALUES ('yaron@ecconstructiongroup.com', 'Yaron Drilevich')
     ON CONFLICT DO NOTHING`);
  token = issueAccessToken(ADMIN);
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/v1/leads', require('../../routes/leads'));
  app.use('/api/public/capture', require('../../routes/publicCapture'));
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

test('Saleem Sheriff shape: rescheduling the appointment via the Appointment editor moves a Follow-Up that was tracking it, and clears the mismatch', { skip }, async () => {
  const day1 = pickDay();
  const create = await api('POST', '/api/public/capture', capturePayload({ appointment_date: day1, appointment_time: '13:30', appointment_type: 'Meeting' }), null);
  assert.strictEqual(create.status, 201, JSON.stringify(create.body));
  const leadId = create.body.lead.id;

  // Set a Meeting follow-up that EXACTLY mirrors the just-created appointment
  // (simulating a lead that was already in sync before the reschedule bug).
  const setFu = await api('PUT', `/api/v1/leads/${leadId}/follow-up`, { follow_up_date: day1, follow_up_time: '13:30', follow_up_type: 'Meeting' });
  assert.strictEqual(setFu.status, 200, JSON.stringify(setFu.body));
  // The forward sync (Follow-Up -> Appointment) should have left the SAME appointment in place
  // (no_op, already matching) rather than creating a second one.
  const before = await getLead(leadId);
  assert.strictEqual(before.follow_up_date, day1);
  assert.strictEqual(before.follow_up_time, '13:30');
  assert.strictEqual(before.follow_up_appointment_mismatch, null);

  // Reschedule the appointment DIRECTLY via the Appointment editor — never touching
  // the Follow-Up fields in the request, exactly like Saleem Sheriff's report.
  const day2 = pickDay();
  const resch = await api('PUT', `/api/v1/leads/${leadId}/appointment`, { appointment_date: day2, appointment_time: '18:00', appointment_type: 'Meeting' });
  assert.strictEqual(resch.status, 200, JSON.stringify(resch.body));
  assert.strictEqual(resch.body.action, 'appointment_rescheduled');

  const after = await getLead(leadId);
  assert.strictEqual(after.appointment_date, day2);
  assert.strictEqual(after.appointment_time, '18:00');
  assert.strictEqual(after.follow_up_date, day2, 'the Follow-Up must move with the rescheduled appointment it was tracking');
  assert.strictEqual(after.follow_up_time, '18:00');
  assert.strictEqual(after.follow_up_appointment_mismatch, null, 'no stale-mismatch warning after the automatic reverse sync');

  const note = await db.query(
    `SELECT content FROM activities WHERE lead_id = $1 AND author = 'system:follow-up-appointment-sync' ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  assert.ok(note.rows[0] && /automatically moved/i.test(note.rows[0].content), 'the automatic move is recorded in the activity timeline');
});

test('Murray Davis shape: an active Meeting appointment plus an intentionally independent Phone Call follow-up never shows a mismatch, before or after a reschedule', { skip }, async () => {
  const day1 = pickDay();
  const create = await api('POST', '/api/public/capture', capturePayload({ appointment_date: day1, appointment_time: '14:00', appointment_type: 'Meeting' }), null);
  assert.strictEqual(create.status, 201, JSON.stringify(create.body));
  const leadId = create.body.lead.id;

  // An INDEPENDENT Phone Call follow-up on a later, unrelated date/time —
  // never derived from, and never meant to represent, the Meeting appointment.
  const futureDay = '2031-06-10';
  const setFu = await api('PUT', `/api/v1/leads/${leadId}/follow-up`, { follow_up_date: futureDay, follow_up_time: '10:00', follow_up_type: 'Phone Call' });
  assert.strictEqual(setFu.status, 200, JSON.stringify(setFu.body));

  let lead = await getLead(leadId);
  assert.strictEqual(lead.appointment_date, day1);
  assert.strictEqual(lead.follow_up_date, futureDay);
  assert.strictEqual(lead.follow_up_type, 'Phone Call');
  assert.strictEqual(lead.follow_up_appointment_mismatch, null, 'a Phone Call follow-up is never compared against the Meeting appointment');

  // Reschedule the Meeting appointment to a different day — the independent
  // Phone Call follow-up must be completely untouched, and still never flagged.
  const day2 = pickDay();
  const resch = await api('PUT', `/api/v1/leads/${leadId}/appointment`, { appointment_date: day2, appointment_time: '09:00', appointment_type: 'Meeting' });
  assert.strictEqual(resch.status, 200, JSON.stringify(resch.body));

  lead = await getLead(leadId);
  assert.strictEqual(lead.appointment_date, day2);
  assert.strictEqual(lead.follow_up_date, futureDay, 'the independent follow-up must never move');
  assert.strictEqual(lead.follow_up_time, '10:00');
  assert.strictEqual(lead.follow_up_type, 'Phone Call');
  assert.strictEqual(lead.follow_up_appointment_mismatch, null);
});

test('a COMPLETED Meeting follow-up that used to track an appointment is never reopened by a later, unrelated reschedule', { skip }, async () => {
  const day1 = pickDay();
  const create = await api('POST', '/api/public/capture', capturePayload({ appointment_date: day1, appointment_time: '11:00', appointment_type: 'Meeting' }), null);
  assert.strictEqual(create.status, 201, JSON.stringify(create.body));
  const leadId = create.body.lead.id;

  const setFu = await api('PUT', `/api/v1/leads/${leadId}/follow-up`, { follow_up_date: day1, follow_up_time: '11:00', follow_up_type: 'Meeting' });
  assert.strictEqual(setFu.status, 200, JSON.stringify(setFu.body));
  const mark = await api('PUT', `/api/v1/leads/${leadId}/follow-up`, { follow_up_date: day1, follow_up_time: '11:00', follow_up_type: 'Meeting', follow_up_status: 'completed' });
  assert.strictEqual(mark.status, 200, JSON.stringify(mark.body));

  const day2 = pickDay();
  const resch = await api('PUT', `/api/v1/leads/${leadId}/appointment`, { appointment_date: day2, appointment_time: '15:00', appointment_type: 'Meeting' });
  assert.strictEqual(resch.status, 200, JSON.stringify(resch.body));

  const lead = await getLead(leadId);
  assert.strictEqual(lead.follow_up_date, day1, 'a completed follow-up is historical and must never be silently moved');
  assert.strictEqual(lead.follow_up_time, '11:00');
  assert.strictEqual(lead.follow_up_status, 'completed');
});
