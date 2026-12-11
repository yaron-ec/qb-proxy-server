/* eslint-disable no-undef */
/**
 * /api/v1/handoff-estimates — Railway CRM Handoff Estimates API.
 *
 *   GET    /               list (filtered by lead_id, match_status, qb_estimate_id)
 *   GET    /:id            single
 *   POST   /               create (customer_name required)
 *   PUT    /:id            update
 *   DELETE /:id            delete (admin only)
 *
 * Auth: Railway JWT (requireAuth).
 */
'use strict';

const express = require('express');
const { requireAuth, requireRole } = require('../lib/rbac');
const { query } = require('../db/client');
const { UUID_RE } = require('../lib/leadResolver');
const { requireModuleEnabled } = require('../lib/moduleGate');

const router = express.Router();
router.use(requireAuth);
// PRODUCTIZATION PHASE 2: gated on enabled_modules.handoff — a company not
// using Handoff gets a clean 404, never a missing-HANDOFF_API_KEY error.
router.use(requireModuleEnabled('handoff'));

function serializeEstimate(row) {
  if (!row) return null;
  return {
    id: row.id,
    external_ref: row.external_ref,
    handoff_estimate_id: row.handoff_estimate_id,
    handoff_estimate_number: row.handoff_estimate_number,
    qb_estimate_id: row.qb_estimate_id,
    qb_estimate_number: row.qb_estimate_number,
    lead_id: row.lead_id,
    customer_name: row.customer_name,
    customer_phone: row.customer_phone,
    customer_email: row.customer_email,
    estimate_amount: Number(row.estimate_amount) || 0,
    estimate_status: row.estimate_status,
    estimate_date: row.estimate_date,
    document_url: row.document_url,
    document_title: row.document_title,
    pdf_url: row.pdf_url,
    pdf_status: row.pdf_status,
    // December 2026 "PDF badge shows ready but View PDF returns
    // pdf_not_ready" fix: a row can have pdf_status='ready' from the OLD,
    // pre-R2-storage code path (a bare proxy link, never actually
    // persisted anywhere) with no pdf_storage_key — GET /:id/pdf already
    // correctly 409s for that shape, but the frontend's badge/button logic
    // only ever checked pdf_status/pdf_url, which this legacy shape still
    // has. pdf_available is the ONE flag the frontend should trust: true
    // only when the PDF is genuinely stored and servable right now.
    pdf_available: row.pdf_status === 'ready' && !!row.pdf_storage_key,
    pdf_retry_count: row.pdf_retry_count || 0,
    pdf_fetched_at: row.pdf_fetched_at,
    qb_app_url: row.qb_app_url,
    last_synced_at: row.last_synced_at,
    source: row.source,
    sync_source: row.sync_source,
    match_status: row.match_status,
    match_method: row.match_method,
    raw_payload: row.raw_payload,
    created_date: row.created_at,
    updated_date: row.updated_at,
  };
}

const FIELDS = [
  'handoff_estimate_id', 'handoff_estimate_number', 'qb_estimate_id', 'qb_estimate_number',
  'lead_id', 'customer_name', 'customer_phone', 'customer_email', 'estimate_amount',
  'estimate_status', 'estimate_date', 'document_url', 'document_title', 'pdf_url',
  'pdf_status', 'pdf_retry_count', 'pdf_fetched_at', 'qb_app_url', 'last_synced_at',
  'source', 'sync_source', 'match_status', 'match_method', 'raw_payload',
];

