/* eslint-disable no-undef */
/**
 * emailCampaignEngine — the core Email Campaigns orchestration: create/
 * edit/duplicate a campaign, build its fixed recipient snapshot, the
 * explicit confirm-to-send/schedule action (which is also the approval
 * action — see the migration's own header for why), the atomic
 * claim-and-send queue drain (modeled directly on
 * lib/estimateFollowupEngine.js's proven pattern), test sends, cancellation,
 * and the public unsubscribe endpoint's verification logic.
 *
 * State machine: draft -> scheduled -> sending -> completed
 *                draft -> sending (immediate "Send Now")
 *                (scheduled|sending) -> cancelled
 *                sending -> failed (only on a catastrophic, non-per-recipient failure)
 * Editing content or the recipient filter while scheduled always demotes
 * the campaign back to draft and clears approval — "Changes to approved
 * content or recipients must require renewed approval."
 */
'use strict';

const crypto = require('crypto');
const db = require('../db/client');
const crmUrl = require('./crmUrl');
const emailService = require('./emailService');
const campaignTemplates = require('./emailCampaignTemplates');
const recipients = require('./emailCampaignRecipients');
const dailySendTracker = require('./emailDailySendTracker');
const { tryWithAdvisoryLock } = require('./advisoryLock');
const { isValidEmail } = require('./estimateFollowupEligibility');
const { pacificToUtcMs } = require('./reminderTime');

const ADVISORY_LOCK_NAMESPACE = 1006; // see lib/advisoryLock.js's namespace registry — this is the next free one

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function sendPacingMs() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_SEND_PACING_MS, 10);
  return Number.isFinite(n) && n >= 0 ? n : 400;
}
function sendBatchSize() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_SEND_BATCH_SIZE, 10);
  return Number.isFinite(n) && n > 0 ? n : 20;
}

// ── Unsubscribe token: deterministic HMAC of the recipient row's own id,
// verified by recomputation (never stored/looked-up by hash) — see
// db/migrations/2026-91-email-campaigns.sql's header for why this is
// simpler than estimate-followup's own hash-lookup design. ─────────────────
function unsubscribeToken(recipientId) {
  const secret = process.env.RAILWAY_JWT_SECRET || process.env.PROXY_SECRET;
  if (!secret) throw new Error('No server secret configured (RAILWAY_JWT_SECRET/PROXY_SECRET) — cannot generate a secure unsubscribe token');
  return crypto.createHmac('sha256', secret).update(String(recipientId)).digest('base64url');
}
function unsubscribeUrlFor(recipientId) {
  const token = unsubscribeToken(recipientId);
  return `${crmUrl.getCrmBaseUrl()}/api/v1/email-campaigns/public/unsubscribe?r=${encodeURIComponent(recipientId)}&t=${encodeURIComponent(token)}`;
}
function verifyUnsubscribeToken(recipientId, token) {
  if (!recipientId || !token) return false;
  let expected;
  try { expected = unsubscribeToken(recipientId); } catch (_e) { return false; }
  const a = Buffer.from(String(token));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch (_e) { return false; }
}

// ── Approval-invalidation hash ───────────────────────────────────────────
async function computeContentHash(campaign) {
  const eligible = await db.query(
    `SELECT id, excluded_manually FROM email_campaign_recipients WHERE campaign_id = $1 AND status = 'queued' ORDER BY id`,
    [campaign.id]
  );
  const material = JSON.stringify({
    subject: campaign.subject,
    bodyHtml: campaign.body_html,
    bodyText: campaign.body_text,
    recipientFilter: campaign.recipient_filter,
    recipients: eligible.rows.map((r) => [r.id, r.excluded_manually]),
  });
  return crypto.createHash('sha256').update(material).digest('hex');
}

