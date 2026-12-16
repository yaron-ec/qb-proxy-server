/* eslint-disable no-undef */
'use strict';

/**
 * googleMapsClient.test.js — lib/googleMapsClient.js#normalizeAddress's ZIP
 * handling.
 *
 * Root cause investigated (December 2026, "Restore Google Maps Directions
 * in My Day" request's own "why are valid addresses flagged for review"
 * sub-requirement): routes/routing.js's 3 lead-geocoding call sites
 * (/daily-schedule, /backfill-geocodes, /reconcile-addresses) and
 * lib/addressPipeline.js's call site all had a lead's own `zip` column
 * available in the same SQL query, but normalizeAddress() had no parameter
 * to accept it at all — it only ever extracted a ZIP by regex-matching
 * digits already embedded in the raw address TEXT. A typical CRM address
 * ("123 Main St", city/state/zip stored in their own separate columns) has
 * no ZIP embedded in that text, so Google's Geocoding API was routinely
 * queried with no ZIP at all, plausibly increasing ambiguous/partial-match
 * results for common street names.
 *
 * Fix: a new, optional 4th parameter — a known-good ZIP the caller already
 * has — used ONLY as a fallback when the address text itself didn't already
 * contain one (an embedded ZIP is trusted first, since it's part of the
 * address record as typed).
 */

const test = require('node:test');
const assert = require('node:assert');
const { normalizeAddress } = require('../lib/googleMapsClient');

test('normalizeAddress: appends a caller-supplied zip when none is embedded in the address text', () => {
  const result = normalizeAddress('123 Main St', 'Los Angeles', 'CA', '90012');
  assert.strictEqual(result, '123 Main St, Los Angeles, CA 90012');
});

test('normalizeAddress: a zip already embedded in the raw address text wins over a different caller-supplied zip', () => {
  const result = normalizeAddress('123 Main St, Los Angeles, CA 90001', '', '', '90012');
  assert.strictEqual(result, '123 Main St, Los Angeles, CA 90001');
});

test('normalizeAddress: omitting the zip parameter entirely is unchanged (no regression for existing callers)', () => {
  const result = normalizeAddress('123 Main St', 'Los Angeles', 'CA');
  assert.strictEqual(result, '123 Main St, Los Angeles, CA');
});

test('normalizeAddress: an invalid/malformed caller-supplied zip is ignored, not appended', () => {
  const result = normalizeAddress('123 Main St', 'Los Angeles', 'CA', 'not-a-zip');
  assert.strictEqual(result, '123 Main St, Los Angeles, CA');
});

test('normalizeAddress: accepts a ZIP+4 caller-supplied value', () => {
  const result = normalizeAddress('123 Main St', 'Los Angeles', 'CA', '90012-3456');
  assert.strictEqual(result, '123 Main St, Los Angeles, CA 90012-3456');
});

test('normalizeAddress: a blank/null caller-supplied zip is a safe no-op', () => {
  assert.strictEqual(normalizeAddress('123 Main St', 'Los Angeles', 'CA', ''), '123 Main St, Los Angeles, CA');
  assert.strictEqual(normalizeAddress('123 Main St', 'Los Angeles', 'CA', null), '123 Main St, Los Angeles, CA');
});

test('normalizeAddress: still normalizes the street suffix and state with a zip supplied', () => {
  const result = normalizeAddress('14572 Fountain Brook, Lane', 'Corona', 'California', '92880');
  assert.strictEqual(result, '14572 Fountain Brook Ln, Corona, CA 92880');
});
