/* eslint-disable no-undef */
'use strict';

/**
 * emailCampaigns.int.test.js — REAL-Postgres, end-to-end proof of the Email
 * Campaigns feature (lib/emailCampaign{Engine,Recipients,Templates,Region},
 * lib/emailDailySendTracker, lib/rbac.js#requireCampaignManager,
 * routes/emailCampaigns.js). Only the Gmail transport (lib/emailService) is
 * faked — everything else (recipient building/dedup/suppression,
 * permission gating, confirm-to-send atomicity, activity logging, the
 * public unsubscribe endpoint, approval invalidation, scheduling/cron
 * promotion) runs for real against a disposable, migrated Postgres
 * instance. Skipped without TEST_DATABASE_URL.
 *
 * Covers:
 *   - requireCampaignManager denies a non-Michelle/Yaron admin end to end
 *   - full recipient build: dedup by normalized email, invalid-email
 *     exclusion, hard_bounce/unsubscribe suppression, all against real rows
 *   - create -> confirm(send_now) -> atomic claim/send/activity-log ->
 *     campaign auto-completes -> completion notification email fires
 *   - test-send never touches recipient rows or campaign status
 *   - editing content after a schedule demotes back to draft and clears
 *     approval ("renewed approval" requirement)
 *   - excluding a recipient after a schedule also demotes to draft
 *   - cancel marks every unclaimed recipient skipped, never touches a
 *     recipient already sent
 *   - the cron's scheduled->sending promotion (processQueuedCampaigns)
 *   - the public unsubscribe link: suppresses the email, marks the
 *     recipient unsubscribed, and a LATER campaign's recipient build for
 *     that email is excluded as unsubscribed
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
}

const sentEmails = [];
function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
}

let db, engine, recipientsLib, server, base, ownerA;
// Mutable per-test hook for the Google Contacts recipient source — stubbed
// ONCE in test.before() (before routes/emailCampaigns.js is required, so
// every already-mounted route closes over this same stub), then each test
// reassigns this function directly rather than re-stubbing/re-requiring
// modules the running server has already captured by reference.
let googleContactsHandler = async () => ({ contacts: [], truncated: false });
let companySettingsRestore = null;
let companySettingsIdToCleanUp = null;
const RUN = `ec${Date.now().toString(36)}`;

function token(role, email, id) {
  const { issueAccessToken } = require(path.join(ROOT, 'lib/authService'));
  return issueAccessToken({ id: id || `00000000-0000-0000-0000-00000000000${role === 'admin' ? 1 : role === 'manager' ? 2 : 3}`, email, role, full_name: 'Test User' });
}

async function makeLead({ status = 'New', email, zip = '90210', firstName = 'Jane', updatedAt } = {}) {
  const r = await db.query(
    `INSERT INTO leads (first_name, last_name, owner_id, status, phone, email, zip, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '2099-01-01', COALESCE($8, NOW())) RETURNING id`,
    [firstName, RUN, ownerA, status, `310${Math.floor(1000000 + Math.random() * 8999999)}`, email, zip, updatedAt || null]
  );
  return r.rows[0].id;
}

const YARON_TOKEN_CACHE = {};
function yaronToken() { return YARON_TOKEN_CACHE.t || (YARON_TOKEN_CACHE.t = token('admin', 'yaron@ecconstructiongroup.com')); }
function michelleToken() { return token('admin', 'michelle@ecconstructiongroup.com'); }
function otherAdminToken() { return token('admin', `${RUN}.someotheradmin@example.com`); }

test.before(async () => {
  if (skip) return;
  db = require(path.join(ROOT, 'db/client'));

  stubModule('lib/emailService', {
    send: async (msg) => {
      if (msg.__forceFail) throw new Error('simulated transient send failure');
      sentEmails.push(msg);
      return { ok: true, gmailMessageId: `m${sentEmails.length}` };
    },
    defaultSender: () => 'yaron@ecconstructiongroup.com',
  });
  // Stubbed once, indirected through the mutable `googleContactsHandler`
  // above — this is the ONE place the real Google People API call would
  // happen, so every test in this file (not just the Google-specific
  // ones) never makes a real network call, regardless of what `source`
  // a given campaign's recipient_filter uses.
  stubModule('lib/googleContactsBulkFetch', {
    listAllContacts: async (sub) => googleContactsHandler(sub),
  });
  delete require.cache[require.resolve(path.join(ROOT, 'lib/emailCampaignEngine'))];
  delete require.cache[require.resolve(path.join(ROOT, 'lib/emailCampaignRecipients'))];
  delete require.cache[require.resolve(path.join(ROOT, 'lib/emailCampaignGoogleContacts'))];
  engine = require(path.join(ROOT, 'lib/emailCampaignEngine'));
  recipientsLib = require(path.join(ROOT, 'lib/emailCampaignRecipients'));

  await db.query('TRUNCATE email_campaign_recipients, email_campaigns, email_campaign_templates, email_campaign_suppressions, email_daily_send_counts CASCADE');

  // company_settings is an unscoped singleton — same update-and-restore
  // convention as test/integration/estimateFollowupSequence.int.test.js,
  // since a real business address is required for the compliance footer.
  const existing = (await db.query('SELECT id, company_address, company_city, company_state, company_zip FROM company_settings ORDER BY created_at ASC LIMIT 1')).rows[0];
  if (existing) {
    companySettingsRestore = existing;
    await db.query(`UPDATE company_settings SET company_address = '123 Main St', company_city = 'Los Angeles', company_state = 'CA', company_zip = '90001' WHERE id = $1`, [existing.id]);
  } else {
    const { rows } = await db.query(
      `INSERT INTO company_settings (company_name, company_address, company_city, company_state, company_zip, protected_admin_emails)
       VALUES ('EC Construction Group', '123 Main St', 'Los Angeles', 'CA', '90001', '["yaron@ecconstructiongroup.com","michelle@ecconstructiongroup.com"]') RETURNING id`
    );
    companySettingsIdToCleanUp = rows[0].id;
  }
  require(path.join(ROOT, 'lib/companyConfig')).invalidate();

  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Owner A', true) ON CONFLICT DO NOTHING`, [`${RUN}.ownerA@example.com`]);
  ownerA = (await db.query(`SELECT id FROM owners WHERE email = $1`, [`${RUN}.ownerA@example.com`])).rows[0].id;
  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Yaron Drilevich', true) ON CONFLICT (email) DO UPDATE SET display_name = 'Yaron Drilevich'`, ['yaron@ecconstructiongroup.com']);

  const express = require('express');
  const app = express();
  app.use(express.json());
  const routes = require(path.join(ROOT, 'routes/emailCampaigns'));
  // publicRouter must mount first — see server.js's own comment on this
  // exact ordering requirement (router's blanket requireAuth would
  // otherwise 401 the public unsubscribe link before it is ever reached).
  app.use('/api/v1', routes.publicRouter);
  app.use('/api/v1', routes.router);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (skip) return;
  server.close();
  if (companySettingsIdToCleanUp) {
    await db.query('DELETE FROM company_settings WHERE id = $1', [companySettingsIdToCleanUp]);
  } else if (companySettingsRestore) {
    await db.query(
      `UPDATE company_settings SET company_address = $2, company_city = $3, company_state = $4, company_zip = $5 WHERE id = $1`,
      [companySettingsRestore.id, companySettingsRestore.company_address, companySettingsRestore.company_city, companySettingsRestore.company_state, companySettingsRestore.company_zip]
    );
  }
  require(path.join(ROOT, 'lib/companyConfig')).invalidate();
  await db.pool.end();
});

// ── 1. Permission gate ────────────────────────────────────────────────────

test('requireCampaignManager denies a logged-in admin who is not Michelle or Yaron, end to end over real HTTP', { skip }, async () => {
  const res = await fetch(`${base}/api/v1/email-campaigns`, { headers: { Authorization: `Bearer ${otherAdminToken()}` } });
  assert.strictEqual(res.status, 403);
});

test('requireCampaignManager allows Yaron and Michelle', { skip }, async () => {
  for (const tok of [yaronToken(), michelleToken()]) {
    const res = await fetch(`${base}/api/v1/email-campaigns`, { headers: { Authorization: `Bearer ${tok}` } });
    assert.strictEqual(res.status, 200);
  }
});

test('an unauthenticated request is rejected before ever reaching the campaign-manager check', { skip }, async () => {
  const res = await fetch(`${base}/api/v1/email-campaigns`);
  assert.strictEqual(res.status, 401);
});

// ── 2. Recipient building: dedup, invalid email, suppression — real rows ──

test('recipient build: dedups by normalized email (keeping the most recently updated), excludes an invalid email, and honors real suppression rows', { skip }, async () => {
  const older = await makeLead({ status: 'Sold', email: `Alice.${RUN}@Example.com`, updatedAt: '2026-01-01T00:00:00Z' });
  const newer = await makeLead({ status: 'Sold', email: `alice.${RUN}@example.com`, updatedAt: '2026-06-01T00:00:00Z' });
  const bounced = await makeLead({ status: 'Sold', email: `bounced.${RUN}@example.com` });
  const invalid = await makeLead({ status: 'Sold', email: 'not-an-email' });
  const notSold = await makeLead({ status: 'New', email: `notsold.${RUN}@example.com` });

  await db.query(`INSERT INTO email_campaign_suppressions (email, reason) VALUES ($1, 'hard_bounce')`, [`bounced.${RUN}@example.com`]);

  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Dedup test ${RUN}`, subject: 'Subj', bodyHtml: '<p>Hi {{first_name}}</p>', bodyText: 'Hi {{first_name}}', recipientFilter: { mode: 'filter', scope: 'sold_customers' } }),
  });
  assert.strictEqual(createRes.status, 201);
  const { campaign } = await createRes.json();
  assert.strictEqual(campaign.status, 'draft');

  const recipientsRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/recipients`, { headers: { Authorization: `Bearer ${yaronToken()}` } });
  const { recipients } = await recipientsRes.json();
  const byLeadId = Object.fromEntries(recipients.map((r) => [r.lead_id, r]));

  assert.strictEqual(byLeadId[newer].status, 'queued', 'the most-recently-updated duplicate wins and is queued');
  // The older duplicate is no longer a separate persisted row at all —
  // email is now the table's unique key (lead_id is nullable, to allow a
  // Google-Contacts-sourced recipient with no lead at all), so only ONE
  // row can ever exist per email per campaign. The eliminated duplicate
  // is instead reflected in the build summary's duplicateCount (asserted
  // via recipient-counts below).
  assert.strictEqual(byLeadId[older], undefined);
  assert.strictEqual(byLeadId[bounced].status, 'skipped');
  assert.strictEqual(byLeadId[bounced].skip_reason, 'hard_bounce');
  assert.strictEqual(byLeadId[invalid].status, 'skipped');
  assert.strictEqual(byLeadId[invalid].skip_reason, 'invalid_email');
  assert.strictEqual(byLeadId[notSold], undefined, 'a non-Sold lead must never appear in a sold_customers-scoped campaign');

  // NOTE: this shared disposable test database carries pre-existing
  // 'Sold' leads from other test files' fixtures, so will_send/skipped
  // totals are not exclusively this test's own rows — only the specific
  // leads this test created (asserted above by lead id) are checked here.
  const countsRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/recipient-counts`, { headers: { Authorization: `Bearer ${yaronToken()}` } });
  const { counts } = await countsRes.json();
  assert.ok(counts.will_send >= 1);
  assert.ok(counts.skipped >= 2); // bounced + invalid (the duplicate is no longer a persisted skipped row)
  assert.ok(counts.duplicate_count >= 1, 'the eliminated older-Alice duplicate is reflected in the build summary');
  assert.ok(counts.crm_count >= 4); // this campaign's own 4 CRM candidates among the shared fixture's Sold leads
  assert.strictEqual(counts.google_count, 0); // source defaults to 'both', but no Google mailbox is configured in this test env
});

test('a lead suppressed only via email_hard_bounces (never email_campaign_suppressions) is still correctly skipped at build time — the real gap this fix closes', { skip }, async () => {
  const hardBounceEmail = `hardbounce.${RUN}@example.com`;
  const leadId = await makeLead({ status: 'Sold', email: hardBounceEmail });
  await db.query(
    `INSERT INTO email_hard_bounces (email, status, reason) VALUES ($1, 'active', 'address_not_found')`,
    [hardBounceEmail]
  );
  // Deliberately NOT inserting any row into email_campaign_suppressions —
  // this lead's only suppression evidence is the universal hard-bounce
  // table every real send already goes through (lib/emailService.js).

  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Hard bounce gap test ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [hardBounceEmail] } }),
  });
  const { campaign } = await createRes.json();

  const recipientsRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/recipients`, { headers: { Authorization: `Bearer ${yaronToken()}` } });
  const { recipients } = await recipientsRes.json();
  assert.strictEqual(recipients.length, 1);
  assert.strictEqual(recipients[0].status, 'skipped', 'an email_hard_bounces-only suppression must be caught at recipient-build time, not merely at the final send call');
  assert.strictEqual(recipients[0].skip_reason, 'hard_bounce');
});

test('a resolved (no longer active) email_hard_bounces row never suppresses a future campaign', { skip }, async () => {
  const resolvedEmail = `resolvedbounce.${RUN}@example.com`;
  await makeLead({ status: 'Sold', email: resolvedEmail });
  await db.query(
    `INSERT INTO email_hard_bounces (email, status, reason, resolved_at, resolved_by) VALUES ($1, 'resolved', 'address_not_found', NOW(), 'admin@test')`,
    [resolvedEmail]
  );

  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Resolved bounce test ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [resolvedEmail] } }),
  });
  const { campaign } = await createRes.json();

  const recipientsRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/recipients`, { headers: { Authorization: `Bearer ${yaronToken()}` } });
  const { recipients } = await recipientsRes.json();
  assert.strictEqual(recipients.length, 1);
  assert.strictEqual(recipients[0].status, 'queued', 'a RESOLVED hard bounce must never suppress a future send');
});

test('drainCampaignQueue never marks a refused-but-not-thrown send as "sent" — a production bug fix', { skip }, async () => {
  const suppressedEmail = `racesuppressed.${RUN}@example.com`;
  await makeLead({ status: 'Sold', email: suppressedEmail });

  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Refused-not-thrown test ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [suppressedEmail] } }),
  });
  const { campaign } = await createRes.json();
  await db.query(`UPDATE email_campaigns SET status='sending', sending_started_at=NOW() WHERE id=$1`, [campaign.id]);

  // Simulate the real emailService.send() suppression-return shape (it
  // returns { ok:false, suppressed:true }, it does NOT throw) to prove
  // the drain loop no longer blindly marks this 'sent'.
  const restoreSend = (() => {
    const p = require.resolve(path.join(ROOT, 'lib/emailService'));
    const prev = require.cache[p];
    require.cache[p] = {
      id: p, filename: p, loaded: true,
      exports: {
        send: async () => ({ ok: false, idempotent: false, suppressed: true, reason: 'hard_bounce', claimId: 'fake-claim' }),
        defaultSender: () => 'yaron@ecconstructiongroup.com',
      },
    };
    delete require.cache[require.resolve(path.join(ROOT, 'lib/emailCampaignEngine'))];
    return () => { require.cache[p] = prev; delete require.cache[require.resolve(path.join(ROOT, 'lib/emailCampaignEngine'))]; };
  })();
  try {
    const swappedEngine = require(path.join(ROOT, 'lib/emailCampaignEngine'));
    await swappedEngine.drainCampaignQueue(campaign.id);
  } finally { restoreSend(); }

  const row = (await db.query(`SELECT * FROM email_campaign_recipients WHERE campaign_id = $1`, [campaign.id])).rows[0];
  assert.notStrictEqual(row.status, 'sent', 'a refused send must never be recorded as sent');
  assert.strictEqual(row.status, 'skipped');
  assert.strictEqual(row.skip_reason, 'hard_bounce');
  assert.strictEqual(row.gmail_message_id, null);
});

// ── 3. Full send lifecycle: confirm(send_now) -> atomic send -> activity log -> completion ──

test('confirm(send_now) sends to every queued recipient, logs an activity row, completes the campaign, and emails the completion notice to Yaron and Michelle', { skip }, async () => {
  const leadId = await makeLead({ status: 'Sold', email: `sendnow.${RUN}@example.com`, firstName: 'Sendy' });

  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Send now test ${RUN}`, subject: 'Happy Holidays {{first_name}}', bodyHtml: '<p>Hi {{first_name}}</p>', bodyText: 'Hi {{first_name}}', recipientFilter: { mode: 'individual', emails: [`sendnow.${RUN}@example.com`] } }),
  });
  const { campaign } = await createRes.json();

  const confirmRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/confirm`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'send_now' }),
  });
  assert.strictEqual(confirmRes.status, 200);
  const { campaign: sendingCampaign } = await confirmRes.json();
  assert.strictEqual(sendingCampaign.status, 'sending');
  assert.strictEqual(sendingCampaign.approved_by, 'yaron@ecconstructiongroup.com');

  // The confirm route kicks off draining asynchronously — drain it to
  // completion deterministically here rather than racing the fire-and-
  // forget call inside confirmCampaign.
  await engine.drainCampaignQueue(campaign.id);

  const recipientsAfter = await db.query(`SELECT * FROM email_campaign_recipients WHERE campaign_id = $1`, [campaign.id]);
  assert.strictEqual(recipientsAfter.rows.length, 1);
  assert.strictEqual(recipientsAfter.rows[0].status, 'sent');
  assert.ok(recipientsAfter.rows[0].sent_at);
  assert.ok(recipientsAfter.rows[0].gmail_message_id);

  const sentEmail = sentEmails.find((m) => m.to === `sendnow.${RUN}@example.com`);
  assert.ok(sentEmail, 'the email must actually have been handed to the (faked) send transport');
  assert.strictEqual(sentEmail.subject, 'Happy Holidays Sendy');
  assert.ok(sentEmail.htmlBody.includes('Hi Sendy'));
  assert.ok(sentEmail.htmlBody.includes('123 Main St'), 'the compliance footer with the real business address must be present');
  assert.ok(sentEmail.htmlBody.includes('Unsubscribe'));
  assert.strictEqual(sentEmail.replyTo, 'yaron@ecconstructiongroup.com', 'customers must be able to reply directly — Reply-To is the real, monitored inbox, never a no-reply address');

  const activityRow = await db.query(`SELECT * FROM activities WHERE lead_id = $1 AND type = 'email' ORDER BY created_at DESC LIMIT 1`, [leadId]);
  assert.strictEqual(activityRow.rows.length, 1);
  assert.ok(activityRow.rows[0].content.includes('Campaign email sent'));
  const meta = activityRow.rows[0].metadata;
  assert.strictEqual(meta.campaign_id, campaign.id);
  assert.strictEqual(meta.delivery_status, 'sent');

  const finalCampaign = await engine.getCampaign(campaign.id);
  assert.strictEqual(finalCampaign.status, 'completed');
  assert.ok(finalCampaign.completed_at);
  assert.ok(finalCampaign.completion_notified_at, 'completion notification must have been sent and recorded');

  const completionEmail = sentEmails.find((m) => Array.isArray(m.to) && m.to.includes('yaron@ecconstructiongroup.com') && m.subject.includes(campaign.name));
  assert.ok(completionEmail, 'a completion-notice email addressed to the protected admins must have been sent');
  assert.ok(completionEmail.to.includes('michelle@ecconstructiongroup.com'));
});

test('confirm(send_now) marks a recipient failed (never retried within the same drain) when the send transport throws', { skip }, async () => {
  await makeLead({ status: 'Sold', email: `failcase.${RUN}@example.com` });
  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Fail test ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [`failcase.${RUN}@example.com`] } }),
  });
  const { campaign } = await createRes.json();

  // Transition straight to 'sending' via a direct DB write, bypassing
  // confirmCampaign's own fire-and-forget drain kickoff entirely — the
  // HTTP route holds a reference to the engine module instance that was
  // already required (with the real, working emailService) back in
  // test.before, so calling /confirm here would race that earlier,
  // already-working drain against this test's own swapped-in failing
  // transport and nondeterministically still send successfully.
  await db.query(`UPDATE email_campaigns SET status='sending', sending_started_at=NOW() WHERE id=$1`, [campaign.id]);

  const restoreSend = (() => {
    const p = require.resolve(path.join(ROOT, 'lib/emailService'));
    const prev = require.cache[p];
    require.cache[p] = {
      id: p, filename: p, loaded: true,
      exports: { send: async () => { throw new Error('simulated terminal send failure'); }, defaultSender: () => 'yaron@ecconstructiongroup.com' },
    };
    delete require.cache[require.resolve(path.join(ROOT, 'lib/emailCampaignEngine'))];
    return () => { require.cache[p] = prev; delete require.cache[require.resolve(path.join(ROOT, 'lib/emailCampaignEngine'))]; };
  })();
  try {
    const failingEngine = require(path.join(ROOT, 'lib/emailCampaignEngine'));
    await failingEngine.drainCampaignQueue(campaign.id);
  } finally { restoreSend(); }

  const row = (await db.query(`SELECT * FROM email_campaign_recipients WHERE campaign_id = $1`, [campaign.id])).rows[0];
  assert.strictEqual(row.status, 'failed');
  assert.ok(row.last_error.includes('simulated terminal send failure'));
  assert.strictEqual(row.attempts, 1);
});

// ── 4. test-send never touches recipient rows or campaign status ─────────

test('test-send delivers to the given addresses but never mutates recipient rows or campaign status', { skip }, async () => {
  await makeLead({ status: 'Sold', email: `testsend-lead.${RUN}@example.com` });
  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Test-send ${RUN}`, subject: 'Subj', bodyHtml: '<p>Hi {{first_name}}</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [`testsend-lead.${RUN}@example.com`] } }),
  });
  const { campaign } = await createRes.json();
  const before = await db.query(`SELECT status FROM email_campaign_recipients WHERE campaign_id = $1`, [campaign.id]);

  const res = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/test-send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ toEmails: ['yaron@ecconstructiongroup.com', 'michelle@ecconstructiongroup.com'] }),
  });
  assert.strictEqual(res.status, 200);
  const { results } = await res.json();
  assert.strictEqual(results.length, 2);
  assert.ok(results.every((r) => r.ok));

  const after = await db.query(`SELECT status FROM email_campaign_recipients WHERE campaign_id = $1`, [campaign.id]);
  assert.deepStrictEqual(before.rows, after.rows);
  const unchangedCampaign = await engine.getCampaign(campaign.id);
  assert.strictEqual(unchangedCampaign.status, 'draft');

  const testEmail = sentEmails.find((m) => m.to === 'yaron@ecconstructiongroup.com' && m.subject.startsWith('[TEST] '));
  assert.ok(testEmail);
});

// ── 5. Approval invalidation: editing content or excluding a recipient after scheduling demotes to draft ──

test('editing campaign content after scheduling demotes it back to draft and clears approval', { skip }, async () => {
  await makeLead({ status: 'Sold', email: `editafterapprove.${RUN}@example.com` });
  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Edit-after-approve ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [`editafterapprove.${RUN}@example.com`] } }),
  });
  const { campaign } = await createRes.json();

  const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24 * 60);
  const scheduleRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/confirm`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${michelleToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'schedule', scheduledDate: futureDate.toISOString().slice(0, 10), scheduledTime: '09:00' }),
  });
  assert.strictEqual(scheduleRes.status, 200);
  const { campaign: scheduled } = await scheduleRes.json();
  assert.strictEqual(scheduled.status, 'scheduled');
  assert.strictEqual(scheduled.approved_by, 'michelle@ecconstructiongroup.com');

  const editRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject: 'A changed subject' }),
  });
  const { campaign: edited } = await editRes.json();
  assert.strictEqual(edited.status, 'draft', 'approval from either Michelle or Yaron must be renewed after any content edit');
  assert.strictEqual(edited.approved_by, null);
  assert.strictEqual(edited.scheduled_at, null);
});

test('excluding a recipient after scheduling also demotes the campaign back to draft', { skip }, async () => {
  const leadId = await makeLead({ status: 'Sold', email: `excludeafterapprove.${RUN}@example.com` });
  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Exclude-after-approve ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [`excludeafterapprove.${RUN}@example.com`] } }),
  });
  const { campaign } = await createRes.json();
  const recipientRow = (await db.query(`SELECT id FROM email_campaign_recipients WHERE campaign_id = $1 AND lead_id = $2`, [campaign.id, leadId])).rows[0];

  const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24 * 60);
  await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/confirm`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'schedule', scheduledDate: futureDate.toISOString().slice(0, 10), scheduledTime: '09:00' }),
  });

  const excludeRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/recipients/${recipientRow.id}/exclude`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ excluded: true }),
  });
  assert.strictEqual(excludeRes.status, 200);
  const demoted = await engine.getCampaign(campaign.id);
  assert.strictEqual(demoted.status, 'draft');
});

// ── 6. Cancel ──────────────────────────────────────────────────────────────

test('cancel marks every unclaimed recipient skipped and refuses to cancel a draft', { skip }, async () => {
  await makeLead({ status: 'Sold', email: `cancelme.${RUN}@example.com` });
  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Cancel test ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [`cancelme.${RUN}@example.com`] } }),
  });
  const { campaign } = await createRes.json();

  const draftCancelRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${yaronToken()}` } });
  assert.strictEqual(draftCancelRes.status, 409);

  const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24 * 60);
  await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/confirm`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'schedule', scheduledDate: futureDate.toISOString().slice(0, 10), scheduledTime: '09:00' }),
  });

  const cancelRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/cancel`, { method: 'POST', headers: { Authorization: `Bearer ${michelleToken()}` } });
  assert.strictEqual(cancelRes.status, 200);
  const { campaign: cancelled } = await cancelRes.json();
  assert.strictEqual(cancelled.status, 'cancelled');
  assert.strictEqual(cancelled.cancelled_by, 'michelle@ecconstructiongroup.com');

  const recipientRows = await db.query(`SELECT status, skip_reason FROM email_campaign_recipients WHERE campaign_id = $1`, [campaign.id]);
  assert.strictEqual(recipientRows.rows[0].status, 'skipped');
  assert.strictEqual(recipientRows.rows[0].skip_reason, 'campaign_cancelled');
});

// ── 7. Cron: scheduled -> sending promotion ───────────────────────────────

test('processQueuedCampaigns promotes a due scheduled campaign to sending and drains it', { skip }, async () => {
  await makeLead({ status: 'Sold', email: `crondue.${RUN}@example.com` });
  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Cron due test ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [`crondue.${RUN}@example.com`] } }),
  });
  const { campaign } = await createRes.json();

  const nearFuture = new Date(Date.now() + 65 * 1000); // >60s out so pacificToUtcMs accepts it as "in the future"
  const d2 = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(nearFuture).split('/');
  const dateStr = `${d2[2]}-${d2[0]}-${d2[1]}`;
  const t2 = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hour12: false }).format(nearFuture);
  await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/confirm`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'schedule', scheduledDate: dateStr, scheduledTime: t2.replace(/^24/, '00') }),
  });

  // Simulate the scheduled moment having arrived — set scheduled_at into the past.
  await db.query(`UPDATE email_campaigns SET scheduled_at = NOW() - interval '1 minute' WHERE id = $1`, [campaign.id]);

  const result = await engine.processQueuedCampaigns();
  assert.strictEqual(result.skipped, false);
  assert.ok(result.promoted >= 1);

  const finalCampaign = await engine.getCampaign(campaign.id);
  assert.strictEqual(finalCampaign.status, 'completed');
  const row = (await db.query(`SELECT status FROM email_campaign_recipients WHERE campaign_id = $1`, [campaign.id])).rows[0];
  assert.strictEqual(row.status, 'sent');
});

// ── 8. Public unsubscribe link ────────────────────────────────────────────

test('the public unsubscribe link suppresses the email, marks the recipient unsubscribed, and a later campaign build excludes it', { skip }, async () => {
  const email = `unsubme.${RUN}@example.com`;
  await makeLead({ status: 'Sold', email });
  const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Unsub test ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'individual', emails: [email] } }),
  });
  const { campaign } = await createRes.json();
  const recipientRow = (await db.query(`SELECT id FROM email_campaign_recipients WHERE campaign_id = $1`, [campaign.id])).rows[0];

  const unsubUrl = engine.unsubscribeUrlFor(recipientRow.id);
  const relativeUrl = unsubUrl.replace(/^https?:\/\/[^/]+/, '');
  const unsubRes = await fetch(`${base}${relativeUrl}`);
  assert.strictEqual(unsubRes.status, 200);
  const html = await unsubRes.text();
  assert.ok(html.includes('unsubscribed'));

  const suppressionRow = (await db.query(`SELECT * FROM email_campaign_suppressions WHERE lower(email) = lower($1)`, [email])).rows[0];
  assert.ok(suppressionRow);
  assert.strictEqual(suppressionRow.reason, 'unsubscribe');

  const updatedRecipient = (await db.query(`SELECT status FROM email_campaign_recipients WHERE id = $1`, [recipientRow.id])).rows[0];
  assert.strictEqual(updatedRecipient.status, 'unsubscribed');

  // A tampered token must be rejected, never processed.
  const badRes = await fetch(`${base}/api/v1/email-campaigns/public/unsubscribe?r=${recipientRow.id}&t=tampered`);
  assert.strictEqual(badRes.status, 400);

  // A brand-new campaign targeting the same email now skips it as unsubscribed.
  const { results: candidates } = await recipientsLib.resolveCandidates({ mode: 'individual', emails: [email] });
  assert.strictEqual(candidates[0].status, 'skipped');
  assert.strictEqual(candidates[0].skipReason, 'unsubscribed');
});

// ── 8. Google Contacts recipient source (December 2026) — real HTTP + real
// DB, only the low-level Google People API call (googleContactsBulkFetch)
// is faked. Proves: the 3-option source filter, CRM/Google cross-source
// dedup with CRM winning, the build-summary counts surfaced via
// recipient-counts, a nullable lead_id row for a Google-only contact, and
// the google-contacts-status endpoint reporting per-mailbox reachability.
//
// getConfiguredMailboxes() always normalizes (lowercases) an owner's email
// before using it as the Google "sub" to impersonate — ownerA's real DB
// email ("...ownerA@example.com") has a capital A, so every assertion
// below must compare against its lowercased form.
const OWNER_A_MAILBOX = `${RUN}.ownerA@example.com`.toLowerCase();

test('recipient build (source: google): draws only from Google Contacts, persists a nullable-lead_id row, and reports it in the build summary', { skip }, async () => {
  googleContactsHandler = async (sub) => {
    if (sub === OWNER_A_MAILBOX) {
      return { contacts: [{ email: `gcontact.${RUN}@example.com`, name: 'Gina', resourceName: 'people/g1' }], truncated: false };
    }
    return { contacts: [], truncated: false };
  };
  try {
    const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `Google-only test ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'filter', scope: 'all_leads', source: 'google' } }),
    });
    const { campaign } = await createRes.json();

    const row = (await db.query(`SELECT * FROM email_campaign_recipients WHERE campaign_id = $1`, [campaign.id])).rows[0];
    assert.ok(row, 'a Google-only contact must still be persisted as a recipient row');
    assert.strictEqual(row.email, `gcontact.${RUN}@example.com`);
    assert.strictEqual(row.lead_id, null, 'a Google-only contact has no CRM lead to reference');
    assert.strictEqual(row.source, 'google');
    assert.strictEqual(row.google_resource_name, 'people/g1');
    assert.strictEqual(row.google_source_mailbox, OWNER_A_MAILBOX);

    const countsRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/recipient-counts`, { headers: { Authorization: `Bearer ${yaronToken()}` } });
    const { counts } = await countsRes.json();
    assert.strictEqual(counts.crm_count, 0);
    assert.strictEqual(counts.google_count, 1);
    assert.strictEqual(counts.will_send, 1);
  } finally { googleContactsHandler = async () => ({ contacts: [], truncated: false }); }
});

test('recipient build (source: both): a CRM lead and a Google contact sharing one email are combined into a single CRM-sourced row, counted as a duplicate', { skip }, async () => {
  const sharedEmail = `shared.${RUN}@example.com`;
  const leadId = await makeLead({ status: 'Sold', email: sharedEmail, firstName: 'SharedPerson' });

  googleContactsHandler = async (sub) => {
    if (sub === OWNER_A_MAILBOX) {
      return { contacts: [
        { email: sharedEmail, name: 'Shared (Google copy)', resourceName: 'people/s1' },
        { email: `onlygoogle.${RUN}@example.com`, name: 'OnlyGoogle', resourceName: 'people/s2' },
      ], truncated: false };
    }
    return { contacts: [], truncated: false };
  };
  try {
    const createRes = await fetch(`${base}/api/v1/email-campaigns`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${yaronToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `Both-source test ${RUN}`, subject: 'Subj', bodyHtml: '<p>x</p>', bodyText: 'x', recipientFilter: { mode: 'filter', scope: 'sold_customers', source: 'both' } }),
    });
    const { campaign } = await createRes.json();

    const sharedRow = (await db.query(`SELECT * FROM email_campaign_recipients WHERE campaign_id = $1 AND lower(email) = lower($2)`, [campaign.id, sharedEmail])).rows[0];
    assert.ok(sharedRow);
    assert.strictEqual(sharedRow.source, 'crm', 'the CRM lead wins the overlap, not the Google copy');
    assert.strictEqual(sharedRow.lead_id, leadId);

    const onlyGoogleRow = (await db.query(`SELECT * FROM email_campaign_recipients WHERE campaign_id = $1 AND lower(email) = lower($2)`, [campaign.id, `onlygoogle.${RUN}@example.com`])).rows[0];
    assert.ok(onlyGoogleRow);
    assert.strictEqual(onlyGoogleRow.source, 'google');

    const countsRes = await fetch(`${base}/api/v1/email-campaigns/${campaign.id}/recipient-counts`, { headers: { Authorization: `Bearer ${yaronToken()}` } });
    const { counts } = await countsRes.json();
    assert.ok(counts.duplicate_count >= 1, 'the Google copy of the shared email is counted as an eliminated duplicate');
    assert.strictEqual(counts.google_count, 2); // both google-side raw contacts, before the overlap was resolved
  } finally { googleContactsHandler = async () => ({ contacts: [], truncated: false }); }
});

test('GET /email-campaigns/google-contacts-status reports each configured mailbox individually, admin-only', { skip }, async () => {
  googleContactsHandler = async (sub) => {
    if (sub === OWNER_A_MAILBOX) return { contacts: [{ email: 'x@example.com' }, { email: 'y@example.com' }], truncated: false };
    const e = new Error('contacts_scope_not_configured');
    e.code = 'CONTACTS_SCOPE_NOT_CONFIGURED';
    throw e;
  };

  try {
    const deniedRes = await fetch(`${base}/api/v1/email-campaigns/google-contacts-status`, { headers: { Authorization: `Bearer ${otherAdminToken()}` } });
    assert.strictEqual(deniedRes.status, 403);

    const res = await fetch(`${base}/api/v1/email-campaigns/google-contacts-status`, { headers: { Authorization: `Bearer ${yaronToken()}` } });
    assert.strictEqual(res.status, 200);
    const status = await res.json();
    assert.strictEqual(status.configured, true);
    const ownerAStatus = status.mailboxes.find((m) => m.email === OWNER_A_MAILBOX);
    assert.strictEqual(ownerAStatus.ok, true);
    assert.strictEqual(ownerAStatus.contactCount, 2);
    const yaronStatus = status.mailboxes.find((m) => m.email === 'yaron@ecconstructiongroup.com');
    assert.strictEqual(yaronStatus.ok, false);
    assert.strictEqual(yaronStatus.reason, 'contacts_scope_not_configured');
  } finally { googleContactsHandler = async () => ({ contacts: [], truncated: false }); }
});
