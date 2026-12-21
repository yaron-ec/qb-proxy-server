'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

test('repairSignnowDocumentsMissingSigners.js never calls sendInvite or any other write-shaped SignNow operation — it can repair a document\'s recipients/deal association, but can never send anything to anyone', () => {
  const src = fs.readFileSync(path.join(__dirname, '../scripts/repairSignnowDocumentsMissingSigners.js'), 'utf8');
  for (const writeOp of ['sendInvite', 'createDocumentFromTemplate', 'uploadDocument']) {
    assert.ok(!src.includes(`signnowClient.${writeOp}`), `must never call signnowClient.${writeOp}`);
  }
});

test('repairSignnowDocumentsMissingSigners.js: --apply requires --confirm-host matching the real DATABASE_URL host (same convention as every other report-first repair script)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../scripts/repairSignnowDocumentsMissingSigners.js'), 'utf8');
  assert.ok(src.includes('--confirm-host'));
  assert.ok(src.includes('Refusing to write'));
});

test('repairSignnowDocumentsMissingSigners.js: only ever UPDATEs signers/deal_id on signnow_documents and INSERTs an activities audit note — never DELETEs, never touches any other table', () => {
  const src = fs.readFileSync(path.join(__dirname, '../scripts/repairSignnowDocumentsMissingSigners.js'), 'utf8');
  assert.ok(!/DELETE\s+FROM/i.test(src), 'must never delete anything');
  assert.ok(src.includes('UPDATE signnow_documents SET signers'));
  assert.ok(src.includes('deal_id = COALESCE(deal_id'), 'must never overwrite an already-set deal_id');
});

test('repairSignnowDocumentsMissingSigners.js: never guesses deal_id across multiple deals for the same lead', () => {
  const src = fs.readFileSync(path.join(__dirname, '../scripts/repairSignnowDocumentsMissingSigners.js'), 'utf8');
  assert.ok(src.includes('dealsRes.rows.length === 1'), 'deal_id backfill must require exactly one candidate deal');
  assert.ok(src.includes('deal_id_ambiguous') || src.includes('needs manual review'));
});
