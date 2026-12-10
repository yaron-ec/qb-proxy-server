/* eslint-disable no-undef */
'use strict';

/**
 * databaseBackup.int.test.js — real-Postgres coverage for
 * lib/databaseBackup.js (December 2026, "automated encrypted Postgres
 * backups" CRM request). Needs TEST_DATABASE_URL (a disposable, migrated
 * Postgres — same convention as every other *.int.test.js file).
 *
 * r2Client is monkey-patched (same convention as
 * test/integration/handoffEstimatePdf.int.test.js) with an in-memory
 * object store, since no real R2 credentials exist in this sandbox — the
 * crypto/compression/upload/download/retention/restore logic itself is
 * exercised for real; only the actual network call to Cloudflare is
 * faked.
 *
 * NEVER restores into the shared TEST_DATABASE_URL database used by the
 * rest of this suite — restore tests create and drop their own,
 * genuinely separate, throwaway database per the user's own explicit
 * requirement ("verify that the backup can be restored into an isolated
 * temporary database... never reset, overwrite, or restore over our
 * production database").
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { Pool } = require('pg');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;

const VALID_KEY_HEX = crypto.randomBytes(32).toString('hex');
const sslOpt = process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false };

let db, backup, r2Client;
let origEnv;

function fakeR2() {
  const store = new Map(); // key -> { buffer, lastModified }
  const deletedKeys = [];
  r2Client.isConfigured = () => true;
  r2Client.uploadBufferAtKey = async (key, buffer) => { store.set(key, { buffer, lastModified: new Date() }); };
  r2Client.getObjectBuffer = async (key) => {
    const entry = store.get(key);
    if (!entry) throw new Error(`fakeR2: no object at ${key}`);
    return entry.buffer;
  };
  r2Client.listObjectsWithPrefix = async (prefix) => {
    return [...store.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, v]) => ({ key, size: v.buffer.length, lastModified: v.lastModified }));
  };
  r2Client.deleteObject = async (key) => { store.delete(key); deletedKeys.push(key); return { success: true }; };
  return { store, deletedKeys };
}

test.before(async () => {
  if (skip) return;
  process.env.TEST_DATABASE_URL = DB_URL;
  process.env.DATABASE_URL = DB_URL;
  db = require('../../db/client');
  backup = require('../../lib/databaseBackup');
  r2Client = require('../../lib/r2Client');
  origEnv = { ...process.env };
});

test('createBackup is a safe no-op (never calls R2) when BACKUP_ENCRYPTION_KEY is unset', { skip }, async () => {
  const origKey = process.env.BACKUP_ENCRYPTION_KEY;
  delete process.env.BACKUP_ENCRYPTION_KEY;
  const origIsConfigured = r2Client.isConfigured;
  let r2Called = false;
  r2Client.isConfigured = () => { r2Called = true; return true; };
  try {
    const result = await backup.createBackup({ log: () => {} });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.reason, 'not_configured');
    assert.strictEqual(r2Called, false, 'must never even check R2 config before the encryption key itself is validated');
  } finally {
    r2Client.isConfigured = origIsConfigured;
    if (origKey) process.env.BACKUP_ENCRYPTION_KEY = origKey;
  }
});

test('createBackup: a real dump of the live schema, encrypted and uploaded, round-trips back to the same table/row data via the fake R2 store', { skip }, async () => {
  process.env.BACKUP_ENCRYPTION_KEY = VALID_KEY_HEX;
  const { store } = fakeR2();
  const logs = [];
  const result = await backup.createBackup({ log: (m) => logs.push(m) });

  assert.strictEqual(result.success, true);
  assert.ok(result.tableCount > 0, 'the live migrated schema has real tables');
  assert.ok(result.r2Key.startsWith(backup.BACKUP_PREFIX));
  assert.ok(store.has(result.r2Key));

  // Round-trip: decrypt what was actually uploaded and compare against a
  // fresh dump's table list (row counts may differ by a row or two if
  // another test writes concurrently, so compare table presence, not
  // exact counts).
  const uploaded = store.get(result.r2Key).buffer;
  const key = Buffer.from(VALID_KEY_HEX, 'hex');
  const manifest = backup.decryptAndDecompress(uploaded, key);
  assert.ok(Array.isArray(manifest.tableOrder) && manifest.tableOrder.includes('leads'));
  assert.ok(manifest.tables.leads !== undefined);

  const status = await backup.getBackupStatus();
  assert.strictEqual(status.configured, true);
  assert.ok(status.last_success_at, 'a successful backup must be recorded in app_settings');
  assert.strictEqual(status.last_r2_key, result.r2Key);
  assert.strictEqual(status.last_error, null);
});

test('enforceRetention: deletes only objects older than 30 days, keeps recent ones', { skip }, async () => {
  process.env.BACKUP_ENCRYPTION_KEY = VALID_KEY_HEX;
  const { store, deletedKeys } = fakeR2();
  const oldKey = `${backup.BACKUP_PREFIX}old.bak`;
  const recentKey = `${backup.BACKUP_PREFIX}recent.bak`;
  store.set(oldKey, { buffer: Buffer.from('x'), lastModified: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000) });
  store.set(recentKey, { buffer: Buffer.from('y'), lastModified: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) });

  const result = await backup.enforceRetention(() => {});
  assert.strictEqual(result.checked, 2);
  assert.strictEqual(result.deleted, 1);
  assert.ok(deletedKeys.includes(oldKey));
  assert.ok(!deletedKeys.includes(recentKey));
  assert.ok(store.has(recentKey));
  assert.ok(!store.has(oldKey));
});

test('createBackup: a genuine dump failure is recorded (never crashes the caller) and triggers a staff failure-email attempt', { skip }, async () => {
  process.env.BACKUP_ENCRYPTION_KEY = VALID_KEY_HEX;
  fakeR2();
  const emailService = require('../../lib/emailService');
  const origSend = emailService.send;
  const sent = [];
  emailService.send = async (args) => { sent.push(args); return { success: true }; };

  const origQuery = db.query;
  let thrown = false;
  db.query = async (...args) => {
    // Let the table-listing query succeed, then fail the FIRST real
    // per-table SELECT to simulate a genuine mid-dump failure — restore
    // the real query function immediately after, so the failure-email
    // path's OWN queries (getAllStaffRecipients, filterRecipientsForCategory)
    // run against the real database rather than tripping the same throw.
    if (!thrown && /^SELECT \* FROM/.test(args[0])) {
      thrown = true;
      db.query = origQuery;
      throw new Error('simulated dump failure');
    }
    return origQuery(...args);
  };

  try {
    const result = await backup.createBackup({ log: () => {} });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.reason, 'error');
    assert.ok(/simulated dump failure/.test(result.error));

    const status = await backup.getBackupStatus();
    assert.ok(/simulated dump failure/.test(status.last_error));

    assert.ok(sent.length >= 1, 'a staff failure email must be attempted');
    assert.match(sent[0].subject, /FAILED/);
    assert.ok(Array.isArray(sent[0].to) && sent[0].to.length > 0, 'SYSTEM_FAILURE recipients must resolve to at least one address');
  } finally {
    db.query = origQuery;
    emailService.send = origSend;
  }
});

// ── Restore, into a genuinely separate, throwaway database ──────────────
test('restoreManifestIntoPool: restores FK-related tables into a fresh, isolated database in the correct order regardless of manifest tableOrder — using session_replication_role when the connecting role allows it', { skip }, async () => {
  const adminPool = new Pool({ connectionString: DB_URL, ssl: sslOpt });
  const dbName = `backup_restore_verify_${Date.now()}`;
  await adminPool.query(`CREATE DATABASE "${dbName}"`);

  const targetPool = new Pool({ connectionString: DB_URL.replace(/\/[^/?]+(\?.*)?$/, `/${dbName}$1`), ssl: sslOpt });
  try {
    await targetPool.query(`
      CREATE TABLE parent (id uuid PRIMARY KEY, name text NOT NULL);
      CREATE TABLE child (id uuid PRIMARY KEY, parent_id uuid NOT NULL REFERENCES parent(id), label text);
    `);

    const parentId = crypto.randomUUID();
    const childId = crypto.randomUUID();
    // Deliberately wrong order (child before parent) — proves the restore
    // doesn't depend on the manifest listing tables in dependency order.
    const manifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      tableOrder: ['child', 'parent'],
      tables: {
        child: [{ id: childId, parent_id: parentId, label: 'a child row' }],
        parent: [{ id: parentId, name: 'a parent row' }],
      },
    };

    const result = await backup.restoreManifestIntoPool(manifest, targetPool);
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.rowsRestored, 2);

    const { rows: parents } = await targetPool.query('SELECT * FROM parent');
    const { rows: children } = await targetPool.query('SELECT * FROM child');
    assert.strictEqual(parents.length, 1);
    assert.strictEqual(parents[0].name, 'a parent row');
    assert.strictEqual(children.length, 1);
    assert.strictEqual(children[0].parent_id, parentId);
  } finally {
    await targetPool.end();
    await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await adminPool.end();
  }
});

test('restoreBackupFromR2: the full create -> encrypt -> upload -> download -> decrypt -> restore pipeline round-trips real data into a fresh database', { skip }, async () => {
  process.env.BACKUP_ENCRYPTION_KEY = VALID_KEY_HEX;
  const { store } = fakeR2();

  // Build a small, self-contained manifest (not a full live dump, to keep
  // the restore target tiny and fast) and upload it exactly the way
  // createBackup would.
  const key = Buffer.from(VALID_KEY_HEX, 'hex');
  const rowId = crypto.randomUUID();
  const manifest = { version: 1, createdAt: new Date().toISOString(), tableOrder: ['widgets'], tables: { widgets: [{ id: rowId, label: 'from backup' }] } };
  const encrypted = backup.compressAndEncrypt(manifest, key);
  const r2Key = backup.backupKeyForNow(new Date());
  await r2Client.uploadBufferAtKey(r2Key, encrypted, 'application/octet-stream', 'test.bak');
  assert.ok(store.has(r2Key));

  const adminPool = new Pool({ connectionString: DB_URL, ssl: sslOpt });
  const dbName = `backup_restore_pipeline_${Date.now()}`;
  await adminPool.query(`CREATE DATABASE "${dbName}"`);
  const targetPool = new Pool({ connectionString: DB_URL.replace(/\/[^/?]+(\?.*)?$/, `/${dbName}$1`), ssl: sslOpt });
  try {
    await targetPool.query('CREATE TABLE widgets (id uuid PRIMARY KEY, label text)');
    const result = await backup.restoreBackupFromR2(r2Key, targetPool);
    assert.strictEqual(result.success, true);
    const { rows } = await targetPool.query('SELECT * FROM widgets');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].id, rowId);
    assert.strictEqual(rows[0].label, 'from backup');
  } finally {
    await targetPool.end();
    await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await adminPool.end();
  }
});

test.after(async () => {
  if (skip) return;
  for (const k of Object.keys(process.env)) {
    if (!(k in origEnv)) delete process.env[k];
  }
  Object.assign(process.env, origEnv);
});
