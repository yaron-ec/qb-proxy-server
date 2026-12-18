/* eslint-disable no-undef */
'use strict';

/**
 * auditLeadNameFields.test.js — pure unit coverage (DB stubbed) for the
 * read-only diagnostic scripts/auditLeadNameFields.js. Confirms it issues
 * only SELECT queries and never crashes on a missing search term.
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
  delete require.cache[require.resolve('../scripts/auditLeadNameFields')];
  return require('../scripts/auditLeadNameFields');
}

test('runAudit: every query issued is a read-only SELECT', async () => {
  const queries = [];
  const restoreDb = stub('../db/client', {
    query: async (sql, params) => {
      queries.push(sql);
      if (/count\(\*\)/i.test(sql)) return { rows: [{ total: 0 }] };
      return { rows: [] };
    },
    pool: { end: async () => {} },
  });
  try {
    const m = freshModule();
    await m.runAudit({ q: 'Amelie' });
    assert.ok(queries.length > 0);
    for (const sql of queries) {
      assert.match(sql.trim().toUpperCase(), /^SELECT/, `query must be read-only: ${sql}`);
    }
  } finally {
    restoreDb();
  }
});

test('runAudit: omitting q skips the name-search query but still returns the blank/unsplit summaries', async () => {
  const restoreDb = stub('../db/client', {
    query: async (sql) => {
      if (/count\(\*\)/i.test(sql)) return { rows: [{ total: 3 }] };
      return { rows: [{ id: '1', first_name: '', last_name: 'X', email: 'a@b.com' }] };
    },
    pool: { end: async () => {} },
  });
  try {
    const m = freshModule();
    const report = await m.runAudit({});
    assert.deepStrictEqual(report.matches, []);
    assert.strictEqual(report.blankNames.total, 3);
    assert.strictEqual(report.unsplitNames.total, 3);
  } finally {
    restoreDb();
  }
});
