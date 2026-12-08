/* eslint-disable no-undef */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { classifyRegionByZip, REGION_LABELS } = require('../lib/emailCampaignRegion');

test('classifyRegionByZip: Southern California boundary (90000-93599)', () => {
  assert.strictEqual(classifyRegionByZip('90001'), 'southern_california');
  assert.strictEqual(classifyRegionByZip('93599'), 'southern_california');
  assert.strictEqual(classifyRegionByZip(90210), 'southern_california');
});

test('classifyRegionByZip: Northern California boundary (93600-96199)', () => {
  assert.strictEqual(classifyRegionByZip('93600'), 'northern_california');
  assert.strictEqual(classifyRegionByZip('96199'), 'northern_california');
  assert.strictEqual(classifyRegionByZip('94105'), 'northern_california');
});

test('classifyRegionByZip: outside the CA range, missing, or malformed is unknown, never guessed', () => {
  assert.strictEqual(classifyRegionByZip('89999'), 'unknown');
  assert.strictEqual(classifyRegionByZip('96200'), 'unknown');
  assert.strictEqual(classifyRegionByZip('10001'), 'unknown');
  assert.strictEqual(classifyRegionByZip(''), 'unknown');
  assert.strictEqual(classifyRegionByZip(null), 'unknown');
  assert.strictEqual(classifyRegionByZip(undefined), 'unknown');
  assert.strictEqual(classifyRegionByZip('abcde'), 'unknown');
});

test('classifyRegionByZip: tolerates a ZIP+4 or surrounding whitespace by reading the first 5 digits', () => {
  assert.strictEqual(classifyRegionByZip('90210-1234'), 'southern_california');
  assert.strictEqual(classifyRegionByZip('  94105  '), 'northern_california');
});

test('REGION_LABELS: has a human-readable label for every classifier output', () => {
  assert.strictEqual(REGION_LABELS.southern_california, 'Southern California');
  assert.strictEqual(REGION_LABELS.northern_california, 'Northern California');
  assert.ok(REGION_LABELS.unknown);
});
