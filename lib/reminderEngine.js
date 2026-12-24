/* eslint-disable no-undef */
/**
 * Reminder engine — the core of the Railway-native reminder system.
 *
 * Execution model: Railway Cron invokes this (via reminderWorker.js or
 * POST /reminders/process) on a single-replica dedicated worker service.
 * Concurrency safety does NOT rely on single-replica topology alone —
 * every reminder is individually claimed atomically in PostgreSQL
 * (UNIQUE reminder_key + INSERT ... ON CONFLICT DO NOTHING, and a
 * conditional lease-takeover UPDATE ... RETURNING), so even overlapping
 * ticks or a crashed run cannot produce a duplicate send.
 *
 * Order of operations per reminder (critical for duplicate prevention):
 *   1. Atomically acquire the Postgres claim (status -> processing).
 *   2. Send all required emails via Gmail.
 *   3. Store accepted Gmail message ids in Postgres.
 *   4. Mark the Postgres claim sent.
 *   5. Write the REMINDER_SENT Activity to Railway Postgres (best-effort,
 *      queued for retry on failure). This is for CRM visibility ONLY and
 *      is never the send gate.
 *
 * REMINDER_DRY_RUN defaults to 'true'. In dry-run the engine computes and
 * logs eligible reminders but makes NO Postgres claim writes and sends NO
 * emails. Set REMINDER_DRY_RUN=false to enable real sending.
 */
'use strict';

const os = require('os');
const db = require('../db/client');
const time = require('./reminderTime');
const emails = require('./reminderEmails');
const crmRepository = require('./crmRepository');
const health = require('./reminderHealth');
const alerts = require('./reminderAlerts');


// Public base URL for the /r/* customer-action pages (opaque-token links in emails).
// PRODUCTIZATION PHASE 2: resolved per-run below from company_settings via
// lib/notificationRecipients.js — was hardcoded to these two literals.
const COMPANY_NAME = 'EC Construction Group';
const COMPANY_FROM_NAME = 'EC Construction Group';
// Structured, secret-free delivery log. Never logs tokens/credentials.
function logReminderSend({ role, recipient, cc, assignedRep, sender, replyTo, subject, gmailMessageId, success, window, error }) {
  console.log(JSON.stringify({
    event: 'reminder_send',
    role,
    recipient,
    cc: cc || [],
    assignedRep: assignedRep || null,
    sender,
    replyTo: replyTo || null,
    subject,
    gmailMessageId: gmailMessageId || null,
    success,
    window,
    error: error || null,
    timestamp: new Date().toISOString(),
  }));
}

// notifyStaff: true = rep + Michelle + Yaron get this window; false = customer only.
// Catch-up windows always notify staff regardless of notifyStaff.
//
// 48h/24h (November 2026 — approved six-email customer schedule: immediate
// confirmation + 48h + 24h + 12h + 2h + 30min) are listed FIRST, preserving
// the array's descending-by-minutesBefore order that determineCatchUpWindow
// below relies on ("the earliest window whose target time has passed").
// They are gated OFF by default (see EXTENDED_EMAIL_WINDOW_KEYS /
// activeReminderWindows below) so merging/deploying this change can never
// itself start sending them — an operator must explicitly set
// EMAIL_EXTENDED_REMINDERS_ENABLED=true, mirroring this codebase's
// established SMS_AUTOMATED_REMINDERS_ENABLED precedent for exactly this
// "deploy must never equal activate" reason. The pre-existing 12h/2h/30min
// windows are UNCHANGED and remain live exactly as before.
//
// 48h/24h are notifyStaff:false — CUSTOMER-ONLY per explicit product
// decision (the approved schedule only specifies the customer cadence; the
// first draft of this change defaulted them to notifyStaff:true to match
// the other windows' uniform treatment, then was corrected here). This
// ONLY affects the routine, non-catch-up send path for these two windows
// specifically — every OTHER window's staff notification (12h/2h/30min,
// pre-existing, unchanged) still fires exactly as before. It deliberately
// does NOT touch the separate, pre-existing, universal catch-up override
// below ("Catch-up windows always notify staff regardless of notifyStaff")
// — that mechanism treats every catch-up uniformly regardless of which
// window it lands on and predates this entire feature; special-casing it
// for just these two windows would make catch-up behavior inconsistent
// across windows, which was not asked for and would be a new, surprising
// distinction rather than "preserving existing staff notification
// behavior for the other reminder windows."
const REMINDER_WINDOWS = [
  { key: '48h', minutesBefore: 48 * 60, notifyStaff: false },
  { key: '24h', minutesBefore: 24 * 60, notifyStaff: false },
  { key: '12h', minutesBefore: 12 * 60, notifyStaff: true },
  { key: '2h', minutesBefore: 2 * 60, notifyStaff: true },
  { key: '30min', minutesBefore: 30, notifyStaff: true },
];

// The two NEW windows, inert until explicitly enabled (see
// activeReminderWindows below). Never affects SMS — SMS_WINDOW_KEYS below
// never includes either of these, so SMS stays exactly confirmation+12h+2h
// regardless of this flag's value, per the approved spec.
const EXTENDED_EMAIL_WINDOW_KEYS = new Set(['48h', '24h']);

function extendedEmailRemindersEnabled() {
  return process.env.EMAIL_EXTENDED_REMINDERS_ENABLED === 'true';
}

