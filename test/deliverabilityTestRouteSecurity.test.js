/* eslint-disable no-undef */
'use strict';

/**
 * deliverabilityTestRouteSecurity.test.js — source-level proof that the
 * TEMPORARY /api/v1/cron/diagnostics/send-deliverability-test route (added
 * for the December 2026 email-deliverability audit) cannot be used as an
 * open relay: it must be behind the router's existing X-Worker-Secret
 * gate, must check its recipient against an allowlist before ever calling
 * emailService.send(), and must enforce a minimum interval between sends.
 * Source-level (not a live HTTP test) since routes/cronJobs.js has no
 * standalone app wiring in this test file's scope — same convention as
 * test/qbLegacyWriteRouteSecurity.test.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'routes', 'cronJobs.js'), 'utf8');

test('send-deliverability-test route is defined after router.use(requireWorkerSecret)', () => {
  const gateIdx = SOURCE.indexOf('router.use(requireWorkerSecret)');
  const routeIdx = SOURCE.indexOf("router.post('/diagnostics/send-deliverability-test'");
  assert.ok(gateIdx !== -1, 'expected requireWorkerSecret to be applied');
  assert.ok(routeIdx !== -1, 'expected the deliverability test route to exist');
  assert.ok(routeIdx > gateIdx, 'the route must be registered after the worker-secret gate, not before it');
});

test('send-deliverability-test checks an allowlist before calling emailService.send', () => {
  const start = SOURCE.indexOf("router.post('/diagnostics/send-deliverability-test'");
  const block = SOURCE.slice(start, start + 2500);
  assert.match(block, /allowlist/i, 'expected an allowlist check');
  assert.match(block, /DELIVERABILITY_TEST_ALLOWLIST/, 'expected the allowlist to come from an env var, not be hardcoded to accept anything');
  assert.match(block, /403/, 'expected a 403 refusal for a non-allowlisted recipient');
  const allowlistCheckIdx = block.indexOf('allowlist.includes(to)');
  const sendCallIdx = block.indexOf('emailService.send(');
  assert.ok(allowlistCheckIdx !== -1 && sendCallIdx !== -1 && allowlistCheckIdx < sendCallIdx, 'the allowlist check must happen BEFORE the real send call');
});

test('send-deliverability-test enforces a minimum interval between sends', () => {
  const start = SOURCE.indexOf("router.post('/diagnostics/send-deliverability-test'");
  const block = SOURCE.slice(start, start + 2500);
  assert.match(block, /DELIVERABILITY_TEST_MIN_INTERVAL_MS/);
  assert.match(block, /429/, 'expected a 429 refusal when called too soon after a prior send');
});

test('the default allowlist entry is the well-known port25 checker, never a wildcard or empty-string-matches-anything shape', () => {
  assert.match(SOURCE, /check-auth@verifier\.port25\.com/);
  assert.doesNotMatch(SOURCE, /allowlist\.includes\(to\)\s*\|\|\s*true/, 'the allowlist check must never be short-circuited to always pass');
});

test('backfill-dmarc-reports route is also registered after router.use(requireWorkerSecret), and defaults to dry-run', () => {
  const gateIdx = SOURCE.indexOf('router.use(requireWorkerSecret)');
  const routeIdx = SOURCE.indexOf("router.post('/diagnostics/backfill-dmarc-reports'");
  assert.ok(routeIdx !== -1, 'expected the backfill-dmarc-reports route to exist');
  assert.ok(routeIdx > gateIdx, 'the route must be registered after the worker-secret gate, not before it');
  const block = SOURCE.slice(routeIdx, routeIdx + 800);
  assert.match(block, /dryRun\s*&&\s*req\.body\.dryRun\s*===\s*false\s*\?\s*false\s*:\s*true|req\.body\.dryRun === false \? false : true/, 'expected dryRun to default to true unless explicitly set false');
});
