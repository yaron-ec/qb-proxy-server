/* eslint-disable no-undef */
'use strict';

/**
 * followUpAppointmentMismatch.test.js — pure unit coverage for
 * routes/leads.js#followUpAppointmentMismatch (November 2026 "John John"
 * production incident fix): a read-only signal surfaced on the serialized
 * lead so the CRM can warn a rep the moment a Follow-Up diverges from the
 * active Appointment, instead of this only being discoverable later via a
 * stale Google Calendar event. Mirrors (but does not literally share code
 * with — see the function's own header) scripts/auditAppointmentFollowUp.js's
 * DIVERGENT classification; this test pins the comparison logic itself.
 *
 * December 2026 "Murray Davis" production incident fix: a Phone Call (or
 * Text/Email/Other) follow-up is NEVER compared against the appointment
 * any more — only a Meeting follow-up can ever be "the same event" as a
 * real appointment (lib/booking/followUpAppointmentSync.js only syncs
 * Meeting follow-ups; "A Phone Call is never an appointment" is a
 * permanent rule). Murray Davis had a genuine Meeting appointment on one
 * date and an intentionally independent Phone Call follow-up on a later
 * date — two separate, real events — yet got a false "doesn't match"
 * warning. The tests below that used to assert a Phone Call follow-up WAS
 * compared are rewritten to assert the opposite.
 */
const test = require('node:test');
const assert = require('node:assert');
const { followUpAppointmentMismatch } = require('../routes/leads');

const appt = { date: '2026-11-20', time: '09:00', kind: 'Meeting', status: 'scheduled' };

test('no active appointment -> never a mismatch, regardless of follow-up', () => {
  assert.strictEqual(followUpAppointmentMismatch({ follow_up_date: '2026-11-23', follow_up_type: 'Meeting' }, null), null);
});

test('no dated, scheduled-type follow-up -> never a mismatch', () => {
  assert.strictEqual(followUpAppointmentMismatch({ follow_up_date: null, follow_up_type: null }, appt), null);
  assert.strictEqual(followUpAppointmentMismatch({ follow_up_date: '2026-11-23', follow_up_type: 'Text' }, appt), null);
  assert.strictEqual(followUpAppointmentMismatch({ follow_up_date: '2026-11-23', follow_up_type: 'Other' }, appt), null);
});

test('Murray Davis shape: a dated Phone Call follow-up on a DIFFERENT date/time than an active Meeting appointment -> never a mismatch (two intentionally independent events)', () => {
  const r = followUpAppointmentMismatch({ follow_up_date: '2026-11-27', follow_up_time: '10:00', follow_up_type: 'Phone Call' }, appt);
  assert.strictEqual(r, null);
});

test('a dated Phone Call follow-up on the SAME date/time as the appointment is still never a mismatch (Phone Call is structurally never "the same event" as a Meeting appointment)', () => {
  const r = followUpAppointmentMismatch({ follow_up_date: '2026-11-20', follow_up_time: '09:00', follow_up_type: 'Phone Call' }, appt);
  assert.strictEqual(r, null);
});

test('identical date/time/kind -> null (a MIRROR, not a divergence warning)', () => {
  const r = followUpAppointmentMismatch({ follow_up_date: '2026-11-20', follow_up_time: '09:00', follow_up_type: 'Meeting' }, appt);
  assert.strictEqual(r, null);
});

test('the exact John John shape: different date -> different_date', () => {
  const r = followUpAppointmentMismatch({ follow_up_date: '2026-11-23', follow_up_time: '09:00', follow_up_type: 'Meeting' }, appt);
  assert.deepStrictEqual(r, {
    reason: 'different_date',
    appointment_date: '2026-11-20', appointment_time: '09:00', appointment_kind: 'Meeting',
  });
});

test('same date, different time -> different_time', () => {
  const r = followUpAppointmentMismatch({ follow_up_date: '2026-11-20', follow_up_time: '14:00', follow_up_type: 'Meeting' }, appt);
  assert.strictEqual(r.reason, 'different_time');
});

test('same date and time, but the active appointment is a legacy Phone-Call-kind row -> kind_only (the one case a Meeting follow-up can still legitimately diverge in kind)', () => {
  const legacyPhoneCallAppt = { date: '2026-11-20', time: '09:00', kind: 'Phone Call', status: 'scheduled' };
  const r = followUpAppointmentMismatch({ follow_up_date: '2026-11-20', follow_up_time: '09:00', follow_up_type: 'Meeting' }, legacyPhoneCallAppt);
  assert.strictEqual(r.reason, 'kind_only');
});

test('a dated Phone Call follow-up is NEVER checked against the appointment, even on a different date (Murray Davis)', () => {
  const r = followUpAppointmentMismatch({ follow_up_date: '2026-12-01', follow_up_time: null, follow_up_type: 'Phone Call' }, appt);
  assert.strictEqual(r, null);
});

test('leads.follow_up_date is a plain TEXT column (db/migrations/2026-09-crm-core.sql) — never a Date object needing conversion here', () => {
  const r = followUpAppointmentMismatch({ follow_up_date: '2026-11-23', follow_up_time: '09:00:00', follow_up_type: 'Meeting' }, appt);
  // follow_up_time with seconds (":00" appended) must still compare correctly against the appointment's "HH:MM" time.
  assert.strictEqual(r.reason, 'different_date');
});

test('a missing follow_up_time (never scheduled with a time) never crashes and compares as null vs the appointment time', () => {
  const r = followUpAppointmentMismatch({ follow_up_date: '2026-11-20', follow_up_time: null, follow_up_type: 'Meeting' }, appt);
  assert.strictEqual(r.reason, 'different_time');
});
