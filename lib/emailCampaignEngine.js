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
 *                sending -> failed (a catastrophic, non-per-recipient
 *                  failure, OR an automatic suspension by
 *                  checkBounceRateAndMaybeSuspend when this campaign's
 *                  own confirmed hard-bounce rate, transport-failure
 *                  rate, or a run of consecutive provider rejections
 *                  crosses a threshold; failure_reason distinguishes
 *                  which. Never resumes on its own.)
 *                failed -> sending (ONLY via resumeSuspendedCampaign — an
 *                  explicit, human-reviewed action requiring a non-empty
 *                  review note; never automatic.)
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

// ── Campaign health circuit breaker (December 2026, strengthened) ────────
// Round 1 used a single generic 30% failure threshold. The business's own
// reference point -- the Dec 14 holiday campaign's ~26% confirmed
// permanent-bounce rate -- would NOT have tripped that. This replaces it
// with a CONFIRMED-HARD-BOUNCE-specific pair of thresholds (2%
// warn+throttle, 5% suspend) plus absolute-count safeguards that fire
// regardless of sample size, a separate tighter check for Gmail itself
// actively rejecting sends ("abnormal provider rejection"), dynamic
// throttling, asynchronous (post-acceptance) bounce association back to
// the originating campaign, and an explicit human-reviewed resume path.
// Looks only at outcomes a CAMPAIGN has produced -- never the
// transactional-email paths (reminders, estimate follow-ups, the Sold
// welcome email), which this breaker has no visibility into at all.
//
// "Confirmed hard bounce" = EITHER a recipient this campaign pre-emptively
// refused to send to because the address was ALREADY a known hard bounce
// (status='skipped', skip_reason='hard_bounce') OR one Gmail accepted that
// a LATER, asynchronous bounce notification subsequently confirmed
// (status='bounced' -- see recordAsyncBounceForCampaign). Both represent
// the same real-world fact: an address on this list that genuinely does
// not work, not a transient Gmail error.
function hardBounceWarnRate() {
  const n = parseFloat(process.env.EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_WARN_RATE);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.02; // 2%
}
function hardBounceSuspendRate() {
  const n = parseFloat(process.env.EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_SUSPEND_RATE);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.05; // 5%
}
function hardBounceRateMinSample() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_MIN_SAMPLE, 10);
  return Number.isFinite(n) && n > 0 ? n : 50;
}
// Absolute-count safeguards apply regardless of sample size -- a small
// batch with a handful of real bounces must not wait for a big sample
// before the percentage math is trusted.
function hardBounceAbsoluteWarnCount() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_ABS_WARN, 10);
  return Number.isFinite(n) && n > 0 ? n : 3;
}
function hardBounceAbsoluteSuspendCount() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_ABS_SUSPEND, 10);
  return Number.isFinite(n) && n > 0 ? n : 10;
}
// Separate, tighter "abnormal provider rejection" signal -- Gmail itself
// erroring on the send attempt (status='failed'), never a recipient-list
// quality concern. A short run of consecutive failures trips it
// immediately -- the signature of Gmail actively rejecting this account's
// traffic, which must never wait for a large sample to notice.
function transportFailureMinSample() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_BREAKER_MIN_SAMPLE, 10);
  return Number.isFinite(n) && n > 0 ? n : 20;
}
function transportFailureRate() {
  const n = parseFloat(process.env.EMAIL_CAMPAIGN_BREAKER_FAILURE_RATE);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.3; // 30%
}
function consecutiveFailureSuspendCount() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_BREAKER_CONSECUTIVE_FAILURES, 10);
  return Number.isFinite(n) && n > 0 ? n : 5;
}
// Inter-batch cooldown -- "send campaigns in controlled batches with
// sufficient time to detect emerging problems." Zero for a campaign's
// very first batch (keeps the existing "Send Now" responsiveness), then
// this long between every subsequent batch for the SAME campaign, scaled
// up further by throttle_multiplier once a warning has fired -- long
// enough that the bounce-detection poll's own cadence has a real chance
// to report back before the next batch goes out.
function baseInterBatchCooldownMs() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_INTER_BATCH_COOLDOWN_MS, 10);
  return Number.isFinite(n) && n >= 0 ? n : 15 * 60 * 1000; // 15 minutes
}
function maxThrottleMultiplier() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_MAX_THROTTLE_MULTIPLIER, 10);
  return Number.isFinite(n) && n > 0 ? n : 8;
}

