/* eslint-disable no-undef */
'use strict';

/**
 * databaseBackup.test.js — pure, DB/R2-free unit coverage for
 * lib/databaseBackup.js's crypto/compression/key-format logic. Real
 * dump/restore/retention/failure-alert coverage against real Postgres (and
 * a stubbed r2Client) lives in test/integration/databaseBackup.int.test.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const backup = require('../lib/databaseBackup');

const VALID_KEY_HEX = crypto.randomBytes(32).toString('hex');

test('compressAndEncrypt/decryptAndDecompress round-trip: an encrypted backup decrypts back to the exact original manifest', () => {
  const key = Buffer.from(VALID_KEY_HEX, 'hex');
  const manifest = { version: 1, createdAt: new Date().toISOString(), tables: { leads: [{ id: '1', name: 'Jane' }] }, tableOrder: ['leads'] };
  const encrypted = backup.compressAndEncrypt(manifest, key);
  assert.ok(Buffer.isBuffer(encrypted));
  const decrypted = backup.decryptAndDecompress(encrypted, key);
  assert.deepStrictEqual(decrypted, manifest);
});

test('decryptAndDecompress: a tampered backup (one flipped byte in the ciphertext) fails loudly rather than silently returning wrong data', () => {
  const key = Buffer.from(VALID_KEY_HEX, 'hex');
  const manifest = { version: 1, createdAt: new Date().toISOString(), tables: { leads: [] }, tableOrder: ['leads'] };
  const encrypted = backup.compressAndEncrypt(manifest, key);
  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 0xff; // flip the last ciphertext byte
  assert.throws(() => backup.decryptAndDecompress(tampered, key));
});

test('decryptAndDecompress: the wrong key fails to decrypt (never silently produces garbage that happens to parse)', () => {
  const key = Buffer.from(VALID_KEY_HEX, 'hex');
  const wrongKey = crypto.randomBytes(32);
  const manifest = { version: 1, createdAt: new Date().toISOString(), tables: {}, tableOrder: [] };
  const encrypted = backup.compressAndEncrypt(manifest, key);
  assert.throws(() => backup.decryptAndDecompress(encrypted, wrongKey));
});

test('backupKeyForNow: produces a stable, sortable, prefix-scoped key with no colons or dots (safe as an R2 object key)', () => {
  const now = new Date('2026-12-10T03:37:00.123Z');
  const key = backup.backupKeyForNow(now);
  assert.ok(key.startsWith(backup.BACKUP_PREFIX));
  assert.ok(key.endsWith('.bak'));
  assert.ok(!key.includes(':'));
  assert.ok(!/\.\d+Z\.bak$/.test(key), 'milliseconds must be stripped from the key');
});

test('backupKeyForNow: two different instants produce different, lexicographically ordered keys', () => {
  const earlier = backup.backupKeyForNow(new Date('2026-12-01T00:00:00Z'));
  const later = backup.backupKeyForNow(new Date('2026-12-02T00:00:00Z'));
  assert.notStrictEqual(earlier, later);
  assert.ok(earlier < later);
});

test('RETENTION_DAYS is exactly 30, per the explicit requirement', () => {
  assert.strictEqual(backup.RETENTION_DAYS, 30);
});

// ── checkDatabaseBackup (System Health) ──────────────────────────────────
// Monkey-patches lib/databaseBackup's exported getBackupStatus, the same
// convention as every other health-check test in this file (overwriting a
// property on the shared, cached module object, then restoring it).
test('checkDatabaseBackup: not configured -> credential_present false, with both missing env hints listed', async () => {
  const health = require('../lib/systemHealthChecks');
  const dbBackup = require('../lib/databaseBackup');
  const orig = dbBackup.getBackupStatus;
  dbBackup.getBackupStatus = async () => ({ configured: false });
  try {
    const result = await health.checkDatabaseBackup();
    assert.strictEqual(result.credential_present, false);
    assert.ok(result.missing_env.some((m) => m.includes('BACKUP_ENCRYPTION_KEY')));
  } finally {
    dbBackup.getBackupStatus = orig;
  }
});

test('checkDatabaseBackup: configured but never succeeded -> DEGRADED-shaped (ok:false, degraded:true), never silently healthy', async () => {
  const health = require('../lib/systemHealthChecks');
  const dbBackup = require('../lib/databaseBackup');
  const orig = dbBackup.getBackupStatus;
  dbBackup.getBackupStatus = async () => ({ configured: true, last_success_at: null, last_attempt_at: null, last_error: null, retention_days: 30 });
  try {
    const result = await health.checkDatabaseBackup();
    assert.strictEqual(result.credential_present, true);
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, true);
  } finally {
    dbBackup.getBackupStatus = orig;
  }
});

test('checkDatabaseBackup: a recent successful backup -> CONNECTED-shaped (ok:true, degraded:false)', async () => {
  const health = require('../lib/systemHealthChecks');
  const dbBackup = require('../lib/databaseBackup');
  const orig = dbBackup.getBackupStatus;
  dbBackup.getBackupStatus = async () => ({
    configured: true, last_success_at: new Date().toISOString(), last_attempt_at: new Date().toISOString(),
    last_error: null, last_table_count: 80, last_row_count: 50000, retention_days: 30,
  });
  try {
    const result = await health.checkDatabaseBackup();
    assert.strictEqual(result.live_check.ok, true);
    assert.strictEqual(result.live_check.degraded, false);
  } finally {
    dbBackup.getBackupStatus = orig;
  }
});

test('checkDatabaseBackup: a stale last-success (>36h old) is reported degraded, not silently connected', async () => {
  const health = require('../lib/systemHealthChecks');
  const dbBackup = require('../lib/databaseBackup');
  const orig = dbBackup.getBackupStatus;
  const staleDate = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  dbBackup.getBackupStatus = async () => ({ configured: true, last_success_at: staleDate, last_attempt_at: staleDate, last_error: null, retention_days: 30 });
  try {
    const result = await health.checkDatabaseBackup();
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, true);
    assert.match(result.live_check.message, /daily cron may not be running/);
  } finally {
    dbBackup.getBackupStatus = orig;
  }
});
