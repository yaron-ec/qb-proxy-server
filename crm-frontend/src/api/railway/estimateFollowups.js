/**
 * railway estimateFollowups — the automated 14-day estimate follow-up email
 * sequence. Lead-scoped calls reuse the backend's own
 * routes/leads.js#resolveOwnerScope ownership filter server-side — never
 * duplicated or trusted here.
 */
import { apiCall } from './client';

// ── Lead-scoped ──────────────────────────────────────────────────────────
export function getState(leadId) {
  return apiCall(`/api/v1/leads/${leadId}/estimate-followup`, { method: 'GET' });
}

export function getPreview(leadId) {
  return apiCall(`/api/v1/leads/${leadId}/estimate-followup/preview`, { method: 'GET' });
}

export function confirmSent(leadId, { handoffEstimateId, sentAt, note, acknowledgeHistorical } = {}) {
  return apiCall(`/api/v1/leads/${leadId}/estimate-followup/confirm-sent`, {
    method: 'POST', body: { handoffEstimateId, sentAt, note, acknowledgeHistorical },
  });
}

export function manualEnroll(leadId, { handoffEstimateId, sentAt, note, acknowledgeHistorical } = {}) {
  return apiCall(`/api/v1/leads/${leadId}/estimate-followup/manual-enroll`, {
    method: 'POST', body: { handoffEstimateId, sentAt, note, acknowledgeHistorical },
  });
}

export function pause(leadId, reason) {
  return apiCall(`/api/v1/leads/${leadId}/estimate-followup/pause`, { method: 'POST', body: { reason } });
}

export function resume(leadId) {
  return apiCall(`/api/v1/leads/${leadId}/estimate-followup/resume`, { method: 'POST', body: {} });
}

export function stop(leadId, reason) {
  return apiCall(`/api/v1/leads/${leadId}/estimate-followup/stop`, { method: 'POST', body: { reason } });
}

// ── Admin/manager-only global oversight ─────────────────────────────────
export function getAdminOverview() {
  return apiCall('/api/v1/estimate-followups/admin/overview', { method: 'GET' });
}

export function getDryRunReport() {
  return apiCall('/api/v1/estimate-followups/admin/dry-run-report', { method: 'GET' });
}

// Historical-estimate protection — the persisted, explicitly-approved
// activation cutoff + max evidence age (see
// lib/estimateFollowupActivationCutoff.js). GET is admin/manager; PUT
// (setting a new cutoff) is admin-only.
export function getActivationCutoff() {
  return apiCall('/api/v1/estimate-followups/admin/activation-cutoff', { method: 'GET' });
}

export function setActivationCutoff({ cutoffDate, cutoffTime, maxAgeDays } = {}) {
  return apiCall('/api/v1/estimate-followups/admin/activation-cutoff', {
    method: 'PUT', body: { cutoffDate, cutoffTime, maxAgeDays },
  });
}

export function getAutomationStatus() {
  return apiCall('/api/v1/estimate-followups/admin/automation-status', { method: 'GET' });
}

// The write counterpart to getAutomationStatus's sendingConfig -- admin
// only. Pass only the flag(s) to change; an omitted flag keeps its
// current value (never silently reset). This is the shared, DB-backed
// source of truth both Railway services read -- setting it here is the
// ONLY way to actually change ESTIMATE_FOLLOWUP_DRY_RUN /
// ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED / ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED
// once this row exists; the Railway env vars of the same name become
// inert the moment it does.
export function setRuntimeFlags({ dryRun, replyDetectionEnabled, replyNotificationsEnabled } = {}) {
  return apiCall('/api/v1/estimate-followups/admin/runtime-flags', {
    method: 'PUT', body: { dryRun, replyDetectionEnabled, replyNotificationsEnabled },
  });
}

export function getAmbiguousReplies() {
  return apiCall('/api/v1/estimate-followups/admin/ambiguous-replies', { method: 'GET' });
}

export function resolveAmbiguousReply(id) {
  return apiCall(`/api/v1/estimate-followups/admin/ambiguous-replies/${id}/resolve`, { method: 'POST', body: {} });
}

// Automatic post-appointment QuickBooks estimate sync — admin monitoring
// for failed/overdue jobs (see lib/postAppointmentEstimateSync.js).
export function getPostAppointmentSyncStatus() {
  return apiCall('/api/v1/estimate-followups/admin/post-appointment-sync-status', { method: 'GET' });
}

export function listTemplates() {
  return apiCall('/api/v1/estimate-followups/templates', { method: 'GET' });
}

export function getTemplateHistory(templateKey) {
  return apiCall(`/api/v1/estimate-followups/templates/${templateKey}/history`, { method: 'GET' });
}

export function saveTemplate(templateKey, { subject, bodyHtml } = {}) {
  return apiCall(`/api/v1/estimate-followups/templates/${templateKey}`, {
    method: 'PUT', body: { subject, bodyHtml },
  });
}
