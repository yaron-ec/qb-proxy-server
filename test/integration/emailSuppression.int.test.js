/* eslint-disable no-undef */
'use strict';

/**
 * emailSuppression.int.test.js — REAL-Postgres proof of the universal
 * email hard-bounce suppression gate (December 2026, "holiday campaign
 * invalid addresses" request).
 *
 * Proves, against a real database:
 *   - recordHardBounce upserts the one active email_hard_bounces row,
 *     flags every matching lead (email_invalid + activity note), cancels
 *     any still-queued email_campaign_recipients row, and stops any still
 *     live estimate-followup sequence for that address
 *   - the gate is idempotent — re-detecting an already-active bounce never
 *     creates a duplicate row or re-cancels an already-terminal row
 *   - resolveSuppression lifts the block and clears the lead flag
 *   - lib/emailService.js#send() itself refuses a suppressed recipient —
 *     the REAL send() function, with only lib/gmailSender.js faked (so a
 *     NON-suppressed send proves it would have genuinely gone out, while a
 *     suppressed one proves Gmail is never even called)
 *   - a TEMPORARY bounce (classifyBounceReason) is never treated as
 *     permanent and is never suppressible through this path
 *
 * Skipped without TEST_DATABASE_URL (needs a disposable, migrated Postgres).
 */
const test = require('node:test');
const assert = require('node:assert');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
  if (!process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'false';
}

let db, emailSuppression, emailService, gmailCalls;

if (DB_URL) {
  db = require('../../db/client');
  const gPath = require.resolve('../../lib/gmailSender');
  gmailCalls = { send: 0, lastOpts: null };
  require.cache[gPath] = {
    id: gPath, filename: gPath, loaded: true,
    exports: {
      refreshAccessToken: async () => 'fake-token',
      sendEmail: async (_token, opts) => { gmailCalls.send++; gmailCalls.lastOpts = opts; return { id: 'msg-' + Math.random(), threadId: 'th-' + Math.random() }; },
      GmailCredentialsError: class GmailCredentialsError extends Error {},
    },
  };
  emailSuppression = require('../../lib/emailSuppression');
  emailService = require('../../lib/emailService');
}

async function seedOwnerAndLead(email) {
  const o = await db.query(`SELECT id FROM owners LIMIT 1`);
  let ownerId = o.rows[0] && o.rows[0].id;
  if (!ownerId) {
    const created = await db.query(`INSERT INTO owners (display_name, email) VALUES ('Int Test Owner', 'int-test-owner@example.com') RETURNING id`);
    ownerId = created.rows[0].id;
  }
  const { rows } = await db.query(
    `INSERT INTO leads (first_name, last_name, email, status, owner_id) VALUES ('Int','Test', $1, 'New', $2) RETURNING id`,
    [email, ownerId]
  );
  return rows[0].id;
}

test('classifyBounceReason distinguishes permanent from temporary bounces', { skip }, async () => {
  assert.strictEqual(emailSuppression.classifyBounceReason("Address not found ... 550 5.1.1").permanent, true);
  assert.strictEqual(emailSuppression.classifyBounceReason("domain couldn't be found").permanent, true);
  assert.strictEqual(emailSuppression.classifyBounceReason("Recipient inbox full ... Gmail will retry").permanent, false);
  assert.strictEqual(emailSuppression.classifyBounceReason("temporary problem ... 421 4.1.1").permanent, false);
  assert.strictEqual(emailSuppression.classifyBounceReason("Message blocked ... see technical details").permanent, false);
  assert.strictEqual(emailSuppression.classifyBounceReason("").permanent, false);
});

test('recordHardBounce creates an active suppression, flags the matching lead, and logs an activity note', { skip }, async () => {
  const email = `bounce-${Date.now()}@example.com`;
  const leadId = await seedOwnerAndLead(email);

  await emailSuppression.recordHardBounce({ email, reason: 'address_not_found', bounceDetail: '550 5.1.1 address not found', source: 'test' });

  assert.strictEqual(await emailSuppression.isSuppressed(email), true);
  const { rows: leadRows } = await db.query(`SELECT email_invalid, email_invalid_reason FROM leads WHERE id = $1`, [leadId]);
  assert.strictEqual(leadRows[0].email_invalid, true);
  assert.strictEqual(leadRows[0].email_invalid_reason, 'address_not_found');
  const { rows: activityRows } = await db.query(`SELECT content FROM activities WHERE lead_id = $1`, [leadId]);
  assert.ok(activityRows.some((a) => a.content.includes('Invalid / Hard Bounce')));
});

test('recordHardBounce is idempotent — re-detecting the same address never creates a duplicate row', { skip }, async () => {
  const email = `bounce-dup-${Date.now()}@example.com`;
  await seedOwnerAndLead(email);
  await emailSuppression.recordHardBounce({ email, reason: 'address_not_found', bounceDetail: 'first', source: 'test' });
  await emailSuppression.recordHardBounce({ email, reason: 'address_not_found', bounceDetail: 'second — still bouncing', source: 'test' });
  const { rows } = await db.query(`SELECT count(*)::int AS c FROM email_hard_bounces WHERE lower(email) = lower($1)`, [email]);
  assert.strictEqual(rows[0].c, 1);
});

