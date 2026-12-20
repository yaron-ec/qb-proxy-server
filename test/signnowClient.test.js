/* eslint-disable no-undef */
/**
 * signnowClient.test.js — regression coverage for two real production bugs
 * found during the Notice of Completion end-to-end verification (December
 * 2026):
 *
 *   1. getUserInfo()'s raw SignNow /user response has NO top-level `email`
 *      field at all — only `primary_email` and `emails: [...]` — confirmed
 *      live against the real account. Every caller (`fromEmail` for
 *      sendInvite, the company-signer suggestion, the templates-diag route)
 *      read `.email`, which was always null, so sending a document for
 *      signature always failed with "Could not determine the SignNow
 *      account email to send from."
 *   2. prefillTexts() validates its WHOLE batch atomically — one field
 *      failing its own validator (a SignNow "Date"-labeled text field
 *      rejecting a non-MM/DD/YYYY value) 400s the entire call, silently
 *      losing every other field's prefill too (confirmed live: 0/5 fields
 *      prefilled because exactly one date field failed validation).
 *
 * Pure unit coverage — SIGNNOW_API_KEY/SIGNNOW_API_BASE are set before the
 * module loads so getAccessToken()/getEffectiveApiBase() never make a real
 * network call; global.fetch is mocked for every HTTP call this module
 * makes.
 *
 * Run with: node --test test/signnowClient.test.js
 */
'use strict';

process.env.SIGNNOW_API_KEY = 'test-api-key';
process.env.SIGNNOW_API_BASE = 'https://api.signnow.com';

const test = require('node:test');
const assert = require('node:assert/strict');
const signnowClient = require('../lib/signnowClient');

function fakeRes(status, bodyObj, bodyText) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => bodyObj,
    text: async () => (bodyText !== undefined ? bodyText : JSON.stringify(bodyObj || {})),
  };
}

test('getUserInfo: normalizes .email from primary_email when the raw response has no top-level email (the real production shape)', async (t) => {
  const origFetch = global.fetch;
  global.fetch = async () => fakeRes(200, {
    id: 'u1',
    first_name: 'Yaron',
    last_name: 'Drilevich',
    primary_email: 'yaron@ecconstructiongroup.com',
    emails: ['yaron@ecconstructiongroup.com'],
    // deliberately no `.email` field — matches the real live /user payload
  });
  t.after(() => { global.fetch = origFetch; });

  const info = await signnowClient.getUserInfo();
  assert.equal(info.email, 'yaron@ecconstructiongroup.com');
  assert.equal(info.full_name, 'Yaron Drilevich');
  // raw fields are preserved, never dropped
  assert.equal(info.primary_email, 'yaron@ecconstructiongroup.com');
  assert.deepEqual(info.emails, ['yaron@ecconstructiongroup.com']);
});

test('getUserInfo: falls back to emails[0] when primary_email is absent', async (t) => {
  const origFetch = global.fetch;
  global.fetch = async () => fakeRes(200, { emails: ['a@b.com', 'c@d.com'] });
  t.after(() => { global.fetch = origFetch; });

  const info = await signnowClient.getUserInfo();
  assert.equal(info.email, 'a@b.com');
});

test('getUserInfo: a raw .email field, if SignNow ever adds one, still wins when primary_email/emails are absent', async (t) => {
  const origFetch = global.fetch;
  global.fetch = async () => fakeRes(200, { email: 'direct@example.com' });
  t.after(() => { global.fetch = origFetch; });

  const info = await signnowClient.getUserInfo();
  assert.equal(info.email, 'direct@example.com');
});

test('getUserInfo: no email anywhere resolves to null, never throws', async (t) => {
  const origFetch = global.fetch;
  global.fetch = async () => fakeRes(200, { id: 'u1' });
  t.after(() => { global.fetch = origFetch; });

  const info = await signnowClient.getUserInfo();
  assert.equal(info.email, null);
  assert.equal(info.full_name, null);
});

test('prefillTexts: a full successful batch reports every field applied, nothing rejected', async (t) => {
  const origFetch = global.fetch;
  let capturedBody = null;
  global.fetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    return fakeRes(204, null, '');
  };
  t.after(() => { global.fetch = origFetch; });

  const result = await signnowClient.prefillTexts('doc1', [
    { field_name: 'Full Name 2', prefilled_text: 'Deena Novak' },
    { field_name: 'Text Field 2', prefilled_text: '123 Main St' },
  ]);
  assert.deepEqual(result, { ok: true, appliedCount: 2, rejectedFields: [] });
  assert.equal(capturedBody.fields.length, 2);
});

