/* eslint-disable no-undef */
'use strict';

/**
 * auditFollowUpAppointmentDrift.int.test.js — REAL-Postgres proof for
 * scripts/auditFollowUpAppointmentDrift.js, the one-time backfill for leads
 * whose Follow-Up went stale relative to a rescheduled Appointment BEFORE
 * the live reverse-sync fix (lib/booking/bookingService.js#rescheduleAppointment)
 * existed. Simulates the pre-fix historical state directly (the live fix
 * itself is proven separately in followUpAppointmentReverseSync.int.test.js
 * and now prevents this from happening going forward).
 */
const test = require('node:test');
const assert = require('node:assert');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
  if (!process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'false';
}

let db, pool, bookingService, audit;

test.before(async () => {
  if (skip) return;
  db = require('../../db/client');
  pool = db.pool;
  bookingService = require('../../lib/booking/bookingService');
  audit = require('../../scripts/auditFollowUpAppointmentDrift');
});

test.after(async () => {
  if (skip) return;
  await pool.end();
});

async function makeLeadWithAppointment(startAtIso) {
  const ownerR = await pool.query(
    `INSERT INTO owners (email, display_name) VALUES ('yaron@ecconstructiongroup.com', 'Yaron Drilevich')
     ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`
  );
  const ownerId = ownerR.rows[0].id;
  const phone = String(2000000000 + Math.floor(Math.random() * 999999999));
  const leadR = await pool.query(
    `INSERT INTO leads (first_name, last_name, phone, owner_id, status, created_at)
     VALUES ('DriftAudit', $1, $2, $3, 'Appointment scheduled', NOW()) RETURNING id`,
    [`Test${Date.now()}${Math.floor(Math.random() * 100000)}`, phone, ownerId]
  );
  const leadId = leadR.rows[0].id;
  const result = await bookingService.createAppointmentForLead({
    lead_id: leadId, start_at: startAtIso, skip_travel: false, actor: 'test',
  });
  return { leadId, ownerId, appointmentId: result.appointment.id };
}

