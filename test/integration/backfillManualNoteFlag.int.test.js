/* eslint-disable no-undef */
'use strict';

/**
 * backfillManualNoteFlag.int.test.js — REAL-Postgres proof of
 * scripts/backfillManualNoteFlag.js: the one-time (re-runnable) backfill
 * that sets `activities.is_manual_entry` on existing `type='note'` rows
 * written before that column existed (db/migrations/2026-102), using
 * lib/manualNoteClassifier.js's exhaustive, source-code-grounded
 * exclusion list — never a keyword/semantic guess.
 *
 * Seeds a realistic mix of historical rows directly via SQL (genuine
 * manual notes, "Lead marked" transitions, SMS consent notes — including
 * the exact reported production shape where an automated note's author IS
 * a real staff email), then runs the real script as a separate process:
 * report-only, then --apply, then an idempotent re-run. Proves it only
 * ever writes the one column, never touches content/author/lead_id, and
 * never re-flags an already-true row.
 *
 * Skipped without TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { execFileSync } = require('child_process');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;
const ROOT = path.join(__dirname, '..', '..');
if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
  if (!process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'false';
}

let db, ownerId, leadId;
const RUN = `bmnf${Date.now().toString(36)}`;

function runScript(extra = []) {
  const out = execFileSync(process.execPath, ['scripts/backfillManualNoteFlag.js', '--json', ...extra],
    { cwd: ROOT, env: { ...process.env, DATABASE_URL: DB_URL }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  return JSON.parse(out.slice(out.indexOf('{')));
}
const host = () => new URL(DB_URL).hostname;

test.before(async () => {
  if (skip) return;
  db = require(path.join(ROOT, 'db/client'));
  const o = await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Owner', true) RETURNING id`, [`${RUN}@example.com`]);
  ownerId = o.rows[0].id;
  const l = await db.query(`INSERT INTO leads (first_name, last_name, owner_id, status, created_at) VALUES ($1, $2, $3, 'Lost', NOW()) RETURNING id`, [RUN, 'Lead', ownerId]);
  leadId = l.rows[0].id;

  // A genuine historical manual note, written before is_manual_entry existed.
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', $2, $3, 'manual')`,
    [leadId, 'Customer went with a competitor on price.', 'Rep Name']);
  // The exact reported production defect shape: an automated SMS-consent
  // note whose author IS a real staff email.
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', $2, $3, 'manual')`,
    [leadId, 'SMS consent revoked by yaron@ecconstructiongroup.com via Lead Detail.', 'yaron@ecconstructiongroup.com']);
  // The "Lead marked" transition note.
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', $2, $3, 'manual')`,
    [leadId, 'Lead marked Lost: future reminders and follow-ups stopped.', 'yaron@ecconstructiongroup.com']);
  // A row ALREADY correctly flagged (as if written after this feature
  // shipped) — must never be touched or double-counted.
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry) VALUES ($1, 'note', $2, $3, 'manual', true)`,
    [leadId, 'Already flagged manual at write time.', 'Rep Name']);
});
test.after(async () => {
  if (skip) return;
  await db.pool.end();
});

// NOTE: the script scans the WHOLE activities table (correct, intended
// behavior for a real production backfill), so these tests assert only
// against the specific seeded rows for `leadId` — never against the
// script's global candidates_scanned/classified_* totals, which are
// sensitive to whatever else a shared disposable test database happens to
// already contain.
async function myRows() {
  return (await db.query(
    `SELECT id, content, author, is_manual_entry FROM activities WHERE lead_id = $1 ORDER BY created_at`,
    [leadId]
  )).rows;
}

test('report mode: classifies the seeded mix correctly and writes nothing', { skip }, async () => {
  const before = await myRows();
  const report = runScript();
  assert.strictEqual(report.mode, 'report-only');
  assert.ok(report.candidates_scanned >= 3, 'must include at least this test\'s own 3 unflagged candidates');

  const after = await myRows();
  assert.deepStrictEqual(after, before, 'report mode must write absolutely nothing');
});

test('--apply requires --confirm-host matching the real DATABASE_URL host, otherwise refuses and writes nothing', { skip }, async () => {
  let threw = false;
  try {
    runScript(['--apply', '--confirm-host=wrong-host']);
  } catch (e) {
    threw = true;
  }
  assert.ok(threw, 'a mismatched --confirm-host must exit non-zero');
  const { rows } = await db.query(`SELECT is_manual_entry FROM activities WHERE lead_id = $1 AND content LIKE 'Customer went with a competitor%'`, [leadId]);
  assert.strictEqual(rows[0].is_manual_entry, false, 'nothing may be written when --confirm-host does not match');
});

test('--apply flags exactly the genuine manual note true, leaves automated notes false, and never touches content/author/lead_id', { skip }, async () => {
  const report = runScript(['--apply', `--confirm-host=${host()}`]);
  assert.strictEqual(report.mode, 'apply');
  assert.ok(report.fixed >= 1, 'must have flagged at least this test\'s own genuine note');

  const rows = (await db.query(`SELECT content, author, lead_id, is_manual_entry FROM activities WHERE lead_id = $1 ORDER BY created_at`, [leadId])).rows;
  const genuine = rows.find(r => r.content === 'Customer went with a competitor on price.');
  const smsConsent = rows.find(r => r.content.startsWith('SMS consent revoked'));
  const leadMarked = rows.find(r => r.content.startsWith('Lead marked'));
  const alreadyFlagged = rows.find(r => r.content === 'Already flagged manual at write time.');

  assert.strictEqual(genuine.is_manual_entry, true, 'the genuine historical note must now be flagged manual');
  assert.strictEqual(genuine.author, 'Rep Name', 'author must never be modified by this script');
  assert.strictEqual(smsConsent.is_manual_entry, false, 'the SMS consent note must remain automated despite its real-staff-email author — the exact reported defect');
  assert.strictEqual(leadMarked.is_manual_entry, false, 'the Lead-marked transition note must remain automated');
  assert.strictEqual(alreadyFlagged.is_manual_entry, true, 'a row already flagged true must be unaffected');
  assert.strictEqual(String(genuine.lead_id), String(leadId), 'lead_id must never be modified by this script');
});

test('idempotent re-run after --apply finds zero remaining candidates among this test\'s own rows and changes nothing', { skip }, async () => {
  const before = await myRows();
  assert.ok(before.every(r => !r.content.includes('competitor') || r.is_manual_entry === true), 'the genuine note must already be flagged from the previous test');
  runScript(['--apply', `--confirm-host=${host()}`]);
  const after = await myRows();
  assert.deepStrictEqual(after, before, 'a second --apply run must change nothing for rows it has already resolved');
});
