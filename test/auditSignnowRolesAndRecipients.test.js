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

test('exports runAudit/auditTemplates/findTargetDocument/auditOneDocument', () => {
  const mod = require('../scripts/auditSignnowRolesAndRecipients');
  assert.strictEqual(typeof mod.runAudit, 'function');
  assert.strictEqual(typeof mod.auditTemplates, 'function');
  assert.strictEqual(typeof mod.findTargetDocument, 'function');
  assert.strictEqual(typeof mod.auditOneDocument, 'function');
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
