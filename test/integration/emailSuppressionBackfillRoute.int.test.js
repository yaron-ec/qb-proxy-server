/* eslint-disable no-undef */
'use strict';

/**
 * emailSuppressionBackfillRoute.int.test.js — real-Postgres proof of the
 * production-backfill HTTP route (routes/cronJobs.js
 * POST /api/v1/cron/email-suppression-backfill). This route exists so the
 * real, already-tested scripts/importEmailHardBounces.js#runBackfill logic
 * can be run against the real production database through an authenticated
 * HTTP call (X-Worker-Secret, the same gate every other cron route in this
 * file already uses) — never by handing a raw DATABASE_URL to anyone, and
 * never by re-implementing the import logic a second time.
 */

if (!process.env.TEST_DATABASE_URL) {
  console.log('skip emailSuppressionBackfillRoute.int.test.js — TEST_DATABASE_URL not set');
  process.exit(0);
}

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.WORKER_SECRET = 'test-worker-secret';

const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const db = require('../../db/client');

let app;
let server;
let baseUrl;

test.before(async () => {
  await db.query('DELETE FROM email_hard_bounces');
  await db.query(`DELETE FROM leads WHERE email LIKE '%@hubspot.local'`);

  app = express();
  app.use(express.json());
  app.use('/api/v1/cron', require('../../routes/cronJobs'));
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://localhost:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('POST /email-suppression-backfill: no X-Worker-Secret -> 401, nothing changed', async () => {
  const res = await fetch(`${baseUrl}/api/v1/cron/email-suppression-backfill`, { method: 'POST' });
  assert.strictEqual(res.status, 401);
});

test('POST /email-suppression-backfill: report-only (default) returns the real 122-permanent count and changes nothing', async () => {
  const res = await fetch(`${baseUrl}/api/v1/cron/email-suppression-backfill`, {
    method: 'POST',
    headers: { 'x-worker-secret': 'test-worker-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ apply: false }),
  });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.mode, 'report-only');
  assert.strictEqual(body.permanent, 122);
  assert.strictEqual(body.not_permanent_skipped, 2);
  const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM email_hard_bounces');
  assert.strictEqual(rows[0].n, 0, 'report-only must never write a row');
});

test('POST /email-suppression-backfill: apply=true actually suppresses all 122 confirmed addresses, idempotently', async () => {
  const res1 = await fetch(`${baseUrl}/api/v1/cron/email-suppression-backfill`, {
    method: 'POST',
    headers: { 'x-worker-secret': 'test-worker-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ apply: true }),
  });
  assert.strictEqual(res1.status, 200);
  const body1 = await res1.json();
  assert.strictEqual(body1.mode, 'apply');
  const suppressedCount1 = body1.records.filter((r) => r.suppressed).length;
  assert.strictEqual(suppressedCount1, 122);

  const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM email_hard_bounces WHERE source = 'holiday_campaign_2026-12-14'`);
  assert.strictEqual(rows[0].n, 122);

  // Idempotent re-run: everything is now already_suppressed, never a
  // duplicate row and never re-cancelling/re-flagging.
  const res2 = await fetch(`${baseUrl}/api/v1/cron/email-suppression-backfill`, {
    method: 'POST',
    headers: { 'x-worker-secret': 'test-worker-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ apply: true }),
  });
  const body2 = await res2.json();
  const alreadyCount2 = body2.records.filter((r) => r.already_suppressed).length;
  assert.strictEqual(alreadyCount2, 122);
  const { rows: rows2 } = await db.query(`SELECT COUNT(*)::int AS n FROM email_hard_bounces WHERE source = 'holiday_campaign_2026-12-14'`);
  assert.strictEqual(rows2[0].n, 122, 'a second apply run must never create a duplicate row');
});

test('POST /email-suppression-backfill: the @hubspot.local domain sweep suppresses every matching existing lead', async () => {
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ('backfillroute.owner@example.com', 'Backfill Route Owner', true) ON CONFLICT DO NOTHING`);
  const ownerId = (await db.query(`SELECT id FROM owners WHERE email = 'backfillroute.owner@example.com'`)).rows[0].id;
  const { rows: leadRows } = await db.query(
    `INSERT INTO leads (first_name, last_name, owner_id, status, phone, email, created_at)
     VALUES ('Synthetic', 'Placeholder', $1, 'Appointment scheduled', '3105550199', 'noemail_route_test@hubspot.local', '2099-01-01') RETURNING id`,
    [ownerId]
  );
  const leadId = leadRows[0].id;

  const res = await fetch(`${baseUrl}/api/v1/cron/email-suppression-backfill`, {
    method: 'POST',
    headers: { 'x-worker-secret': 'test-worker-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ apply: true }),
  });
  const body = await res.json();
  assert.strictEqual(body.domain_sweep.total_found >= 1, true);
  const ourRecord = body.domain_sweep.records.find((r) => r.lead_id === leadId);
  assert.ok(ourRecord, 'the newly-seeded @hubspot.local lead must appear in the domain sweep');
  assert.strictEqual(ourRecord.suppressed, true);

  const { rows: leadCheck } = await db.query('SELECT email_invalid FROM leads WHERE id = $1', [leadId]);
  assert.strictEqual(leadCheck[0].email_invalid, true);
});
