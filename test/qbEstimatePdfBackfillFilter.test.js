/* eslint-disable no-undef */
'use strict';

/**
 * qbEstimatePdfBackfillFilter.test.js — source-level proof (server.js has
 * top-level side effects and is not directly requirable — same
 * constraint as test/qbLegacyWriteRouteSecurity.test.js) that
 * runQbEstimatePdfSync's backfill filter re-fetches a legacy row stuck at
 * pdf_status='ready' with no pdf_storage_key (the December 2026
 * "View PDF returns pdf_not_ready despite a green ready badge" production
 * incident — Deena Novak's two estimates) instead of permanently
 * excluding it the moment pdf_status happens to read 'ready'.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('needsPdf also catches a "ready" row with no pdf_storage_key, not just non-ready rows', () => {
  const idx = SOURCE.indexOf('const needsPdf = all.filter(');
  assert.ok(idx > -1, 'expected the needsPdf filter in runQbEstimatePdfSync');
  const line = SOURCE.slice(idx, SOURCE.indexOf('\n', idx));
  assert.ok(/e\.pdf_status !== 'ready' \|\| !e\.pdf_storage_key/.test(line),
    'the filter must re-include a row whose pdf_status is "ready" but has no pdf_storage_key');
  assert.ok(/pdf_retry_count \|\| 0\) < 5/.test(line), 'the existing retry cap must be preserved');
});
