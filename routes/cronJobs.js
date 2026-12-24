/* eslint-disable no-undef */
/**
 * /api/v1/cron — Railway-native cron job endpoints (replaces Base44 automations).
 *
 * These endpoints are called by the Railway cron scheduler (or external cron)
 * to replace Base44 scheduled automations. Each endpoint is guarded by
 * X-Worker-Secret (WORKER_SECRET) to prevent external access.
 *
 * Current replacements:
 *   POST /api/v1/cron/daily-title-case-cleanup   — replaces dailyLeadTitleCaseCleanup
 *   POST /api/v1/cron/detect-duplicates          — replaces detectAndMergeDuplicatesByName
 *   POST /api/v1/cron/clear-intake-markers       — replaces clearNewIntakeLeadMarker
 *   POST /api/v1/cron/mark-invalid-contacts      — replaces markInvalidContactsAsContacts
 *   POST /api/v1/cron/sync-deals-from-leads      — replaces onLeadUpdatedSyncDeal
 *   POST /api/v1/cron/notify-crm-activity        — replaces notifyCRMActivity
 *   POST /api/v1/cron/notify-status-change       — replaces notifyStatusChange
 *   POST /api/v1/cron/send-project-status-email  — replaces sendProjectStatusEmail
 *
 * Each endpoint is idempotent and safe to retry.
 */
'use strict';

const express = require('express');
const { query } = require('../db/client');
const emailService = require('../lib/emailService');
const templates = require('../lib/emailTemplates');
const notificationRecipients = require('../lib/notificationRecipients');
const notificationPreferences = require('../lib/notificationPreferences');
const companyConfig = require('../lib/companyConfig');
const { isTerminalLostStatus } = require('../lib/leadStatus');

const router = express.Router();

// ── Auth: X-Worker-Secret ────────────────────────────────────────────────────
function requireWorkerSecret(req, res, next) {
  const secret = req.headers['x-worker-secret'];
  if (!process.env.WORKER_SECRET || secret !== process.env.WORKER_SECRET) {
    return res.status(401).json({ error: 'Unauthorized — missing or invalid X-Worker-Secret' });
  }
  next();
}

router.use(requireWorkerSecret);

// ── POST /diagnostics/send-deliverability-test ──────────────────────────────
// TEMPORARY, narrowly-scoped diagnostic for the December 2026 company-wide
// email-deliverability audit — sends ONE real email, through the exact SAME
// production path every real CRM email uses (lib/emailService.js ->
// lib/gmailSender.js, the same yaron@ecconstructiongroup.com sending
// identity/SPF/DKIM). Defaults to port25.com's well-known, free, no-signup
// authentication-results checker.
//
// SECURITY (hardened after review): this route is gated by X-Worker-Secret
// (the SAME shared-secret model every other route in this file already
// uses), but that alone would let anyone holding the secret use it as an
// open relay to an arbitrary address — unacceptable even for a temporary
// diagnostic. Two additional, independent controls:
//   1. Allowlist — `to` must exactly match an entry in the comma-separated
//      DELIVERABILITY_TEST_ALLOWLIST env var (unset/empty = allowlist is
//      just the port25 checker; no operator-supplied address is ever
//      accepted until explicitly added there). A non-allowlisted `to` is
//      refused with 403, never silently sent.
//   2. Rate limit — at most one send per 30 seconds, process-wide
//      (in-memory; acceptable for a temporary, single-instance diagnostic
//      tool, never a substitute for lib/emailDailySendTracker.js's own
//      durable, account-wide daily cap, which still applies underneath).
// Remove this route once the audit is done.
let lastDeliverabilityTestAt = 0;
const DELIVERABILITY_TEST_MIN_INTERVAL_MS = 30000;

