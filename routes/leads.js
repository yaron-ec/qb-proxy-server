/* eslint-disable no-undef */
/**
 * /api/v1/leads — Railway CRM Lead API (R1A foundation: read + activities).
 *
 *   GET  /api/v1/leads                       list (owner-scoped, filtered)
 *   GET  /api/v1/leads/:id                    single lead (owner-scoped)
 *   GET  /api/v1/leads/:id/activities          activities for a lead
 *   POST /api/v1/leads/:id/activities          create an activity
 *
 * Auth: Railway JWT (requireAuth) + owner-scope authorization.
 *   admin/manager: all leads. office: read-only, all. sales_rep: own owner only.
 *
 * R1A is READ-ONLY (list/get/activities). Writes (create/update/duplicate-check)
 * arrive in R1B. This endpoint reads the canonical Railway `leads` table.
 *
 * Response shape mirrors the Base44 Lead entity (camelCase) so the frontend
 * can adopt it with a one-line import swap in R1B.
 */
'use strict';

const express = require('express');
const { requireAuth, requireRole } = require('../lib/rbac');
const { canonicalEmail } = require('../lib/authorization');
const { isOverrideAdminEmail } = require('../lib/captureOverrideAuth');
const { query, pool } = require('../db/client');
const calendarOutbox = require('../lib/booking/calendarOutbox');
const googleContactsClient = require('../lib/googleContactsClient');
const { toUtcIso } = require('../lib/booking/slotBlocking');
const { syncLeadToReminders, removeFromReminders } = require('../lib/reminderProjection');
const { notifyCrmActivity } = require('../lib/crmActivityNotifier');
const { processAddress, buildAddressFieldMap, ensureAddressColumns } = require('../lib/addressPipeline');
const bookingService = require('../lib/booking/bookingService');
const { lockLeadIdentity } = require('../lib/booking/leadResolution');
const { serializeAppointment, fetchActiveAppointmentsForLeads } = require('../lib/booking/appointmentView');
const { isPhoneCallAppointment } = require('../lib/booking/appointmentKind');
const { normalizeFollowUp, FOLLOW_UP_FIELDS } = require('../lib/followUp');
const { isEnteringTerminalLostStatus, isTerminalLostStatus, isEnteringCanceledWaitingReschedule } = require('../lib/leadStatus');
const { isEnteringDisqualifyingStatus } = require('../lib/estimateFollowupEligibility');
const { isEnteringSoldStatus } = require('../lib/soldWelcomeEmail');
const recordAccess = require('../lib/recordAccess');
const dealModel = require('../lib/dealModel');
const router = express.Router();

// ── Lead field diff helper ──────────────────────────────────────────────────
// Computes a changes[] array for the notification email by comparing old and
// new lead rows. Only includes fields that actually changed.
const LEAD_DIFF_FIELDS = [
  { col: 'status', label: 'Status' },
  { col: 'first_name', label: 'First Name' },
  { col: 'last_name', label: 'Last Name' },
  { col: 'phone', label: 'Phone' },
  { col: 'email', label: 'Email' },
  { col: 'property_address', label: 'Property Address' },
  { col: 'city', label: 'City' },
  { col: 'project_type', label: 'Project Type' },
  { col: 'budget_range', label: 'Budget' },
  { col: 'source', label: 'Source' },
  { col: 'notes', label: 'Notes' },
  { col: 'follow_up_date', label: 'Follow-Up Date' },
  { col: 'follow_up_time', label: 'Follow-Up Time' },
  { col: 'follow_up_type', label: 'Follow-Up Type' },
  { col: 'follow_up_notes', label: 'Follow-Up Notes' },
  { col: 'follow_up_status', label: 'Follow-Up Status' },
  { col: 'meeting_stage', label: 'Meeting Stage' },
  { col: 'assigned_rep', label: 'Owner' },
];

function computeLeadDiff(oldRow, newRow) {
  const changes = [];
  for (const { col, label } of LEAD_DIFF_FIELDS) {
    const oldVal = oldRow ? String(oldRow[col] == null ? '' : oldRow[col]) : '';
    const newVal = newRow ? String(newRow[col] == null ? '' : newRow[col]) : '';
    if (oldVal !== newVal) {
      changes.push({ label, prev: oldVal || '\u2014', next: newVal || '\u2014' });
    }
  }
  return changes;
}

// ── Post-commit notification helper (best-effort, non-blocking) ──────────────
function sendLeadNotification(action, leadRow, changes, actorEmail, activityType, content) {
  if (!leadRow) return;
  const leadName = `${leadRow.first_name || ''} ${leadRow.last_name || ''}`.trim() || 'Unknown';
  const repName = leadRow.owner_display_name || leadRow.owner_email || 'Unassigned';
  // Fire-and-forget — never block the response. Errors are caught inside.
  Promise.resolve().then(() => notifyCrmActivity({
    action,
    leadId: leadRow.id,
    leadName,
    repName,
    actorEmail,
    changes,
    activityType,
    content,
  })).catch(e => console.error('[leads] notification failed:', action, e.message));
}

// ── Lead deletion helper: clean up TEXT lead_id tables ───────────────────
// These tables reference leads by TEXT lead_id (no FK), so PostgreSQL won't
// cascade-delete them. They must be cleaned up explicitly within the same
// transaction as the lead DELETE to prevent orphan rows and prevent future
// reminder/worker processing for a deleted Lead.
async function cleanupLeadTextRefs(client, leadId) {
  // reminder_claims: Lead-owned reminder claim state — DELETE
  await client.query(`DELETE FROM reminder_claims WHERE lead_id = $1`, [leadId]);
  // reminder_activity_queue: Lead-owned Activity write retry queue — DELETE
  await client.query(`DELETE FROM reminder_activity_queue WHERE lead_id = $1`, [leadId]);
  // reminder_runs: historical run log — unlink (SET NULL), preserve audit trail
  await client.query(`UPDATE reminder_runs SET last_reminder_lead_id = NULL WHERE last_reminder_lead_id = $1`, [leadId]);
  // qb_invoice_sale_map: invoice->sale mapping — unlink (SET empty), preserve QB invoice mapping
  // Cast $1::text — PostgreSQL cannot infer the type of an empty string literal in a prepared statement.
  await client.query(`UPDATE qb_invoice_sale_map SET crm_lead_id = $1::text WHERE crm_lead_id = $2`, ['', leadId]);
}

// ── Lead deletion helper: cancel active appointments ──────────────────────
// The appointments table is IMMUTABLE — a RULE blocks physical DELETE (audit
// trail). The FK is ON DELETE SET NULL (not CASCADE), so the appointment rows
// survive with lead_id = NULL. But we must first cancel any active
// appointments (status → 'cancelled') and enqueue calendar outbox
// cancellations so Google Calendar events are removed. This runs inside the
// same atomic transaction as the lead DELETE.
async function cancelAppointmentsForLeadDelete(client, leadId) {
  const { rows } = await client.query(
    `SELECT * FROM appointments WHERE lead_id = $1 AND status IN ('scheduled', 'confirmed')`,
    [leadId]
  );
  for (const appt of rows) {
    const newVersion = (appt.version || 1) + 1;
    await client.query(
      'UPDATE appointments SET status = $1, version = $2, updated_at = NOW() WHERE id = $3',
      ['cancelled', newVersion, appt.id]
    );
    // Enqueue calendar outbox cancellation (Google Calendar event removal)
    try {
      const cancelledAppt = (await client.query('SELECT * FROM appointments WHERE id = $1', [appt.id])).rows[0];
      await calendarOutbox.enqueueCancel(client, cancelledAppt, cancelledAppt.version);
    } catch (e) {
      console.warn('[leads] calendar outbox cancel failed (non-blocking):', e.message);
    }
  }
}

// ── Terminal lost transition: stop future reminders, cancel active appointments ──
// Fires on the actual edge into ANY terminal-lost status — 'Lost',
// 'Closed Lost', 'DNQ', or 'Cancelled' (lib/leadStatus.js#TERMINAL_LOST_STATUSES,
// #isEnteringTerminalLostStatus) — from every write path that can set
// leads.status (PUT /:id, PUT /by-external/:externalRef). Originally this
// only matched the literal 'Closed Lost', which is unreachable through any
// live UI control; generalized after a production bug (lead "Rita Wilcher")
// showed a lead marked 'Lost' kept its stale appointment/calendar blocks
// because that fix never fired for her — see lib/leadStatus.js's header for
// the full root-cause note. Never fires again on a later edit that merely
// leaves an already-terminal lead's status unchanged (including moving
// between two terminal statuses), and never auto-restores anything on
// reopen (a status change AWAY FROM a terminal status does nothing here —
// the cancelled appointment and cleared follow-up stay exactly as they are;
// the user must explicitly reschedule).
//
// The appointment cancellation (cancelActiveAppointmentsForTerminalLost) must
// run AFTER the lead-update transaction commits: bookingService.cancelAppointment
// manages its own transaction (appointment row + appointment_events audit row +
// the durable calendar_outbox cancel enqueue, all atomic with each other), so
// it cannot be nested inside the caller's transaction. The follow-up clear
// (below, inline in each route) DOES run inside that same transaction, since
// it's a plain column write with no external dependency.
//
// Never treats "start time is in the past" as "completed" — only an
// appointment whose OWN status is still 'scheduled'/'confirmed' (i.e. never
// resolved) is cancelled; 'completed'/'no_show'/'cancelled'/'rescheduled'
// appointments are left exactly as they are (CLAUDE.md: check the actual
// appointment status, never infer completion from a past start time).
async function cancelActiveAppointmentsForTerminalLost(leadId, actor) {
  const { rows } = await query(
    `SELECT id FROM appointments WHERE lead_id = $1 AND status IN ('scheduled', 'confirmed')`,
    [leadId]
  );
  const cancelled = [];
  const failures = [];
  for (const row of rows) {
    try {
      await bookingService.cancelAppointment(row.id, actor, { onWrite: (client) => projectReminders(client, leadId) });
      cancelled.push(row.id);
    } catch (e) {
      // Already resolved concurrently — e.g. a replayed/duplicate terminal-lost
      // transition racing this one, or a human cancelled it in the same
      // instant. Not a failure: the end state (no active appointment) is
      // exactly what we want either way.
      if (e && e.code === 'not_cancellable') continue;
      console.error('[leads] closed-lost appointment cancel failed:', row.id, e && e.message);
      failures.push({ id: row.id, error: (e && e.message) || String(e) });
    }
  }
  return { cancelled, failures };
}

// Best-effort audit-trail note (never blocks the response — matches every
// other post-commit side effect in this file). `source` is constrained to
// the activities table's existing CHECK ('hubspot'|'gmail'|'calendar'|
// 'manual') — 'manual' is reused here since there is no 'system' value; the
// content text makes clear this was an automatic consequence of the status
// change, not a human-authored note.
async function logTerminalLostTransition(leadId, actor, apptResult, newStatus) {
  try {
    const parts = ['future reminders and follow-ups stopped'];
    if (apptResult.cancelled.length) {
      parts.push(`${apptResult.cancelled.length} active appointment(s) cancelled (Google Calendar event removal queued)`);
    }
    if (apptResult.failures.length) {
      parts.push(`${apptResult.failures.length} appointment(s) FAILED to cancel — needs manual review`);
    }
    await query(
      `INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', $2, $3, 'manual')`,
      [leadId, `Lead marked ${newStatus || 'terminal lost'}: ${parts.join('; ')}.`, actor || null]
    );
  } catch (e) { console.warn('[leads] terminal-lost activity note failed (non-fatal):', e.message); }
}

// "Canceled – Waiting for Reschedule" (December 2026) — an ACTIVE status,
// never TERMINAL_LOST: the follow-up is left exactly as-is (a rep may
// still want it for the eventual reschedule conversation), and estimate
// follow-up sequences are NEVER stopped solely because the appointment was
// cancelled (lib/estimateFollowupEligibility.js's own DISQUALIFYING_LEAD_STATUSES
// does not include this status, by design). The ONLY action is cancelling
// any active appointment through the exact same canonical path the
// terminal-lost transition already uses — cancelActiveAppointmentsForTerminalLost
// (reused as-is; its own body has nothing terminal-lost-specific in it, it
// just cancels every active appointment for a lead) — which already
// handles reminder cancellation, the durable Google Calendar outbox
// cancel, and marking any post-appointment QuickBooks sync job obsolete
// (lib/postAppointmentEstimateSync.js's own reconcileObsoleteRows), so a
// cancelled appointment never produces a post-appointment follow-up.
async function logCanceledWaitingRescheduleTransition(leadId, actor, apptResult) {
  try {
    const parts = [];
    if (apptResult.cancelled.length) {
      parts.push(`${apptResult.cancelled.length} active appointment(s) cancelled (reminders stopped, Google Calendar event removal queued)`);
    }
    if (apptResult.failures.length) {
      parts.push(`${apptResult.failures.length} appointment(s) FAILED to cancel — needs manual review`);
    }
    await query(
      `INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', $2, $3, 'manual')`,
      [leadId, `Lead marked Canceled – Waiting for Reschedule: ${parts.length ? parts.join('; ') : 'no active appointment to cancel'}. Estimate follow-up sequences, if any, are unaffected.`, actor || null]
    );
  } catch (e) { console.warn('[leads] canceled-waiting-reschedule activity note failed (non-fatal):', e.message); }
}

// ── Owner-scope resolution ───────────────────────────────────────────────────
// admin/manager: no filter. office: no filter (read-only). sales_rep: own owner.
// Single shared implementation — lib/recordAccess.js#resolveOwnerScope.
// Kept as a local name (re-exported below) so every existing call site in
// this file, and every other module importing { resolveOwnerScope } from
// routes/leads.js, needs no further change. December 2026: this used to be
// a SECOND, independently-maintained copy of the exact same rule as
// lib/recordAccess.js's own (already-documented) implementation — the two
// had already started to diverge from each other before this pass, which
// is exactly the risk a single shared implementation avoids going forward.
const resolveOwnerScope = recordAccess.resolveOwnerScope;

