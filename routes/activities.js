/* eslint-disable no-undef */
/**
 * /api/v1/activities — Railway CRM Activities API.
 *
 *   GET    /api/v1/activities               list (filtered by lead_id, type, source)
 *   GET    /api/v1/activities/:id            single activity
 *   POST   /api/v1/activities               create
 *   PUT    /api/v1/activities/:id            update
 *   DELETE /api/v1/activities/:id            delete
 *
 * Auth: Railway JWT (requireAuth). Owner-scoped via lead_id.
 */
'use strict';

const express = require('express');
const { requireAuth } = require('../lib/rbac');
const { query } = require('../db/client');
const { UUID_RE } = require('../lib/leadResolver');
const { notifyCrmActivity } = require('../lib/crmActivityNotifier');
const { checkLeadScope } = require('../lib/recordAccess');

const router = express.Router();

function serializeActivity(row) {
  if (!row) return null;
  return {
    id: row.id,
    external_ref: row.external_ref,
    lead_id: row.lead_id,
    type: row.type,
    content: row.content,
    author: row.author,
    source: row.source,
    is_manual_entry: !!row.is_manual_entry,
    metadata: row.metadata || {},
    timestamp: row.created_at,
    created_date: row.created_at,
    updated_date: row.updated_at,
  };
}

// ── GET / — list activities ──────────────────────────────────────────────────
router.get('/', requireAuth, async (req, res) => {
  try {
    const { lead_id, type, source, sort = '-created_date', limit: limitStr } = req.query;
    // P0 DATA ISOLATION: lead_id is REQUIRED. Never return all activities across leads.
    if (!lead_id) return res.json({ items: [], total: 0 });
    if (!UUID_RE.test(String(lead_id))) return res.json({ items: [], total: 0 });
    // Beyond the P0 scope requirement above (a known, tracked gap per
    // CLAUDE.md — presence of a scope was checked but not ownership of it),
    // verify the caller actually owns the referenced lead: a sales_rep must
    // not see another rep's activities merely by supplying a valid lead_id.
    const access = await checkLeadScope(req.user, lead_id);
    if (!access.allowed) return res.json({ items: [], total: 0 });
    const limit = Math.min(parseInt(limitStr || '500', 10), 2000);

    const where = [`lead_id = $1`];
    const params = [lead_id];
    let p = 2;

    if (type && type !== 'all') { where.push(`type = $${p}`); params.push(type); p++; }
    if (source && source !== 'all') { where.push(`source = $${p}`); params.push(source); p++; }

    const whereClause = `WHERE ${where.join(' AND ')}`;
    const { rows } = await query(`SELECT * FROM activities ${whereClause} ORDER BY created_at DESC LIMIT $${p}`, [...params, limit]);
    res.json({ items: rows.map(serializeActivity), total: rows.length });
  } catch (e) {
    console.error('[activities] list error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST / — create ──────────────────────────────────────────────────────────
router.post('/', requireAuth, async (req, res) => {
  try {
    const { lead_id, type, content, author, source = 'manual', metadata, manual_entry } = req.body || {};
    if (!lead_id) return res.status(400).json({ error: 'lead_id required' });
    if (!UUID_RE.test(String(lead_id))) return res.status(400).json({ error: 'invalid_lead_id', message: 'lead_id must be a valid Railway UUID' });
    if (!type) return res.status(400).json({ error: 'type required' });
    if (!content) return res.status(400).json({ error: 'content required' });

    const validTypes = ['note', 'call', 'email', 'meeting', 'task'];
    if (!validTypes.includes(type)) return res.status(400).json({ error: 'invalid activity type' });
    // Deliberately set by the caller, never inferred — true ONLY when the
    // REAL Lead Detail "Notes" composer (crm-frontend's ActivityComposer)
    // sends it, so lib/leadsExport.js's Closing Reason resolution can find
    // a genuine human-typed entry without guessing from author/content.
    // Every other caller of this shared, generic endpoint (financial
    // activity logging, Gmail sync, etc.) omits it and defaults to false.
    const isManualEntry = manual_entry === true;

    // A sales_rep must not be able to log an activity against another rep's
    // lead merely by knowing its id.
    const access = await checkLeadScope(req.user, lead_id);
    if (!access.allowed || access.readOnly) return res.status(403).json({ error: 'forbidden' });

    const { rows } = await query(
      `INSERT INTO activities (lead_id, type, content, author, source, metadata, is_manual_entry)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [lead_id, type, content, author || req.user.email || null, source, JSON.stringify(metadata || null), isManualEntry]
    );

    // ── Notify admins of the new activity (best-effort, non-blocking) ────
    try {
      const leadRes = await query(
        `SELECT l.id, l.first_name, l.last_name, o.display_name AS owner_display_name, o.email AS owner_email
         FROM leads l LEFT JOIN owners o ON o.id = l.owner_id WHERE l.id = $1`,
        [lead_id]
      );
      const lead = leadRes.rows[0];
      if (lead) {
        const leadName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim() || 'Unknown';
        Promise.resolve().then(() => notifyCrmActivity({
          action: 'activity_added',
          leadId: lead.id,
          leadName,
          repName: lead.owner_display_name || lead.owner_email || 'Unassigned',
          actorEmail: req.user?.email,
          activityType: type,
          content,
        })).catch(e => console.error('[activities] notification failed:', e.message));
      }
    } catch (e) {
      console.error('[activities] lead fetch for notification failed:', e.message);
    }

    res.status(201).json({ activity: serializeActivity(rows[0]) });
  } catch (e) {
    console.error('[activities] create error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /:id — single ─────────────────────────────────────────────────────────
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const { rows } = await query('SELECT * FROM activities WHERE id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    const access = await checkLeadScope(req.user, rows[0].lead_id);
    if (!access.allowed) return res.status(403).json({ error: 'forbidden' });
    res.json({ activity: serializeActivity(rows[0]) });
  } catch (e) {
    console.error('[activities] get error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /:id — update ─────────────────────────────────────────────────────────
const ACTIVITY_FIELDS = ['type', 'content', 'author', 'source', 'metadata'];

router.put('/:id', requireAuth, async (req, res) => {
  try {
    const existing = await query('SELECT id, lead_id FROM activities WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'not_found' });
    const access = await checkLeadScope(req.user, existing.rows[0].lead_id);
    if (!access.allowed || access.readOnly) return res.status(403).json({ error: 'forbidden' });

    const updates = [];
    const params = [];
    let p = 1;

    for (const col of ACTIVITY_FIELDS) {
      if (req.body[col] !== undefined) {
        params.push(col === 'metadata' ? JSON.stringify(req.body[col]) : req.body[col]);
        updates.push(`${col} = $${p}`);
        p++;
      }
    }
    if (updates.length === 0) return res.status(400).json({ error: 'no fields to update' });
    updates.push('updated_at = NOW()');

    params.push(req.params.id);
    const { rows } = await query(`UPDATE activities SET ${updates.join(', ')} WHERE id = $${p} RETURNING *`, params);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    res.json({ activity: serializeActivity(rows[0]) });
  } catch (e) {
    console.error('[activities] update error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /:id ──────────────────────────────────────────────────────────────
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    const existing = await query('SELECT id, lead_id FROM activities WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'not_found' });
    const access = await checkLeadScope(req.user, existing.rows[0].lead_id);
    if (!access.allowed || access.readOnly) return res.status(403).json({ error: 'forbidden' });

    await query('DELETE FROM activities WHERE id = $1', [req.params.id]);
    res.json({ success: true, id: req.params.id });
  } catch (e) {
    console.error('[activities] delete error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;