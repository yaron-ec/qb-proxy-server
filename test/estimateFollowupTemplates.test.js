/* eslint-disable no-undef */
'use strict';

/**
 * estimateFollowupTemplates.test.js — pure unit coverage (no DB) for
 * lib/estimateFollowupTemplates.js: token rendering/escaping, the CAN-SPAM
 * compliance footer's ConfigurationError-when-unconfigured guarantee ("do
 * not invent a business address"), and saveTemplateVersion's
 * never-mutates-an-existing-row transaction (via a stubbed db.pool).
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
  delete require.cache[require.resolve('../lib/estimateFollowupTemplates')];
  return require('../lib/estimateFollowupTemplates');
}

function makeDbStub({ queryImpl, poolClient } = {}) {
  return {
    query: queryImpl || (async () => ({ rows: [] })),
    pool: { connect: async () => poolClient },
  };
}

test('renderTokens: substitutes {{first_name}} and {{sales_rep_name}}, HTML-escaping both', () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => ({}) });
  try {
    const m = freshModule();
    const out = m.renderTokens('Hi {{first_name}}, this is {{sales_rep_name}}.', { firstName: '<Jane>', salesRepName: 'Bob & Co' });
    assert.strictEqual(out, 'Hi &lt;Jane&gt;, this is Bob &amp; Co.');
  } finally { restore(); restoreCfg(); }
});

test('renderTokens: missing firstName/salesRepName fall back to safe defaults', () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    const out = m.renderTokens('{{first_name}} / {{sales_rep_name}}', {});
    assert.strictEqual(out, 'there / Your EC Construction Group Representative');
  } finally { restore(); }
});

test('renderTokens: tolerates whitespace variations inside the token braces', () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    const out = m.renderTokens('{{  first_name }}', { firstName: 'Sam' });
    assert.strictEqual(out, 'Sam');
  } finally { restore(); }
});

test('buildComplianceFooterHtml: throws ConfigurationError (never invents an address) when no address is configured', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => ({ company_address: null, company_city: null, company_state: null, company_zip: null }) });
  try {
    const m = freshModule();
    await assert.rejects(() => m.buildComplianceFooterHtml('https://example.com/unsub'), m.ConfigurationError);
  } finally { restore(); restoreCfg(); }
});

test('buildComplianceFooterHtml: renders the real configured address + an unsubscribe link when configured', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', {
    getCompanyConfig: async () => ({
      company_name: 'EC Construction Group', company_address: '123 Main St', company_city: 'Los Angeles', company_state: 'CA', company_zip: '90001',
    }),
  });
  try {
    const m = freshModule();
    const html = await m.buildComplianceFooterHtml('https://crm.example.com/unsub/abc');
    assert.match(html, /123 Main St/);
    assert.match(html, /Los Angeles, CA/);
    assert.match(html, /90001/);
    assert.match(html, /EC Construction Group/);
    assert.match(html, /https:\/\/crm\.example\.com\/unsub\/abc/);
    assert.match(html, /Unsubscribe/);
  } finally { restore(); restoreCfg(); }
});

test('renderEmailForStep: throws a plain Error (not ConfigurationError) when no active template exists for the key', async () => {
  const restore = stub('../db/client', makeDbStub({ queryImpl: async () => ({ rows: [] }) }));
  try {
    const m = freshModule();
    await assert.rejects(() => m.renderEmailForStep({ templateKey: 'day1', firstName: 'Jane', salesRepName: 'Bob', unsubscribeUrl: 'https://x' }), /no active template/);
  } finally { restore(); }
});

test('renderEmailForStep: composes subject + html + templateVersion from the active template row', async () => {
  const restore = stub('../db/client', makeDbStub({
    queryImpl: async (sql) => {
      if (/estimate_followup_templates WHERE template_key/.test(sql)) {
        return { rows: [{ template_key: 'day1', version: 3, subject: 'Hi {{first_name}}', body_html: '<p>Hello {{first_name}} from {{sales_rep_name}}</p>' }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  }));
  const restoreCfg = stub('../lib/companyConfig', {
    getCompanyConfig: async () => ({ company_name: 'EC Construction Group', company_address: '123 Main St', company_city: 'LA', company_state: 'CA', company_zip: '90001' }),
  });
  try {
    const m = freshModule();
    const result = await m.renderEmailForStep({ templateKey: 'day1', firstName: 'Jane', salesRepName: 'Bob', unsubscribeUrl: 'https://x/unsub' });
    assert.strictEqual(result.subject, 'Hi Jane');
    assert.strictEqual(result.templateVersion, 3);
    assert.match(result.html, /Hello Jane from Bob/);
    assert.match(result.html, /123 Main St/); // the compliance footer is appended
    // December 2026 — the plain-text alternative must contain the actual
    // approved body (never a generic placeholder), the real address, and
    // the real unsubscribe URL as literal text.
    assert.match(result.text, /Hello Jane from Bob/);
    assert.match(result.text, /123 Main St/);
    assert.match(result.text, /https:\/\/x\/unsub/);
    assert.doesNotMatch(result.text, /<[a-z][^>]*>/i); // no leftover HTML tags
  } finally { restore(); restoreCfg(); }
});

test('buildComplianceFooterText: throws ConfigurationError (same guarantee as the HTML footer) when no address is configured', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => ({}) });
  try {
    const m = freshModule();
    await assert.rejects(() => m.buildComplianceFooterText('https://example.com/unsub'), m.ConfigurationError);
  } finally { restore(); restoreCfg(); }
});

test('buildComplianceFooterText: renders the real address + the unsubscribe URL as literal, clickable-free text', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', {
    getCompanyConfig: async () => ({ company_name: 'EC Construction Group', company_address: '123 Main St', company_city: 'LA', company_state: 'CA', company_zip: '90001' }),
  });
  try {
    const m = freshModule();
    const text = await m.buildComplianceFooterText('https://crm.example.com/unsub/abc');
    assert.match(text, /EC Construction Group/);
    assert.match(text, /123 Main St/);
    assert.match(text, /https:\/\/crm\.example\.com\/unsub\/abc/);
    assert.doesNotMatch(text, /<[a-z][^>]*>/i);
  } finally { restore(); restoreCfg(); }
});

test('htmlBodyToPlainText: converts <p>/<br> to real line breaks, decodes entities, and renders a link as "text (url)"', () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    const html = '<p>Hi Jane &amp; Bob,</p><p>Line one<br>Line two. <a href="https://example.com/x">Click here</a>.</p>';
    const text = m.htmlBodyToPlainText(html);
    assert.match(text, /Hi Jane & Bob,/);
    assert.match(text, /Line one\nLine two\./);
    assert.match(text, /Click here \(https:\/\/example\.com\/x\)/);
    assert.doesNotMatch(text, /<[a-z][^>]*>/i);
  } finally { restore(); }
});

test('saveTemplateVersion: rejects missing subject/bodyHtml/unknown key without touching the DB', async () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    await assert.rejects(() => m.saveTemplateVersion({ templateKey: 'not-a-real-key', subject: 'x', bodyHtml: 'y' }), /unknown template key/);
    await assert.rejects(() => m.saveTemplateVersion({ templateKey: 'day1', subject: '', bodyHtml: 'y' }), /subject is required/);
    await assert.rejects(() => m.saveTemplateVersion({ templateKey: 'day1', subject: 'x', bodyHtml: '' }), /bodyHtml is required/);
  } finally { restore(); }
});

test('saveTemplateVersion: never mutates an existing row — inserts version = max+1, flips the old active row off, in one transaction', async () => {
  const calls = [];
  const client = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (/BEGIN|COMMIT|ROLLBACK/.test(sql)) return {};
      if (/ORDER BY version DESC LIMIT 1 FOR UPDATE/.test(sql)) return { rows: [{ version: 2 }] };
      if (/UPDATE estimate_followup_templates SET is_active = FALSE/.test(sql)) return { rows: [] };
      if (/INSERT INTO estimate_followup_templates/.test(sql)) return { rows: [{ template_key: params[0], version: params[1], subject: params[2], body_html: params[3], is_active: true, created_by: params[4] }] };
      throw new Error(`unexpected query: ${sql}`);
    },
    release: () => {},
  };
  const restore = stub('../db/client', makeDbStub({ poolClient: client }));
  try {
    const m = freshModule();
    const saved = await m.saveTemplateVersion({ templateKey: 'day1', subject: 'New subject', bodyHtml: '<p>New body</p>', createdBy: 'admin@example.com' });
    assert.strictEqual(saved.version, 3); // max(2) + 1
    assert.strictEqual(saved.is_active, true);

    const sqlJoined = calls.map((c) => c.sql).join(' | ');
    assert.match(sqlJoined, /BEGIN/);
    assert.match(sqlJoined, /UPDATE estimate_followup_templates SET is_active = FALSE/);
    assert.match(sqlJoined, /INSERT INTO estimate_followup_templates/);
    assert.match(sqlJoined, /COMMIT/);
    // The UPDATE call only ever flips is_active — it must never touch
    // subject/body_html (that would mean mutating the previous version's
    // content in place, exactly what this function must never do).
    const updateCall = calls.find((c) => /UPDATE estimate_followup_templates SET is_active = FALSE/.test(c.sql));
    assert.ok(updateCall, 'expected the is_active=FALSE update call');
    assert.ok(!/body_html|subject\s*=/.test(updateCall.sql));
    // Regression guard: Postgres rejects FOR UPDATE combined with an
    // aggregate function (MAX) — this query must lock an actual ROW
    // (ORDER BY ... LIMIT 1 FOR UPDATE), never MAX(version) FOR UPDATE.
    // Caught by a real-Postgres integration test
    // (test/integration/estimateFollowupSyncRevision.int.test.js), never
    // by this file's own stubbed-query tests — kept here as a cheap,
    // fast permanent guard against reintroducing the exact broken SQL.
    assert.ok(!/MAX\([^)]*\)[^;]*FOR UPDATE/.test(sqlJoined), 'must never combine FOR UPDATE with an aggregate function');
    assert.match(sqlJoined, /ORDER BY version DESC LIMIT 1 FOR UPDATE/);
  } finally { restore(); }
});

test('saveTemplateVersion: a DB error rolls back and still releases the client', async () => {
  let released = false;
  const client = {
    query: async (sql) => {
      if (/BEGIN/.test(sql)) return {};
      if (/ORDER BY version DESC LIMIT 1 FOR UPDATE/.test(sql)) throw new Error('boom');
      if (/ROLLBACK/.test(sql)) return {};
      return {};
    },
    release: () => { released = true; },
  };
  const restore = stub('../db/client', makeDbStub({ poolClient: client }));
  try {
    const m = freshModule();
    await assert.rejects(() => m.saveTemplateVersion({ templateKey: 'day1', subject: 'x', bodyHtml: 'y' }), /boom/);
    assert.strictEqual(released, true);
  } finally { restore(); }
});

// ── December 2026 "Fully Automatic Estimate and Change Order Follow-Up"
// directive §8: a SEPARATE 6-key schedule for an 'additional_work'
// (change order/addendum) proposal ──────────────────────────────────────
test('ADDITIONAL_WORK_SCHEDULE has 6 steps, co_day* keys, and the SAME day offsets as the original schedule', () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    assert.strictEqual(m.ADDITIONAL_WORK_SCHEDULE.length, 6);
    assert.deepStrictEqual(m.ADDITIONAL_WORK_SCHEDULE.map((s) => s.templateKey), ['co_day1', 'co_day3', 'co_day5', 'co_day8', 'co_day11', 'co_day14']);
    assert.deepStrictEqual(m.ADDITIONAL_WORK_SCHEDULE.map((s) => s.dayOffset), m.DEFAULT_SCHEDULE.map((s) => s.dayOffset));
    // No overlap between the two key namespaces, ever.
    const overlap = m.DEFAULT_SCHEDULE.map((s) => s.templateKey).filter((k) => m.ADDITIONAL_WORK_TEMPLATE_KEYS.includes(k));
    assert.deepStrictEqual(overlap, []);
  } finally { restore(); }
});

test('TEMPLATE_KEYS is the union of both schedules — saveTemplateVersion/the route guards accept co_* keys too', () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    assert.strictEqual(m.TEMPLATE_KEYS.length, 12);
    for (const k of ['day1', 'day3', 'day5', 'day8', 'day11', 'day14', 'co_day1', 'co_day3', 'co_day5', 'co_day8', 'co_day11', 'co_day14']) {
      assert.ok(m.TEMPLATE_KEYS.includes(k), `expected TEMPLATE_KEYS to include ${k}`);
    }
  } finally { restore(); }
});

test('scheduleForRole returns ADDITIONAL_WORK_SCHEDULE only for additional_work, DEFAULT_SCHEDULE for everything else (including undefined)', () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    assert.strictEqual(m.scheduleForRole('additional_work'), m.ADDITIONAL_WORK_SCHEDULE);
    assert.strictEqual(m.scheduleForRole('original_sale'), m.DEFAULT_SCHEDULE);
    assert.strictEqual(m.scheduleForRole(undefined), m.DEFAULT_SCHEDULE);
    assert.strictEqual(m.scheduleForRole(null), m.DEFAULT_SCHEDULE);
  } finally { restore(); }
});

test('listActiveTemplates returns 12 rows (both schedules), each tagged with its proposalRole', async () => {
  const restore = stub('../db/client', makeDbStub({ queryImpl: async () => ({ rows: [] }) }));
  try {
    const m = freshModule();
    const list = await m.listActiveTemplates();
    assert.strictEqual(list.length, 12);
    assert.strictEqual(list.filter((l) => l.proposalRole === 'original_sale').length, 6);
    assert.strictEqual(list.filter((l) => l.proposalRole === 'additional_work').length, 6);
    // None of the co_* entries have an active template yet (nothing seeded) —
    // this IS the structural safety mechanism, not a bug to fix here.
    assert.ok(list.filter((l) => l.proposalRole === 'additional_work').every((l) => l.template === null));
  } finally { restore(); }
});
