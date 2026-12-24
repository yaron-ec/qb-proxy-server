/* eslint-disable no-undef */
/**
 * emailBounceDetection — automatic, async detection of real Gmail bounce
 * notifications ("Delivery Status Notification (Failure)" from Gmail's
 * own mail delivery subsystem), closing the gap a pre-send suppression
 * gate alone cannot close: a hard bounce is only KNOWN after Gmail has
 * already accepted and attempted the send — the gate protects every send
 * AFTER a bounce is recorded, but something has to actually discover the
 * bounce in the first place.
 *
 * Mirrors lib/estimateFollowupReplyDetection.js's already-production-
 * proven checkpointed users.history.list pattern (NO new Gmail OAuth
 * scope — gmail.readonly is already granted for this mailbox), with one
 * deliberate difference: this poll does NOT restrict to `labelId: 'INBOX'`.
 * Live production evidence (Gmail search, Dec 2026) confirmed every real
 * bounce notification for this mailbox lands in TRASH — an existing Gmail
 * filter auto-trashes automated "Delivery Status Notification" mail —
 * so an INBOX-only poll would silently never see a single one. This poll
 * therefore scans history across every label.
 *
 * Recipient extraction: Gmail's own bounce body always leads with a
 * plain-language sentence naming the failed address — e.g. "Your message
 * wasn't delivered to X because the domain Y couldn't be found." — which
 * fits well within the `snippet` field Gmail's API returns on every
 * messages.get call regardless of requested format, so no extra
 * full-body fetch/MIME-walk is needed. `extractFailedRecipient` tries the
 * exact Gmail phrasing first, then a generic "first email address in the
 * snippet" fallback for other MTAs' own bounce wording. When extraction
 * finds no address at all, the message is recorded in
 * email_bounce_unparsed for manual review — NEVER guessed, mirroring this
 * codebase's established "never guess on ambiguity" convention
 * (estimate_followup_ambiguous_replies' own precedent).
 *
 * Classification reuses lib/emailSuppression.js#classifyBounceReason — the
 * exact same permanent-vs-temporary heuristic the one-time historical
 * backfill script already used — so "what counts as a real hard bounce"
 * can never silently diverge between the two.
 *
 * DELIBERATELY ENABLED BY DEFAULT (unlike this codebase's usual "default
 * off, explicit opt-in" convention for a new automated Gmail-polling
 * feature — e.g. estimate-followup reply detection, SMS automation).
 * Those precedents exist specifically to gate a feature that could start
 * sending something CUSTOMER-FACING the moment it activates. This feature
 * never sends anything to anyone — its only side effect is classifying an
 * address already proven undeliverable and writing that to our OWN
 * suppression tables (which in turn only ever prevents a future send,
 * never causes one). There is no customer-facing blast radius to gate
 * behind an opt-in flag, and the explicit request this was built against
 * requires it to be live and verified, not held pending a further manual
 * activation step. EMAIL_BOUNCE_DETECTION_DISABLED is kept as an
 * operator-controlled emergency OFF switch (default unset = enabled).
 */
'use strict';

const db = require('../db/client');
const gmail = require('./gmailSender');
const emailSuppression = require('./emailSuppression');
// Reuses the SAME mailbox constant lib/estimateFollowupReplyDetection.js
// already resolves (GMAIL_FROM_ADDRESS, with that module's own established
// default) rather than re-deriving it a second place.
const { MAILBOX } = require('./estimateFollowupReplyDetection');

const STALE_AFTER_MS = 90 * 60 * 1000; // 90 min = 3 reminder-worker ticks
const DEGRADED_AFTER_MS = 4 * 60 * 60 * 1000; // 4 hours
const FAILURE_THRESHOLD_DEGRADED = 2;
const FAILURE_THRESHOLD_UNHEALTHY = 5;
const MAX_HISTORY_PAGES = 5; // bounded, mirrors estimateFollowupReplyDetection.js's own convention

