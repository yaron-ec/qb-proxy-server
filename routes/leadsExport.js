/* eslint-disable no-undef */
/**
 * GET /api/v1/leads/export — permanent CRM Leads Export (Part B of the
 * "CRM — Final Estimate Follow-Up Business Logic and Leads Export"
 * business directive).
 *
 * Authorization: reuses routes/leads.js#resolveOwnerScope verbatim — the
 * SAME ownership rule every other lead-reading route already enforces
 * (admin/manager: all leads; office: all leads, read-only; sales_rep: only
 * leads owned via their own `owners` row). This is a deliberate decision
 * NOT to invent a second, export-specific authorization model: a
 * sales_rep can never export another rep's leads, because the underlying
 * query is exactly as scoped as the Leads list page they already see.
 *
 * CSV is the only format implemented in THIS route — it has no dependency
 * on Google OAuth and ships regardless of whether Sheets export (a
 * separate module, lib/leadsExportSheets.js) needs additional
 * authorization. Every export attempt — success or failure — is recorded
 * via lib/leadsExport.js#recordExportAudit (user, timestamp, filters,
 * count, format, success/failure), per the directive's explicit audit
 * requirement.
 *
 * Never creates a public link, never emails/shares with a third party,
 * never includes a credential/secret/payment detail — this route returns
 * only the fixed EXPORT_COLUMNS list, built entirely from already-
 * authorized lead/activity/deal data the caller could already see via the
 * normal CRM UI.
 */
'use strict';

const express = require('express');
const { requireAuth, requireAdmin } = require('../lib/rbac');
const { query } = require('../db/client');
const leadsRoute = require('./leads');
const leadsExport = require('../lib/leadsExport');
const leadsExportSheets = require('../lib/leadsExportSheets');

const router = express.Router();

function logAndRespondUnexpectedError(e, res, context) {
  console.error(`[leads-export] ${context} failed:`, e && e.stack ? e.stack : e);
  res.status(500).json({ error: 'unexpected_error' });
}

function parseLeadIds(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) return raw.filter(Boolean).map(String);
  const str = String(raw).trim();
  if (!str) return null;
  try {
    const parsed = JSON.parse(str);
    if (Array.isArray(parsed)) return parsed.filter(Boolean).map(String);
  } catch (_e) { /* not JSON — fall through to comma-split */ }
  return str.split(',').map(s => s.trim()).filter(Boolean);
}

