/* eslint-disable no-undef */
/**
 * /api/v1/invoices — Railway CRM Invoices API.
 *
 *   GET    /api/v1/invoices            list invoices (filtered by lead_id, deal_id, status)
 *   GET    /api/v1/invoices/:id         single invoice
 *   POST   /api/v1/invoices            create an invoice
 *   PUT    /api/v1/invoices/:id         update an invoice
 *   DELETE /api/v1/invoices/:id         delete an invoice
 *
 * Auth: Railway JWT (requireAuth). Admin: all. manager/sales_rep: own
 * leads/deals only. office: denied — see checkInvoiceAccess below.
 */
'use strict';

const express = require('express');
const { requireAuth } = require('../lib/rbac');
const { query } = require('../db/client');
const { UUID_RE } = require('../lib/leadResolver');
const { checkLeadScope, checkDealScope } = require('../lib/recordAccess');
const { logAndRespondUnexpectedError } = require('../lib/httpErrors');

const router = express.Router();

// An invoice may carry both lead_id and deal_id, or just lead_id. Resolve
// ownership via lead_id when present (the more common case), falling back
// to deal_id — mirrors routes/tasks.js#checkTaskAccess. An invoice with
// neither is only visible to admin (no ownership signal to check a
// manager/sales_rep against — fail closed, not open).
//
// December 2026 ownership-policy correction: manager previously short-
// circuited to { allowed: true } here, unconditionally — the SAME gap as
// routes/tasks.js#checkTaskAccess, granting a manager unrestricted access
// to every invoice regardless of lead/deal ownership. Removed; manager now
// falls through to the SAME checkLeadScope/checkDealScope check as
// sales_rep, which already correctly scopes manager (lib/recordAccess.js,
// lib/dealModel.js).
async function checkInvoiceAccess(user, invoice, { allowReadOnly = true } = {}) {
  const role = String((user && user.role) || '').toLowerCase();
  if (role === 'admin') return { allowed: true };
  if (invoice.lead_id) {
    const r = await checkLeadScope(user, invoice.lead_id);
    if (r.allowed && r.readOnly && !allowReadOnly) return { allowed: false, reason: 'read_only_role' };
    return r;
  }
  if (invoice.deal_id) return checkDealScope(user, invoice.deal_id);
  return { allowed: false, reason: 'unscoped_invoice' };
}

function serializeInvoice(row) {
  if (!row) return null;
  return {
    id: row.id,
    external_ref: row.external_ref,
    lead_id: row.lead_id,
    deal_id: row.deal_id,
    invoice_number: row.invoice_number,
    amount: row.amount,
    description: row.description,
    payment_stage: row.payment_stage,
    due_date: row.due_date,
    status: row.status,
    qb_invoice_id: row.qb_invoice_id,
    qb_invoice_number: row.qb_invoice_number,
    qb_status: row.qb_status,
    qb_invoice_url: row.qb_invoice_url,
    qb_pdf_url: row.qb_pdf_url,
    qb_pdf_status: row.qb_pdf_status,
    payment_received: row.payment_received,
    payment_status: row.payment_status,
    payment_method: row.payment_method,
    payment_date: row.payment_date,
    notes: row.notes,
    synced_to_qb: row.synced_to_qb,
    email_sent_date: row.email_sent_date,
    email_delivery_status: row.email_delivery_status,
    created_date: row.created_at,
    updated_date: row.updated_at,
  };
}

// ── GET / — list invoices ───────────────────────────────────────────────────
router.get('/', requireAuth, async (req, res) => {
  try {
    const { lead_id, deal_id, status, limit: limitStr } = req.query;
    // P0 DATA ISOLATION: at least one scope (lead_id or deal_id) is REQUIRED.
    if (!lead_id && !deal_id) return res.json({ items: [], total: 0 });
    const limit = Math.min(parseInt(limitStr || '500', 10), 2000);

    const where = [];
    const params = [];
    let p = 1;

    if (lead_id) {
      if (!UUID_RE.test(String(lead_id))) return res.json({ items: [], total: 0 });
      where.push(`lead_id = $${p}`); params.push(lead_id); p++;
    }
    if (deal_id) {
      if (!UUID_RE.test(String(deal_id))) return res.json({ items: [], total: 0 });
      where.push(`deal_id = $${p}`); params.push(deal_id); p++;
    }
    // Beyond the P0 scope requirement above (a known, tracked gap per
    // CLAUDE.md), verify ownership of the supplied scope.
    if (lead_id) {
      const access = await checkLeadScope(req.user, lead_id);
      if (!access.allowed) return res.json({ items: [], total: 0 });
    } else if (deal_id) {
      const access = await checkDealScope(req.user, deal_id);
      if (!access.allowed) return res.json({ items: [], total: 0 });
    }
    if (status && status !== 'all') { where.push(`status = $${p}`); params.push(status); p++; }

    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await query(`SELECT * FROM invoices ${whereClause} ORDER BY created_at DESC LIMIT $${p}`, [...params, limit]);
    res.json({ items: rows.map(serializeInvoice), total: rows.length });
  } catch (e) {
    logAndRespondUnexpectedError(e, res, 'invoices:list');
  }
});