// The windows actually in play for this run — filters out 48h/24h unless
// explicitly enabled. Used by every REMINDER_WINDOWS consumer (email
// eligibility, catch-up, SMS) so the flag has one single, consistent effect
// point rather than being re-checked ad hoc at each call site.
function activeReminderWindows() {
  if (extendedEmailRemindersEnabled()) return REMINDER_WINDOWS;
  return REMINDER_WINDOWS.filter((w) => !EXTENDED_EMAIL_WINDOW_KEYS.has(w.key));
}

function windowLabel(key) {
  return { '48h': '48 hours', '24h': '24 hours', '12h': '12 hours', '2h': '2 hours', '30min': '30 minutes' }[key] || key;
}

function reminderKey(leadId, windowKey, date) {
  return `reminder:${leadId}:${windowKey}:${date}`;
}

// A DISTINCT claim-key namespace from reminderKey() above — SMS and email
// are independent channels with independent success/failure, deliberately
// sharing the same reminder_claims table/claim primitives (no new table)
// but never the same row, so one channel's outcome never affects the other.
function smsReminderKey(leadId, windowKey, date) {
  return `sms-reminder:${leadId}:${windowKey}:${date}`;
}

// Only the 12h/2h windows get an SMS — 30min is email/staff-only, unchanged,
// per the given spec (THREE customer SMS messages: confirmation, 12h, 2h).
const SMS_WINDOW_KEYS = new Set(['12h', '2h']);

// domain defaults to EC's historical fallback for byte-identical behavior
// when the caller doesn't have a configured company email domain yet (see
// lib/companyConfig.js#getCompanyEmailDomain, used by the one caller below).
function resolveOwnerEmail(ownerName, domain = 'ecconstructiongroup.com') {
  if (!ownerName || typeof ownerName !== 'string') return null;
  const first = ownerName.trim().split(/\s+/)[0].toLowerCase();
  return first ? `${first}@${domain}` : null;
}

// Customer reminders are keyed to the REAL appointment start (the canonical
// appointments row, projected into reminder_leads.appointment_*), never to the
// travel buffer and never to the lead's follow-up. See time.appointmentParts.
// tz: the installation's configured timezone (lib/companyConfig.js#getTimezone).
// Defaults to America/Los_Angeles when omitted — preserves EC's exact
// historical behavior and keeps every existing sync caller/test working.
function getAppointmentMs(lead, tz) {
  const p = time.appointmentParts(lead);
  if (!p) return null;
  const utcMs = time.pacificToUtcMs(p.date, p.time, tz);
  return { ms: utcMs, date: p.date, time: p.time, type: p.type };
}

/**
 * Catch-up: if a lead was created within the last 24h and the appointment is
 * still in the future, fire the earliest window whose target time has passed
 * and hasn't been claimed yet. Mirrors the Base44 determineCatchUpWindow.
 * (sentKeys is empty here — the Postgres claim gate is the real dedupe;
 * an already-sent window simply fails to claim and is skipped.)
 */
function determineCatchUpWindow(apptMs, leadCreatedMs, now) {
  const twentyFourHourMs = 24 * 60 * 60 * 1000;
  if (now - leadCreatedMs > twentyFourHourMs) return null;
  if (apptMs <= now) return null;
  for (const win of activeReminderWindows()) {
    const targetMs = apptMs - win.minutesBefore * 60 * 1000;
    if (targetMs <= now) return { ...win, isCatchUp: true };
  }
  return null;
}

function computeWindowsForLead(appt, leadCreatedMs, now) {
  const wins = [];
  for (const win of activeReminderWindows()) {
    const targetMs = appt.ms - win.minutesBefore * 60 * 1000;
    const diffMs = now - targetMs;
    if (diffMs >= 0 && diffMs < 25 * 60 * 1000) wins.push({ ...win, isCatchUp: false });
  }
  if (wins.length === 0) {
    const c = determineCatchUpWindow(appt.ms, leadCreatedMs, now);
    if (c) wins.push(c);
  }
  return wins;
}

// ── Postgres atomic claim primitives ──────────────────────────────────────

async function claimFresh(key, leadId, apptDate, windowKey, owner) {
  const { rows } = await db.query(
    `INSERT INTO reminder_claims
       (reminder_key, lead_id, appointment_date, reminder_window, status, owner, lease_expires_at, attempts)
     VALUES ($1, $2, $3, $4, 'processing', $5, NOW() + INTERVAL '120 seconds', 0)
     ON CONFLICT (reminder_key) DO NOTHING
     RETURNING *`,
    [key, leadId, apptDate, windowKey, owner]
  );
  return rows[0] || null;
}

async function claimExpiredLease(key, owner) {
  const { rows } = await db.query(
    `UPDATE reminder_claims
     SET owner = $2,
         lease_expires_at = NOW() + INTERVAL '120 seconds',
         attempts = attempts + 1,
         status = 'processing'
     WHERE reminder_key = $1
       AND status IN ('processing', 'failed')
       AND lease_expires_at < NOW()
     RETURNING *`,
    [key, owner]
  );
  return rows[0] || null;
}

async function markSent(claimId, messageIds) {
  await db.query(
    `UPDATE reminder_claims
     SET status = 'sent', sent_at = NOW(), gmail_message_ids = $2::jsonb, last_error = NULL, last_error_type = NULL
     WHERE id = $1`,
    [claimId, JSON.stringify(messageIds)]
  );
}

async function markFailed(claimId, errorType, errorMessage, backoffSeconds) {
  await db.query(
    `UPDATE reminder_claims
     SET status = 'failed', last_error = $2, last_error_type = $3,
         lease_expires_at = NOW() + make_interval(secs => $4)
     WHERE id = $1`,
    [claimId, errorMessage, errorType, backoffSeconds]
  );
}

