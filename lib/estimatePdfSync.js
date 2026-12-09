/**
 * estimatePdfSync — the ONE place that fetches an estimate PDF from
 * QuickBooks, persists it to this installation's existing R2/S3 document
 * storage (lib/r2Client.js — the same module routes/leadAttachments.js
 * already uses), and records the result on the handoff_estimates row.
 *
 * Replaces two previously-duplicated, broken code paths (December 2026
 * "stuck Saving PDF..." investigation):
 *
 *   1. server.js's old runQbEstimatePdfSync() stored a bare "proxy link"
 *      (`/estimates/:qbId/pdf`) as pdf_url and never actually persisted
 *      the PDF anywhere — that proxy route (a) required only
 *      requireProxySecret (no lead-ownership check — any authenticated
 *      user could fetch any estimate's PDF by id), (b) re-fetched from
 *      QuickBooks on EVERY single view (wasteful against Intuit's
 *      documented monthly quota — see CLAUDE.md's extensive QB
 *      rate-limit history), and (c) was rendered in the CRM as a plain
 *      `<a href>`, which never attaches the browser's Railway JWT, so
 *      even a "ready" card's link would 401 on click.
 *   2. server.js's /qb/fetch-estimate-pdf (the endpoint the "Save PDF"
 *      button actually calls) fetched the PDF and returned it as base64
 *      in the HTTP response, but NEVER wrote pdf_status/pdf_url at all —
 *      so an estimate whose pdf_status was seeded 'pending' at creation
 *      time (lib/qbSyncTrigger.js, server.js's own estimate-sync insert
 *      paths) stayed 'pending' forever, regardless of how many times a
 *      rep clicked "Save PDF" — the card never leaves "Saving PDF…"
 *      because nothing in the live, mounted code path ever flips that
 *      column away from 'pending'.
 *
 * Every failure branch here ALWAYS writes a terminal pdf_status ('ready'
 * or 'failed') — the one invariant "stuck Saving PDF..." existed to
 * violate. The one exception is a circuit-breaker-open skip (a synthetic,
 * no-network response from lib/qbRateLimitBreaker.js, surfaced as
 * `pdfRes.status === 'circuit_open'`): that is never a genuine PDF-fetch
 * failure, so it is reported as `skipped: true` and the row is left
 * exactly as it was (still eligible for the very next retry, whenever the
 * breaker allows it) — this is the one case callers must NOT treat as "we
 * tried and it failed."
 */
'use strict';

const rda = require('./railwayDataAccess');
const r2Client = require('./r2Client');

function storageKeyFor(qbEstimateId) {
  return `estimates/${qbEstimateId}/estimate.pdf`;
}

/**
 * Fetches one estimate's PDF from QuickBooks and persists it. `qbApiRequest`
 * is injected (server.js's own qbTokens.qbApiRequest, bound to
 * QB_ENVIRONMENT/QB_API_BASE) so this module has no QuickBooks-connection
 * dependency of its own — it reuses the exact same canonical,
 * circuit-breaker-protected call path every other QB data call in this
 * codebase already goes through.
 *
 * Returns one of:
 *   { ok: true, pdf_status: 'ready', pdf_url, storage_key }
 *   { ok: false, pdf_status: 'failed', reason }
 *   { ok: false, skipped: true, reason: 'circuit_open' }  — never a real failure
 */
async function fetchAndStoreEstimatePdf({ estimateRow, qbApiRequest, qbApiBase, qbEnvironment, buildEstimatePdfUrl }) {
  const id = estimateRow.id;
  const qbId = estimateRow.qb_estimate_id;
  if (!qbId) return { ok: false, pdf_status: 'failed', reason: 'no_qb_estimate_id' };

  await rda.update('HandoffEstimate', id, { pdf_status: 'syncing' }).catch(() => {});

  let pdfRes;
  try {
    const result = await qbApiRequest(qbEnvironment,
      (t) => `${qbApiBase}/${t.realm_id}/estimate/${qbId}/pdf?minorversion=65`,
      { headers: { Accept: 'application/pdf' }, raw: true });
    pdfRes = result.res;
  } catch (e) {
    await rda.update('HandoffEstimate', id, { pdf_status: 'failed', pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1 }).catch(() => {});
    return { ok: false, pdf_status: 'failed', reason: e.message };
  }

  if (pdfRes.status === 'circuit_open') {
    // Synthetic, no-network skip — leave the row exactly as it was
    // ('syncing' briefly, but the next tick's own update overwrites it;
    // never burn a retry attempt or mark it failed for a condition that
    // has nothing to do with this specific estimate).
    return { ok: false, skipped: true, reason: 'circuit_open' };
  }

  if (!pdfRes.ok) {
    const errText = await pdfRes.text().catch(() => '');
    await rda.update('HandoffEstimate', id, { pdf_status: 'failed', pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1 });
    return { ok: false, pdf_status: 'failed', reason: `qb_pdf_fetch_failed_${pdfRes.status}: ${String(errText).slice(0, 150)}` };
  }

  const buffer = Buffer.from(await pdfRes.arrayBuffer());
  if (!buffer || buffer.length === 0) {
    await rda.update('HandoffEstimate', id, { pdf_status: 'failed', pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1 });
    return { ok: false, pdf_status: 'failed', reason: 'empty_pdf_response' };
  }

  if (!r2Client.isConfigured()) {
    // Never silently leave the row 'pending'/'syncing' forever — an
    // unconfigured storage backend is a real, actionable, terminal
    // failure for THIS estimate until an operator sets R2/S3 credentials.
    await rda.update('HandoffEstimate', id, { pdf_status: 'failed', pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1 });
    console.error('[estimatePdfSync] R2/S3 not configured — cannot store estimate PDF for qb_estimate_id=' + qbId);
    return { ok: false, pdf_status: 'failed', reason: 'storage_not_configured' };
  }

  const key = storageKeyFor(qbId);
  try {
    await r2Client.uploadBufferAtKey(key, buffer, 'application/pdf', `estimate-${qbId}.pdf`);
  } catch (e) {
    await rda.update('HandoffEstimate', id, { pdf_status: 'failed', pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1 });
    return { ok: false, pdf_status: 'failed', reason: 'storage_upload_failed: ' + e.message };
  }

  // The served, authenticated, lead-scoped CRM route (never a bare proxy
  // link, never requires Handoff/QuickBooks login) — see
  // routes/handoffEstimates.js's GET /:id/pdf.
  const servedUrl = buildEstimatePdfUrl ? buildEstimatePdfUrl(id) : `/api/v1/handoff-estimates/${id}/pdf`;
  await rda.update('HandoffEstimate', id, {
    pdf_storage_key: key,
    pdf_url: servedUrl,
    document_url: servedUrl,
    pdf_status: 'ready',
    pdf_fetched_at: new Date().toISOString(),
    pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1,
  });

  return { ok: true, pdf_status: 'ready', pdf_url: servedUrl, storage_key: key };
}

module.exports = { fetchAndStoreEstimatePdf, storageKeyFor };