router.post('/diagnostics/send-deliverability-test', async (req, res) => {
  try {
    const to = (req.body && req.body.to) || 'check-auth@verifier.port25.com';
    const allowlist = ['check-auth@verifier.port25.com']
      .concat((process.env.DELIVERABILITY_TEST_ALLOWLIST || '').split(',').map((s) => s.trim()).filter(Boolean));
    if (!allowlist.includes(to)) {
      return res.status(403).json({ error: 'recipient_not_allowlisted', message: 'This address is not in DELIVERABILITY_TEST_ALLOWLIST.' });
    }
    const now = Date.now();
    if (now - lastDeliverabilityTestAt < DELIVERABILITY_TEST_MIN_INTERVAL_MS) {
      return res.status(429).json({ error: 'rate_limited', message: 'At most one deliverability test send per 30 seconds.' });
    }
    lastDeliverabilityTestAt = now;

    const idempotencyKey = `deliverability-test:${Date.now()}`;
    const result = await emailService.send({
      to,
      subject: 'EC Construction Group — Automated Deliverability Test',
      htmlBody: '<p>This is an automated authentication/deliverability test from EC Construction Group\'s CRM, sent through its real production email-sending path.</p>',
      textBody: 'This is an automated authentication/deliverability test from EC Construction Group\'s CRM, sent through its real production email-sending path.',
      idempotencyKey,
    });
    res.json({ ok: !!result.ok, idempotencyKey, to, result });
  } catch (e) {
    console.error('[cron] send-deliverability-test error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /diagnostics/backfill-dmarc-reports ─────────────────────────────────
// TEMPORARY, narrowly-scoped diagnostic for the December 2026 DMARC-monitor
// backfill — worker-secret gated, same pattern as the route above. Remove
// once the backfill is confirmed complete. Body: { dryRun?: boolean (default
// true), maxResults?: number }.
router.post('/diagnostics/backfill-dmarc-reports', async (req, res) => {
  try {
    const dryRun = req.body && req.body.dryRun === false ? false : true;
    const maxResults = (req.body && Number(req.body.maxResults)) || 250;
    const result = await require('../lib/dmarcReportMonitor').backfillHistoricalReports({ dryRun, maxResults });
    res.json(result);
  } catch (e) {
    console.error('[cron] backfill-dmarc-reports error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /daily-title-case-cleanup ──────────────────────────────────────────
// Replaces Base44 automation: dailyLeadTitleCaseCleanup
// Normalizes lead first_name/last_name to Title Case (e.g. "JOHN" → "John")
router.post('/daily-title-case-cleanup', async (req, res) => {
  try {
    const { rows } = await query(`
      SELECT id, first_name, last_name FROM leads
      WHERE first_name != initcap(first_name)
         OR last_name != initcap(last_name)
      LIMIT 500
    `);

    let updated = 0;
    for (const row of rows) {
      const fn = row.first_name ? row.first_name.charAt(0).toUpperCase() + row.first_name.slice(1).toLowerCase() : null;
      const ln = row.last_name ? row.last_name.charAt(0).toUpperCase() + row.last_name.slice(1).toLowerCase() : null;
      if (fn !== row.first_name || ln !== row.last_name) {
        await query('UPDATE leads SET first_name = $1, last_name = $2, updated_at = NOW() WHERE id = $3', [fn, ln, row.id]);
        updated++;
      }
    }

    res.json({ ok: true, checked: rows.length, updated, job: 'daily-title-case-cleanup' });
  } catch (e) {
    console.error('[cron] title-case-cleanup error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /detect-duplicates ─────────────────────────────────────────────────
// Replaces Base44 automation: detectAndMergeDuplicatesByName
// Detects leads with the same name (case-insensitive) and reports them.
// Does NOT auto-merge — only reports for manual review.
router.post('/detect-duplicates', async (req, res) => {
  try {
    const { rows } = await query(`
      SELECT lower(first_name || ' ' || last_name) as full_name,
             array_agg(id) as lead_ids,
             array_agg(first_name || ' ' || last_name) as names,
             array_agg(status) as statuses,
             count(*) as cnt
      FROM leads
      WHERE first_name IS NOT NULL AND last_name IS NOT NULL
        AND status NOT IN ('Lost', 'DNQ')
      GROUP BY lower(first_name || ' ' || last_name)
      HAVING count(*) > 1
      ORDER BY cnt DESC
      LIMIT 100
    `);

    res.json({ ok: true, duplicateGroups: rows.length, duplicates: rows, job: 'detect-duplicates' });
  } catch (e) {
    console.error('[cron] detect-duplicates error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /audit-lead-names ────────────────────────────────────────────────────
// Read-only diagnostic for the "missing customer initials avatar" report
// (Amelie Frank, December 2026) — never writes anything. See
// scripts/auditLeadNameFields.js's own header for the exact queries this
// runs (blank first_name/last_name, and a full name captured in one
// field rather than split). Lets an operator confirm a specific lead's
// real stored first_name/last_name without any database credential.
router.get('/audit-lead-names', requireWorkerSecret, async (req, res) => {
  try {
    const { runAudit } = require('../scripts/auditLeadNameFields');
    const report = await runAudit({ q: req.query.q, limit: req.query.limit ? parseInt(req.query.limit, 10) : undefined });
    res.json({ ok: true, job: 'audit-lead-names', ...report });
  } catch (e) {
    console.error('[cron] audit-lead-names error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /clear-intake-markers ───────────────────────────────────────────────
// Replaces Base44 automation: clearNewIntakeLeadMarker
// Clears is_new_intake_lead flag for leads that have been reviewed (reviewed_at IS NOT NULL)
// or are older than 7 days.
router.post('/clear-intake-markers', async (req, res) => {
  try {
    const { rowCount } = await query(`
      UPDATE leads
      SET is_new_intake_lead = false, updated_at = NOW()
      WHERE is_new_intake_lead = true
        AND (reviewed_at IS NOT NULL OR created_at < NOW() - INTERVAL '7 days')
    `);

    res.json({ ok: true, cleared: rowCount, job: 'clear-intake-markers' });
  } catch (e) {
    console.error('[cron] clear-intake-markers error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /mark-invalid-contacts ─────────────────────────────────────────────
// Replaces Base44 automation: markInvalidContactsAsContacts
// Marks leads with invalid phone AND no email as record_type = 'Contact'
// (they're not actionable leads).
router.post('/mark-invalid-contacts', async (req, res) => {
  try {
    const { rowCount } = await query(`
      UPDATE leads
      SET record_type = 'Contact', updated_at = NOW()
      WHERE record_type = 'Lead'
        AND (phone IS NULL OR phone = '' OR length(regexp_replace(phone, '\\D', '', 'g')) < 10)
        AND (email IS NULL OR email = '')
        AND status NOT IN ('Sold', 'Appointment scheduled', 'Canceled – Waiting for Reschedule')
    `);

    res.json({ ok: true, marked: rowCount, job: 'mark-invalid-contacts' });
  } catch (e) {
    console.error('[cron] mark-invalid-contacts error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /sync-deals-from-leads ──────────────────────────────────────────────
// Replaces Base44 automation: onLeadUpdatedSyncDeal
// For leads with status = 'Sold', ensures a Deal exists.
// Creates a Deal if one doesn't exist for the lead.
router.post('/sync-deals-from-leads', async (req, res) => {
  try {
    const { rows: soldLeads } = await query(`
      SELECT l.id, l.lead_id, l.first_name, l.last_name, l.assigned_rep, l.owner_id
      FROM leads l
      WHERE l.status = 'Sold'
        AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.lead_id = l.id)
      LIMIT 100
    `);

    let created = 0;
    for (const lead of soldLeads) {
      const dealName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim() + ' — Deal';
      await query(`
        INSERT INTO deals (lead_id, name, stage, assigned_rep, created_at, updated_at)
        VALUES ($1, $2, 'Sold / Estimate Approved', $3, NOW(), NOW())
        ON CONFLICT DO NOTHING
      `, [lead.id, dealName, lead.assigned_rep || lead.owner_display_name || null]);
      created++;
    }

    res.json({ ok: true, checked: soldLeads.length, created, job: 'sync-deals-from-leads' });
  } catch (e) {
    console.error('[cron] sync-deals-from-leads error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /notify-crm-activity ───────────────────────────────────────────────
// Replaces Base44 automation: notifyCRMActivity
// Sends email notification to office when a lead is updated.
// Queries recent lead updates and sends a summary email.
router.post('/notify-crm-activity', async (req, res) => {
  try {
    const { lead_id, activity_type, changes, content } = req.body || {};

    if (!lead_id) return res.status(400).json({ error: 'lead_id required' });

    // Get lead data from Postgres
    const { rows } = await query(
      `SELECT l.*, o.display_name AS owner_display_name
       FROM leads l LEFT JOIN owners o ON o.id = l.owner_id
       WHERE l.id = $1`,
      [lead_id]
    );
    const lead = rows[0];
    if (!lead) return res.status(404).json({ error: 'lead not found' });

    const leadName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim();
    const repName = lead.owner_display_name || 'Unassigned';
    const crmUrl = require('../lib/crmUrl').getCrmBaseUrl();

    const html = templates.crmActivityEmail({
      title: activity_type || 'CRM Activity Update',
      leadName,
      leadId: lead.id,
      repName,
      activityType: activity_type,
      changes: changes || [],
      content: content || '',
      timestamp: new Date().toLocaleString('en-US', { timeZone: await companyConfig.getTimezone() }),
      crmUrl,
    });

    // Narrowed by the ACTIVITY category, matching the canonical
    // lib/crmActivityNotifier.js pipeline this endpoint mirrors — so a staff
    // member who opted out of generic activity emails never receives this
    // either (activity_type is caller-supplied free text, not one of
    // lib/crmActivityNotifier.js's own typed actions, so there is no more
    // specific category to map it to here).
    const staffRecipients = await notificationPreferences.filterRecipientsForCategory(
      await notificationRecipients.getAllStaffRecipients(),
      notificationPreferences.CATEGORIES.ACTIVITY
    );
    if (!staffRecipients[0]) return res.json({ ok: false, skipped: 'no_recipient_configured', leadId: lead.id, job: 'notify-crm-activity' });

    const result = await emailService.send({
      to: staffRecipients[0],
      cc: staffRecipients.slice(1),
      subject: `CRM Activity: ${leadName} — ${activity_type || 'Update'}`,
      htmlBody: html,
      idempotencyKey: `crm-activity:${lead.id}:${Date.now()}`,
      role: 'activity_notification',
    });

    res.json({ ok: !!result.ok, leadId: lead.id, job: 'notify-crm-activity' });
  } catch (e) {
    console.error('[cron] notify-crm-activity error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /notify-status-change ──────────────────────────────────────────────
// Replaces Base44 automation: notifyStatusChange
// Sends email to customer when lead status changes.
router.post('/notify-status-change', async (req, res) => {
  try {
    const { lead_id, old_status, new_status } = req.body || {};
    if (!lead_id) return res.status(400).json({ error: 'lead_id required' });

    const { rows } = await query(
      `SELECT l.*, o.display_name AS owner_display_name
       FROM leads l LEFT JOIN owners o ON o.id = l.owner_id
       WHERE l.id = $1`,
      [lead_id]
    );
    const lead = rows[0];
    if (!lead) return res.status(404).json({ error: 'lead not found' });
    if (!lead.email) return res.json({ ok: true, skipped: 'no customer email', job: 'notify-status-change' });
    if (lead.customer_reminders_disabled) return res.json({ ok: true, skipped: 'customer opted out', job: 'notify-status-change' });
    // A lead in any terminal-lost status ('Lost', 'Closed Lost', 'DNQ',
    // 'Cancelled' — lib/leadStatus.js#TERMINAL_LOST_STATUSES) never gets
    // another customer-facing email, regardless of what old_status/new_status
    // the caller passed — the lead's own CURRENT status (just fetched above)
    // is the only thing trusted here.
    if (isTerminalLostStatus(lead.status)) return res.json({ ok: true, skipped: 'lead_closed_lost', job: 'notify-status-change' });

    const clientName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim() || 'Customer';
    const crmUrl = require('../lib/crmUrl').getCrmBaseUrl();
    const html = templates.statusChangeEmail({
      clientName,
      itemName: clientName,
      oldStatus: old_status,
      newStatus: new_status,
      crmUrl,
    });

    const result = await emailService.send({
      to: lead.email,
      cc: await notificationPreferences.filterRecipientsForCategory(
        await notificationRecipients.getAllStaffRecipients(),
        notificationPreferences.CATEGORIES.STATUS_CHANGE
      ),
      subject: `Project Status Update — ${await notificationRecipients.getSenderName()}`,
      htmlBody: html,
      idempotencyKey: `status-change:${lead.id}:${new_status}`,
      role: 'status_notification',
    });

    res.json({ ok: !!result.ok, leadId: lead.id, job: 'notify-status-change' });
  } catch (e) {
    console.error('[cron] notify-status-change error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /send-project-status-email ─────────────────────────────────────────
// Replaces Base44 automation: sendProjectStatusEmail
// Sends project status email to customer.
router.post('/send-project-status-email', async (req, res) => {
  try {
    const { lead_id, project_status, custom_message } = req.body || {};
    if (!lead_id) return res.status(400).json({ error: 'lead_id required' });

    const { rows } = await query(
      `SELECT l.*, o.display_name AS owner_display_name
       FROM leads l LEFT JOIN owners o ON o.id = l.owner_id
       WHERE l.id = $1`,
      [lead_id]
    );
    const lead = rows[0];
    if (!lead) return res.status(404).json({ error: 'lead not found' });
    if (!lead.email) return res.json({ ok: true, skipped: 'no customer email', job: 'send-project-status-email' });
    if (isTerminalLostStatus(lead.status)) return res.json({ ok: true, skipped: 'lead_closed_lost', job: 'send-project-status-email' });

    const companyName = await notificationRecipients.getSenderName();
    const firstName = lead.first_name || 'there';
    const ownerName = lead.owner_display_name || companyName;
    const html = templates.statusChangeEmail({
      clientName: firstName,
      itemName: project_status || 'Project Update',
      oldStatus: 'Previous',
      newStatus: project_status || 'Update',
      crmUrl: require('../lib/crmUrl').getCrmBaseUrl(),
    });

    const result = await emailService.send({
      to: lead.email,
      cc: await notificationPreferences.filterRecipientsForCategory(
        await notificationRecipients.getAllStaffRecipients(),
        notificationPreferences.CATEGORIES.STATUS_CHANGE
      ),
      subject: `Project Status: ${project_status || 'Update'} — ${companyName}`,
      htmlBody: html,
      idempotencyKey: `project-status:${lead.id}:${project_status || 'update'}`,
      role: 'project_status',
    });

    res.json({ ok: !!result.ok, leadId: lead.id, job: 'send-project-status-email' });
  } catch (e) {
    console.error('[cron] send-project-status-email error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /apply-migrations ─────────────────────────────────────────────────
// Runs node db/migrate.js to apply all pending schema migrations.
// Returns the script's stdout/stderr as JSON.
router.post('/apply-migrations', async (req, res) => {
  const { execFile } = require('child_process');
  const path = require('path');
  const fs = require('fs');

  const migratePath = path.resolve(__dirname, '..', 'db', 'migrate.js');
  if (!fs.existsSync(migratePath)) {
    return res.status(404).json({ error: 'db/migrate.js not found', path: migratePath });
  }

  try {
    execFile('node', [migratePath], {
      timeout: 120000,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env },
      cwd: path.resolve(__dirname, '..'),
    }, (err, stdout, stderr) => {
      if (err && err.code !== 0) {
        console.error('[cron] apply-migrations process error:', err.message);
      }
      res.json({
        ok: !err || err.code === 0,
        exitCode: err ? err.code : 0,
        stdout,
        stderr: stderr || '',
        job: 'apply-migrations',
      });
    });
  } catch (e) {
    console.error('[cron] apply-migrations error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /diagnose-reminder-lead ─────────────────────────────────────────────
// READ-ONLY diagnostic: searches canonical Railway `leads` by phone, name, or
// external_ref, then checks whether the matched lead is present in
// `reminder_leads`. No writes. Used to prove presence/absence without inferring
// from Base44 fields.
router.post('/diagnose-reminder-lead', async (req, res) => {
  try {
    const { phone, first_name, last_name, external_ref } = req.body || {};
    const conditions = [];
    const params = [];
    let idx = 1;

    if (external_ref) {
      conditions.push(`l.external_ref = $${idx++}`);
      params.push(external_ref);
    }
    if (phone) {
      // Normalize: strip non-digits for comparison
      conditions.push(`REGEXP_REPLACE(l.phone, '\\D', '', 'g') = REGEXP_REPLACE($${idx++}, '\\D', '', 'g')`);
      params.push(phone);
    }
    if (first_name && last_name) {
      conditions.push(`LOWER(l.first_name) = LOWER($${idx++}) AND LOWER(l.last_name) = LOWER($${idx++})`);
      params.push(first_name);
      params.push(last_name);
    }

    if (conditions.length === 0) {
      return res.status(400).json({ error: 'At least one of phone, first_name+last_name, or external_ref is required' });
    }

    // Appointments live in a separate `appointments` table (start_at TIMESTAMPTZ).
    // Derive appointment_date/time in Pacific from the earliest active appointment.
    const leadSql = `
      SELECT l.id, l.external_ref, l.first_name, l.last_name, l.email, l.phone,
             l.property_address, l.city, l.project_type, l.follow_up_date,
             l.follow_up_time, l.follow_up_type,
             to_char(appt.start_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD') AS appointment_date,
             to_char(appt.start_at AT TIME ZONE 'America/Los_Angeles', 'HH24:MI') AS appointment_time,
             l.budget_range, l.notes, l.customer_reminders_disabled,
             l.crm_created_date, l.created_at,
             o.display_name AS owner_display_name, o.email AS owner_email
      FROM leads l
      LEFT JOIN owners o ON o.id = l.owner_id
      LEFT JOIN LATERAL (
        SELECT a.start_at FROM appointments a
        WHERE a.lead_id = l.id
          AND a.status IN ('scheduled','confirmed')
        ORDER BY a.start_at ASC
        LIMIT 1
      ) appt ON true
      WHERE ${conditions.join(' OR ')}
      ORDER BY l.created_at DESC
      LIMIT 10`;
    const { rows: leadRows } = await query(leadSql, params);

    // For each matched lead, check if it exists in reminder_leads
    const reminderIdFor = (r) => r.external_ref || r.id;
    const reminderIds = leadRows.map(reminderIdFor);
    let reminderRows = [];
    if (reminderIds.length > 0) {
      const { rows } = await query(
        `SELECT id, follow_up_date, appointment_date, customer_reminders_disabled, updated_at
         FROM reminder_leads WHERE id = ANY($1::text[])`,
        [reminderIds]
      );
      reminderRows = rows;
    }
    const reminderMap = new Map(reminderRows.map(r => [r.id, r]));

    const results = leadRows.map(r => {
      const rid = reminderIdFor(r);
      const rem = reminderMap.get(rid);
      return {
        railway_id: r.id,
        external_ref: r.external_ref,
        reminder_id: rid,
        first_name: r.first_name,
        last_name: r.last_name,
        email: r.email,
        phone: r.phone,
        appointment_date: r.appointment_date,
        appointment_time: r.appointment_time,
        follow_up_date: r.follow_up_date,
        follow_up_time: r.follow_up_time,
        assigned_rep: r.assigned_rep,
        owner_display_name: r.owner_display_name,
        customer_reminders_disabled: r.customer_reminders_disabled,
        crm_created_date: r.crm_created_date,
        in_reminder_leads: !!rem,
        reminder_leads_row: rem || null,
      };
    });

    res.json({
      search_criteria: { phone, first_name, last_name, external_ref },
      matches: results.length,
      leads: results,
    });
  } catch (e) {
    console.error('[cron] diagnose-reminder-lead error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /backfill-reminder-leads ─────────────────────────────────────────────
// Railway-native backfill: reconciles reminder_leads with canonical Railway leads.
// No Base44 dependency. Runs scripts/backfillReminderLeadsFromRailway.js.
// Idempotent: upserts eligible leads, clears stale dates, deletes orphans.
router.post('/backfill-reminder-leads', async (req, res) => {
  const { execFile } = require('child_process');
  const path = require('path');
  const fs = require('fs');

  const scriptPath = path.resolve(__dirname, '..', 'scripts', 'backfillReminderLeadsFromRailway.js');
  if (!fs.existsSync(scriptPath)) {
    return res.status(404).json({ error: 'backfillReminderLeadsFromRailway.js not found', path: scriptPath });
  }

  const isDryRun = req.body && req.body.dryRun === true;
  const args = [scriptPath];
  if (isDryRun) args.push('--dry-run');

  try {
    execFile('node', args, {
      timeout: 180000,
      maxBuffer: 20 * 1024 * 1024,
      env: { ...process.env },
      cwd: path.resolve(__dirname, '..'),
    }, (err, stdout, stderr) => {
      if (err && err.code !== 0) {
        console.error('[cron] backfill-reminder-leads process error:', err.message);
      }
      res.json({
        ok: !err || err.code === 0,
        exitCode: err ? err.code : 0,
        stdout,
        stderr: stderr || '',
        job: 'backfill-reminder-leads',
        dryRun: isDryRun,
      });
    });
  } catch (e) {
    console.error('[cron] backfill-reminder-leads error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /diagnose-reminder-delivery ─────────────────────────────────────────
// READ-ONLY diagnostic: traces a lead's full reminder delivery pipeline.
// Queries reminder_claims, email_send_claims, email_send_logs, and Gmail
// message IDs for a given lead_id. No writes. Used for delivery acceptance.
router.post('/diagnose-reminder-delivery', async (req, res) => {
  try {
    const { lead_id, name } = req.body || {};
    if (!lead_id && !name) return res.status(400).json({ error: 'lead_id or name required' });
    // Logic lives in lib/reminderDeliveryDiagnostics.js (extracted verbatim)
    // so routes/reminderDiagnostics.js's CRM-admin-authenticated route can
    // reuse the exact same read-only query logic without duplicating it or
    // calling this X-Worker-Secret-gated route from the browser.
    const result = await require('../lib/reminderDeliveryDiagnostics').getReminderDeliveryDiagnostics({ lead_id, name });
    res.json(result);
  } catch (e) {
    console.error('[cron] diagnose-reminder-delivery error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /diagnose-deal ──────────────────────────────────────────────────────
// READ-ONLY diagnostic: queries the canonical Railway `deals` table by UUID
// (id) or legacy_base44_id, then checks the linked lead. No writes. Used to
// trace why a Deal Detail page shows "Deal not found" for a real Railway UUID.
router.post('/diagnose-deal', async (req, res) => {
  try {
    const { deal_id } = req.body || {};
    if (!deal_id) return res.status(400).json({ error: 'deal_id required' });

    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const isUuid = UUID_RE.test(String(deal_id));

    // Query by id (UUID) OR legacy_base44_id (TEXT).
    // Cast $1 to uuid for the id comparison — PostgreSQL cannot compare text = uuid.
    let dealRows;
    if (isUuid) {
      // Use separate params: $1::uuid for id, $2 (text) for legacy_base44_id.
      // Sharing $1 causes PostgreSQL to infer uuid type for BOTH comparisons.
      const { rows } = await query(
        'SELECT * FROM deals WHERE id = $1::uuid OR legacy_base44_id = $2 LIMIT 1',
        [deal_id, deal_id]
      );
      dealRows = rows;
    } else {
      const { rows } = await query(
        'SELECT * FROM deals WHERE legacy_base44_id = $1 LIMIT 1',
        [deal_id]
      );
      dealRows = rows;
    }

    const deal = dealRows[0];
    if (!deal) {
      // Not found — check total deal count and recent deals for context
      const { rows: countRows } = await query('SELECT COUNT(*) as cnt FROM deals');
      const { rows: recentRows } = await query(
        'SELECT id, legacy_base44_id, name, lead_id, created_at FROM deals ORDER BY created_at DESC LIMIT 5'
      );
      return res.json({
        found: false,
        deal_id,
        is_uuid: isUuid,
        total_deals: parseInt(countRows[0].cnt, 10),
        recent_deals: recentRows,
      });
    }

    // Deal found — check linked lead
    let lead = null;
    if (deal.lead_id) {
      const { rows: leadRows } = await query(
        'SELECT id, external_ref, first_name, last_name, email, phone, status FROM leads WHERE id = $1 LIMIT 1',
        [deal.lead_id]
      );
      lead = leadRows[0] || null;
    }

    res.json({
      found: true,
      deal_id,
      is_uuid: isUuid,
      deal: {
        id: deal.id,
        legacy_base44_id: deal.legacy_base44_id,
        name: deal.name,
        lead_id: deal.lead_id,
        stage: deal.stage,
        amount: deal.amount,
        assigned_rep: deal.assigned_rep,
        created_at: deal.created_at,
        updated_at: deal.updated_at,
      },
      lead,
    });
  } catch (e) {
    console.error('[cron] diagnose-deal error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /reconcile-calendar-appointments ─────────────────────────────────────
// FORMERLY: manifested a lead's independent Follow-Up (follow_up_date/type)
// into a real `appointments` row + Google Calendar event whenever a lead had
// a Follow-Up but no active Appointment. Disabled — this directly violates
// two invariants: (1) CLAUDE.md's "never insert into appointments outside
// lib/booking/bookingService.js" (this endpoint inserted directly, with NO
// owner-lock/conflict check at all — it could double-book a slot); (2) the
// deliberate Appointment/Follow-Up separation (a Follow-Up must never create
// or overwrite an Appointment — see lib/booking/appointmentView.js /
// lib/followUp.js). A lead's Follow-Up is an internal next-action note; it
// is surfaced correctly today via `lead.follow_up_*` and never needs (or
// should get) a fabricated Appointment or an unrequested Google Calendar
// invite. The one thing this endpoint did that IS still legitimate — retrying
// permanently-'dead' calendar_outbox rows — is preserved below, unchanged.
router.post('/reconcile-calendar-appointments', async (req, res) => {
  try {
    // Reset 'dead' calendar_outbox rows to 'pending' so the worker retries.
    let resetDead = 0;
    try {
      const { rowCount } = await query(`
        UPDATE calendar_outbox SET status = 'pending', next_attempt_at = NOW(),
               claimed_by = NULL, claimed_at = NULL, updated_at = NOW()
        WHERE status = 'dead'
      `);
      resetDead = rowCount || 0;
    } catch (e) {
      console.warn('[cron] reconcile-calendar: dead reset failed:', e.message);
    }

    res.json({
      ok: true,
      job: 'reconcile-calendar-appointments',
      appointment_mirroring_disabled: true,
      reason: 'Follow-Up must never create or overwrite an Appointment (see lib/followUp.js) — this endpoint no longer mirrors follow_up_* into appointments.',
      dead_outbox_reset: resetDead,
    });
  } catch (e) {
    console.error('[cron] reconcile-calendar-appointments error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /diagnose-calendar-outbox ──────────────────────────────────────────
// READ-ONLY diagnostic: queries calendar_outbox status counts, recent entries,
// and appointment sync state. No writes. Used to prove the outbox worker is
// processing entries and Google Calendar events are being created/updated/cancelled.
router.post('/diagnose-calendar-outbox', async (req, res) => {
  try {
    const { lead_id } = req.body || {};

    // 1. Outbox status counts
    const { rows: statusRows } = await query(`
      SELECT status, count(*) as cnt
      FROM calendar_outbox
      GROUP BY status
      ORDER BY status
    `);
    const statusCounts = {};
    for (const r of statusRows) statusCounts[r.status] = parseInt(r.cnt, 10);

    // 2. Recent outbox entries (last 20)
    const { rows: recentRows } = await query(`
      SELECT id, appointment_id, action, slot, version, google_event_id,
             status, attempts, last_error, created_at, updated_at, next_attempt_at
      FROM calendar_outbox
      ORDER BY created_at DESC
      LIMIT 20
    `);

    // 3. Appointments with sync state
    let appointmentStats = {};
    const { rows: apptStatsRows } = await query(`
      SELECT calendar_sync_status, count(*) as cnt
      FROM appointments
      GROUP BY calendar_sync_status
    `);
    for (const r of apptStatsRows) appointmentStats[r.calendar_sync_status || 'null'] = parseInt(r.cnt, 10);

    // 4. Appointments with google_event_id set (proves worker processed creates)
    const { rows: syncedAppts } = await query(`
      SELECT a.id, a.lead_id, a.start_at, a.end_at, a.status, a.calendar_sync_status,
             a.google_event_id, a.google_travel_event_id, a.calendar_synced_at,
             l.first_name, l.last_name, l.follow_up_type
      FROM appointments a
      LEFT JOIN leads l ON l.id = a.lead_id
      WHERE a.google_event_id IS NOT NULL
      ORDER BY a.calendar_synced_at DESC
      LIMIT 10
    `);

    // 5. Appointments NOT synced (pending or error)
    const { rows: unsyncedAppts } = await query(`
      SELECT a.id, a.lead_id, a.start_at, a.status, a.calendar_sync_status,
             a.google_event_id, a.google_travel_event_id,
             l.first_name, l.last_name, l.follow_up_type
      FROM appointments a
      LEFT JOIN leads l ON l.id = a.lead_id
      WHERE a.calendar_sync_status IS NULL OR a.calendar_sync_status != 'synced'
      ORDER BY a.start_at DESC
      LIMIT 10
    `);

    // 6. If lead_id specified, get that lead's outbox entries
    let leadOutbox = null;
    if (lead_id) {
      const { rows: leadAppts } = await query(
        `SELECT id, start_at, end_at, status, calendar_sync_status,
                google_event_id, google_travel_event_id, calendar_synced_at
         FROM appointments WHERE lead_id = $1 ORDER BY start_at DESC LIMIT 5`,
        [lead_id]
      );
      const apptIds = leadAppts.map(a => a.id);
      let leadOutboxRows = [];
      if (apptIds.length > 0) {
        const { rows } = await query(
          `SELECT id, appointment_id, action, slot, version, google_event_id,
                  status, attempts, last_error, created_at, updated_at
           FROM calendar_outbox WHERE appointment_id = ANY($1::uuid[])
           ORDER BY created_at DESC LIMIT 20`,
          [apptIds]
        );
        leadOutboxRows = rows;
      }
      leadOutbox = { appointments: leadAppts, outbox: leadOutboxRows };
    }

    res.json({
      outbox_status_counts: statusCounts,
      appointment_sync_counts: appointmentStats,
      recent_outbox: recentRows.map(r => ({
        action: r.action,
        status: r.status,
        google_event_id: r.google_event_id,
        attempts: r.attempts,
        last_error: r.last_error ? r.last_error.substring(0, 100) : null,
        created_at: r.created_at,
        updated_at: r.updated_at
      })),
      synced_appointments: syncedAppts.map(a => ({
        id: a.id,
        lead: a.first_name ? `${a.first_name} ${a.last_name}` : null,
        follow_up_type: a.follow_up_type,
        start_at: a.start_at,
        status: a.status,
        calendar_sync_status: a.calendar_sync_status,
        google_event_id: a.google_event_id,
        google_travel_event_id: a.google_travel_event_id,
        synced_at: a.calendar_synced_at
      })),
      unsynced_appointments: unsyncedAppts.map(a => ({
        id: a.id,
        lead: a.first_name ? `${a.first_name} ${a.last_name}` : null,
        follow_up_type: a.follow_up_type,
        start_at: a.start_at,
        status: a.status,
        calendar_sync_status: a.calendar_sync_status,
        google_event_id: a.google_event_id
      })),
      lead_specific: leadOutbox,
    });
  } catch (e) {
    console.error('[cron] diagnose-calendar-outbox error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /drain-calendar-outbox ──────────────────────────────────────────────
// Drains the calendar_outbox: reaps stuck 'processing' rows, then claims and
// processes pending/failed rows via the canonical calendarOutbox library.
//
// CANONICAL DRAINER: noble-illumination (scripts/calendarOutboxWorker.js,
// continuous loop). This endpoint is a MANUAL BACKUP only — it is NOT invoked
// by any Railway cron or scheduler. artistic-determination (the */15 cron)
// runs reminderWorker.js only and does NOT call this endpoint.
//
// Uses the SAME lib/booking/calendarOutbox.js as the standalone worker.
// The FOR UPDATE SKIP LOCKED claim pattern prevents duplicate processing
// even if both run concurrently. Idempotency keys + deterministic Google
// event IDs prevent duplicate events on retry.
//
// No Base44. No direct Google API calls from the caller. Uses the durable
// outbox pattern with service-account DWD impersonation.
router.post('/drain-calendar-outbox', async (req, res) => {
  try {
    const { pool } = require('../db/client');
    const outbox = require('../lib/booking/calendarOutbox');

    const workerId = `cron-drain-${process.pid}-${Date.now()}`;
    const opts = {
      batchSize: parseInt(process.env.CALENDAR_OUTBOX_BATCH || '20', 10),
      leaseMs: parseInt(process.env.CALENDAR_OUTBOX_LEASE_MS || '60000', 10),
    };

    // 1. Reap stuck 'processing' rows whose lease expired → back to 'pending'
    await outbox.reapStuck(pool, opts.leaseMs);

    // 2. Claim + process pending/failed rows (FOR UPDATE SKIP LOCKED)
    const result = await outbox.claimAndProcess(pool, workerId, opts);

    // 3. Get current status counts for the response
    const { rows: statusRows } = await query(`
      SELECT status, count(*) as cnt FROM calendar_outbox GROUP BY status ORDER BY status
    `);
    const statusCounts = {};
    for (const r of statusRows) statusCounts[r.status] = parseInt(r.cnt, 10);

    res.json({
      ok: true,
      job: 'drain-calendar-outbox',
      worker_id: workerId,
      claimed: result.claimed,
      processed: result.processed,
      remaining: statusCounts,
    });
  } catch (e) {
    console.error('[cron] drain-calendar-outbox error:', e.message);
    res.status(500).json({ error: e.message, job: 'drain-calendar-outbox' });
  }
});

// ── POST /reset-calendar-outbox-stuck — reset stuck pending/failed outbox rows ──
// Resets calendar_outbox rows that are stuck in 'pending' or 'failed' with
// future next_attempt_at (retry backoff) back to 'pending' with immediate
// next_attempt_at = NOW(). Also resets 'dead' rows. Use when the standalone
// calendar-outbox-worker is down and the backlog is growing.
router.post('/reset-calendar-outbox-stuck', async (req, res) => {
  try {
    const { rowCount } = await query(`
      UPDATE calendar_outbox
      SET status = 'pending', next_attempt_at = NOW(),
          claimed_by = NULL, claimed_at = NULL, updated_at = NOW()
      WHERE status IN ('pending', 'failed', 'dead', 'processing')
        AND (next_attempt_at IS NULL OR next_attempt_at > NOW() OR status IN ('dead', 'processing'))
    `);
    const { rows: statusRows } = await query(`
      SELECT status, count(*) as cnt FROM calendar_outbox GROUP BY status ORDER BY status
    `);
    const statusCounts = {};
    for (const r of statusRows) statusCounts[r.status] = parseInt(r.cnt, 10);
    res.json({ ok: true, reset: rowCount, remaining: statusCounts, job: 'reset-calendar-outbox-stuck' });
  } catch (e) {
    console.error('[cron] reset-calendar-outbox-stuck error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /diagnose-watchdog — runs watchdog probes inline and returns results ──
// Diagnoses why the production-watchdog cron service might be failing.
// Runs the SAME logic as productionWatchdog.js but returns results instead
// of calling process.exit(). This reveals the exact failure point.
router.post('/diagnose-watchdog', async (req, res) => {
  try {
    const db = require('../db/client');
    const { getMonitoredServices } = require('../lib/monitoring/serviceInventory');
    const { probeService } = require('../lib/monitoring/healthProbes');
    const crashLoop = require('../lib/monitoring/crashLoopDetector');
    const { verifyAndPromote } = require('../lib/monitoring/knownGoodBaseline');
    const { dispatchMonitoringAlert } = require('../lib/monitoring/alertDispatcher');
    const { evaluateRecovery } = require('../lib/monitoring/recoveryPolicy');

    const steps = [];

    // Step 1: ensureSchema
    try {
      await db.ensureSchema();
      steps.push({ step: 'ensureSchema', ok: true });
    } catch (e) {
      steps.push({ step: 'ensureSchema', ok: false, error: e.message, stack: e.stack?.split('\n').slice(0, 5).join('\n') });
      return res.json({ ok: false, steps, fatal: 'ensureSchema failed' });
    }

    // Step 2: Check monitoring tables exist
    try {
      const { rows } = await db.query(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('monitoring_health_checks', 'monitoring_incidents', 'monitoring_known_good')
        ORDER BY table_name
      `);
      steps.push({ step: 'checkTables', ok: true, tables: rows.map(r => r.table_name) });
    } catch (e) {
      steps.push({ step: 'checkTables', ok: false, error: e.message });
    }

    // Step 3: Get monitored services
    let services;
    try {
      services = getMonitoredServices();
      steps.push({ step: 'getServices', ok: true, count: services.length, ids: services.map(s => s.id) });
    } catch (e) {
      steps.push({ step: 'getServices', ok: false, error: e.message });
      return res.json({ ok: false, steps, fatal: 'getMonitoredServices failed' });
    }

    // Step 4: Probe each service
    const baseUrl = process.env.CRM_API_URL || `http://localhost:${process.env.PORT || 3000}`;
    const probeResults = [];
    for (const service of services) {
      try {
        const result = await probeService(service, baseUrl);
        probeResults.push({ serviceId: service.id, healthy: result.healthy, error: result.error, checkType: result.checkType });

        // Step 4a: recordHealthCheck
        try {
          await db.query(
            `INSERT INTO monitoring_health_checks (service_id, check_type, healthy, response_time_ms, http_status, details, error)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [result.serviceId, result.checkType, result.healthy, result.responseTimeMs || null,
             result.httpStatus || null, JSON.stringify(result.details || {}), result.error || null]
          );
        } catch (e) {
          probeResults.push({ serviceId: service.id, step: 'recordHealthCheck', error: e.message });
        }

        // Step 4b: handleSuccess or handleFailure
        if (result.healthy) {
          try {
            const { resolved, incident } = await crashLoop.recordSuccess(service.id);
            const commitSha = process.env.RAILWAY_GIT_COMMIT_SHA;
            const deploymentId = process.env.RAILWAY_DEPLOYMENT_ID;
            if (commitSha && service.classification === 'CRITICAL_PRODUCTION') {
              await verifyAndPromote(service.id, commitSha, deploymentId, result);
            }
          } catch (e) {
            probeResults.push({ serviceId: service.id, step: 'handleSuccess', error: e.message, stack: e.stack?.split('\n').slice(0, 3).join('\n') });
          }
        } else {
          try {
            const { incident, isNew, isCrashLoop } = await crashLoop.recordFailure(
              service.id, result.error || 'Unknown failure', result.checkType, result.details || {}
            );
            if (incident) {
              // Same shared decision function productionWatchdog.js#handleFailure
              // uses — this diagnostic route previously re-derived the old
              // count-based "every 5th failure" rule inline, a second
              // duplicate of the exact logic that caused the November 2026
              // notification-storm incident. See crashLoopDetector.js#shouldAlert.
              const newErrorType = result.failureReason || result.checkType;
              const alertNow = crashLoop.shouldAlert(incident, { isNew, isCrashLoop, newErrorType });
              if (alertNow) {
                const recoveryDecision = evaluateRecovery(service.id, {
                  errorSummary: result.error, isCrashLoop, isNewIncident: isNew, previousHealthy: !isCrashLoop,
                });
                await dispatchMonitoringAlert({
                  serviceId: service.id, level: isCrashLoop ? 'critical' : 'warning',
                  errorSummary: result.error, errorType: result.checkType, httpStatus: result.httpStatus,
                  isCrashLoop, recoveryAction: recoveryDecision.action, recoveryResult: recoveryDecision.reason,
                  incidentId: incident.id, alertSeq: (incident.alert_count || 0) + 1, logLines: [],
                });
                await crashLoop.markAlertSent(incident.id, newErrorType);
              }
            }
          } catch (e) {
            probeResults.push({ serviceId: service.id, step: 'handleFailure', error: e.message, stack: e.stack?.split('\n').slice(0, 3).join('\n') });
          }
        }
      } catch (e) {
        probeResults.push({ serviceId: service.id, step: 'probe', error: e.message });
      }
    }

    res.json({
      ok: true,
      steps,
      baseUrl,
      probeResults,
      summary: {
        total: probeResults.filter(r => r.healthy !== undefined).length,
        healthy: probeResults.filter(r => r.healthy === true).length,
        unhealthy: probeResults.filter(r => r.healthy === false).length,
        errors: probeResults.filter(r => r.error && r.step).length,
      },
    });
  } catch (e) {
    console.error('[cron] diagnose-watchdog error:', e.message);
    res.status(500).json({ error: e.message, stack: e.stack?.split('\n').slice(0, 10).join('\n') });
  }
});

// ── POST /run-reminder-engine — manually trigger the reminder engine ──────────
// Runs one pass of the appointment reminder engine with dryRun=false (real sends).
// Used for end-to-end verification of the reminder pipeline.
router.post('/run-reminder-engine', async (req, res) => {
  try {
    const engine = require('../lib/reminderEngine');
    const phoneEngine = require('../lib/phoneCallReminders');
    // FORCED dryRun=true — artistic-determination (reminderWorker.js) is the
    // ONE canonical execution path for real sends. This endpoint is diagnostic
    // only and must NOT provide a duplicate production execution path.
    const apt = await engine.processReminders({ dryRun: true, triggeredBy: 'manual-diagnostic' });
    const phone = await phoneEngine.processPhoneCallReminders({ dryRun: true, triggeredBy: 'manual-diagnostic' });
    res.json({ ok: true, appointment: apt, phone });
  } catch (e) {
    console.error('[cron] run-reminder-engine error:', e.message);
    res.status(500).json({ error: e.message });
  }
});



// ── QB Inbound Reconciliation ────────────────────────────────────────────────
router.post('/qb-inbound-reconcile', async (req, res) => {
  try {
    const workerSecret = process.env.WORKER_SECRET;
    const provided = req.headers['x-worker-secret'] || req.headers['x-proxy-secret'];
    if (!workerSecret || provided !== workerSecret) return res.status(401).json({ error: 'unauthorized' });
    // PRODUCTIZATION PHASE 2: this cron calls lib/qbInboundSync.js directly,
    // never through routes/qbInboundSync.js's own gated router — gate here
    // too, or a company with QuickBooks disabled would still have its cron
    // fire real QB API calls on a schedule.
    if (!(await companyConfig.isModuleEnabled('quickbooks'))) {
      return res.status(404).json({ error: 'module_disabled', module: 'quickbooks', message: "The 'quickbooks' module is not enabled for this installation." });
    }
    // November 2026 QB API consumption follow-up: this route's own
    // behavior (the FULL per-customer reconciliation,
    // lib/qbInboundSync.js#syncAllMappedCustomers) is UNCHANGED — it is now
    // called once/day (server.js's new full-reconcile cron) rather than
    // every tick, since the frequent path below took over the expensive
    // per-tick cost. Automatic protection against excessive consumption:
    // this deferrable safety-net pass is skipped (never essential financial
    // sync, see lib/qbApiUsageTracker.js#isNonEssentialSyncAllowed's own
    // header) once this month's locally-measured usage crosses 90% of
    // quota — it reruns automatically on the next scheduled tick once
    // usage is no longer that close to exhaustion.
    const qbApiUsageTracker = require('../lib/qbApiUsageTracker');
    if (!(await qbApiUsageTracker.isNonEssentialSyncAllowed())) {
      return res.json({ success: true, skipped: true, reason: 'non_essential_sync_throttled_near_quota' });
    }
    const { syncAllMappedCustomers } = require('../lib/qbInboundSync');
    const result = await syncAllMappedCustomers();
    res.json({ success: true, ...result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// November 2026 QB API consumption follow-up — the NEW, cheap, company-wide
// incremental sync (lib/qbInboundSync.js#syncInvoicesPaymentsIncremental,
// see that function's own header for the full Change-Data-Capture design).
// This is the path that now runs frequently (default every 15 minutes,
// QB_INBOUND_RECONCILE_INTERVAL_MINUTES) — never throttled by the quota
// guard above, since it is both the cheapest call shape AND carries real,
// time-sensitive financial data (never deferred, per the explicit
// requirement to prioritize critical financial synchronization).
router.post('/qb-inbound-reconcile-incremental', async (req, res) => {
  try {
    const workerSecret = process.env.WORKER_SECRET;
    const provided = req.headers['x-worker-secret'] || req.headers['x-proxy-secret'];
    if (!workerSecret || provided !== workerSecret) return res.status(401).json({ error: 'unauthorized' });
    if (!(await companyConfig.isModuleEnabled('quickbooks'))) {
      return res.status(404).json({ error: 'module_disabled', module: 'quickbooks', message: "The 'quickbooks' module is not enabled for this installation." });
    }
    const { syncInvoicesPaymentsIncremental } = require('../lib/qbInboundSync');
    const result = await syncInvoicesPaymentsIncremental();
    res.json({ success: true, ...result });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /email-suppression-backfill — one-time production backfill ─────────
// Runs the exact same, already-tested logic in
// scripts/importEmailHardBounces.js#runBackfill (never re-implemented here)
// against the real production database, reachable only via X-Worker-Secret
// (router.use above) — never a raw DATABASE_URL, never exposed to a
// browser or to this session. Report-only by default; body/query
// `apply=true` actually writes. Idempotent — safe to call more than once.
router.post('/email-suppression-backfill', async (req, res) => {
  try {
    const apply = req.body?.apply === true || req.query?.apply === 'true';
    const { runBackfill } = require('../scripts/importEmailHardBounces');
    const report = await runBackfill({ apply });
    res.json({ success: true, ...report });
  } catch (e) {
    console.error('[cron] email-suppression-backfill error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /audit-signnow-roles — READ-ONLY SignNow role/recipient diagnostic ──
// Built to investigate the "recipient/signing-field assignment not
// reliably populated" report (production example: Bruce Nelson's pending
// Notice of Completion). Calls ONLY GET-shaped SignNow operations — never
// creates, prefills, sends, voids, or deletes anything, and never calls
// POST /document/{id}/invite. See scripts/auditSignnowRolesAndRecipients.js
// for the full logic (this route is a thin, worker-secret-gated wrapper so
// it can be run against production without exposing a database credential).
router.get('/audit-signnow-roles', async (req, res) => {
  try {
    const { runAudit } = require('../scripts/auditSignnowRolesAndRecipients');
    const report = await runAudit({
      leadName: req.query.lead || null,
      docNameSubstring: req.query.doc_name || null,
      documentId: req.query.document_id || null,
      templateFieldsId: req.query.template_fields || null,
      templatesOnly: req.query.templates_only === 'true',
    });
    res.json(report);
  } catch (e) {
    console.error('[cron] audit-signnow-roles error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;