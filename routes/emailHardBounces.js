/* eslint-disable no-undef */
/**
 * GET /api/v1/email-hard-bounces — admin/manager-only visibility into the
 * universal email-suppression list (lib/emailSuppression.js).
 * POST /api/v1/email-hard-bounces/:id/resolve — admin-only action that
 * lifts a suppression once an administrator has corrected and validated
 * the address. Does not send or re-enroll anything — it only clears the
 * block so a future, genuinely new send can go through again.
 *
 * Also exposes POST /api/v1/leads/:id/email-suppression/resolve, a
 * per-lead convenience that resolves by the lead's own current email
 * value (so the admin doesn't need to look up the bounce record's id from
 * the Lead Detail page).
 */
'use strict';

const express = require('express');
const { requireAuth, requireRole, requireAdmin } = require('../lib/rbac');
const db = require('../db/client');
const emailSuppression = require('../lib/emailSuppression');

const router = express.Router();

router.get('/email-hard-bounces', requireAuth, requireRole('admin', 'manager'), async (req, res) => {
  try {
    const status = req.query.status === 'resolved' ? 'resolved' : 'active';
    const rows = await emailSuppression.listSuppressions({ status });
    res.json({ items: rows, count: rows.length });
  } catch (e) {
    console.error('[email-hard-bounces] list error:', e.message);
    res.status(500).json({ error: 'list_failed', message: e.message });
  }
});

router.post('/email-hard-bounces/:id/resolve', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT email FROM email_hard_bounces WHERE id = $1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    const result = await emailSuppression.resolveSuppression({
      email: rows[0].email,
      resolvedBy: req.user.email,
      note: (req.body && req.body.note) || null,
    });
    if (!result) return res.status(409).json({ error: 'not_active', message: 'This address is not currently suppressed.' });
    res.json({ ok: true, record: result });
  } catch (e) {
    console.error('[email-hard-bounces] resolve error:', e.message);
    res.status(500).json({ error: 'resolve_failed', message: e.message });
  }
});

router.post('/leads/:id/email-suppression/resolve', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT email FROM leads WHERE id = $1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'lead_not_found' });
    if (!rows[0].email) return res.status(400).json({ error: 'no_email_on_lead' });
    const result = await emailSuppression.resolveSuppression({
      email: rows[0].email,
      resolvedBy: req.user.email,
      note: (req.body && req.body.note) || null,
    });
    if (!result) {
      // Not currently suppressed under the record system — still clear the
      // lead's own display flag in case it's stale (e.g. the email was
      // already corrected directly without going through this endpoint).
      await db.query(
        `UPDATE leads SET email_invalid = false, email_invalid_reason = NULL, email_invalid_detail = NULL WHERE id = $1`,
        [req.params.id]
      );
      return res.json({ ok: true, record: null, note: 'not_actively_suppressed' });
    }
    res.json({ ok: true, record: result });
  } catch (e) {
    console.error('[email-hard-bounces] lead resolve error:', e.message);
    res.status(500).json({ error: 'resolve_failed', message: e.message });
  }
});

module.exports = router;
