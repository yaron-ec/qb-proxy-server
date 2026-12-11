/**
 * estimatePdfSync — the ONE place that builds an estimate's PDF and
 * persists it to this installation's existing R2/S3 document storage
 * (lib/r2Client.js — the same module routes/leadAttachments.js already
 * uses), recording the result on the handoff_estimates row.
 *
 * December 2026 follow-up ("the document is still the standard
 * QuickBooks-generated estimate PDF — I want our CRM to generate its own
 * professionally branded EC Construction Group estimate PDF"): this no
 * longer fetches QuickBooks' own pre-rendered PDF at all. It fetches the
 * Estimate's raw JSON (a single, cheaper, read-only GET through the same
 * canonical qbApiRequest path — QuickBooks remains the one accounting data
 * source; no write path, template, credential, or sync logic is touched)
 * and renders this installation's OWN branded PDF from that real data via
 * lib/brandedEstimatePdf.js. Every financial/contractual figure on the
 * rendered document comes directly from QuickBooks' own Estimate object;
 * only the branding (logo, navy/gold palette, company name, CSLB number,
 * contact info) is this installation's own configuration, never
 * per-estimate data. See lib/brandedEstimatePdf.js's own header for the
 * full design rationale.
 *
 * Replaces two previously-duplicated, broken code paths (the original
 * December 2026 "stuck Saving PDF..." investigation, before the branded
 * rendering above existed):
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
 * no-network response from lib/qbRateLimitBreaker.js, surfaced by
 * lib/brandedEstimatePdf.js#fetchFullQbEstimate as `{ skipped: true }`):
 * that is never a genuine failure, so it is reported as `skipped: true`
 * and the row is left exactly as it was (still eligible for the very next
 * retry, whenever the breaker allows it) — this is the one case callers
 * must NOT treat as "we tried and it failed."
 */
'use strict';

const rda = require('./railwayDataAccess');
const r2Client = require('./r2Client');
const brandedEstimatePdf = require('./brandedEstimatePdf');
const companyConfig = require('./companyConfig');

function storageKeyFor(qbEstimateId) {
  return `estimates/${qbEstimateId}/estimate.pdf`;
}

/**
 * Fetches one estimate's real data from QuickBooks, renders this
 * installation's own branded PDF from it, and persists the result.
 * `qbApiRequest` is injected (server.js's own qbTokens.qbApiRequest, bound
 * to QB_ENVIRONMENT/QB_API_BASE) so this module has no QuickBooks-
 * connection dependency of its own — it reuses the exact same canonical,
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

  const fetchResult = await brandedEstimatePdf.fetchFullQbEstimate({
    qbEstimateId: qbId, qbApiRequest, qbApiBase, qbEnvironment,
  });
  if (fetchResult.skipped) {
    // Synthetic, no-network skip — leave the row exactly as it was
    // ('syncing' briefly, but the next tick's own update overwrites it;
    // never burn a retry attempt or mark it failed for a condition that
    // has nothing to do with this specific estimate).
    return { ok: false, skipped: true, reason: fetchResult.reason };
  }
  if (!fetchResult.ok) {
    await rda.update('HandoffEstimate', id, { pdf_status: 'failed', pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1 });
    return { ok: false, pdf_status: 'failed', reason: fetchResult.reason };
  }

  let buffer;
  let config;
  try {
    const detail = brandedEstimatePdf.extractEstimateDetail(fetchResult.estimate);
    config = await companyConfig.getCompanyConfig();
    const branding = {
      companyName: config.company_name || config.legal_name || 'EC Construction Group',
      licenseNumber: config.contractor_license_number || null,
      phone: config.company_phone || null,
      email: config.company_email || null,
      website: config.company_website || null,
    };
    const logoBuffer = await brandedEstimatePdf.fetchLogoBuffer();
    buffer = await brandedEstimatePdf.renderBrandedEstimatePdf(detail, branding, logoBuffer);
  } catch (e) {
    await rda.update('HandoffEstimate', id, { pdf_status: 'failed', pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1 });
    return { ok: false, pdf_status: 'failed', reason: 'pdf_render_failed: ' + e.message };
  }

  if (!buffer || buffer.length === 0) {
    await rda.update('HandoffEstimate', id, { pdf_status: 'failed', pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1 });
    return { ok: false, pdf_status: 'failed', reason: 'empty_pdf_rendered' };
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
  const professionalFileName = brandedEstimatePdf.buildPdfFilename({
    companyName: (config && (config.company_name || config.legal_name)) || undefined,
    customerName: estimateRow.customer_name,
    estimateNumber: estimateRow.qb_estimate_number,
  });
  try {
    await r2Client.uploadBufferAtKey(key, buffer, 'application/pdf', professionalFileName);
  } catch (e) {
    await rda.update('HandoffEstimate', id, { pdf_status: 'failed', pdf_retry_count: (estimateRow.pdf_retry_count || 0) + 1 });
    return { ok: false, pdf_status: 'failed', reason: 'storage_upload_failed: ' + e.message };
  }

  // Archive the ORIGINAL, unmodified QuickBooks PDF separately — once per
  // estimate, never overwritten by any later branded regeneration (a
  // row that already has pdf_original_storage_key keeps it exactly as
  // first captured). Deliberately best-effort and never blocks the
  // branded PDF's own success: the branded document is this feature's
  // primary deliverable, and losing a moment's worth of archival on a
  // transient failure here is not a reason to report "Saving PDF..."
  // forever for an estimate whose branded PDF genuinely saved correctly —
  // a future tick (any retry of this same row) will attempt the archive
  // again as long as pdf_original_storage_key is still unset.
  const originalFields = {};
  if (!estimateRow.pdf_original_storage_key) {
    try {
      const originalResult = await brandedEstimatePdf.fetchOriginalQbPdfBuffer({
        qbEstimateId: qbId, qbApiRequest, qbApiBase, qbEnvironment,
      });
      if (originalResult.ok && originalResult.buffer && originalResult.buffer.length > 0) {
        const originalKey = brandedEstimatePdf.originalStorageKeyFor(qbId);
        const originalFileName = professionalFileName.replace(/\.pdf$/, '-original.pdf');
        await r2Client.uploadBufferAtKey(originalKey, originalResult.buffer, 'application/pdf', originalFileName);
        originalFields.pdf_original_storage_key = originalKey;
        originalFields.pdf_original_fetched_at = new Date().toISOString();
      } else if (!originalResult.skipped) {
        console.warn(`[estimatePdfSync] original PDF archive failed for qb_estimate_id=${qbId}: ${originalResult.reason}`);
      }
    } catch (e) {
      console.warn(`[estimatePdfSync] original PDF archive threw for qb_estimate_id=${qbId}: ${e.message}`);
    }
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
    pdf_rendering_version: brandedEstimatePdf.BRANDED_PDF_VERSION,
    ...originalFields,
  });

  return { ok: true, pdf_status: 'ready', pdf_url: servedUrl, storage_key: key };
}

module.exports = { fetchAndStoreEstimatePdf, storageKeyFor };
