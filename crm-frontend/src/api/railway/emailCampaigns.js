/**
 * railway emailCampaigns — Email Campaigns API client (December 2026).
 * Every call here requires the backend's requireCampaignManager gate
 * (admin role + one of the two configured campaign-manager emails) —
 * a 403 from any of these is expected for any other user.
 */
import { apiCall } from './client';

export const listCampaigns = () => apiCall('/api/v1/email-campaigns', { method: 'GET' });
export const getFilterOptions = () => apiCall('/api/v1/email-campaigns/filter-options', { method: 'GET' });
export const getGoogleContactsStatus = () => apiCall('/api/v1/email-campaigns/google-contacts-status', { method: 'GET' });
export const getCampaign = (id) => apiCall(`/api/v1/email-campaigns/${id}`, { method: 'GET' });
export const createCampaign = (body) => apiCall('/api/v1/email-campaigns', { method: 'POST', body });
export const updateCampaign = (id, body) => apiCall(`/api/v1/email-campaigns/${id}`, { method: 'PUT', body });
export const deleteCampaign = (id) => apiCall(`/api/v1/email-campaigns/${id}`, { method: 'DELETE' });
export const duplicateCampaign = (id, body) => apiCall(`/api/v1/email-campaigns/${id}/duplicate`, { method: 'POST', body });
export const rebuildRecipients = (id) => apiCall(`/api/v1/email-campaigns/${id}/rebuild-recipients`, { method: 'POST' });
export const listRecipients = (id) => apiCall(`/api/v1/email-campaigns/${id}/recipients`, { method: 'GET' });
export const getRecipientCounts = (id) => apiCall(`/api/v1/email-campaigns/${id}/recipient-counts`, { method: 'GET' });
export const setRecipientExclusion = (id, recipientId, excluded) =>
  apiCall(`/api/v1/email-campaigns/${id}/recipients/${recipientId}/exclude`, { method: 'PUT', body: { excluded } });
export const previewCampaign = (id) => apiCall(`/api/v1/email-campaigns/${id}/preview`, { method: 'GET' });
export const sendTestEmails = (id, toEmails) => apiCall(`/api/v1/email-campaigns/${id}/test-send`, { method: 'POST', body: { toEmails } });
export const confirmCampaign = (id, body) => apiCall(`/api/v1/email-campaigns/${id}/confirm`, { method: 'POST', body });
export const cancelCampaign = (id) => apiCall(`/api/v1/email-campaigns/${id}/cancel`, { method: 'POST' });

export const listTemplates = () => apiCall('/api/v1/email-campaign-templates', { method: 'GET' });
export const createTemplate = (body) => apiCall('/api/v1/email-campaign-templates', { method: 'POST', body });
export const updateTemplate = (id, body) => apiCall(`/api/v1/email-campaign-templates/${id}`, { method: 'PUT', body });
export const duplicateTemplate = (id, body) => apiCall(`/api/v1/email-campaign-templates/${id}/duplicate`, { method: 'POST', body });