// ── CRUD ───────────────────────────────────────────────────────────────────
async function createCampaign({ name, subject, bodyHtml, bodyText, preheader, recipientFilter, createdBy, sourceTemplateId }) {
  const { rows } = await db.query(
    `INSERT INTO email_campaigns (name, subject, body_html, body_text, preheader, recipient_filter, created_by, source_template_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [name, subject, bodyHtml, bodyText, preheader || null, JSON.stringify(recipientFilter || {}), createdBy, sourceTemplateId || null]
  );
  const campaign = rows[0];
  await recipients.buildRecipientSnapshot(campaign.id, recipientFilter || {});
  return getCampaign(campaign.id);
}

async function getCampaign(id) {
  const { rows } = await db.query(`SELECT * FROM email_campaigns WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function listCampaigns() {
  const { rows } = await db.query(`SELECT * FROM email_campaigns ORDER BY created_at DESC`);
  return rows;
}

function isEditableStatus(status) {
  return status === 'draft' || status === 'scheduled';
}

/** Edits content and/or the recipient filter. Demotes to 'draft' and clears approval whenever either actually changes, while the campaign is still draft/scheduled (never while sending/completed/cancelled/failed). */
async function updateCampaign(id, { name, subject, bodyHtml, bodyText, preheader, recipientFilter }) {
  const existing = await getCampaign(id);
  if (!existing) return null;
  if (!isEditableStatus(existing.status)) {
    const err = new Error(`Cannot edit a campaign that is already ${existing.status}`);
    err.code = 'CAMPAIGN_NOT_EDITABLE';
    throw err;
  }
  const filterChanged = recipientFilter !== undefined && JSON.stringify(recipientFilter) !== JSON.stringify(existing.recipient_filter);
  const { rows } = await db.query(
    `UPDATE email_campaigns
       SET name = COALESCE($2, name), subject = COALESCE($3, subject), body_html = COALESCE($4, body_html),
           body_text = COALESCE($5, body_text), preheader = COALESCE($6, preheader),
           recipient_filter = COALESCE($7, recipient_filter),
           status = 'draft', approved_by = NULL, approved_at = NULL, approved_content_hash = NULL, scheduled_at = NULL
       WHERE id = $1 RETURNING *`,
    [id, name ?? null, subject ?? null, bodyHtml ?? null, bodyText ?? null, preheader ?? null,
      recipientFilter !== undefined ? JSON.stringify(recipientFilter) : null]
  );
  const updated = rows[0];
  if (filterChanged) await recipients.buildRecipientSnapshot(id, recipientFilter);
  return updated;
}

async function duplicateCampaign(id, { name, createdBy }) {
  const existing = await getCampaign(id);
  if (!existing) return null;
  return createCampaign({
    name: name || `${existing.name} (Copy)`,
    subject: existing.subject,
    bodyHtml: existing.body_html,
    bodyText: existing.body_text,
    preheader: existing.preheader,
    recipientFilter: existing.recipient_filter,
    createdBy,
    sourceTemplateId: existing.source_template_id,
  });
}

async function deleteCampaign(id) {
  const existing = await getCampaign(id);
  if (!existing) return false;
  if (existing.status !== 'draft') {
    const err = new Error('Only a draft campaign can be deleted');
    err.code = 'CAMPAIGN_NOT_EDITABLE';
    throw err;
  }
  await db.query(`DELETE FROM email_campaigns WHERE id = $1`, [id]);
  return true;
}

async function rebuildRecipients(id) {
  const existing = await getCampaign(id);
  if (!existing) return null;
  if (!isEditableStatus(existing.status)) {
    const err = new Error(`Cannot rebuild recipients for a campaign that is already ${existing.status}`);
    err.code = 'CAMPAIGN_NOT_EDITABLE';
    throw err;
  }
  await recipients.buildRecipientSnapshot(id, existing.recipient_filter);
  // Rebuilding recipients is itself a recipient change — same renewed-approval rule.
  await db.query(
    `UPDATE email_campaigns SET status='draft', approved_by=NULL, approved_at=NULL, approved_content_hash=NULL, scheduled_at=NULL WHERE id=$1`,
    [id]
  );
  return getCampaign(id);
}

// ── Confirm (= approval + send-now/schedule in one explicit action) ───────
async function confirmCampaign(id, { action, scheduledDate, scheduledTime, confirmedBy }) {
  const campaign = await getCampaign(id);
  if (!campaign) throw Object.assign(new Error('Campaign not found'), { code: 'NOT_FOUND' });
  if (!isEditableStatus(campaign.status)) {
    throw Object.assign(new Error(`Cannot confirm a campaign that is already ${campaign.status}`), { code: 'CAMPAIGN_NOT_EDITABLE' });
  }
  const counts = await recipients.getRecipientCounts(id);
  if (counts.will_send === 0) {
    throw Object.assign(new Error('This campaign has no eligible recipients to send to'), { code: 'NO_RECIPIENTS' });
  }
  const contentHash = await computeContentHash(campaign);

  if (action === 'schedule') {
    if (!scheduledDate || !scheduledTime) {
      throw Object.assign(new Error('scheduledDate and scheduledTime (both in Pacific Time) are required to schedule a campaign'), { code: 'MISSING_SCHEDULE_TIME' });
    }
    // Interpreted as PACIFIC wall-clock time via the SAME proven,
    // DST-safe conversion every other "a human entered a Pacific date/time"
    // flow in this codebase already uses (lib/reminderTime.js's own fix for
    // a real production DST bug) — never re-derived with ad-hoc browser
    // timezone math.
    let whenMs;
    try { whenMs = pacificToUtcMs(scheduledDate, scheduledTime); } catch (_e) {
      throw Object.assign(new Error('scheduledDate/scheduledTime could not be parsed'), { code: 'INVALID_SCHEDULE_TIME' });
    }
    if (!Number.isFinite(whenMs) || whenMs <= Date.now()) {
      throw Object.assign(new Error('The scheduled time must be in the future'), { code: 'INVALID_SCHEDULE_TIME' });
    }
    const { rows } = await db.query(
      `UPDATE email_campaigns SET status='scheduled', scheduled_at=$2, approved_by=$3, approved_at=NOW(), approved_content_hash=$4
         WHERE id=$1 RETURNING *`,
      [id, new Date(whenMs).toISOString(), confirmedBy, contentHash]
    );
    return rows[0];
  }

  if (action === 'send_now') {
    const { rows } = await db.query(
      `UPDATE email_campaigns SET status='sending', sending_started_at=NOW(), approved_by=$2, approved_at=NOW(), approved_content_hash=$3
         WHERE id=$1 RETURNING *`,
      [id, confirmedBy, contentHash]
    );
    // Kick off draining immediately (not awaited by the HTTP response) so
    // sending begins right away rather than waiting for the next cron
    // tick; the cron tick remains the resiliency backstop (see
    // processQueuedCampaigns) that resumes a large campaign across many
    // ticks and recovers one left mid-flight by a server restart.
    drainCampaignQueue(id).catch((e) => console.error(`[email-campaign] immediate drain failed for ${id}:`, e.message));
    return rows[0];
  }

  throw Object.assign(new Error(`Unknown confirm action: ${action}`), { code: 'INVALID_ACTION' });
}

async function cancelCampaign(id, cancelledBy) {
  const campaign = await getCampaign(id);
  if (!campaign) return null;
  if (campaign.status !== 'scheduled' && campaign.status !== 'sending') {
    throw Object.assign(new Error(`Cannot cancel a campaign that is ${campaign.status}`), { code: 'CAMPAIGN_NOT_CANCELLABLE' });
  }
  const { rows } = await db.query(
    `UPDATE email_campaigns SET status='cancelled', cancelled_at=NOW(), cancelled_by=$2 WHERE id=$1 RETURNING *`,
    [id, cancelledBy]
  );
  // Any not-yet-claimed recipient is marked skipped for a clean dashboard —
  // an already-'processing'/'sent' row is never touched (an email already
  // sent cannot be un-sent).
  await db.query(
    `UPDATE email_campaign_recipients SET status='skipped', skip_reason='campaign_cancelled' WHERE campaign_id=$1 AND status='queued'`,
    [id]
  );
  return rows[0];
}

// ── Test sends — never touch recipient rows, the activity timeline, or
// campaign status; DO count toward the shared daily send tracker (a real
// Gmail send either way). ──────────────────────────────────────────────
async function sendTestEmails(id, { toEmails, sentBy }) {
  const campaign = await getCampaign(id);
  if (!campaign) throw Object.assign(new Error('Campaign not found'), { code: 'NOT_FOUND' });
  const targets = (Array.isArray(toEmails) ? toEmails : [toEmails]).map((e) => String(e || '').trim()).filter(Boolean);
  if (!targets.length) throw Object.assign(new Error('At least one test recipient email is required'), { code: 'NO_TEST_RECIPIENTS' });

  const results = [];
  for (const to of targets) {
    if (!isValidEmail(to)) { results.push({ to, ok: false, error: 'invalid_email' }); continue; }
    try {
      const ownerRow = await db.query(`SELECT display_name FROM owners WHERE lower(email) = lower($1)`, [to]);
      const firstName = (ownerRow.rows[0]?.display_name || '').split(' ')[0] || 'there';
      const rendered = await campaignTemplates.renderCampaignEmail({
        subject: `[TEST] ${campaign.subject}`,
        bodyHtml: campaign.body_html,
        bodyText: campaign.body_text,
        firstName,
        unsubscribeUrl: `${crmUrl.getCrmBaseUrl()}/email-campaigns`, // a real test send never unsubscribes anyone — points back at the CRM instead of a live per-recipient link that doesn't exist for a test
      });
      const result = await emailService.send({
        to, subject: rendered.subject, htmlBody: rendered.html, textBody: rendered.text,
        idempotencyKey: `campaign-test:${id}:${to}:${Date.now()}`,
        role: 'campaign_test', fromName: 'EC Construction Group',
        // Explicit, auditable Reply-To (never a no-reply address): the
        // ONE real, monitored Gmail inbox this CRM already sends every
        // other customer-facing email from — a reply lands there exactly
        // like a reply to any other CRM email already does.
        replyTo: emailService.defaultSender(),
      });
      // emailService.send() itself records every genuine send into the
      // shared daily tracker now — never double-count here. It also does
      // NOT throw on a refused send (e.g. a confirmed hard bounce) — a
      // real bug fixed here (December 2026): this previously reported
      // ok:true unconditionally, which would have told whoever triggered
      // this test send that it succeeded even when Gmail never actually
      // accepted it.
      if (result.ok) {
        results.push({ to, ok: true, gmailMessageId: result.gmailMessageId });
      } else {
        results.push({ to, ok: false, error: result.suppressed ? `suppressed: ${result.reason}` : (result.error || 'send refused') });
      }
    } catch (e) {
      results.push({ to, ok: false, error: e.message });
    }
  }
  return results;
}

// ── The claim-and-send drain loop (per campaign) ──────────────────────────
async function drainCampaignQueue(campaignId, { maxBatch } = {}) {
  const batchSize = maxBatch || sendBatchSize();
  let sentThisDrain = 0;
  let failedThisDrain = 0;

  for (let i = 0; i < batchSize; i++) {
    const campaign = await getCampaign(campaignId);
    if (!campaign || campaign.status !== 'sending') break; // cancelled or otherwise no longer sendable

    const capacity = await dailySendTracker.checkDailyCapacity();
    if (!capacity.allowed) {
      console.warn(`[email-campaign] daily send cap reached (${capacity.sentToday}/${capacity.cap}) — pausing campaign ${campaignId} until it resets`);
      break;
    }

    const candidate = await db.query(
      `SELECT id FROM email_campaign_recipients WHERE campaign_id = $1 AND status = 'queued' AND excluded_manually = FALSE ORDER BY created_at LIMIT 1`,
      [campaignId]
    );
    if (!candidate.rows.length) break; // queue drained

    const claim = await db.query(
      `UPDATE email_campaign_recipients r SET status = 'processing', attempts = attempts + 1
         WHERE r.id = $1 AND r.status = 'queued' AND r.excluded_manually = FALSE
           AND EXISTS (SELECT 1 FROM email_campaigns c WHERE c.id = r.campaign_id AND c.status = 'sending')
         RETURNING *`,
      [candidate.rows[0].id]
    );
    if (!claim.rows.length) continue; // lost the race to another process/tick — try the next candidate
    const recipient = claim.rows[0];

    // Recheck unsubscribe/suppression status immediately before sending —
    // never trust the snapshot taken when the recipient list was built,
    // since time may have passed (a scheduled campaign) or another
    // campaign's unsubscribe click may have landed since.
    const suppressionCheck = await recipients.getSuppressionMap([recipient.email]);
    if (suppressionCheck.has(recipient.email)) {
      const reason = suppressionCheck.get(recipient.email);
      await db.query(
        `UPDATE email_campaign_recipients SET status='skipped', skip_reason=$2 WHERE id=$1`,
        [recipient.id, reason === 'hard_bounce' ? 'hard_bounce' : (reason === 'unsubscribe' ? 'unsubscribed' : 'suppressed')]
      );
      continue;
    }
    if (!isValidEmail(recipient.email)) {
      await db.query(`UPDATE email_campaign_recipients SET status='skipped', skip_reason='invalid_email' WHERE id=$1`, [recipient.id]);
      continue;
    }

    try {
      const rendered = await campaignTemplates.renderCampaignEmail({
        subject: campaign.subject,
        bodyHtml: campaign.body_html,
        bodyText: campaign.body_text,
        firstName: recipient.first_name,
        unsubscribeUrl: unsubscribeUrlFor(recipient.id),
      });
      const result = await emailService.send({
        to: recipient.email, subject: rendered.subject, htmlBody: rendered.html, textBody: rendered.text,
        idempotencyKey: `campaign:${recipient.id}`,
        role: 'campaign', fromName: 'EC Construction Group',
        // Explicit, auditable Reply-To (never a no-reply address) — see
        // sendTestEmails' identical comment above.
        replyTo: emailService.defaultSender(),
      });
      // emailService.send() does NOT throw on a refused send (e.g. a
      // narrow race against the pre-send suppression recheck above, or
      // any other suppression condition it independently enforces) — it
      // returns { ok: false, suppressed: true, reason } instead. A
      // production bug found and fixed here (December 2026): this
      // branch previously assumed success unconditionally and marked
      // EVERY outcome — including a refused, never-actually-sent
      // message — as status='sent'. No email was ever delivered to a
      // bad address by that bug (emailService's own universal gate
      // still refused the real Gmail call), but the recipient row and
      // the sentThisDrain count were wrong. Provider ACCEPTANCE
      // (result.ok / a real gmailMessageId) is the only thing 'sent'
      // here ever means — never conflated with actual delivery or inbox
      // placement, which this system has no visibility into at all.
      if (!result.ok) {
        const skipReason = result.suppressed ? (result.reason === 'hard_bounce' ? 'hard_bounce' : 'suppressed') : null;
        await db.query(
          `UPDATE email_campaign_recipients SET status=$2, skip_reason=$3, last_error=$4 WHERE id=$1`,
          [recipient.id, skipReason ? 'skipped' : 'failed', skipReason, result.error || 'send refused (not suppressed, not ok)']
        );
        await recordActivity(recipient, campaign, { status: skipReason ? 'skipped' : 'failed', error: result.error || skipReason, sentBy: campaign.approved_by || campaign.created_by });
        failedThisDrain++;
      } else {
        await db.query(
          `UPDATE email_campaign_recipients SET status='sent', sent_at=NOW(), gmail_message_id=$2, idempotency_key=$3 WHERE id=$1`,
          [recipient.id, result.gmailMessageId, `campaign:${recipient.id}`]
        );
        // emailService.send() itself records every genuine send into the
        // shared daily tracker now — never double-count here.
        await recordActivity(recipient, campaign, { status: 'sent', sentBy: campaign.approved_by || campaign.created_by });
        sentThisDrain++;
      }
    } catch (e) {
      // emailService.send() already retries transient Gmail errors
      // internally (bounded, with backoff) before throwing — a thrown
      // error here is already a TERMINAL failure for this recipient, not
      // a transient one to re-queue across future ticks.
      await db.query(`UPDATE email_campaign_recipients SET status='failed', last_error=$2 WHERE id=$1`, [recipient.id, String(e.message || e).slice(0, 1000)]);
      await recordActivity(recipient, campaign, { status: 'failed', error: e.message, sentBy: campaign.approved_by || campaign.created_by });
      failedThisDrain++;
    }

    if (sendPacingMs() > 0) await sleep(sendPacingMs());
  }

  await maybeCompleteCampaign(campaignId);
  return { sent: sentThisDrain, failed: failedThisDrain };
}

async function recordActivity(recipient, campaign, { status, error, sentBy }) {
  try {
    const content = status === 'sent'
      ? `Campaign email sent: "${campaign.name}" — subject: "${campaign.subject}"`
      : `Campaign email FAILED to send: "${campaign.name}" — subject: "${campaign.subject}" — ${error || 'unknown error'}`;
    await db.query(
      `INSERT INTO activities (lead_id, type, content, author, source, metadata)
       VALUES ($1, 'email', $2, $3, 'manual', $4)`,
      [recipient.lead_id, content, sentBy || 'system', JSON.stringify({
        campaign_id: campaign.id,
        campaign_name: campaign.name,
        subject: campaign.subject,
        delivery_status: status,
        error_message: error || null,
      })]
    );
  } catch (e) {
    console.warn('[email-campaign] activity log failed (non-fatal):', e.message);
  }
}

async function maybeCompleteCampaign(campaignId) {
  const remaining = await db.query(
    `SELECT COUNT(*)::int AS n FROM email_campaign_recipients WHERE campaign_id = $1 AND status = 'queued' AND excluded_manually = FALSE`,
    [campaignId]
  );
  if (remaining.rows[0].n > 0) return;
  const { rows } = await db.query(
    `UPDATE email_campaigns SET status='completed', completed_at=NOW() WHERE id=$1 AND status='sending' RETURNING *`,
    [campaignId]
  );
  if (rows.length) await notifyCampaignCompletion(rows[0]);
}

// ── Completion notification — DIRECTLY addresses the two campaign
// managers (never the generic staff-broadcast notification-category
// mechanism, which would silently exclude Michelle per her existing
// single-category policy — this notification is inherently "to the people
// who run campaigns," not an opt-in/opt-out staff broadcast). ─────────────
async function notifyCampaignCompletion(campaign) {
  if (campaign.completion_notified_at) return; // already notified
  try {
    const counts = await recipients.getRecipientCounts(campaign.id);
    const recipientsList = require('./notificationRecipients');
    const protectedEmails = await recipientsList.getProtectedAdminEmails();
    const to = [...protectedEmails];
    if (!to.length) return;
    const hasFailures = counts.failed > 0 || counts.bounced > 0;
    const subject = hasFailures
      ? `Campaign completed with issues: ${campaign.name}`
      : `Campaign completed: ${campaign.name}`;
    const bodyText = `The email campaign "${campaign.name}" has finished sending.\n\n` +
      `Sent: ${counts.sent}\nFailed: ${counts.failed}\nBounced: ${counts.bounced}\n` +
      `Unsubscribed: ${counts.unsubscribed}\nSkipped: ${counts.skipped}\n\n` +
      `View the full campaign report in the CRM: ${crmUrl.getCrmBaseUrl()}/email-campaigns/${campaign.id}`;
    await emailService.send({
      to, subject, htmlBody: `<pre style="font-family:Arial,sans-serif;white-space:pre-wrap;">${campaignTemplates.esc(bodyText)}</pre>`,
      textBody: bodyText,
      idempotencyKey: `campaign-complete:${campaign.id}`,
      role: 'campaign_completion_notice', fromName: 'EC Construction Group',
    });
    await db.query(`UPDATE email_campaigns SET completion_notified_at = NOW() WHERE id = $1`, [campaign.id]);
  } catch (e) {
    console.warn('[email-campaign] completion notification failed (non-fatal):', e.message);
  }
}

// ── Cron entry point ───────────────────────────────────────────────────────
/** Promotes any due 'scheduled' campaigns to 'sending', then drains every currently-'sending' campaign's queue by one bounded batch. Cross-process re-entrancy-safe via a non-blocking advisory lock — an overlapping tick (a prior one still running, or another replica) simply skips rather than racing. */
async function processQueuedCampaigns() {
  const { skipped, result } = await tryWithAdvisoryLock(db.pool, ADVISORY_LOCK_NAMESPACE, 'email-campaign-send', async () => {
    const due = await db.query(
      `UPDATE email_campaigns SET status='sending', sending_started_at=NOW() WHERE status='scheduled' AND scheduled_at <= NOW() RETURNING id`
    );
    const sending = await db.query(`SELECT id FROM email_campaigns WHERE status = 'sending'`);
    const summary = [];
    for (const row of sending.rows) {
      try {
        const r = await drainCampaignQueue(row.id);
        summary.push({ campaignId: row.id, ...r });
      } catch (e) {
        console.error(`[email-campaign] drain failed for ${row.id}:`, e.message);
        summary.push({ campaignId: row.id, error: e.message });
      }
    }
    return { promoted: due.rows.length, drained: summary };
  });
  if (skipped) return { skipped: true };
  return { skipped: false, ...result };
}

module.exports = {
  createCampaign,
  getCampaign,
  listCampaigns,
  updateCampaign,
  duplicateCampaign,
  deleteCampaign,
  rebuildRecipients,
  confirmCampaign,
  cancelCampaign,
  sendTestEmails,
  drainCampaignQueue,
  processQueuedCampaigns,
  computeContentHash,
  unsubscribeUrlFor,
  verifyUnsubscribeToken,
  isEditableStatus,
};
