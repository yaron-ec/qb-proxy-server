/* eslint-disable no-undef */
'use strict';

/**
 * estimateFollowupDryRunActivationMigration.int.test.js — REAL-Postgres
 * proof for db/migrations/2026-98-estimate-followup-dry-run-explicit-activation.sql
 * (the migration that flips the estimate-followup dryRun runtime flag to
 * false, per explicit written authorization from the account owner — see
 * that migration's own header for the full authorization trail and the
 * pre-conditions independently verified via live production logs before
 * it was written).
 *
 * Skipped without TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('path');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;
const ROOT = path.join(__dirname, '..', '..');
const MIGRATION_SQL = fs.readFileSync(
  path.join(ROOT, 'db/migrations/2026-98-estimate-followup-dry-run-explicit-activation.sql'),
  'utf8'
);

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
}

const KEY = 'estimate_followup_runtime_flags';

test('2026-98 migration flips dryRun to false while preserving the other two flags and setBy/setAt', { skip }, async () => {
  const db = require(path.join(ROOT, 'db/client'));
  await db.ensureSchema();
  await db.query(`DELETE FROM app_settings WHERE key = $1`, [KEY]);
  await db.query(
    `INSERT INTO app_settings (key, value, type) VALUES ($1, $2::jsonb, 'json')`,
    [
      KEY,
      JSON.stringify({
        dryRun: true,
        replyDetectionEnabled: true,
        replyNotificationsEnabled: true,
        setBy: 'migration:2026-93:synced-from-live-worker-evidence',
        setAt: null,
      }),
    ]
  );

  await db.query(MIGRATION_SQL);

  const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = $1`, [KEY]);
  assert.strictEqual(rows.length, 1);
  const value = rows[0].value;
  assert.strictEqual(value.dryRun, false, 'dryRun must flip to false');
  assert.strictEqual(value.replyDetectionEnabled, true, 'replyDetectionEnabled must be preserved untouched');
  assert.strictEqual(value.replyNotificationsEnabled, true, 'replyNotificationsEnabled must be preserved untouched');
  assert.match(value.setBy, /explicit-written-authorization/, 'setBy must record the attributable reason');
  assert.ok(value.setAt && !Number.isNaN(Date.parse(value.setAt)), 'setAt must be a real timestamp, never null');

  await db.query(`DELETE FROM app_settings WHERE key = $1`, [KEY]);
});

test('2026-98 migration is idempotent and never hardcodes the other two flags', { skip }, async () => {
  const db = require(path.join(ROOT, 'db/client'));
  await db.query(`DELETE FROM app_settings WHERE key = $1`, [KEY]);
  await db.query(
    `INSERT INTO app_settings (key, value, type) VALUES ($1, $2::jsonb, 'json')`,
    [
      KEY,
      JSON.stringify({
        dryRun: true,
        replyDetectionEnabled: false,
        replyNotificationsEnabled: true,
        setBy: 'admin@example.com',
        setAt: '2026-01-01T00:00:00.000Z',
      }),
    ]
  );

  await db.query(MIGRATION_SQL);
  await db.query(MIGRATION_SQL);

  const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = $1`, [KEY]);
  assert.strictEqual(rows[0].value.dryRun, false);
  assert.strictEqual(rows[0].value.replyDetectionEnabled, false, 'preserves whatever the real stored value was, never hardcodes true');
  assert.strictEqual(rows[0].value.replyNotificationsEnabled, true);

  await db.query(`DELETE FROM app_settings WHERE key = $1`, [KEY]);
});

test('2026-98 migration is a safe no-op when the row does not exist', { skip }, async () => {
  const db = require(path.join(ROOT, 'db/client'));
  await db.query(`DELETE FROM app_settings WHERE key = $1`, [KEY]);
  await assert.doesNotReject(db.query(MIGRATION_SQL));
  const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = $1`, [KEY]);
  assert.strictEqual(rows.length, 0);
});

test('getRuntimeFlags() reads dryRun:false after the migration applies, end to end', { skip }, async () => {
  const db = require(path.join(ROOT, 'db/client'));
  const runtimeConfig = require(path.join(ROOT, 'lib/estimateFollowupRuntimeConfig'));
  await db.query(`DELETE FROM app_settings WHERE key = $1`, [KEY]);
  await db.query(
    `INSERT INTO app_settings (key, value, type) VALUES ($1, $2::jsonb, 'json')`,
    [
      KEY,
      JSON.stringify({
        dryRun: true,
        replyDetectionEnabled: true,
        replyNotificationsEnabled: true,
        setBy: 'migration:2026-93:synced-from-live-worker-evidence',
        setAt: null,
      }),
    ]
  );

  await db.query(MIGRATION_SQL);

  const flags = await runtimeConfig.getRuntimeFlags();
  assert.strictEqual(flags.dryRun, false);
  assert.strictEqual(flags.replyDetectionEnabled, true);
  assert.strictEqual(flags.replyNotificationsEnabled, true);
  assert.strictEqual(flags.source, 'app_settings');

  await db.query(`DELETE FROM app_settings WHERE key = $1`, [KEY]);
});
