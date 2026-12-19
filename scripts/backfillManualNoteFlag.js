#!/usr/bin/env node
/* eslint-disable no-undef */
/**
 * backfillManualNoteFlag — one-time (re-runnable) catch-up that sets
 * `activities.is_manual_entry` on EXISTING `type='note'` rows written
 * before that column existed (db/migrations/2026-102 +
 * lib/manualNoteClassifier.js). Every note created AFTER this feature
 * shipped is already flagged correctly at write time by the genuine
 * human-entry points themselves (lib/leadsExport.js's header) — this
 * script never runs for those, and running it again is always a safe
 * no-op for them (see "Idempotency" below).
 *
 * WHY THIS EXISTS: Leads Export's Closing Reason column is resolved from
 * the most recent `type='note' AND is_manual_entry=true` row
 * (lib/leadsExport.js#getLatestManualNoteBatch) — but that column
 * defaults FALSE, so every note written before this migration (the
 * overwhelming majority of existing notes, including every genuine
 * historical closing explanation) would otherwise show as if no manual
 * note ever existed. This script closes that gap, ONE TIME, for rows
 * already in the database.
 *
 * READ-ONLY BY DEFAULT.
 *
 *   node scripts/backfillManualNoteFlag.js [--json] [--limit=N]
 *   node scripts/backfillManualNoteFlag.js --apply --confirm-host=<db host> [--limit=N]
 *
 * ── Classification — exact, exhaustive, never a semantic/keyword guess ──
 * lib/manualNoteClassifier.js#isLikelyManualNote is the ONE place this
 * logic lives; see that module's own header for the full rationale and
 * the complete, source-code-grounded list of every known automated
 * author/content shape it excludes. A row this script cannot positively
 * exclude as automated is classified manual; per the explicit business
 * requirement, the safe failure mode is "Closing Reason left blank" (a
 * genuine note this script somehow misses), never "an automated entry
 * shown as a closing reason again" (which this script's own exhaustive,
 * source-read exclusion list is built specifically to prevent).
 *
 * ── What --apply does, per affected row ──────────────────────────────────
 * A single, scoped `UPDATE activities SET is_manual_entry = true WHERE id
 * = $1 AND is_manual_entry = false` (re-checks the current value, so a row
 * already flagged by this script's own earlier run, or by the real
 * write-time code for anything created after this ships, is never
 * touched twice). Only this ONE column is ever written — no note's
 * content, author, timestamp, lead_id, or any other field is read for any
 * purpose other than classification, and none is ever modified.
 *
 * ── Idempotency ───────────────────────────────────────────────────────────
 * Re-running after a successful --apply finds zero remaining candidate
 * rows (every row this script would classify manual is already flagged
 * true), so a second run is a safe no-op.
 *
 * --apply requires --confirm-host=<DATABASE_URL host> (CLAUDE.md: confirm
 * before any destructive script against production). This script can only
 * be RUN by an operator (or an agent) with real DATABASE_URL access to the
 * target database.
 */
'use strict';

const { pool } = require('../db/client');
const { isLikelyManualNote } = require('../lib/manualNoteClassifier');

const args = process.argv.slice(2);
const flag = (name) => args.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
const flagVal = (name) => { const f = flag(name); return f && f.includes('=') ? f.split('=').slice(1).join('=') : null; };

// Every existing type='note' row not yet flagged manual — the full,
// unclassified candidate set this script walks and classifies in JS
// (never a SQL LIKE/regex match against content — see
// lib/manualNoteClassifier.js's own header for why the classification
// itself lives in one pure, testable function instead of ad-hoc SQL).
async function findCandidateNotes(limit) {
  const { rows } = await pool.query(
    `SELECT id, lead_id, author, content, created_at
       FROM activities
      WHERE type = 'note' AND is_manual_entry = false
      ORDER BY created_at ASC
      ${limit ? 'LIMIT $1' : ''}`,
    limit ? [limit] : []
  );
  return rows;
}

// Re-checks is_manual_entry = false in the WHERE clause (not just id) so a
// row already flagged by a concurrent run, or by real write-time code for
// a brand-new note created between the report query and this call, is
// never touched twice.
async function markManual(activityId) {
  const { rowCount } = await pool.query(
    `UPDATE activities SET is_manual_entry = true WHERE id = $1 AND is_manual_entry = false`,
    [activityId]
  );
  return rowCount === 1;
}

async function main() {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL not set'); process.exit(1); }
  const host = (() => { try { return new URL(process.env.DATABASE_URL).hostname; } catch (_) { return '?'; } })();
  const apply = !!flag('apply');
  if (apply && flagVal('confirm-host') !== host) {
    console.error(`--apply requires --confirm-host=${host} (the DATABASE_URL host). Nothing changed.`);
    process.exit(2);
  }
  const limit = flagVal('limit') ? parseInt(flagVal('limit'), 10) : null;

  const candidates = await findCandidateNotes(limit);
  const classified = candidates.map((row) => ({
    row,
    manual: isLikelyManualNote({ author: row.author, content: row.content }),
  }));
  const manualCount = classified.filter((c) => c.manual).length;
  const automatedCount = classified.length - manualCount;

  const report = {
    database_host: host, generated_at: new Date().toISOString(),
    mode: apply ? 'apply' : 'report-only',
    candidates_scanned: classified.length,
    classified_manual: manualCount,
    classified_automated: automatedCount,
    sample_manual: classified.filter((c) => c.manual).slice(0, 10)
      .map((c) => ({ activity_id: c.row.id, lead_id: c.row.lead_id, author: c.row.author, content_preview: String(c.row.content || '').slice(0, 120), created_at: c.row.created_at })),
    sample_automated: classified.filter((c) => !c.manual).slice(0, 10)
      .map((c) => ({ activity_id: c.row.id, lead_id: c.row.lead_id, author: c.row.author, content_preview: String(c.row.content || '').slice(0, 120), created_at: c.row.created_at })),
  };

  let fixedCount = 0;
  if (apply) {
    for (const c of classified) {
      if (!c.manual) continue;
      if (await markManual(c.row.id)) fixedCount++;
    }
    report.fixed = fixedCount;
  }

  if (flag('json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[backfill-manual-note] db host=${host} mode=${report.mode}`);
    console.log(`[backfill-manual-note] candidates scanned (type='note', is_manual_entry=false): ${report.candidates_scanned}`);
    console.log(`[backfill-manual-note] classified manual: ${manualCount}  |  classified automated: ${automatedCount}`);
    if (apply) {
      console.log(`[backfill-manual-note] flagged is_manual_entry=true: ${fixedCount}`);
    } else {
      console.log('[backfill-manual-note] report only — nothing changed. Re-run with --apply --confirm-host=' + host + ' to write.');
    }
  }
  await pool.end();
}

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}

module.exports = { findCandidateNotes, markManual };
