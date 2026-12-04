'use strict';

/**
 * lib/leadsExport.js — Leads Export (Part B of the "CRM — Final Estimate
 * Follow-Up Business Logic and Leads Export" business directive).
 *
 * A permanent CRM export feature, not a one-off script. This module owns:
 *   - the authorization-scoped query (reusing routes/leads.js#resolveOwnerScope
 *     verbatim — never a second ownership mechanism),
 *   - the filter set (status/owner/source/projectType/date range/selected ids),
 *   - closing-info resolution (closing date/status/reason — using ONLY real
 *     stored facts, never an inferred/AI-guessed reason),
 *   - "latest relevant human note" resolution (excluding every known
 *     automated/system/sync note author),
 *   - CSV serialization with formula-injection prevention and
 *     phone/ZIP-as-text preservation.
 *
 * Google Sheets export (lib/leadsExportSheets.js) and the HTTP route
 * (routes/leadsExport.js) build on top of fetchLeadsForExport()/toCsv() —
 * this module has no knowledge of either HTTP or Google APIs.
 *
 * ── Closing Reason (db/migrations/2026-90-lead-closing-reasons.sql,
 * lib/leadClosingReasons.js) ──────────────────────────────────────────────
 * Confirmed via exhaustive grep of db/migrations/*.sql and every route that
 * writes leads.status: HISTORICALLY, no column and no UI captured a
 * human-entered closing reason anywhere in this codebase. The only
 * genuinely stored fact close to this is the auto-generated "Lead marked
 * <status>: ..." activity note routes/leads.js#logTerminalLostTransition
 * writes on the Lost/Closed Lost/DNQ/Cancelled transition edge — a SYSTEM
 * note, never a human reason, and not present at all for a Sold closing.
 * Per the business directive's own instruction ("never invent or infer a
 * closing reason... leave blank rather than guess"), NOTHING was ever
 * backfilled for a historical closing that has no reason on file — this
 * export still correctly leaves Closing Reason blank for any such row, and
 * always has. A real, dedicated, go-forward Closing Reason field now
 * exists (lib/leadClosingReasons.js's `lead_closing_reasons` table) —
 * written only when a rep optionally provides one at (or, for an
 * already-closed lead with none yet, any time after) the closing
 * transition; this export surfaces the latest one that applies to the
 * lead's CURRENT closing episode (never a stale reason from an earlier,
 * now-superseded episode — see getClosingInfoBatch below).
 *
 * ── "Latest relevant human note" heuristic ───────────────────────────────
 * Every known automated activities.author value in this codebase ('System',
 * 'QB Direct Sync', 'Handoff Sync', 'SignNow (auto)', 'Website', every
 * 'system:*' string) contains no '@'. Every genuine human-authored note's
 * author is a real staff email (typically req.user.email). So "author
 * contains '@'" reliably distinguishes a human note from every automated/
 * sync/email-delivery/technical-log note, without a brittle author-string
 * allowlist that would need updating every time a new automated writer is
 * added elsewhere in the codebase.
 */

const db = require('../db/client');
const { TERMINAL_LOST_STATUSES } = require('./leadStatus');
const { buildLeadUrl } = require('./crmUrl');
const leadClosingReasons = require('./leadClosingReasons');

const TERMINAL_LOST_STATUS_SET = new Set(TERMINAL_LOST_STATUSES);

