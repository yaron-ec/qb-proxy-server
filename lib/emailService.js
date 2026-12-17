/* eslint-disable no-undef */
/**
 * EmailService — the SINGLE email-sending service for the Railway backend.
 *
 * Every email in the system goes through EmailService.send(). It wraps the
 * one Gmail sender module (lib/gmailSender.js, yaron@ecconstructiongroup.com)
 * and adds:
 *   - idempotency      (email_send_claims, UNIQUE idempotency_key)
 *   - retries          bounded in-process retry with exponential backoff for
 *                     transient errors; credential errors are fatal (no retry)
 *   - delivery logging (email_send_logs, one row per actual Gmail attempt)
 *   - error handling   GmailCredentialsError => claim 'failed', no further sends
 *
 * No other module may call gmailSender.sendEmail directly once this is live.
 * The existing reminder engine / notification flush will be migrated to use
 * this service in a later phase; until then they keep their own (unchanged)
 * paths so production behavior is not altered.
 *
 * Env (server-side only): GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET,
 *   GMAIL_REFRESH_TOKEN, GMAIL_FROM_NAME, GMAIL_FROM_ADDRESS
 *   (GMAIL_FROM_ADDRESS must resolve to yaron@ecconstructiongroup.com).
 */
'use strict';

const db = require('../db/client');
const gmail = require('./gmailSender');
const dailySendTracker = require('./emailDailySendTracker');
const emailSuppression = require('./emailSuppression');

const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 2000; // 2s, 4s, 8s

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function defaultSender() {
  return process.env.GMAIL_FROM_ADDRESS || 'yaron@ecconstructiongroup.com';
}
function defaultFromName() {
  return process.env.GMAIL_FROM_NAME || 'EC Construction Group';
}

/**
 * Send exactly one email (to a single primary recipient; cc[] supported).
 * Idempotent on idempotencyKey: a second call with the same key returns the
 * original result without re-sending.
 *
 * Optional `threadId` is forwarded to gmail.sendEmail (best-effort — see its
 * own header) and the Gmail-assigned threadId on the real send is returned
 * via the result's own `threadId` field for a caller to persist (e.g. the
 * estimate follow-up sequence's per-step thread correlation). Not returned
 * on the idempotent-replay branch (email_send_claims has no threadId
 * column) — acceptable since that caller's own step-level idempotency
 * already prevents a real double-send from ever reaching this branch.
 *
 * @returns { ok, gmailMessageId, threadId, idempotent, claimId }
 */
