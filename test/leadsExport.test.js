/* eslint-disable no-undef */
'use strict';

/**
 * leadsExport.test.js — pure unit coverage (no DB) for
 * lib/leadsExport.js: the simplified 19-column export shape, CSV
 * serialization (formula-injection prevention, phone/ZIP-as-text
 * preservation, special-character escaping), and the date/phone
 * formatting helpers. Query/batch functions (including the
 * closing-reason-from-notes heuristic) are covered against real Postgres
 * in test/integration/leadsExport.int.test.js.
 */
const test = require('node:test');
const assert = require('node:assert');

function stub(modPath, exportsObj) {
  const p = require.resolve(modPath);
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

function freshModule() {
  delete require.cache[require.resolve('../lib/leadsExport')];
  return require('../lib/leadsExport');
}

function withStubbedDb(fn) {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    return fn(freshModule());
  } finally {
    restoreDb();
  }
}

const EXPECTED_COLUMN_ORDER = [
  'first_name', 'last_name', 'email', 'phone', 'property_address', 'city', 'state', 'zip',
  'project_type', 'budget_range', 'start_timeframe', 'source', 'status', 'assigned_rep',
  'created_date', 'follow_up_date', 'follow_up_type', 'closing_date', 'closing_reason',
];

const EXPECTED_HEADERS = [
  'First Name', 'Last Name', 'Email', 'Phone', 'Property Address', 'City', 'State', 'ZIP Code',
  'Project Type', 'Budget Range', 'Start Timeframe', 'Lead Source', 'Status', 'Assigned Rep',
  'Created Date', 'Follow-Up Date', 'Follow-Up Type', 'Closing Date', 'Closing Reason',
];

function sampleRow(overrides = {}) {
  const row = {};
  for (const key of EXPECTED_COLUMN_ORDER) row[key] = '';
  return { ...row, ...overrides };
}

test('EXPORT_COLUMNS: exactly the 19 simplified columns, in the exact specified order — no internal/technical metadata', () => {
  withStubbedDb((m) => {
    const keys = m.EXPORT_COLUMNS.map(c => c.key);
    assert.deepStrictEqual(keys, EXPECTED_COLUMN_ORDER);
    const removed = [
      'referral_name', 'lead_score', 'updated_date', 'closing_status', 'closing_reason_date',
      'latest_note', 'latest_note_date', 'crm_lead_id', 'crm_link',
    ];
    for (const r of removed) assert.ok(!keys.includes(r), `${r} must have been removed`);
  });
});

test('EXPORT_COLUMNS: headers match the exact requested wording', () => {
  withStubbedDb((m) => {
    const headers = m.EXPORT_COLUMNS.map(c => c.header);
    assert.deepStrictEqual(headers, EXPECTED_HEADERS);
  });
});

test('formatDateOnlyLiteral: renders a literal YYYY-MM-DD date as MM/DD/YYYY with no timezone math', () => {
  withStubbedDb((m) => {
    assert.strictEqual(m.formatDateOnlyLiteral('2026-12-25'), '12/25/2026');
    assert.strictEqual(m.formatDateOnlyLiteral('2026-01-05T00:00:00.000Z'), '01/05/2026');
    assert.strictEqual(m.formatDateOnlyLiteral(null), '');
    assert.strictEqual(m.formatDateOnlyLiteral(''), '');
  });
});

test('formatInstantAsMMDDYYYY: converts a real instant to the given timezone before formatting', () => {
  withStubbedDb((m) => {
    // 2026-01-01T05:00:00Z is still Dec 31 in America/Los_Angeles (UTC-8 in January).
    assert.strictEqual(m.formatInstantAsMMDDYYYY('2026-01-01T05:00:00.000Z', 'America/Los_Angeles'), '12/31/2025');
    assert.strictEqual(m.formatInstantAsMMDDYYYY('2026-01-01T05:00:00.000Z', 'UTC'), '01/01/2026');
    assert.strictEqual(m.formatInstantAsMMDDYYYY(null), '');
    assert.strictEqual(m.formatInstantAsMMDDYYYY('not-a-date'), '');
  });
});