// ── Row serializer: snake_case DB row → camelCase API response ───────────────
// Fetch the active (scheduled/confirmed) appointment for a lead.
// Returns null if no active appointment exists.
async function fetchActiveAppointment(leadId) {
  const { rows } = await query(
    `SELECT * FROM appointments
     WHERE lead_id = $1 AND status IN ('scheduled', 'confirmed')
     ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  return rows[0] || null;
}

// Permanent systemic fix (November 2026 "John John" production incident —
// a reschedule entered via Follow-Up instead of the Appointment editor left
// the real appointments row, and therefore Google Calendar + reminders,
// pointing at a stale date while the Lead Detail page appeared to show the
// new one). Read-only, computed signal mirroring
// scripts/auditAppointmentFollowUp.js#classify's own DIVERGENT detection
// (same date/time/kind comparison) so the CRM can warn a rep at the exact
// moment this mistake is made, instead of only being discoverable later by
// a customer-facing Google Calendar screenshot. Never written anywhere,
// never auto-applied — promotion (if warranted) is always the explicit,
// human-confirmed POST /:id/promote-follow-up-to-appointment action.
// PRODUCTION FIX (December 2026 "Murray Davis" incident): this used to also
// compare a Phone Call-type follow-up against the active appointment — but
// only a Meeting follow-up ever drives (or is driven by) the real
// `appointments` row (lib/booking/followUpAppointmentSync.js's own
// `wantsMeeting` gate; "A Phone Call is never an appointment" is a
// permanent rule elsewhere in this codebase). A Phone Call/Text/Email/Other
// follow-up living alongside an active Meeting appointment is, BY DESIGN,
// two intentionally independent events — e.g. a Meeting that already took
// place plus a separate follow-up phone call booked afterward — never a
// divergence needing review. Comparing it anyway produced a false-positive
// warning on every such lead. Only a Meeting follow-up can ever be "the
// same event" as a real appointment, so only a Meeting follow-up is
// compared here now.
function followUpAppointmentMismatch(row, appt) {
  if (!appt) return null;
  const fuDated = !!row.follow_up_date;
  const fuScheduled = fuDated && row.follow_up_type === 'Meeting';
  if (!fuScheduled) return null;
  const fuDate = String(row.follow_up_date).slice(0, 10);
  const fuTime = row.follow_up_time ? String(row.follow_up_time).slice(0, 5) : null;
  const sameDate = fuDate === appt.date;
  const sameTime = fuTime === appt.time;
  const sameKind = appt.kind === 'Meeting';
  if (sameDate && sameTime && sameKind) return null; // identical — a MIRROR, not a divergence needing a warning
  return {
    reason: !sameDate ? 'different_date' : !sameTime ? 'different_time' : 'kind_only',
    appointment_date: appt.date,
    appointment_time: appt.time,
    appointment_kind: appt.kind,
  };
}

function serializeLead(row, appointment = null) {
  if (!row) return null;
  // APPOINTMENT (canonical: the active appointments row — lib/booking/appointmentView).
  // FOLLOW-UP (canonical: leads.follow_up_*). The two are independent; the
  // appointment is never read from, or mirrored into, the follow-up fields.
  const appt = serializeAppointment(appointment);
  return {
    id: row.id,
    external_ref: row.external_ref,
    first_name: row.first_name,
    last_name: row.last_name,
    full_name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
    email: row.email,
    // Universal hard-bounce suppression (lib/emailSuppression.js) — set the
    // moment a real send to this email permanently bounces, from ANY
    // automated path (campaigns, estimate follow-ups, reminders, etc.).
    // Cleared only by an administrator via POST
    // /leads/:id/email-suppression/resolve, after correcting the address.
    email_invalid: !!row.email_invalid,
    email_invalid_reason: row.email_invalid_reason || null,
    email_invalid_detail: row.email_invalid_detail || null,
    email_invalid_at: row.email_invalid_at || null,
    phone: row.phone,
    property_address: row.property_address,
    city: row.city,
    zip: row.zip,
    state: row.state,
    // ── Address verification state (canonical: lib/addressPipeline.js) ──
    // Written by the SAME geocoding pipeline used for routing/My Day Map —
    // never a second, independent geocode. 'verified' = Google resolved a
    // high-confidence exact match; 'needs_review' = Google found something
    // but it materially differs from what was entered (never silently
    // applied — property_address/city/state/zip stay as originally entered
    // until a human confirms verified_property_address).
    property_geocode_status: row.property_geocode_status || null,
    verified_property_address: row.verified_property_address || null,
    property_lat: row.property_lat != null ? Number(row.property_lat) : null,
    property_lng: row.property_lng != null ? Number(row.property_lng) : null,
    google_place_id: row.google_place_id || null,
    original_property_address: row.original_property_address || null,
    original_city: row.original_city || null,
    project_type: row.project_type,
    budget_range: row.budget_range,
    start_timeframe: row.start_timeframe,
    source: row.source,
    referral_name: row.referral_name,
    owner_id: row.owner_id,
    assigned_rep: row.owner_display_name || row.owner_email || null,
    status: row.status,
    notes: row.notes,
    message: row.message || null,
    lead_score: row.lead_score || 0,
    is_new_intake_lead: row.is_new_intake_lead || false,
    customer_reminders_disabled: row.customer_reminders_disabled || false,
    customer_email_reminders_disabled: row.customer_email_reminders_disabled || false,
    customer_sms_reminders_disabled: row.customer_sms_reminders_disabled || false,
    photo_urls: row.photo_urls || [],
    record_type: row.record_type || 'Lead',
    follow_up_date: row.follow_up_date || null,
    follow_up_time: row.follow_up_time || null,
    follow_up_type: row.follow_up_type || null,
    follow_up_notes: row.follow_up_notes || null,
    follow_up_status: row.follow_up_status || (row.follow_up_date ? 'pending' : null),
    meeting_stage: row.meeting_stage || null,
    appointment: appt,
    appointment_id: appt ? appt.id : null,
    appointment_date: appt ? appt.date : null,
    appointment_time: appt ? appt.time : null,
    appointment_type: appt ? appt.kind : null,
    appointment_status: appt ? appt.status : null,
    follow_up_appointment_mismatch: followUpAppointmentMismatch(row, appt),
    crm_created_date: row.crm_created_date || row.created_at,
    reviewed_at: row.reviewed_at || null,
    created_date: row.created_at,
    updated_date: row.updated_at,
    // ── Calendar sync state (canonical: appointments table, NOT leads) ──
    // The Base44-era leads.google_calendar_sync_status column does NOT exist in
    // the Railway schema. The canonical state lives in appointments:
    //   calendar_sync_status, google_event_id, google_travel_event_id,
    //   calendar_last_error, calendar_synced_at
    // We expose them on the lead object under the legacy field names so the
    // frontend CalendarSyncPanel works without interface changes.
    google_calendar_sync_status: appt ? appt.calendar_sync_status : null,
    google_event_id: appointment?.google_event_id || null,
    google_travel_event_id: appointment?.google_travel_event_id || null,
    google_calendar_sync_error: appointment?.calendar_last_error || null,
    last_google_sync: appointment?.calendar_synced_at || null,
    // Google Contacts sync state (canonical: leads table — these columns
    // were added by the 2026-09-crm-core migration)
    google_contact_sync_status: row.google_contact_sync_status || null,
    google_contact_resource_name: row.google_contact_resource_name || null,
    google_contact_sync_error: row.google_contact_sync_error || null,
    // SMS consent (canonical: leads.sms_consent* — the SAME one gate
    // lib/smsService.js#sendSms checks for every outbound CRM-triggered SMS;
    // was previously missing from this serializer entirely, so Lead Detail's
    // SmsPanel.jsx always rendered "No SMS consent on file" regardless of the
    // actual stored value — fixed here as part of the CRM New Lead intake
    // consent checkbox feature).
    sms_consent: row.sms_consent === true,
    sms_consent_at: row.sms_consent_at || null,
    sms_consent_source: row.sms_consent_source || null,
    sms_consent_recorded_by: row.sms_consent_recorded_by || null,
  };
}

function serializeActivity(row) {
  if (!row) return null;
  return {
    id: row.id,
    lead_id: row.lead_id,
    type: row.type,
    content: row.content,
    author: row.author,
    source: row.source,
    metadata: row.metadata || {},
    timestamp: row.created_at,
    created_date: row.created_at,
  };
}

// ── Contact-field validation helpers ────────────────────────────────────────
const CONTACT_FIELDS = ['first_name', 'last_name', 'phone', 'email', 'property_address', 'city', 'state', 'zip'];

function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits[0] === '1') return `+1${digits.slice(1)}`;
  return null;
}

function isValidEmail(email) {
  if (!email) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// ── Safe identifier resolution (shared module) ───────────────────────────────
// Extracted to lib/leadResolver.js so all routes (leads, leadQB, activities,
// etc.) use the SAME safe identifier resolution. PostgreSQL throws "invalid
// input syntax for type uuid" if a non-UUID string is compared against a uuid
// column. The shared leadIdWhere() only compares against `id` when the
// identifier is a valid UUID, and always compares against external_ref.
const { UUID_RE, leadIdWhere, resolveLeadByIdentifier } = require('../lib/leadResolver');

// ── GET /by-external/:externalRef — get lead by external_ref OR Railway UUID ──
// December 2026 ownership-policy audit finding: this route previously
// performed NO authorization check at all — any authenticated role,
// including sales_rep, could fetch ANY lead's full record by external_ref,
// bypassing resolveOwnerScope entirely (the SAME scoping every other
// lead-reading route already enforces). Fixed to match GET /:id's own
// pattern exactly.
router.get('/by-external/:externalRef', requireAuth, async (req, res) => {
  try {
    const { externalRef } = req.params;
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    const leadRow = await resolveLeadByIdentifier(externalRef);
    if (!leadRow) return res.status(404).json({ error: 'not_found' });
    if (scope.ownerFilter && String(leadRow.owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const appointment = await fetchActiveAppointment(leadRow.id);
    res.json({ lead: serializeLead(leadRow, appointment) });
  } catch (e) {
    console.error('[leads] get-by-external error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /by-external/:externalRef — upsert + update contact fields ───────────
// Updates ONLY contact fields (first_name, last_name, phone, email,
// property_address, city, state, zip). Does NOT touch appointment fields,
// status, owner_id, or any other column. No side effects (no calendar,
// no reminders, no emails, no QB, no projection).
router.put('/by-external/:externalRef', requireAuth, async (req, res) => {
  try {
    const { externalRef } = req.params;
    if (!externalRef) return res.status(400).json({ error: 'external_ref required' });

    // office role is read-only
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    if (scope.readOnly) return res.status(403).json({ error: 'forbidden', message: 'office role is read-only' });

    const body = req.body || {};

    // Resolved early (moved up from its original position just before the SQL
    // builder) so enteringTerminalLost can be computed before the CRM_FIELDS
    // loop below — needs the lead's CURRENT status, not just its existence.
    const { whereSql: upsertWhere, params: upsertParams } = leadIdWhere(externalRef);
    const existingById = await query(`SELECT id, external_ref, status, follow_up_date, follow_up_time, follow_up_type FROM leads WHERE ${upsertWhere} LIMIT 1`, upsertParams);
    const enteringTerminalLost = body.status !== undefined
      && isEnteringTerminalLostStatus(existingById.rows[0] ? existingById.rows[0].status : null, body.status);
    // Separate from enteringTerminalLost on purpose: 'Sold' must never
    // cancel an appointment or clear a follow-up (see lib/leadStatus.js's
    // own header), but it DOES disqualify the lead from estimate follow-up
    // (lib/estimateFollowupEligibility.js#DISQUALIFYING_LEAD_STATUSES
    // already includes 'Sold' alongside every TERMINAL_LOST_STATUSES
    // value) — so entering Sold needs its own edge check here, independent
    // of enteringTerminalLost, to stop a live sequence immediately rather
    // than only via the next scheduled per-send eligibility re-check.
    const enteringEstimateFollowupStop = body.status !== undefined
      && isEnteringDisqualifyingStatus(existingById.rows[0] ? existingById.rows[0].status : null, body.status);
    // "Canceled – Waiting for Reschedule" — an ACTIVE status, independent
    // of enteringTerminalLost/enteringEstimateFollowupStop (neither of
    // which this status ever triggers) — see
    // logCanceledWaitingRescheduleTransition's own header above.
    const enteringCanceledWaitingReschedule = body.status !== undefined
      && isEnteringCanceledWaitingReschedule(existingById.rows[0] ? existingById.rows[0].status : null, body.status);
    // A completely separate, decoupled automation (lib/soldWelcomeEmail.js)
    // — fires only on the actual edge INTO 'Sold', never overlaps with the
    // terminal-lost/estimate-followup-stop checks above (those never fire
    // for 'Sold' entry, and this never fires for a terminal-lost status).
    const enteringSold = body.status !== undefined
      && isEnteringSoldStatus(existingById.rows[0] ? existingById.rows[0].status : null, body.status);

    // Build cleaned contact fields (only allow known contact fields)
    const cleaned = {};
    for (const f of CONTACT_FIELDS) {
      if (body[f] !== undefined) {
        const val = typeof body[f] === 'string' ? body[f].trim() : body[f];
        cleaned[f] = val || null;
      }
    }

    // first_name and last_name are NOT NULL in the DB — required for upsert
    if (cleaned.first_name === null) delete cleaned.first_name;
    if (cleaned.last_name === null) delete cleaned.last_name;

    // Validate email format
    if (cleaned.email !== undefined && cleaned.email !== null && !isValidEmail(cleaned.email)) {
      return res.status(400).json({ error: 'invalid_email', message: 'Invalid email format' });
    }

    // Normalize + validate phone
    if (cleaned.phone !== undefined && cleaned.phone !== null && cleaned.phone !== '') {
      const normalized = normalizePhone(cleaned.phone);
      if (!normalized) {
        return res.status(400).json({ error: 'invalid_phone', message: 'Phone must be a valid US number (10 digits)' });
      }
      cleaned.phone = normalized;
    } else if (cleaned.phone === '') {
      cleaned.phone = null;
    }

    // Duplicate check: if email or phone is changing, check other leads
    if (cleaned.email) {
      const dup = await query(
        `SELECT id, external_ref, first_name, last_name FROM leads
         WHERE lower(email) = lower($1) AND external_ref != $2 LIMIT 1`,
        [cleaned.email, externalRef]
      );
      if (dup.rows[0]) {
        return res.status(409).json({
          error: 'duplicate_email',
          message: `Email already belongs to another lead: ${dup.rows[0].first_name} ${dup.rows[0].last_name}`,
          conflict: { id: dup.rows[0].id, external_ref: dup.rows[0].external_ref, name: `${dup.rows[0].first_name} ${dup.rows[0].last_name}` },
        });
      }
    }
    if (cleaned.phone) {
      const dup = await query(
        `SELECT id, external_ref, first_name, last_name FROM leads
         WHERE phone = $1 AND external_ref != $2 LIMIT 1`,
        [cleaned.phone, externalRef]
      );
      if (dup.rows[0]) {
        return res.status(409).json({
          error: 'duplicate_phone',
          message: `Phone already belongs to another lead: ${dup.rows[0].first_name} ${dup.rows[0].last_name}`,
          conflict: { id: dup.rows[0].id, external_ref: dup.rows[0].external_ref, name: `${dup.rows[0].first_name} ${dup.rows[0].last_name}` },
        });
      }
    }

    // For INSERT (new Railway row), first_name + last_name are NOT NULL.
    // Use provided values, or fetch from existing row if the lead already exists.
    // Use safe identifier resolution (external_ref OR Railway UUID).
    let insertFirstName = cleaned.first_name;
    let insertLastName = cleaned.last_name;

    if (!insertFirstName || !insertLastName) {
      const { whereSql: existWhere, params: existParams } = leadIdWhere(externalRef);
      const existing = await query(`SELECT first_name, last_name FROM leads WHERE ${existWhere}`, existParams);
      if (existing.rows[0]) {
        insertFirstName = insertFirstName || existing.rows[0].first_name;
        insertLastName = insertLastName || existing.rows[0].last_name;
      }
    }
    if (!insertFirstName || !insertLastName) {
      return res.status(400).json({ error: 'first_name and last_name are required' });
    }

    // Build a combined field set: contact fields + CRM fields.
    // Contact fields use cleaned[] (validated/normalized above).
    // CRM fields pass through from body with minimal normalization.
    const CRM_FIELDS = [
      'status', 'notes', 'follow_up_date', 'follow_up_time', 'follow_up_type',
      'meeting_stage', 'project_type', 'budget_range', 'start_timeframe', 'source',
      'referral_name', 'lead_score', 'is_new_intake_lead', 'customer_reminders_disabled',
      'customer_email_reminders_disabled', 'customer_sms_reminders_disabled',
      'record_type', 'reviewed_at', 'message', 'photo_urls',
    ];

    // Build the combined field map
    const allFields = {};
    // Contact fields (from cleaned, which has validation applied)
    for (const col of CONTACT_FIELDS) {
      if (cleaned[col] !== undefined) allFields[col] = cleaned[col];
    }
    // CRM fields (from body, pass through)
    for (const col of CRM_FIELDS) {
      // Closed Lost forces the follow-up to clear (below) — never let a
      // value the caller sent in the SAME request win over that.
      if (enteringTerminalLost && FOLLOW_UP_FIELDS.includes(col)) continue;
      if (body[col] !== undefined) {
        let val = body[col];
        // Handle boolean fields
        if (['is_new_intake_lead', 'customer_reminders_disabled', 'customer_email_reminders_disabled', 'customer_sms_reminders_disabled'].includes(col)) {
          val = val === true || val === 'true';
        }
        // Handle photo_urls (array → JSONB)
        if (col === 'photo_urls' && Array.isArray(val)) {
          val = JSON.stringify(val);
        }
        allFields[col] = val;
      }
    }
    // Terminal lost (Lost/Closed Lost/DNQ/Cancelled): force-clear the whole
    // follow-up (date/time/type/notes/status) — follow_up_notes/
    // follow_up_status aren't in CRM_FIELDS at all, so this is the only
    // place that clears them on this route.
    if (enteringTerminalLost) {
      const fu = normalizeFollowUp({}).value;
      for (const col of FOLLOW_UP_FIELDS) allFields[col] = fu[col];
    }
    // Handle assigned_rep → owner_id mapping (look up by display name)
    // owner_id is NOT NULL in the DB — never set it to null/empty. If the
    // frontend clears assigned_rep, preserve the existing DB value by simply
    // not including owner_id in the update.
    if (body.assigned_rep !== undefined && body.owner_id === undefined) {
      const ownerR = await query('SELECT id FROM owners WHERE display_name = $1 AND is_active = true', [body.assigned_rep]);
      if (ownerR.rows[0]) {
        allFields.owner_id = ownerR.rows[0].id;
      }
    }
    // Only set owner_id from body if it's a non-null, non-empty value
    if (body.owner_id !== undefined && body.owner_id !== null && body.owner_id !== '') {
      allFields.owner_id = body.owner_id;
    }

    // ── Canonical address pipeline (when address fields are present) ──
    // Run the canonical pipeline on the address fields and merge the
    // canonical Street/City/State/ZIP + verified/lat/lng/placeId into allFields.
    if (allFields.property_address !== undefined && allFields.property_address) {
      await ensureAddressColumns();
      try {
        const addressResult = await processAddress({
          street: allFields.property_address,
          city: allFields.city || '',
          state: allFields.state || '',
          zip: allFields.zip || '',
        });
        const addrMap = buildAddressFieldMap(addressResult, null);
        // Canonical fields override the raw values
        for (const col of ['property_address', 'city', 'state', 'zip',
                           'verified_property_address', 'property_lat', 'property_lng',
                           'google_place_id', 'property_geocode_status',
                           'original_property_address', 'original_city']) {
          if (addrMap[col] !== undefined) {
            allFields[col] = addrMap[col];
          }
        }
      } catch (e) { console.warn('[leads] address pipeline (upsert) failed (non-blocking):', e.message); }
    }

    // ── Railway UUID resolution: if the identifier is a valid UUID and a lead
    // exists with that id, UPDATE by id instead of upserting. The upsert's
    // ON CONFLICT (external_ref) would INSERT a duplicate row for Railway-native
    // leads (external_ref = NULL) when called with their Railway UUID.
    // (existingById/upsertWhere/upsertParams were resolved earlier, above, so
    // enteringTerminalLost could be computed before the CRM_FIELDS loop.)
    const isRailwayNativeUpdate = existingById.rows[0] && UUID_RE.test(String(externalRef)) && existingById.rows[0].id === externalRef;

    let sql, params;
    if (isRailwayNativeUpdate) {
      // UPDATE by canonical Railway UUID — no external_ref upsert, no duplicate.
      const setCols = Object.keys(allFields);
      const setClause = setCols.map((col, i) => `${col} = $${i + 1}`).join(', ');
      params = [...setCols.map(c => allFields[c]), existingById.rows[0].id];
      sql = `UPDATE leads SET ${setClause}, updated_at = NOW() WHERE id = $${setCols.length + 1} RETURNING *`;
    } else {
      // Upsert by external_ref (legacy leads or new inserts from Base44).
      const insertCols = ['external_ref', 'first_name', 'last_name'];
      params = [externalRef, insertFirstName, insertLastName];
      for (const col of Object.keys(allFields)) {
        if (insertCols.includes(col)) continue; // skip duplicates (first_name, last_name)
        insertCols.push(col);
        params.push(allFields[col]);
      }
      const setParts = Object.keys(allFields).map(col => `${col} = EXCLUDED.${col}`);
      setParts.push('updated_at = NOW()');
      const insertPlaceholders = insertCols.map((_, i) => `$${i + 1}`).join(', ');
      sql = `
        INSERT INTO leads (${insertCols.join(', ')})
        VALUES (${insertPlaceholders})
        ON CONFLICT (external_ref) DO UPDATE SET ${setParts.join(', ')}
        RETURNING *
      `;
    }

    // ── Atomic: lead upsert + reminder projection in ONE transaction ──────
    // If the reminder projection fails, the lead upsert rolls back too —
    // the CRM and the reminder engine can never diverge.
    const client = await pool.connect();
    let fullRow;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(sql, params);
      const updated = rows[0];
      if (!updated) { await client.query('ROLLBACK'); return res.status(500).json({ error: 'upsert failed' }); }

      fullRow = (await client.query(
        `SELECT l.*, o.display_name AS owner_display_name, o.email AS owner_email
         FROM leads l LEFT JOIN owners o ON o.id = l.owner_id
         WHERE l.id = $1`,
        [updated.id]
      )).rows[0];

      // Project the updated lead into reminder_leads (same transaction).
      await syncLeadToReminders(client, fullRow);
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('[leads] put-by-external error:', e.message);
      return res.status(500).json({ error: e.message });
    } finally {
      client.release();
    }

    // ── Post-commit: notify admins (best-effort) ─────────────────────────
    const wasNew = !existingById.rows[0];
    sendLeadNotification(
      wasNew ? 'lead_created' : 'lead_updated',
      fullRow,
      wasNew ? [] : computeLeadDiff(null, fullRow),
      req.user?.email
    );

    // Post-commit: enqueue Google Contacts sync — this legacy upsert-by-
    // external-ref path previously never enqueued at all (unlike POST / and
    // publicCapture.js), so any lead created OR edited only through this
    // route would never sync to Google Contacts, and a phone/email/name
    // correction made through it would leave an existing Google Contact
    // stale. Enqueue whenever the lead is new, or any contact field was
    // part of this request.
    const contactFieldsTouched = CONTACT_FIELDS.some(f => cleaned[f] !== undefined);
    if (wasNew || contactFieldsTouched) {
      try {
        const contactsOutbox = require('../lib/googleContactsOutbox');
        await contactsOutbox.enqueueContactSync(pool, fullRow.id);
      } catch (e) { console.warn('[leads] contacts outbox enqueue failed (non-fatal):', e.message); }
    }

    // Post-commit: Closed Lost — cancel any active appointment (CRM + durable
    // Google Calendar outbox cancel) now that the status change + follow-up
    // clear have committed. Mirrors PUT /:id's identical step.
    let terminalLostApptResult = null;
    if (enteringTerminalLost) {
      terminalLostApptResult = await cancelActiveAppointmentsForTerminalLost(fullRow.id, req.user?.email);
      await logTerminalLostTransition(fullRow.id, req.user?.email, terminalLostApptResult, fullRow.status);
    }
    if (enteringCanceledWaitingReschedule) {
      const canceledApptResult = await cancelActiveAppointmentsForTerminalLost(fullRow.id, req.user?.email);
      await logCanceledWaitingRescheduleTransition(fullRow.id, req.user?.email, canceledApptResult);
    }
    if ((enteringTerminalLost || enteringSold) && typeof body.closingReason === 'string' && body.closingReason.trim()) {
      // Optional, never required — a request with no closingReason behaves
      // exactly as before this field existed. See lib/leadClosingReasons.js's
      // header for why this is the ONLY place a closing reason is ever
      // written for a NEW closing event (never retroactively for a past one).
      try {
        await require('../lib/leadClosingReasons').recordClosingReason({
          leadId: fullRow.id, closingStatus: fullRow.status, reason: body.closingReason, author: req.user?.email,
        });
      } catch (e) { console.warn('[leads] closing reason record failed (non-fatal):', e.message); }
    }
    if (enteringTerminalLost || enteringEstimateFollowupStop) {
      // Stop any live estimate follow-up sequence the same way every other
      // disqualifying-status side effect above does — never a second/raw
      // stop path (lib/estimateFollowupEngine.js#stopActiveSequencesForLead
      // is the one entry point, mirroring stopSequence's own cancel-
      // pending-steps behavior). Fires for Sold too, independent of the
      // terminal-lost appointment-cancel block above. Best-effort/non-
      // blocking like the contacts sync below — a failure here must never
      // roll back or fail this request.
      try {
        await require('../lib/estimateFollowupEngine').stopActiveSequencesForLead(
          fullRow.id, `lead_status_${fullRow.status}`,
          // Sold stops only the ORIGINAL sales proposal's follow-up — an
          // independent 'additional_work' proposal (change order/addendum
          // issued after the sale) keeps running. Lost/DNQ/Cancelled stop
          // every proposal regardless of role (onlyRole omitted below).
          enteringSold ? { onlyRole: 'original_sale' } : {}
        );
      } catch (e) { console.warn('[leads] estimate follow-up stop-on-status-change failed (non-fatal):', e.message); }
    }
    if (enteringSold) {
      // Automated "Welcome to the EC Construction Group Family!" email —
      // best-effort/non-blocking, like every other post-commit side effect
      // here; feature-gated inside handleLeadEnteringSold itself
      // (SOLD_WELCOME_EMAIL_ENABLED), so this is a safe no-op until an
      // operator explicitly enables it.
      try {
        await require('../lib/soldWelcomeEmail').handleLeadEnteringSold(fullRow, { triggeredBy: req.user?.email });
      } catch (e) { console.warn('[leads] sold welcome email failed (non-fatal):', e.message); }
    }

    // Post-commit: Follow-Up is the source of scheduling truth for a
    // Meeting (see lib/booking/followUpAppointmentSync.js) — mirrors
    // PUT /:id's identical step. Skipped on a terminal-lost transition,
    // already handled above via cancelActiveAppointmentsForTerminalLost.
    let followUpSyncResult = { action: 'none' };
    if (!enteringTerminalLost && FOLLOW_UP_FIELDS.some(f => body[f] !== undefined)) {
      const prevFollowUp = existingById.rows[0] || {};
      followUpSyncResult = await require('../lib/booking/followUpAppointmentSync').syncAppointmentFromFollowUp(fullRow.id, {
        before: { date: prevFollowUp.follow_up_date, time: prevFollowUp.follow_up_time, type: prevFollowUp.follow_up_type },
        after: { date: fullRow.follow_up_date, time: fullRow.follow_up_time, type: fullRow.follow_up_type },
        actor: req.user?.email || null,
        onWrite: async (client2) => projectReminders(client2, fullRow.id),
      });
      if (followUpSyncResult.action === 'error') {
        console.warn('[leads] follow-up -> appointment sync failed (non-fatal):', followUpSyncResult.error.message);
      }
    }

    const appt = await fetchActiveAppointment(fullRow.id);
    const extra = {};
    if (followUpSyncResult.action !== 'none') {
      extra.follow_up_appointment_sync = followUpSyncResult.action === 'error'
        ? { action: 'error', error: followUpSyncResult.error }
        : { action: followUpSyncResult.action };
    }
    if (terminalLostApptResult && terminalLostApptResult.failures.length) {
      extra.closed_lost_appointment_cancel_failures = terminalLostApptResult.failures;
    }
    res.json({ lead: serializeLead(fullRow, appt), ...extra });
  } catch (e) {
    console.error('[leads] put-by-external error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /by-external/:externalRef — delete by Base44 ID ───────────────────
router.delete('/by-external/:externalRef', requireAuth, async (req, res) => {
  try {
    const { externalRef } = req.params;
    if (!externalRef) return res.status(400).json({ error: 'external_ref required' });

    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    if (scope.readOnly) return res.status(403).json({ error: 'forbidden', message: 'office role is read-only' });

    const { whereSql: delWhere, params: delParams } = leadIdWhere(externalRef);
    const leadR = await query(`SELECT id, external_ref, owner_id FROM leads WHERE ${delWhere}`, delParams);
    if (!leadR.rows[0]) return res.status(404).json({ error: 'not_found' });
    if (scope.ownerFilter && String(leadR.rows[0].owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    // ── Atomic: lead delete + dependency cleanup in ONE transaction ────
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await removeFromReminders(client, leadR.rows[0]);
      await cancelAppointmentsForLeadDelete(client, leadR.rows[0].id);
      await cleanupLeadTextRefs(client, leadR.rows[0].id);
      await client.query('DELETE FROM leads WHERE id = $1', [leadR.rows[0].id]);
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('[leads] delete-by-external error:', e.message);
      return res.status(500).json({ error: e.message });
    } finally {
      client.release();
    }
    res.json({ success: true, external_ref: externalRef });
  } catch (e) {
    console.error('[leads] delete-by-external error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /by-external/:externalRef/detail — composite lead detail ──────────────
// Returns lead + activities + deals + contactOwners + projectTypes + leadSources
// in a single call, replacing the Base44 getLeadDetail function.
// Resolves by external_ref (legacy Base44 ID) OR Railway UUID — so Lead Detail
// opens correctly regardless of which identifier the route param carries.
// December 2026 ownership-policy audit finding: this composite route
// previously performed NO authorization check at all — any authenticated
// role could fetch ANY lead's full detail, activity history, AND embedded
// deals by external_ref. Fixed with the same lead-level scope check every
// other lead-reading route uses, PLUS filtering the embedded deals array
// through dealModel.canAccessDeal — a sales_rep/manager must never see a
// deal here that routes/deals.js itself would deny them directly.
router.get('/by-external/:externalRef/detail', requireAuth, async (req, res) => {
  try {
    const { externalRef } = req.params;
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    const leadRow = await resolveLeadByIdentifier(externalRef);
    if (!leadRow) return res.status(404).json({ error: 'not_found' });
    if (scope.ownerFilter && String(leadRow.owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    const railwayLeadId = leadRow.id;

    // Parallel fetch: appointment, activities, deals, owners, settings
    // The canonical source is the app_settings KV table (key='app_lists').
    // The value JSONB holds projectTypes, sources, etc. (camelCase — matches
    // the Settings UI). The old settings singleton (id=1) is NOT the source
    // of truth for app lists.
    const [apptRes, actRes, dealRes, ownerRes, settingsRes] = await Promise.all([
      query(`SELECT * FROM appointments WHERE lead_id = $1 AND status IN ('scheduled', 'confirmed')
             ORDER BY created_at DESC LIMIT 1`, [railwayLeadId]),
      query('SELECT * FROM activities WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 500', [railwayLeadId]),
      query('SELECT * FROM deals WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 100', [railwayLeadId]),
      query('SELECT id, display_name, email FROM owners WHERE is_active = true ORDER BY display_name ASC'),
      query(`SELECT value FROM app_settings WHERE key = 'app_lists'`),
    ]);

    const lead = serializeLead(leadRow, apptRes.rows[0]);

    // Extract projectTypes and sources from the canonical app_settings JSONB
    const appLists = (settingsRes.rows[0] && settingsRes.rows[0].value) || {};

    res.json({
      lead,
      activities: actRes.rows.map(serializeActivity),
      deals: dealRes.rows.filter(d => dealModel.canAccessDeal(req.user, d)),
      contactOwners: ownerRes.rows.map(o => ({ id: o.id, display_name: o.display_name, email: o.email })),
      projectTypes: appLists.projectTypes || [],
      leadSources: appLists.sources || [],
    });
  } catch (e) {
    console.error('[leads] get-detail error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Appointment vs Follow-Up — two independent write paths ────────────────────
//
//   APPOINTMENT  PUT /:id/appointment  (and /by-external/:ref/appointment)
//     body { appointment_date:'YYYY-MM-DD', appointment_time:'HH:MM',
//            appointment_type:'Meeting'|'Phone Call', duration_minutes?,
//            admin_override?, expected_appointment_id? }   → create / reschedule
//     body { cancel: true }                                   → cancel
//     Always goes through lib/booking/bookingService (owner-schedule lock +
//     overlap check, travel buffers, audit events, calendar outbox, reminder
//     projection — all in ONE transaction).
//
//   FOLLOW-UP    PUT /:id/follow-up
//     body { follow_up_date, follow_up_time, follow_up_type, follow_up_notes,
//            follow_up_status, meeting_stage? } — partial updates merge onto the
//     stored follow-up. Never touches appointments or Google Calendar.
//
// Backward compatibility: an older client that PUTs a follow-up-shaped body
// (follow_up_* only) to /appointment is handled as a follow-up update — it can
// no longer silently create, move or cancel the appointment.
const APPOINTMENT_KINDS = ['Meeting', 'Phone Call'];
const MEETING_STAGES = ['First Meeting', 'Second Meeting', 'Third Meeting'];
const LEAD_WITH_OWNER_SQL = `SELECT l.*, o.display_name AS owner_display_name, o.email AS owner_email
       FROM leads l LEFT JOIN owners o ON o.id = l.owner_id
       WHERE l.id = $1`;

async function projectReminders(client, leadId) {
  const lr = await client.query(LEAD_WITH_OWNER_SQL, [leadId]);
  if (lr.rows[0]) await syncLeadToReminders(client, lr.rows[0]);
}

function validDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function parseAppointmentBody(body) {
  if (body.cancel === true) return { ok: true, cancel: true };
  const errors = [];
  const date = body.appointment_date == null ? '' : String(body.appointment_date).trim();
  const rawTime = body.appointment_time == null ? '' : String(body.appointment_time).trim();
  const tm = rawTime.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  const time = tm ? `${tm[1].padStart(2, '0')}:${tm[2]}` : null;
  const kindExplicit = !(body.appointment_type == null || body.appointment_type === '');
  const kind = kindExplicit ? String(body.appointment_type) : 'Meeting';
  if (!validDateStr(date)) errors.push('appointment_date must be a valid YYYY-MM-DD date');
  if (!time || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) errors.push('appointment_time must be HH:MM (24h)');
  if (!APPOINTMENT_KINDS.includes(kind)) errors.push(`appointment_type must be one of: ${APPOINTMENT_KINDS.join(', ')}`);
  let duration;
  if (body.duration_minutes !== undefined && body.duration_minutes !== null && body.duration_minutes !== '') {
    duration = Number(body.duration_minutes);
    if (!Number.isInteger(duration) || duration <= 0 || duration > 480) errors.push('duration_minutes must be an integer between 1 and 480');
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, cancel: false, date, time, kind, kindExplicit, duration };
}

function fmtApptChange(appt) {
  if (!appt) return { date: '—', time: '—', kind: '—' };
  const a = serializeAppointment(appt);
  return { date: a.date, time: a.time, kind: a.kind };
}

// Resolve + authorize a lead for a write (UUID or external_ref). Sends the
// error response itself and returns null when the caller may not write.
async function authorizeLeadWrite(req, res) {
  const scope = await resolveOwnerScope(req.user);
  if (scope.denied) { res.status(403).json({ error: 'forbidden' }); return null; }
  if (scope.readOnly) { res.status(403).json({ error: 'forbidden', message: 'office role is read-only' }); return null; }
  const id = req.params.id || req.params.externalRef;
  const leadRow = UUID_RE.test(String(id))
    ? (await query('SELECT id, owner_id FROM leads WHERE id = $1', [id])).rows[0]
    : await resolveLeadByIdentifier(id);
  if (!leadRow) { res.status(404).json({ error: 'not_found' }); return null; }
  if (scope.ownerFilter && String(leadRow.owner_id) !== String(scope.ownerFilter)) {
    res.status(403).json({ error: 'forbidden' });
    return null;
  }
  return leadRow;
}

async function respondWithLead(res, leadId, extra) {
  const full = (await query(LEAD_WITH_OWNER_SQL, [leadId])).rows[0];
  const appt = await fetchActiveAppointment(leadId);
  return { full, appt, body: { lead: serializeLead(full, appt), appointment: serializeAppointment(appt), ...(extra || {}) } };
}

// ── Follow-Up update ─────────────────────────────────────────────────────────
// PRODUCT CORRECTION (November 2026): the Follow-Up fields are the single
// user-facing source of scheduling truth for a Meeting — see
// lib/booking/followUpAppointmentSync.js's own header for the full
// rationale and the one safety rail it adds. Every save through this
// function (PUT /:id/follow-up, PUT /by-external/:externalRef/follow-up,
// and the Phone-Call-conversion branch of executeAppointmentRequest) now
// automatically drives the real appointment/calendar/reminder lifecycle —
// never a second, manual "Reschedule" or "Promote" step.
async function executeFollowUpUpdate(req, res, leadId, opts) {
  opts = opts || {};
  const body = req.body || {};
  const touched = FOLLOW_UP_FIELDS.filter(f => body[f] !== undefined);
  const stageTouched = body.meeting_stage !== undefined;
  if (!touched.length && !stageTouched) {
    return res.status(400).json({ error: 'no_follow_up_fields', message: 'No follow-up fields to update.' });
  }
  if (stageTouched && body.meeting_stage !== null && body.meeting_stage !== '' && !MEETING_STAGES.includes(body.meeting_stage)) {
    return res.status(400).json({ error: 'validation_failed', details: [`meeting_stage must be one of: ${MEETING_STAGES.join(', ')}`] });
  }

  const client = await pool.connect();
  let before;
  let savedFollowUp;
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT * FROM leads WHERE id = $1 FOR UPDATE', [leadId]);
    before = cur.rows[0];
    if (!before) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'not_found' }); }

    // Merge the partial update onto the stored follow-up, then validate the
    // RESULT as a whole (so a status-only or notes-only edit keeps the date).
    const merged = {};
    for (const f of FOLLOW_UP_FIELDS) merged[f] = body[f] !== undefined ? body[f] : before[f];
    const isBlank = v => v == null || String(v).trim() === '';
    // Clearing the date and type clears the whole follow-up (notes/status too).
    const clearing = touched.length > 0 && isBlank(merged.follow_up_date) && isBlank(merged.follow_up_type);
    const fu = clearing ? normalizeFollowUp({}) : (touched.length ? normalizeFollowUp(merged) : null);
    if (fu && !fu.ok) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'validation_failed', message: fu.errors.join('; '), details: fu.errors });
    }

    const sets = [];
    const vals = [];
    if (fu) {
      for (const f of FOLLOW_UP_FIELDS) { vals.push(fu.value[f]); sets.push(`${f} = $${vals.length}`); }
    }
    if (stageTouched) { vals.push(body.meeting_stage || null); sets.push(`meeting_stage = $${vals.length}`); }
    sets.push('updated_at = NOW()');
    vals.push(leadId);
    await client.query(`UPDATE leads SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    await projectReminders(client, leadId);
    await client.query('COMMIT');
    savedFollowUp = fu ? fu.value : { follow_up_date: before.follow_up_date, follow_up_time: before.follow_up_time, follow_up_type: before.follow_up_type };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    console.error('[leads] follow-up update error:', e.message);
    return res.status(500).json({ error: 'follow_up_update_failed', message: e.message });
  } finally {
    client.release();
  }

  // Post-commit: automatically sync the real appointment to match the
  // follow-up (create/reschedule/cancel as needed — see module header).
  // Never fatal to this request: the follow-up field save already
  // committed, so a sync failure (most plausibly a genuine Google Calendar
  // conflict) is reported alongside success, never instead of it.
  const actor = (req.user && req.user.email) || null;
  const syncResult = await require('../lib/booking/followUpAppointmentSync').syncAppointmentFromFollowUp(leadId, {
    before: { date: before.follow_up_date, time: before.follow_up_time, type: before.follow_up_type },
    after: { date: savedFollowUp.follow_up_date, time: savedFollowUp.follow_up_time, type: savedFollowUp.follow_up_type },
    actor,
    onWrite: async (client2) => projectReminders(client2, leadId),
  });
  if (syncResult.action === 'error') {
    console.warn('[leads] follow-up -> appointment sync failed (non-fatal, follow-up save itself already succeeded):', syncResult.error.message);
    try {
      await query(
        `INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', $2, $3, 'manual')`,
        [leadId, `Automatic appointment sync from the Follow-Up failed: ${syncResult.error.message}. The Follow-Up itself was saved; the appointment/calendar were not updated — please check manually.`, 'system:follow-up-appointment-sync']
      );
    } catch (_) { /* best-effort audit note only */ }
  }

  const out = await respondWithLead(res, leadId, {
    ...(opts.extra || (opts.legacy ? { deprecated: 'follow-up fields sent to /appointment are saved as a follow-up only; use PUT /:id/follow-up' } : {})),
    follow_up_appointment_sync: syncResult.action === 'error'
      ? { action: 'error', error: syncResult.error }
      : { action: syncResult.action },
  });
  const changes = computeLeadDiff(before, out.full);
  if (changes.length) sendLeadNotification('lead_updated', out.full, changes, req.user && req.user.email);
  return res.json(out.body);
}

