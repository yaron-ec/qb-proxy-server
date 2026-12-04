/**
 * railway leadsExport — Leads Export API client (CSV download + Google
 * Sheets export).
 *
 *   downloadCsv(filters) -> Blob (text/csv)
 *   exportToSheets(filters) -> { url, row_count } (JSON, via apiCall)
 *
 * downloadCsv mirrors railway/signnow.js#downloadSignedPdf's raw-fetch
 * pattern (not apiCall) since the backend route returns a raw CSV body,
 * not JSON. exportToSheets returns JSON, so it uses the normal apiCall
 * client.
 */
import { apiCall } from './client';
import { RAILWAY_API_URL } from '@/lib/apiConfig';

function buildQuery(filters = {}) {
  const params = new URLSearchParams();
  const { status, source, ownerEmail, projectType, dateFrom, dateTo, region, leadIds } = filters;
  if (status && status !== 'all') params.set('status', status);
  if (source && source !== 'all') params.set('source', source);
  if (ownerEmail && ownerEmail !== 'all') params.set('ownerEmail', ownerEmail);
  if (projectType && projectType !== 'all') params.set('projectType', projectType);
  if (region && region !== 'all') params.set('region', region);
  if (dateFrom) params.set('dateFrom', dateFrom);
  if (dateTo) params.set('dateTo', dateTo);
  if (Array.isArray(leadIds) && leadIds.length) params.set('leadIds', leadIds.join(','));
  return params.toString();
}

export async function downloadCsv(filters = {}) {
  const access = localStorage.getItem('railway_access_token') || '';
  const qs = buildQuery(filters);
  const res = await fetch(`${RAILWAY_API_URL}/api/v1/leads/export${qs ? `?${qs}` : ''}`, {
    headers: { 'Authorization': `Bearer ${access}` },
  });
  if (!res.ok) {
    let message = `Export failed: ${res.status}`;
    try { const body = await res.json(); if (body && body.message) message = body.message; } catch (_e) { /* body wasn't JSON */ }
    throw new Error(message);
  }
  return await res.blob();
}

export function exportToSheets(filters = {}) {
  const body = {};
  const { status, source, ownerEmail, projectType, dateFrom, dateTo, region, leadIds } = filters;
  if (status && status !== 'all') body.status = status;
  if (source && source !== 'all') body.source = source;
  if (ownerEmail && ownerEmail !== 'all') body.ownerEmail = ownerEmail;
  if (projectType && projectType !== 'all') body.projectType = projectType;
  if (region && region !== 'all') body.region = region;
  if (dateFrom) body.dateFrom = dateFrom;
  if (dateTo) body.dateTo = dateTo;
  if (Array.isArray(leadIds) && leadIds.length) body.leadIds = leadIds;
  return apiCall('/api/v1/leads/export/sheets', { method: 'POST', body });
}

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
