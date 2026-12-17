/* eslint-disable no-undef */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://unused:unused@localhost:5432/unused';
process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'unit-test-secret-unit-test-secret-0123';

const path = require('path');
const ROOT = path.join(__dirname, '..');

function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
}

// Stub db/client and gmailSender so requiring the module under test (and
// its transitive estimateFollowupReplyDetection require, just for MAILBOX)
// never attempts a real connection or token refresh in this pure test.
stubModule('db/client', { query: async () => ({ rows: [] }) });
stubModule('lib/gmailSender', {
  refreshAccessToken: async () => 'fake-token',
  GmailCredentialsError: class GmailCredentialsError extends Error {},
});

const bounceDetection = require('../lib/emailBounceDetection');

test('looksLikeBounce: recognizes mailer-daemon/postmaster From addresses', () => {
  assert.strictEqual(bounceDetection.looksLikeBounce({ from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: 'anything' }), true);
  assert.strictEqual(bounceDetection.looksLikeBounce({ from: 'postmaster@example.com', subject: 'anything' }), true);
});

test('looksLikeBounce: recognizes the real production subject lines', () => {
  assert.strictEqual(bounceDetection.looksLikeBounce({ from: 'someone@else.com', subject: 'Delivery Status Notification (Failure)' }), true);
  assert.strictEqual(bounceDetection.looksLikeBounce({ from: 'someone@else.com', subject: 'Undelivered Mail Returned to Sender' }), true);
});

test('looksLikeBounce: an ordinary message is never a false positive', () => {
  assert.strictEqual(bounceDetection.looksLikeBounce({ from: 'customer@example.com', subject: 'Re: your estimate' }), false);
});

test('extractFailedRecipient: the exact real Gmail "address not found" phrasing', () => {
  const snippet = "Address not found Your message wasn't delivered to noemail_37622817355@hubspot.local because the domain hubspot.local couldn't be found. Check for typos or unnecessary spaces and try again.";
  assert.strictEqual(bounceDetection.extractFailedRecipient(snippet), 'noemail_37622817355@hubspot.local');
});

test('extractFailedRecipient: a different real-world bounce wording falls back to the generic email-shaped match', () => {
  const snippet = 'The following message to <bad.address@example.com> was undeliverable. The reason for the problem: 5.1.1 unknown user.';
  assert.strictEqual(bounceDetection.extractFailedRecipient(snippet), 'bad.address@example.com');
});

test('extractFailedRecipient: never guesses — returns null for text with no email address at all', () => {
  assert.strictEqual(bounceDetection.extractFailedRecipient('This message could not be delivered for an unspecified reason.'), null);
  assert.strictEqual(bounceDetection.extractFailedRecipient(''), null);
  assert.strictEqual(bounceDetection.extractFailedRecipient(null), null);
});

test('computeStatus: healthy/degraded/unhealthy matches the exact same thresholds as reply detection', () => {
  assert.strictEqual(bounceDetection.computeStatus(null), 'unhealthy');
  assert.strictEqual(bounceDetection.computeStatus({ last_success_at: new Date().toISOString(), consecutive_failures: 0 }), 'healthy');
  assert.strictEqual(bounceDetection.computeStatus({ last_success_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), consecutive_failures: 0 }), 'degraded');
  assert.strictEqual(bounceDetection.computeStatus({ last_success_at: new Date().toISOString(), consecutive_failures: 5 }), 'unhealthy');
});

test('bounceDetectionEnabled: enabled by default, respects the explicit opt-out', () => {
  const prev = process.env.EMAIL_BOUNCE_DETECTION_DISABLED;
  try {
    delete process.env.EMAIL_BOUNCE_DETECTION_DISABLED;
    assert.strictEqual(bounceDetection.bounceDetectionEnabled(), true);
    process.env.EMAIL_BOUNCE_DETECTION_DISABLED = 'true';
    assert.strictEqual(bounceDetection.bounceDetectionEnabled(), false);
  } finally {
    if (prev === undefined) delete process.env.EMAIL_BOUNCE_DETECTION_DISABLED;
    else process.env.EMAIL_BOUNCE_DETECTION_DISABLED = prev;
  }
});