// ── Appointment create / reschedule / cancel ─────────────────────────────────
async function executeAppointmentRequest(req, res, leadId) {
  const body = req.body || {};
  const apptKeys = ['appointment_date', 'appointment_time', 'appointment_type', 'cancel'];
  if (!apptKeys.some(k => body[k] !== undefined)) {
    if (FOLLOW_UP_FIELDS.some(f => body[f] !== undefined) || body.meeting_stage !== undefined) {
      return executeFollowUpUpdate(req, res, leadId, { legacy: true });
    }
    return res.status(400).json({ error: 'no_appointment_fields', message: 'Provide appointment_date + appointment_time (or cancel: true).' });
  }

  // Admin conflict override: role 'admin' AND server-side allowlist. The
  // frontend toggle is never trusted (same contract as capture).
  const adminOverrideRequested = body.admin_override === true;
  if (adminOverrideRequested) {
    const overrideRole = String((req.user && req.user.role) || '').toLowerCase();
    const overrideEmail = canonicalEmail(req.user && req.user.email);
    if (overrideRole !== 'admin' || !isOverrideAdminEmail(overrideEmail)) {
      return res.status(403).json({ error: 'override_forbidden', message: 'Only authorized admins may override appointment conflicts.' });
    }
  }
  const actor = (req.user && req.user.email) || null;
  const parsed = parseAppointmentBody(body);
  if (!parsed.ok) return res.status(400).json({ error: 'validation_failed', message: parsed.errors.join('; '), details: parsed.errors });

  const active = await fetchActiveAppointment(leadId);
  if (body.expected_appointment_id !== undefined && String(body.expected_appointment_id || '') !== String(active ? active.id : '')) {
    return res.status(409).json({ error: 'stale_appointment', message: 'This appointment was changed elsewhere. Reload the lead and try again.' });
  }
  const activeIsLegacyPhoneCall = !!active && isPhoneCallAppointment(active);
  if (!parsed.cancel && !parsed.kindExplicit && activeIsLegacyPhoneCall) {
    // Never silently turn a legacy Phone Call into a Site Visit (buffer + travel).
    return res.status(400).json({ error: 'appointment_type_required',
      message: 'This lead has a legacy Phone Call booking. Send appointment_type "Phone Call" (saved as a follow-up) or "Meeting" (a Site Visit).' });
  }
  if (!parsed.cancel && parsed.kind === 'Phone Call') {
    // A Phone Call is a follow-up, never an appointment: no calendar block, no
    // buffer, no Driving / Travel Time. A legacy Phone Call booking on this lead
    // is cancelled (its Google event removed) so the call is not duplicated; a
    // real Site Visit on the lead is left untouched.
    try {
      if (activeIsLegacyPhoneCall) {
        await bookingService.cancelAppointment(active.id, actor, { onWrite: async (client) => projectReminders(client, leadId) });
      }
    } catch (e) {
      const status = e && e.status ? e.status : 500;
      return res.status(status).json({ error: (e && e.code) || 'appointment_update_failed', message: e && e.message });
    }
    return executeFollowUpUpdate({ ...req, body: {
      follow_up_date: parsed.date, follow_up_time: parsed.time, follow_up_type: 'Phone Call', follow_up_status: 'pending',
    } }, res, leadId, { extra: { action: 'phone_call_saved_as_follow_up', legacy_phone_call_appointment_cancelled: activeIsLegacyPhoneCall } });
  }
  if (!parsed.cancel && activeIsLegacyPhoneCall) {
    // Site Visit requested while a legacy Phone Call row is active: move the call
    // first (appointment_type "Phone Call" → follow-up), then book the visit —
    // never re-book the call row itself as a Site Visit.
    return res.status(409).json({ error: 'legacy_phone_call_booking',
      message: 'This lead has a legacy Phone Call booking. Save it as a Phone Call follow-up first, then schedule the Site Visit.' });
  }
  const onWrite = async (client) => projectReminders(client, leadId);
  let action = null;
  let result = null;
  try {
    if (parsed.cancel) {
      if (!active) return res.status(404).json({ error: 'no_active_appointment', message: 'This lead has no active appointment to cancel.' });
      await bookingService.cancelAppointment(active.id, actor, { onWrite });
      action = 'appointment_cancelled';
    } else {
      const startAt = toUtcIso(parsed.date, parsed.time, await require('../lib/companyConfig').getTimezone());
      const skipTravel = parsed.kind === 'Phone Call';
      if (!active) {
        result = await bookingService.createAppointmentForLead({
          lead_id: leadId, start_at: startAt, skip_travel: skipTravel,
          duration_override_minutes: parsed.duration, actor,
          override_conflict: adminOverrideRequested, override_actor: adminOverrideRequested ? actor : null,
          onWrite,
        });
        action = 'appointment_created';
      } else {
        const cur = serializeAppointment(active);
        const sameStart = new Date(active.start_at).getTime() === new Date(startAt).getTime();
        const sameDuration = parsed.duration === undefined || parsed.duration === cur.duration_minutes;
        if (sameStart && cur.kind === parsed.kind && sameDuration) {
          const out = await respondWithLead(res, leadId, { action: 'unchanged' });
          return res.json(out.body);
        }
        result = await bookingService.rescheduleAppointment(active.id, {
          new_start_at: startAt, skip_travel: skipTravel,
          duration_override_minutes: parsed.duration, actor,
          override_conflict: adminOverrideRequested, override_actor: adminOverrideRequested ? actor : null,
          onWrite,
        });
        action = 'appointment_rescheduled';
      }
    }
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    if (status >= 500) console.error('[leads] appointment change error:', e && e.message);
    const code = e && e.code === 'slot_conflict' ? 'slot_conflict' : ((e && e.code) || 'appointment_update_failed');
    const message = code === 'slot_conflict'
      ? 'This time conflicts with another appointment (including the 1-hour travel buffer). Please choose a different time.'
      : ((e && e.message) || 'Appointment update failed.');
    return res.status(status).json({ error: code, message, details: e && e.details });
  }

  const out = await respondWithLead(res, leadId, { action });
  const prev = fmtApptChange(active);
  const next = action === 'appointment_cancelled' ? { date: 'Cancelled', time: 'Cancelled', kind: 'Cancelled' } : fmtApptChange(result && result.appointment);
  sendLeadNotification(action, out.full, [
    { label: 'Date', prev: prev.date, next: next.date },
    { label: 'Time', prev: prev.time, next: next.time },
    { label: 'Type', prev: prev.kind, next: next.kind },
  ], actor);
  return res.json(out.body);
}