// Zero recipients reached (no customer email + no staff window, or customer opted out + no staff)
// OR a genuine, permanent SMS skip (no_consent, recipient_opted_out, no_phone,
// twilio_not_configured, etc. — whatever lib/smsService.js's SmsError already
// reported as `reason`). Terminal state — prevents re-claim hammering without
// falsely reporting "sent". `reason`, when given, is persisted verbatim into
// last_error_type so the existing read-only diagnostics
// (routes/cronJobs.js#diagnose-reminder-delivery, lib/leadDiagnostic.js —
// both already SELECT this column) can explain *why* a reminder was skipped,
// instead of that reason being silently discarded. Never invents a new
// reason — only ever persists one the caller already computed. Omitted
// (email's own zero-recipient call site, and the two SMS call sites that
// have no SmsError-based reason to report) preserves the exact prior
// behavior: NULL.
async function markSkippedNoRecipient(claimId, reason) {
  await db.query(
    `UPDATE reminder_claims
     SET status = 'skipped_no_recipient', sent_at = NOW(), gmail_message_ids = '[]'::jsonb,
         last_error = NULL, last_error_type = $2
     WHERE id = $1`,
    [claimId, reason || null]
  );
}

// Write the REMINDER_SENT Activity to the Railway `activities` table —
// best-effort, never the send gate (the reminder is already durably 'sent'
// in reminder_claims regardless of this write's outcome). Exported so a
// real-Postgres integration test can prove the INSERT itself succeeds
// (a correct relative `require('../db/client')` resolving against the
// real file tree, against a real `activities` row) without needing to
// drive the whole Gmail-entangled processReminders() loop end to end.
// NOT the same function as crmRepository.writeReminderSentActivity (a
// separate, pre-existing, differently-shaped write used only by the
// enqueueActivity/flushActivityQueue retry queue below) — left as-is,
// out of scope for this fix.
async function writeReminderSentActivity(leadId, reminderKey, customerSkippedNoEmail) {
  try {
    const { query } = require('../db/client');
    await query(
      'INSERT INTO activities (lead_id, type, content, author, source, metadata) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        leadId,
        'note',
        'Reminder sent: ' + (reminderKey || 'appointment'),
        'system',
        'manual',
        JSON.stringify({ reminder_key: reminderKey, sent_at: new Date().toISOString(), customer_skipped_no_email: !!customerSkippedNoEmail }),
      ]
    );
  } catch (actErr) {
    console.warn('[engine] Activity write failed (non-blocking):', actErr.message);
  }
}

// Human-readable labels for the SmsError codes lib/smsService.js#sendSms can
// throw (see sendWindowSms above) — used only to make writeSmsSkippedActivity
// below legible on the lead's own activity feed, never to change behavior.
// An unmapped/future reason still renders, just with its raw code.
const SMS_SKIP_REASON_LABELS = {
  no_consent: 'no SMS consent on file',
  recipient_opted_out: 'this phone number has opted out of SMS (STOP)',
  customer_reminders_disabled: 'customer reminders are disabled for this lead',
  customer_sms_reminders_disabled: 'SMS reminders are disabled for this lead',
  no_phone: 'no phone number on file',
  invalid_phone: 'the phone number on file is not a valid 10-digit US number',
  lead_not_found: 'the lead record could not be found',
  twilio_not_configured: 'Twilio is not configured for this installation',
  twilio_rejected: 'Twilio rejected the message',
  send_failed: 'the message could not be delivered to Twilio',
  quiet_hours_window_exhausted: 'no compliant sending window remained before the appointment started',
};
function describeSmsSkipReason(reason) {
  return SMS_SKIP_REASON_LABELS[reason] || `skipped (${reason})`;
}

// Write a visible, lead-level record of a PERMANENTLY skipped (never a
// retryable quiet_hours deferral — see the call sites below) automated SMS
// reminder. Required by the mandatory business rule that every outbound
// customer SMS, sent or not, be recorded on the lead with its skip reason
// when applicable — before this, a skipped automated SMS left ZERO trace
// anywhere a lead owner would actually look (only reminder_claims.
// last_error_type, visible only via the admin-only reminder-diagnostics
// tool). Never fabricates an sms_messages row (no Twilio call was made, so
// there is no real message/SID/status to record there) — this is a plain
// 'note' activity, exactly like writeReminderSentActivity's own convention,
// so it is never mistaken for a real Text Message activity. Best-effort,
// never the send/skip gate itself.
async function writeSmsSkippedActivity(leadId, windowKey, reason) {
  try {
    const { query } = require('../db/client');
    await query(
      'INSERT INTO activities (lead_id, type, content, author, source, metadata) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        leadId,
        'note',
        `Automated SMS reminder (${windowKey}) was not sent — ${describeSmsSkipReason(reason)}`,
        'system',
        'manual',
        JSON.stringify({ channel: 'sms', reminder_key: windowKey, skipped_at: new Date().toISOString(), skip_reason: reason }),
      ]
    );
  } catch (actErr) {
    console.warn('[engine] SMS-skip activity write failed (non-blocking):', actErr.message);
  }
}

// ── Base44 Activity write retry queue ───────────────────────────────────────

async function enqueueActivity(leadId, key, err) {
  await db.query(
    `INSERT INTO reminder_activity_queue (lead_id, reminder_key, last_error, next_attempt_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '60 seconds')`,
    [leadId, key, (err && err.message) || String(err)]
  );
}