// ── POST / — create an invoice ──────────────────────────────────────────────
router.post('/', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.lead_id) return res.status(400).json({ error: 'lead_id required' });
    if (b.amount == null) return res.status(400).json({ error: 'amount required' });

    // A sales_rep must not be able to create an invoice against another
    // rep's lead merely by knowing its id.
    const access = await checkLeadScope(req.user, b.lead_id);
    if (!access.allowed || access.readOnly) return res.status(403).json({ error: 'forbidden' });

    const { rows } = await query(
      `INSERT INTO invoices (lead_id, deal_id, invoice_number, amount, description, payment_stage, due_date, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [b.lead_id, b.deal_id || null, b.invoice_number || null, b.amount, b.description || null,
       b.payment_stage || 'custom', b.due_date || null, b.status || 'draft', b.notes || null]
    );
    res.status(201).json({ invoice: serializeInvoice(rows[0]) });
  } catch (e) {
    logAndRespondUnexpectedError(e, res, 'invoices:create');
  }
});

// ── GET /:id — single invoice ────────────────────────────────────────────────
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM invoices WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    const access = await checkInvoiceAccess(req.user, rows[0]);
    if (!access.allowed) return res.status(403).json({ error: 'forbidden' });
    res.json({ invoice: serializeInvoice(rows[0]) });
  } catch (e) {
    logAndRespondUnexpectedError(e, res, 'invoices:get');
  }
});

// ── PUT /:id — update an invoice ─────────────────────────────────────────────
const INVOICE_FIELDS = [
  'lead_id', 'deal_id', 'invoice_number', 'amount', 'description', 'payment_stage',
  'due_date', 'status', 'qb_invoice_id', 'qb_invoice_number', 'qb_status',
  'qb_invoice_url', 'qb_pdf_url', 'qb_pdf_status', 'payment_received', 'payment_status',
  'payment_method', 'payment_date', 'notes', 'synced_to_qb', 'qb_sync_error',
  'email_sent_date', 'email_delivery_status', 'email_error', 'email_resend_count',
];

router.put('/:id', requireAuth, async (req, res) => {
  try {
    const existing = await query('SELECT id, lead_id, deal_id FROM invoices WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'not_found' });
    const access = await checkInvoiceAccess(req.user, existing.rows[0], { allowReadOnly: false });
    if (!access.allowed) return res.status(403).json({ error: 'forbidden' });

    const updates = [];
    const params = [];
    let p = 1;

    for (const col of INVOICE_FIELDS) {
      if (req.body[col] !== undefined) {
        params.push(req.body[col]);
        updates.push(`${col} = $${p}`);
        p++;
      }
    }
    if (updates.length === 0) return res.status(400).json({ error: 'no fields to update' });
    updates.push('updated_at = NOW()');

    params.push(req.params.id);
    const { rows } = await query(`UPDATE invoices SET ${updates.join(', ')} WHERE id = $${p} RETURNING *`, params);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    res.json({ invoice: serializeInvoice(rows[0]) });
  } catch (e) {
    logAndRespondUnexpectedError(e, res, 'invoices:update');
  }
});

// ── DELETE /:id — delete an invoice ──────────────────────────────────────────
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const existing = await query('SELECT id, lead_id, deal_id FROM invoices WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'not_found' });
    const access = await checkInvoiceAccess(req.user, existing.rows[0], { allowReadOnly: false });
    if (!access.allowed) return res.status(403).json({ error: 'forbidden' });

    await query('DELETE FROM invoices WHERE id = $1', [req.params.id]);
    res.json({ success: true, id: req.params.id });
  } catch (e) {
    logAndRespondUnexpectedError(e, res, 'invoices:delete');
  }
});

module.exports = router;