async function fetchCampaignOutcomeCounts(campaignId) {
  const { rows } = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'sent')                                    AS sent_n,
       COUNT(*) FILTER (WHERE status = 'bounced')                                 AS async_bounce_n,
       COUNT(*) FILTER (WHERE status = 'skipped' AND skip_reason = 'hard_bounce') AS preemptive_hard_bounce_n,
       COUNT(*) FILTER (WHERE status = 'failed')                                  AS transport_failed_n
     FROM email_campaign_recipients WHERE campaign_id = $1`,
    [campaignId]
  );
  const r = rows[0] || {};
  const sentN = Number(r.sent_n || 0);
  const asyncBounceN = Number(r.async_bounce_n || 0);
  const preemptiveHardBounceN = Number(r.preemptive_hard_bounce_n || 0);
  const transportFailedN = Number(r.transport_failed_n || 0);
  const hardBounceN = asyncBounceN + preemptiveHardBounceN;
  // Everyone this campaign has either reached or recognized as
  // undeliverable so far -- the denominator for the hard-bounce rate.
  const hardBounceDenominator = sentN + hardBounceN + transportFailedN;
  return { sentN, asyncBounceN, preemptiveHardBounceN, transportFailedN, hardBounceN, hardBounceDenominator };
}

/**
 * Checked after every single synchronous send attempt AND whenever an
 * asynchronous bounce is matched back to a still-sending campaign (see
 * recordAsyncBounceForCampaign). Returns { action: 'none'|'warn'|'suspend',
 * ...detail } and performs the actual throttle/suspend side effect
 * itself -- callers only need .action to decide whether to stop draining.
 * Never throws.
 */
async function checkBounceRateAndMaybeSuspend(campaignId, { consecutiveFailures = 0 } = {}) {
  try {
    const campaignRow = (await db.query(`SELECT * FROM email_campaigns WHERE id=$1`, [campaignId])).rows[0];
    if (!campaignRow || campaignRow.status !== 'sending') return { action: 'none' };

    const counts = await fetchCampaignOutcomeCounts(campaignId);

    // 1) Abnormal provider rejection -- Gmail itself refusing sends.
    if (consecutiveFailures >= consecutiveFailureSuspendCount()) {
      return suspendCampaign(campaignRow, {
        reason: `auto_suspended_provider_rejection: ${consecutiveFailures} consecutive send failures in a row -- Gmail appears to be actively rejecting this account's traffic`,
        detail: { consecutiveFailures },
      });
    }
    const transportAttempted = counts.sentN + counts.transportFailedN;
    if (transportAttempted >= transportFailureMinSample()) {
      const transportRate = counts.transportFailedN / transportAttempted;
      if (transportRate >= transportFailureRate()) {
        return suspendCampaign(campaignRow, {
          reason: `auto_suspended_high_failure_rate: ${counts.transportFailedN}/${transportAttempted} send attempts failed (${Math.round(transportRate * 100)}%, threshold ${Math.round(transportFailureRate() * 100)}%)`,
          detail: { transportFailedN: counts.transportFailedN, transportAttempted, transportRate },
        });
      }
    }

    // 2) Confirmed hard-bounce rate -- the recipient-list-quality concern
    // this strengthened pass was built for.
    const { hardBounceN, hardBounceDenominator } = counts;
    const rate = hardBounceDenominator > 0 ? hardBounceN / hardBounceDenominator : 0;
    const suspendTripped = hardBounceN >= hardBounceAbsoluteSuspendCount()
      || (hardBounceDenominator >= hardBounceRateMinSample() && rate >= hardBounceSuspendRate());
    if (suspendTripped) {
      return suspendCampaign(campaignRow, {
        reason: `auto_suspended_hard_bounce_rate: ${hardBounceN}/${hardBounceDenominator} confirmed hard bounces (${Math.round(rate * 100)}%, threshold ${Math.round(hardBounceSuspendRate() * 100)}% or ${hardBounceAbsoluteSuspendCount()} absolute)`,
        detail: { hardBounceN, hardBounceDenominator, rate },
      });
    }
    const warnTripped = hardBounceN >= hardBounceAbsoluteWarnCount()
      || (hardBounceDenominator >= hardBounceRateMinSample() && rate >= hardBounceWarnRate());
    if (warnTripped && campaignRow.throttle_multiplier < maxThrottleMultiplier()) {
      return throttleCampaign(campaignRow, { hardBounceN, hardBounceDenominator, rate });
    }
    return { action: 'none' };
  } catch (e) {
    console.warn('[email-campaign] health-check breaker failed (non-fatal, send continues):', e.message);
    return { action: 'none' };
  }
}

async function suspendCampaign(campaignRow, { reason, detail }) {
  const { rows: updated } = await db.query(
    `UPDATE email_campaigns SET status='failed', failure_reason=$2 WHERE id=$1 AND status='sending' RETURNING *`,
    [campaignRow.id, reason]
  );
  if (!updated.length) return { action: 'none' }; // already suspended/cancelled/completed by a concurrent check
  console.error(`[email-campaign] AUTO-SUSPENDED campaign ${campaignRow.id}: ${reason}`);
  await notifyCampaignHealthEvent(updated[0], { kind: 'suspend', reason, detail }).catch((e) =>
    console.warn('[email-campaign] auto-suspension alert failed (non-fatal):', e.message)
  );
  return { action: 'suspend', reason, detail };
}