async function send({
  to, cc, replyTo, subject, htmlBody, textBody,
  attachments, idempotencyKey, fromName, fromAddress, role, headers, metadata, threadId,
}) {
  if (!to) throw new Error('EmailService.send: "to" is required');
  if (!subject) throw new Error('EmailService.send: "subject" is required');
  if (!htmlBody) throw new Error('EmailService.send: "htmlBody" is required');
  if (!idempotencyKey) throw new Error('EmailService.send: "idempotencyKey" is required');

  // Coerce multi-recipient `to` to a single comma-separated string for storage
  // and the To header. EmailService sends one message; multiple To addresses
  // travel in the To header (Phase 3 "Multiple To recipients").
  if (Array.isArray(to)) to = to.filter(Boolean).join(', ');

  await db.ensureSchema();

  // 1. Atomic idempotency claim. ON CONFLICT DO NOTHING: if 0 rows, a prior
  //    call already owns this key.
  const claim = await db.query(
    `INSERT INTO email_send_claims (idempotency_key, status, recipient, subject)
     VALUES ($1, 'processing', $2, $3)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id, status, gmail_message_id`,
    [idempotencyKey, to, subject]
  );

  let claimId;
  if (claim.rows.length) {
    claimId = claim.rows[0].id;
  } else {
    // A previous call owns this key.
    const existing = await db.query(
      `SELECT id, status, gmail_message_id, last_error FROM email_send_claims WHERE idempotency_key = $1`,
      [idempotencyKey]
    );
    const row = existing.rows[0];
    if (row && row.status === 'sent') {
      // Duplicate after success — return the original result, do not re-send.
      return { ok: true, idempotent: true, gmailMessageId: row.gmail_message_id, claimId: row.id };
    }
    if (row && row.status === 'suppressed') {
      // Terminal, non-retryable outcome — a recipient here is a confirmed
      // hard bounce. Never re-attempt, and never report as "processing"
      // (which would wrongly imply something is stuck).
      return { ok: false, idempotent: true, suppressed: true, reason: 'hard_bounce', claimId: row.id };
    }
    if (row && row.status === 'failed') {
      // Retry after a prior failure: no email was sent, so re-claim atomically.
      // Only one concurrent retryer wins the UPDATE; the other sees 0 rows.
      const steal = await db.query(
        `UPDATE email_send_claims SET status='processing', updated_at=NOW(), attempts=attempts+1
         WHERE id=$1 AND status='failed' RETURNING id`,
        [row.id]
      );
      if (!steal.rows.length) {
        return { ok: false, idempotent: false, claimId: row.id, error: 'already processing' };
      }
      claimId = steal.rows[0].id;
    } else {
      // status='processing' — a concurrent request is in flight. Do not send.
      return { ok: false, idempotent: false, claimId: row && row.id, error: 'already processing' };
    }
  }

  // NOTE: no metadata-column write. The email_send_claims.metadata column was
  // removed from the schema, so we never issue SQL against it. Audit data lives
  // only in email_send_logs (structured columns) and server logs.

  // 1.5. Universal hard-bounce suppression gate — checked here so EVERY
  // caller (campaigns, estimate follow-ups, reminders, the Sold welcome
  // email, staff notifications, anything) is protected with no per-feature
  // wiring. If ANY recipient in `to` is a confirmed hard bounce, the send
  // is never attempted — never retried, never escalated as a Gmail
  // failure. See lib/emailSuppression.js for the full rationale.
  const toAddresses = to.split(',').map((a) => a.trim()).filter(Boolean);
  for (const addr of toAddresses) {
    let suppressed;
    try {
      suppressed = await emailSuppression.isSuppressed(addr);
    } catch (e) {
      console.warn('[emailService] suppression check failed (fail-open, sending normally):', e.message);
      suppressed = false;
      // Fail-open must never silently go unnoticed — alert staff that
      // outbound email is temporarily unprotected against hard bounces.
      // Required lazily (not at module top) to avoid a circular require
      // with lib/emailSuppressionAlerts.js, which itself needs to call
      // emailService.send() to deliver the alert — same pattern
      // lib/emailSuppression.js#recordHardBounce already uses for
      // estimateFollowupEngine. Never awaited — must never delay or fail
      // the send this check is already letting through.
      try {
        require('./emailSuppressionAlerts').notifySuppressionCheckFailure({ recipientEmail: addr, error: e.message })
          .catch((alertErr) => console.warn('[emailService] suppression-failure alert failed (non-fatal):', alertErr.message));
      } catch (alertErr) {
        console.warn('[emailService] suppression-failure alert failed (non-fatal):', alertErr.message);
      }
    }
    if (suppressed) {
      await db.query(
        `UPDATE email_send_claims SET status='suppressed', last_error=$2, updated_at=NOW() WHERE id=$1`,
        [claimId, `recipient is a confirmed hard bounce: ${addr}`]
      );
      await logAttempt(claimId, to, subject, cc, replyTo, role, fromName || defaultFromName(), fromAddress || defaultSender(), 0, null, `suppressed: hard bounce (${addr})`);
      return { ok: false, idempotent: false, suppressed: true, reason: 'hard_bounce', claimId };
    }
  }

  // 2. Refresh the Gmail access token (fatal on credential error).
  let accessToken;
  try {
    accessToken = await gmail.refreshAccessToken();
  } catch (e) {
    await markFailed(claimId, e, to, subject, cc, replyTo, role, fromName || defaultFromName(), fromAddress || defaultSender());
    if (e instanceof gmail.GmailCredentialsError) throw e;
    throw e;
  }

  // 3. Bounded retry loop.
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const result = await gmail.sendEmail(accessToken, {
        to, cc, replyTo, subject, htmlBody, textBody,
        fromName: fromName || defaultFromName(),
        fromAddress: fromAddress || defaultSender(),
        attachments, headers, threadId,
      });
      await markSent(claimId, result.id, to, subject, cc, replyTo, role, fromName || defaultFromName(), fromAddress || defaultSender(), attempt);
      // Records EVERY genuine new send through this one canonical path —
      // reminders, estimate follow-ups, the Sold welcome email, campaigns,
      // everything — so lib/emailDailySendTracker.js's daily counter (and
      // any caller's checkDailyCapacity() decision, e.g. the Email
      // Campaigns send loop pausing itself) reflects this account's REAL
      // total Gmail volume for the day, not just one feature's own share
      // of it. Best-effort: a tracker write failure must never fail an
      // email that has already genuinely sent.
      try { await dailySendTracker.recordSend(1); } catch (e) { console.warn('[emailService] daily-send-tracker record failed (non-fatal):', e.message); }
      return { ok: true, idempotent: false, gmailMessageId: result.id, threadId: result.threadId, claimId };
    } catch (e) {
      lastErr = e;
      await logAttempt(claimId, to, subject, cc, replyTo, role, fromName || defaultFromName(), fromAddress || defaultSender(), attempt, null, e.message);
      if (e instanceof gmail.GmailCredentialsError) {
        // Fatal: no retry. Mark claim failed; callers must fix credentials.
        await markFailed(claimId, e, to, subject, cc, replyTo, role, fromName || defaultFromName(), fromAddress || defaultSender());
        throw e;
      }
      if (attempt < MAX_ATTEMPTS) await sleep(BACKOFF_BASE_MS * Math.pow(2, attempt - 1));
    }
  }

  await markFailed(claimId, lastErr, to, subject, cc, replyTo, role, fromName || defaultFromName(), fromAddress || defaultSender());
  throw lastErr || new Error('EmailService.send failed');
}

