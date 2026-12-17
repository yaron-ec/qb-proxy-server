/* eslint-disable no-undef */
'use strict';

/**
 * emailServiceSuppressionFailOpen.test.js — proves lib/emailService.js's
 * suppression gate (1) still sends normally when the suppression CHECK
 * itself throws (fail-open, never block a legitimate send over an
 * infrastructure problem) AND (2) fires the staff alert
 * (lib/emailSuppressionAlerts.js#notifySuppressionCheckFailure) when that
 * happens — a broken check must never fail silently. No PostgreSQL, no
 * real Gmail, no network — db/gmailSender/emailSuppression/
 * emailSuppressionAlerts are all injected via require.cache.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
}
function clearModule(relPath) {
  delete require.cache[require.resolve(path.join(ROOT, relPath))];
}

function makeDbMock() {
  const claimState = {};
  return {
    ensureSchema: async () => {},
    query: async (sql, params) => {
      const s = String(sql);
      if (s.startsWith('INSERT INTO email_daily_send_counts')) return { rows: [] };
      if (s.startsWith('INSERT INTO email_send_claims')) {
        const key = params[0];
        if (claimState[key]) return { rows: [] };
        const id = 'claim-1';
        claimState[key] = { id, status: 'processing' };
        return { rows: [{ id, status: 'processing', gmail_message_id: null }] };
      }
      if (s.startsWith('SELECT id, status, gmail_message_id, last_error FROM email_send_claims')) {
        const key = params[0];
        const row = claimState[key];
        return { rows: row ? [{ id: row.id, status: row.status, gmail_message_id: null, last_error: null }] : [] };
      }
      if (s.startsWith("UPDATE email_send_claims SET status='sent'")) return { rows: [] };
      if (s.startsWith("UPDATE email_send_claims SET status='suppressed'")) return { rows: [] };
      return { rows: [] };
    },
  };
}

function makeGmailMock() {
  const calls = { send: 0 };
  return {
    calls,
    refreshAccessToken: async () => 'tok',
    sendEmail: async () => { calls.send++; return { id: 'msg-1', threadId: 'thread-1' }; },
    GmailCredentialsError: class GmailCredentialsError extends Error {},
  };
}

test('emailService.send(): fails open AND alerts staff when the suppression check itself throws', async () => {
  const dbMock = makeDbMock();
  const gmailMock = makeGmailMock();
  const alertCalls = [];

  stubModule('db/client.js', dbMock);
  stubModule('lib/gmailSender.js', gmailMock);
  stubModule('lib/emailSuppression.js', {
    isSuppressed: async () => { throw new Error('connection terminated unexpectedly'); },
  });
  stubModule('lib/emailSuppressionAlerts.js', {
    notifySuppressionCheckFailure: async (opts) => { alertCalls.push(opts); return { sent: true }; },
  });
  clearModule('lib/emailService.js');
  clearModule('lib/emailDailySendTracker.js');

  const emailService = require('../lib/emailService');
  const result = await emailService.send({
    to: 'customer@example.com',
    subject: 'Test',
    htmlBody: '<p>hi</p>',
    idempotencyKey: 'fail-open-test-1',
  });

  assert.strictEqual(result.ok, true, 'the send must still succeed (fail open)');
  assert.strictEqual(gmailMock.calls.send, 1, 'Gmail must actually be called — the broken check never blocks the send');

  // The alert is fired without awaiting (fire-and-forget) inside
  // emailService — give its microtask a tick to run before asserting.
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(alertCalls.length, 1, 'the staff alert must fire exactly once');
  assert.strictEqual(alertCalls[0].recipientEmail, 'customer@example.com');
  assert.ok(alertCalls[0].error.includes('connection terminated'));

  clearModule('db/client.js');
  clearModule('lib/gmailSender.js');
  clearModule('lib/emailSuppression.js');
  clearModule('lib/emailSuppressionAlerts.js');
  clearModule('lib/emailService.js');
  clearModule('lib/emailDailySendTracker.js');
});

test('emailService.send(): a HEALTHY suppression check never fires the alert and never calls it at all for a non-suppressed address', async () => {
  const dbMock = makeDbMock();
  const gmailMock = makeGmailMock();
  const alertCalls = [];
  let isSuppressedCalls = 0;

  stubModule('db/client.js', dbMock);
  stubModule('lib/gmailSender.js', gmailMock);
  stubModule('lib/emailSuppression.js', {
    isSuppressed: async () => { isSuppressedCalls++; return false; },
  });
  stubModule('lib/emailSuppressionAlerts.js', {
    notifySuppressionCheckFailure: async (opts) => { alertCalls.push(opts); return { sent: true }; },
  });
  clearModule('lib/emailService.js');
  clearModule('lib/emailDailySendTracker.js');

  const emailService = require('../lib/emailService');
  const result = await emailService.send({
    to: 'customer2@example.com',
    subject: 'Test',
    htmlBody: '<p>hi</p>',
    idempotencyKey: 'fail-open-test-2',
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(gmailMock.calls.send, 1);
  assert.strictEqual(isSuppressedCalls, 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual(alertCalls.length, 0, 'no alert over a healthy check');

  clearModule('db/client.js');
  clearModule('lib/gmailSender.js');
  clearModule('lib/emailSuppression.js');
  clearModule('lib/emailSuppressionAlerts.js');
  clearModule('lib/emailService.js');
  clearModule('lib/emailDailySendTracker.js');
});
