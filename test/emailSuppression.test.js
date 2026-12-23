/* eslint-disable no-undef */
'use strict';

/**
 * emailSuppression.test.js — pure unit coverage for
 * lib/emailSuppression.js#classifyBounceReason and #normalizeEmail. No
 * database access.
 */
const test = require('node:test');
const assert = require('node:assert');
const { classifyBounceReason, normalizeEmail, emailDomain, isKnownInvalidDomain, KNOWN_INVALID_DOMAINS } = require('../lib/emailSuppression');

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

test('emailDomain: extracts the exact domain, case-insensitively', () => {
  assert.strictEqual(emailDomain('noemail_123@HubSpot.Local'), 'hubspot.local');
  assert.strictEqual(emailDomain('  foo@example.com '), 'example.com');
  assert.strictEqual(emailDomain('not-an-email'), '');
  assert.strictEqual(emailDomain(null), '');
});

test('isKnownInvalidDomain: true for the confirmed production synthetic placeholder domain', () => {
  assert.strictEqual(isKnownInvalidDomain('noemail_37622817355@hubspot.local'), true);
  assert.strictEqual(isKnownInvalidDomain('NOEMAIL_999@HUBSPOT.LOCAL'), true);
});

test('isKnownInvalidDomain: false for any real customer domain', () => {
  assert.strictEqual(isKnownInvalidDomain('cerillo8378@gmail.com'), false);
  assert.strictEqual(isKnownInvalidDomain('someone@ecconstructiongroup.com'), false);
  assert.strictEqual(isKnownInvalidDomain(''), false);
  assert.strictEqual(isKnownInvalidDomain(null), false);
});

test('KNOWN_INVALID_DOMAINS: a short, explicit, extensible list — never a broad heuristic', () => {
  assert.ok(KNOWN_INVALID_DOMAINS.has('hubspot.local'));
  // Never accidentally broad enough to reject a real top-level domain.
  assert.strictEqual(KNOWN_INVALID_DOMAINS.has('com'), false);
  assert.strictEqual(KNOWN_INVALID_DOMAINS.has('local'), false);
});

// Company-wide deliverability audit (December 2026): the Dec 14–17 bounces
// showed reserved, misspelled and non-existent domains still being sent to.
const { structuralInvalidReason, domainHasNoMailServer } = require('../lib/emailSuppression');

test('structuralInvalidReason: placeholder, malformed, reserved and misspelled addresses are never sendable', () => {
  assert.strictEqual(structuralInvalidReason('noemail_1@hubspot.local').reason, 'synthetic_placeholder_domain');
  for (const bad of ['no-at-sign.com', 'two@@x.com', 'a b@gmail.com', 'x@nodot', 'x@-bad.com', 'x@gmail..com']) {
    assert.strictEqual(structuralInvalidReason(bad).reason, 'invalid_syntax', bad);
  }
  for (const r of ['a@printer.local', 'a@host.test', 'a@x.invalid', 'a@example.com', 'a@box.localhost', 'a@corp.internal']) {
    assert.strictEqual(structuralInvalidReason(r).reason, 'reserved_domain', r);
  }
  const typo = structuralInvalidReason('someone@icoud.com');
  assert.strictEqual(typo.reason, 'typo_domain');
  assert.match(typo.detail, /probably "icloud\.com"/);
});

test('structuralInvalidReason: real customer and company addresses pass; empty input is not "invalid"', () => {
  for (const ok of ['someone@ecconstructiongroup.com', 'First.Last+tag@Sub.Example-Co.co.uk', 'a@icloud.com', 'x@smallbusiness-co.com']) {
    assert.strictEqual(structuralInvalidReason(ok), null, ok);
  }
  assert.strictEqual(structuralInvalidReason(''), null);
  assert.strictEqual(structuralInvalidReason(null), null);
});

function resolver(answers) {
  const calls = [];
  const fn = (type) => async (d) => { calls.push(`${type}:${d}`); const a = answers[`${type}:${d}`]; if (a instanceof Error) throw a; return a || []; };
  return { calls, resolveMx: fn('MX'), resolve4: fn('A'), resolve6: fn('AAAA') };
}
const err = (code) => Object.assign(new Error(code), { code });

test('domainHasNoMailServer: a non-existent domain (NXDOMAIN, confirmed twice) is dead', async () => {
  const r = resolver({ 'MX:no-such-domain-example.com': err('ENOTFOUND') });
  assert.strictEqual(await domainHasNoMailServer('no-such-domain-example.com', { resolver: r, now: 1 }), true);
  assert.deepStrictEqual(r.calls, ['MX:no-such-domain-example.com', 'MX:no-such-domain-example.com']);
});

test('domainHasNoMailServer: MX present, or A fallback present, is alive', async () => {
  assert.strictEqual(await domainHasNoMailServer('mx-ok.com', { resolver: resolver({ 'MX:mx-ok.com': [{ exchange: 'mx', priority: 1 }] }), now: 2 }), false);
  assert.strictEqual(await domainHasNoMailServer('a-only.com', { resolver: resolver({ 'MX:a-only.com': err('ENODATA'), 'A:a-only.com': ['1.2.3.4'] }), now: 3 }), false);
  assert.strictEqual(await domainHasNoMailServer('nothing.com', { resolver: resolver({ 'MX:nothing.com': err('ENODATA'), 'A:nothing.com': err('ENODATA'), 'AAAA:nothing.com': err('ENODATA') }), now: 4 }), true);
});

test('domainHasNoMailServer: timeouts and server failures fail OPEN; big providers and our own domain are never looked up', async () => {
  assert.strictEqual(await domainHasNoMailServer('slow.com', { resolver: resolver({ 'MX:slow.com': err('ETIMEOUT') }), now: 5 }), false);
  assert.strictEqual(await domainHasNoMailServer('servfail.com', { resolver: resolver({ 'MX:servfail.com': err('ESERVFAIL') }), now: 6 }), false);
  // A first NXDOMAIN not confirmed by the second lookup is not dead.
  let n = 0;
  const flaky = { resolveMx: async () => { n += 1; if (n === 1) throw err('ENOTFOUND'); return [{ exchange: 'mx' }]; } };
  assert.strictEqual(await domainHasNoMailServer('flaky.com', { resolver: flaky, now: 7 }), false);
  const r = resolver({});
  assert.strictEqual(await domainHasNoMailServer('gmail.com', { resolver: r }), false);
  assert.strictEqual(await domainHasNoMailServer('ecconstructiongroup.com', { resolver: r }), false);
  assert.deepStrictEqual(r.calls, []);
});