// ── Column definitions ───────────────────────────────────────────────────
// Order matches the business directive's own grouping: customer info,
// project info, lead management info, closing info, reference info.
const EXPORT_COLUMNS = [
  // Customer info
  { key: 'first_name', header: 'First Name', textCell: false },
  { key: 'last_name', header: 'Last Name', textCell: false },
  { key: 'email', header: 'Email', textCell: false },
  { key: 'phone', header: 'Phone', textCell: true },
  { key: 'property_address', header: 'Property Address', textCell: false },
  { key: 'city', header: 'City', textCell: false },
  { key: 'state', header: 'State', textCell: false },
  { key: 'zip', header: 'Zip', textCell: true },
  // Project info
  { key: 'project_type', header: 'Project Type', textCell: false },
  { key: 'budget_range', header: 'Budget Range', textCell: false },
  { key: 'start_timeframe', header: 'Start Timeframe', textCell: false },
  { key: 'source', header: 'Source', textCell: false },
  { key: 'referral_name', header: 'Referral Name', textCell: false },
  // Lead management info
  { key: 'status', header: 'Status', textCell: false },
  { key: 'assigned_rep', header: 'Assigned Rep', textCell: false },
  { key: 'lead_score', header: 'Lead Score', textCell: false },
  { key: 'created_date', header: 'Created Date', textCell: false },
  { key: 'updated_date', header: 'Last Updated Date', textCell: false },
  { key: 'follow_up_date', header: 'Follow-Up Date', textCell: false },
  { key: 'follow_up_type', header: 'Follow-Up Type', textCell: false },
  // Closing info
  { key: 'closing_date', header: 'Closing Date', textCell: false },
  { key: 'closing_status', header: 'Closing Status', textCell: false },
  { key: 'closing_reason', header: 'Closing Reason', textCell: false },
  { key: 'closing_reason_date', header: 'Closing Reason Date', textCell: false },
  { key: 'latest_note', header: 'Latest Note', textCell: false },
  { key: 'latest_note_date', header: 'Latest Note Date', textCell: false },
  // Reference info
  { key: 'crm_lead_id', header: 'CRM Lead ID', textCell: false },
  { key: 'crm_link', header: 'Direct Link', textCell: false },
];

// ── Authorization-scoped lead fetch ──────────────────────────────────────
// Mirrors routes/leads.js GET / exactly for filter semantics, plus the
// additional filters this feature needs (ownerEmail/dateFrom/dateTo/leadIds).
// scope must come from routes/leads.js#resolveOwnerScope — never a second
// authorization mechanism.
async function fetchLeadsForExport(scope, filters = {}) {
  const { status, source, ownerEmail, projectType, dateFrom, dateTo, leadIds, region } = filters;
  const where = [];
  const params = [];
  let p = 1;

  if (scope.ownerFilter) {
    where.push(`l.owner_id = $${p}`); params.push(scope.ownerFilter); p++;
  }
  if (status && status !== 'all') {
    where.push(`l.status = $${p}`); params.push(status); p++;
  }
  if (source && source !== 'all') {
    where.push(`l.source = $${p}`); params.push(source); p++;
  }
  if (projectType && projectType !== 'all') {
    where.push(`l.project_type = $${p}`); params.push(projectType); p++;
  }
  if (region && region !== 'all') {
    where.push(`lower(l.city) = lower($${p})`); params.push(region); p++;
  }
  if (ownerEmail && ownerEmail !== 'all') {
    where.push(`lower(o.email) = lower($${p})`); params.push(ownerEmail); p++;
  }
  if (dateFrom) {
    where.push(`l.created_at >= $${p}`); params.push(dateFrom); p++;
  }
  if (dateTo) {
    where.push(`l.created_at <= $${p}`); params.push(dateTo); p++;
  }
  if (Array.isArray(leadIds) && leadIds.length) {
    where.push(`l.id = ANY($${p})`); params.push(leadIds); p++;
  }

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `
    SELECT l.*, o.display_name AS owner_display_name, o.email AS owner_email
    FROM leads l
    LEFT JOIN owners o ON o.id = l.owner_id
    ${whereClause}
    ORDER BY l.created_at DESC
  `;
  const { rows } = await db.query(sql, params);
  return rows;
}