async function markSent(claimId, messageId, to, subject, cc, replyTo, role, fromName, fromAddress, attempts) {
  await db.query(
    `UPDATE email_send_claims SET status='sent', gmail_message_id=$2, attempts=$3, sent_at=NOW(), updated_at=NOW() WHERE id=$1`,
    [claimId, messageId, attempts]
  );
  await logAttempt(claimId, to, subject, cc, replyTo, role, fromName, fromAddress, attempts, messageId, null);
}

async function markFailed(claimId, err, to, subject, cc, replyTo, role, fromName, fromAddress) {
  const msg = (err && err.message) || String(err);
  await db.query(
    `UPDATE email_send_claims SET status='failed', last_error=$2, attempts=attempts+1, updated_at=NOW() WHERE id=$1`,
    [claimId, msg.slice(0, 1000)]
  );
  await logAttempt(claimId, to, subject, cc, replyTo, role, fromName, fromAddress, 0, null, msg);
}

async function logAttempt(claimId, to, subject, cc, replyTo, role, fromName, fromAddress, attempts, messageId, error) {
  try {
    await db.query(
      `INSERT INTO email_send_logs (claim_id, idempotency_key, role, recipient, cc, reply_to, sender, subject, gmail_message_id, status, error, attempts)
       SELECT $1, idempotency_key, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
       FROM email_send_claims WHERE id = $1`,
      [
        claimId, role || null, to,
        Array.isArray(cc) ? cc : (cc ? [cc] : null),
        replyTo || null,
        `${fromName || ''} <${fromAddress || ''}>`,
        subject, messageId || null,
        error ? 'failed' : 'sent',
        error ? String(error).slice(0, 1000) : null,
        Math.max(1, attempts || 1),
      ]
    );
  } catch (e) {
    console.warn('[emailService] log write failed:', e.message);
  }
}

module.exports = { send, defaultSender, defaultFromName, MAX_ATTEMPTS };