async function throttleCampaign(campaignRow, detail) {
  const nextMultiplier = Math.min(campaignRow.throttle_multiplier * 2, maxThrottleMultiplier());
  const { rows: updated } = await db.query(
    `UPDATE email_campaigns SET throttle_multiplier=$2 WHERE id=$1 AND status='sending' AND throttle_multiplier < $2 RETURNING *`,
    [campaignRow.id, nextMultiplier]
  );
  if (!updated.length) return { action: 'none' }; // already at/past this multiplier, or no longer sending
  const reason = `hard_bounce_rate_warning: ${detail.hardBounceN}/${detail.hardBounceDenominator} confirmed hard bounces (${Math.round(detail.rate * 100)}%) -- throttling to ${nextMultiplier}x the normal inter-batch delay`;
  console.warn(`[email-campaign] THROTTLING campaign ${campaignRow.id}: ${reason}`);
  await notifyCampaignHealthEvent(updated[0], { kind: 'warn_throttle', reason, detail }).catch((e) =>
    console.warn('[email-campaign] throttle-warning alert failed (non-fatal):', e.message)
  );
  return { action: 'warn', reason, detail, throttleMultiplier: nextMultiplier };
}

async function notifyCampaignHealthEvent(campaign, { kind, reason, detail }) {
  const recipientsList = require('./notificationRecipients');
  const protectedEmails = [...(await recipientsList.getProtectedAdminEmails())];
  if (!protectedEmails.length) return;
  const subject = kind === 'suspend'
    ? `Campaign auto-suspended — abnormal bounce/failure rate: ${campaign.name}`
    : `Campaign warning — elevated hard-bounce rate, now throttled: ${campaign.name}`;
  const body = kind === 'suspend'
    ? `<p>The email campaign "<strong>${campaign.name}</strong>" was automatically stopped partway through sending.</p>
       <p>${reason}</p>
       <p>No further recipients will be sent to automatically. This requires an explicit, reviewed resume before it can continue — review the campaign's recipient list and failure details in the Email Campaigns page, then either resume it there after confirming what happened, or create a corrected campaign.</p>`
    : `<p>The email campaign "<strong>${campaign.name}</strong>" is showing a higher-than-expected confirmed hard-bounce rate while still sending.</p>
       <p>${reason}</p>
       <p>Sending has NOT stopped, but has been automatically slowed down to give you time to review the recipient list before it reaches the 5% suspension threshold. No action is required unless you want to investigate or stop it yourself.</p>`;
  await emailService.send({
    to: protectedEmails,
    subject,
    htmlBody: body,
    idempotencyKey: `campaign-health:${kind}:${campaign.id}:${campaign.throttle_multiplier}`,
    role: 'campaign_health_alert',
    fromName: 'EC Construction Group CRM',
    replyTo: emailService.defaultSender(),
  });
}

/**
 * Called from lib/emailBounceDetection.js the moment an asynchronous
 * (post-acceptance) permanent bounce is confirmed for an address --
 * matches the MOST RECENT 'sent' recipient row for this email across
 * every campaign in the last 30 days (a bounce arriving weeks after an
 * unrelated, long-since-cleaned-up send is not reliably attributable to
 * it) and re-evaluates that campaign's health immediately, even if it is
 * no longer the one actively sending at this exact moment -- a burst of
 * delayed bounces can push an active campaign over a threshold with no
 * NEW synchronous send happening in between. A matched campaign that has
 * already finished sending is a safe no-op (checkBounceRateAndMaybeSuspend
 * itself only acts on status='sending'). Never throws.
 */
async function recordAsyncBounceForCampaign(email, { reason } = {}) {
  try {
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized) return [];
    const { rows } = await db.query(
      `UPDATE email_campaign_recipients r SET status = 'bounced', bounce_detected_at = NOW(), skip_reason = $2
         WHERE r.id = (
           SELECT id FROM email_campaign_recipients
           WHERE lower(email) = $1 AND status = 'sent' AND sent_at > NOW() - INTERVAL '30 days'
           ORDER BY sent_at DESC LIMIT 1
         )
       RETURNING campaign_id`,
      [normalized, reason || 'hard_bounce']
    );
    const touchedCampaignIds = [];
    for (const row of rows) {
      touchedCampaignIds.push(row.campaign_id);
      await checkBounceRateAndMaybeSuspend(row.campaign_id).catch((e) =>
        console.warn('[email-campaign] async-bounce health re-check failed (non-fatal):', e.message)
      );
    }
    return touchedCampaignIds;
  } catch (e) {
    console.warn('[email-campaign] recordAsyncBounceForCampaign failed (non-fatal):', e.message);
    return [];
  }
}

