/* eslint-disable no-undef */
/**
 * emailSuppressionAlerts — fires an immediate staff alert when the
 * universal hard-bounce suppression CHECK itself fails (a Postgres error,
 * a connection problem, etc. inside lib/emailSuppression.js#isSuppressed).
 *
 * The suppression gate in lib/emailService.js#send() fails OPEN on such an
 * error — a broken suppression check must never itself block a legitimate
 * send — but "fail open silently" is not acceptable on its own: if the
 * check is down, EVERY send is temporarily running with no bounce
 * protection at all, and an administrator needs to know immediately, not
 * discover it later from a pile of fresh bounces. Reuses the EXISTING
 * staff SYSTEM_FAILURE broadcast category (lib/notificationPreferences.js)
 * — the same mechanism lib/monitoring/alertDispatcher.js and
 * lib/estimateFollowupAlerts.js already use — so Michelle's single-
 * category policy correctly excludes her with zero person-specific logic,
 * and no new notification mechanism is introduced.
 *
 * Deliberately rate-limited to one alert per 15-minute window (not one per
 * failed send) via a minute-bucketed idempotency key on emailService.send()
 * itself — a sustained outage (every send failing the same way) must
 * notify staff once, promptly, never flood their inbox with one email per
 * attempted send.
 *
 * Best-effort: a failure here must never throw back into the caller
 * (lib/emailService.js's own suppression-check catch block), which has
 * already decided to fail open regardless of whether this alert succeeds.
 */
'use strict';

const notificationRecipients = require('./notificationRecipients');
const notificationPreferences = require('./notificationPreferences');
const emailService = require('./emailService');

const ALERT_WINDOW_MINUTES = 15;

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * @param {object} opts
 * @param {string} opts.recipientEmail - the address the send was attempted to, when the failure happened mid-check for a specific send
 * @param {string} opts.error - the suppression-check error message
 * @returns {Promise<{sent:boolean, reason?:string, recipients?:number, error?:string}>}
 */
async function notifySuppressionCheckFailure({ recipientEmail, error } = {}) {
  try {
    const staff = await notificationRecipients.getAllStaffRecipients();
    const recipients = await notificationPreferences.filterRecipientsForCategory(
      staff,
      notificationPreferences.CATEGORIES.SYSTEM_FAILURE
    );
    if (!recipients.length) return { sent: false, reason: 'no_recipients' };

    const subject = '[EC CRM] Email suppression check failed — sending without bounce protection';
    const htmlBody = `
      <p><strong>The email hard-bounce suppression check failed.</strong></p>
      <p>Per design, the affected send was still allowed to proceed (fail-open — a broken
      suppression check must never itself block a legitimate email) — but while this
      condition persists, outbound email is NOT protected against known hard-bounced or
      invalid addresses.</p>
      <table>
        <tr><td style="padding:2px 8px;font-weight:bold;">Attempted recipient</td><td style="padding:2px 8px;">${escapeHtml(recipientEmail || 'unknown')}</td></tr>
        <tr><td style="padding:2px 8px;font-weight:bold;">Error</td><td style="padding:2px 8px;white-space:pre-wrap;">${escapeHtml(error || 'unknown')}</td></tr>
      </table>
      <p>Check System Health for the Email Suppression card, and the database connection,
      once you see this.</p>
    `;
    // Minute-bucketed into 15-minute windows — a sustained outage (the same
    // failure on every send) notifies once per window, never once per send.
    const windowKey = Math.floor(Date.now() / (ALERT_WINDOW_MINUTES * 60 * 1000));
    await emailService.send({
      to: recipients,
      subject,
      htmlBody,
      idempotencyKey: `email-suppression-check-failure:${windowKey}`,
    });
    return { sent: true, recipients: recipients.length };
  } catch (e) {
    console.error(`[emailSuppressionAlerts] notifySuppressionCheckFailure failed (non-fatal): ${e.message}`);
    return { sent: false, reason: 'send_failed', error: e.message };
  }
}

module.exports = { notifySuppressionCheckFailure };
