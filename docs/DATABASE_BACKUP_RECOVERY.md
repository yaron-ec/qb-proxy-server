# Database backup & recovery procedure

**What this is**: an automated daily backup of this CRM's Postgres DATA
(every row of every table — not the schema, which is already fully
reproducible from `db/migrate.js` + `db/migrations/*.sql`), built because
Railway's native Postgres backup requires a Pro-plan upgrade. It runs
entirely on infrastructure already in place: the `pg` driver this backend
already uses, and the existing Cloudflare R2 bucket (`lib/r2Client.js`).

Code lives in `lib/databaseBackup.js`. System Health
(`crm-frontend/src/pages/SystemHealth.jsx`, the "Database Backup" card)
shows the last successful backup's timestamp, table/row counts, and any
recent error — check there first for day-to-day status.

## How it runs

- **Daily cron**, 03:37 UTC, registered in `server.js` alongside every
  other scheduled job in this backend.
- **Boot-time catch-up**: if no backup has EVER succeeded (e.g. right
  after this feature first deploys), one is created immediately rather
  than waiting for the next 03:37 tick.
- **Retention**: any backup older than 30 days is deleted automatically
  after each successful run.
- **Failure alerting**: a failed backup emails the staff `SYSTEM_FAILURE`
  notification category (currently Michelle and Yaron) — the same
  mechanism every other CRM reliability alert already uses. A failure
  never crashes the server or blocks any other request.

## Format (for anyone inspecting this later)

One R2 object per backup, under `backups/postgres/<ISO-timestamp>.bak`:

```
JSON { tables: {...}, tableOrder: [...] }
  -> gzip (Node zlib)
  -> AES-256-GCM encrypt, keyed by BACKUP_ENCRYPTION_KEY
  -> [12-byte IV][16-byte auth tag][ciphertext]  (one binary blob)
```

`BACKUP_ENCRYPTION_KEY` is a 32-byte key, hex-encoded (64 hex characters),
set as a Railway environment variable on `qb-proxy-server` —
**deliberately separate** from `ENCRYPTION_KEY`/`ENCRYPTION_KEY_V2` (used
for `integration_credentials`), so rotating one key never affects the
other. **Losing this key means every existing backup becomes permanently
undecryptable** — treat it with the same care as any other production
secret; it is never logged or displayed anywhere.

## Restoring a backup (disaster recovery)

This is a **manual, operator-run** procedure — nothing in this codebase
ever restores automatically, and `lib/databaseBackup.js#restoreBackupFromR2`
takes an explicit target `pg.Pool` so it can never accidentally be pointed
at the live production database by a stray call.

1. **Never restore directly over the live production database.** Always
   restore into a fresh database first (a new Railway Postgres service,
   or a new database on an existing instance), verify it, and only then
   decide how to cut over.
2. Create the fresh target database and run this repo's own migrations
   against it (`DATABASE_URL=<fresh db> node db/migrate.js`) so its schema
   matches what the backup's data expects.
3. From a Node REPL or a small script with access to this repo's
   `lib/databaseBackup.js` and `lib/r2Client.js` (with R2 and
   `BACKUP_ENCRYPTION_KEY` configured in the environment):
   ```js
   const { Pool } = require('pg');
   const backup = require('./lib/databaseBackup');
   const targetPool = new Pool({ connectionString: '<fresh database URL>' });
   const result = await backup.restoreBackupFromR2('<r2 key from System Health or the app_settings db_backup_state row>', targetPool);
   console.log(result); // { success, mode, tablesRestored, rowsRestored }
   ```
4. Spot-check row counts and a few known records in the fresh database.
5. Only once satisfied, decide how to promote it (point `DATABASE_URL` at
   it, or copy it back onto the real production instance) — that step is
   intentionally outside this module's scope, since it has real
   consequences for every other running service.

### How the restore handles foreign keys without `pg_dump`/`pg_restore`

This backend's production build does not have `pg_dump`/`pg_restore`
available (Railway builds it with the RAILPACK builder, which does not
install arbitrary system packages), so `restoreBackupFromR2` loads tables
with pure SQL instead:

1. It first tries `SET session_replication_role = replica` inside the
   restore transaction — the standard Postgres bulk-load technique, which
   disables foreign-key/trigger enforcement for that one session so every
   table can be inserted in any order.
2. If the connecting database role doesn't have that privilege (a plain,
   non-superuser role), it falls back automatically to a multi-pass
   loader: it repeatedly attempts every not-yet-loaded table, skipping one
   that still hits a foreign-key violation until a full pass makes zero
   further progress. If any table truly can't be loaded after that (which
   should only happen with a corrupted backup or a genuine FK cycle, never
   a normal one from this schema), it reports exactly which table(s)
   failed rather than silently dropping rows.

### Verification already performed

`test/integration/databaseBackup.int.test.js` proves this entire pipeline
end-to-end against real, disposable Postgres databases (created and
dropped by the test itself, never touching the shared test database or
anything resembling production): a real dump of the live schema is
encrypted, "uploaded" (to an in-memory stand-in for R2, since no real R2
credentials exist in the environment these tests run in), downloaded,
decrypted, and restored into a **brand-new, genuinely separate** database
— including a case with two foreign-key-related tables listed in the
WRONG order in the manifest, proving the restore is not relying on luck or
dump order.