test('prefillTexts: one field failing its own validator (the real "Date and Time 1" shape) no longer zeroes out the other fields — it retries without the bad one', async (t) => {
  const origFetch = global.fetch;
  let callCount = 0;
  let secondBody = null;
  global.fetch = async (url, init) => {
    callCount++;
    if (callCount === 1) {
      return fakeRes(400, null, JSON.stringify({
        errors: [{ code: 19036002, message: 'Field Date and Time 1 validation failed.' }],
      }));
    }
    secondBody = JSON.parse(init.body);
    return fakeRes(204, null, '');
  };
  t.after(() => { global.fetch = origFetch; });

  const result = await signnowClient.prefillTexts('doc1', [
    { field_name: 'Full Name 2', prefilled_text: 'Deena Novak' },
    { field_name: 'Text Field 2', prefilled_text: '123 Main St' },
    { field_name: 'Date and Time 1', prefilled_text: '2026-12-20' },
    { field_name: 'Text Field 3', prefilled_text: 'Test job' },
    { field_name: 'Full Name 1', prefilled_text: 'Deena Novak' },
  ]);
  assert.equal(callCount, 2, 'retried exactly once with the remainder');
  assert.equal(result.appliedCount, 4);
  assert.deepEqual(result.rejectedFields, ['Date and Time 1']);
  assert.equal(secondBody.fields.length, 4, 'the retry excluded only the rejected field');
  assert.ok(!secondBody.fields.some((f) => f.field_name === 'Date and Time 1'));
});

test('prefillTexts: every field rejected throws (no field applied), carrying the rejected names', async (t) => {
  const origFetch = global.fetch;
  global.fetch = async () => fakeRes(400, null, JSON.stringify({
    errors: [{ message: 'Field Only Field validation failed.' }],
  }));
  t.after(() => { global.fetch = origFetch; });

  await assert.rejects(
    () => signnowClient.prefillTexts('doc1', [{ field_name: 'Only Field', prefilled_text: 'x' }]),
    (e) => {
      assert.deepEqual(e.rejectedFields, ['Only Field']);
      return true;
    }
  );
});

test('prefillTexts: a 400 whose body does not match the known "Field X validation failed" shape is rethrown unchanged, never silently swallowed', async (t) => {
  const origFetch = global.fetch;
  global.fetch = async () => fakeRes(400, null, 'Some unrelated bad request');
  t.after(() => { global.fetch = origFetch; });

  await assert.rejects(
    () => signnowClient.prefillTexts('doc1', [{ field_name: 'A', prefilled_text: 'x' }]),
    /prefill-texts failed 400/
  );
});

test('prefillTexts: a non-400 failure (e.g. 500) is never retried or reinterpreted — rethrown as-is', async (t) => {
  const origFetch = global.fetch;
  let callCount = 0;
  global.fetch = async () => { callCount++; return fakeRes(500, null, 'server error'); };
  t.after(() => { global.fetch = origFetch; });

  await assert.rejects(() => signnowClient.prefillTexts('doc1', [{ field_name: 'A', prefilled_text: 'x' }]));
  assert.equal(callCount, 1, 'never retried a 500');
});

test('sendInvite: never sends a custom subject/message — this account\'s plan rejects it with "Upgrade your subscription plan to personalize invite subject and message" (confirmed live)', async (t) => {
  const origFetch = global.fetch;
  let capturedBody = null;
  global.fetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    return fakeRes(200, { id: 'invite1', result: true });
  };
  t.after(() => { global.fetch = origFetch; });

  await signnowClient.sendInvite('doc1', [{ email: 'customer@example.com', name: 'Customer Name', role: 'Customer' }], 'yaron@ecconstructiongroup.com');
  assert.equal(capturedBody.from, 'yaron@ecconstructiongroup.com');
  assert.ok(!('subject' in capturedBody), 'no subject field — this plan tier rejects it outright');
  assert.ok(!('message' in capturedBody), 'no message field — this plan tier rejects it outright');
  assert.equal(capturedBody.to[0].email, 'customer@example.com');
});

test('getDocumentFields: surfaces dateLabel=true for a SignNow "Date"-labeled text field, false for an ordinary text field', async (t) => {
  const origFetch = global.fetch;
  global.fetch = async () => fakeRes(200, {
    fields: [
      { id: 'f1', type: 'text', json_attributes: { name: 'Date and Time 1', label: 'Date' } },
      { id: 'f2', type: 'text', json_attributes: { name: 'Text Field 2' } },
    ],
    roles: [],
  });
  t.after(() => { global.fetch = origFetch; });

  const { fields } = await signnowClient.getDocumentFields('doc1');
  const dateField = fields.find((f) => f.name === 'Date and Time 1');
  const plainField = fields.find((f) => f.name === 'Text Field 2');
  assert.equal(dateField.dateLabel, true);
  assert.equal(plainField.dateLabel, false);
});
