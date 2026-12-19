/* eslint-disable no-undef */
'use strict';

/**
 * leadsExport.int.test.js — REAL-Postgres proof of the Leads Export
 * feature (lib/leadsExport.js, routes/leadsExport.js): pagination/
 * completeness, no duplicates, missing-value handling, phone/ZIP text
 * preservation, closing-info correctness (Sold vs. terminal-lost vs.
 * currently-open/reopened), latest-human-note exclusion of automated
 * notes, filter correctness, and backend role-based authorization
 * (sales_rep scoped to own leads; admin/manager see everything).
 *
 * Only HTTP + DB are real; nothing external is called by this feature at
 * all (CSV export has zero third-party dependency). Skipped without
 * TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;
const ROOT = path.join(__dirname, '..', '..');

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
  if (!process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'false';
  process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'int-test-secret-int-test-secret-0123456789';
}

let db, server, base, ownerId, ownerEmail, otherOwnerId, otherOwnerEmail;
const RUN = `lex${Date.now().toString(36)}`;

function token(role, email) {
  const { issueAccessToken } = require(path.join(ROOT, 'lib/authService'));
  return issueAccessToken({ id: '00000000-0000-0000-0000-00000000009b', email, role, full_name: 'Test User' });
}
async function api(role, email, path_) {
  const res = await fetch(base + path_, {
    method: 'GET',
    headers: { authorization: 'Bearer ' + token(role, email), 'x-forwarded-for': `10.9.0.${1 + Math.floor(Math.random() * 250)}` },
  });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}
const rows = async (sql, p) => (await db.query(sql, p)).rows;

function parseCsv(text) {
  // Minimal CSV parser sufficient for this test's own fixtures (no
  // embedded commas inside quoted fields that themselves need nested
  // quote-handling beyond "" -> ").
  const lines = text.split('\r\n').filter(l => l.length);
  return lines.map(line => {
    const cells = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') { inQuotes = false; }
        else { cur += ch; }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        cells.push(cur); cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    return cells;
  });
}

async function makeLead(opts = {}) {
  const {
    status = 'New', owner = ownerId, phone, zip = '02134', firstName = 'Jane', lastName = RUN,
    email, source = 'Website', projectType = 'Roofing',
  } = opts;
  const r = await rows(
    `INSERT INTO leads (first_name, last_name, owner_id, status, phone, email, zip, source, project_type, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '2099-01-01') RETURNING id`,
    [firstName, lastName, owner, status, phone || `310${Math.floor(1000000 + Math.random() * 8999999)}`,
      email || `${RUN}.${Math.random().toString(36).slice(2, 8)}@example.com`, zip, source, projectType]
  );
  return r[0].id;
}

let sheetsCreateCalls;
test.before(async () => {
  if (skip) return;
  const express = require('express');
  db = require(path.join(ROOT, 'db/client'));
  // Stub the actual Google Sheets write — this test suite's authorization
  // coverage for POST /leads/export/sheets only needs to prove the SAME
  // owner-scope is enforced before any Sheets call is made, never a real
  // spreadsheet. Installed BEFORE requiring routes/leadsExport below, since
  // that router requires lib/leadsExportSheets at module-load time.
  sheetsCreateCalls = [];
  const sheetsModulePath = require.resolve(path.join(ROOT, 'lib/leadsExportSheets'));
  require.cache[sheetsModulePath] = {
    id: sheetsModulePath, filename: sheetsModulePath, loaded: true,
    exports: {
      createLeadsExportSheet: async (rows, title) => {
        sheetsCreateCalls.push({ rows, title });
        return { spreadsheetId: 'fake-id', url: 'https://docs.google.com/spreadsheets/d/fake-id/edit' };
      },
      resolveSub: () => 'fake@example.com',
    },
  };
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Owner A', true) ON CONFLICT DO NOTHING`, [`${RUN}.ownerA@example.com`]);
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Owner B', true) ON CONFLICT DO NOTHING`, [`${RUN}.ownerB@example.com`]);
  ownerEmail = `${RUN}.ownerA@example.com`;
  otherOwnerEmail = `${RUN}.ownerB@example.com`;
  ownerId = (await rows(`SELECT id FROM owners WHERE email = $1`, [ownerEmail]))[0].id;
  otherOwnerId = (await rows(`SELECT id FROM owners WHERE email = $1`, [otherOwnerEmail]))[0].id;

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  // Mirrors server.js's own mount order/paths exactly (leadsExport at
  // /api/v1, leads at /api/v1/leads) — needed so the Closing Reason tests
  // below can exercise the real PUT /:id and GET/POST /:id/closing-reasons
  // routes, not just the export endpoint itself.
  app.use('/api/v1', require(path.join(ROOT, 'routes/leadsExport')));
  app.use('/api/v1/leads', require(path.join(ROOT, 'routes/leads')));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (skip) return;
  server.close();
  await db.pool.end();
});

test('CSV export: returns one row per lead with the exact fixed column header, in order', { skip }, async () => {
  const leadId = await makeLead({ firstName: 'Export', lastName: `One${RUN}` });
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  assert.strictEqual(r.status, 200);
  assert.ok(r.headers.get('content-type').includes('text/csv'));
  const table = parseCsv(r.text);
  assert.strictEqual(table[0][0], 'First Name');
  assert.strictEqual(table[0][table[0].length - 1], 'Closing Reason');
  assert.strictEqual(table[0].length, 19, 'exactly the 19 simplified columns');
  assert.ok(!table[0].includes('CRM Lead ID'));
  assert.ok(!table[0].includes('Referral Name'));
  assert.ok(!table[0].includes('Lead Score'));
  assert.strictEqual(table.length, 2, 'header + exactly one data row');
  assert.strictEqual(table[1][0], 'Export');
});

test('CSV export: phone and zip are preserved as literal text (leading zero, no scientific notation), and phone is formatted US-style', { skip }, async () => {
  const leadId = await makeLead({ phone: '3105551234', zip: '00501' });
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const headerRow = table[0];
  const phoneIdx = headerRow.indexOf('Phone');
  const zipIdx = headerRow.indexOf('ZIP Code');
  assert.strictEqual(table[1][phoneIdx], '="(310) 555-1234"', 'phone cell unwrapped by parseCsv still carries the ="..." text-cell marker verbatim, formatted US-style');
  assert.strictEqual(table[1][zipIdx], '="00501"', 'zip leading zero preserved, not dropped by numeric coercion');
});

test('CSV export: dates render as MM/DD/YYYY, not ISO timestamps', { skip }, async () => {
  const leadId = await makeLead({});
  await db.query(`UPDATE leads SET follow_up_date = '2026-07-04' WHERE id = $1`, [leadId]);
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.match(table[1][h.indexOf('Created Date')], /^\d{2}\/\d{2}\/\d{4}$/, 'Created Date must be MM/DD/YYYY');
  assert.strictEqual(table[1][h.indexOf('Follow-Up Date')], '07/04/2026');
});

test('CSV export: missing optional fields render as blank, never "null"/"undefined"', { skip }, async () => {
  const leadId = await makeLead({});
  await db.query(`UPDATE leads SET budget_range = NULL, follow_up_date = NULL WHERE id = $1`, [leadId]);
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}&status=all`);
  assert.ok(!r.text.includes('null'));
  assert.ok(!r.text.includes('undefined'));
});

test('Closing info: a Sold lead reports deals.sold_date (literal business date, no timezone shift) as Closing Date; Closing Reason blank absent any note/dedicated reason', { skip }, async () => {
  const leadId = await makeLead({ status: 'Sold' });
  await db.query(
    `INSERT INTO deals (lead_id, name, stage, sold_date) VALUES ($1, 'Test Deal', 'Sold / Estimate Approved', '2026-06-15T00:00:00Z')`,
    [leadId]
  );
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(table[1][h.indexOf('Closing Date')], '06/15/2026');
  assert.strictEqual(table[1][h.indexOf('Closing Reason')], '', 'no note or dedicated reason exists for this closing -- must be left blank, never guessed');
});

test('Closing info: a Lost lead reports the Lead-marked-Lost system-note timestamp (converted to the business timezone) as Closing Date; a currently-open lead (reopened) reports no closing info at all', { skip }, async () => {
  const lostLeadId = await makeLead({ status: 'Lost', firstName: 'LostClosing' });
  await db.query(
    `INSERT INTO activities (lead_id, type, content, author, source, created_at) VALUES ($1, 'note', 'Lead marked Lost: future reminders and follow-ups stopped.', 'system:terminal_lost', 'manual', '2026-09-10T18:00:00Z')`,
    [lostLeadId]
  );
  const reopenedLeadId = await makeLead({ status: 'New', firstName: 'ReopenedClosing' });
  // simulate a lead that was once marked Lost (old system note exists) but has since reopened to a non-terminal status
  await db.query(
    `INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', 'Lead marked Lost: future reminders and follow-ups stopped.', 'system:terminal_lost', 'manual')`,
    [reopenedLeadId]
  );

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${lostLeadId},${reopenedLeadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  const nameIdx = h.indexOf('First Name');
  const lostRow = table.slice(1).find(row => row[nameIdx] === 'LostClosing');
  const reopenedRow = table.slice(1).find(row => row[nameIdx] === 'ReopenedClosing');
  assert.ok(lostRow[h.indexOf('Closing Date')], 'Lost lead has a real closing date from the system note');
  assert.strictEqual(reopenedRow[h.indexOf('Closing Date')], '', 'reopened (currently non-terminal) lead must show no closing info, even though a stale historical note exists');
});

// -- Closing Reason (db/migrations/2026-90-lead-closing-reasons.sql, plus
// the real-workflow latest-manual-note resolution
// lib/leadsExport.js#getLatestManualNoteBatch, simplified December 2026
// after a production report that the original ±7-day-window/author-
// heuristic version was systematically backwards for this codebase's real
// data -- see lib/leadsExport.js's own header) --
test('Closing Reason: recording a real reason via PUT /:id with closingReason (the dedicated field) surfaces it in the export, taking priority over any note', { skip }, async () => {
  const leadId = await makeLead({ status: 'New' });
  // A genuine manual note exists too -- the dedicated, explicit field must
  // still win over this fallback.
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry) VALUES ($1, 'note', 'Unrelated note text that should not be used.', 'Rep Name', 'manual', true)`, [leadId]);
  const put = await fetch(`${base}/api/v1/leads/${leadId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('admin', 'yaron@ecconstructiongroup.com') },
    body: JSON.stringify({ status: 'Lost', closingReason: 'Customer went with a competitor on price.' }),
  });
  assert.strictEqual(put.status, 200);

  const { rows: crRows } = await db.query(`SELECT * FROM lead_closing_reasons WHERE lead_id = $1`, [leadId]);
  assert.strictEqual(crRows.length, 1);
  assert.strictEqual(crRows[0].reason, 'Customer went with a competitor on price.');
  assert.strictEqual(crRows[0].author, 'yaron@ecconstructiongroup.com');

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(table[1][h.indexOf('Closing Reason')], 'Customer went with a competitor on price.');
});

test('Closing Reason: the real operational workflow -- a genuine manual note is surfaced verbatim as the Closing Reason (the dedicated field was never used)', { skip }, async () => {
  const leadId = await makeLead({ status: 'New' });
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry) VALUES ($1, 'note', 'Customer said the project is on hold indefinitely, going with a different contractor.', 'Rep Name', 'manual', true)`, [leadId]);
  const put = await fetch(`${base}/api/v1/leads/${leadId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('admin', 'yaron@ecconstructiongroup.com') },
    body: JSON.stringify({ status: 'Lost' }),
  });
  assert.strictEqual(put.status, 200);
  const { rows: crRows } = await db.query(`SELECT * FROM lead_closing_reasons WHERE lead_id = $1`, [leadId]);
  assert.strictEqual(crRows.length, 0, 'the dedicated field was never used for this lead');

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(
    table[1][h.indexOf('Closing Reason')],
    'Customer said the project is on hold indefinitely, going with a different contractor.',
    'the genuine manual note must be surfaced verbatim as the Closing Reason, never summarized or modified'
  );
});

test('Closing Reason: a genuine manual note written MONTHS before the closing action is still used -- the 7-day window restriction was removed entirely per explicit instruction', { skip }, async () => {
  const leadId = await makeLead({ status: 'Lost' });
  await db.query(
    `INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry, created_at) VALUES ($1, 'note', 'Lead marked Lost: future reminders and follow-ups stopped.', 'yaron@ecconstructiongroup.com', 'manual', false, '2026-09-10T18:00:00Z')`,
    [leadId]
  );
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry, created_at) VALUES ($1, 'note', 'Customer went quiet months ago -- following up today confirmed they went with another contractor back in January.', 'Rep Name', 'manual', true, '2026-01-01T12:00:00Z')`, [leadId]);

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(
    table[1][h.indexOf('Closing Reason')],
    'Customer went quiet months ago -- following up today confirmed they went with another contractor back in January.',
    'a note from months before the closing action must still be used -- there is no longer any time-window restriction'
  );
});

test('Closing Reason: the most recent entry being AUTOMATED (e.g. SMS consent) is skipped -- searches backward to the most recent GENUINE manual note', { skip }, async () => {
  const leadId = await makeLead({ status: 'Lost' });
  // The genuine explanation, written first...
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry, created_at) VALUES ($1, 'note', 'Budget fell through -- customer can no longer afford the project.', 'Rep Name', 'manual', true, '2026-09-10T17:00:00Z')`, [leadId]);
  // ...followed by two automated entries that must never be mistaken for
  // the reason, even though they are both MORE recent and one even has a
  // real staff member's own email as its author (the exact reported
  // production defect this fix closes).
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry, created_at) VALUES ($1, 'note', 'SMS consent revoked by yaron@ecconstructiongroup.com via Lead Detail.', 'yaron@ecconstructiongroup.com', 'manual', false, '2026-09-10T17:30:00Z')`, [leadId]);
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry, created_at) VALUES ($1, 'note', 'Lead marked Lost: future reminders and follow-ups stopped.', 'yaron@ecconstructiongroup.com', 'manual', false, '2026-09-10T18:00:00Z')`, [leadId]);

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(
    table[1][h.indexOf('Closing Reason')],
    'Budget fell through -- customer can no longer afford the project.',
    'must search backward past both automated entries to find the genuine manual note'
  );
});

test('Closing Reason: no genuine manual note exists at all -- left blank, never guessed from an automated entry', { skip }, async () => {
  const leadId = await makeLead({ status: 'Lost' });
  await db.query(
    `INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry) VALUES ($1, 'note', 'Lead marked Lost: future reminders and follow-ups stopped.', 'yaron@ecconstructiongroup.com', 'manual', false)`,
    [leadId]
  );
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry) VALUES ($1, 'note', 'SMS consent confirmed for appointment confirmations/reminders.', 'yaron@ecconstructiongroup.com', 'manual', false)`, [leadId]);

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(table[1][h.indexOf('Closing Reason')], '', 'no row has is_manual_entry=true -- must be left blank, never an automated entry\'s text');
});

test('Closing Reason: applies to a HISTORICAL closing with zero re-resolution needed -- the lookup is purely read-time against whatever is_manual_entry already says', { skip }, async () => {
  // Simulates a lead closed long before this feature existed, where
  // scripts/backfillManualNoteFlag.js has already (in this simulation)
  // correctly flagged the one genuine historical note.
  const leadId = await makeLead({ status: 'DNQ', firstName: 'HistoricalClosing' });
  await db.query(
    `INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry, created_at) VALUES ($1, 'note', 'Lead marked DNQ: future reminders and follow-ups stopped.', 'yaron@ecconstructiongroup.com', 'manual', false, '2024-03-01T16:00:00Z')`,
    [leadId]
  );
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry, created_at) VALUES ($1, 'note', 'Does not qualify -- outside our service area.', 'Rep Name', 'manual', true, '2024-03-01T15:50:00Z')`, [leadId]);

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(table[1][h.indexOf('Closing Reason')], 'Does not qualify -- outside our service area.');
});

test('Closing Reason: omitting closingReason on a status-change request is a complete no-op for the dedicated field -- no row; export may still fall back to a manual note', { skip }, async () => {
  const leadId = await makeLead({ status: 'New' });
  const put = await fetch(`${base}/api/v1/leads/${leadId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('admin', 'yaron@ecconstructiongroup.com') },
    body: JSON.stringify({ status: 'DNQ' }),
  });
  assert.strictEqual(put.status, 200);
  const { rows: crRows } = await db.query(`SELECT * FROM lead_closing_reasons WHERE lead_id = $1`, [leadId]);
  assert.strictEqual(crRows.length, 0);

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(table[1][h.indexOf('Closing Reason')], '', 'no dedicated reason and no manual note exists for this lead');
});


test('Closing Reason: GET/POST /:id/closing-reasons — records a missing reason for the CURRENT episode, lists full history, and refuses when the lead is not currently closed', { skip }, async () => {
  const leadId = await makeLead({ status: 'Cancelled' });
  // Not yet recorded — the GET surface must say so.
  const before = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/${leadId}/closing-reasons`);
  const beforeBody = JSON.parse(before.text);
  assert.strictEqual(beforeBody.currentlyClosed, true);
  assert.strictEqual(beforeBody.missingReasonForCurrentEpisode, true);
  assert.deepStrictEqual(beforeBody.closingReasons, []);

  const post = await fetch(`${base}/api/v1/leads/${leadId}/closing-reasons`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('admin', 'yaron@ecconstructiongroup.com') },
    body: JSON.stringify({ reason: 'Project scope changed; customer no longer qualifies.' }),
  });
  assert.strictEqual(post.status, 200);
  const postBody = JSON.parse(await post.text());
  assert.strictEqual(postBody.closingReason.closing_status, 'Cancelled');

  const after = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/${leadId}/closing-reasons`);
  const afterBody = JSON.parse(after.text);
  assert.strictEqual(afterBody.missingReasonForCurrentEpisode, false);
  assert.strictEqual(afterBody.closingReasons.length, 1);

  // An OPEN lead can never have a reason recorded for it.
  const openLeadId = await makeLead({ status: 'New' });
  const refused = await fetch(`${base}/api/v1/leads/${openLeadId}/closing-reasons`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('admin', 'yaron@ecconstructiongroup.com') },
    body: JSON.stringify({ reason: 'Should never be allowed.' }),
  });
  assert.strictEqual(refused.status, 400);
  const { rows: openCheck } = await db.query(`SELECT * FROM lead_closing_reasons WHERE lead_id = $1`, [openLeadId]);
  assert.strictEqual(openCheck.length, 0);
});

test('Closing Reason: preserved across a reopen/re-close cycle — an EARLIER episode\'s reason never bleeds into a LATER one with none recorded', { skip }, async () => {
  const leadId = await makeLead({ status: 'New' });
  // Episode 1: closed Lost, with a reason.
  await fetch(`${base}/api/v1/leads/${leadId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('admin', 'yaron@ecconstructiongroup.com') },
    body: JSON.stringify({ status: 'Lost', closingReason: 'Budget fell through.' }),
  });
  // Reopen.
  await fetch(`${base}/api/v1/leads/${leadId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('admin', 'yaron@ecconstructiongroup.com') },
    body: JSON.stringify({ status: 'Appointment scheduled' }),
  });
  // Episode 2: closed DNQ, with NO reason given this time.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const put2 = await fetch(`${base}/api/v1/leads/${leadId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('admin', 'yaron@ecconstructiongroup.com') },
    body: JSON.stringify({ status: 'DNQ' }),
  });
  assert.strictEqual(put2.status, 200);

  // Both episodes' rows exist — history is preserved, never overwritten.
  const { rows: history } = await db.query(`SELECT * FROM lead_closing_reasons WHERE lead_id = $1 ORDER BY recorded_at ASC`, [leadId]);
  assert.strictEqual(history.length, 1, 'only episode 1 ever recorded a reason — episode 2 recorded none');
  assert.strictEqual(history[0].reason, 'Budget fell through.');

  // The export must NOT show episode 1's reason for episode 2's closing —
  // episode 1's reason predates episode 2's own closing_date.
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(table[1][h.indexOf('Status')], 'DNQ');
  assert.strictEqual(table[1][h.indexOf('Closing Reason')], '', 'episode 1\'s reason must never bleed into episode 2, which recorded none, and no note exists near episode 2\'s own closing action either');
});

test('Authorization: a sales_rep can only export their OWN owned leads, never another rep\'s', { skip }, async () => {
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Rep Test', true) ON CONFLICT DO NOTHING`, [`${RUN}.rep@example.com`]);
  const repId = (await rows(`SELECT id FROM owners WHERE email = $1`, [`${RUN}.rep@example.com`]))[0].id;
  const ownLeadId = await makeLead({ owner: repId, firstName: 'Mine' });
  const otherLeadId = await makeLead({ owner: otherOwnerId, firstName: 'NotMine' });

  const r = await api('sales_rep', `${RUN}.rep@example.com`, `/api/v1/leads/export?leadIds=${ownLeadId},${otherLeadId}`);
  assert.strictEqual(r.status, 200);
  const table = parseCsv(r.text);
  const names = table.slice(1).map(row => row[0]);
  assert.ok(names.includes('Mine'));
  assert.ok(!names.includes('NotMine'), 'a sales_rep must never see another rep\'s lead in the export, even when explicitly requested by id');
});

test('Authorization: admin export is company-wide — sees leads from multiple owners', { skip }, async () => {
  const leadA = await makeLead({ owner: ownerId, firstName: 'OwnerALead' });
  const leadB = await makeLead({ owner: otherOwnerId, firstName: 'OwnerBLead' });
  const r = await api('admin', 'admin@example.com', `/api/v1/leads/export?leadIds=${leadA},${leadB}`);
  assert.strictEqual(r.status, 200);
  const table = parseCsv(r.text);
  const names = table.slice(1).map(row => row[0]);
  assert.ok(names.includes('OwnerALead'));
  assert.ok(names.includes('OwnerBLead'));
});

// December 2026 ownership-policy correction: manager is now scoped to
// their own assigned leads only, exactly like sales_rep — no longer
// company-wide (the policy this test previously asserted was reversed).
test('Authorization: manager export is scoped to their OWN owned leads only, never another owner\'s (no longer company-wide)', { skip }, async () => {
  const leadA = await makeLead({ owner: ownerId, firstName: 'ManagerOwnLead' });
  const leadB = await makeLead({ owner: otherOwnerId, firstName: 'ManagerNotOwnLead' });
  const r = await api('manager', ownerEmail, `/api/v1/leads/export?leadIds=${leadA},${leadB}`);
  assert.strictEqual(r.status, 200);
  const table = parseCsv(r.text);
  const names = table.slice(1).map(row => row[0]);
  assert.ok(names.includes('ManagerOwnLead'), 'a manager must still see their own leads');
  assert.ok(!names.includes('ManagerNotOwnLead'), 'a manager must never see another owner\'s lead in the export, even when explicitly requested by id');
});

// December 2026 ownership-policy correction: "no unrestricted company-wide
// lead access unless explicitly authorized" — office is now denied by
// default for lead export, matching lib/recordAccess.js's own corrected
// resolveOwnerScope (previously office={ownerFilter:null,readOnly:true},
// which this test used to assert as "never denied for reads").
test('Authorization: office is denied (no unrestricted company-wide lead export by default)', { skip }, async () => {
  const leadA = await makeLead({ owner: ownerId, firstName: 'OfficeShouldNotSeeA' });
  const leadB = await makeLead({ owner: otherOwnerId, firstName: 'OfficeShouldNotSeeB' });
  const r = await api('office', 'office@example.com', `/api/v1/leads/export?leadIds=${leadA},${leadB}`);
  assert.strictEqual(r.status, 403);
});

test('Authorization: an unrecognized/garbage role is denied with 403, never falls through to unrestricted access', { skip }, async () => {
  const leadId = await makeLead({ owner: ownerId, firstName: 'ShouldNeverBeVisible' });
  const r = await api('contractor', 'nobody@example.com', `/api/v1/leads/export?leadIds=${leadId}`);
  assert.strictEqual(r.status, 403);
});

test('Authorization: a sales_rep with NO matching active owners row gets 200 with zero rows, never 403-bypassed into seeing everything', { skip }, async () => {
  const leadId = await makeLead({ owner: ownerId, firstName: 'UnmatchedRepNeverSeesThis' });
  const r = await api('sales_rep', `${RUN}.nomatch@example.com`, `/api/v1/leads/export?leadIds=${leadId}`);
  assert.strictEqual(r.status, 200);
  const table = parseCsv(r.text);
  assert.strictEqual(table.length, 1, 'header row only — zero data rows for an unmatched sales_rep');
});

test('Authorization: a sales_rep passing another rep\'s ownerEmail as a filter still sees only their own leads — the owner-scope AND is never bypassed by a manipulated filter', { skip }, async () => {
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Rep Filter Test', true) ON CONFLICT DO NOTHING`, [`${RUN}.repfilter@example.com`]);
  const repId = (await rows(`SELECT id FROM owners WHERE email = $1`, [`${RUN}.repfilter@example.com`]))[0].id;
  const ownLeadId = await makeLead({ owner: repId, firstName: 'MineFilterTest' });
  const otherLeadId = await makeLead({ owner: otherOwnerId, firstName: 'NotMineFilterTest' });

  const r = await api('sales_rep', `${RUN}.repfilter@example.com`,
    `/api/v1/leads/export?leadIds=${ownLeadId},${otherLeadId}&ownerEmail=${otherOwnerEmail}`);
  assert.strictEqual(r.status, 200);
  const table = parseCsv(r.text);
  const names = table.slice(1).map(row => row[0]);
  assert.ok(!names.includes('NotMineFilterTest'), 'ownerEmail is ANDed with the real owner-scope — it can never widen a sales_rep\'s own scope to another owner');
  assert.ok(!names.includes('MineFilterTest'), 'and it correctly narrows the rep\'s own results too, since their own email never matches the other owner\'s');
});

test('Authorization: POST /leads/export/sheets enforces the SAME owner-scope as CSV export before ever calling Google Sheets', { skip }, async () => {
  sheetsCreateCalls.length = 0;
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Rep Sheets Test', true) ON CONFLICT DO NOTHING`, [`${RUN}.repsheets@example.com`]);
  const repId = (await rows(`SELECT id FROM owners WHERE email = $1`, [`${RUN}.repsheets@example.com`]))[0].id;
  const ownLeadId = await makeLead({ owner: repId, firstName: 'MineSheets' });
  const otherLeadId = await makeLead({ owner: otherOwnerId, firstName: 'NotMineSheets' });

  const postRes = await fetch(`${base}/api/v1/leads/export/sheets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('sales_rep', `${RUN}.repsheets@example.com`) },
    body: JSON.stringify({ leadIds: [ownLeadId, otherLeadId] }),
  });
  assert.strictEqual(postRes.status, 200);
  assert.strictEqual(sheetsCreateCalls.length, 1, 'the stubbed Sheets writer was called exactly once, with already-scoped rows');
  const writtenRows = sheetsCreateCalls[0].rows;
  const firstNameColIdx = writtenRows[0].indexOf('First Name');
  const writtenNames = writtenRows.slice(1).map((r) => r[firstNameColIdx]);
  assert.ok(writtenNames.includes('MineSheets'));
  assert.ok(!writtenNames.includes('NotMineSheets'), 'a sales_rep\'s Sheets export must never include another owner\'s lead, even though both land in the same impersonated Drive mailbox');

  // An unrecognized role is still denied BEFORE any Sheets call is made.
  sheetsCreateCalls.length = 0;
  const deniedRes = await fetch(`${base}/api/v1/leads/export/sheets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token('contractor', 'nobody@example.com') },
    body: JSON.stringify({ leadIds: [ownLeadId] }),
  });
  assert.strictEqual(deniedRes.status, 403);
  assert.strictEqual(sheetsCreateCalls.length, 0, 'a denied caller must never reach the Google Sheets write at all');
});

test('Filters: status filter excludes leads not matching, source/projectType/date-range filters combine correctly', { skip }, async () => {
  const matchId = await makeLead({ status: 'New', source: 'Website', projectType: 'Kitchen', firstName: 'FilterMatch' });
  const wrongStatusId = await makeLead({ status: 'Sold', source: 'Website', projectType: 'Kitchen', firstName: 'FilterWrongStatus' });
  const wrongSourceId = await makeLead({ status: 'New', source: 'Referral', projectType: 'Kitchen', firstName: 'FilterWrongSource' });

  const r = await api('admin', 'yaron@ecconstructiongroup.com',
    `/api/v1/leads/export?leadIds=${matchId},${wrongStatusId},${wrongSourceId}&status=New&source=Website&projectType=Kitchen`);
  const table = parseCsv(r.text);
  const names = table.slice(1).map(row => row[0]);
  assert.ok(names.includes('FilterMatch'));
  assert.ok(!names.includes('FilterWrongStatus'));
  assert.ok(!names.includes('FilterWrongSource'));
});

test('No duplicates: requesting the same leadId twice in the filter still returns exactly one row', { skip }, async () => {
  const leadId = await makeLead({ firstName: 'NoDup' });
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId},${leadId}`);
  const table = parseCsv(r.text);
  const matches = table.slice(1).filter(row => row[0] === 'NoDup');
  assert.strictEqual(matches.length, 1);
});

test('Formula injection: a lead whose first name begins with = is neutralized with a leading apostrophe', { skip }, async () => {
  const leadId = await makeLead({ firstName: '=HYPERLINK("http://evil.example")' });
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  assert.ok(table[1][0].startsWith("'="), 'a formula-triggering first name must be neutralized, never evaluated by a spreadsheet app');
});

test('Export audit: a successful export writes a leads_export_audit row with user/format/filters/count/success', { skip }, async () => {
  const leadId = await makeLead({ firstName: 'AuditMe' });
  await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}&status=all`);
  const auditRows = await rows(`SELECT * FROM leads_export_audit WHERE user_email = $1 ORDER BY created_at DESC LIMIT 1`, ['yaron@ecconstructiongroup.com']);
  assert.ok(auditRows.length, 'an audit row must exist');
  assert.strictEqual(auditRows[0].format, 'csv');
  assert.strictEqual(auditRows[0].success, true);
  assert.strictEqual(Number(auditRows[0].row_count), 1);
});

test('Unsupported format is rejected with 400, never silently falls back to CSV', { skip }, async () => {
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?format=xlsx`);
  assert.strictEqual(r.status, 400);
});

test('GET /leads/export/audit: admin-only, read-only view of the leads_export_audit table — a recent export is visible with its real user/format/success/url', { skip }, async () => {
  const leadId = await makeLead({ firstName: 'AuditView' });
  await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}&status=all`);
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export/audit?userEmail=yaron@ecconstructiongroup.com&limit=5`);
  assert.strictEqual(r.status, 200);
  const body = JSON.parse(r.text);
  assert.ok(Array.isArray(body.items) && body.items.length > 0, 'expected at least one recorded export');
  const match = body.items.find(i => i.format === 'csv' && i.success === true);
  assert.ok(match, 'expected a successful csv export row');
  assert.strictEqual(match.user_email, 'yaron@ecconstructiongroup.com');
});

test('GET /leads/export/audit: a non-admin role (sales_rep, manager, office) is denied — never exposes another user\'s export history', { skip }, async () => {
  for (const role of ['sales_rep', 'manager', 'office']) {
    const r = await api(role, `${RUN}.${role}@example.com`, `/api/v1/leads/export/audit`);
    assert.strictEqual(r.status, 403, `${role} must be denied`);
  }
});
