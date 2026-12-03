/**
 * railway leads — Lead list/get client (R1A foundation: read-only).
 *
 *   list({ status, source, ownerEmail, search, sort, limit }) -> { items, total }
 *   get(id)                                                   -> { lead }
 *
 * Writes (create/update/duplicate-check) arrive in R1B.
 */

import { apiCall } from './client';

/**
 * Create a new lead (R1B).
 * Accepts: first_name, last_name (required), email, phone, property_address,
 * city, state, zip, project_type, budget_range, start_timeframe, source,
 * referral_name, notes, message, assigned_rep, owner_email, lead_score,
 * is_new_intake_lead, customer_reminders_disabled, photo_urls, record_type,
 * follow_up_date, follow_up_time, follow_up_type, meeting_stage.
 * Returns { lead } on success, throws 409 on duplicate email/phone.
 */
export function create(data) {
  return apiCall('/api/v1/leads', { method: 'POST', body: data });
}

export function list(params = {}) {
  const qs = new URLSearchParams();
  if (params.status && params.status !== 'all') qs.set('status', params.status);
  if (params.source && params.source !== 'all') qs.set('source', params.source);
  if (params.ownerEmail && params.ownerEmail !== 'all') qs.set('owner_email', params.ownerEmail);
  if (params.search) qs.set('search', params.search);
  if (params.sort) qs.set('sort', params.sort);
  if (params.limit) qs.set('limit', String(params.limit));
  const q = qs.toString();
  return apiCall(`/api/v1/leads${q ? `?${q}` : ''}`, { method: 'GET' });
}

export function get(id) {
  return apiCall(`/api/v1/leads/${id}`, { method: 'GET' });
}

/**
 * Get a lead by its external_ref (the Base44 lead ID).
 * Returns 404 if the lead doesn't exist in Railway yet.
 */
export function getByExternal(externalRef) {
  return apiCall(`/api/v1/leads/by-external/${encodeURIComponent(externalRef)}`, { method: 'GET' });
}

/**
 * Upsert + update contact fields by external_ref (Base44 lead ID).
 * Validates email/phone, checks for duplicates on other leads.
 * Returns { lead } on success, throws with status 409 on duplicate conflict.
 */
export function updateByExternal(externalRef, data) {
  return apiCall(`/api/v1/leads/by-external/${encodeURIComponent(externalRef)}`, {
    method: 'PUT',
    body: data,
  });
}

/**
 * Update a lead by Railway ID (full CRM field update).
 * Supports: status, notes, owner_id, assigned_rep, follow_up_*, meeting_stage,
 * project_type, budget_range, start_timeframe, source, referral_name, lead_score,
 * is_new_intake_lead, customer_reminders_disabled, record_type, reviewed_at, message, photo_urls.
 * Returns { lead } on success.
 */
export function update(id, data) {
  return apiCall(`/api/v1/leads/${id}`, { method: 'PUT', body: data });
}

/**
 * Delete a lead by Railway ID.
 * Returns { success, id } on success.
 */
export function remove(id) {
  return apiCall(`/api/v1/leads/${id}`, { method: 'DELETE' });
}

/**
 * Delete a lead by external_ref (Base44 lead ID).
 * Returns { success, external_ref } on success.
 */
export function deleteByExternal(externalRef) {
  return apiCall(`/api/v1/leads/by-external/${encodeURIComponent(externalRef)}`, { method: 'DELETE' });
}

/**
 * Get composite lead detail by external_ref (Base44 lead ID).
 * Returns { lead, activities, deals, contactOwners, projectTypes, leadSources }.
 * Replaces the Base44 getLeadDetail function.
 */
export function getDetailByExternal(externalRef) {
  return apiCall(`/api/v1/leads/by-external/${encodeURIComponent(externalRef)}/detail`, { method: 'GET' });
}

/**
 * Update appointment fields by external_ref (Base44 lead ID).
 * Updates ONLY appointment fields (appointment_date, appointment_time, meeting_stage,
 * follow_up_date, follow_up_time, follow_up_type). Separate from contact update.
 * Returns { lead }.
 */
export function updateAppointmentByExternal(externalRef, data, opts = {}) {
  return apiCall(`/api/v1/leads/by-external/${encodeURIComponent(externalRef)}/appointment`, { method: 'PUT', body: data, signal: opts.signal });
}

/**
 * APPOINTMENT (canonical appointments row) — create / reschedule / cancel.
 *   { appointment_date:'YYYY-MM-DD', appointment_time:'HH:MM',
 *     appointment_type:'Meeting'|'Phone Call', admin_override?, expected_appointment_id? }
 *   { cancel: true }
 * Goes through the booking service on the server (conflict + travel-buffer
 * rules, Google Calendar outbox, reminder projection — one transaction).
 * Returns { lead, appointment, action }. Throws with .status/.data on 4xx/5xx.
 */
