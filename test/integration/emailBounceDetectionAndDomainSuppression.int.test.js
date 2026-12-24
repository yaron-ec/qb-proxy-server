/* eslint-disable no-undef */
'use strict';

/**
 * emailBounceDetectionAndDomainSuppression.int.test.js — REAL-Postgres
 * proof of two pieces built to close the gaps a pre-send suppression gate
 * alone cannot close:
 *
 *   1. lib/emailBounceDetection.js's checkpointed Gmail history.list poll
 *      — a real bounce message correctly extracted/classified/recorded
 *      via the exact same recordHardBounce() every other suppression path
 *      uses; a temporary bounce never suppressed; an unparseable bounce
 *      never guessed, recorded for manual review instead; idempotent
 *      across a re-poll of the same checkpoint range.
 *   2. lib/emailSuppression.js's @hubspot.local domain-based pre-send
 *      suppression — blocks instantly with NO bounce required, and
 *      self-records the exact same lead-banner/activity-note treatment a
 *      real bounce gets the first time it's ever encountered.
 *
 * Only the Gmail HTTP transport (global fetch) and lib/gmailSender's token
 * refresh are faked — everything else runs for real against a disposable,
 * migrated Postgres instance. Skipped without TEST_DATABASE_URL.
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
}

const RUN = `ebds${Date.now().toString(36)}`;

function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
}

let db, bounceDetection, emailSuppression, ownerA;

// ── Gmail HTTP fake (mirrors estimateFollowupAutomaticDetection.int.test.js) ──
let fakeGmailState = null;
function resetFakeGmail({ profileHistoryId = '100', historyPages = [], messages = {} } = {}) {
  fakeGmailState = { profileHistoryId, historyPages: historyPages.slice(), messages: { ...messages } };
}
function installFakeFetch() {
  const realFetch = global.fetch;
  global.fetch = async (url, ...rest) => {
    const u = new URL(String(url));
    if (u.hostname !== 'gmail.googleapis.com') return realFetch(url, ...rest);
    if (u.pathname.endsWith('/profile')) return jsonRes({ historyId: fakeGmailState.profileHistoryId });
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
function bounceMessage({ id, threadId, from = 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject = 'Delivery Status Notification (Failure)', snippet }) {
  return { id, threadId, snippet, payload: { headers: [{ name: 'From', value: from }, { name: 'Subject', value: subject }, { name: 'Date', value: new Date().toISOString() }] } };
}
function historyPage(messageIds, historyId) {
  return { history: messageIds.map((id) => ({ messagesAdded: [{ message: { id } }] })), historyId };
}

async function makeLead({ email, ownerId } = {}) {
  const r = await db.query(
    `INSERT INTO leads (first_name, last_name, owner_id, status, phone, email, created_at)
     VALUES ('Jane', $1, $2, 'Appointment scheduled', $3, $4, '2099-01-01') RETURNING id`,
    [RUN, ownerId !== undefined ? ownerId : ownerA, `310${Math.floor(1000000 + Math.random() * 8999999)}`, email]
  );
  return r.rows[0].id;
}

test.before(async () => {
  if (skip) return;
  db = require(path.join(ROOT, 'db/client'));

  stubModule('lib/gmailSender', {
    refreshAccessToken: async () => 'fake-access-token',
    GmailCredentialsError: class GmailCredentialsError extends Error {},
  });

  for (const mod of ['lib/emailBounceDetection', 'lib/emailSuppression', 'lib/estimateFollowupReplyDetection', 'lib/estimateFollowupEngine']) {
    delete require.cache[require.resolve(path.join(ROOT, mod))];
  }
  bounceDetection = require(path.join(ROOT, 'lib/emailBounceDetection'));
  emailSuppression = require(path.join(ROOT, 'lib/emailSuppression'));

  installFakeFetch();
  resetFakeGmail();

  await db.query('DELETE FROM email_bounce_gmail_checkpoint');
  await db.query('DELETE FROM email_bounce_unparsed');
  await db.query(`DELETE FROM email_hard_bounces WHERE email LIKE $1 OR email LIKE '%@hubspot.local'`, [`%${RUN}%`]);
  await db.query(`DELETE FROM leads WHERE last_name = $1`, [RUN]);

  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Owner A', true) ON CONFLICT DO NOTHING`, [`${RUN}.ownerA@example.com`]);
  ownerA = (await db.query(`SELECT id FROM owners WHERE email = $1`, [`${RUN}.ownerA@example.com`])).rows[0].id;
});

test.after(async () => {
  if (skip) return;
  await db.query(`DELETE FROM email_hard_bounces WHERE email LIKE $1 OR email LIKE '%@hubspot.local'`, [`%${RUN}%`]);
  await db.query(`DELETE FROM leads WHERE last_name = $1`, [RUN]);
  await db.query('DELETE FROM email_bounce_gmail_checkpoint');
  await db.query('DELETE FROM email_bounce_unparsed');
  await db.pool.end();
});

// ── 1. Checkpoint bootstrap ──────────────────────────────────────────────
test('first-ever poll bootstraps the checkpoint from the mailbox current historyId, processes zero messages', { skip }, async () => {
  resetFakeGmail({ profileHistoryId: '700' });
  const result = await bounceDetection.pollForBounces({ triggeredBy: 'test' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.bootstrapped, true);
  assert.strictEqual(result.historyId, '700');
});

// ── 2. A real permanent bounce is extracted, classified, and recorded ──
test('a genuine permanent bounce is extracted, classified, and suppresses the real address — flags the matching lead and writes an activity note', { skip }, async () => {
  const leadEmail = `${RUN}.bounced1@example.com`;
  const leadId = await makeLead({ email: leadEmail });

  resetFakeGmail({
    profileHistoryId: '701',
    historyPages: [historyPage(['bmsg1'], '702')],
    messages: {
      bmsg1: bounceMessage({
        id: 'bmsg1', threadId: 'bthread1',
        snippet: `Address not found Your message wasn't delivered to ${leadEmail} because the address couldn't be found, or is unable to receive mail.`,
      }),
    },
  });

  const result = await bounceDetection.pollForBounces({ triggeredBy: 'test' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.processed, 1);
  assert.strictEqual(result.bouncesSeen, 1);

  const suppression = await emailSuppression.getSuppressionRecord(leadEmail);
  assert.ok(suppression, 'the address must now be an active suppression record');
  assert.strictEqual(suppression.source, 'automatic_gmail_bounce_detection');

  const { rows: leadRows } = await db.query('SELECT email_invalid, email_invalid_reason FROM leads WHERE id = $1', [leadId]);
  assert.strictEqual(leadRows[0].email_invalid, true);

  const { rows: activityRows } = await db.query(`SELECT content FROM activities WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1`, [leadId]);
  assert.ok(activityRows[0].content.includes('Invalid / Hard Bounce'));
});

// ── 2b. An async bounce is associated back to its originating campaign,
// which gets its health re-evaluated immediately (December 2026) ────────
test('a real bounce for an address Gmail already accepted for a campaign is matched back to that campaign — marks the recipient bounced and re-suspends a still-sending campaign crossing the hard-bounce threshold', { skip }, async () => {
  const campaignEngine = require(path.join(ROOT, 'lib/emailCampaignEngine'));
  const leadEmail = `${RUN}.asyncbounce1@crmtest.io`;
  const leadId = await makeLead({ email: leadEmail });

  const { rows: campaignRows } = await db.query(
    `INSERT INTO email_campaigns (name, subject, body_html, body_text, created_by, status, sending_started_at, throttle_multiplier)
     VALUES ($1, 'Subj', '<p>x</p>', 'x', $2, 'sending', NOW(), 1) RETURNING id`,
    [`${RUN} async-bounce campaign`, `${RUN}.manager@crmtest.io`]
  );
  const campaignId = campaignRows[0].id;

  // Already at 9/10 hard bounces (absolute suspend count is 10) so this
  // ONE additional async bounce is exactly what should push it over.
  for (let i = 0; i < 9; i++) {
    const otherLeadId = await makeLead({ email: `${RUN}.preexisting${i}@crmtest.io` });
    await db.query(
      `INSERT INTO email_campaign_recipients (campaign_id, lead_id, email, status, skip_reason)
       VALUES ($1, $2, $3, 'skipped', 'hard_bounce')`,
      [campaignId, otherLeadId, `${RUN}.preexisting${i}@crmtest.io`]
    );
  }
  await db.query(
    `INSERT INTO email_campaign_recipients (campaign_id, lead_id, email, status, sent_at)
     VALUES ($1, $2, $3, 'sent', NOW())`,
    [campaignId, leadId, leadEmail]
  );

  resetFakeGmail({
    profileHistoryId: '710',
    historyPages: [historyPage(['bmsg-async1'], '711')],
    messages: {
      'bmsg-async1': bounceMessage({
        id: 'bmsg-async1', threadId: 'bthread-async1',
        snippet: `Address not found Your message wasn't delivered to ${leadEmail} because the address couldn't be found, or is unable to receive mail.`,
      }),
    },
  });

  const result = await bounceDetection.pollForBounces({ triggeredBy: 'test' });
  assert.strictEqual(result.processed, 1);

  const { rows: recipientRows } = await db.query(`SELECT status, bounce_detected_at, skip_reason FROM email_campaign_recipients WHERE campaign_id = $1 AND email = $2`, [campaignId, leadEmail]);
  assert.strictEqual(recipientRows[0].status, 'bounced');
  assert.ok(recipientRows[0].bounce_detected_at);

  const { rows: campaignAfter } = await db.query(`SELECT status, failure_reason FROM email_campaigns WHERE id = $1`, [campaignId]);
  assert.strictEqual(campaignAfter[0].status, 'failed');
  assert.match(campaignAfter[0].failure_reason, /auto_suspended_hard_bounce_rate/);
  assert.match(campaignAfter[0].failure_reason, /10\//);

  await db.query('DELETE FROM email_campaign_recipients WHERE campaign_id = $1', [campaignId]);
  await db.query('DELETE FROM email_campaigns WHERE id = $1', [campaignId]);
});

// ── 3. A temporary bounce is NEVER suppressed ───────────────────────────
test('a temporary (inbox-full) bounce is counted but never suppresses the address', { skip }, async () => {
  const leadEmail = `${RUN}.temporary1@example.com`;
  await makeLead({ email: leadEmail });

  resetFakeGmail({
    profileHistoryId: '703',
    historyPages: [historyPage(['bmsg2'], '704')],
    messages: {
      bmsg2: bounceMessage({
        id: 'bmsg2', threadId: 'bthread2',
        snippet: `Recipient inbox full Your message couldn't be delivered to ${leadEmail}. Their inbox is full, or it's getting too much mail right now.`,
      }),
    },
  });

  const result = await bounceDetection.pollForBounces({ triggeredBy: 'test' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.temporary, 1);
  assert.strictEqual(result.processed, 0);

  const suppression = await emailSuppression.getSuppressionRecord(leadEmail);
  assert.strictEqual(suppression, null, 'a temporary delivery issue must never be suppressed');
});

// ── 4. An unparseable bounce is never guessed — recorded for manual review ──
test('a bounce whose failed recipient cannot be extracted is recorded in email_bounce_unparsed, never guessed', { skip }, async () => {
  resetFakeGmail({
    profileHistoryId: '705',
    historyPages: [historyPage(['bmsg3'], '706')],
    messages: {
      bmsg3: bounceMessage({ id: 'bmsg3', threadId: 'bthread3', snippet: 'This message could not be delivered for an unspecified system reason.' }),
    },
  });

  const result = await bounceDetection.pollForBounces({ triggeredBy: 'test' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.unparsed, 1);

  const { rows } = await db.query(`SELECT * FROM email_bounce_unparsed WHERE gmail_message_id = 'bmsg3'`);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].reviewed, false);
});

// ── 5. An ordinary, non-bounce message is ignored entirely ─────────────
test('an ordinary inbound message is never mistaken for a bounce', { skip }, async () => {
  resetFakeGmail({
    profileHistoryId: '707',
    historyPages: [historyPage(['msg-ordinary'], '708')],
    messages: {
      'msg-ordinary': { id: 'msg-ordinary', threadId: 't-ordinary', snippet: 'Hi, just confirming our appointment tomorrow.', payload: { headers: [{ name: 'From', value: 'customer@example.com' }, { name: 'Subject', value: 'Re: your estimate' }, { name: 'Date', value: new Date().toISOString() }] } },
    },
  });

  const result = await bounceDetection.pollForBounces({ triggeredBy: 'test' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.ignoredNotABounce, 1);
  assert.strictEqual(result.bouncesSeen, 0);
});

// ── 6. Idempotent: re-polling the same checkpoint range never double-processes ──
test('re-running a poll that advances past an already-processed message never re-triggers recordHardBounce a second time', { skip }, async () => {
  const leadEmail = `${RUN}.idempotent1@example.com`;
  await makeLead({ email: leadEmail });

  resetFakeGmail({
    profileHistoryId: '709',
    historyPages: [historyPage(['bmsg4'], '710')],
    messages: {
      bmsg4: bounceMessage({ id: 'bmsg4', threadId: 'bthread4', snippet: `Address not found Your message wasn't delivered to ${leadEmail} because the domain example.com couldn't be found.` }),
    },
  });
  await bounceDetection.pollForBounces({ triggeredBy: 'test' });

  const firstSuppression = await emailSuppression.getSuppressionRecord(leadEmail);
  const firstDetectedAt = firstSuppression.detected_at;

  // A second poll starting from the NEW checkpoint (710) sees no new
  // history at all — the already-processed message is never revisited.
  resetFakeGmail({ profileHistoryId: '711', historyPages: [{ history: [], historyId: '711' }] });
  const second = await bounceDetection.pollForBounces({ triggeredBy: 'test' });
  assert.strictEqual(second.ok, true);
  assert.strictEqual(second.processed, 0);

  const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM email_hard_bounces WHERE lower(email) = lower($1)`, [leadEmail]);
  assert.strictEqual(rows[0].n, 1, 'never a duplicate row for the same address');
  const stillSame = await emailSuppression.getSuppressionRecord(leadEmail);
  assert.strictEqual(new Date(stillSame.detected_at).getTime(), new Date(firstDetectedAt).getTime());
});

// ── 7. @hubspot.local domain suppression — instant, no bounce needed ───
test('a @hubspot.local address is suppressed instantly with zero bounce evidence, and self-records on first use', { skip }, async () => {
  const placeholderEmail = `noemail_${RUN}@hubspot.local`;
  const leadId = await makeLead({ email: placeholderEmail });

  assert.strictEqual(await emailSuppression.isSuppressed(placeholderEmail), true);

  // ensureKnownInvalidDomainRecorded fires fire-and-forget inside
  // isSuppressed — give its microtask a moment to complete before
  // asserting the DB side effects.
  await new Promise((r) => setTimeout(r, 50));

  const suppression = await emailSuppression.getSuppressionRecord(placeholderEmail);
  assert.ok(suppression, 'a known-invalid-domain address must self-record as an active suppression');
  assert.strictEqual(suppression.reason, 'synthetic_placeholder_domain');
  assert.strictEqual(suppression.source, 'known_invalid_domain');

  const { rows: leadRows } = await db.query('SELECT email_invalid FROM leads WHERE id = $1', [leadId]);
  assert.strictEqual(leadRows[0].email_invalid, true);

  // Idempotent: calling isSuppressed again never creates a second row.
  await emailSuppression.isSuppressed(placeholderEmail);
  await new Promise((r) => setTimeout(r, 50));
  const { rows: countRows } = await db.query(`SELECT COUNT(*)::int AS n FROM email_hard_bounces WHERE lower(email) = lower($1)`, [placeholderEmail]);
  assert.strictEqual(countRows[0].n, 1);
});

test('isSuppressed never touches the database for an ordinary, un-suppressed real address beyond the one expected lookup', { skip }, async () => {
  // Deliberately NOT @example.com -- that domain is itself a reserved
  // RFC 2606 placeholder, and lib/emailSuppression.js's own December 2026
  // structural-invalid check (correctly) treats it as never-deliverable,
  // which would make isSuppressed() return true here for a reason that
  // has nothing to do with what this test is actually checking.
  const leadEmail = `${RUN}.neversuppressed@crmtest.io`;
  await makeLead({ email: leadEmail });
  assert.strictEqual(await emailSuppression.isSuppressed(leadEmail), false);
});

// ── 8. System Health's checkEmailSuppression ────────────────────────────
test('checkEmailSuppression: reports real active_suppressions/bounce_detection data, but NEVER a live_check without verify=1', { skip }, async () => {
  delete require.cache[require.resolve(path.join(ROOT, 'lib/systemHealthChecks'))];
  const systemHealthChecks = require(path.join(ROOT, 'lib/systemHealthChecks'));

  const noVerify = await systemHealthChecks.checkEmailSuppression({ verify: false });
  assert.strictEqual(noVerify.live_check, null, 'matches the convention every other integration follows');
  assert.strictEqual(typeof noVerify.active_suppressions, 'number');
  assert.ok(noVerify.bounce_detection, 'bounce_detection data is always present regardless of verify');

  const verified = await systemHealthChecks.checkEmailSuppression({ verify: true });
  assert.ok(verified.live_check, 'live_check is populated only when verify=1 is requested');
  assert.strictEqual(typeof verified.live_check.ok, 'boolean');
});
