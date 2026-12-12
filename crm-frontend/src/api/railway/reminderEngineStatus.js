/**
 * railway reminder engine status — admin-only. Reads real operational
 * status for the appointment reminder engine and triggers a safe,
 * forced-dry-run diagnostic check. Never calls the worker-secret-gated
 * cron endpoint, and the worker secret itself never reaches this file —
 * that stays entirely server-side.
 */
import { apiCall } from './client';

export function getReminderEngineStatus() {
  return apiCall('/api/v1/reminder-engine-status', { method: 'GET' });
}

export function runReminderEngineCheck() {
  return apiCall('/api/v1/reminder-engine-status/check', { method: 'POST' });
}
