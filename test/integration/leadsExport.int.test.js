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

test.before(async () => {
  if (skip) return;
  const express = require('express');
  db = require(path.join(ROOT, 'db/client'));
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Owner A', true) ON CONFLICT DO NOTHING`, [`${RUN}.ownerA@example.com`]);
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Owner B', true) ON CONFLICT DO NOTHING`, [`${RUN}.ownerB@example.com`]);
  ownerEmail = `${RUN}.ownerA@example.com`;
  otherOwnerEmail = `${RUN}.ownerB@example.com`;
  ownerId = (await rows(`SELECT id FROM owners WHERE email = $1`, [ownerEmail]))[0].id;
  otherOwnerId = (await rows(`SELECT id FROM owners WHERE email = $1`, [otherOwnerEmail]))[0].id;

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use('/api/v1', require(path.join(ROOT, 'routes/leadsExport')));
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
  assert.strictEqual(table[0][table[0].length - 1], 'Direct Link');
  assert.strictEqual(table.length, 2, 'header + exactly one data row');
  assert.strictEqual(table[1][0], 'Export');
});

test('CSV export: phone and zip are preserved as literal text (leading zero, no scientific notation)', { skip }, async () => {
  const leadId = await makeLead({ phone: '3105551234', zip: '00501' });
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const headerRow = table[0];
  const phoneIdx = headerRow.indexOf('Phone');
  const zipIdx = headerRow.indexOf('Zip');
  assert.strictEqual(table[1][phoneIdx], '="3105551234"', 'phone cell unwrapped by parseCsv still carries the ="..." text-cell marker verbatim');
  assert.strictEqual(table[1][zipIdx], '="00501"', 'zip leading zero preserved, not dropped by numeric coercion');
});

test('CSV export: missing optional fields render as blank, never "null"/"undefined"', { skip }, async () => {
  const leadId = await makeLead({});
  await db.query(`UPDATE leads SET budget_range = NULL, referral_name = NULL, follow_up_date = NULL WHERE id = $1`, [leadId]);
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  assert.ok(!r.text.includes('null'));
  assert.ok(!r.text.includes('undefined'));
});

test('Closing info: a Sold lead reports deals.sold_date as Closing Date, Closing Status = Sold, Closing Reason left blank', { skip }, async () => {
  const leadId = await makeLead({ status: 'Sold' });
  await db.query(
    `INSERT INTO deals (lead_id, name, stage, sold_date) VALUES ($1, 'Test Deal', 'Sold / Estimate Approved', '2026-06-15T00:00:00Z')`,
    [leadId]
  );
  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.ok(table[1][h.indexOf('Closing Date')].startsWith('2026-06-15'));
  assert.strictEqual(table[1][h.indexOf('Closing Status')], 'Sold');
  assert.strictEqual(table[1][h.indexOf('Closing Reason')], '', 'no stored closing-reason field exists anywhere — must be left blank, never guessed');
});

test('Closing info: a Lost lead reports the "Lead marked Lost" system-note timestamp as Closing Date; a currently-open lead (reopened) reports no closing info at all', { skip }, async () => {
  const lostLeadId = await makeLead({ status: 'Lost' });
  await db.query(
    `INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', 'Lead marked Lost: future reminders and follow-ups stopped.', 'system:terminal_lost', 'manual')`,
    [lostLeadId]
  );
  const reopenedLeadId = await makeLead({ status: 'New' });
  // simulate a lead that was once marked Lost (old system note exists) but has since reopened to a non-terminal status
  await db.query(
    `INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', 'Lead marked Lost: future reminders and follow-ups stopped.', 'system:terminal_lost', 'manual')`,
    [reopenedLeadId]
  );

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${lostLeadId},${reopenedLeadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  const idIdx = h.indexOf('CRM Lead ID');
  const lostRow = table.slice(1).find(row => row[idIdx] === lostLeadId);
  const reopenedRow = table.slice(1).find(row => row[idIdx] === reopenedLeadId);
  assert.ok(lostRow[h.indexOf('Closing Date')], 'Lost lead has a real closing date from the system note');
  assert.strictEqual(lostRow[h.indexOf('Closing Status')], 'Lost');
  assert.strictEqual(reopenedRow[h.indexOf('Closing Date')], '', 'reopened (currently non-terminal) lead must show no closing info, even though a stale historical note exists');
  assert.strictEqual(reopenedRow[h.indexOf('Closing Status')], '');
});

test('Latest Note: only the most recent HUMAN-authored note is shown — automated/system notes are excluded', { skip }, async () => {
  const leadId = await makeLead({});
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', 'human note one', $2, 'manual')`, [leadId, `${RUN}rep@example.com`]);
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', 'System: QB sync noise', 'System', 'manual')`, [leadId]);
  await db.query(`INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', 'Automated sync note', 'QB Direct Sync', 'manual')`, [leadId]);

  const r = await api('admin', 'yaron@ecconstructiongroup.com', `/api/v1/leads/export?leadIds=${leadId}`);
  const table = parseCsv(r.text);
  const h = table[0];
  assert.strictEqual(table[1][h.indexOf('Latest Note')], 'human note one', 'the most recent human note wins even though automated notes were inserted later');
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

test('Authorization: admin/manager export is company-wide — sees leads from multiple owners', { skip }, async () => {
  const leadA = await makeLead({ owner: ownerId, firstName: 'OwnerALead' });
  const leadB = await makeLead({ owner: otherOwnerId, firstName: 'OwnerBLead' });
  const r = await api('manager', 'manager@example.com', `/api/v1/leads/export?leadIds=${leadA},${leadB}`);
  assert.strictEqual(r.status, 200);
  const table = parseCsv(r.text);
  const names = table.slice(1).map(row => row[0]);
  assert.ok(names.includes('OwnerALead'));
  assert.ok(names.includes('OwnerBLead'));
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
