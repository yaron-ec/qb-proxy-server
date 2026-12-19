/* eslint-disable no-undef */
'use strict';

/**
 * manualNoteClassifier.test.js — pure unit tests for the one-time
 * historical backfill classifier (scripts/backfillManualNoteFlag.js's own
 * dependency). This does NOT test the live Closing Reason resolution
 * (lib/leadsExport.js#getLatestManualNoteBatch, which only ever reads the
 * already-written `is_manual_entry` column and never re-classifies
 * anything) — that is covered by test/integration/leadsExport.int.test.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const { isLikelyManualNote } = require('../lib/manualNoteClassifier');

// ── Known automated shapes — every one of these must be excluded ─────────

test('excludes "Lead marked <status>" transitions even when author is a real staff email', () => {
  assert.strictEqual(isLikelyManualNote({
    author: 'yaron@ecconstructiongroup.com',
    content: 'Lead marked Lost: future reminders and follow-ups stopped.',
  }), false);
});

test('excludes SMS consent notes even when author is a real staff email (the exact reported production symptom)', () => {
  assert.strictEqual(isLikelyManualNote({
    author: 'maria@ecconstructiongroup.com',
    content: 'SMS consent confirmed for appointment confirmations/reminders (source: phone call — Philippines intake representative).',
  }), false);
  assert.strictEqual(isLikelyManualNote({
    author: 'yaron@ecconstructiongroup.com',
    content: 'SMS consent revoked by yaron@ecconstructiongroup.com via Lead Detail.',
  }), false);
});

test('excludes reminder-sent / SMS-reminder-skip notes', () => {
  assert.strictEqual(isLikelyManualNote({ author: 'System', content: 'REMINDER_SENT:12h' }), false);
  assert.strictEqual(isLikelyManualNote({ author: 'system', content: 'Reminder sent: appointment' }), false);
  assert.strictEqual(isLikelyManualNote({ author: 'system', content: 'Automated SMS reminder (2h) was not sent — no consent on file.' }), false);
});

test('excludes SignNow auto-notes regardless of author', () => {
  assert.strictEqual(isLikelyManualNote({ author: 'admin@ecconstructiongroup.com', content: '📄 SignNow contract created from template "Notice Of Completion" — pending (not sent). Document: Foo' }), false);
  assert.strictEqual(isLikelyManualNote({ author: 'SignNow (auto)', content: 'Contract signed by the customer.' }), false);
});

test('excludes estimate-followup lifecycle notes', () => {
  assert.strictEqual(isLikelyManualNote({ author: 'yaron@ecconstructiongroup.com', content: 'Estimate follow-up paused: manual_pause (by yaron@ecconstructiongroup.com).' }), false);
  assert.strictEqual(isLikelyManualNote({ author: 'system:gmail_reply_detected', content: 'Estimate follow-up automatically stopped — customer replied to a follow-up email (from x@y.com). No further automated follow-up emails will be sent.' }), false);
});

test('excludes website-intake / merge / QB-sync / audit-script notes', () => {
  assert.strictEqual(isLikelyManualNote({ author: 'Website', content: 'Interested in a kitchen remodel, please call me back.' }), false);
  assert.strictEqual(isLikelyManualNote({ author: 'system', content: '🔀 Merged lead John Doe (abc-123) into this lead. Moved: 4 activities.' }), false);
  assert.strictEqual(isLikelyManualNote({ author: 'QB Direct Sync', content: '📋 QB estimate #1234 ($9,500.00) synced from QuickBooks. Status: Pending.' }), false);
  assert.strictEqual(isLikelyManualNote({ author: 'remediation:status-casing-backfill:20261201000000', content: "Status casing corrected: 'Appointment Scheduled' -> 'Appointment scheduled' (lib/booking/bookingService.js casing fix backfill — no appointment, follow-up, or other field touched)." }), false);
});

test('excludes any "system:*" sentinel author regardless of content', () => {
  assert.strictEqual(isLikelyManualNote({ author: 'system:sold_welcome_email', content: 'Some unexpected future content shape' }), false);
  assert.strictEqual(isLikelyManualNote({ author: 'system:follow-up-appointment-sync', content: 'Anything at all' }), false);
});

// ── Genuine manual notes — must be included ──────────────────────────────

test('includes a genuine free-text note authored by a rep\'s real display name', () => {
  assert.strictEqual(isLikelyManualNote({
    author: 'Yaron Dahan',
    content: 'Customer said the project is on hold indefinitely, going with a different contractor.',
  }), true);
});

test('includes a genuine free-text note authored by a rep\'s real email too (e.g. the New Lead intake message field)', () => {
  assert.strictEqual(isLikelyManualNote({
    author: 'maria@ecconstructiongroup.com',
    content: 'Spoke with the customer directly — they are going with a competitor on price. Closing as Lost.',
  }), true);
});

test('never throws on null/undefined/empty author or content', () => {
  assert.strictEqual(isLikelyManualNote({ author: null, content: null }), true);
  assert.strictEqual(isLikelyManualNote({ author: undefined, content: undefined }), true);
  assert.strictEqual(isLikelyManualNote({ author: '', content: '' }), true);
});

test('content matching is prefix-based and case-sensitive — unrelated text containing similar words is never excluded', () => {
  assert.strictEqual(isLikelyManualNote({
    author: 'Yaron Dahan',
    content: 'The lead marked themselves as interested again after we followed up.',
  }), true, 'does not start with the exact "Lead marked " system prefix, so it must not be excluded');
});
