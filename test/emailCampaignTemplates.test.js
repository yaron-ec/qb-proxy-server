/* eslint-disable no-undef */
'use strict';

/**
 * emailCampaignTemplates.test.js — pure unit coverage (DB-stubbed) for
 * lib/emailCampaignTemplates.js: token rendering/escaping, the
 * ConfigurationError-when-no-business-address guarantee ("never invent an
 * address"), the {{compliance_footer_html/text}} placeholder-vs-append
 * insertion logic, and template CRUD's exact SQL/param shape.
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
  delete require.cache[require.resolve('../lib/emailCampaignTemplates')];
  return require('../lib/emailCampaignTemplates');
}

function makeDbStub({ queryImpl } = {}) {
  return { query: queryImpl || (async () => ({ rows: [] })) };
}

const CONFIGURED_COMPANY = {
  company_name: 'EC Construction Group',
  company_address: '123 Main St',
  company_city: 'Riverside',
  company_state: 'CA',
  company_zip: '92501',
};

test('renderTokens: substitutes {{first_name}}, HTML-escaping the value', () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    assert.strictEqual(m.renderTokens('Dear {{first_name}},', { firstName: '<Bob>' }), 'Dear &lt;Bob&gt;,');
  } finally { restore(); }
});

test('renderTokens: missing firstName falls back to "Valued Customer"', () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    assert.strictEqual(m.renderTokens('Hi {{first_name}}!', {}), 'Hi Valued Customer!');
  } finally { restore(); }
});

test('renderTokens: tolerates whitespace inside the token braces', () => {
  const restore = stub('../db/client', makeDbStub());
  try {
    const m = freshModule();
    assert.strictEqual(m.renderTokens('{{  first_name }}', { firstName: 'Sam' }), 'Sam');
  } finally { restore(); }
});

test('resolveComplianceFooterParts: throws ConfigurationError when no business address is configured, never invents one', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => ({}) });
  try {
    const m = freshModule();
    await assert.rejects(() => m.resolveComplianceFooterParts(), m.ConfigurationError);
  } finally { restore(); restoreCfg(); }
});

test('resolveComplianceFooterParts: returns the real configured address when present', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => CONFIGURED_COMPANY });
  try {
    const m = freshModule();
    const parts = await m.resolveComplianceFooterParts();
    assert.strictEqual(parts.companyName, 'EC Construction Group');
    assert.strictEqual(parts.addressLine, '123 Main St, Riverside, CA, 92501');
  } finally { restore(); restoreCfg(); }
});

test('buildComplianceFooterHtml: includes the real address and an escaped unsubscribe link', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => CONFIGURED_COMPANY });
  try {
    const m = freshModule();
    const html = await m.buildComplianceFooterHtml('https://crm.example.com/unsub?r=1&t=abc');
    assert.ok(html.includes('EC Construction Group'));
    assert.ok(html.includes('Riverside'));
    assert.ok(html.includes('href="https://crm.example.com/unsub?r=1&amp;t=abc"'));
    assert.ok(html.includes('Unsubscribe'));
  } finally { restore(); restoreCfg(); }
});

test('renderCampaignEmail: inserts the compliance footer at the explicit {{compliance_footer_html}} placeholder when present', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => CONFIGURED_COMPANY });
  try {
    const m = freshModule();
    const out = await m.renderCampaignEmail({
      subject: 'Hello {{first_name}}',
      bodyHtml: '<html><body><p>Hi {{first_name}}</p>{{compliance_footer_html}}<p>end</p></body></html>',
      bodyText: 'Hi {{first_name}}{{compliance_footer_text}}',
      firstName: 'Dana',
      unsubscribeUrl: 'https://crm.example.com/unsub?r=2&t=xyz',
    });
    assert.strictEqual(out.subject, 'Hello Dana');
    const footerIdx = out.html.indexOf('Unsubscribe');
    const endIdx = out.html.indexOf('<p>end</p>');
    assert.ok(footerIdx > -1 && footerIdx < endIdx, 'footer must land at the explicit placeholder, not after </body>');
    assert.ok(!out.html.includes('{{compliance_footer_html}}'));
    assert.ok(out.text.includes('Hi Dana'));
    assert.ok(out.text.includes('Unsubscribe from future emails: https://crm.example.com/unsub?r=2&t=xyz'));
  } finally { restore(); restoreCfg(); }
});

test('renderCampaignEmail: falls back to inserting before </body> when no placeholder is present', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => CONFIGURED_COMPANY });
  try {
    const m = freshModule();
    const out = await m.renderCampaignEmail({
      subject: 'Plain',
      bodyHtml: '<html><body><p>No placeholder here</p></body></html>',
      bodyText: 'No placeholder here',
      firstName: 'Dana',
      unsubscribeUrl: 'https://crm.example.com/unsub?r=3&t=xyz',
    });
    assert.ok(out.html.indexOf('Unsubscribe') < out.html.indexOf('</body>'));
    assert.ok(out.text.includes('Unsubscribe from future emails'));
  } finally { restore(); restoreCfg(); }
});

test('renderCampaignEmail: appends the footer at the very end when there is no </body> at all', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => CONFIGURED_COMPANY });
  try {
    const m = freshModule();
    const out = await m.renderCampaignEmail({
      subject: 'Fragment',
      bodyHtml: '<p>just a fragment</p>',
      bodyText: 'just a fragment',
      firstName: 'Dana',
      unsubscribeUrl: 'https://crm.example.com/unsub?r=4&t=xyz',
    });
    assert.ok(out.html.startsWith('<p>just a fragment</p>'));
    assert.ok(out.html.includes('Unsubscribe'));
  } finally { restore(); restoreCfg(); }
});

test('renderCampaignEmail: propagates ConfigurationError rather than sending without a real address', async () => {
  const restore = stub('../db/client', makeDbStub());
  const restoreCfg = stub('../lib/companyConfig', { getCompanyConfig: async () => ({}) });
  try {
    const m = freshModule();
    await assert.rejects(
      () => m.renderCampaignEmail({ subject: 'x', bodyHtml: '<p>x</p>', bodyText: 'x', firstName: 'Dana', unsubscribeUrl: 'https://x/y' }),
      m.ConfigurationError
    );
  } finally { restore(); restoreCfg(); }
});

test('createTemplate: inserts with the expected column order and defaults', async () => {
  let captured = null;
  const restore = stub('../db/client', makeDbStub({
    queryImpl: async (sql, params) => { captured = { sql, params }; return { rows: [{ id: 'tpl-1', name: params[0] }] }; },
  }));
  try {
    const m = freshModule();
    const row = await m.createTemplate({ name: 'Holiday 2026', category: 'holiday', subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', preheader: null, createdBy: 'yaron@ecconstructiongroup.com' });
    assert.ok(/INSERT INTO email_campaign_templates/.test(captured.sql));
    assert.deepStrictEqual(captured.params, ['Holiday 2026', 'holiday', 'Subj', '<p>x</p>', 'x', null, 'yaron@ecconstructiongroup.com']);
    assert.strictEqual(row.id, 'tpl-1');
  } finally { restore(); }
});

test('duplicateTemplate: copies every field from the source template and names it "(Copy)" by default', async () => {
  const source = { id: 'tpl-1', name: 'Holiday 2026', category: 'holiday', subject: 'Subj', body_html: '<p>x</p>', body_text: 'x', preheader: 'pre' };
  let insertParams = null;
  const restore = stub('../db/client', makeDbStub({
    queryImpl: async (sql, params) => {
      if (/SELECT \* FROM email_campaign_templates WHERE id/.test(sql)) return { rows: [source] };
      insertParams = params;
      return { rows: [{ id: 'tpl-2', ...source, name: params[0] }] };
    },
  }));
  try {
    const m = freshModule();
    const copy = await m.duplicateTemplate('tpl-1', { createdBy: 'michelle@ecconstructiongroup.com' });
    assert.strictEqual(copy.name, 'Holiday 2026 (Copy)');
    assert.deepStrictEqual(insertParams, ['Holiday 2026 (Copy)', 'holiday', 'Subj', '<p>x</p>', 'x', 'pre', 'michelle@ecconstructiongroup.com']);
  } finally { restore(); }
});

test('duplicateTemplate: returns null for a nonexistent source id rather than throwing', async () => {
  const restore = stub('../db/client', makeDbStub({ queryImpl: async () => ({ rows: [] }) }));
  try {
    const m = freshModule();
    const copy = await m.duplicateTemplate('does-not-exist', { createdBy: 'yaron@ecconstructiongroup.com' });
    assert.strictEqual(copy, null);
  } finally { restore(); }
});
