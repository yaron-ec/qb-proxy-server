/* eslint-disable no-undef */
'use strict';

/**
 * reminderEngineStatus.int.test.js — REAL-Postgres proof for
 * lib/reminderEngineStatus.js (December 2026 Appointment Reminder Engine
 * Status redesign). The pure unit suite (test/reminderEngineStatus.test.js)
 * stubs db/client.js entirely, which can prove the state-classification
 * logic correct but can never prove the pending-counts SQL itself is
 * valid/correct against the real `reminder_claims` schema. This file
 * proves exactly that: a real INSERT of claims in each real-world status,
 * then a real call to getEngineStatus() against the real table, confirming
 * the counts it reports match what a human would expect.
 *
 * Skipped without TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { randomUUID } = require('crypto');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;
const ROOT = path.join(__dirname, '..', '..');

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
}

async function insertClaim(db, { status, leaseOffsetMs }) {
  await db.query(
    `INSERT INTO reminder_claims (reminder_key, lead_id, appointment_date, reminder_window, status, lease_expires_at)
     VALUES ($1, $2, CURRENT_DATE, '12h', $3, NOW() + make_interval(secs => $4))`,
    [`test-${randomUUID()}`, `lead-${randomUUID()}`, status, leaseOffsetMs / 1000]
  );
}

test('getEngineStatus: real pending counts against the real reminder_claims schema', { skip }, async () => {
  const db = require(path.join(ROOT, 'db/client'));
  const { getEngineStatus } = require(path.join(ROOT, 'lib/reminderEngineStatus'));

  await db.ensureSchema();
  // Start from a clean slate for this specific count so the test is not
  // sensitive to leftover rows from other integration tests sharing this DB.
  await db.query(`DELETE FROM reminder_claims WHERE reminder_key LIKE 'test-%'`);

  // Two genuinely "in flight right now" claims (live lease).
  await insertClaim(db, { status: 'processing', leaseOffsetMs: 60000 });
  await insertClaim(db, { status: 'processing', leaseOffsetMs: 60000 });
  // One claim awaiting its retry backoff.
  await insertClaim(db, { status: 'failed', leaseOffsetMs: 30000 });
  // One EXPIRED processing claim (a crashed worker's stale claim) — must
  // NOT be counted as "in flight," since nothing is actually working it.
  await insertClaim(db, { status: 'processing', leaseOffsetMs: -60000 });
  // One EXPIRED failed claim whose retry window has already passed and
  // would be picked up by claimExpiredLease on the next tick — not
  // counted as "awaiting retry" (it's eligible to be reclaimed right now,
  // not waiting).
  await insertClaim(db, { status: 'failed', leaseOffsetMs: -60000 });
  // One already-terminal claim — never counted as pending in any sense.
  await insertClaim(db, { status: 'sent', leaseOffsetMs: 60000 });

  const status = await getEngineStatus();
  assert.strictEqual(status.pending.available, true);
  assert.strictEqual(status.pending.processing, 2);
  assert.strictEqual(status.pending.awaitingRetry, 1);

  await db.query(`DELETE FROM reminder_claims WHERE reminder_key LIKE 'test-%'`);
});

test('getEngineStatus: reads the real reminder_runs singleton row end to end', { skip }, async () => {
  const db = require(path.join(ROOT, 'db/client'));
  const health = require(path.join(ROOT, 'lib/reminderHealth'));
  const { getEngineStatus } = require(path.join(ROOT, 'lib/reminderEngineStatus'));

  await db.ensureSchema();
  // Mirrors the real engine's own call sequence (lib/reminderEngine.js
  // #processReminders calls recordRunStart() before recordRunSuccess()) —
  // recordRunSuccess() alone never sets last_run_at.
  await health.recordRunStart();
  await health.recordRunSuccess({ scanned: 10, sent: 2, skipped: 1 }, 1234);

  const status = await getEngineStatus();
  assert.strictEqual(status.hasEverRun, true);
  assert.strictEqual(status.state, 'healthy');
  assert.ok(status.lastSuccessfulRunAt);
  assert.strictEqual(status.consecutiveFailures, 0);
});
