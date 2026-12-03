/* eslint-disable no-undef */
'use strict';

/**
 * leadsExport.test.js — pure unit coverage (no DB) for
 * lib/leadsExport.js's CSV serialization: formula-injection prevention,
 * phone/ZIP text-preservation, special-character escaping, and column
 * completeness. Query/batch functions are covered against real Postgres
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

test('EXPORT_COLUMNS: includes every required group — customer, project, lead management, closing, reference', () => {
  withStubbedDb((m) => {
    const keys = m.EXPORT_COLUMNS.map(c => c.key);
    for (const required of [
      'first_name', 'last_name', 'email', 'phone', 'property_address', 'city', 'state', 'zip',
      'project_type', 'budget_range', 'start_timeframe', 'source', 'referral_name',
      'status', 'assigned_rep', 'lead_score', 'created_date', 'updated_date', 'follow_up_date', 'follow_up_type',
      'closing_date', 'closing_status', 'closing_reason', 'closing_reason_date', 'latest_note', 'latest_note_date',
      'crm_lead_id', 'crm_link',
    ]) {
      assert.ok(keys.includes(required), `missing column: ${required}`);
    }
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
    const rows = [{
      first_name: 'Jane', last_name: 'Doe', email: 'jane@example.com', phone: '5551234567',
      property_address: '1 Main St', city: 'Springfield', state: 'CA', zip: '02134',
      project_type: '', budget_range: '', start_timeframe: '', source: '', referral_name: '',
      status: 'New', assigned_rep: '', lead_score: 10, created_date: '', updated_date: '',
      follow_up_date: '', follow_up_type: '', closing_date: '', closing_status: '', closing_reason: '',
      closing_reason_date: '', latest_note: '', latest_note_date: '', crm_lead_id: 'abc-123', crm_link: 'https://crm.example.com/leads/abc-123',
    }];
    const csv = m.toCsv(rows);
    // csvTextCell produces ="5551234567" which itself contains quotes, so
    // the outer CSV escaping doubles them per RFC 4180 — the final field
    // is "=""5551234567""".
    assert.ok(csv.includes('"=""5551234567"""'), 'phone should be wrapped as a text cell');
    assert.ok(csv.includes('"=""02134"""'), 'zip should be wrapped as a text cell, preserving the leading zero');
  });
});

test('toCsv: a value starting with = in a non-text column is still neutralized', () => {
  withStubbedDb((m) => {
    const rows = [{
      first_name: '=cmd|/C calc', last_name: '', email: '', phone: '', property_address: '', city: '', state: '', zip: '',
      project_type: '', budget_range: '', start_timeframe: '', source: '', referral_name: '',
      status: '', assigned_rep: '', lead_score: '', created_date: '', updated_date: '',
      follow_up_date: '', follow_up_type: '', closing_date: '', closing_status: '', closing_reason: '',
      closing_reason_date: '', latest_note: '', latest_note_date: '', crm_lead_id: '', crm_link: '',
    }];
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
    const rows = [{
      first_name: null, last_name: undefined, email: '', phone: null, property_address: '', city: '', state: '', zip: null,
      project_type: '', budget_range: '', start_timeframe: '', source: '', referral_name: '',
      status: '', assigned_rep: '', lead_score: null, created_date: '', updated_date: '',
      follow_up_date: '', follow_up_type: '', closing_date: '', closing_status: '', closing_reason: '',
      closing_reason_date: '', latest_note: '', latest_note_date: '', crm_lead_id: '', crm_link: '',
    }];
    const csv = m.toCsv(rows);
    assert.ok(!csv.includes('null'));
    assert.ok(!csv.includes('undefined'));
  });
});