/**
 * Explicit, human-reviewed resume of a campaign the breaker suspended --
 * "Require a review before resuming a suspended campaign." Requires a
 * non-empty reviewNote as evidence a person actually looked at it, never
 * an automatic or bare-confirmation resume. Resets throttle_multiplier
 * back to 1 (a fresh start) but keeps failure_reason/resumed_by/
 * resumed_at/resume_review_note as a permanent record of what happened
 * and why a human chose to continue anyway.
 */
async function resumeSuspendedCampaign(id, { resumedBy, reviewNote }) {
  if (!resumedBy) throw Object.assign(new Error('resumedBy is required'), { code: 'MISSING_RESUMED_BY' });
  if (!reviewNote || !String(reviewNote).trim()) {
    throw Object.assign(new Error('A review note is required to resume a suspended campaign'), { code: 'MISSING_REVIEW_NOTE' });
  }
  const campaign = await getCampaign(id);
  if (!campaign) throw Object.assign(new Error('Campaign not found'), { code: 'NOT_FOUND' });
  if (campaign.status !== 'failed') {
    throw Object.assign(new Error(`Cannot resume a campaign that is ${campaign.status} (only an auto-suspended campaign can be resumed)`), { code: 'CAMPAIGN_NOT_SUSPENDED' });
  }
  const { rows } = await db.query(
    `UPDATE email_campaigns SET status='sending', throttle_multiplier=1, resumed_by=$2, resumed_at=NOW(), resume_review_note=$3
       WHERE id=$1 RETURNING *`,
    [id, resumedBy, String(reviewNote).trim()]
  );
  drainCampaignQueue(id).catch((e) => console.error(`[email-campaign] resumed-campaign drain failed for ${id}:`, e.message));
  return rows[0];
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
  let consecutiveFailures = 0;

  // Inter-batch cooldown -- "controlled batches with sufficient time to
  // detect emerging problems." last_batch_sent_at is only set once a
  // batch has actually sent/attempted something, so a campaign's very
  // first batch always proceeds immediately (preserves the existing
  // "Send Now" responsiveness); every batch after that must wait out the
  // cooldown, scaled up further once throttle_multiplier has risen.
  const campaignBefore = await getCampaign(campaignId);
  if (campaignBefore && campaignBefore.status === 'sending' && campaignBefore.last_batch_sent_at) {
    const cooldownMs = baseInterBatchCooldownMs() * campaignBefore.throttle_multiplier;
    const elapsedMs = Date.now() - new Date(campaignBefore.last_batch_sent_at).getTime();
    if (elapsedMs < cooldownMs) {
      return { sent: 0, failed: 0, waiting: true, nextBatchAllowedAt: new Date(new Date(campaignBefore.last_batch_sent_at).getTime() + cooldownMs).toISOString() };
    }
  }

  for (let i = 0; i < batchSize; i++) {
    const campaign = await getCampaign(campaignId);
    if (!campaign || campaign.status !== 'sending') break; // cancelled, suspended, or otherwise no longer sendable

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
        if (!skipReason) {
          consecutiveFailures++;
          if ((await checkBounceRateAndMaybeSuspend(campaignId, { consecutiveFailures })).action === 'suspend') break;
        } else {
          // A pre-emptively skipped (already-known-bad) recipient is the
          // safety system working correctly, not a sign of an abnormal
          // provider rejection -- it never counts toward a consecutive
          // run of genuine transport failures. It DOES still feed the
          // confirmed-hard-bounce rate (skip_reason='hard_bounce'), so
          // the check still runs, just without bumping that counter.
          if ((await checkBounceRateAndMaybeSuspend(campaignId, { consecutiveFailures: 0 })).action === 'suspend') break;
        }
      } else {
        consecutiveFailures = 0;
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
      consecutiveFailures++;
      if ((await checkBounceRateAndMaybeSuspend(campaignId, { consecutiveFailures })).action === 'suspend') break;
    }

    if (sendPacingMs() > 0) await sleep(sendPacingMs());
  }

  if (sentThisDrain + failedThisDrain > 0) {
    await db.query(`UPDATE email_campaigns SET last_batch_sent_at=NOW() WHERE id=$1`, [campaignId]);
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
  checkBounceRateAndMaybeSuspend,
  recordAsyncBounceForCampaign,
  resumeSuspendedCampaign,
  hardBounceWarnRate,
  hardBounceSuspendRate,
  hardBounceRateMinSample,
  hardBounceAbsoluteWarnCount,
  hardBounceAbsoluteSuspendCount,
  transportFailureMinSample,
  transportFailureRate,
  consecutiveFailureSuspendCount,
  baseInterBatchCooldownMs,
  maxThrottleMultiplier,
};