async function flushActivityQueue() {
  const { rows } = await db.query(
    `SELECT * FROM reminder_activity_queue WHERE next_attempt_at <= NOW() ORDER BY created_at LIMIT 50`
  );
  for (const r of rows) {
    try {
      await crmRepository.writeReminderSentActivity({ leadId: r.lead_id, reminderKey: r.reminder_key });
      await db.query(`DELETE FROM reminder_activity_queue WHERE id = $1`, [r.id]);
    } catch (e) {
      const nextAttempts = (r.attempts || 0) + 1;
      if (nextAttempts >= 10) {
        // Give up after 10 attempts — the reminder is still 'sent' in Postgres;
        // only the CRM-display Activity is dropped.
        await db.query(`DELETE FROM reminder_activity_queue WHERE id = $1`, [r.id]);
        console.error(`[engine] Activity write permanently failed for ${r.reminder_key}: ${e.message}`);
      } else {
        await db.query(
          `UPDATE reminder_activity_queue SET attempts = $2, last_error = $3, next_attempt_at = NOW() + INTERVAL '5 minutes' WHERE id = $1`,
          [r.id, nextAttempts, e.message]
        );
      }
    }
  }
}

// ── Email dispatch for one window ──────────────────────────────────────────

async function sendWindowEmails(lead, win, appt, gmailToken, reminderKey) {
  const gmail = require('./gmailSender'); // lazy: real-send path only (GmailCredentialsError)
  const emailService = require('./emailService'); // lazy: real-send path only (transport + idempotency)
  const notificationRecipients = require('./notificationRecipients');
  const notificationPreferences = require('./notificationPreferences');
  const companyConfig = require('./companyConfig');
  const isCatchUp = !!win.isCatchUp;
  const isPhoneCall = appt.type === 'Phone Call';
  const label = windowLabel(win.key);
  const defaultOwner = await notificationRecipients.getDefaultOwner();
  const companyDomain = await companyConfig.getCompanyEmailDomain();
  const ownerEmail = resolveOwnerEmail(lead.assigned_rep, companyDomain || 'ecconstructiongroup.com') || defaultOwner.email;
  const ownerDisplayName = lead.assigned_rep || defaultOwner.name || 'the office';
  const assignedRep = lead.assigned_rep || null;
  const sender = await notificationRecipients.getSenderAddress();                // production sender (config; EC preserves yaron@ecconstructiongroup.com)
  const fromName = await notificationRecipients.getSenderName();
  const cfg = await companyConfig.getCompanyConfig();
  const companyName = cfg.company_name || COMPANY_NAME;
  // PRODUCTIZATION: passed into lib/reminderEmails.js's templates so a
  // configured installation's own phone/email/website appear in customer
  // reminder emails instead of EC's (each template defaults to EC's exact
  // historical values when this isn't passed at all).
  const emailCompany = {
    name: companyName,
    phone: cfg.company_phone || '(310) 310-4108',
    phoneHref: cfg.company_phone ? `tel:${cfg.company_phone.replace(/\D/g, '')}` : 'tel:3103104108',
    email: cfg.company_email || 'office@ecconstructiongroup.com',
    website: cfg.company_website || 'https://ecconstructiongroup.com',
    websiteDisplay: (cfg.company_website || 'ecconstructiongroup.com').replace(/^https?:\/\//, ''),
    tagline: cfg.company_region
      ? `Licensed &amp; Insured &nbsp;·&nbsp; Serving ${cfg.company_region}`
      : 'Licensed &amp; Insured &nbsp;·&nbsp; Serving Southern &amp; Northern California',
  };
  const address = [lead.property_address, lead.city].filter(Boolean).join(', ') || '';
  const dateFormatted = time.formatDate(appt.date, cfg.locale);
  const timeFormatted = time.fmt12(appt.time);
  const clientFullName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim();
  // Narrowed by APPOINTMENT preference — same category as the already-wired
  // lib/reminderNotifications.js, since this is the same class of scheduled
  // appointment/phone-call reminder, just a different engine. ownerEmail
  // (the lead's own rep) is never filtered — only the broadcast staff list.
  const staffBroadcast = await notificationPreferences.filterRecipientsForCategory(
    await notificationRecipients.getAllStaffRecipients(),
    notificationPreferences.CATEGORIES.APPOINTMENT
  );
  const staffRecipients = Array.from(new Set([ownerEmail, ...staffBroadcast].filter(Boolean)));

  const messageIds = [];
  let hadFailure = false;
  let lastError = '';
  let errorType = '';
  let credentialError = '';

  // CRM repair item 10 (November 2026): Master (customer_reminders_disabled)
  // OR the Email-specific override (customer_email_reminders_disabled, new)
  // each independently stop the customer-facing reminder email — see
  // lib/smsService.js's parallel SMS-side gate for the matching control.
  const customerRemindersFullyDisabled = !!lead.customer_reminders_disabled || !!lead.customer_email_reminders_disabled;
  const sendCustomer = !customerRemindersFullyDisabled && !!lead.email;
  const sendStaff = win.notifyStaff || isCatchUp;
  const customerSkippedNoEmail = !lead.email && !customerRemindersFullyDisabled;

  if (sendCustomer) {
    const subject = isPhoneCall
      ? (isCatchUp ? `Your Phone Call is Confirmed — ${companyName}` : `Phone Call Reminder in ${label} — ${companyName}`)
      : (isCatchUp ? `Your Appointment is Confirmed — ${companyName}` : `Appointment Reminder in ${label} — ${companyName}`);
    const body = isPhoneCall
      ? emails.clientPhoneCallEmail({ firstName: lead.first_name || 'there', date: dateFormatted, time: timeFormatted, phone: lead.phone || 'N/A', projectType: lead.project_type || 'your project', address, ownerName: ownerDisplayName, label, isCatchUp, company: emailCompany })
      : emails.clientMeetingEmail({ firstName: lead.first_name || 'there', date: dateFormatted, time: timeFormatted, address, projectType: lead.project_type || 'your project', ownerName: ownerDisplayName, label, isCatchUp, company: emailCompany });
    try {
      const r = await emailService.send({
        to: lead.email, subject, htmlBody: body,
        fromName, fromAddress: sender,
        idempotencyKey: `scheduled-reminder:${lead.id}:${win.key}:${appt.date}:customer:${lead.email}`,
      });
      // emailService.send() does NOT throw on a refused send (e.g. a
      // confirmed hard bounce) -- it returns { ok: false, suppressed: true }
      // instead. A real bug fixed here (December 2026): this branch
      // previously treated ANY non-throwing result as a successful send,
      // pushing an undefined gmailMessageId and logging success=true for a
      // message that was never actually accepted by Gmail. Provider
      // ACCEPTANCE (r.ok / a real gmailMessageId) is the only thing
      // "sent" means here -- never conflated with actual delivery.
      if (r.ok) {
        messageIds.push(r.gmailMessageId);
        logReminderSend({ role: 'customer', recipient: lead.email, cc: [], assignedRep, sender, subject, gmailMessageId: r.gmailMessageId, success: true, window: win.key });
      } else {
        logReminderSend({ role: 'customer', recipient: lead.email, cc: [], assignedRep, sender, subject, success: false, window: win.key, error: r.suppressed ? `suppressed: ${r.reason}` : (r.error || 'send refused') });
      }
    } catch (e) {
      if (e instanceof gmail.GmailCredentialsError) return { messageIds, hadFailure: true, credentialError: e.message, lastError: e.message, errorType: 'gmail_credentials' };
      hadFailure = true; lastError = e.message; errorType = 'gmail_send';
      logReminderSend({ role: 'customer', recipient: lead.email, cc: [], assignedRep, sender, subject, success: false, window: win.key, error: e.message });
    }
  }

  if (sendStaff && !credentialError) {
    const subject = isCatchUp
      ? `📅 New Appointment: ${clientFullName} — ${dateFormatted} at ${timeFormatted}`
      : `${isPhoneCall ? 'Phone Call' : 'Appointment'} in ${label}: ${clientFullName}`;
    const body = emails.repReminderEmail({
      ownerName: ownerDisplayName, clientName: clientFullName,
      clientPhone: lead.phone || 'N/A', clientEmail: lead.email || 'N/A',
      date: dateFormatted, time: timeFormatted, address,
      projectType: lead.project_type || '', budget: lead.budget_range || '',
      notes: lead.notes || '', label, leadId: lead.id, isPhoneCall, isCatchUp, company: emailCompany,
    });
    for (const recipient of staffRecipients) {
      try {
        const r = await emailService.send({
          to: recipient, subject, htmlBody: body,
          fromName, fromAddress: sender,
          idempotencyKey: `scheduled-reminder:${lead.id}:${win.key}:${appt.date}:staff:${recipient}`,
        });
        // Same provider-acceptance-vs-refused distinction as the customer
        // branch above.
        if (r.ok) {
          messageIds.push(r.gmailMessageId);
          logReminderSend({ role: 'staff', recipient, cc: [], assignedRep, sender, subject, gmailMessageId: r.gmailMessageId, success: true, window: win.key });
        } else {
          logReminderSend({ role: 'staff', recipient, cc: [], assignedRep, sender, subject, success: false, window: win.key, error: r.suppressed ? `suppressed: ${r.reason}` : (r.error || 'send refused') });
        }
      } catch (e) {
        if (e instanceof gmail.GmailCredentialsError) return { messageIds, hadFailure: true, credentialError: e.message, lastError: e.message, errorType: 'gmail_credentials' };
        hadFailure = true; lastError = e.message; errorType = 'gmail_send';
        logReminderSend({ role: 'staff', recipient, cc: [], assignedRep, sender, subject, success: false, window: win.key, error: e.message });
      }
    }
  }

  return { messageIds, hadFailure, credentialError, lastError, errorType, customerSkippedNoEmail, sendStaff, sendCustomer };
}

// ── SMS dispatch for one window (12h/2h only) ───────────────────────────────
// Customer-only (no staff SMS — staff already gets the email above).
// Deliberately NOT a "catch-up": a short-notice booking that skips straight
// past this window's target time simply never gets this message (per the
// given spec — "send only the applicable messages" / "do not send expired
// reminders in a batch") rather than firing late with reframed wording the
// way the email engine's isCatchUp does. smsService.sendSms is the single
// authority on consent/opt-out/quiet-hours — this function never
// second-guesses it, only interprets its SmsError for claim bookkeeping.
async function sendWindowSms(lead, win, appt, { deferred = false } = {}) {
  if (win.isCatchUp || !SMS_WINDOW_KEYS.has(win.key)) return { attempted: false };
  if (process.env.SMS_AUTOMATED_REMINDERS_ENABLED !== 'true') return { attempted: false };
  const companyConfig = require('./companyConfig');
  if (!(await companyConfig.isModuleEnabled('sms'))) return { attempted: false };

  const smsService = require('./smsService');
  const smsTemplates = require('./smsTemplates');
  const cfg = await companyConfig.getCompanyConfig();
  const company = { name: cfg.company_name || undefined, website: cfg.company_website || undefined };
  const templateFn = win.key === '12h' ? smsTemplates.reminder12h : smsTemplates.reminder2h;
  const body = templateFn({
    firstName: lead.first_name || 'there',
    appt: { date: appt.date, time: appt.time },
    company,
    locale: cfg.locale,
    // Only the 2h template's wording actually changes on deferral (its
    // normal wording is a relative "in 2 hours" claim, which would be
    // misleading once sent late due to a quiet-hours delay — see
    // smsTemplates.js). 12h's wording is already absolute (date + time),
    // so passing `deferred` through to it is a no-op by design.
    deferred,
  });

  try {
    await smsService.sendSms({ leadId: lead.id, body, sentBy: `system:reminder_${win.key}${deferred ? '_deferred' : ''}` });
    return { attempted: true, sent: true };
  } catch (e) {
    // SmsError (no_consent/recipient_opted_out/quiet_hours/no_phone/
    // twilio_not_configured/etc.) is an expected, non-fatal outcome here.
    // quiet_hours is RETRYABLE (handled by the caller's claim bookkeeping —
    // see the main loop below); every other reason is a genuine, permanent
    // skip for this window. A skipped SMS reminder never blocks or affects
    // the EMAIL reminder for the same window.
    return { attempted: true, sent: false, reason: e.code || e.message };
  }
}

// ── Main entry ─────────────────────────────────────────────────────────────

async function processReminders({ dryRun = false, triggeredBy = 'manual' } = {}) {
  const startedAt = Date.now();
  const owner = `${os.hostname()}:${process.pid}`;
  const stats = { scanned: 0, eligible: 0, sent: 0, skipped: 0, failed: 0, windows: [], sms_sent: 0, sms_skipped: 0 };

  console.log(`[engine] ══ RUN START ══ dryRun=${dryRun} by=${triggeredBy} owner=${owner} now=${new Date(startedAt).toISOString()}`);

  await db.ensureSchema();
  await health.recordRunStart();
  // Resolved once per run (company_settings changes rarely — see
  // lib/companyConfig.js's own 30s cache) rather than per lead.
  const tz = await require('./companyConfig').getTimezone();

  // Flush any pending Base44 Activity writes from prior runs.
  try { await flushActivityQueue(); } catch (e) { console.error('[engine] flushActivityQueue error:', e.message); }

  // Source + test-mode resolution. crmRepository owns the env interpretation so
  // the engine and repository never disagree about which table is in use.
  const source = crmRepository.getSource();
  const testMode = crmRepository.isTestMode();
  // Safety: test data must never trigger a real send.
  if (testMode && !dryRun) {
    console.warn('[engine] REMINDER_TEST_MODE=true forces dry-run — no emails will be sent');
    dryRun = true;
  }
  // Postgres dry-run = dry-run against the postgres lead source (production
  // reminder_leads, or test_leads when REMINDER_TEST_MODE=true). Gmail is never
  // required in dry-run: no token refresh, no lock check, no credential alert,
  // and lib/gmailSender.js is never imported. This keeps dry-run fully
  // independent of Gmail credentials (which may not be configured yet) and
  // prevents a dry-run from accidentally tripping the credential lock that
  // would block the first real send. The base44 dry-run path keeps its
  // existing Gmail health probe (unchanged).
  const postgresDryRun = dryRun && source === 'postgres';
  const syntheticTest = postgresDryRun && testMode;

  // Global Gmail credential lock — if set, do not send anything.
  // Skipped on every postgres dry-run (Gmail is not involved there).
  if (!postgresDryRun) {
    const locked = await health.isGmailLocked();
    if (locked) {
      await health.recordRunSkipped('gmail_credentials_lock_active');
      console.error('[engine] gmail_credentials_lock active — skipping run (clear via POST /reminders/clear-gmail-lock after fixing the refresh token)');
      return { ok: false, skipped: true, reason: 'gmail_credentials_lock_active', durationMs: Date.now() - startedAt, dryRun, stats };
    }
  }

  // Dry-run: candidate selection only — no claims, no sends, no Activity writes.
  if (dryRun) {
    let gmailStatus;
    if (postgresDryRun) {
      // Postgres dry-run: no Gmail config, no auth attempt, no lock, no alert.
      // recordDryRun() resets the gmail_* fields to neutral ('not_attempted').
      gmailStatus = 'not_attempted';
    } else {
      const gmail = require('./gmailSender'); // lazy: base44 dry-run path only
      let gmailOk = true;
      try { await gmail.refreshAccessToken(); await health.recordGmailOk(); }
      catch (e) {
        gmailOk = false;
        if (e instanceof gmail.GmailCredentialsError) {
          await health.recordGmailCredentialsInvalid(e.message);
          await alerts.dispatchAlert({ level: 'critical', type: 'gmail_credentials_invalid', message: `Gmail refresh token invalid: ${e.message}` });
        }
      }
      gmailStatus = gmailOk ? 'ok' : 'credentials_invalid';
    }
    const leads = await crmRepository.listEligibleLeads();
    stats.scanned = leads.length;
    const now = Date.now();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    for (const lead of leads) {
      const appt = getAppointmentMs(lead, tz);
      if (!appt) continue;
      if (appt.type === 'Phone Call') continue;
      if (appt.ms < now - 3600000) continue;
      if (appt.ms > now + sevenDaysMs) continue;
      const leadCreatedMs = lead.crm_created_date ? new Date(lead.crm_created_date).getTime() : new Date(lead.created_date).getTime();
      const wins = computeWindowsForLead(appt, leadCreatedMs, now);
      for (const w of wins) {
        stats.eligible++;
        stats.windows.push({ lead: lead.id, key: w.key, isCatchUp: !!w.isCatchUp, name: `${lead.first_name || ''} ${lead.last_name || ''}`.trim() });
      }
    }
    const dur = Date.now() - startedAt;
    await health.recordDryRun(stats, dur, gmailStatus);
    console.log(`[engine] ══ DRY RUN END ══ scanned=${stats.scanned} eligible=${stats.eligible} gmail=${gmailStatus} dur=${dur}ms`);
    return { ok: true, dryRun: true, gmailStatus, stats, durationMs: dur, triggeredBy };
  }

  // Real run: refresh Gmail token.
  const gmail = require('./gmailSender'); // lazy: real-send path only
  let gmailToken;
  try {
    gmailToken = await gmail.refreshAccessToken();
    await health.recordGmailOk();
  } catch (e) {
    const dur = Date.now() - startedAt;
    if (e instanceof gmail.GmailCredentialsError) {
      await health.recordGmailCredentialsInvalid(e.message);
      await alerts.dispatchAlert({ level: 'critical', type: 'gmail_credentials_invalid', message: `Gmail refresh token invalid: ${e.message}` });
      await health.recordRunFailure(e, 'gmail_credentials', dur);
      return { ok: false, error: e.message, errorType: 'gmail_credentials', durationMs: dur, stats };
    }
    await health.recordRunFailure(e, 'transient', dur);
    await alerts.dispatchAlert({ level: 'warning', type: 'run_failed', message: `Reminder run failed (transient): ${e.message}` });
    return { ok: false, error: e.message, errorType: 'transient', durationMs: dur, stats };
  }

  const leads = await crmRepository.listEligibleLeads();
  stats.scanned = leads.length;
  const now = Date.now();
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  let abortRun = false;

  for (const lead of leads) {
    if (abortRun) break;
    const appt = getAppointmentMs(lead, tz);
    if (!appt) continue;
    if (appt.type === 'Phone Call') continue; // parity: phone-call reminders disabled
    if (appt.ms < now - 3600000) continue;       // >1h past
    if (appt.ms > now + sevenDaysMs) continue;   // >7d out

    const clientFullName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim();
    const leadCreatedMs = lead.crm_created_date ? new Date(lead.crm_created_date).getTime() : new Date(lead.created_date).getTime();
    const wins = computeWindowsForLead(appt, leadCreatedMs, now);

    for (const w of wins) {
      if (abortRun) break;
      const key = reminderKey(lead.id, w.key, appt.date);

      // 1. Atomic claim in Postgres.
      let claim = await claimFresh(key, lead.id, appt.date, w.key, owner);
      if (!claim) claim = await claimExpiredLease(key, owner);
      if (!claim) { stats.skipped++; continue; } // already sent / live / backing off

      // 2-3. Send + collect Gmail message ids.
      const sendRes = await sendWindowEmails(lead, w, appt, gmailToken, key);

      if (sendRes.credentialError) {
        await markFailed(claim.id, 'gmail_credentials', sendRes.credentialError, 3600);
        await health.recordGmailCredentialsInvalid(sendRes.credentialError);
        await alerts.dispatchAlert({ level: 'critical', type: 'gmail_credentials_invalid', message: `Gmail send failed (credentials): ${sendRes.credentialError}` });
        stats.failed++; abortRun = true; break;
      }

      if (sendRes.hadFailure) {
        await markFailed(claim.id, sendRes.errorType || 'gmail_send', sendRes.lastError || 'send failed', 1800);
        stats.failed++;
        continue;
      }

      // 4. Mark claim based on actual delivery outcome.
      if (sendRes.messageIds.length > 0) {
        // At least one email reached a recipient — mark sent with Gmail message IDs.
        await markSent(claim.id, sendRes.messageIds);
        // 5. Write REMINDER_SENT Activity to Railway activities table (best-effort).
        await writeReminderSentActivity(lead.id, key, sendRes.customerSkippedNoEmail);
        await health.recordReminderSent(lead.id, w.key);
        stats.sent++;
        console.log(`[engine] ✓ ${w.key}${w.isCatchUp ? ' (catch-up)' : ''} for ${clientFullName} (${lead.id}) customer_skipped=${!!sendRes.customerSkippedNoEmail}`);
      } else {
        // Zero recipients reached (no customer email + no staff window, or customer opted out + no staff).
        // Mark skipped_no_recipient — terminal state, prevents re-claim hammering without false "sent".
        await markSkippedNoRecipient(claim.id);
        stats.skipped++;
        console.log(`[engine] ⊘ ${w.key}${w.isCatchUp ? ' (catch-up)' : ''} skipped_no_recipient for ${clientFullName} (${lead.id})`);
      }

    }

    // ── SMS, 12h/2h only — computed INDEPENDENTLY of the email `wins` match
    // above, not nested inside it. `wins` is deliberately a narrow ~25-minute
    // band (correct for email, which never needs to retry). SMS needs a much
    // WIDER retry range — per the approved quiet-hours policy, a window
    // blocked by quiet hours must be retried at the next compliant time,
    // right up until the appointment itself starts — so eligibility here is
    // "target time has passed AND the appointment hasn't started yet",
    // checked on every tick, with the Postgres claim (status='sent') as the
    // ONLY thing preventing a duplicate once it actually succeeds. A SEPARATE
    // claim (own reminder_claims row, own key namespace) from email's, so
    // one channel's outcome never affects the other.
    for (const smsWin of REMINDER_WINDOWS) {
      if (abortRun) break;
      if (!SMS_WINDOW_KEYS.has(smsWin.key)) continue;
      const targetMs = appt.ms - smsWin.minutesBefore * 60 * 1000;
      if (now < targetMs) continue; // window hasn't opened yet this tick
      const smsKey = smsReminderKey(lead.id, smsWin.key, appt.date);

      if (now >= appt.ms) {
        // The appointment has already started — "send only if ... the
        // appointment has not started" (approved policy). If a claim is
        // still sitting retryable (stuck on quiet_hours from an earlier
        // tick), close it out explicitly with a clear reason rather than
        // leaving it silently stuck forever.
        const expired = await claimExpiredLease(smsKey, owner);
        if (expired) {
          await markSkippedNoRecipient(expired.id); // last_error_type untouched — unchanged, deliberate scope boundary
          await writeSmsSkippedActivity(lead.id, smsWin.key, 'quiet_hours_window_exhausted'); // additive, independent of that column
          stats.sms_skipped++;
          console.log(`[engine] ⊘ sms ${smsWin.key} expired — no compliant sending window remained before the appointment for ${clientFullName} (${lead.id})`);
        }
        continue;
      }

      let smsClaim = await claimFresh(smsKey, lead.id, appt.date, `sms_${smsWin.key}`, owner);
      if (!smsClaim) smsClaim = await claimExpiredLease(smsKey, owner);
      if (!smsClaim) continue; // already sent, or still within another process's active lease

      // "deferred" = this attempt is happening well after the window's
      // natural target time (i.e. a quiet-hours retry, not the first try) —
      // sendWindowSms uses this to pick non-misleading wording (never a
      // stale "in 2 hours" once it's genuinely closer or farther away).
      const isDeferred = now > targetMs + 25 * 60 * 1000;
      const smsRes = await sendWindowSms(lead, smsWin, appt, { deferred: isDeferred });

      if (!smsRes.attempted) {
        // Feature not activated (SMS_AUTOMATED_REMINDERS_ENABLED unset, or
        // enabled_modules.sms off) — release the claim as skipped rather
        // than leaving it permanently stuck; a later run (once the feature
        // is actually turned on) re-evaluates it fresh.
        await markSkippedNoRecipient(smsClaim.id);
      } else if (smsRes.sent) {
        await markSent(smsClaim.id, []);
        stats.sms_sent++;
        console.log(`[engine] ✓ sms ${smsWin.key}${isDeferred ? ' (deferred past quiet hours)' : ''} for ${clientFullName} (${lead.id})`);
      } else if (smsRes.reason === 'quiet_hours') {
        // RETRYABLE, never terminal — approved policy: "determine the next
        // legally permitted sending time" rather than silently dropping the
        // reminder. A short backoff lets the next run (well inside this
        // window's now-wide eligibility range) re-check quiet hours fresh;
        // the loop above already stops retrying once the appointment starts.
        await markFailed(smsClaim.id, 'quiet_hours', 'outside permitted sending hours — will retry at next compliant time', 900);
        stats.sms_skipped++;
        console.log(`[engine] ⊘ sms ${smsWin.key} deferred (quiet hours) for ${clientFullName} (${lead.id}) — will retry`);
      } else {
        // Any other reason (no_consent, recipient_opted_out, no_phone,
        // twilio_not_configured, etc.) is a genuine, permanent skip for this
        // window — never retried. Persisted into last_error_type (see
        // markSkippedNoRecipient's header) so it's visible after the fact,
        // not just in this log line.
        await markSkippedNoRecipient(smsClaim.id, smsRes.reason);
        await writeSmsSkippedActivity(lead.id, smsWin.key, smsRes.reason);
        stats.sms_skipped++;
        console.log(`[engine] ⊘ sms ${smsWin.key} skipped (${smsRes.reason}) for ${clientFullName} (${lead.id})`);
      }
    }
  }

  const dur = Date.now() - startedAt;
  if (abortRun) {
    await health.recordRunFailure(new Error('gmail_credentials during run'), 'gmail_credentials', dur);
  } else {
    await health.recordRunSuccess(stats, dur);
  }
  console.log(`[engine] ══ RUN END ══ scanned=${stats.scanned} sent=${stats.sent} skipped=${stats.skipped} failed=${stats.failed} dur=${dur}ms`);
  return { ok: !abortRun, dryRun: false, stats, durationMs: dur, triggeredBy };
}

module.exports = {
  processReminders, REMINDER_WINDOWS, reminderKey, computeWindowsForLead, getAppointmentMs,
  // Exported for direct unit testing of the new SMS-window logic.
  smsReminderKey, sendWindowSms, SMS_WINDOW_KEYS,
  // Exported for direct unit testing of the new 48h/24h extended-email-window gate.
  EXTENDED_EMAIL_WINDOW_KEYS, extendedEmailRemindersEnabled, activeReminderWindows,
  // Exported for direct unit testing of the SMS skip-reason persistence fix.
  markSkippedNoRecipient,
  // Exported for a real-Postgres regression test proving the require-path
  // fix (`./db/client` -> `../db/client`) actually resolves and inserts.
  writeReminderSentActivity,
  // Exported for direct unit testing of the SMS-skip activity-visibility fix.
  writeSmsSkippedActivity, describeSmsSkipReason,
};