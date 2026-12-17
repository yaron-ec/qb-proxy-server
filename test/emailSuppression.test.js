/* eslint-disable no-undef */
'use strict';

/**
 * emailSuppression.test.js — pure unit coverage for
 * lib/emailSuppression.js#classifyBounceReason and #normalizeEmail. No
 * database access.
 */
const test = require('node:test');
const assert = require('node:assert');
const { classifyBounceReason, normalizeEmail } = require('../lib/emailSuppression');

test('normalizeEmail trims and lowercases', () => {
  assert.strictEqual(normalizeEmail('  Foo@Example.COM '), 'foo@example.com');
  assert.strictEqual(normalizeEmail(null), '');
  assert.strictEqual(normalizeEmail(undefined), '');
});

test('classifyBounceReason: real permanent bounces from the Dec 14 2026 holiday campaign', () => {
  const cases = [
    "Address not found Your message wasn't delivered to cerillo8378@gmail.com because the address couldn't be found, or is unable to receive mail. The response from the remote server was: 550 5.1.1",
    "Address not found Your message wasn't delivered to email@khleabinets.com because the domain khleabinets.com couldn't be found.",
    "Address not found Your message wasn't delivered to noemailno998@gmail.com because the address couldn't be found, or is unable to receive mail.",
  ];
  for (const c of cases) {
    const result = classifyBounceReason(c);
    assert.strictEqual(result.permanent, true, c);
    assert.ok(result.reason, c);
  }
});

test('classifyBounceReason: temporary delay bounces are never permanent', () => {
  const cases = [
    "There was a temporary problem delivering your message to ana.b.samayoa111@gmail.com. Gmail will retry for 45 more hours.",
    "Recipient inbox full Your message couldn't be delivered to mmm@gmail.com. Their inbox is full, or it's getting too much mail right now.",
  ];
  for (const c of cases) {
    assert.strictEqual(classifyBounceReason(c).permanent, false, c);
  }
});

test('classifyBounceReason: a content-filter "message blocked" rejection is NOT treated as an invalid address', () => {
  const result = classifyBounceReason(
    "Message blocked Your message to jcapie@allprobiz.com has been blocked. See technical details below for more information."
  );
  assert.strictEqual(result.permanent, false);
});

test('classifyBounceReason: a bare 5xx SMTP code with no recognized phrase is still classified permanent', () => {
  assert.strictEqual(classifyBounceReason('The response from the remote server was: 552 1.2.3 rejected').permanent, true);
});

test('classifyBounceReason: a bare 4xx SMTP code is never permanent', () => {
  assert.strictEqual(classifyBounceReason('The response from the remote server was: 421 4.1.1 try later').permanent, false);
});

test('classifyBounceReason: blank/missing input is never permanent', () => {
  assert.strictEqual(classifyBounceReason('').permanent, false);
  assert.strictEqual(classifyBounceReason(null).permanent, false);
  assert.strictEqual(classifyBounceReason(undefined).permanent, false);
});