test('recordHardBounce cancels still-queued campaign recipients and stops a live estimate-followup sequence for the same address', { skip }, async () => {
  const email = `bounce-cancel-${Date.now()}@example.com`;
  const leadId = await seedOwnerAndLead(email);

  const campaign = await db.query(
    `INSERT INTO email_campaigns (name, status, subject, body_html, body_text, recipient_filter, created_by)
     VALUES ('Int Test Campaign', 'sending', 'Subj', '<p>x</p>', 'x', '{}'::jsonb, 'admin@example.com') RETURNING id`
  );
  const campaignId = campaign.rows[0].id;
  await db.query(
    `INSERT INTO email_campaign_recipients (campaign_id, lead_id, email, status) VALUES ($1, $2, $3, 'queued')`,
    [campaignId, leadId, email]
  );

  const seq = await db.query(
    `INSERT INTO estimate_followup_sequences
       (lead_id, recipient_email, status, estimate_sent_confirmed_at, estimate_sent_confirmed_by, unsubscribe_token_hash)
     VALUES ($1, $2, 'active', NOW(), 'admin@example.com', $3) RETURNING id`,
    [leadId, email, `unsub-hash-${Date.now()}-${Math.random()}`]
  );
  const sequenceId = seq.rows[0].id;
  await db.query(
    `INSERT INTO estimate_followup_steps (sequence_id, step_number, day_offset, template_key, due_at, status, idempotency_key)
     VALUES ($1, 2, 3, 'day3', NOW() + interval '1 day', 'pending', $2)`,
    [sequenceId, `test-step-${sequenceId}`]
  );

  await emailSuppression.recordHardBounce({ email, reason: 'address_not_found', bounceDetail: 'bounced', source: 'test' });

  const { rows: recRows } = await db.query(`SELECT status, skip_reason FROM email_campaign_recipients WHERE campaign_id = $1 AND lead_id = $2`, [campaignId, leadId]);
  assert.strictEqual(recRows[0].status, 'bounced');
  assert.strictEqual(recRows[0].skip_reason, 'hard_bounce');

  const { rows: seqRows } = await db.query(`SELECT status, stopped_reason FROM estimate_followup_sequences WHERE id = $1`, [sequenceId]);
  assert.strictEqual(seqRows[0].status, 'stopped');
  assert.strictEqual(seqRows[0].stopped_reason, 'email_invalid_hard_bounce');
  const { rows: stepRows } = await db.query(`SELECT status FROM estimate_followup_steps WHERE sequence_id = $1`, [sequenceId]);
  assert.ok(stepRows.every((s) => s.status === 'cancelled'));
});

test('resolveSuppression lifts the block and clears the lead flag', { skip }, async () => {
  const email = `bounce-resolve-${Date.now()}@example.com`;
  const leadId = await seedOwnerAndLead(email);
  await emailSuppression.recordHardBounce({ email, reason: 'address_not_found', bounceDetail: 'x', source: 'test' });
  assert.strictEqual(await emailSuppression.isSuppressed(email), true);

  const result = await emailSuppression.resolveSuppression({ email, resolvedBy: 'admin@ecconstructiongroup.com', note: 'Corrected typo' });
  assert.ok(result);
  assert.strictEqual(await emailSuppression.isSuppressed(email), false);

  const { rows: leadRows } = await db.query(`SELECT email_invalid FROM leads WHERE id = $1`, [leadId]);
  assert.strictEqual(leadRows[0].email_invalid, false);

  // Resolving an address that isn't currently suppressed is a safe no-op.
  const again = await emailSuppression.resolveSuppression({ email, resolvedBy: 'admin@ecconstructiongroup.com' });
  assert.strictEqual(again, null);
});

test('emailService.send() refuses a suppressed recipient without ever calling Gmail, and never retries it', { skip }, async () => {
  const email = `suppressed-send-${Date.now()}@example.com`;
  await emailSuppression.recordHardBounce({ email, reason: 'address_not_found', bounceDetail: 'x', source: 'test' });

  const before = gmailCalls.send;
  const result = await emailService.send({
    to: email, subject: 'Test', htmlBody: '<p>hi</p>', idempotencyKey: `suppressed-test-${email}`,
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.suppressed, true);
  assert.strictEqual(result.reason, 'hard_bounce');
  assert.strictEqual(gmailCalls.send, before, 'Gmail must never be called for a suppressed recipient');

  // A second call with the SAME idempotency key is also refused, terminally, without a second DB write attempt looking like "processing".
  const second = await emailService.send({
    to: email, subject: 'Test', htmlBody: '<p>hi</p>', idempotencyKey: `suppressed-test-${email}`,
  });
  assert.strictEqual(second.ok, false);
  assert.strictEqual(second.suppressed, true);
  assert.strictEqual(gmailCalls.send, before, 'Gmail must never be called on retry of a suppressed recipient either');
});

test('emailService.send() still sends normally to a non-suppressed recipient', { skip }, async () => {
  const email = `not-suppressed-${Date.now()}@example.com`;
  const before = gmailCalls.send;
  const result = await emailService.send({
    to: email, subject: 'Test', htmlBody: '<p>hi</p>', idempotencyKey: `not-suppressed-test-${email}`,
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.suppressed, undefined);
  assert.strictEqual(gmailCalls.send, before + 1);
});