router.get('/leads/export', requireAuth, async (req, res) => {
  const { status, source, ownerEmail, projectType, dateFrom, dateTo, region, format = 'csv' } = req.query;
  const leadIds = parseLeadIds(req.query.leadIds);
  const filters = { status, source, ownerEmail, projectType, dateFrom, dateTo, region, leadIds };

  if (format !== 'csv') {
    return res.status(400).json({ error: 'unsupported_format', message: 'Only format=csv is supported by this endpoint. Google Sheets export uses a separate route.' });
  }

  try {
    const scope = await leadsRoute.resolveOwnerScope(req.user);
    if (scope.denied) {
      await leadsExport.recordExportAudit({ userId: req.user && req.user.id, userEmail: req.user && req.user.email, format, filters, success: false, errorMessage: 'forbidden' });
      return res.status(403).json({ error: 'forbidden' });
    }

    const leadRows = await leadsExport.fetchLeadsForExport(scope, filters);
    const exportRows = await leadsExport.buildExportRows(leadRows);
    const csv = leadsExport.toCsv(exportRows);

    await leadsExport.recordExportAudit({
      userId: req.user && req.user.id,
      userEmail: req.user && req.user.email,
      format,
      filters,
      rowCount: exportRows.length,
      success: true,
    });

    const dateStr = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="leads-export-${dateStr}.csv"`);
    res.send(csv);
  } catch (e) {
    try {
      await leadsExport.recordExportAudit({ userId: req.user && req.user.id, userEmail: req.user && req.user.email, format, filters, success: false, errorMessage: e.message });
    } catch (_e2) { /* audit failure already logged inside recordExportAudit */ }
    logAndRespondUnexpectedError(e, res, 'CSV export');
  }
});

// POST so query-string-length limits never constrain the filter set (a
// leadIds scope can be long); body shape mirrors the GET route's query
// params exactly, for one consistent filter contract across both formats.
router.post('/leads/export/sheets', requireAuth, async (req, res) => {
  const { status, source, ownerEmail, projectType, dateFrom, dateTo, region, leadIds } = req.body || {};
  const filters = { status, source, ownerEmail, projectType, dateFrom, dateTo, region, leadIds };
  const format = 'google_sheets';

  try {
    const scope = await leadsRoute.resolveOwnerScope(req.user);
    if (scope.denied) {
      await leadsExport.recordExportAudit({ userId: req.user && req.user.id, userEmail: req.user && req.user.email, format, filters, success: false, errorMessage: 'forbidden' });
      return res.status(403).json({ error: 'forbidden' });
    }

    const leadRows = await leadsExport.fetchLeadsForExport(scope, filters);
    const exportRows = await leadsExport.buildExportRows(leadRows);
    const header = leadsExport.EXPORT_COLUMNS.map(c => c.header);
    // Sheets cells need plain text values (never the CSV-only formula-
    // injection apostrophe/="..." markers, which are CSV-specific escaping
    // tricks, not meaningful inside a real Sheets cell) — a bare string
    // value is safe here because Sheets, unlike a CSV re-opened as a
    // formula-evaluating file, is populated via a structured API call,
    // never by a client parsing untrusted text as a formula.
    const sheetRows = [header, ...exportRows.map(row => leadsExport.EXPORT_COLUMNS.map(c => {
      const v = row[c.key];
      return v == null ? '' : String(v);
    }))];

    const dateStr = new Date().toISOString().slice(0, 10);
    const title = `Leads Export ${dateStr}`;
    // Owned by the REQUESTING user's own email by default (never a shared
    // fallback mailbox) — see lib/leadsExportSheets.js's header for why:
    // a shared owner would let one fixed mailbox see every export from
    // every CRM user, and would usually leave the requester unable to
    // even open their own export's link.
    const { url } = await leadsExportSheets.createLeadsExportSheet(sheetRows, title, req.user && req.user.email);

    await leadsExport.recordExportAudit({
      userId: req.user && req.user.id,
      userEmail: req.user && req.user.email,
      format, filters, rowCount: exportRows.length, success: true, sheetUrl: url,
    });

    res.json({ url, row_count: exportRows.length });
  } catch (e) {
    try {
      // When a write-step failure left an orphaned, title-only spreadsheet
      // behind (cleanup itself failed — see
      // lib/leadsExportSheets.js#deleteOrphanedSpreadsheet),
      // e.orphanedSpreadsheetId names it; recording its URL in the audit
      // trail (GET /leads/export/audit) gives an admin a concrete link to
      // manually delete, rather than leaving it undiscoverable.
      const orphanUrl = e.orphanedSpreadsheetId ? `https://docs.google.com/spreadsheets/d/${e.orphanedSpreadsheetId}/edit` : undefined;
      await leadsExport.recordExportAudit({ userId: req.user && req.user.id, userEmail: req.user && req.user.email, format, filters, success: false, errorMessage: e.message, sheetUrl: orphanUrl });
    } catch (_e2) { /* audit failure already logged inside recordExportAudit */ }
    // Every lib/leadsExportSheets.js failure mode (missing DWD scope, an
    // unrecognized impersonation mailbox, or — found in production
    // December 2026 — the Sheets/Drive API not yet enabled on the Google
    // Cloud project) carries its own specific `code`/`status`/`message`
    // rather than a generic one; passing all of them through identically
    // (by code PREFIX, not an enumerated list) means a future new failure
    // mode this module learns to classify reaches the CRM with its real,
    // actionable message with no route-level change needed here.
    if (typeof e.code === 'string' && e.code.startsWith('SHEETS_')) {
      return res.status(e.status || 501).json({ error: e.code, message: e.message });
    }
    logAndRespondUnexpectedError(e, res, 'Google Sheets export');
  }
});

// ── GET /leads/export/audit — admin-only, read-only review of export attempts ──
// December 2026: added specifically so a real Sheets-export success (or
// failure) can be independently confirmed after the Domain-Wide Delegation
// drive.file scope fix, without needing direct database access — reads the
// SAME append-only leads_export_audit table every export attempt already
// writes to (db/migrations/2026-88-leads-export-audit.sql). Purely a
// SELECT — never deletes/modifies a row, never re-runs an export, never
// re-exposes a spreadsheet to anyone but the admin viewing their own
// already-authorized System Health / admin surface.
router.get('/leads/export/audit', requireAuth, requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
    const { userEmail } = req.query;
    const params = [];
    let where = '';
    if (userEmail) {
      params.push(userEmail.toLowerCase());
      where = `WHERE lower(user_email) = $${params.length}`;
    }
    params.push(limit);
    const { rows } = await query(
      `SELECT id, user_email, format, filters_json, row_count, success, error_message, sheet_url, created_at
       FROM leads_export_audit
       ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params
    );
    res.json({ items: rows });
  } catch (e) {
    logAndRespondUnexpectedError(e, res, 'export audit read');
  }
});

module.exports = router;
