/**
 * railway marketing report client — GET /api/v1/marketing/growth-report
 * (December 2026 Marketing Dashboard).
 *
 * Server-side-only proxy for the Website & Growth reporting API -- this
 * client never talks to ecconstructiongroup.com directly and never
 * handles CRM_REPORT_TOKEN; the backend holds that secret.
 */
import { apiCall } from './client';

export function getGrowthReport({ days = 60 } = {}) {
  return apiCall(`/api/v1/marketing/growth-report?days=${days}`, { method: 'GET' });
}