// ── PUT /:id/appointment — CANONICAL appointment update by Railway UUID ──────
// This is the primary appointment update route for Railway-native leads.
// Accepts ONLY valid Railway UUIDs — no external_ref, no leadIdWhere, no
// unsafe identifier comparisons. The Lead Detail appointment editor calls this
// (see executeAppointmentRequest for the body contract).
router.put('/:id/appointment', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(String(id))) {
      return res.status(400).json({ error: 'invalid_id', message: 'PUT /:id/appointment requires a valid Railway UUID.' });
    }

    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    if (scope.readOnly) return res.status(403).json({ error: 'forbidden', message: 'office role is read-only' });

    // Verify lead exists + caller has access
    const leadR = await query('SELECT id, owner_id FROM leads WHERE id = $1', [id]);
    if (!leadR.rows[0]) return res.status(404).json({ error: 'not_found' });
    if (scope.ownerFilter && String(leadR.rows[0].owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    return executeAppointmentRequest(req, res, leadR.rows[0].id);
  } catch (e) {
    console.error('[leads] appointment update error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /:id/promote-follow-up-to-appointment ────────────────────────────────
// A human (admin/manager) has confirmed this lead's dated Meeting Follow-Up
// genuinely represents the real, current appointment (e.g. it was mistakenly
// entered via Follow-Up instead of Appointment) — never invoked automatically/
// inferred. Supersedes any existing active appointment (kept as history,
// never deleted — see bookingService.supersedeAppointment), creates the real
// canonical Appointment from the Follow-Up's date/time (through the same
// booking service every other appointment goes through — conflict checks,
// travel buffer, Google Calendar outbox, reminders all apply identically),
// then clears the Follow-Up fields that mirrored it. A Phone Call follow-up
// can never be promoted (a Phone Call is never an appointment — 422).
router.post('/:id/promote-follow-up-to-appointment', requireAuth, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(String(id))) {
      return res.status(400).json({ error: 'invalid_id', message: 'promote-follow-up-to-appointment requires a valid Railway UUID.' });
    }
    const leadR = await query('SELECT id FROM leads WHERE id = $1', [id]);
    if (!leadR.rows[0]) return res.status(404).json({ error: 'not_found' });

    const actor = (req.user && req.user.email) || null;
    const result = await bookingService.promoteFollowUpToAppointment(id, actor, {
      onWrite: async (client, _appt, leadId) => projectReminders(client, leadId),
    });

    const out = await respondWithLead(res, id, {
      action: 'follow_up_promoted_to_appointment',
      superseded_appointment_id: result.superseded ? result.superseded.id : null,
    });
    sendLeadNotification('appointment_created', out.full, [
      { label: 'Promoted from', prev: 'Follow-Up', next: 'Appointment' },
    ], actor);
    return res.json(out.body);
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    if (status >= 500) console.error('[leads] promote-follow-up-to-appointment error:', e && e.message);
    return res.status(status).json({ error: (e && e.code) || 'promote_failed', message: (e && e.message) || 'Failed to promote follow-up to appointment.', details: e && e.details });
  }
});

