/**
 * railway email-hard-bounces — admin-only resolve action for the universal
 * email hard-bounce suppression (lib/emailSuppression.js).
 */
import { apiCall } from './client';

export function resolveLeadEmailSuppression(leadId, note) {
  return apiCall(`/api/v1/leads/${leadId}/email-suppression/resolve`, {
    method: 'POST',
    body: { note: note || undefined },
  });
}
