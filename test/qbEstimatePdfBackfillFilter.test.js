/* eslint-disable no-undef */
'use strict';

/**
 * qbEstimatePdfBackfillFilter.test.js — source-level proof (server.js has
 * top-level side effects and is not directly requirable — same
 * constraint as test/qbLegacyWriteRouteSecurity.test.js) that
 * runQbEstimatePdfSync's backfill filter re-fetches:
 *   (1) a legacy row stuck at pdf_status='ready' with no pdf_storage_key
 *       (the December 2026 "View PDF returns pdf_not_ready despite a
 *       green ready badge" production incident — Deena Novak's two
 *       estimates), and
 *   (2) a genuinely-ready, already-stored row whose pdf_rendering_version
 *       predates the current branded template (the follow-up "regenerate
 *       all existing estimate PDFs using the new branded template...
 *       automatically" request) —
 * instead of permanently excluding either case the moment pdf_status
 * happens to read 'ready'.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function extractFilterBlock() {
  const idx = SOURCE.indexOf('const needsPdf = all.filter(');
  assert.ok(idx > -1, 'expected the needsPdf filter in runQbEstimatePdfSync');
  const endIdx = SOURCE.indexOf(';', idx);
  return SOURCE.slice(idx, endIdx);
}

test('needsPdf also catches a "ready" row with no pdf_storage_key, not just non-ready rows', () => {
  const block = extractFilterBlock();
  assert.ok(/e\.pdf_status !== 'ready'/.test(block),
    'the filter must re-include a row whose pdf_status is not ready');
  assert.ok(/!e\.pdf_storage_key/.test(block),
    'the filter must re-include a row whose pdf_status is "ready" but has no pdf_storage_key');
  assert.ok(/pdf_retry_count \|\| 0\) < 5/.test(block), 'the existing retry cap must be preserved');
});

test('needsPdf also catches a genuinely-ready row whose pdf_rendering_version is below the current branded template version (automatic backfill)', () => {
  const block = extractFilterBlock();
  assert.ok(/pdf_rendering_version \|\| 0\) < brandedEstimatePdf\.BRANDED_PDF_VERSION/.test(block),
    'the filter must re-include an already-ready, already-stored row rendered under an older template version');
});

test('runQbEstimatePdfSync requires lib/brandedEstimatePdf for the version constant', () => {
  assert.ok(/require\(['"]\.\/lib\/brandedEstimatePdf['"]\)/.test(SOURCE),
    'server.js must require lib/brandedEstimatePdf to read BRANDED_PDF_VERSION');
});
