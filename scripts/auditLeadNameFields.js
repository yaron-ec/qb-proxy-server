#!/usr/bin/env node
'use strict';

/**
 * scripts/auditLeadNameFields.js — read-only audit for the "missing
 * customer initials avatar" investigation (the Amelie Frank report,
 * December 2026).
 *
 * `leads.first_name`/`last_name` are both NOT NULL at the schema level
 * (db/migrations/2026-08-crm-booking-core.sql) — so a genuinely NULL name
 * is impossible once a row exists. This audit instead finds the two real
 * ways a lead can still end up with no usable initials on screen:
 *   (1) BLANK — first_name and/or last_name is '' or whitespace-only.
 *   (2) WHOLE-NAME-IN-ONE-FIELD — one of the two fields contains the
 *       lead's full name (e.g. first_name='Amelie Frank', last_name='')
 *       rather than being split, which the component's structured
 *       firstName/lastName props alone cannot fully resolve into two
 *       initials without a fallbackName.
 *
 * Purely read-only: every query here is a SELECT. Never writes, never
 * invents or corrects a name — this is diagnostic evidence only.
 *
 * CLI usage:   node scripts/auditLeadNameFields.js [--q=<search text>] [--json]
 * Module use:  const { runAudit } = require('./auditLeadNameFields');
 */

const db = require('../db/client');

async function findByQuery(searchText, limit = 25) {
  if (!searchText) return [];
  const like = `%${searchText}%`;
  const { rows } = await db.query(
    `SELECT id, first_name, last_name, email, phone, status, created_at
       FROM leads
      WHERE first_name ILIKE $1 OR last_name ILIKE $1
         OR (first_name || ' ' || last_name) ILIKE $1
         OR email ILIKE $1
      ORDER BY created_at DESC
      LIMIT $2`,
    [like, limit]
  );
  return rows;
}

async function summarizeBlankNames(limit = 50) {
  const { rows } = await db.query(
    `SELECT id, first_name, last_name, email, phone, status, created_at
       FROM leads
      WHERE trim(first_name) = '' OR trim(last_name) = ''
      ORDER BY created_at DESC
      LIMIT $1`,
    [limit]
  );
  const { rows: countRows } = await db.query(
    `SELECT count(*)::int AS total FROM leads WHERE trim(first_name) = '' OR trim(last_name) = ''`
  );
  return { total: countRows[0].total, sample: rows };
}

// A lead whose first_name or last_name itself contains a space is a strong
// signal the full name was captured into one field rather than split —
// e.g. first_name='Amelie Frank', last_name=''. This never happens for a
// real single-word first/last name, so it is a safe, narrow heuristic.
async function summarizeUnsplitNames(limit = 50) {
  const { rows } = await db.query(
    `SELECT id, first_name, last_name, email, phone, status, created_at
       FROM leads
      WHERE (first_name ~ '\\s' AND trim(last_name) = '')
         OR (last_name ~ '\\s' AND trim(first_name) = '')
      ORDER BY created_at DESC
      LIMIT $1`,
    [limit]
  );
  const { rows: countRows } = await db.query(
    `SELECT count(*)::int AS total FROM leads
      WHERE (first_name ~ '\\s' AND trim(last_name) = '')
         OR (last_name ~ '\\s' AND trim(first_name) = '')`
  );
  return { total: countRows[0].total, sample: rows };
}

async function runAudit({ q, limit } = {}) {
  const [matches, blank, unsplit] = await Promise.all([
    findByQuery(q, limit || 25),
    summarizeBlankNames(limit || 50),
    summarizeUnsplitNames(limit || 50),
  ]);
  return { matches, blankNames: blank, unsplitNames: unsplit };
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const qArg = args.find(a => a.startsWith('--q='));
  const q = qArg ? qArg.slice(4) : null;

  const report = await runAudit({ q });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    if (q) {
      console.log(`\n=== Matches for "${q}" ===`);
      for (const r of report.matches) {
        console.log(`  ${r.id}  first_name=${JSON.stringify(r.first_name)}  last_name=${JSON.stringify(r.last_name)}  email=${r.email}  status=${r.status}`);
      }
      if (!report.matches.length) console.log('  (no matches)');
    }
    console.log(`\n=== Blank first_name/last_name: ${report.blankNames.total} total ===`);
    for (const r of report.blankNames.sample.slice(0, 10)) {
      console.log(`  ${r.id}  first_name=${JSON.stringify(r.first_name)}  last_name=${JSON.stringify(r.last_name)}  email=${r.email}`);
    }
    console.log(`\n=== Full name captured in one field (unsplit): ${report.unsplitNames.total} total ===`);
    for (const r of report.unsplitNames.sample.slice(0, 10)) {
      console.log(`  ${r.id}  first_name=${JSON.stringify(r.first_name)}  last_name=${JSON.stringify(r.last_name)}  email=${r.email}`);
    }
  }
  await db.pool.end();
}

module.exports = { runAudit, findByQuery, summarizeBlankNames, summarizeUnsplitNames };

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}