test('CONFIRMED_STALE: a Follow-Up stuck at a superseded appointment time is found via reschedule lineage and safely repaired', { skip }, async () => {
  const day1 = new Date(Date.now() + 1000 * 60 * 60 * 24 * 200).toISOString().slice(0, 10) + 'T20:30:00.000Z'; // 1:30pm PT-ish, far future
  const { leadId, appointmentId } = await makeLeadWithAppointment(day1);

  // Put the Follow-Up in sync with the appointment (the state before any reschedule).
  const { isoToLaParts } = require('../../lib/booking/calendarOutbox');
  const localBefore = isoToLaParts(day1, 'America/Los_Angeles');
  await pool.query(
    `UPDATE leads SET follow_up_date = $1, follow_up_time = $2, follow_up_type = 'Meeting', follow_up_status = 'pending' WHERE id = $3`,
    [localBefore.date, localBefore.hhmmColon, leadId]
  );

  // Reschedule the appointment (the live reverse-sync fix will correctly move the
  // follow-up too) — then simulate the PRE-FIX historical bug by reverting the
  // follow-up back to the OLD, now-superseded time directly in the DB.
  const day2 = new Date(Date.now() + 1000 * 60 * 60 * 24 * 220).toISOString().slice(0, 10) + 'T02:00:00.000Z';
  const resch = await bookingService.rescheduleAppointment(appointmentId, { new_start_at: day2, actor: 'test' });
  assert.strictEqual(resch.follow_up_synced, true, 'sanity: the live fix did move it');
  await pool.query(
    `UPDATE leads SET follow_up_date = $1, follow_up_time = $2 WHERE id = $3`,
    [localBefore.date, localBefore.hhmmColon, leadId]
  );

  const candidates = await audit.findCandidateLeads(null);
  const mine = candidates.find(c => c.lead_id === leadId);
  assert.ok(mine, 'the reverted lead must be found as a candidate');

  const lineage = await audit.getLineage(resch.appointment.id);
  assert.ok(lineage.length >= 2, 'lineage must include both the original and rescheduled appointment rows');
  const result = audit.classify(mine, lineage);
  assert.strictEqual(result.verdict, 'CONFIRMED_STALE');

  // --apply path, exercised directly via the exported applyFix through main()'s own module —
  // re-require the script's internal applyFix is not exported, so drive it via the CLI surface instead.
  const { execFileSync } = require('child_process');
  const out = execFileSync('node', ['scripts/auditFollowUpAppointmentDrift.js', '--apply', `--confirm-host=${new URL(process.env.DATABASE_URL).hostname}`, '--json'], {
    cwd: require('path').join(__dirname, '..', '..'),
    env: process.env,
  }).toString();
  const report = JSON.parse(out);
  const record = report.records.find(r => r.lead_id === leadId);
  assert.ok(record, 'the lead must appear in the apply report');
  assert.strictEqual(record.verdict, 'CONFIRMED_STALE');
  assert.strictEqual(record.apply_result.applied, true);

  const after = await pool.query('SELECT follow_up_date, follow_up_time FROM leads WHERE id = $1', [leadId]);
  const localAfter = isoToLaParts(day2, 'America/Los_Angeles');
  assert.strictEqual(after.rows[0].follow_up_date.toISOString ? after.rows[0].follow_up_date.toISOString().slice(0, 10) : after.rows[0].follow_up_date, localAfter.date);
  assert.strictEqual(String(after.rows[0].follow_up_time).slice(0, 5), localAfter.hhmmColon);

  const note = await pool.query(
    `SELECT content FROM activities WHERE lead_id = $1 AND author LIKE 'remediation:follow-up-appointment-drift:%' ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  assert.ok(note.rows[0] && /drift backfill/i.test(note.rows[0].content));

  // Idempotent: a second run finds nothing left to do for this lead.
  const out2 = execFileSync('node', ['scripts/auditFollowUpAppointmentDrift.js', '--apply', `--confirm-host=${new URL(process.env.DATABASE_URL).hostname}`, '--json'], {
    cwd: require('path').join(__dirname, '..', '..'),
    env: process.env,
  }).toString();
  const report2 = JSON.parse(out2);
  assert.ok(!report2.records.find(r => r.lead_id === leadId), 'already-fixed lead must not reappear as a candidate');
});

test('AMBIGUOUS: a Meeting follow-up date/time with no match anywhere in the appointment lineage is reported, never auto-repaired', { skip }, async () => {
  const day1 = new Date(Date.now() + 1000 * 60 * 60 * 24 * 240).toISOString().slice(0, 10) + 'T17:00:00.000Z';
  const { leadId } = await makeLeadWithAppointment(day1);

  // A Meeting follow-up on a date that was NEVER this appointment's own date/time,
  // at any point in its history — the genuinely ambiguous case.
  await pool.query(
    `UPDATE leads SET follow_up_date = '2031-09-09', follow_up_time = '10:00', follow_up_type = 'Meeting', follow_up_status = 'pending' WHERE id = $1`,
    [leadId]
  );

  const candidates = await audit.findCandidateLeads(null);
  const mine = candidates.find(c => c.lead_id === leadId);
  assert.ok(mine);
  const lineage = await audit.getLineage(mine.appointment_id);
  const result = audit.classify(mine, lineage);
  assert.strictEqual(result.verdict, 'AMBIGUOUS');

  const { execFileSync } = require('child_process');
  const out = execFileSync('node', ['scripts/auditFollowUpAppointmentDrift.js', '--apply', `--confirm-host=${new URL(process.env.DATABASE_URL).hostname}`, '--json'], {
    cwd: require('path').join(__dirname, '..', '..'),
    env: process.env,
  }).toString();
  const report = JSON.parse(out);
  const record = report.records.find(r => r.lead_id === leadId);
  assert.ok(record);
  assert.strictEqual(record.verdict, 'AMBIGUOUS');
  assert.strictEqual(record.apply_result, undefined, 'an ambiguous record is never touched');

  const after = await pool.query('SELECT follow_up_date FROM leads WHERE id = $1', [leadId]);
  const d = after.rows[0].follow_up_date;
  assert.strictEqual(d.toISOString ? d.toISOString().slice(0, 10) : d, '2031-09-09', 'the ambiguous follow-up must be left completely untouched');
});