test('formatPhoneUs: formats a 10-digit or 11-digit (leading 1) US number; leaves anything else unchanged', () => {
  withStubbedDb((m) => {
    assert.strictEqual(m.formatPhoneUs('5551234567'), '(555) 123-4567');
    assert.strictEqual(m.formatPhoneUs('+15551234567'), '(555) 123-4567');
    assert.strictEqual(m.formatPhoneUs('15551234567'), '(555) 123-4567');
    assert.strictEqual(m.formatPhoneUs('+44 20 7946 0958'), '+44 20 7946 0958', 'a non-US-shaped number is returned unchanged, never mangled');
    assert.strictEqual(m.formatPhoneUs(''), '');
    assert.strictEqual(m.formatPhoneUs(null), '');
  });
});

test('sanitizeCsvValue: prefixes a leading =,+,-,@ with an apostrophe (formula-injection prevention)', () => {
  withStubbedDb((m) => {
    assert.strictEqual(m.sanitizeCsvValue('=SUM(A1:A9)'), "'=SUM(A1:A9)");
    assert.strictEqual(m.sanitizeCsvValue('+1234'), "'+1234");
    assert.strictEqual(m.sanitizeCsvValue('-1234'), "'-1234");
    assert.strictEqual(m.sanitizeCsvValue('@mention'), "'@mention");
    assert.strictEqual(m.sanitizeCsvValue('ordinary text'), 'ordinary text');
    assert.strictEqual(m.sanitizeCsvValue(null), '');
    assert.strictEqual(m.sanitizeCsvValue(undefined), '');
  });
});

test('csvTextCell: wraps a value in ="..." so Excel/Sheets never auto-convert it to a number', () => {
  withStubbedDb((m) => {
    assert.strictEqual(m.csvTextCell('02134'), '="02134"');
    assert.strictEqual(m.csvTextCell('+15551234567'), '="+15551234567"');
    assert.strictEqual(m.csvTextCell(''), '=""');
  });
});

test('csvTextCell: escapes an embedded double-quote', () => {
  withStubbedDb((m) => {
    assert.strictEqual(m.csvTextCell('02"34'), '="02""34"');
  });
});

test('csvEscape: wraps a value containing a comma, quote, or newline in quotes', () => {
  withStubbedDb((m) => {
    assert.strictEqual(m.csvEscape('simple'), 'simple');
    assert.strictEqual(m.csvEscape('a,b'), '"a,b"');
    assert.strictEqual(m.csvEscape('a"b'), '"a""b"');
    assert.strictEqual(m.csvEscape('a\nb'), '"a\nb"');
  });
});

test('toCsv: phone and zip columns are rendered as text cells even when they look numeric', () => {
  withStubbedDb((m) => {
    const rows = [sampleRow({
      first_name: 'Jane', last_name: 'Doe', email: 'jane@example.com', phone: '(555) 123-4567',
      property_address: '1 Main St', city: 'Springfield', state: 'CA', zip: '02134', status: 'New',
    })];
    const csv = m.toCsv(rows);
    assert.ok(csv.includes('"=""(555) 123-4567"""'), 'phone should be wrapped as a text cell');
    assert.ok(csv.includes('"=""02134"""'), 'zip should be wrapped as a text cell, preserving the leading zero');
  });
});

test('toCsv: a value starting with = in a non-text column is still neutralized', () => {
  withStubbedDb((m) => {
    const rows = [sampleRow({ first_name: '=cmd|/C calc' })];
    const csv = m.toCsv(rows);
    const firstDataLine = csv.split('\r\n')[1];
    assert.ok(firstDataLine.startsWith("'=cmd"), 'a formula-triggering value must be neutralized with a leading apostrophe');
  });
});

test('toCsv: header row matches EXPORT_COLUMNS order', () => {
  withStubbedDb((m) => {
    const csv = m.toCsv([]);
    const headerLine = csv.split('\r\n')[0];
    const expectedHeader = m.EXPORT_COLUMNS.map(c => c.header).join(',');
    assert.strictEqual(headerLine, expectedHeader);
  });
});

test('toCsv: null/undefined values render as empty strings, never the literal "null"/"undefined"', () => {
  withStubbedDb((m) => {
    const rows = [sampleRow({ first_name: null, last_name: undefined, phone: null, zip: null })];
    const csv = m.toCsv(rows);
    assert.ok(!csv.includes('null'));
    assert.ok(!csv.includes('undefined'));
  });
});
