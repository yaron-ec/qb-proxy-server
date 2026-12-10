/* eslint-disable no-undef */
'use strict';

/**
 * databaseBackup — automated, encrypted, daily full-database backups to the
 * existing Cloudflare R2 bucket (December 2026, Railway Postgres has no
 * native backup on this plan without a paid upgrade — this is the
 * requested alternative built on infrastructure already in place).
 *
 * WHAT IS BACKED UP, AND WHY SCHEMA IS DELIBERATELY EXCLUDED:
 *   This backs up DATA ONLY — every row of every base table in the
 *   `public` schema — never DDL. The schema itself is already perfectly,
 *   deterministically reproducible from this repository's own
 *   version-controlled db/migrate.js + db/migrations/*.sql (confirmed: 93
 *   migration files, applied in order, recorded in schema_migrations).
 *   Backing up DDL as well would duplicate what git already guarantees,
 *   and would make a restore depend on the exact migration history at
 *   backup time matching the target database — backing up data only and
 *   restoring it onto a FRESH, already-migrated schema is simpler and
 *   more robust. This also means a restore needs no `pg_dump`/`pg_restore`
 *   binary at all (this backend's own build does not install one — the
 *   root Dockerfile is not what actually builds this service on Railway;
 *   it uses the RAILPACK builder, which auto-detects Node.js and does not
 *   install arbitrary system packages) — everything here is pure
 *   Node.js + the already-installed `pg` driver.
 *
 * FORMAT: JSON (one array of rows per table) -> gzip (zlib) -> AES-256-GCM
 *   encrypt, under a DEDICATED env var, BACKUP_ENCRYPTION_KEY (a 32-byte
 *   key, hex-encoded) — deliberately NOT the same key as ENCRYPTION_KEY
 *   (used for integration_credentials) or ENCRYPTION_KEY_V2, so rotating
 *   one key never affects the other. GCM is used specifically for its
 *   built-in authentication tag — a corrupted or tampered backup fails to
 *   decrypt loudly rather than silently restoring wrong data. Container
 *   layout: [12-byte IV][16-byte auth tag][ciphertext] as one binary
 *   Buffer, uploaded as a single R2 object — no base64 overhead.
 *
 * RESTORE ORDERING (no pg_dump/pg_restore, so foreign-key order matters):
 *   First tries `SET session_replication_role = replica` inside the
 *   restore transaction (disables FK/trigger enforcement for that session
 *   only — the standard Postgres bulk-load technique), which lets every
 *   table insert in ANY order. If the connecting role lacks the privilege
 *   (error 42501), falls back to a multi-pass loader: repeatedly attempts
 *   every not-yet-loaded table, skipping one that still hits a foreign-key
 *   violation (23503) until a full pass makes zero progress, then reports
 *   exactly which table(s) could never be loaded (should only happen on a
 *   genuinely malformed backup, never a legitimate one, since every table
 *   this backs up came from a schema with no circular FK cycles).
 *
 * SAFETY: restoreBackup() takes an explicit `targetPool` parameter — it
 *   NEVER implicitly restores into this process's own production
 *   db/client.js pool. The only way to restore over the real database
 *   would be to explicitly pass that pool in, which nothing in this
 *   module or its callers ever does. Every caller in this codebase (the
 *   System Health check, the daily cron, the boot-time first-backup
 *   check) only ever calls createBackup(), never restoreBackup() — the
 *   restore path exists for the one-time local verification this feature
 *   required, and for a future operator-run disaster-recovery procedure
 *   (see docs/DATABASE_BACKUP_RECOVERY.md), run deliberately against an
 *   explicitly-chosen target, never automatically.
 */

const zlib = require('zlib');
const crypto = require('crypto');
const db = require('../db/client');
const r2Client = require('./r2Client');

const BACKUP_PREFIX = 'backups/postgres/';
const RETENTION_DAYS = 30;
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;

function getEncryptionKey() {
  const hex = process.env.BACKUP_ENCRYPTION_KEY;
  if (!hex) return null;
  try {
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== 32) return null; // AES-256 requires exactly 32 bytes
    return buf;
  } catch (e) {
    return null;
  }
}

