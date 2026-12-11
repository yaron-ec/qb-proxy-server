/* eslint-disable no-undef */
'use strict';

/**
 * estimateFollowupAutomaticDetection.int.test.js — REAL-Postgres proof of
 * the "REQUIRED CHANGE: Fully Automatic Estimate Detection and Customer
 * Reply Tracking" work:
 *
 *   - lib/estimateSentDetection.js's classifier wired into
 *     lib/estimateFollowupEngine.js#runAutoEnrollmentScan (real DB rows,
 *     not just the pure-unit classifier tests)
 *   - lib/estimateFollowupReplyDetection.js's Gmail history.list poll:
 *     checkpoint bootstrap, thread-id correlation, From-address fallback,
 *     ambiguous-match logging, bounce/autoresponder/self-loop filtering,
 *     idempotency on a redelivered history entry, and the pause + activity
 *     + notify side effects a genuine new reply triggers
 *   - the fail-closed reply-monitoring gate in
 *     lib/estimateFollowupEngine.js#processEstimateFollowups — holds every
 *     due step, for every sequence, whenever monitoring is disabled or
 *     unhealthy, and lets sends proceed once it's healthy
 *   - the new admin HTTP surface (automation-status, ambiguous-replies,
 *     resolve) and the per-lead GET's new replyMonitoring block
 *
 * Only the Gmail HTTP transport (global fetch) and lib/gmailSender's token
 * refresh are faked — everything else (DB correlation queries, the
 * checkpoint state machine, the engine's auto-enrollment/send-gate logic,
 * HTTP role scoping) runs for real against a disposable, migrated Postgres
 * instance. Skipped without TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;
const ROOT = path.join(__dirname, '..', '..');

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
  if (!process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'false';
  process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'int-test-secret-int-test-secret-0123456789';
  process.env.PROXY_SECRET = process.env.PROXY_SECRET || 'int-test-proxy-secret';
}

const MAILBOX = process.env.GMAIL_FROM_ADDRESS || 'owner@example.com';
const RUN = `efad${Date.now().toString(36)}`;

function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
}

let db, engine, replyDetection, activationCutoff, ownerA, server, base;
let companySettingsRestore = null;
let companySettingsIdToCleanUp = null;
const sentEmails = [];

// ── Gmail HTTP fake ─────────────────────────────────────────────────────
// Keyed by the exact shapes lib/estimateFollowupReplyDetection.js requests:
// GET .../profile, GET .../history?startHistoryId=..., GET .../messages/:id
let fakeGmailState = null;
function resetFakeGmail({ profileHistoryId = '100', historyPages = [], messages = {} } = {}) {
  fakeGmailState = { profileHistoryId, historyPages: historyPages.slice(), messages: { ...messages } };
}
function installFakeFetch() {
  const realFetch = global.fetch;
  global.fetch = async (url, ...rest) => {
    const u = new URL(String(url));
    if (u.hostname !== 'gmail.googleapis.com') return realFetch(url, ...rest);
    if (u.pathname.endsWith('/profile')) {
      return jsonRes({ historyId: fakeGmailState.profileHistoryId });
    }
    if (u.pathname.endsWith('/history')) {
      const page = fakeGmailState.historyPages.shift() || { history: [], historyId: fakeGmailState.profileHistoryId };
      return jsonRes(page);
    }
    const msgMatch = u.pathname.match(/\/messages\/([^/]+)$/);
    if (msgMatch) {
      const msg = fakeGmailState.messages[msgMatch[1]];
      if (!msg) return jsonRes({}, 404);
      return jsonRes(msg);
    }
    return jsonRes({}, 404);
  };
}
function jsonRes(body, status = 200) {
  return { ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}
function gmailMessage({ id, threadId, from, subject = 'Re: your estimate', date = new Date().toISOString(), autoSubmitted, precedence }) {
  const headers = [
    { name: 'From', value: from }, { name: 'Subject', value: subject }, { name: 'Date', value: date },
  ];
  if (autoSubmitted) headers.push({ name: 'Auto-Submitted', value: autoSubmitted });
  if (precedence) headers.push({ name: 'Precedence', value: precedence });
  return { id, threadId, payload: { headers } };
}

async function makeLead({ email, ownerId } = {}) {
  const r = await db.query(
    `INSERT INTO leads (first_name, last_name, owner_id, status, phone, email, created_at)
     VALUES ('Jane', $1, $2, 'Appointment scheduled', $3, $4, '2099-01-01') RETURNING id`,
    [RUN, ownerId !== undefined ? ownerId : ownerA, `310${Math.floor(1000000 + Math.random() * 8999999)}`, email]
  );
  return r.rows[0].id;
}

async function makeEstimate(leadId, { status = 'Pending', qbEmailStatus = null, qbEmailDeliveryTime = null } = {}) {
  const r = await db.query(
    `INSERT INTO handoff_estimates (lead_id, customer_name, estimate_status, qb_estimate_number, qb_estimate_id, qb_email_status, qb_email_delivery_time)
     VALUES ($1, 'Jane Test', $2, $3, $4, $5, $6) RETURNING id`,
    [leadId, status, `EST-${RUN}-${Math.random().toString(36).slice(2, 8)}`, `QBID-${Math.random().toString(36).slice(2, 10)}`, qbEmailStatus, qbEmailDeliveryTime]
  );
  return r.rows[0].id;
}

// Enrolls a lead directly via the engine (bypassing confirm-sent HTTP) and
// marks its day-1 step 'sent' with a given gmail_thread_id, as if a real
// send had already happened — the precondition every reply-correlation test
// needs.
async function makeActiveSequenceWithSentStep({ leadId, estimateId, threadId }) {
  const { sequence } = await engine.enroll({ leadId, handoffEstimateId: estimateId, confirmedBy: 'rep@example.com', method: 'confirm_sent' });
  const steps = await engine.getStepsForSequence(sequence.id);
  await db.query(`UPDATE estimate_followup_steps SET status='sent', sent_at=NOW(), gmail_thread_id=$2 WHERE id=$1`, [steps[0].id, threadId]);
  return sequence;
}

test.before(async () => {
  if (skip) return;
  db = require(path.join(ROOT, 'db/client'));

  stubModule('lib/emailService', {
    send: async (msg) => { sentEmails.push(msg); return { ok: true, gmailMessageId: `m${sentEmails.length}`, threadId: `t${sentEmails.length}` }; },
  });
  stubModule('lib/gmailSender', {
    refreshAccessToken: async () => 'fake-access-token',
    GmailCredentialsError: class GmailCredentialsError extends Error {},
  });

  for (const mod of ['lib/estimateFollowupEngine', 'lib/estimateFollowupReplyDetection', 'lib/estimateFollowupReplyNotify', 'lib/estimateFollowupActivationCutoff']) {
    delete require.cache[require.resolve(path.join(ROOT, mod))];
  }
  engine = require(path.join(ROOT, 'lib/estimateFollowupEngine'));
  replyDetection = require(path.join(ROOT, 'lib/estimateFollowupReplyDetection'));
  activationCutoff = require(path.join(ROOT, 'lib/estimateFollowupActivationCutoff'));

  installFakeFetch();
  resetFakeGmail();

  await db.query('TRUNCATE estimate_followup_steps, estimate_followup_sequences, estimate_followup_suppressions, estimate_followup_ambiguous_replies CASCADE');
  await db.query('DELETE FROM estimate_followup_gmail_checkpoint');
  await db.query(`DELETE FROM handoff_estimates WHERE customer_name = 'Jane Test'`);
  // December 2026 historical-estimate protection (lib/estimateFollowupActivationCutoff.js):
  // runAutoEnrollmentScan now requires an explicitly-approved cutoff before
  // it will auto-enroll anything at all. Seed a permissive one (far in the
  // past, a generous max age) so this file's EXISTING auto-enrollment tests
  // (which use recent, "now"-ish sentAt values) keep exercising their own
  // intended behavior unchanged; the dedicated cutoff/historical tests below
  // temporarily narrow this via setActivationCutoff and restore it after.
  await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });

  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Owner A', true) ON CONFLICT DO NOTHING`, [`${RUN}.ownerA@example.com`]);
  ownerA = (await db.query(`SELECT id FROM owners WHERE email = $1`, [`${RUN}.ownerA@example.com`])).rows[0].id;

  // company_settings is an UNSCOPED SINGLETON (ORDER BY created_at ASC
  // LIMIT 1) — when run alongside other integration test files sharing
  // this same disposable database, an EARLIER file may have already
  // created the first-ever row WITHOUT an address (e.g. one that only
  // needed a timezone/company name for its own, unrelated purpose).
  // Previously this block only inserted a fresh row when NONE existed at
  // all, silently leaving an existing addressless row untouched — this
  // file's own later "sends once healthy" tests would then fail with
  // "No business mailing address configured," NOT because of any real
  // bug in the engine (that refusal is itself the correct, intentional
  // CAN-SPAM safeguard — see estimateFollowupTemplates.js's
  // resolveComplianceFooterParts), but purely because of which other
  // test files happened to run first in the same shared database.
  // Mirrors test/integration/estimateFollowupSequence.int.test.js's own
  // established update-and-restore pattern: update the existing row's
  // address fields if one exists (restoring them in test.after), or
  // insert a fresh row (and delete it in test.after) when none exists.
  const existingCompanySettings = (await db.query('SELECT id, company_address, company_city, company_state, company_zip FROM company_settings ORDER BY created_at ASC LIMIT 1')).rows[0];
  let insertedCompanySettingsId = null;
  if (existingCompanySettings) {
    companySettingsRestore = existingCompanySettings;
    await db.query(
      `UPDATE company_settings SET company_address = '123 Main St', company_city = 'Los Angeles', company_state = 'CA', company_zip = '90001' WHERE id = $1`,
      [existingCompanySettings.id]
    );
  } else {
    const { rows } = await db.query(
      `INSERT INTO company_settings (company_name, company_address, company_city, company_state, company_zip)
       VALUES ('EC Construction Group', '123 Main St', 'Los Angeles', 'CA', '90001') RETURNING id`
    );
    insertedCompanySettingsId = rows[0].id;
  }
  companySettingsIdToCleanUp = insertedCompanySettingsId;
  require(path.join(ROOT, 'lib/companyConfig')).invalidate();

  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/v1', require(path.join(ROOT, 'routes/estimateFollowups')));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (skip) return;
  server.close();
  delete process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED;
  delete process.env.ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED;
  // Leave the shared disposable DB clean for other test files/suites (e.g.
  // the audit-script test asserts real per-row counts against this same
  // table) — this file's own leads/estimates are all RUN-prefixed.
  await db.query(`DELETE FROM handoff_estimates WHERE customer_name = 'Jane Test'`);
  await db.query(`DELETE FROM leads WHERE last_name = $1`, [RUN]);
  await db.query(`DELETE FROM app_settings WHERE key = 'estimate_followup_activation_cutoff'`);
  if (companySettingsRestore) {
    await db.query(
      `UPDATE company_settings SET company_address = $2, company_city = $3, company_state = $4, company_zip = $5 WHERE id = $1`,
      [companySettingsRestore.id, companySettingsRestore.company_address, companySettingsRestore.company_city, companySettingsRestore.company_state, companySettingsRestore.company_zip]
    );
  } else if (companySettingsIdToCleanUp) {
    await db.query(`DELETE FROM company_settings WHERE id = $1`, [companySettingsIdToCleanUp]);
  }
  await db.pool.end();
});

function token(role, email) {
  const { issueAccessToken } = require(path.join(ROOT, 'lib/authService'));
  return issueAccessToken({ id: `00000000-0000-0000-0000-00000000000${role === 'admin' ? 1 : role === 'manager' ? 2 : 3}`, email, role, full_name: 'Test User' });
}

// ── 1. isReplyMonitoringHealthy / checkpoint lifecycle ──────────────────
test('reply monitoring is treated as unhealthy whenever the feature is disabled, regardless of any checkpoint state', { skip }, async () => {
  delete process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED;
  const health = await replyDetection.isReplyMonitoringHealthy();
  assert.strictEqual(health.healthy, false);
  assert.strictEqual(health.reason, 'reply_detection_disabled');
});

test('first-ever poll bootstraps the checkpoint from the mailbox\'s current historyId, processes zero messages, and reports healthy', { skip }, async () => {
  process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED = 'true';
  resetFakeGmail({ profileHistoryId: '500' });
  const result = await replyDetection.pollForReplies({ triggeredBy: 'test' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.bootstrapped, true);
  assert.strictEqual(result.historyId, '500');

  const health = await replyDetection.isReplyMonitoringHealthy();
  assert.strictEqual(health.healthy, true);
});

// ── 2. Thread-id correlation pauses the correct sequence + logs activity + notifies ──
test('a genuine reply in a known thread pauses the sequence, records an activity, and notifies the assigned rep', { skip }, async () => {
  const leadEmail = `${RUN}.thread@example.com`;
  const leadId = await makeLead({ email: leadEmail });
  const estimateId = await makeEstimate(leadId);
  const sequence = await makeActiveSequenceWithSentStep({ leadId, estimateId, threadId: 'thread-abc' });

  process.env.ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED = 'true';
  sentEmails.length = 0;
  const msgId = `gm-${RUN}-1`;
  resetFakeGmail({
    profileHistoryId: '600',
    historyPages: [{ history: [{ messagesAdded: [{ message: { id: msgId } }] }], historyId: '601' }],
    messages: { [msgId]: gmailMessage({ id: msgId, threadId: 'thread-abc', from: `Jane Customer <${leadEmail}>` }) },
  });
  // Pre-seed a prior successful checkpoint so this poll is incremental, not a bootstrap.
  await db.query(
    `INSERT INTO estimate_followup_gmail_checkpoint (mailbox, history_id, status, last_success_at)
     VALUES ($1, '599', 'healthy', NOW()) ON CONFLICT (mailbox) DO UPDATE SET history_id='599', status='healthy', last_success_at=NOW(), consecutive_failures=0`,
    [MAILBOX]
  );

  const result = await replyDetection.pollForReplies({ triggeredBy: 'test' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.matched, 1);
  assert.strictEqual(result.ambiguous, 0);

  const { rows: seqRows } = await db.query('SELECT * FROM estimate_followup_sequences WHERE id = $1', [sequence.id]);
  // November 2026 refinement: a genuine reply now permanently STOPS the
  // sequence (never merely pauses it) — "do not require a team member to
  // stop the sequence manually" + "permanently cancels all remaining
  // emails", read literally. See lib/estimateFollowupReplyDetection.js's
  // own header for the full rationale.
  assert.strictEqual(seqRows[0].status, 'stopped');
  assert.strictEqual(seqRows[0].stopped_reason, 'customer_replied');
  assert.strictEqual(seqRows[0].stopped_by, 'system:gmail_reply_detected');
  assert.strictEqual(seqRows[0].triggering_gmail_message_id, msgId);

  const { rows: activityRows } = await db.query(`SELECT * FROM activities WHERE external_ref = $1`, [`estimate-followup-reply:${msgId}`]);
  assert.strictEqual(activityRows.length, 1);
  assert.strictEqual(activityRows[0].lead_id, leadId);
  assert.strictEqual(activityRows[0].metadata.direction, 'inbound');

  // A SECOND, dedicated "automatically stopped" note is also written —
  // distinct from the raw inbound-email activity above.
  const { rows: stopNoteRows } = await db.query(
    `SELECT * FROM activities WHERE lead_id = $1 AND content ILIKE '%automatically stopped%' ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  assert.strictEqual(stopNoteRows.length, 1);
  assert.strictEqual(stopNoteRows[0].author, 'system:gmail_reply_detected');

  assert.strictEqual(sentEmails.length, 1);
  assert.strictEqual(sentEmails[0].to, `${RUN}.ownerA@example.com`);
});

test('a redelivered identical history entry for the same message is idempotent: no second activity row, no second notification', { skip }, async () => {
  const leadEmail = `${RUN}.redeliver@example.com`;
  const leadId = await makeLead({ email: leadEmail });
  const estimateId = await makeEstimate(leadId);
  await makeActiveSequenceWithSentStep({ leadId, estimateId, threadId: 'thread-redeliver' });

  process.env.ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED = 'true';
  sentEmails.length = 0;
  const msgId = `gm-${RUN}-redeliver-1`;
  const msg = { [msgId]: gmailMessage({ id: msgId, threadId: 'thread-redeliver', from: `Jane Customer <${leadEmail}>` }) };
  await db.query(
    `INSERT INTO estimate_followup_gmail_checkpoint (mailbox, history_id, status, last_success_at)
     VALUES ($1, '699', 'healthy', NOW()) ON CONFLICT (mailbox) DO UPDATE SET history_id='699', status='healthy', last_success_at=NOW(), consecutive_failures=0`,
    [MAILBOX]
  );
  resetFakeGmail({ profileHistoryId: '700', historyPages: [{ history: [{ messagesAdded: [{ message: { id: msgId } }] }], historyId: '701' }], messages: msg });
  await replyDetection.pollForReplies({ triggeredBy: 'test' });
  assert.strictEqual(sentEmails.length, 1);

  // Redeliver: same message id shows up again in a fresh history page.
  resetFakeGmail({ profileHistoryId: '701', historyPages: [{ history: [{ messagesAdded: [{ message: { id: msgId } }] }], historyId: '702' }], messages: msg });
  const result2 = await replyDetection.pollForReplies({ triggeredBy: 'test' });
  assert.strictEqual(result2.matched, 1); // still correlates — just never double-writes/double-notifies
  assert.strictEqual(sentEmails.length, 1, 'no second notification email was sent');

  const { rows: activityRows } = await db.query(`SELECT * FROM activities WHERE external_ref = $1`, [`estimate-followup-reply:${msgId}`]);
  assert.strictEqual(activityRows.length, 1, 'no duplicate activity row was created');
});

// ── 3. Bounce / autoresponder / self-loop filtering ─────────────────────
test('a bounce/autoresponder message is ignored: never pauses, never logged as ambiguous, never notifies', { skip }, async () => {
  const leadEmail = `${RUN}.bounce@example.com`;
  const leadId = await makeLead({ email: leadEmail });
  const estimateId = await makeEstimate(leadId);
  const sequence = await makeActiveSequenceWithSentStep({ leadId, estimateId, threadId: 'thread-bounce' });

  sentEmails.length = 0;
  await db.query(
    `INSERT INTO estimate_followup_gmail_checkpoint (mailbox, history_id, status, last_success_at)
     VALUES ($1, '799', 'healthy', NOW()) ON CONFLICT (mailbox) DO UPDATE SET history_id='799', status='healthy', last_success_at=NOW(), consecutive_failures=0`,
    [MAILBOX]
  );
  resetFakeGmail({
    profileHistoryId: '800',
    historyPages: [{ history: [{ messagesAdded: [{ message: { id: `gm-${RUN}-bounce-1` } }] }], historyId: '801' }],
    messages: { [`gm-${RUN}-bounce-1`]: gmailMessage({ id: `gm-${RUN}-bounce-1`, threadId: 'thread-bounce', from: 'mailer-daemon@google.com', subject: 'Delivery Status Notification (Failure)' }) },
  });
  const result = await replyDetection.pollForReplies({ triggeredBy: 'test' });
  assert.strictEqual(result.ignored, 1);
  assert.strictEqual(result.matched, 0);

  const { rows: seqRows } = await db.query('SELECT status FROM estimate_followup_sequences WHERE id = $1', [sequence.id]);
  assert.strictEqual(seqRows[0].status, 'active');
  assert.strictEqual(sentEmails.length, 0);
});

// ── 4. Zero vs multiple From-address matches ────────────────────────────
test('zero matching sequences: an unrelated inbound email is ignored, never logged as ambiguous', { skip }, async () => {
  await db.query(
    `INSERT INTO estimate_followup_gmail_checkpoint (mailbox, history_id, status, last_success_at)
     VALUES ($1, '899', 'healthy', NOW()) ON CONFLICT (mailbox) DO UPDATE SET history_id='899', status='healthy', last_success_at=NOW(), consecutive_failures=0`,
    [MAILBOX]
  );
  resetFakeGmail({
    profileHistoryId: '900',
    historyPages: [{ history: [{ messagesAdded: [{ message: { id: `gm-${RUN}-unrelated-1` } }] }], historyId: '901' }],
    messages: { [`gm-${RUN}-unrelated-1`]: gmailMessage({ id: `gm-${RUN}-unrelated-1`, threadId: 'thread-unrelated', from: 'someone-else@example.com' }) },
  });
  const before = (await db.query('SELECT COUNT(*)::int AS n FROM estimate_followup_ambiguous_replies')).rows[0].n;
  const result = await replyDetection.pollForReplies({ triggeredBy: 'test' });
  assert.strictEqual(result.ignored, 1);
  const after = (await db.query('SELECT COUNT(*)::int AS n FROM estimate_followup_ambiguous_replies')).rows[0].n;
  assert.strictEqual(after, before);
});

test('multiple matching sequences by From-address fallback: recorded as ambiguous, never guessed, neither sequence is paused', { skip }, async () => {
  const sharedEmail = `${RUN}.shared@example.com`;
  const leadId1 = await makeLead({ email: sharedEmail });
  const leadId2 = await makeLead({ email: sharedEmail });
  const estimateId1 = await makeEstimate(leadId1);
  const estimateId2 = await makeEstimate(leadId2);
  // No thread match for either (distinct thread ids never referenced by the inbound message).
  const seq1 = await makeActiveSequenceWithSentStep({ leadId: leadId1, estimateId: estimateId1, threadId: 'thread-amb-1' });
  const seq2 = await makeActiveSequenceWithSentStep({ leadId: leadId2, estimateId: estimateId2, threadId: 'thread-amb-2' });

  await db.query(
    `INSERT INTO estimate_followup_gmail_checkpoint (mailbox, history_id, status, last_success_at)
     VALUES ($1, '999', 'healthy', NOW()) ON CONFLICT (mailbox) DO UPDATE SET history_id='999', status='healthy', last_success_at=NOW(), consecutive_failures=0`,
    [MAILBOX]
  );
  resetFakeGmail({
    profileHistoryId: '1000',
    historyPages: [{ history: [{ messagesAdded: [{ message: { id: `gm-${RUN}-ambiguous-1` } }] }], historyId: '1001' }],
    messages: { [`gm-${RUN}-ambiguous-1`]: gmailMessage({ id: `gm-${RUN}-ambiguous-1`, threadId: 'thread-does-not-match-either', from: sharedEmail }) },
  });
  const result = await replyDetection.pollForReplies({ triggeredBy: 'test' });
  assert.strictEqual(result.ambiguous, 1);

  const { rows: ambiguousRows } = await db.query(`SELECT * FROM estimate_followup_ambiguous_replies WHERE gmail_message_id = $1`, [`gm-${RUN}-ambiguous-1`]);
  assert.strictEqual(ambiguousRows.length, 1);
  assert.strictEqual(ambiguousRows[0].reason, 'multiple_from_address_matches');
  assert.strictEqual(ambiguousRows[0].candidate_sequence_ids.length, 2);

  const { rows: seqRows } = await db.query('SELECT id, status FROM estimate_followup_sequences WHERE id IN ($1,$2)', [seq1.id, seq2.id]);
  assert.ok(seqRows.every((r) => r.status === 'active'), 'neither sequence was guessed/paused');
});

// ── 5. Auto-enrollment scan (lib/estimateSentDetection.js wired in) ──────
test('runAutoEnrollmentScan enrolls a lead whose estimate carries confirmed QuickBooks EmailStatus=EmailSent evidence', { skip }, async () => {
  const leadEmail = `${RUN}.autoenroll@example.com`;
  const leadId = await makeLead({ email: leadEmail });
  const deliveryTime = new Date(Date.now() - 3600000).toISOString();
  const estimateId = await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: deliveryTime });

  const summary = await engine.runAutoEnrollmentScan({ triggeredBy: 'test' });
  assert.ok(summary.enrolled >= 1);

  const sequence = await engine.getSequenceForLead(leadId);
  assert.ok(sequence);
  assert.strictEqual(sequence.handoff_estimate_id, estimateId);
  assert.strictEqual(sequence.enrollment_method, 'auto_qb_email_status');
  assert.strictEqual(sequence.estimate_sent_confirmed_by, 'system:auto_qb_email_status');
  assert.strictEqual(new Date(sequence.estimate_sent_confirmed_at).toISOString(), deliveryTime);

  // Re-running must never double-enroll — the exact "no duplicate sequences" requirement.
  const summary2 = await engine.runAutoEnrollmentScan({ triggeredBy: 'test' });
  assert.ok(summary2.alreadyEnrolled >= 1);
  const { rows: countRows } = await db.query('SELECT COUNT(*)::int AS n FROM estimate_followup_sequences WHERE lead_id = $1', [leadId]);
  assert.strictEqual(countRows[0].n, 1);
});

test('runAutoEnrollmentScan never enrolls on EmailSent with no usable delivery timestamp — never estimate creation/import alone', { skip }, async () => {
  const leadEmail = `${RUN}.noevidence@example.com`;
  const leadId = await makeLead({ email: leadEmail });
  await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: null });
  // No MetaData.LastUpdatedTime column exists in this schema either, so this
  // case has NO usable timestamp anywhere — must not enroll.
  await engine.runAutoEnrollmentScan({ triggeredBy: 'test' });
  const sequence = await engine.getSequenceForLead(leadId);
  assert.strictEqual(sequence, null);
});

test('runAutoEnrollmentScan never enrolls a NeedToSend/NotSet estimate', { skip }, async () => {
  const leadEmail = `${RUN}.notsent@example.com`;
  const leadId = await makeLead({ email: leadEmail });
  await makeEstimate(leadId, { qbEmailStatus: 'NeedToSend' });
  await engine.runAutoEnrollmentScan({ triggeredBy: 'test' });
  assert.strictEqual(await engine.getSequenceForLead(leadId), null);
});

// ── 5b. Historical-estimate protection (lib/estimateFollowupActivationCutoff.js) ──
test('runAutoEnrollmentScan never auto-enrolls anything when no activation cutoff has been approved', { skip }, async () => {
  await db.query(`DELETE FROM app_settings WHERE key = 'estimate_followup_activation_cutoff'`);
  try {
    const leadId = await makeLead({ email: `${RUN}.nocutoff@example.com` });
    const deliveryTime = new Date(Date.now() - 3600000).toISOString(); // sent 1h ago — otherwise a textbook-clean case
    await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: deliveryTime });

    const summary = await engine.runAutoEnrollmentScan({ triggeredBy: 'test' });
    assert.ok(summary.historicalExcluded >= 1);
    assert.ok(summary.historicalExclusionReasons.activation_cutoff_not_configured >= 1);
    assert.strictEqual(await engine.getSequenceForLead(leadId), null, 'never auto-enrolled — no cutoff has been approved yet');
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

test('runAutoEnrollmentScan never auto-enrolls an estimate whose verified-sent evidence predates the approved cutoff', { skip }, async () => {
  const nowMs = Date.now();
  await activationCutoff.setActivationCutoff({ cutoffAt: new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString(), maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  try {
    const leadId = await makeLead({ email: `${RUN}.beforecutoff@example.com` });
    const deliveryTime = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString(); // sent 10 days ago — before the 2-day-ago cutoff
    await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: deliveryTime });

    const summary = await engine.runAutoEnrollmentScan({ triggeredBy: 'test' });
    assert.ok(summary.historicalExcluded >= 1);
    assert.ok(summary.historicalExclusionReasons.before_activation_cutoff >= 1);
    assert.strictEqual(await engine.getSequenceForLead(leadId), null);
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

test('runAutoEnrollmentScan never auto-enrolls verified-sent evidence older than the configured max age, even though it is after the cutoff — simulates a delayed QuickBooks sync surfacing old evidence', { skip }, async () => {
  const nowMs = Date.now();
  // Cutoff is comfortably in the past (60 days ago); the estimate's REAL
  // verified-sent date is 20 days ago — after the cutoff — but the
  // configured max age is only 14 days, simulating exactly the reported
  // risk: a delayed sync surfacing old EmailSent evidence long after the
  // fact must still never silently auto-enroll.
  await activationCutoff.setActivationCutoff({ cutoffAt: new Date(nowMs - 60 * 24 * 60 * 60 * 1000).toISOString(), maxAgeDays: 14, setBy: 'test-setup@example.com' });
  try {
    const leadId = await makeLead({ email: `${RUN}.stalevidence@example.com` });
    const deliveryTime = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString();
    // The handoff_estimates ROW ITSELF is inserted "now" (created_at defaults
    // to NOW()) — proving this decision is driven by the verified SEND
    // evidence timestamp, never by when WE happened to observe/sync it.
    await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: deliveryTime });

    const summary = await engine.runAutoEnrollmentScan({ triggeredBy: 'test' });
    assert.ok(summary.historicalExcluded >= 1);
    assert.ok(summary.historicalExclusionReasons.verified_send_evidence_exceeds_max_age >= 1);
    assert.strictEqual(await engine.getSequenceForLead(leadId), null);
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

test('a historical estimate excluded from auto-enrollment can still be enrolled through an explicit, acknowledged MANUAL action — and never fires an immediate catch-up email', { skip }, async () => {
  const nowMs = Date.now();
  await activationCutoff.setActivationCutoff({ cutoffAt: new Date(nowMs - 1000).toISOString(), maxAgeDays: 14, setBy: 'test-setup@example.com' });
  try {
    const leadId = await makeLead({ email: `${RUN}.historicalmanual@example.com` });
    const sentAtIso = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString(); // 20 days ago — Day 1/3/5/8/11/14 are ALL already in the past
    const estimateId = await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: sentAtIso });

    // Confirmed not auto-eligible first (same evidence the scan would see).
    await engine.runAutoEnrollmentScan({ triggeredBy: 'test' });
    assert.strictEqual(await engine.getSequenceForLead(leadId), null);

    // Without acknowledgeHistorical, manual enrollment is refused.
    await assert.rejects(
      () => engine.confirmEstimateSent({ leadId, handoffEstimateId: estimateId, confirmedBy: 'rep@example.com', sentAt: sentAtIso }),
      (e) => { assert.strictEqual(e.code, 'historical_confirmation_required'); return true; }
    );
    assert.strictEqual(await engine.getSequenceForLead(leadId), null, 'a refused enrollment must create nothing');

    sentEmails.length = 0;
    const { sequence, isHistorical } = await engine.confirmEstimateSent({
      leadId, handoffEstimateId: estimateId, confirmedBy: 'rep@example.com', sentAt: sentAtIso, acknowledgeHistorical: true,
    });
    assert.strictEqual(isHistorical, true);
    assert.strictEqual(sequence.is_historical, true);
    assert.ok(sequence.historical_reasons);

    // All 6 steps' due dates (1/3/5/8/11/14 days after a sentAt 20 days ago)
    // are already in the past — every one must be pre-marked 'skipped',
    // never 'pending' (which the normal loop would treat as an immediate
    // catch-up send), and the sequence itself auto-completes since nothing
    // is left to process.
    const steps = await engine.getStepsForSequence(sequence.id);
    assert.strictEqual(steps.length, 6);
    assert.ok(steps.every((s) => s.status === 'skipped'));
    assert.ok(steps.every((s) => s.skipped_reason === 'skipped_historical_enrollment_backfill'));
    const { rows: seqRows } = await db.query('SELECT status FROM estimate_followup_sequences WHERE id = $1', [sequence.id]);
    assert.strictEqual(seqRows[0].status, 'completed');

    // A real processing tick must never send anything for this sequence either.
    await engine.processEstimateFollowups({ dryRun: false, triggeredBy: 'test' });
    assert.strictEqual(sentEmails.filter((m) => m.to === `${RUN}.historicalmanual@example.com`).length, 0, 'no immediate catch-up email was ever sent for a historical enrollment');
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

test('a historical manual enrollment whose LATEST step is still in the future keeps that one step pending on its normal schedule', { skip }, async () => {
  const nowMs = Date.now();
  await activationCutoff.setActivationCutoff({ cutoffAt: new Date(nowMs - 1000).toISOString(), maxAgeDays: 1, setBy: 'test-setup@example.com' });
  try {
    const leadId = await makeLead({ email: `${RUN}.historicalpartial@example.com` });
    // Sent 6 days ago: Day 1/3/5 are already in the past; Day 8/11/14 are still ahead.
    const sentAtIso = new Date(nowMs - 6 * 24 * 60 * 60 * 1000).toISOString();
    const estimateId = await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: sentAtIso });

    const { sequence } = await engine.confirmEstimateSent({
      leadId, handoffEstimateId: estimateId, confirmedBy: 'rep@example.com', sentAt: sentAtIso, acknowledgeHistorical: true,
    });
    const steps = (await engine.getStepsForSequence(sequence.id)).sort((a, b) => a.step_number - b.step_number);
    assert.deepStrictEqual(steps.map((s) => s.status), ['skipped', 'skipped', 'skipped', 'pending', 'pending', 'pending']);
    const { rows: seqRows } = await db.query('SELECT status FROM estimate_followup_sequences WHERE id = $1', [sequence.id]);
    assert.strictEqual(seqRows[0].status, 'active', 'still has real future steps to process — must not auto-complete');
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

// ── 5c. Dry-run report surfaces historical exclusions ───────────────────
test('getDryRunEligibilityReport flags an estimate with confirmed EmailSent evidence that predates the cutoff as historical_excluded_requires_manual_enrollment', { skip }, async () => {
  const nowMs = Date.now();
  await activationCutoff.setActivationCutoff({ cutoffAt: new Date(nowMs - 1000).toISOString(), maxAgeDays: 14, setBy: 'test-setup@example.com' });
  try {
    const leadId = await makeLead({ email: `${RUN}.dryrunhistorical@example.com` });
    const sentAtIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
    await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: sentAtIso });

    const report = await engine.getDryRunEligibilityReport();
    const row = report.leads.find((l) => l.lead_id === leadId);
    assert.ok(row);
    assert.strictEqual(row.state, 'historical_excluded_requires_manual_enrollment');
    assert.ok(row.reasons.includes('verified_send_evidence_exceeds_max_age'));
    assert.ok(row.historical_age_days >= 29);
    assert.strictEqual(report.activation_cutoff.maxAgeDays, 14);
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

// ── 5d. Admin activation-cutoff HTTP surface ─────────────────────────────
test('HTTP: GET/PUT admin/activation-cutoff — manager can read but not write; admin can do both', { skip }, async () => {
  const adminTok = token('admin', `${RUN}.cutoffadmin@example.com`);
  const managerTok = token('manager', `${RUN}.cutoffmanager@example.com`);

  const getAsManager = await fetch(`${base}/api/v1/estimate-followups/admin/activation-cutoff`, { headers: { Authorization: `Bearer ${managerTok}` } });
  assert.strictEqual(getAsManager.status, 200);

  const putAsManager = await fetch(`${base}/api/v1/estimate-followups/admin/activation-cutoff`, {
    method: 'PUT', headers: { Authorization: `Bearer ${managerTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ cutoffAt: new Date().toISOString() }),
  });
  assert.strictEqual(putAsManager.status, 403);

  const newCutoff = new Date(Date.now() - 86400000).toISOString();
  const putAsAdmin = await fetch(`${base}/api/v1/estimate-followups/admin/activation-cutoff`, {
    method: 'PUT', headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ cutoffAt: newCutoff, maxAgeDays: 21 }),
  });
  assert.strictEqual(putAsAdmin.status, 200);
  const putBody = await putAsAdmin.json();
  assert.strictEqual(putBody.cutoffAt, newCutoff);
  assert.strictEqual(putBody.maxAgeDays, 21);
  assert.strictEqual(putBody.setBy, `${RUN}.cutoffadmin@example.com`);

  const getAsAdmin = await fetch(`${base}/api/v1/estimate-followups/admin/activation-cutoff`, { headers: { Authorization: `Bearer ${adminTok}` } });
  const getBody = await getAsAdmin.json();
  assert.strictEqual(getBody.cutoffAt, newCutoff);

  // Restore the permissive default for every other test in this file.
  await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
});

test('HTTP: PUT admin/activation-cutoff rejects a missing cutoffAt with 400', { skip }, async () => {
  const adminTok = token('admin', `${RUN}.cutoffadmin2@example.com`);
  const res = await fetch(`${base}/api/v1/estimate-followups/admin/activation-cutoff`, {
    method: 'PUT', headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.strictEqual(res.status, 400);
});

// December 2026 production incident reproduced over the real HTTP route:
// an admin picks a Pacific date+time in the CRM; the route must store the
// correct UTC instant (never literal-UTC-midnight-of-the-typed-date, which
// read back one calendar day earlier for a Pacific viewer).
test('HTTP: PUT admin/activation-cutoff with cutoffDate/cutoffTime (Pacific) stores the correct UTC instant', { skip }, async () => {
  const adminTok = token('admin', `${RUN}.cutoffadmin3@example.com`);
  const res = await fetch(`${base}/api/v1/estimate-followups/admin/activation-cutoff`, {
    method: 'PUT', headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ cutoffDate: '2026-12-11', cutoffTime: '09:05', maxAgeDays: 14 }),
  });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  // 9:05 AM Pacific Standard Time (UTC-8 in December) on Dec 11 is 17:05 UTC
  // the SAME day — never a time on Dec 10, which the pre-fix bare-date-as-
  // UTC-midnight path would have produced.
  assert.strictEqual(body.cutoffAt, '2026-12-11T17:05:00.000Z');

  // Restore the permissive default for every other test in this file.
  await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
});

// ── 5e. Admin runtime-flags HTTP surface (December 2026) — the missing
//    write path for lib/estimateFollowupRuntimeConfig.js's shared,
//    DB-backed dryRun/replyDetectionEnabled/replyNotificationsEnabled.
//    Without this route, neither Railway service's own env var has any
//    effect once the DB row exists -- reproduced here against the real
//    route, not just the unit-level module. ──────────────────────────────
test('HTTP: PUT admin/runtime-flags — manager forbidden, admin can flip dryRun and it is reflected by GET automation-status', { skip }, async () => {
  const runtimeConfig = require(path.join(ROOT, 'lib/estimateFollowupRuntimeConfig'));
  const managerTok = token('manager', `${RUN}.flagsmanager@example.com`);
  const adminTok = token('admin', `${RUN}.flagsadmin@example.com`);

  const asManager = await fetch(`${base}/api/v1/estimate-followups/admin/runtime-flags`, {
    method: 'PUT', headers: { Authorization: `Bearer ${managerTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun: false }),
  });
  assert.strictEqual(asManager.status, 403);

  try {
    const asAdmin = await fetch(`${base}/api/v1/estimate-followups/admin/runtime-flags`, {
      method: 'PUT', headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: false }),
    });
    assert.strictEqual(asAdmin.status, 200);
    const putBody = await asAdmin.json();
    assert.strictEqual(putBody.dryRun, false);
    assert.strictEqual(putBody.setBy, `${RUN}.flagsadmin@example.com`);

    // The exact field the earlier Railway-env-var-only attempt could never
    // move once this row exists -- confirms the real governing value, not
    // a cached/stale one.
    const effective = await runtimeConfig.getRuntimeFlags();
    assert.strictEqual(effective.dryRun, false);
    assert.strictEqual(effective.source, 'app_settings');

    const statusRes = await fetch(`${base}/api/v1/estimate-followups/admin/automation-status`, { headers: { Authorization: `Bearer ${adminTok}` } });
    const statusBody = await statusRes.json();
    assert.strictEqual(statusBody.sendingConfig.dryRun, false);

    // A partial update never resets the OTHER flags the caller didn't mention.
    const partial = await fetch(`${base}/api/v1/estimate-followups/admin/runtime-flags`, {
      method: 'PUT', headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ replyDetectionEnabled: true }),
    });
    const partialBody = await partial.json();
    assert.strictEqual(partialBody.dryRun, false, 'dryRun must stay as previously set, never silently reset');
    assert.strictEqual(partialBody.replyDetectionEnabled, true);
  } finally {
    // Restore the exact prior state for every other test in this
    // file/process, which rely on toggling the plain env vars directly —
    // DELETE, not a reset-to-default setRuntimeFlags call, since the row's
    // mere EXISTENCE (regardless of its values) is what makes the DB
    // source win over any env var from here on.
    await db.query('DELETE FROM app_settings WHERE key = $1', [runtimeConfig.KEY]);
  }
});

test('HTTP: PUT admin/runtime-flags rejects a non-boolean value and an empty body with 400', { skip }, async () => {
  const adminTok = token('admin', `${RUN}.flagsadmin2@example.com`);
  const emptyRes = await fetch(`${base}/api/v1/estimate-followups/admin/runtime-flags`, {
    method: 'PUT', headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({}),
  });
  assert.strictEqual(emptyRes.status, 400);

  const badTypeRes = await fetch(`${base}/api/v1/estimate-followups/admin/runtime-flags`, {
    method: 'PUT', headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun: 'false' }),
  });
  assert.strictEqual(badTypeRes.status, 400);
});

test('HTTP: confirm-sent on a historical estimate returns 409 historical_confirmation_required, then succeeds once acknowledgeHistorical is sent', { skip }, async () => {
  const nowMs = Date.now();
  await activationCutoff.setActivationCutoff({ cutoffAt: new Date(nowMs - 1000).toISOString(), maxAgeDays: 1, setBy: 'test-setup@example.com' });
  try {
    const leadId = await makeLead({ email: `${RUN}.httphistorical@example.com` });
    const sentAtIso = new Date(nowMs - 15 * 24 * 60 * 60 * 1000).toISOString();
    const estimateId = await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: sentAtIso });
    const adminTok = token('admin', `${RUN}.httphistoricaladmin@example.com`);

    const first = await fetch(`${base}/api/v1/leads/${leadId}/estimate-followup/confirm-sent`, {
      method: 'POST', headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ handoffEstimateId: estimateId, sentAt: sentAtIso }),
    });
    assert.strictEqual(first.status, 409);
    const firstBody = await first.json();
    assert.strictEqual(firstBody.error, 'historical_confirmation_required');
    assert.ok(firstBody.ageDays >= 14);
    assert.ok(firstBody.sentAt);

    const second = await fetch(`${base}/api/v1/leads/${leadId}/estimate-followup/confirm-sent`, {
      method: 'POST', headers: { Authorization: `Bearer ${adminTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ handoffEstimateId: estimateId, sentAt: sentAtIso, acknowledgeHistorical: true }),
    });
    assert.strictEqual(second.status, 200);
    const secondBody = await second.json();
    assert.strictEqual(secondBody.isHistorical, true);
    assert.ok(secondBody.historicalReasons.length > 0);
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

test('activation cutoff configuration survives a process restart (fresh require of the module against the same DB)', { skip }, async () => {
  const cutoffAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
  await activationCutoff.setActivationCutoff({ cutoffAt, maxAgeDays: 9, setBy: `${RUN}.restart-test@example.com` });
  try {
    delete require.cache[require.resolve(path.join(ROOT, 'lib/estimateFollowupActivationCutoff'))];
    const freshModule = require(path.join(ROOT, 'lib/estimateFollowupActivationCutoff'));
    const reread = await freshModule.getActivationCutoff();
    assert.strictEqual(reread.cutoffAt, cutoffAt);
    assert.strictEqual(reread.maxAgeDays, 9);
    assert.strictEqual(reread.setBy, `${RUN}.restart-test@example.com`);
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

test('a lead with an already-active historical sequence cannot be enrolled a second time, even with acknowledgeHistorical — duplicate prevention is preserved', { skip }, async () => {
  const nowMs = Date.now();
  await activationCutoff.setActivationCutoff({ cutoffAt: new Date(nowMs - 1000).toISOString(), maxAgeDays: 1, setBy: 'test-setup@example.com' });
  try {
    const leadId = await makeLead({ email: `${RUN}.historicaldup@example.com` });
    const sentAtIso = new Date(nowMs - 6 * 24 * 60 * 60 * 1000).toISOString();
    const estimateId = await makeEstimate(leadId, { qbEmailStatus: 'EmailSent', qbEmailDeliveryTime: sentAtIso });

    await engine.confirmEstimateSent({ leadId, handoffEstimateId: estimateId, confirmedBy: 'rep@example.com', sentAt: sentAtIso, acknowledgeHistorical: true });

    // Same handoffEstimateId (same qb_estimate_id) as the first enrollment
    // — this is the estimate-level duplicate guard (migration 2026-74/
    // 2026-87), never the removed lead-wide one (December 2026 "Fully
    // Automatic Estimate and Change Order Follow-Up" directive — multiple
    // independent proposals per lead are now allowed; duplicate prevention
    // for the SAME proposal is unchanged).
    await assert.rejects(
      () => engine.manualEnroll({ leadId, handoffEstimateId: estimateId, confirmedBy: 'rep2@example.com', sentAt: sentAtIso, acknowledgeHistorical: true }),
      (e) => { assert.strictEqual(e.code, 'not_eligible'); assert.ok(e.reasons.includes('competing_sequence_for_same_estimate')); return true; }
    );
    const { rows: countRows } = await db.query('SELECT COUNT(*)::int AS n FROM estimate_followup_sequences WHERE lead_id = $1', [leadId]);
    assert.strictEqual(countRows[0].n, 1, 'never a second, competing sequence');
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

// ── 6. Fail-closed send gate ─────────────────────────────────────────────
test('processEstimateFollowups holds every due step when reply monitoring is disabled, and sends once it becomes healthy', { skip }, async () => {
  const leadEmail = `${RUN}.failclosed@example.com`;
  const leadId = await makeLead({ email: leadEmail });
  const estimateId = await makeEstimate(leadId);
  const { sequence } = await engine.confirmEstimateSent({ leadId, handoffEstimateId: estimateId, confirmedBy: 'rep@example.com' });
  const steps = await engine.getStepsForSequence(sequence.id);
  await db.query(`UPDATE estimate_followup_steps SET due_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [steps[0].id]);

  delete process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED;
  sentEmails.length = 0;
  const held = await engine.processEstimateFollowups({ dryRun: false, triggeredBy: 'test' });
  assert.strictEqual(held.replyMonitoringHealthy, false);
  assert.ok(held.heldForMonitoring >= 1);
  assert.strictEqual(sentEmails.length, 0);

  const { rows: stillPending } = await db.query('SELECT status FROM estimate_followup_steps WHERE id = $1', [steps[0].id]);
  assert.strictEqual(stillPending[0].status, 'pending', 'the held step was never consumed');

  // Make monitoring healthy, then the exact same due step sends normally.
  process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED = 'true';
  await db.query(
    `INSERT INTO estimate_followup_gmail_checkpoint (mailbox, history_id, status, last_success_at)
     VALUES ($1, '1099', 'healthy', NOW()) ON CONFLICT (mailbox) DO UPDATE SET history_id='1099', status='healthy', last_success_at=NOW(), consecutive_failures=0`,
    [MAILBOX]
  );
  const sent = await engine.processEstimateFollowups({ dryRun: false, triggeredBy: 'test' });
  assert.strictEqual(sent.replyMonitoringHealthy, true);
  assert.strictEqual(sent.sent, 1);
  assert.strictEqual(sentEmails.length, 1);
});

// ── 7. HTTP surface ───────────────────────────────────────────────────────
test('HTTP: GET /estimate-followups/admin/automation-status reports consistent camelCase fields, admin/manager only', { skip }, async () => {
  process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED = 'true';
  const res = await fetch(`${base}/api/v1/estimate-followups/admin/automation-status`, { headers: { Authorization: `Bearer ${token('admin', 'admin@example.com')}` } });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.ok('enabled' in body.replyMonitoring);
  assert.ok('healthyForSending' in body.replyMonitoring);
  assert.ok(!('healthy_for_sending' in body.replyMonitoring), 'never leaks the raw snake_case field name');

  // The one place an admin can self-verify the LIVE ESTIMATE_FOLLOWUP_DRY_RUN
  // value without Railway access — must reflect the real env var, never a
  // cached/stale snapshot.
  assert.ok('sendingConfig' in body, 'sendingConfig must be present');
  assert.strictEqual(body.sendingConfig.dryRun, true, 'default (env var unset in this test process) must read as dry-run');
  assert.strictEqual(body.sendingConfig.liveSendAllowlistActive, false);
  assert.strictEqual(body.sendingConfig.liveSendAllowlistSize, 0);

  process.env.ESTIMATE_FOLLOWUP_DRY_RUN = 'false';
  process.env.ESTIMATE_FOLLOWUP_LIVE_SEND_ALLOWLIST = 'seq-1,seq-2';
  try {
    const res2 = await fetch(`${base}/api/v1/estimate-followups/admin/automation-status`, { headers: { Authorization: `Bearer ${token('admin', 'admin@example.com')}` } });
    const body2 = await res2.json();
    assert.strictEqual(body2.sendingConfig.dryRun, false, 'must reflect a real env-var change immediately, never cached');
    assert.strictEqual(body2.sendingConfig.liveSendAllowlistActive, true);
    assert.strictEqual(body2.sendingConfig.liveSendAllowlistSize, 2);
  } finally {
    delete process.env.ESTIMATE_FOLLOWUP_DRY_RUN;
    delete process.env.ESTIMATE_FOLLOWUP_LIVE_SEND_ALLOWLIST;
  }

  const forbidden = await fetch(`${base}/api/v1/estimate-followups/admin/automation-status`, { headers: { Authorization: `Bearer ${token('sales_rep', 'rep@example.com')}` } });
  assert.strictEqual(forbidden.status, 403);
});

test('HTTP: ambiguous-replies listing + resolve round-trip', { skip }, async () => {
  const listRes = await fetch(`${base}/api/v1/estimate-followups/admin/ambiguous-replies`, { headers: { Authorization: `Bearer ${token('admin', 'admin@example.com')}` } });
  assert.strictEqual(listRes.status, 200);
  const { ambiguousReplies } = await listRes.json();
  const unresolved = ambiguousReplies.find((r) => !r.resolved);
  assert.ok(unresolved, 'the ambiguous reply seeded earlier in this suite is present');

  const resolveRes = await fetch(`${base}/api/v1/estimate-followups/admin/ambiguous-replies/${unresolved.id}/resolve`, {
    method: 'POST', headers: { Authorization: `Bearer ${token('admin', 'admin@example.com')}` },
  });
  assert.strictEqual(resolveRes.status, 200);
  const { ambiguousReply } = await resolveRes.json();
  assert.strictEqual(ambiguousReply.resolved, true);
  assert.strictEqual(ambiguousReply.resolved_by, 'admin@example.com');

  // Resolving again is a conflict, never a silent success.
  const secondRes = await fetch(`${base}/api/v1/estimate-followups/admin/ambiguous-replies/${unresolved.id}/resolve`, {
    method: 'POST', headers: { Authorization: `Bearer ${token('admin', 'admin@example.com')}` },
  });
  assert.strictEqual(secondRes.status, 409);
});

test('HTTP: GET /leads/:id/estimate-followup includes a replyMonitoring block', { skip }, async () => {
  const leadEmail = `${RUN}.httpstate@example.com`;
  const leadId = await makeLead({ email: leadEmail });
  const res = await fetch(`${base}/api/v1/leads/${leadId}/estimate-followup`, { headers: { Authorization: `Bearer ${token('admin', 'admin@example.com')}` } });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.ok(body.replyMonitoring);
  assert.ok('healthyForSending' in body.replyMonitoring);
  assert.strictEqual(body.replyDetectionLimitation, undefined, 'the old static limitation field no longer exists');
});
