'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('auditSignnowRolesAndRecipients.js never calls a write-shaped SignNow operation', () => {
  const src = fs.readFileSync(path.join(__dirname, '../scripts/auditSignnowRolesAndRecipients.js'), 'utf8');
  // Must never reference any of signnowClient's write-shaped exports.
  for (const writeOp of ['sendInvite', 'createDocumentFromTemplate', 'uploadDocument', 'prefillTexts', 'downloadSignedPdf']) {
    assert.ok(!src.includes(`signnowClient.${writeOp}`), `must never call signnowClient.${writeOp}`);
  }
  // Must never issue a DELETE/UPDATE/INSERT against the database.
  assert.ok(!/db\.query\(\s*[`'"]\s*(DELETE|UPDATE|INSERT)/i.test(src), 'must never write to the database');
});

test('exports runAudit/auditTemplates/findTargetDocument/auditOneDocument/auditTemplateFields', () => {
  const mod = require('../scripts/auditSignnowRolesAndRecipients');
  assert.strictEqual(typeof mod.runAudit, 'function');
  assert.strictEqual(typeof mod.auditTemplates, 'function');
  assert.strictEqual(typeof mod.findTargetDocument, 'function');
  assert.strictEqual(typeof mod.auditOneDocument, 'function');
  assert.strictEqual(typeof mod.auditTemplateFields, 'function');
});

test('auditTemplateFields calls getDocumentFields directly on the given id (a template IS a document, never a copy) and reports non-blank values + saved config', async () => {
  const signnowClientPath = require.resolve('../lib/signnowClient');
  const dbClientPath = require.resolve('../db/client');
  const origSignnow = require.cache[signnowClientPath];
  const origDb = require.cache[dbClientPath];
  const calls = [];
  require.cache[signnowClientPath] = {
    id: signnowClientPath, filename: signnowClientPath, loaded: true,
    exports: {
      getDocumentFields: async (id) => {
        calls.push(id);
        return {
          fields: [
            { name: 'customer_full_name', type: 'text', id: 'f1', value: 'Stale Prior Customer' },
            { name: 'completion_date', type: 'text', id: 'f2', value: null },
          ],
          roles: [{ name: 'Company', signing_order: '1' }, { name: 'Customer', signing_order: '2' }],
          approverRoles: [], viewerRoles: [], raw: {},
        };
      },
    },
  };
  require.cache[dbClientPath] = {
    id: dbClientPath, filename: dbClientPath, loaded: true,
    exports: { query: async () => ({ rows: [{ value: { noc_id: 'tmpl-noc-live', noc_name: 'Notice of Completion' } }] }) },
  };
  delete require.cache[require.resolve('../scripts/auditSignnowRolesAndRecipients')];
  try {
    const { auditTemplateFields } = require('../scripts/auditSignnowRolesAndRecipients');
    const out = await auditTemplateFields('tmpl-noc-live');
    assert.deepStrictEqual(calls, ['tmpl-noc-live'], 'must call getDocumentFields with the TEMPLATE id itself, never a copy');
    assert.strictEqual(out.roles.length, 2);
    assert.strictEqual(out.non_blank_field_values.length, 1);
    assert.strictEqual(out.non_blank_field_values[0].name, 'customer_full_name');
    assert.strictEqual(out.saved_signnow_template_config.noc_id, 'tmpl-noc-live');
  } finally {
    if (origSignnow) require.cache[signnowClientPath] = origSignnow; else delete require.cache[signnowClientPath];
    if (origDb) require.cache[dbClientPath] = origDb; else delete require.cache[dbClientPath];
    delete require.cache[require.resolve('../scripts/auditSignnowRolesAndRecipients')];
  }
});

test('cronJobs.js route only calls runAudit, never a SignNow write operation, and is gated by requireWorkerSecret', () => {
  const src = fs.readFileSync(path.join(__dirname, '../routes/cronJobs.js'), 'utf8');
  const routeMatch = src.match(/router\.get\('\/audit-signnow-roles'[\s\S]*?\n\}\);/);
  assert.ok(routeMatch, 'route must exist');
  const routeBody = routeMatch[0];
  assert.ok(routeBody.includes('runAudit'));
  for (const writeOp of ['sendInvite', 'createDocumentFromTemplate', 'prefillTexts']) {
    assert.ok(!routeBody.includes(writeOp));
  }
  // router.use(requireWorkerSecret) applies to the whole router — confirm
  // the route is defined after that line, not on a sub-router that bypasses it.
  const useIdx = src.indexOf('router.use(requireWorkerSecret)');
  const routeIdx = src.indexOf("router.get('/audit-signnow-roles'");
  assert.ok(useIdx >= 0 && routeIdx > useIdx, 'route must be registered after the requireWorkerSecret gate');
});