/** Every base table in the public schema, sorted for a deterministic dump order. */
async function listBackupTables() {
  const { rows } = await db.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name`
  );
  return rows.map((r) => r.table_name);
}

/**
 * Dump every row of every public base table into one in-memory manifest.
 * Table/column identifiers come only from information_schema (never user
 * input), so a quoted identifier is safe here.
 */
async function dumpDatabase() {
  const tables = await listBackupTables();
  const manifest = { version: 1, createdAt: new Date().toISOString(), tables: {}, tableOrder: tables };
  let totalRows = 0;
  for (const table of tables) {
    const { rows } = await db.query(`SELECT * FROM "${table}"`);
    manifest.tables[table] = rows;
    totalRows += rows.length;
  }
  return { manifest, tableCount: tables.length, rowCount: totalRows };
}

function compressAndEncrypt(manifest, key) {
  const json = JSON.stringify(manifest);
  const gzipped = zlib.gzipSync(Buffer.from(json, 'utf8'));
  const iv = crypto.randomBytes(GCM_IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(gzipped), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, ciphertext]);
}

function decryptAndDecompress(buffer, key) {
  if (buffer.length < GCM_IV_LENGTH + GCM_TAG_LENGTH) throw new Error('backup buffer too short to be valid');
  const iv = buffer.subarray(0, GCM_IV_LENGTH);
  const authTag = buffer.subarray(GCM_IV_LENGTH, GCM_IV_LENGTH + GCM_TAG_LENGTH);
  const ciphertext = buffer.subarray(GCM_IV_LENGTH + GCM_TAG_LENGTH);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const gzipped = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const json = zlib.gunzipSync(gzipped).toString('utf8');
  return JSON.parse(json);
}

function backupKeyForNow(now = new Date()) {
  const iso = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${BACKUP_PREFIX}${iso}.bak`;
}

async function readBackupState() {
  try {
    const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = 'db_backup_state'`);
    return rows[0] ? rows[0].value : null;
  } catch (e) {
    return null;
  }
}

async function writeBackupState(partial) {
  const current = (await readBackupState()) || {};
  const next = { ...current, ...partial };
  await db.query(
    `INSERT INTO app_settings (key, value, type) VALUES ('db_backup_state', $1::jsonb, 'json')
     ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
    [JSON.stringify(next)]
  );
  return next;
}

/** Read-only status for System Health — never makes an R2/network call. */
async function getBackupStatus() {
  const state = await readBackupState();
  return {
    configured: !!getEncryptionKey() && r2Client.isConfigured(),
    last_success_at: state?.last_success_at || null,
    last_attempt_at: state?.last_attempt_at || null,
    last_error: state?.last_error || null,
    last_r2_key: state?.last_r2_key || null,
    last_size_bytes: state?.last_size_bytes || null,
    last_table_count: state?.last_table_count || null,
    last_row_count: state?.last_row_count || null,
    retention_days: RETENTION_DAYS,
  };
}

async function notifyBackupFailure(errorMessage) {
  try {
    const notificationRecipients = require('./notificationRecipients');
    const notificationPreferences = require('./notificationPreferences');
    const emailService = require('./emailService');
    const staff = await notificationRecipients.getAllStaffRecipients();
    const recipients = await notificationPreferences.filterRecipientsForCategory(staff, notificationPreferences.CATEGORIES.SYSTEM_FAILURE);
    if (!recipients.length) {
      console.warn('[db-backup] Failure email NOT SENT — zero recipients resolved for SYSTEM_FAILURE category.');
      return;
    }
    await emailService.send({
      to: recipients,
      subject: '[EC CRM] Daily database backup FAILED',
      htmlBody: `<p>The automated daily Postgres backup failed at ${new Date().toISOString()}.</p><p><strong>Reason:</strong> ${String(errorMessage).replace(/</g, '&lt;')}</p><p>This does not affect the live database — it only means today's backup was not created. Check Railway logs (search for <code>[db-backup]</code>) and the System Health page for details.</p>`,
      idempotencyKey: `db-backup-failure:${new Date().toISOString().slice(0, 10)}`,
    });
  } catch (e) {
    console.error('[db-backup] Failure notification itself failed (non-fatal):', e.message);
  }
}

/** Delete any backup object older than RETENTION_DAYS. Best-effort per object. */
async function enforceRetention(log = () => {}) {
  const objects = await r2Client.listObjectsWithPrefix(BACKUP_PREFIX);
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let deleted = 0;
  for (const obj of objects) {
    const ts = obj.lastModified ? new Date(obj.lastModified).getTime() : NaN;
    if (Number.isFinite(ts) && ts < cutoff) {
      const res = await r2Client.deleteObject(obj.key);
      if (res.success) deleted += 1;
    }
  }
  if (deleted > 0) log(`[db-backup] retention cleanup removed ${deleted} backup(s) older than ${RETENTION_DAYS} days`);
  return { checked: objects.length, deleted };
}

/**
 * Create one full backup: dump -> compress -> encrypt -> upload -> record
 * state -> enforce retention. Never throws — always returns a result
 * object with `success`, so a cron tick or boot check can log and move on.
 */