// ── Closing info batch resolution ────────────────────────────────────────
// Closing Date/Status only populated when the lead's CURRENT status is
// itself Sold or a terminal-lost status — a reopened lead's closing fields
// are left blank (its Status column already shows the true current state;
// populating a stale closing date here would misrepresent a reopened lead
// as still closed).
async function getClosingInfoBatch(leadRows) {
  const result = new Map();
  const soldLeadIds = [];
  const lostLeadIds = [];
  for (const row of leadRows) {
    if (row.status === 'Sold') soldLeadIds.push(row.id);
    else if (TERMINAL_LOST_STATUS_SET.has(row.status)) lostLeadIds.push(row.id);
  }

  if (soldLeadIds.length) {
    const { rows } = await db.query(
      `SELECT DISTINCT ON (lead_id) lead_id, sold_date
       FROM deals WHERE lead_id = ANY($1) AND sold_date IS NOT NULL
       ORDER BY lead_id, sold_date DESC`,
      [soldLeadIds]
    );
    for (const r of rows) {
      result.set(String(r.lead_id), { closing_date: r.sold_date, closing_status: 'Sold', closing_reason: '', closing_reason_date: '' });
    }
  }

  if (lostLeadIds.length) {
    // The only genuinely stored timestamp for this specific transition —
    // the auto-written "Lead marked <status>: ..." system note. This is
    // NOT a human-entered reason (see module header) — closing_reason
    // stays blank here UNLESS a real, dedicated reason exists on file for
    // this exact episode (populated below).
    const { rows } = await db.query(
      `SELECT DISTINCT ON (lead_id) lead_id, created_at
       FROM activities
       WHERE lead_id = ANY($1) AND content LIKE 'Lead marked %'
       ORDER BY lead_id, created_at DESC`,
      [lostLeadIds]
    );
    for (const r of rows) {
      const leadRow = leadRows.find(l => String(l.id) === String(r.lead_id));
      result.set(String(r.lead_id), {
        closing_date: r.created_at,
        closing_status: leadRow ? leadRow.status : '',
        closing_reason: '',
        closing_reason_date: '',
      });
    }
  }

  // Overlay the real, dedicated Closing Reason (lib/leadClosingReasons.js)
  // where one exists — but ONLY when it is at or after this lead's own
  // closing_date resolved above. A reason recorded during an EARLIER, now-
  // superseded closing episode (the lead was reopened, then re-closed with
  // no new reason given) must never be shown as if it explains the CURRENT
  // closing — in that case this row is correctly left blank, same as a
  // closing that never had any reason recorded at all.
  const closedLeadIds = [...result.keys()];
  if (closedLeadIds.length) {
    const reasons = await leadClosingReasons.getLatestClosingReasonsBatch(closedLeadIds);
    for (const [leadId, candidate] of reasons.entries()) {
      const closing = result.get(leadId);
      if (!closing || !closing.closing_date) continue;
      if (new Date(candidate.recorded_at) >= new Date(closing.closing_date)) {
        closing.closing_reason = candidate.reason;
        closing.closing_reason_date = candidate.recorded_at;
      }
    }
  }

  return result;
}

// ── Latest human-entered note batch resolution ───────────────────────────
// author LIKE '%@%' excludes every known automated/sync/email-delivery
// writer (see module header) while matching every genuine human-authored
// note (author is a real staff email).
async function getLatestNoteBatch(leadIds) {
  const result = new Map();
  if (!leadIds.length) return result;
  const { rows } = await db.query(
    `SELECT DISTINCT ON (lead_id) lead_id, content, created_at
     FROM activities
     WHERE lead_id = ANY($1) AND type = 'note' AND author LIKE '%@%'
     ORDER BY lead_id, created_at DESC`,
    [leadIds]
  );
  for (const r of rows) {
    result.set(String(r.lead_id), { latest_note: r.content, latest_note_date: r.created_at });
  }
  return result;
}