router.get('/', async (req, res) => {
  try {
    const { lead_id, match_status, qb_estimate_id, limit: limitStr } = req.query;
    // P0 DATA ISOLATION: lead_id is REQUIRED. Without it, the query would
    // return ALL handoff_estimates across ALL customers — a cross-customer
    // data leak. Never allow an unfiltered query.
    if (!lead_id) return res.json({ items: [], total: 0 });
    if (!UUID_RE.test(String(lead_id))) return res.json({ items: [], total: 0 });
    const limit = Math.min(parseInt(limitStr || '500', 10), 2000);
    const where = [`lead_id = $1`];
    const params = [lead_id];
    let p = 2;
    if (match_status && match_status !== 'all') { where.push(`match_status = $${p}`); params.push(match_status); p++; }
    if (qb_estimate_id) { where.push(`qb_estimate_id = $${p}`); params.push(qb_estimate_id); p++; }
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await query(`SELECT * FROM handoff_estimates ${whereClause} ORDER BY created_at DESC LIMIT $${p}`, [...params, limit]);
    res.json({ items: rows.map(serializeEstimate), total: rows.length });
  } catch (e) {
    console.error('[handoff-estimates] list error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.customer_name) return res.status(400).json({ error: 'customer_name required' });

    const cols = [];
    const vals = [];
    for (const f of FIELDS) {
      if (body[f] !== undefined) { cols.push(f); vals.push(body[f]); }
    }
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
    const { rows } = await query(`INSERT INTO handoff_estimates (${cols.join(', ')}) VALUES (${placeholders}) RETURNING *`, vals);
    res.status(201).json({ estimate: serializeEstimate(rows[0]) });
  } catch (e) {
    console.error('[handoff-estimates] create error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM handoff_estimates WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    res.json({ estimate: serializeEstimate(rows[0]) });
  } catch (e) {
    console.error('[handoff-estimates] get error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /:id/pdf?disposition=inline|attachment — the ONE CRM-authenticated
// route that serves an estimate's PDF (December 2026 "stuck Saving
// PDF..." fix). Returns a short-lived signed R2/S3 URL for the frontend
// to open/download directly — never a redirect, so the frontend's own
// authenticated apiCall() is what reaches this route (a bare <a href>
// here would carry no Railway JWT and 401, the exact bug this replaces).
// Never requires a Handoff or QuickBooks login — the signed URL itself
// carries its own short-lived auth (10 minutes, lib/r2Client.js).
router.get('/:id/pdf', async (req, res) => {
  try {
    const { rows } = await query(
      'SELECT id, pdf_status, pdf_storage_key, qb_estimate_id, customer_name, qb_estimate_number FROM handoff_estimates WHERE id = $1',
      [req.params.id]
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'not_found' });
    if (row.pdf_status !== 'ready' || !row.pdf_storage_key) {
      return res.status(409).json({
        error: 'pdf_not_ready',
        pdf_status: row.pdf_status || 'pending',
        message: row.pdf_status === 'failed'
          ? 'Saving this PDF failed — use Retry PDF to try again.'
          : 'This PDF is still being saved — it will be available shortly.',
      });
    }
    const disposition = req.query.disposition === 'attachment' ? 'attachment' : 'inline';
    const r2Client = require('../lib/r2Client');
    if (!r2Client.isConfigured()) {
      return res.status(503).json({ error: 'storage_not_configured', message: 'Document storage is not configured for this installation.' });
    }
    // Professional, human-readable filename instead of the generic
    // "estimate.pdf" every download previously presented (the storage
    // key's own deterministic, per-estimate path has no customer-facing
    // name in it) — e.g. "EC-Construction-Group-Deena-Novak-
    // HNDF-EST-10441.pdf". Best-effort: a failure here degrades to the
    // pre-existing key-derived filename, never blocks View/Download.
    let fileName;
    try {
      const companyConfig = require('../lib/companyConfig');
      const brandedEstimatePdf = require('../lib/brandedEstimatePdf');
      const config = await companyConfig.getCompanyConfig();
      fileName = brandedEstimatePdf.buildPdfFilename({
        companyName: config?.company_name || config?.legal_name,
        customerName: row.customer_name,
        estimateNumber: row.qb_estimate_number,
      });
    } catch (e) {
      console.warn('[handoff-estimates] professional filename build failed (non-fatal):', e.message);
    }
    const url = await r2Client.getSignedDownloadUrl(row.pdf_storage_key, disposition, fileName);
    res.json({ url });
  } catch (e) {
    console.error('[handoff-estimates] pdf error:', e.message);
    res.status(500).json({ error: 'unexpected_error' });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const updates = [];
    const params = [];
    let p = 1;
    for (const f of FIELDS) {
      if (req.body[f] !== undefined) { params.push(req.body[f]); updates.push(`${f} = $${p}`); p++; }
    }
    if (updates.length === 0) return res.status(400).json({ error: 'no fields to update' });
    updates.push('updated_at = NOW()');
    params.push(req.params.id);
    const { rows } = await query(`UPDATE handoff_estimates SET ${updates.join(', ')} WHERE id = $${p} RETURNING *`, params);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    res.json({ estimate: serializeEstimate(rows[0]) });
  } catch (e) {
    console.error('[handoff-estimates] update error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

router.delete('/:id', requireRole('admin'), async (req, res) => {
  try {
    await query('DELETE FROM handoff_estimates WHERE id = $1', [req.params.id]);
    res.json({ success: true, id: req.params.id });
  } catch (e) {
    console.error('[handoff-estimates] delete error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;