async function createBackup({ log = () => {} } = {}) {
  const attemptedAt = new Date().toISOString();
  const key = getEncryptionKey();
  if (!key) {
    const msg = 'BACKUP_ENCRYPTION_KEY is not set (or is not a 32-byte hex key) — backup skipped';
    log(`[db-backup] ${msg}`);
    await writeBackupState({ last_attempt_at: attemptedAt, last_error: msg }).catch(() => {});
    return { success: false, reason: 'not_configured', error: msg };
  }
  if (!r2Client.isConfigured()) {
    const msg = 'R2/S3 storage is not configured — backup skipped';
    log(`[db-backup] ${msg}`);
    await writeBackupState({ last_attempt_at: attemptedAt, last_error: msg }).catch(() => {});
    return { success: false, reason: 'not_configured', error: msg };
  }

  try {
    const { manifest, tableCount, rowCount } = await dumpDatabase();
    const encrypted = compressAndEncrypt(manifest, key);
    const r2Key = backupKeyForNow(new Date());
    await r2Client.uploadBufferAtKey(r2Key, encrypted, 'application/octet-stream', r2Key.split('/').pop());

    await writeBackupState({
      last_success_at: attemptedAt,
      last_attempt_at: attemptedAt,
      last_error: null,
      last_r2_key: r2Key,
      last_size_bytes: encrypted.length,
      last_table_count: tableCount,
      last_row_count: rowCount,
    });

    let retention = { checked: 0, deleted: 0 };
    try {
      retention = await enforceRetention(log);
    } catch (e) {
      log(`[db-backup] retention cleanup failed (non-fatal): ${e.message}`);
    }

    log(`[db-backup] success — ${tableCount} tables, ${rowCount} rows, ${encrypted.length} bytes -> ${r2Key} (retention checked ${retention.checked}, deleted ${retention.deleted})`);
    return { success: true, r2Key, tableCount, rowCount, sizeBytes: encrypted.length, retention };
  } catch (e) {
    log(`[db-backup] FAILED: ${e.message}`);
    await writeBackupState({ last_attempt_at: attemptedAt, last_error: e.message }).catch(() => {});
    await notifyBackupFailure(e.message);
    return { success: false, reason: 'error', error: e.message };
  }
}

/**
 * Restore a manifest's rows into targetPool (an explicit `pg.Pool`, NEVER
 * this process's own production db/client.js pool — see module header).
 * Assumes targetPool points at an already-migrated, normally-empty schema
 * (the verification/disaster-recovery procedure creates one fresh); a
 * genuine primary-key conflict is a real error, surfaced to the caller,
 * never silently skipped — restoring over existing conflicting rows is
 * refused, not "handled."
 */
async function restoreManifestIntoPool(manifest, targetPool) {
  const tables = manifest.tableOrder || Object.keys(manifest.tables);
  const client = await targetPool.connect();
  let usedReplicaMode = false;
  try {
    await client.query('BEGIN');
    try {
      await client.query('SET session_replication_role = replica');
      usedReplicaMode = true;
    } catch (e) {
      // Not a superuser/replication role (42501) — roll back the failed SET
      // and fall through to the multi-pass loader instead, which needs no
      // elevated privilege at all.
      await client.query('ROLLBACK');
      await client.query('BEGIN');
    }

    const insertTable = async (table) => {
      const rows = manifest.tables[table] || [];
      if (!rows.length) return 0;
      const columns = Object.keys(rows[0]);
      const colList = columns.map((c) => `"${c}"`).join(', ');
      for (const row of rows) {
        const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
        const values = columns.map((c) => row[c]);
        await client.query(`INSERT INTO "${table}" (${colList}) VALUES (${placeholders})`, values);
      }
      return rows.length;
    };

    let rowsRestored = 0;
    const tablesRestored = [];

    if (usedReplicaMode) {
      for (const table of tables) {
        rowsRestored += await insertTable(table);
        tablesRestored.push(table);
      }
    } else {
      // Multi-pass loader: retry tables whose FK targets haven't loaded yet.
      let remaining = tables.filter((t) => (manifest.tables[t] || []).length > 0);
      const maxPasses = tables.length + 1;
      for (let pass = 0; pass < maxPasses && remaining.length > 0; pass += 1) {
        const stillRemaining = [];
        for (const table of remaining) {
          try {
            rowsRestored += await insertTable(table);
            tablesRestored.push(table);
          } catch (e) {
            if (e.code === '23503') {
              stillRemaining.push(table); // FK violation — retry after other tables load
            } else {
              throw e;
            }
          }
        }
        remaining = stillRemaining;
      }
      if (remaining.length > 0) {
        throw new Error(`could not resolve insert order for table(s): ${remaining.join(', ')} (persistent foreign-key violation after ${maxPasses} passes)`);
      }
    }

    await client.query('COMMIT');
    return { success: true, mode: usedReplicaMode ? 'session_replication_role' : 'multi_pass', tablesRestored, rowsRestored };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

/** Download + decrypt + restore a specific backup key into targetPool. */
async function restoreBackupFromR2(r2Key, targetPool) {
  const key = getEncryptionKey();
  if (!key) throw new Error('BACKUP_ENCRYPTION_KEY is not set — cannot decrypt backup');
  const buffer = await r2Client.getObjectBuffer(r2Key);
  const manifest = decryptAndDecompress(buffer, key);
  return restoreManifestIntoPool(manifest, targetPool);
}

module.exports = {
  listBackupTables,
  dumpDatabase,
  compressAndEncrypt,
  decryptAndDecompress,
  backupKeyForNow,
  getBackupStatus,
  createBackup,
  enforceRetention,
  restoreManifestIntoPool,
  restoreBackupFromR2,
  BACKUP_PREFIX,
  RETENTION_DAYS,
};