export function updateAppointment(id, data, opts = {}) {
  return apiCall(`/api/v1/leads/${encodeURIComponent(id)}/appointment`, { method: 'PUT', body: data, signal: opts.signal });
}

/**
 * FOLLOW-UP / next update (leads.follow_up_*) — independent of the appointment.
 *   { follow_up_date, follow_up_time, follow_up_type, follow_up_notes, follow_up_status }
 * Partial bodies merge onto the stored follow-up; all-null clears it.
 * Never creates, moves or cancels an appointment. Returns { lead, appointment }.
 */
export function updateFollowUp(id, data, opts = {}) {
  return apiCall(`/api/v1/leads/${encodeURIComponent(id)}/follow-up`, { method: 'PUT', body: data, signal: opts.signal });
}

/**
 * SMS consent — a later authorized change from Lead Detail (grant with
 * evidence, or revoke). { confirmed: boolean, evidence_note?: string }.
 * A 409 recipient_opted_out means the number has replied STOP and cannot be
 * re-consented here — that is never silently overridden. Returns { lead, appointment }.
 */
export function updateSmsConsent(id, data, opts = {}) {
  return apiCall(`/api/v1/leads/${encodeURIComponent(id)}/sms-consent`, { method: 'PUT', body: data, signal: opts.signal });
}

/**
 * Promote a lead's dated Meeting/Phone Call Follow-Up to the canonical
 * Appointment (admin/manager only) — for the case where a reschedule was
 * mistakenly entered via Follow-Up instead of the Appointment editor. Any
 * existing active appointment is superseded (kept as history, its Google
 * Calendar events cancelled), a real appointment is created from the
 * Follow-Up's date/time through the normal booking service (conflict
 * checks, travel buffer, calendar outbox, reminders), and the Follow-Up
 * fields are cleared. This is a real, non-reversible booking mutation —
 * only call it once a human has confirmed the Follow-Up genuinely IS the
 * appointment. Returns { lead, appointment, superseded_appointment_id }.
 */
export function promoteFollowUpToAppointment(id, opts = {}) {
  return apiCall(`/api/v1/leads/${encodeURIComponent(id)}/promote-follow-up-to-appointment`, { method: 'POST', signal: opts.signal });
}

/**
 * Trigger Google Calendar sync for a lead via the native Railway calendarOutbox
 * system. Enqueues main + travel events (1hr buffer before/after) processed by
 * the calendar outbox worker. No Base44, no direct Google API calls from the
 * endpoint. Returns { success, appointment_id, message }.
 */
export function syncCalendar(externalRef) {
  return apiCall(`/api/v1/leads/by-external/${encodeURIComponent(externalRef)}/sync-calendar`, { method: 'POST' });
}

/**
 * Trigger Google Contact sync for a lead via the Railway service account.
 * Returns { success, resource_name } on success, or 501 if contacts scope
 * is not configured on the service account. No Base44.
 */
export function syncContact(externalRef) {
  return apiCall(`/api/v1/leads/by-external/${encodeURIComponent(externalRef)}/sync-contact`, { method: 'POST' });
}

/**
 * Closing Reason — db/migrations/2026-90-lead-closing-reasons.sql,
 * lib/leadClosingReasons.js. getClosingReasons returns the full history
 * plus whether the lead's CURRENT closing episode is missing a reason;
 * recordClosingReason records one for that current episode only (the
 * backend refuses this with 400 for a lead that isn't currently closed).
 */
export function getClosingReasons(id) {
  return apiCall(`/api/v1/leads/${id}/closing-reasons`, { method: 'GET' });
}
export function recordClosingReason(id, reason) {
  return apiCall(`/api/v1/leads/${id}/closing-reasons`, { method: 'POST', body: { reason } });
}

// ── REMOVED: Base44 proxy functions ──────────────────────────────────────────
// The following functions were REMOVED because they proxied to Base44 functions
// via Railway, violating the architecture requirement:
//   proxyQBStatus, proxyQBSync, proxySignNow, getSubmissions,
//   getSignNowDocuments, deleteSignNowDocument
//
// These must be replaced with NATIVE Railway implementations:
//   - QB: native endpoints reading from Postgres + calling Intuit API directly
//   - SignNow: native endpoints calling SignNow API directly + Postgres table
//   - Submissions: native lead_submissions table in Postgres
//
// Until native implementations are built, the frontend components
// (QBStatusPanel, SignNowPanel, SubmissionHistory) show a
// "pending native migration" state.