// ── Row assembly ──────────────────────────────────────────────────────────
async function buildExportRows(leadRows) {
  const leadIds = leadRows.map(r => r.id);
  const [closingInfo, noteInfo] = await Promise.all([
    getClosingInfoBatch(leadRows),
    getLatestNoteBatch(leadIds),
  ]);

  return leadRows.map(row => {
    const closing = closingInfo.get(String(row.id)) || {};
    const note = noteInfo.get(String(row.id)) || {};
    return {
      first_name: row.first_name || '',
      last_name: row.last_name || '',
      email: row.email || '',
      phone: row.phone || '',
      property_address: row.property_address || '',
      city: row.city || '',
      state: row.state || '',
      zip: row.zip || '',
      project_type: row.project_type || '',
      budget_range: row.budget_range || '',
      start_timeframe: row.start_timeframe || '',
      source: row.source || '',
      referral_name: row.referral_name || '',
      status: row.status || '',
      assigned_rep: row.owner_display_name || row.owner_email || '',
      lead_score: row.lead_score != null ? row.lead_score : '',
      created_date: row.created_at ? new Date(row.created_at).toISOString() : '',
      updated_date: row.updated_at ? new Date(row.updated_at).toISOString() : '',
      follow_up_date: row.follow_up_date || '',
      follow_up_type: row.follow_up_type || '',
      closing_date: closing.closing_date ? new Date(closing.closing_date).toISOString() : '',
      closing_status: closing.closing_status || '',
      closing_reason: closing.closing_reason || '',
      closing_reason_date: closing.closing_reason_date || '',
      latest_note: note.latest_note || '',
      latest_note_date: note.latest_note_date ? new Date(note.latest_note_date).toISOString() : '',
      crm_lead_id: row.id,
      crm_link: buildLeadUrl(row.id) || '',
    };
  });
}

// ── CSV serialization ─────────────────────────────────────────────────────
// Formula-injection prevention (OWASP CSV-injection guidance): a value
// whose first character is one a spreadsheet app treats as a formula
// trigger (=, +, -, @) is prefixed with a leading apostrophe, which
// Excel/Sheets render as literal text, never evaluate.
const FORMULA_TRIGGER_RE = /^[=+\-@]/;
function sanitizeCsvValue(value) {
  const str = value == null ? '' : String(value);
  if (FORMULA_TRIGGER_RE.test(str)) return `'${str}`;
  return str;
}

// Phone/ZIP must survive round-tripping through Excel/Sheets without
// losing a leading zero or being auto-converted to a number. The
// ="value" construct is the standard way to force a spreadsheet cell to
// treat its content as literal text regardless of its apparent shape.
function csvTextCell(value) {
  const str = value == null ? '' : String(value);
  const escaped = str.replace(/"/g, '""');
  return `="${escaped}"`;
}

function csvEscape(value) {
  const str = String(value == null ? '' : value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsv(rows) {
  const header = EXPORT_COLUMNS.map(c => csvEscape(c.header)).join(',');
  const lines = rows.map(row => {
    return EXPORT_COLUMNS.map(col => {
      const raw = row[col.key];
      if (col.textCell && raw !== '' && raw != null) {
        return csvEscape(csvTextCell(raw));
      }
      return csvEscape(sanitizeCsvValue(raw));
    }).join(',');
  });
  return [header, ...lines].join('\r\n') + '\r\n';
}

// ── Export audit logging ──────────────────────────────────────────────────
async function recordExportAudit({ userId, userEmail, format, filters, rowCount, success, errorMessage, sheetUrl }) {
  try {
    await db.query(
      `INSERT INTO leads_export_audit (user_id, user_email, format, filters_json, row_count, success, error_message, sheet_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [userId || null, userEmail, format, JSON.stringify(filters || {}), rowCount != null ? rowCount : null, success, errorMessage || null, sheetUrl || null]
    );
  } catch (e) {
    console.warn('[leadsExport] audit write failed (non-blocking):', e.message);
  }
}

module.exports = {
  EXPORT_COLUMNS,
  fetchLeadsForExport,
  getClosingInfoBatch,
  getLatestNoteBatch,
  buildExportRows,
  sanitizeCsvValue,
  csvTextCell,
  csvEscape,
  toCsv,
  recordExportAudit,
};