// ── PUT /by-external/:externalRef/appointment — legacy appointment update ─────
// Resolves the lead by external_ref OR Railway UUID via the shared safe
// resolver, then delegates to executeAppointmentRequest with the canonical
// Railway UUID. Kept for backward compatibility with legacy Base44 leads.
router.put('/by-external/:externalRef/appointment', requireAuth, async (req, res) => {
  try {
    const { externalRef } = req.params;
    if (!externalRef) return res.status(400).json({ error: 'external_ref required' });

    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    if (scope.readOnly) return res.status(403).json({ error: 'forbidden', message: 'office role is read-only' });

    const leadRow = await resolveLeadByIdentifier(externalRef);
    if (!leadRow) return res.status(404).json({ error: 'not_found' });
    if (scope.ownerFilter && String(leadRow.owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    return executeAppointmentRequest(req, res, leadRow.id);
  } catch (e) {
    console.error('[leads] appointment update error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /:id/sms-consent — authorized later change to SMS consent ──────────
// Grants (with evidence) or revokes a lead's leads.sms_consent — the SAME
// one gate lib/smsService.js checks for every outbound CRM-triggered SMS.
// Reuses the SAME ownership authorization as every other lead write
// (authorizeLeadWrite -> resolveOwnerScope), never a separate permission
// model. Granting is refused (409) for a number that has opted out (STOP) —
// lib/smsConsentIntake.js's isPhoneOptedOut guard — that is never silently
// overridden by a manual edit any more than by intake. Revoking is always
// allowed (it can only reduce what gets sent). Every change is written to
// leads.sms_consent_recorded_by (the authenticated caller — stronger
// evidence than the self-reported identity on the public intake endpoint)
// and logged as an activities note for the audit trail Lead Detail reads.
router.put('/:id/sms-consent', requireAuth, async (req, res) => {
  try {
    const leadRow = await authorizeLeadWrite(req, res);
    if (!leadRow) return;
    const body = req.body || {};
    if (typeof body.confirmed !== 'boolean') {
      return res.status(400).json({ error: 'validation_failed', message: 'confirmed (boolean) is required' });
    }
    const evidenceNote = body.evidence_note ? String(body.evidence_note).trim().slice(0, 2000) : null;
    const actor = (req.user && req.user.email) || null;

    const result = await require('../lib/smsConsentIntake').recordManualConsentChange(
      query, leadRow.id, { confirmed: body.confirmed, actor, evidenceNote }
    );
    if (!result.applied && result.reason === 'opted_out') {
      return res.status(409).json({
        error: 'recipient_opted_out',
        message: 'This phone number has opted out of SMS (replied STOP) and cannot be re-consented — ask the customer to reply START first, or opt-out status will continue to block sends regardless of consent.',
      });
    }
    const out = await respondWithLead(res, leadRow.id, { sms_consent_applied: result.applied });
    return res.json(out.body);
  } catch (e) {
    console.error('[leads] sms-consent update error:', e.message);
    res.status(500).json({ error: 'sms_consent_update_failed', message: e.message });
  }
});

// ── Closing Reason — "simple interface for reviewing or recording a
// missing closing reason" (December 2026 Leads Export directive, item 4).
// See lib/leadClosingReasons.js's own header for the full rationale: this
// is INSERT-ONLY history, never a retroactive edit of a past closing, and
// never required — every existing status-transition call site continues
// to work unchanged whether or not a reason is ever recorded. ───────────

// GET /:id/closing-reasons — the full chronological history (read-only,
// same authorization as GET /:id itself — office may view, never write).
router.get('/:id/closing-reasons', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    const { whereSql, params: idParams } = leadIdWhere(id, 'l.');
    const { rows } = await query(`SELECT l.id, l.owner_id, l.status FROM leads l WHERE ${whereSql} LIMIT 1`, idParams);
    const lead = rows[0];
    if (!lead) return res.status(404).json({ error: 'not_found' });
    if (scope.ownerFilter && String(lead.owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const history = await require('../lib/leadClosingReasons').getClosingReasonHistory(lead.id);
    const isCurrentlyClosed = lead.status === 'Sold' || isTerminalLostStatus(lead.status);
    res.json({
      closingReasons: history,
      currentlyClosed: isCurrentlyClosed,
      currentStatus: lead.status,
      // "missing" means this lead IS currently closed but has no reason
      // recorded yet for THIS episode — never true for an open lead, and
      // never true just because an OLDER, already-superseded episode has
      // no reason on file.
      missingReasonForCurrentEpisode: isCurrentlyClosed && !(history.length && history[history.length - 1].closing_status === lead.status),
    });
  } catch (e) {
    console.error('[leads] closing-reasons list error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /:id/closing-reasons — records ONE reason for the lead's CURRENT
// closing episode. Refused (400) when the lead is not currently in a
// closing status at all — this is "record a missing reason for the
// closing that already happened and is still in effect," never a way to
// backdate or edit a reason for a lead that has since been reopened.
router.post('/:id/closing-reasons', requireAuth, async (req, res) => {
  try {
    const leadRow = await authorizeLeadWrite(req, res);
    if (!leadRow) return;
    const { rows: statusRows } = await query('SELECT status FROM leads WHERE id = $1', [leadRow.id]);
    const currentStatus = statusRows[0] && statusRows[0].status;
    if (currentStatus !== 'Sold' && !isTerminalLostStatus(currentStatus)) {
      return res.status(400).json({ error: 'lead_not_currently_closed', message: 'This lead is not currently Sold or in a terminal-lost status — a closing reason can only be recorded for the current closing episode.' });
    }
    const reason = typeof (req.body && req.body.reason) === 'string' ? req.body.reason.trim() : '';
    if (!reason) {
      return res.status(400).json({ error: 'reason_required', message: 'reason must be a non-empty string' });
    }
    const row = await require('../lib/leadClosingReasons').recordClosingReason({
      leadId: leadRow.id, closingStatus: currentStatus, reason, author: req.user?.email,
    });
    res.json({ closingReason: row });
  } catch (e) {
    console.error('[leads] closing-reasons record error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /:id/follow-up — Follow-Up / Next Update (independent of appointment) ──
router.put('/:id/follow-up', requireAuth, async (req, res) => {
  try {
    const leadRow = await authorizeLeadWrite(req, res);
    if (!leadRow) return;
    return executeFollowUpUpdate(req, res, leadRow.id);
  } catch (e) {
    console.error('[leads] follow-up update error:', e.message);
    res.status(500).json({ error: 'follow_up_update_failed', message: e.message });
  }
});

// ── POST / — create a new lead (R1B) ─────────────────────────────────────────
// Auth: requireAuth. admin/manager/sales_rep can create.
// Resolves owner_id from assigned_rep (display name) or owner_email, falling
// back to the current user's owner record. Duplicate-checks email/phone.
// Projects the new lead into reminder_leads atomically.
router.post('/', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const first_name = (body.first_name || '').toString().trim();
    const last_name = (body.last_name || '').toString().trim();
    if (!first_name || !last_name) {
      return res.status(400).json({ error: 'validation_failed', message: 'first_name and last_name are required' });
    }

    // ── Resolve owner_id ───────────────────────────────────────────────
    let ownerId = null;
    // 1. Explicit owner_id (UUID)
    if (body.owner_id && UUID_RE.test(String(body.owner_id))) {
      ownerId = body.owner_id;
    }
    // 2. assigned_rep (display name) → look up owner
    if (!ownerId && body.assigned_rep) {
      const r = await query('SELECT id FROM owners WHERE display_name = $1 AND is_active = true LIMIT 1', [body.assigned_rep]);
      if (r.rows[0]) ownerId = r.rows[0].id;
    }
    // 3. owner_email → look up owner
    if (!ownerId && body.owner_email) {
      const r = await query('SELECT id FROM owners WHERE lower(email) = lower($1) AND is_active = true LIMIT 1', [body.owner_email]);
      if (r.rows[0]) ownerId = r.rows[0].id;
    }
    // 4. Fall back to current user's owner record
    if (!ownerId) {
      const r = await query('SELECT id FROM owners WHERE lower(email) = lower($1) AND is_active = true LIMIT 1', [req.user.email]);
      if (r.rows[0]) ownerId = r.rows[0].id;
    }
    if (!ownerId) {
      return res.status(400).json({ error: 'owner_not_found', message: 'Could not resolve an active owner for this lead. Specify assigned_rep or owner_email.' });
    }

    // ── Validate + normalize contact fields ────────────────────────────
    const email = body.email ? String(body.email).trim() : null;
    if (email && !isValidEmail(email)) {
      return res.status(400).json({ error: 'invalid_email', message: 'Invalid email format' });
    }
    const phone = body.phone ? normalizePhone(body.phone) : null;
    if (body.phone && !phone) {
      return res.status(400).json({ error: 'invalid_phone', message: 'Phone must be a valid US number (10 digits)' });
    }

    // ── Duplicate check (email/phone against existing leads) ──────────
    // Fast pre-check here; re-checked authoritatively inside the INSERT
    // transaction under the per-identity intake lock (below), so two
    // simultaneous creates of the same email/phone cannot both pass.
    const dupPre = await findCreateDuplicate({ query }, email, phone);
    if (dupPre) return res.status(409).json(dupPre);

    // ── Canonical address pipeline (BEFORE the INSERT) ────────────────
    // Run the address through the canonical pipeline so the lead is created
    // with verified Street/City/State/ZIP + lat/lng from the start — not raw
    // customer-entered fields. This is the PERMANENT ingestion rule: every
    // new lead enters the CRM with a canonical address.
    //
    // ensureAddressColumns() must run UNCONDITIONALLY, before the INSERT
    // below — not just when body.property_address is present. The INSERT's
    // column list always includes verified_property_address/property_lat/
    // property_lng/google_place_id/property_geocode_status/
    // original_property_address/original_city, and these 7 columns are
    // never created by any migration (see lib/addressPipeline.js's own
    // header comment) — only by this lazy, catalog-checked call. On a
    // freshly-migrated database, the FIRST lead ever created without an
    // address previously 500'd with "column does not exist", since this
    // call was skipped entirely when there was no address to process.
    // EC's own long-lived production database already has these physical
    // columns (added the first time any lead WITH an address was ever
    // created, which happened long ago), so this defect was invisible
    // there — it only ever manifested for a brand-new installation.
    await ensureAddressColumns();
    let addrFields = null;
    if (body.property_address) {
      try {
        const addressResult = await processAddress({
          street: body.property_address,
          city: body.city || '',
          state: body.state || '',
          zip: body.zip || '',
        });
        addrFields = buildAddressFieldMap(addressResult, null);
      } catch (e) { console.warn('[leads] address pipeline (POST /) failed (non-blocking):', e.message); }
    }

    // ── INSERT lead ────────────────────────────────────────────────────
    const client = await pool.connect();
    let fullRow;
    try {
      await client.query('BEGIN');
      await lockLeadIdentity(client, { email, phone });
      const dupTx = await findCreateDuplicate(client, email, phone);
      if (dupTx) {
        await client.query('ROLLBACK');
        return res.status(409).json(dupTx);
      }
      const insertRes = await client.query(
        `INSERT INTO leads (
          owner_id, first_name, last_name, email, phone,
          property_address, city, state, zip, project_type,
          budget_range, start_timeframe, source, referral_name,
          status, notes, message, lead_score, is_new_intake_lead,
          customer_reminders_disabled, photo_urls, crm_created_date,
          record_type, follow_up_date, follow_up_time, follow_up_type, meeting_stage,
          verified_property_address, property_lat, property_lng, google_place_id,
          property_geocode_status, original_property_address, original_city
        ) VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9, $10,
          $11, $12, $13, $14,
          $15, $16, $17, $18, $19,
          $20, $21, NOW(),
          $22, $23, $24, $25, $26,
          $27, $28, $29, $30, $31, $32, $33
        ) RETURNING *`,
        [
          ownerId, first_name, last_name, email, phone,
          addrFields?.property_address || body.property_address || null,
          addrFields?.city || body.city || null,
          addrFields?.state || body.state || null,
          addrFields?.zip || body.zip || null,
          body.project_type || null,
          body.budget_range || null, body.start_timeframe || null, body.source || 'Website', body.referral_name || null,
          body.status || 'New', body.notes || null, body.message || null, body.lead_score || 0, body.is_new_intake_lead !== false,
          body.customer_reminders_disabled === true, body.photo_urls || [], body.record_type || 'Lead',
          body.follow_up_date || null, body.follow_up_time || null, body.follow_up_type || null, body.meeting_stage || null,
          addrFields?.verified_property_address || null,
          addrFields?.property_lat || null,
          addrFields?.property_lng || null,
          addrFields?.google_place_id || null,
          addrFields?.property_geocode_status || 'pending',
          addrFields?.original_property_address || null,
          addrFields?.original_city || null,
        ]
      );
      const newLead = insertRes.rows[0];

      fullRow = (await client.query(
        `SELECT l.*, o.display_name AS owner_display_name, o.email AS owner_email
         FROM leads l LEFT JOIN owners o ON o.id = l.owner_id WHERE l.id = $1`,
        [newLead.id]
      )).rows[0];

      // Project into reminder_leads (same transaction)
      await syncLeadToReminders(client, fullRow);
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('[leads] create error:', e.message);
      return res.status(500).json({ error: e.message });
    } finally {
      client.release();
    }

    // ── Post-commit: activity note + notification (best-effort) ─────────
    // A genuine, rep-typed free-text message entered at lead creation —
    // flagged is_manual_entry=true (see lib/leadsExport.js's header) so
    // it is eligible as a Closing Reason if it ends up being the most
    // recent manual note on file when the lead is later closed.
    if (body.message) {
      try {
        await query(
          `INSERT INTO activities (lead_id, type, content, author, source, is_manual_entry) VALUES ($1, 'note', $2, $3, 'manual', true)`,
          [fullRow.id, String(body.message).slice(0, 4000), req.user?.email || 'CRM']
        );
      } catch (e) { console.warn('[leads] activity insert failed:', e.message); }
    }

    sendLeadNotification('lead_created', fullRow, [], req.user?.email, 'note', `Lead created: ${first_name} ${last_name}`);

    // Post-commit: enqueue Google Contacts sync (fire-and-forget, non-blocking)
    try {
      const contactsOutbox = require('../lib/googleContactsOutbox');
      await contactsOutbox.enqueueContactSync(pool, fullRow.id);
    } catch (e) { console.warn('[leads] contacts outbox enqueue failed (non-fatal):', e.message); }

    // Post-commit: a brand-new lead created with a dated Meeting Follow-Up
    // (the "New Lead" form) gets its real appointment created automatically
    // — see lib/booking/followUpAppointmentSync.js's header. Never fatal:
    // the lead itself always gets created even if the appointment sync
    // fails (e.g. a genuine Google Calendar slot conflict).
    let syncResult = { action: 'none' };
    if (['Meeting'].includes(fullRow.follow_up_type) && fullRow.follow_up_date) {
      syncResult = await require('../lib/booking/followUpAppointmentSync').syncAppointmentFromFollowUp(fullRow.id, {
        before: { date: null, time: null, type: null },
        after: { date: fullRow.follow_up_date, time: fullRow.follow_up_time, type: fullRow.follow_up_type },
        actor: req.user?.email || null,
        onWrite: async (client2) => projectReminders(client2, fullRow.id),
      });
      if (syncResult.action === 'error') {
        console.warn('[leads] new-lead follow-up -> appointment sync failed (non-fatal):', syncResult.error.message);
      }
    }

    const appt = await fetchActiveAppointment(fullRow.id);
    res.status(201).json({
      lead: serializeLead(fullRow, appt),
      ...(syncResult.action !== 'none' ? { follow_up_appointment_sync: syncResult.action === 'error' ? { action: 'error', error: syncResult.error } : { action: syncResult.action } } : {}),
    });
  } catch (e) {
    console.error('[leads] create error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Admin create path duplicate rule (unchanged): exact email (case-insensitive)
// or exact normalized phone already on a lead → 409 with the conflicting lead.
async function findCreateDuplicate(db, email, phone) {
  if (email) {
    const dup = await db.query('SELECT id, first_name, last_name FROM leads WHERE lower(email) = lower($1) LIMIT 1', [email]);
    if (dup.rows[0]) {
      const d = dup.rows[0];
      return { error: 'duplicate_email', message: `Email already belongs to another lead: ${d.first_name} ${d.last_name}`, conflict: { id: d.id, name: `${d.first_name} ${d.last_name}` } };
    }
  }
  if (phone) {
    const dup = await db.query('SELECT id, first_name, last_name FROM leads WHERE phone = $1 LIMIT 1', [phone]);
    if (dup.rows[0]) {
      const d = dup.rows[0];
      return { error: 'duplicate_phone', message: `Phone already belongs to another lead: ${d.first_name} ${d.last_name}`, conflict: { id: d.id, name: `${d.first_name} ${d.last_name}` } };
    }
  }
  return null;
}

// ── GET / — list leads (owner-scoped, filtered) ──────────────────────────────
router.get('/', requireAuth, async (req, res) => {
  try {
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });

    const { status, source, owner_email, search, sort = '-created_date', limit: limitStr } = req.query;
    const limit = Math.min(parseInt(limitStr || '2000', 10), 5000);

    const where = [];
    const params = [];
    let p = 1;

    if (scope.ownerFilter) {
      where.push(`l.owner_id = $${p}`); params.push(scope.ownerFilter); p++;
    }
    if (status && status !== 'all') {
      where.push(`l.status = $${p}`); params.push(status); p++;
    }
    if (source && source !== 'all') {
      where.push(`l.source = $${p}`); params.push(source); p++;
    }
    if (owner_email && owner_email !== 'all' && req.user.role === 'admin') {
      where.push(`lower(o.email) = lower($${p})`); params.push(owner_email); p++;
    }
    if (search) {
      where.push(`(l.first_name ILIKE $${p} OR l.last_name ILIKE $${p} OR l.email ILIKE $${p} OR l.property_address ILIKE $${p} OR l.phone ILIKE $${p})`);
      params.push(`%${search}%`); p++;
    }

    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    // Sort: map Base44-style sort keys to DB columns.
    let orderCol = 'l.created_at';
    let orderDir = 'DESC';
    if (sort === '-created_date') { orderCol = 'l.created_at'; orderDir = 'DESC'; }
    else if (sort === 'created_date') { orderCol = 'l.created_at'; orderDir = 'ASC'; }
    else if (sort === '-updated_date') { orderCol = 'l.updated_at'; orderDir = 'DESC'; }
    else if (sort === 'follow_up') { orderCol = 'l.follow_up_date'; orderDir = 'ASC NULLS LAST'; }
    else if (sort === '-follow_up') { orderCol = 'l.follow_up_date'; orderDir = 'DESC NULLS LAST'; }

    const sql = `
      SELECT l.*, o.display_name AS owner_display_name, o.email AS owner_email
      FROM leads l
      LEFT JOIN owners o ON o.id = l.owner_id
      ${whereClause}
      ORDER BY ${orderCol} ${orderDir}
      LIMIT $${p}
    `;
    params.push(limit);

    const { rows } = await query(sql, params);
    const appts = await fetchActiveAppointmentsForLeads({ query }, rows.map(r => r.id));
    res.json({ items: rows.map(r => serializeLead(r, appts.get(String(r.id)) || null)), total: rows.length });
  } catch (e) {
    console.error('[leads] list error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /:id — update lead fields (owner-scoped) ────────────────────────────
// Supports ALL fields: CRM fields + contact fields (first_name, last_name, phone,
// email, property_address, city, state, zip). Contact fields are validated and
// duplicate-checked the same way as PUT /by-external/:externalRef.
//
// This endpoint is the CANONICAL update path for the frontend because it updates
// by Railway UUID — it NEVER creates duplicate leads (unlike PUT /by-external,
// which INSERTs with external_ref and can duplicate Railway-native leads).
const UPDATABLE_FIELDS = [
  'status', 'notes', 'follow_up_date', 'follow_up_time', 'follow_up_type',
  'meeting_stage', 'project_type', 'budget_range', 'start_timeframe', 'source',
  'referral_name', 'lead_score', 'is_new_intake_lead', 'customer_reminders_disabled',
  'customer_email_reminders_disabled', 'customer_sms_reminders_disabled',
  'record_type', 'reviewed_at', 'message', 'photo_urls',
];
// NOTE: owner_id is NOT in UPDATABLE_FIELDS — it is NOT NULL in the DB and must
// be handled explicitly (see the assigned_rep → owner_id mapping block below).
// Including it here would push `owner_id = NULL` on partial updates where the
// frontend sends owner_id: null, violating the NOT NULL constraint.

router.put('/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    // Guard: :id must be a valid UUID — this route only accepts canonical
    // Railway UUIDs. Non-UUID identifiers (legacy external_refs) must use
    // the /by-external/:externalRef routes instead.
    if (!UUID_RE.test(String(id))) {
      return res.status(400).json({ error: 'invalid_id', message: 'PUT /:id requires a valid Railway UUID. Use /by-external/:externalRef for legacy identifiers.' });
    }
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    if (scope.readOnly) return res.status(403).json({ error: 'forbidden', message: 'office role is read-only' });

    // Verify lead exists + caller has access — fetch FULL row for diff notification
    const leadR = await query(
      `SELECT l.*, o.display_name AS owner_display_name, o.email AS owner_email
       FROM leads l LEFT JOIN owners o ON o.id = l.owner_id WHERE l.id = $1`,
      [id]
    );
    if (!leadR.rows[0]) return res.status(404).json({ error: 'not_found' });
    if (scope.ownerFilter && String(leadR.rows[0].owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const oldLead = leadR.rows[0];

    const body = req.body || {};
    // Entering Closed Lost (the actual edge, not merely staying there) forces
    // the follow-up to clear in this SAME statement — see
    // cancelActiveAppointmentsForTerminalLost below for the appointment side.
    const enteringTerminalLost = body.status !== undefined && isEnteringTerminalLostStatus(oldLead.status, body.status);
    // See the identical comment on PUT /by-external/:externalRef's own
    // copy of this check — 'Sold' must stop estimate follow-up without
    // touching appointment/follow-up cancellation.
    const enteringEstimateFollowupStop = body.status !== undefined && isEnteringDisqualifyingStatus(oldLead.status, body.status);
    // See the identical comment on PUT /by-external/:externalRef's own copy
    // of this check — a separate, decoupled automation (lib/soldWelcomeEmail.js).
    const enteringSold = body.status !== undefined && isEnteringSoldStatus(oldLead.status, body.status);
    // See the identical comment on PUT /by-external/:externalRef's own
    // copy of this check.
    const enteringCanceledWaitingReschedule = body.status !== undefined && isEnteringCanceledWaitingReschedule(oldLead.status, body.status);
    const updates = [];
    const params = [];
    let p = 1;

    // ── Canonical address pipeline (when address fields change) ──────
    const ADDRESS_COLS = ['property_address', 'city', 'state', 'zip'];
    const addressInBody = ADDRESS_COLS.some(f => body[f] !== undefined);
    let addrFields = null;
    if (addressInBody) {
      await ensureAddressColumns();
      const newStreet = body.property_address !== undefined ? String(body.property_address || '').trim() : (oldLead.property_address || '');
      const newCity = body.city !== undefined ? String(body.city || '').trim() : (oldLead.city || '');
      const newState = body.state !== undefined ? String(body.state || '').trim() : (oldLead.state || '');
      const newZip = body.zip !== undefined ? String(body.zip || '').trim() : (oldLead.zip || '');
      if (newStreet) {
        try {
          const addressResult = await processAddress({ street: newStreet, city: newCity, state: newState, zip: newZip });
          addrFields = buildAddressFieldMap(addressResult, oldLead);
        } catch (e) { console.warn('[leads] address pipeline (PUT /:id) failed (non-blocking):', e.message); }
      }
    }

    // ── Contact fields (with validation + duplicate checking) ──────────
    for (const col of CONTACT_FIELDS) {
      if (body[col] !== undefined) {
        let val;
        if (addrFields && addrFields[col] !== undefined) {
          val = addrFields[col];
        } else {
          val = typeof body[col] === 'string' ? body[col].trim() : body[col];
          if (val === '') val = null;
        }

        // Validate email format
        if (col === 'email' && val !== null && !isValidEmail(val)) {
          return res.status(400).json({ error: 'invalid_email', message: 'Invalid email format' });
        }
        // Normalize + validate phone
        if (col === 'phone' && val !== null && val !== '') {
          const normalized = normalizePhone(val);
          if (!normalized) {
            return res.status(400).json({ error: 'invalid_phone', message: 'Phone must be a valid US number (10 digits)' });
          }
          val = normalized;
        }

        // Duplicate check for email/phone against OTHER leads
        if ((col === 'email' || col === 'phone') && val) {
          const dup = await query(
            `SELECT id, first_name, last_name FROM leads WHERE ${col === 'email' ? 'lower(email)' : 'phone'} = $1 AND id != $2 LIMIT 1`,
            [val, id]
          );
          if (dup.rows[0]) {
            return res.status(409).json({
              error: col === 'email' ? 'duplicate_email' : 'duplicate_phone',
              message: `${col === 'email' ? 'Email' : 'Phone'} already belongs to another lead: ${dup.rows[0].first_name} ${dup.rows[0].last_name}`,
              conflict: { id: dup.rows[0].id, name: `${dup.rows[0].first_name} ${dup.rows[0].last_name}` },
            });
          }
        }

        params.push(val);
        updates.push(`${col} = $${p}`);
        p++;
      }
    }

    // ── Extra canonical address fields (verified, lat/lng, placeId, etc.) ──
    if (addrFields) {
      for (const col of ['verified_property_address', 'property_lat', 'property_lng',
                         'google_place_id', 'property_geocode_status',
                         'original_property_address', 'original_city']) {
        if (addrFields[col] !== undefined) {
          params.push(addrFields[col]);
          updates.push(`${col} = $${p}`);
          p++;
        }
      }
    }

    // ── CRM fields ──────────────────────────────────────────────────────
    for (const col of UPDATABLE_FIELDS) {
      // Closed Lost forces the follow-up to clear (below) — never let a
      // value the caller sent in the SAME request (e.g. a stale form that
      // also submitted a follow-up date) win over that.
      if (enteringTerminalLost && FOLLOW_UP_FIELDS.includes(col)) continue;
      if (body[col] !== undefined) {
        let val = body[col];
        // Handle boolean fields
        if (['is_new_intake_lead', 'customer_reminders_disabled', 'customer_email_reminders_disabled', 'customer_sms_reminders_disabled'].includes(col)) {
          val = val === true || val === 'true';
        }
        // Handle photo_urls (array → JSONB)
        if (col === 'photo_urls' && Array.isArray(val)) {
          params.push(JSON.stringify(val));
        } else {
          params.push(val);
        }
        updates.push(`${col} = $${p}`);
        p++;
      }
    }

    // ── Terminal lost (Lost/Closed Lost/DNQ/Cancelled): force-clear the whole
    // follow-up (date/time/type/notes/status) in this SAME statement —
    // follow_up_notes and follow_up_status aren't in UPDATABLE_FIELDS at all
    // (only PUT /:id/follow-up normally touches them), so this is the only
    // place that clears them here.
    if (enteringTerminalLost) {
      const fu = normalizeFollowUp({}).value;
      for (const col of FOLLOW_UP_FIELDS) {
        params.push(fu[col]);
        updates.push(`${col} = $${p}`);
        p++;
      }
    }

    // ── owner_id handling (NOT NULL column — must never be set to null/empty) ──
    // owner_id is NOT in UPDATABLE_FIELDS, so the loop above never touches it.
    // We handle it explicitly here:
    //   1. If body.owner_id is a non-null, non-empty value → use it directly.
    //   2. If body.assigned_rep is provided → look up owner by display name.
    //   3. Otherwise → don't include owner_id in the update (preserve existing).
    if (body.owner_id !== undefined && body.owner_id !== null && body.owner_id !== '') {
      params.push(body.owner_id);
      updates.push(`owner_id = $${p}`);
      p++;
    } else if (body.assigned_rep !== undefined) {
      // Frontend sends assigned_rep as display name — look up the owner.
      // If no match found, owner_id is simply not updated (preserves existing).
      const ownerR = await query('SELECT id FROM owners WHERE display_name = $1 AND is_active = true', [body.assigned_rep]);
      if (ownerR.rows[0]) {
        params.push(ownerR.rows[0].id);
        updates.push(`owner_id = $${p}`);
        p++;
      }
    }
    // If neither owner_id nor assigned_rep was provided, owner_id is preserved.

    if (updates.length === 0) {
      return res.status(400).json({ error: 'no fields to update' });
    }

    updates.push('updated_at = NOW()');

    const sql = `UPDATE leads SET ${updates.join(', ')} WHERE id = $${p} RETURNING *`;
    params.push(id);

    // ── Atomic: lead update + reminder projection in ONE transaction ──────
    const client = await pool.connect();
    let fullRow;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(sql, params);
      const updated = rows[0];
      if (!updated) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'not_found' }); }

      fullRow = (await client.query(
        `SELECT l.*, o.display_name AS owner_display_name, o.email AS owner_email
         FROM leads l LEFT JOIN owners o ON o.id = l.owner_id WHERE l.id = $1`,
        [updated.id]
      )).rows[0];

      // Project the updated lead into reminder_leads (same transaction).
      await syncLeadToReminders(client, fullRow);
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('[leads] put error:', e.message);
      return res.status(500).json({ error: e.message });
    } finally {
      client.release();
    }

    // ── Post-commit: notify admins of the field changes (best-effort) ──────
    const changes = computeLeadDiff(oldLead, fullRow);
    if (changes.length > 0) {
      const isStatusChange = changes.some(c => c.label === 'Status');
      const isContactChange = changes.some(c =>
        ['First Name', 'Last Name', 'Phone', 'Email', 'Property Address', 'City'].includes(c.label));
      let action = 'lead_updated';
      if (isStatusChange && changes.length === 1) action = 'lead_status_changed';
      else if (isContactChange && changes.every(c =>
        ['First Name', 'Last Name', 'Phone', 'Email', 'Property Address', 'City'].includes(c.label))) {
        action = 'contact_info_changed';
      }
      sendLeadNotification(action, fullRow, changes, req.user?.email);
    }

    // Post-commit: Closed Lost — cancel any active appointment (CRM + durable
    // Google Calendar outbox cancel) now that the status change + follow-up
    // clear have committed. See cancelActiveAppointmentsForTerminalLost's own
    // comment for why this cannot run inside the transaction above.
    let terminalLostApptResult = null;
    if (enteringTerminalLost) {
      terminalLostApptResult = await cancelActiveAppointmentsForTerminalLost(fullRow.id, req.user?.email);
      await logTerminalLostTransition(fullRow.id, req.user?.email, terminalLostApptResult, fullRow.status);
    }
    if (enteringCanceledWaitingReschedule) {
      const canceledApptResult = await cancelActiveAppointmentsForTerminalLost(fullRow.id, req.user?.email);
      await logCanceledWaitingRescheduleTransition(fullRow.id, req.user?.email, canceledApptResult);
    }
    if ((enteringTerminalLost || enteringSold) && typeof body.closingReason === 'string' && body.closingReason.trim()) {
      // Optional, never required — a request with no closingReason behaves
      // exactly as before this field existed. See lib/leadClosingReasons.js's
      // header for why this is the ONLY place a closing reason is ever
      // written for a NEW closing event (never retroactively for a past one).
      try {
        await require('../lib/leadClosingReasons').recordClosingReason({
          leadId: fullRow.id, closingStatus: fullRow.status, reason: body.closingReason, author: req.user?.email,
        });
      } catch (e) { console.warn('[leads] closing reason record failed (non-fatal):', e.message); }
    }
    if (enteringTerminalLost || enteringEstimateFollowupStop) {
      // Stop any live estimate follow-up sequence — see the identical
      // comment on PUT /by-external/:externalRef's own copy of this step.
      // Fires for Sold too, independent of the terminal-lost block above.
      try {
        await require('../lib/estimateFollowupEngine').stopActiveSequencesForLead(
          fullRow.id, `lead_status_${fullRow.status}`,
          // Sold stops only the ORIGINAL sales proposal's follow-up — an
          // independent 'additional_work' proposal (change order/addendum
          // issued after the sale) keeps running. Lost/DNQ/Cancelled stop
          // every proposal regardless of role (onlyRole omitted below).
          enteringSold ? { onlyRole: 'original_sale' } : {}
        );
      } catch (e) { console.warn('[leads] estimate follow-up stop-on-status-change failed (non-fatal):', e.message); }
    }
    if (enteringSold) {
      // See the identical comment on PUT /by-external/:externalRef's own
      // copy of this step.
      try {
        await require('../lib/soldWelcomeEmail').handleLeadEnteringSold(fullRow, { triggeredBy: req.user?.email });
      } catch (e) { console.warn('[leads] sold welcome email failed (non-fatal):', e.message); }
    }

    // Post-commit: re-enqueue Google Contacts sync when contact-relevant
    // fields changed (first/last name, phone, email, address) — a Lead
    // was previously only ever synced ONCE at creation; editing it after
    // that never re-triggered sync, so the Google Contact silently drifted
    // stale. Fire-and-forget, non-blocking, matching the creation call site.
    const contactChanged = changes.some(c =>
      ['First Name', 'Last Name', 'Phone', 'Email', 'Property Address', 'City'].includes(c.label));
    if (contactChanged) {
      try {
        const contactsOutbox = require('../lib/googleContactsOutbox');
        await contactsOutbox.enqueueContactSync(pool, fullRow.id);
      } catch (e) { console.warn('[leads] contacts outbox re-enqueue failed (non-fatal):', e.message); }
    }

    // Post-commit: if the owner actually changed and this lead has an active
    // Appointment, repoint it onto the new owner through the canonical
    // bookingService.updateAppointment path (conflict-checked, logs an
    // owner_changed appointment_event, and refreshes the Google Calendar
    // event's attendee — same mechanism PATCH /appointments/:id uses).
    // Found in the system-wide stability audit: this route previously only
    // ever updated leads.owner_id, leaving the appointment's own owner_id
    // (and its Google Calendar attendee) pointed at the PREVIOUS owner —
    // so the new owner's availability grid never blocked that slot
    // (double-booking risk) and never received the calendar invite, while
    // the old owner kept getting reminders/calendar presence for a lead no
    // longer theirs. Never writes to `appointments` directly (see
    // CLAUDE.md's "never insert into appointments anywhere else").
    if (String(oldLead.owner_id) !== String(fullRow.owner_id)) {
      try {
        const activeAppt = await fetchActiveAppointment(fullRow.id);
        if (activeAppt && String(activeAppt.owner_id) !== String(fullRow.owner_id)) {
          await bookingService.updateAppointment(activeAppt.id, { owner_id: fullRow.owner_id }, req.user?.email);
        }
      } catch (e) {
        // Non-fatal: the lead's owner change already committed. A conflict
        // on the new owner's calendar (or any other booking error) is
        // surfaced here only as a log line, never as a failure of the lead
        // edit itself — matching every other best-effort post-commit step
        // in this route.
        console.warn('[leads] appointment owner re-sync failed (non-fatal):', e.message);
      }
    }

    // Post-commit: Follow-Up is the source of scheduling truth for a
    // Meeting (see lib/booking/followUpAppointmentSync.js) — any edit
    // through this general lead-update route that touches follow_up_date/
    // _time/_type automatically syncs the real appointment too. Skipped
    // entirely on a terminal-lost transition — that case already cancels
    // the appointment through the dedicated, specific
    // cancelActiveAppointmentsForTerminalLost path above; running this as
    // well would be redundant (though harmless/idempotent) and would log a
    // confusing second cancel actor for the same event.
    let followUpSyncResult = { action: 'none' };
    if (!enteringTerminalLost && FOLLOW_UP_FIELDS.some(f => body[f] !== undefined)) {
      followUpSyncResult = await require('../lib/booking/followUpAppointmentSync').syncAppointmentFromFollowUp(fullRow.id, {
        before: { date: oldLead.follow_up_date, time: oldLead.follow_up_time, type: oldLead.follow_up_type },
        after: { date: fullRow.follow_up_date, time: fullRow.follow_up_time, type: fullRow.follow_up_type },
        actor: req.user?.email || null,
        onWrite: async (client2) => projectReminders(client2, fullRow.id),
      });
      if (followUpSyncResult.action === 'error') {
        console.warn('[leads] follow-up -> appointment sync failed (non-fatal):', followUpSyncResult.error.message);
      }
    }

    const appt = await fetchActiveAppointment(fullRow.id);
    const extra = {};
    if (followUpSyncResult.action !== 'none') {
      extra.follow_up_appointment_sync = followUpSyncResult.action === 'error'
        ? { action: 'error', error: followUpSyncResult.error }
        : { action: followUpSyncResult.action };
    }
    // Surface a detectable error state rather than silently claiming success
    // when an appointment failed to cancel (the lead's status change itself
    // always succeeds — this is reported alongside it, never instead of it).
    if (terminalLostApptResult && terminalLostApptResult.failures.length) {
      extra.closed_lost_appointment_cancel_failures = terminalLostApptResult.failures;
    }
    res.json({ lead: serializeLead(fullRow, appt), ...extra });
  } catch (e) {
    console.error('[leads] put error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /:id — delete a lead (admin/manager or owner only) ───────────────
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!UUID_RE.test(String(id))) {
      return res.status(400).json({ error: 'invalid_id', message: 'DELETE /:id requires a valid Railway UUID. Use /by-external/:externalRef for legacy identifiers.' });
    }
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    if (scope.readOnly) return res.status(403).json({ error: 'forbidden', message: 'office role is read-only' });

    // Verify lead exists + caller has access
    const leadR = await query('SELECT id, external_ref, owner_id FROM leads WHERE id = $1', [id]);
    if (!leadR.rows[0]) return res.status(404).json({ error: 'not_found' });
    if (scope.ownerFilter && String(leadR.rows[0].owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    // ── Atomic: lead delete + dependency cleanup in ONE transaction ────
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await removeFromReminders(client, leadR.rows[0]);
      await cancelAppointmentsForLeadDelete(client, id);
      await cleanupLeadTextRefs(client, id);
      await client.query('DELETE FROM leads WHERE id = $1', [id]);
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('[leads] delete error:', e.message);
      return res.status(500).json({ error: e.message });
    } finally {
      client.release();
    }
    res.json({ success: true, id });
  } catch (e) {
    console.error('[leads] delete error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /:id — single lead (owner-scoped) ───────────────────────────────────
// Resolves by Railway UUID (id) OR external_ref (legacy Base44 ID).
// Uses safe identifier resolution (leadIdWhere) to avoid PostgreSQL uuid cast
// errors when the route param is a non-UUID legacy external_ref.
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });

    const { whereSql, params: idParams } = leadIdWhere(id, 'l.');
    const { rows } = await query(
      `SELECT l.*, o.display_name AS owner_display_name, o.email AS owner_email
       FROM leads l LEFT JOIN owners o ON o.id = l.owner_id
       WHERE ${whereSql}
       LIMIT 1`,
      idParams
    );
    const lead = rows[0];
    if (!lead) return res.status(404).json({ error: 'not_found' });

    // Owner-scope check for sales_rep
    if (scope.ownerFilter && String(lead.owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    const appt = await fetchActiveAppointment(lead.id);
    res.json({ lead: serializeLead(lead, appt) });
  } catch (e) {
    console.error('[leads] get error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /:id/activities — list activities for a lead ────────────────────────
// Resolves the lead by Railway UUID OR external_ref (safe identifier resolution),
// then queries activities by the canonical Railway UUID.
router.get('/:id/activities', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });

    // Resolve lead by external_ref OR Railway UUID (safe — no uuid cast error)
    const leadRow = await resolveLeadByIdentifier(id);
    if (!leadRow) return res.status(404).json({ error: 'lead_not_found' });
    if (scope.ownerFilter && String(leadRow.owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    const { rows } = await query(
      `SELECT * FROM activities WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 500`,
      [leadRow.id]
    );
    res.json({ items: rows.map(serializeActivity) });
  } catch (e) {
    console.error('[leads] activities list error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /:id/activities — create an activity ──────────────────────────────
// Resolves the lead by Railway UUID OR external_ref (safe identifier resolution),
// then inserts the activity with the canonical Railway UUID as lead_id.
router.post('/:id/activities', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const scope = await resolveOwnerScope(req.user);
    if (scope.denied) return res.status(403).json({ error: 'forbidden' });
    if (scope.readOnly) return res.status(403).json({ error: 'forbidden', message: 'office role is read-only' });

    // Resolve lead by external_ref OR Railway UUID (safe — no uuid cast error)
    const leadRow = await resolveLeadByIdentifier(id);
    if (!leadRow) return res.status(404).json({ error: 'lead_not_found' });
    if (scope.ownerFilter && String(leadRow.owner_id) !== String(scope.ownerFilter)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    const { type, content, author, source = 'manual', metadata, manual_entry } = req.body || {};
    if (!type || !content) return res.status(400).json({ error: 'type and content required' });

    const validTypes = ['note', 'call', 'email', 'meeting', 'task'];
    if (!validTypes.includes(type)) return res.status(400).json({ error: 'invalid activity type' });

    // See lib/leadsExport.js's header: this generic route is not known to
    // be called by the real CRM UI today (the Lead Detail composer uses
    // routes/activities.js's POST / instead), but passes manual_entry
    // through identically for consistency should a future caller use it —
    // defaults to false, same as that route.
    const ins = await query(
      `INSERT INTO activities (lead_id, type, content, author, source, metadata, is_manual_entry)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [leadRow.id, type, content, author || req.user.email || null, source, JSON.stringify(metadata || null), manual_entry === true]
    );

    // ── Notify admins of the new activity (best-effort) ─────────────────
    sendLeadNotification('activity_added', leadRow, [], req.user?.email, type, content);

    res.status(201).json({ activity: serializeActivity(ins.rows[0]) });
  } catch (e) {
    console.error('[leads] activity create error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /by-external/:externalRef/sync-calendar ─────────────────────────────
// Enqueues a Google Calendar sync via the existing native calendarOutbox system.
// This preserves the required behavior: 1hr BEFORE + appointment duration + 1hr AFTER
// (travel/buffer event). Uses deterministic event IDs to prevent duplicates.
// The calendar outbox worker processes the enqueued actions asynchronously.
//
// No Base44. No direct googleCalendarClient calls. Uses the durable outbox pattern.
// Re-sync the lead's CANONICAL appointment to Google Calendar. This never
// moves or creates an appointment (the old version rescheduled the appointment
// to the follow-up date). It bumps the appointment version and re-enqueues
// create_main (+ create_travel for Meetings). Event ids are deterministic per
// appointment+slot, so a re-sync adopts/updates the existing Google event —
// never a duplicate.
router.post('/by-external/:externalRef/sync-calendar', requireAuth, async (req, res) => {
  try {
    const leadRow = await authorizeLeadWrite(req, res);
    if (!leadRow) return;
    const client = await pool.connect();
    let appointment;
    try {
      await client.query('BEGIN');
      const apptRes = await client.query(
        `SELECT * FROM appointments WHERE lead_id = $1 AND status IN ('scheduled', 'confirmed')
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [leadRow.id]
      );
      if (!apptRes.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'no_active_appointment', message: 'This lead has no appointment to sync. Set the appointment first.' });
      }
      const upd = await client.query(
        `UPDATE appointments SET version = version + 1, calendar_sync_status = 'pending',
                calendar_last_error = NULL, updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [apptRes.rows[0].id]
      );
      appointment = upd.rows[0];
      const lead = (await client.query(LEAD_WITH_OWNER_SQL, [leadRow.id])).rows[0];
      const { isPhoneCallAppointment } = require('../lib/booking/appointmentKind');
      await calendarOutbox.enqueueCreate(client, appointment, lead, lead && lead.owner_email, isPhoneCallAppointment(appointment));
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
      throw e;
    } finally {
      client.release();
    }
    res.json({
      success: true,
      appointment_id: appointment.id,
      appointment: serializeAppointment(appointment),
      message: 'Calendar sync re-queued for the current appointment.',
    });
  } catch (e) {
    console.error('[leads] sync-calendar error:', e.message);
    res.status(500).json({ error: 'sync_failed', message: e.message });
  }
});

// ── POST /by-external/:externalRef/sync-contact ─────────────────────────────
// Google Contacts sync via the service account with domain-wide delegation.
//
// Reuses the SAME service account as googleCalendarClient, but requests the
// contacts scope and impersonates the rep's Google Workspace account (sub).
// This does NOT create a new auth architecture — it extends the existing one.
//
// Required: Google Workspace Admin must add the contacts scope to the
// service account's domain-wide delegation. If not configured, returns 501.
router.post('/by-external/:externalRef/sync-contact', requireAuth, async (req, res) => {
  try {
    const { externalRef } = req.params;
    const lead = await resolveLeadByIdentifier(externalRef);
    if (!lead) return res.status(404).json({ error: 'not_found' });
    if (!lead.email && !lead.phone) {
      return res.status(400).json({ error: 'Lead has no email or phone to sync.' });
    }

    // Determine which Google account to impersonate (the rep's account).
    // Falls back to the admin account if no owner email, then to this
    // installation's configured default owner (PRODUCTIZATION PHASE 2).
    const subEmail = lead.owner_email || process.env.ADMIN_EMAIL || (await require('../lib/notificationRecipients').getDefaultOwner()).email;

    try {
      const result = await googleContactsClient.createOrUpdateContact(
        {
          first_name: lead.first_name,
          last_name: lead.last_name,
          email: lead.email,
          phone: lead.phone,
          property_address: lead.property_address,
          city: lead.city,
        },
        subEmail,
        lead.google_contact_resource_name // Pass stored resource_name to avoid redundant searchContacts reads (429 fix)
      );

      // Record sync status. Backward-compatible: if migration 2026-25 has not
      // yet been applied (columns don't exist), the UPDATE fails but the
      // Google contact was still created/updated — only the sync status
      // tracking is unavailable until the migration runs.
      try {
        await query(
          'UPDATE leads SET google_contact_sync_status = $1, google_contact_resource_name = $2, google_contact_sync_error = NULL, google_contact_synced_at = NOW(), updated_at = NOW() WHERE id = $3',
          ['synced', result.resourceName, lead.id]
        );
      } catch (updateErr) {
        console.warn('[leads] sync-contact: google_contact_* columns not yet migrated — sync status not recorded. Run migration 2026-25/2026-38. Contact was still synced:', updateErr.message);
      }

      return res.json({
        success: true,
        resource_name: result.resourceName,
        created: result.created,
        impersonated_account: subEmail,
      });
    } catch (e) {
      if (e.code === 'CONTACTS_SCOPE_NOT_CONFIGURED') {
        // Backward-compatible: same try/catch as the success path.
        try {
          await query(
            'UPDATE leads SET google_contact_sync_status = $1, google_contact_sync_error = $2, updated_at = NOW() WHERE id = $3',
            ['error', 'Contacts scope not configured on service account', lead.id]
          );
        } catch (updateErr) {
          console.warn('[leads] sync-contact: google_contact_* columns not yet migrated — error status not recorded:', updateErr.message);
        }
        return res.status(501).json({
          error: 'contacts_scope_not_configured',
          message: 'Google Contacts sync requires the contacts scope on the service account. Add the contacts scope to domain-wide delegation in Google Workspace Admin Console.',
          impersonated_account: subEmail,
        });
      }
      throw e;
    }
  } catch (e) {
    console.error('[leads] sync-contact error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── REMOVED: Base44 proxy endpoints ──────────────────────────────────────────
// The following Base44 proxy endpoints were REMOVED because they violated the
// architecture requirement (Frontend → Railway → Base44 is NOT acceptable).
//
// REMOVED endpoints:
//   POST /by-external/:externalRef/proxy-qb-status   (called base44Lib.invokeFunction)
//   POST /by-external/:externalRef/proxy-qb-sync      (called base44Lib.invokeFunction)
//   POST /by-external/:externalRef/proxy-signnow      (called base44Lib.invokeFunction)
//   GET  /by-external/:externalRef/submissions        (called base44Lib.filter)
//   GET  /by-external/:externalRef/signnow-documents  (called base44Lib.filter)
//   DELETE /by-external/:externalRef/signnow-documents/:docId (called base44Lib.remove)
//
// These must be replaced with NATIVE implementations:
//   - QB: native Railway endpoints reading from Postgres invoices/qb_invoices_cache
//     + calling Intuit QuickBooks API directly (qbTokenStore credentials)
//   - SignNow: native Railway endpoints calling SignNow API directly
//     (SIGNNOW_CLIENT_ID/SECRET) + signnow_documents table in Postgres
//   - Submissions: native lead_submissions table in Postgres
//
// Until native implementations are built, the frontend components
// (QBStatusPanel, SignNowPanel, SubmissionHistory) will show a
// "pending native migration" state.

module.exports = router;
// Shared with routes/websiteLeads.js (test-lead cleanup uses the same atomic
// delete sequence as DELETE /:id).
module.exports.cleanupLeadTextRefs = cleanupLeadTextRefs;
module.exports.cancelAppointmentsForLeadDelete = cancelAppointmentsForLeadDelete;
// Shared with routes/sms.js — the ONE real DB-level lead ownership filter
// (see CLAUDE.md's "Ownership/authorization" note: reuse one of the three
// existing implementations, never invent a fourth).
module.exports.resolveOwnerScope = resolveOwnerScope;
// Pure, unit-testable in isolation — see test/followUpAppointmentMismatch.test.js.
module.exports.followUpAppointmentMismatch = followUpAppointmentMismatch;
