/* eslint-disable no-undef */
'use strict';

/**
 * changeOrderFollowupTemplates.test.js — pure unit coverage (no DB) for
 * lib/changeOrderFollowupTemplates.js: the DRAFT change-order/additional-
 * work email set exists for all 6 schedule keys, tokens render correctly,
 * the tone requirements hold (never "new prospect" language, never
 * implying the original contract is unsigned, never a fabricated signing
 * link), and this module is proven to never touch the real
 * estimate_followup_templates table.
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
  for (const mod of ['../lib/changeOrderFollowupTemplates', '../lib/estimateFollowupTemplates']) {
    delete require.cache[require.resolve(mod)];
  }
  return require('../lib/changeOrderFollowupTemplates');
}

const FAKE_COMPANY_CONFIG = {
  getCompanyConfig: async () => ({ company_name: 'EC Construction Group', company_address: '123 Main St', company_city: 'Los Angeles', company_state: 'CA', company_zip: '90001' }),
};

test('draftTemplatesByKey has exactly the 6 co_day* keys, each with a non-empty subject and body', () => {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  const restoreCfg = stub('../lib/companyConfig', FAKE_COMPANY_CONFIG);
  try {
    const m = freshModule();
    const byKey = m.draftTemplatesByKey();
    const keys = Object.keys(byKey).sort();
    assert.deepStrictEqual(keys, ['co_day1', 'co_day11', 'co_day14', 'co_day3', 'co_day5', 'co_day8']);
    for (const k of keys) {
      assert.ok(byKey[k].subject && byKey[k].subject.trim().length > 0, `${k} subject must be non-empty`);
      assert.ok(byKey[k].bodyHtml && byKey[k].bodyHtml.trim().length > 0, `${k} body must be non-empty`);
    }
  } finally { restoreDb(); restoreCfg(); }
});

test('tone requirements: never "new prospect" language, never implies the original contract is unsigned, never a fabricated signing link', () => {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  const restoreCfg = stub('../lib/companyConfig', FAKE_COMPANY_CONFIG);
  try {
    const m = freshModule();
    const byKey = m.draftTemplatesByKey();
    const forbidden = [
      /new prospect/i, /discovery call/i, /earn your business/i, /sign here/i,
      /\[sign/i, /click here to sign/i, /unsigned contract/i, /your contract (?:is|was) not signed/i,
    ];
    for (const [key, tpl] of Object.entries(byKey)) {
      const combined = `${tpl.subject} ${tpl.bodyHtml}`;
      for (const re of forbidden) {
        assert.ok(!re.test(combined), `${key} unexpectedly matched forbidden pattern ${re}`);
      }
    }
  } finally { restoreDb(); restoreCfg(); }
});

test('renderDraftPreview substitutes tokens and appends the real compliance footer (business address, unsubscribe link)', async () => {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  const restoreCfg = stub('../lib/companyConfig', FAKE_COMPANY_CONFIG);
  try {
    const m = freshModule();
    const rendered = await m.renderDraftPreview('co_day1', { firstName: 'Taylor', salesRepName: 'Morgan Lee' });
    assert.strictEqual(rendered.templateKey, 'co_day1');
    assert.ok(rendered.subject.includes('Morgan Lee'));
    assert.ok(rendered.html.includes('Taylor'));
    assert.ok(rendered.html.includes('123 Main St'));
    assert.ok(rendered.text.includes('Taylor'));
    assert.strictEqual(rendered.source, m.DRAFT_SOURCE);
  } finally { restoreDb(); restoreCfg(); }
});

test('renderDraftPreview propagates ConfigurationError when no business address is configured — never invents one', async () => {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => ({}) });
  try {
    const m = freshModule();
    const templates = require('../lib/estimateFollowupTemplates');
    await assert.rejects(() => m.renderDraftPreview('co_day1'), templates.ConfigurationError);
  } finally { restoreDb(); restoreCfg(); }
});

test('renderDraftPreview throws for an unknown key — never silently falls back to a different template', async () => {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  const restoreCfg = stub('../lib/companyConfig', FAKE_COMPANY_CONFIG);
  try {
    const m = freshModule();
    await assert.rejects(() => m.renderDraftPreview('day1'), /no draft change-order template/);
  } finally { restoreDb(); restoreCfg(); }
});

test('renderAllDraftPreviews renders all 6, in cadence order, matching ADDITIONAL_WORK_SCHEDULE', async () => {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  const restoreCfg = stub('../lib/companyConfig', FAKE_COMPANY_CONFIG);
  try {
    const m = freshModule();
    const templates = require('../lib/estimateFollowupTemplates');
    const previews = await m.renderAllDraftPreviews();
    assert.deepStrictEqual(previews.map((p) => p.templateKey), templates.ADDITIONAL_WORK_SCHEDULE.map((s) => s.templateKey));
    assert.deepStrictEqual(previews.map((p) => p.dayOffset), templates.ADDITIONAL_WORK_SCHEDULE.map((s) => s.dayOffset));
  } finally { restoreDb(); restoreCfg(); }
});

// ── Structural safety: this module never touches the real, is_active-driven
// table that actually governs what the send path uses ───────────────────
test('this module never issues a write — it is proven read-only/preview-only by construction (db.query is never called by any export here)', async () => {
  let queryCalled = false;
  const restoreDb = stub('../db/client', { query: async () => { queryCalled = true; return { rows: [] }; } });
  const restoreCfg = stub('../lib/companyConfig', FAKE_COMPANY_CONFIG);
  try {
    const m = freshModule();
    await m.renderAllDraftPreviews();
    assert.strictEqual(queryCalled, false, 'the draft preview module must never query the database — it is pure, in-memory content');
  } finally { restoreDb(); restoreCfg(); }
});