const BOUNCE_FROM_PATTERNS = [/^mailer-daemon@/i, /^postmaster@/i, /^mail-delivery-subsystem@/i, /^bounces?@/i];
const BOUNCE_SUBJECT_PATTERNS = [
  /^delivery status notification/i, /^undeliverable/i, /^mail delivery failed/i,
  /^undelivered mail returned to sender/i, /^returned mail/i, /^failure notice/i,
];

function bounceDetectionEnabled() {
  return process.env.EMAIL_BOUNCE_DETECTION_DISABLED !== 'true';
}

function headerValue(payload, name) {
  const headers = (payload && payload.headers) || [];
  const found = headers.find((h) => h.name && h.name.toLowerCase() === name.toLowerCase());
  return found ? found.value : '';
}

function extractEmailAddress(headerVal) {
  if (!headerVal) return '';
  const m = String(headerVal).match(/<([^>]+)>/);
  return (m ? m[1] : String(headerVal)).trim();
}

function looksLikeBounce({ from, subject }) {
  const fromAddr = extractEmailAddress(from).toLowerCase();
  if (fromAddr && BOUNCE_FROM_PATTERNS.some((re) => re.test(fromAddr))) return true;
  if (subject && BOUNCE_SUBJECT_PATTERNS.some((re) => re.test(subject.trim()))) return true;
  return false;
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

/**
 * Pure: tries the exact Gmail "address not found" phrasing first, then a
 * generic "first email-looking substring in the text" fallback for other
 * bounce-message wording. Returns null (never guesses) when no address-
 * shaped substring is found at all.
 */
function extractFailedRecipient(snippet) {
  const text = String(snippet || '');
  const gmailPhrasing = text.match(/delivered to\s+([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i);
  if (gmailPhrasing) return gmailPhrasing[1].toLowerCase();
  const generic = text.match(EMAIL_RE);
  return generic ? generic[0].toLowerCase() : null;
}

async function gmailFetch(token, path, { query: q } = {}) {
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
  if (q) for (const [k, v] of Object.entries(q)) {
    if (Array.isArray(v)) { for (const item of v) url.searchParams.append(k, item); }
    else url.searchParams.set(k, v);
  }
  const res = await fetch(url.toString(), { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!res.ok) {
    let detail = '';
    try { detail = await res.text(); } catch { /* best-effort */ }
    if (res.status === 401) throw new gmail.GmailCredentialsError(`Gmail read 401: ${String(detail).slice(0, 200)}`);
    const err = new Error(`Gmail read ${res.status}: ${String(detail).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  try { return await res.json(); } catch { return {}; }
}

async function getCheckpointRow() {
  const { rows } = await db.query(`SELECT * FROM email_bounce_gmail_checkpoint WHERE mailbox = $1`, [MAILBOX]);
  return rows[0] || null;
}

async function ensureCheckpointRow() {
  const existing = await getCheckpointRow();
  if (existing) return existing;
  await db.query(
    `INSERT INTO email_bounce_gmail_checkpoint (mailbox, status) VALUES ($1, 'unhealthy') ON CONFLICT (mailbox) DO NOTHING`,
    [MAILBOX]
  );
  return getCheckpointRow();
}

function computeStatus(row) {
  if (!row || !row.last_success_at) return 'unhealthy';
  const ageMs = Date.now() - new Date(row.last_success_at).getTime();
  const failures = row.consecutive_failures || 0;
  if (ageMs > DEGRADED_AFTER_MS || failures >= FAILURE_THRESHOLD_UNHEALTHY) return 'unhealthy';
  if (ageMs > STALE_AFTER_MS || failures >= FAILURE_THRESHOLD_DEGRADED) return 'degraded';
  return 'healthy';
}

async function recordFailure(checkpoint, errMsg) {
  const failures = ((checkpoint && checkpoint.consecutive_failures) || 0) + 1;
  const status = failures >= FAILURE_THRESHOLD_UNHEALTHY ? 'unhealthy'
    : (failures >= FAILURE_THRESHOLD_DEGRADED ? 'degraded' : ((checkpoint && checkpoint.status) || 'unhealthy'));
  try {
    await db.query(
      `UPDATE email_bounce_gmail_checkpoint SET consecutive_failures=$2, status=$3, last_checked_at=NOW(), last_error=$4 WHERE mailbox=$1`,
      [MAILBOX, failures, status, String(errMsg).slice(0, 500)]
    );
  } catch (e) { console.warn('[email-bounce-detection] failed to record poll failure:', e.message); }
}

async function recordUnparsed({ messageId, threadId, subject, snippet, receivedAt }) {
  try {
    const receivedIso = receivedAt && !Number.isNaN(new Date(receivedAt).getTime()) ? new Date(receivedAt).toISOString() : null;
    await db.query(
      `INSERT INTO email_bounce_unparsed (gmail_message_id, gmail_thread_id, subject, snippet, received_at)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (gmail_message_id) DO NOTHING`,
      [messageId, threadId || null, subject || null, (snippet || '').slice(0, 1000), receivedIso]
    );
  } catch (e) { console.warn('[email-bounce-detection] failed to record unparsed bounce:', e.message); }
}

/**
 * First-ever poll for this mailbox: bootstraps from the mailbox's CURRENT
 * historyId — a bounce that arrived before this feature was first enabled
 * was never actionable anyway.
 */
async function bootstrapHistoryId(token) {
  const profile = await gmailFetch(token, 'profile');
  return profile.historyId;
}

/**
 * Processes one candidate message: confirms it is really a bounce, tries
 * to extract the failed recipient, classifies the bounce, and — only for
 * a genuinely PERMANENT bounce with a successfully extracted address —
 * calls the exact same recordHardBounce() every other suppression path
 * uses. Never throws — a per-message failure is best-effort (see
 * pollForBounces's own catch around each call).
 */
async function processCandidateMessage(token, messageId, results) {
  const msg = await gmailFetch(token, `messages/${messageId}`, {
    query: { format: 'metadata', metadataHeaders: ['From', 'Subject', 'Date'] },
  });
  const payload = msg.payload || {};
  const from = headerValue(payload, 'From');
  const subject = headerValue(payload, 'Subject') || '(no subject)';
  const dateHeader = headerValue(payload, 'Date');
  const threadId = msg.threadId;
  const snippet = msg.snippet || '';

  if (!looksLikeBounce({ from, subject })) {
    results.ignoredNotABounce++;
    return;
  }
  results.bouncesSeen++;

  const recipient = extractFailedRecipient(snippet);
  if (!recipient) {
    await recordUnparsed({ messageId, threadId, subject, snippet, receivedAt: dateHeader });
    results.unparsed++;
    return;
  }

  const classified = emailSuppression.classifyBounceReason(snippet);
  if (!classified.permanent) {
    results.temporary++;
    return;
  }

  await emailSuppression.recordHardBounce({
    email: recipient,
    reason: classified.reason,
    bounceDetail: snippet,
    source: 'automatic_gmail_bounce_detection',
  });
  // "Monitor asynchronous bounce notifications after Gmail accepts a
  // message... associate delayed bounces with their originating campaign
  // wherever reliably possible" (December 2026) — lazily required to
  // avoid a module-load-order dependency between this file and
  // lib/emailCampaignEngine.js, which has no reason to know about bounce
  // detection. A campaign currently still 'sending' has its own
  // hard-bounce-rate circuit breaker re-evaluated immediately as a
  // result — never only at the next synchronous send attempt.
  await require('./emailCampaignEngine').recordAsyncBounceForCampaign(recipient, { reason: classified.reason });
  results.processed++;
}

/**
 * Per-tick entry point (reminderWorker.js). Never throws — always returns
 * a result object; a failure is recorded onto the durable checkpoint
 * rather than crashing the worker tick.
 */
async function pollForBounces({ triggeredBy = 'cron' } = {}) {
  if (!bounceDetectionEnabled()) {
    return { ok: true, skipped: true, reason: 'disabled', triggeredBy };
  }
  const checkpoint = await ensureCheckpointRow();
  try {
    const token = await gmail.refreshAccessToken();

    if (!checkpoint.history_id) {
      const historyId = await bootstrapHistoryId(token);
      await db.query(
        `UPDATE email_bounce_gmail_checkpoint SET history_id=$2, status='healthy', consecutive_failures=0, last_checked_at=NOW(), last_success_at=NOW(), last_error=NULL WHERE mailbox=$1`,
        [MAILBOX, historyId]
      );
      return { ok: true, bootstrapped: true, historyId, triggeredBy };
    }

    const messageIds = new Set();
    let pageToken;
    let pages = 0;
    let newHistoryId = checkpoint.history_id;
    let historyGone = false;
    do {
      let page;
      try {
        page = await gmailFetch(token, 'history', {
          // Deliberately NO labelId filter — bounces land in TRASH, not
          // INBOX, for this mailbox; scanning every label is what makes
          // this poll actually see them.
          query: { startHistoryId: newHistoryId, historyTypes: 'messageAdded', ...(pageToken ? { pageToken } : {}) },
        });
      } catch (e) {
        if (e.status === 404) { historyGone = true; break; }
        throw e;
      }
      for (const h of (page.history || [])) {
        for (const added of (h.messagesAdded || [])) {
          if (added.message && added.message.id) messageIds.add(added.message.id);
        }
      }
      if (page.historyId) newHistoryId = page.historyId;
      pageToken = page.nextPageToken;
      pages++;
    } while (pageToken && pages < MAX_HISTORY_PAGES);

    if (historyGone) {
      const freshHistoryId = await bootstrapHistoryId(token);
      await db.query(
        `UPDATE email_bounce_gmail_checkpoint SET history_id=$2, status='degraded', consecutive_failures=0, last_checked_at=NOW(), last_success_at=NOW(), last_error=$3 WHERE mailbox=$1`,
        [MAILBOX, freshHistoryId, 'history_checkpoint_expired_resynced']
      );
      return { ok: true, resynced: true, historyId: freshHistoryId, triggeredBy };
    }

    const results = { messagesSeen: messageIds.size, bouncesSeen: 0, processed: 0, temporary: 0, unparsed: 0, ignoredNotABounce: 0 };
    for (const id of messageIds) {
      try {
        await processCandidateMessage(token, id, results);
      } catch (perMsgErr) {
        console.warn('[email-bounce-detection] per-message processing failed (best-effort):', perMsgErr.message);
      }
    }

    await db.query(
      `UPDATE email_bounce_gmail_checkpoint SET history_id=$2, status='healthy', consecutive_failures=0,
         last_checked_at=NOW(), last_success_at=NOW(), last_error=NULL,
         bounces_seen_total = bounces_seen_total + $3,
         bounces_processed_total = bounces_processed_total + $4,
         bounces_unparsed_total = bounces_unparsed_total + $5
       WHERE mailbox=$1`,
      [MAILBOX, newHistoryId, results.bouncesSeen, results.processed, results.unparsed]
    );
    return { ok: true, ...results, historyId: newHistoryId, triggeredBy };
  } catch (e) {
    await recordFailure(checkpoint, e.message);
    return { ok: false, error: e.message, triggeredBy };
  }
}

/** Read-only status for System Health / the admin panel. */
async function getBounceDetectionStatus() {
  const row = await getCheckpointRow();
  let unresolvedUnparsed = null;
  try {
    const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM email_bounce_unparsed WHERE NOT reviewed`);
    unresolvedUnparsed = rows[0].n;
  } catch { /* best-effort */ }
  return {
    enabled: bounceDetectionEnabled(),
    mailbox: MAILBOX,
    checkpoint: row ? {
      status: computeStatus(row),
      history_id: row.history_id,
      consecutive_failures: row.consecutive_failures,
      last_checked_at: row.last_checked_at,
      last_success_at: row.last_success_at,
      last_error: row.last_error,
      bounces_seen_total: Number(row.bounces_seen_total),
      bounces_processed_total: Number(row.bounces_processed_total),
      bounces_unparsed_total: Number(row.bounces_unparsed_total),
    } : null,
    unresolved_unparsed: unresolvedUnparsed,
  };
}

module.exports = {
  bounceDetectionEnabled,
  looksLikeBounce,
  extractFailedRecipient,
  computeStatus,
  pollForBounces,
  getBounceDetectionStatus,
  getCheckpointRow,
};
