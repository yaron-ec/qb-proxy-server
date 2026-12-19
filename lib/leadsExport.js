'use strict';

/**
 * lib/leadsExport.js — Leads Export (Part B of the "CRM — Final Estimate
 * Follow-Up Business Logic and Leads Export" business directive; column
 * set and Closing Reason resolution simplified per a later, explicit
 * business request — see below).
 *
 * A permanent CRM export feature, not a one-off script. This module owns:
 *   - the authorization-scoped query (reusing routes/leads.js#resolveOwnerScope
 *     verbatim — never a second ownership mechanism),
 *   - the filter set (status/owner/source/projectType/date range/selected ids),
 *   - closing-info resolution (closing date/reason — using ONLY real stored
 *     facts, never an inferred/AI-guessed reason),
 *   - a fixed, simplified 19-column export shape (customer/project/lead/
 *     closing info only — no internal/technical metadata),
 *   - CSV serialization with formula-injection prevention and
 *     phone/ZIP-as-text preservation, and human-readable MM/DD/YYYY dates.
 *
 * Google Sheets export (lib/leadsExportSheets.js) and the HTTP route
 * (routes/leadsExport.js) build on top of fetchLeadsForExport()/toCsv() —
 * this module has no knowledge of either HTTP or Google APIs.
 *
 * ── Closing Reason — TWO sources, in priority order ──────────────────────
 * (1) The dedicated, go-forward `lead_closing_reasons` table
 *     (lib/leadClosingReasons.js) — written only when a rep explicitly uses
 *     the "record a reason" control. Preferred when present and it applies
 *     to the lead's CURRENT closing episode (never a stale reason from an
 *     earlier, now-superseded episode — see getClosingInfoBatch below).
 * (2) PER EXPLICIT BUSINESS INSTRUCTION (December 2026, simplified after a
 *     production report that the original ±7-day-window/author-heuristic
 *     version of this layer was systematically wrong — see below): the
 *     real operational workflow is that a rep types the actual reason into
 *     the lead's ordinary Notes, at ANY point before the lead is closed —
 *     not necessarily near the closing action itself. getLatestManualNoteBatch()
 *     below finds, for each closed lead, the single most recent activity
 *     with `type = 'note' AND is_manual_entry = true` — NO time window, NO
 *     bound on how far back it searches, and its content is used VERBATIM
 *     (never summarized, interpreted, or modified). A lead with no such row
 *     at all correctly shows a blank Closing Reason — never guessed.
 *     Applies identically to historical AND future leads — purely a
 *     read-time resolution; see scripts/backfillManualNoteFlag.js for the
 *     one-time, separate backfill that makes `is_manual_entry` correct on
 *     HISTORICAL rows written before that column existed.
 *
 * ── `is_manual_entry` — why NOT an author/content heuristic ──────────────
 * The ORIGINAL version of this feature tried to infer "is this a genuine
 * human note" from whether `author` contains '@', plus a ±7-day window
 * around the closing action, plus an exact-string exclusion for the
 * "Lead marked <status>" system note. A live production report (two
 * symptoms: Closing Reason showing blank for leads that clearly had a real
 * explanatory note on file, AND showing raw SMS-consent-confirmation text)
 * proved this heuristic backwards for this codebase's real data:
 *   - A genuine note typed via the Lead Detail "Notes" composer is stored
 *     with `author` = the rep's DISPLAY NAME (crm-frontend's
 *     ActivityComposer sends `currentUser?.full_name`) — which usually has
 *     NO '@' at all, so the old heuristic EXCLUDED most real notes.
 *   - Several AUTOMATED note-writers (lib/smsConsentIntake.js's SMS-consent
 *     notes, routes/leads.js's "Lead marked <status>" transition note,
 *     lib/estimateFollowupEngine.js's pause/resume/stop notes, etc.) stamp
 *     `author` with the real staff member's own EMAIL (`req.user.email` —
 *     whoever triggered that automated side effect), which DID pass the
 *     old "contains '@'" check and could even land inside the ±7-day
 *     window, explaining the reported SMS-consent-text symptom exactly.
 * Neither `author` nor `content` can reliably distinguish these two
 * categories after the fact — both are written by a real staff identity,
 * and content is free-form on the genuine side. The only reliable signal
 * is WHICH CODE PATH created the row — so `activities.is_manual_entry`
 * (db/migrations/2026-102) is now set DELIBERATELY, at write time, by the
 * small, fixed set of genuine human-entry points (the Lead Detail Notes
 * composer; the free-text "message" field on New Lead intake, both the
 * public website form and the internal Philippines-intake variant —
 * routes/leads.js's `POST /` and routes/publicCapture.js) — never
 * inferred later from author or content text. Every other activity-insert
 * call site in this codebase (~25 of them: reminders, SMS consent, status
 * transitions, SignNow auto-notes, sync logs, merges, audit scripts, …)
 * is completely unchanged and simply never sets this flag, so it defaults
 * false with zero code change required at any of them.
 *
 * ── Date formatting ───────────────────────────────────────────────────────
 * Follows this codebase's own established DATE-vs-TIMESTAMPTZ distinction
 * (see CLAUDE.md "DATE-only business fields vs real timestamps"): a literal
 * calendar date (follow_up_date, a plain TEXT column; deals.sold_date,
 * TIMESTAMPTZ but always written as literal UTC midnight of the intended
 * day) is rendered via its own Y-M-D digits with NO timezone math —
 * formatDateOnlyLiteral(). A genuine instant (leads.created_at; the "Lead
 * marked <status>" system note's own created_at) is converted to the
 * installation's configured business timezone before formatting — via
 * formatInstantAsMMDDYYYY() — exactly like lib/dealTimeline.js's own
 * dateKind split, so a UTC-midnight business date never "rolls back" to
 * the wrong calendar day the way a naive UTC render would.
 */

const db = require('../db/client');
const { TERMINAL_LOST_STATUSES } = require('./leadStatus');
const leadClosingReasons = require('./leadClosingReasons');
const { getTimezone } = require('./companyConfig');

const TERMINAL_LOST_STATUS_SET = new Set(TERMINAL_LOST_STATUSES);

// ── Date/phone formatting helpers ────────────────────────────────────────
function formatDateOnlyLiteral(v) {
  if (!v) return '';
  const iso = v instanceof Date ? v.toISOString() : String(v);
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[2]}/${m[3]}/${m[1]}` : '';
}

function formatInstantAsMMDDYYYY(v, timezone) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone || 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  if (!parts.month || !parts.day || !parts.year) return '';
  return `${parts.month}/${parts.day}/${parts.year}`;
}

// US phone display format. Returns the value UNCHANGED (never mangled)
// when it doesn't resolve to a recognizable 10-digit US number — "where
// applicable" per the explicit requirement, never a guess at a format for
// an international or malformed number.
function formatPhoneUs(raw) {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (ten.length === 10) return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
  return String(raw);
}

// ── Column definitions ───────────────────────────────────────────────────
// PER EXPLICIT BUSINESS INSTRUCTION (December 2026): the export is
// simplified to exactly these 19 columns, in this exact order — every
// internal/technical field (Referral Name, Lead Score, Last Updated,
// Closing Status [redundant with Status], Closing Reason Date, Latest
// Note/Latest Note Date, CRM Lead ID, Direct Link) is removed. Dates are
// pre-formatted as MM/DD/YYYY strings at row-build time (see
// buildExportRows) rather than left as ISO timestamps.
const EXPORT_COLUMNS = [
  { key: 'first_name', header: 'First Name', textCell: false },
  { key: 'last_name', header: 'Last Name', textCell: false },
  { key: 'email', header: 'Email', textCell: false },
  { key: 'phone', header: 'Phone', textCell: true },
  { key: 'property_address', header: 'Property Address', textCell: false },
  { key: 'city', header: 'City', textCell: false },
  { key: 'state', header: 'State', textCell: false },
  { key: 'zip', header: 'ZIP Code', textCell: true },
  { key: 'project_type', header: 'Project Type', textCell: false },
  { key: 'budget_range', header: 'Budget Range', textCell: false },
  { key: 'start_timeframe', header: 'Start Timeframe', textCell: false },
  { key: 'source', header: 'Lead Source', textCell: false },
  { key: 'status', header: 'Status', textCell: false },
  { key: 'assigned_rep', header: 'Assigned Rep', textCell: false },
  { key: 'created_date', header: 'Created Date', textCell: false },
  { key: 'follow_up_date', header: 'Follow-Up Date', textCell: false },
  { key: 'follow_up_type', header: 'Follow-Up Type', textCell: false },
  { key: 'closing_date', header: 'Closing Date', textCell: false },
  { key: 'closing_reason', header: 'Closing Reason', textCell: false },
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
// Closing Date only populated when the lead's CURRENT status is itself
// Sold or a terminal-lost status — a reopened lead's closing fields are
// left blank (its Status column already shows the true current state;
// populating a stale closing date here would misrepresent a reopened lead
// as still closed). `closing_date_kind` tags whether closing_date is a
// literal business DATE ('date' — deals.sold_date, never timezone-
// converted) or a real instant ('instant' — the terminal-lost system
// note's own created_at, converted to the business timezone at format
// time) — see the module header's "Date formatting" section.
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
      result.set(String(r.lead_id), { closing_date: r.sold_date, closing_date_kind: 'date', closing_status: 'Sold', closing_reason: '' });
    }
  }

  if (lostLeadIds.length) {
    // The only genuinely stored timestamp for this specific transition —
    // the auto-written "Lead marked <status>: ..." system note. This is
    // NOT a human-entered reason (see module header) — closing_reason is
    // resolved separately below (the dedicated field, then the notes
    // heuristic), never guessed from this note's own system-generated text.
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
        closing_date_kind: 'instant',
        closing_status: leadRow ? leadRow.status : '',
        closing_reason: '',
      });
    }
  }

  // (1) Overlay the real, dedicated Closing Reason (lib/leadClosingReasons.js)
  // where one exists — but ONLY when it is at or after this lead's own
  // closing_date resolved above. A reason recorded during an EARLIER, now-
  // superseded closing episode (the lead was reopened, then re-closed with
  // no new reason given) must never be shown as if it explains the CURRENT
  // closing.
  const closedLeadIds = [...result.keys()];
  if (closedLeadIds.length) {
    const reasons = await leadClosingReasons.getLatestClosingReasonsBatch(closedLeadIds);
    for (const [leadId, candidate] of reasons.entries()) {
      const closing = result.get(leadId);
      if (!closing || !closing.closing_date) continue;
      if (new Date(candidate.recorded_at) >= new Date(closing.closing_date)) {
        closing.closing_reason = candidate.reason;
      }
    }
  }

  // (2) For every closed lead that STILL has no closing_reason after (1) —
  // the realistic common case, since the dedicated field requires a rep to
  // use a UI control most reps never will — fall back to the real
  // operational workflow: the single most recent genuine manual note on
  // file for the lead, full stop. See getLatestManualNoteBatch and the
  // module header's "is_manual_entry" section for why this requires no
  // time window and no author/content interpretation.
  const needsNoteFallback = closedLeadIds.filter(id => {
    const c = result.get(id);
    return c && !c.closing_reason;
  });
  if (needsNoteFallback.length) {
    const noteReasons = await getLatestManualNoteBatch(needsNoteFallback);
    for (const [leadId, candidate] of noteReasons.entries()) {
      const closing = result.get(leadId);
      if (closing) closing.closing_reason = candidate.reason;
    }
  }

  return result;
}

// ── Latest-manual-note batch resolution ──────────────────────────────────
// For each given lead id, the single most recent `type = 'note' AND
// is_manual_entry = true` activity — its FULL, unmodified content, with NO
// time window relative to the closing action and NO upper bound on how far
// back it searches (per the explicit business requirement: "the last
// manual note may have been entered days, weeks, or months before the lead
// was closed... continue searching backward until the most recent genuine
// manual note is found"). A lead with no such row at all simply has no
// entry in the returned Map — never a guessed/invented reason.
async function getLatestManualNoteBatch(leadIds) {
  const result = new Map();
  if (!leadIds || !leadIds.length) return result;
  const { rows } = await db.query(
    `SELECT DISTINCT ON (lead_id) lead_id, content AS reason, created_at AS note_date
       FROM activities
      WHERE lead_id = ANY($1) AND type = 'note' AND is_manual_entry = true
      ORDER BY lead_id, created_at DESC`,
    [leadIds]
  );
  for (const r of rows) {
    result.set(String(r.lead_id), { reason: r.reason, note_date: r.note_date });
  }
  return result;
}

// ── Row assembly ──────────────────────────────────────────────────────────
async function buildExportRows(leadRows) {
  const [closingInfo, timezone] = await Promise.all([
    getClosingInfoBatch(leadRows),
    getTimezone(),
  ]);

  return leadRows.map(row => {
    const closing = closingInfo.get(String(row.id)) || {};
    const closingDateFormatted = !closing.closing_date ? ''
      : closing.closing_date_kind === 'date'
        ? formatDateOnlyLiteral(closing.closing_date)
        : formatInstantAsMMDDYYYY(closing.closing_date, timezone);
    return {
      first_name: row.first_name || '',
      last_name: row.last_name || '',
      email: row.email || '',
      phone: formatPhoneUs(row.phone),
      property_address: row.property_address || '',
      city: row.city || '',
      state: row.state || '',
      zip: row.zip || '',
      project_type: row.project_type || '',
      budget_range: row.budget_range || '',
      start_timeframe: row.start_timeframe || '',
      source: row.source || '',
      status: row.status || '',
      assigned_rep: row.owner_display_name || row.owner_email || '',
      created_date: formatInstantAsMMDDYYYY(row.created_at, timezone),
      follow_up_date: formatDateOnlyLiteral(row.follow_up_date),
      follow_up_type: row.follow_up_type || '',
      closing_date: closingDateFormatted,
      closing_reason: closing.closing_reason || '',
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
  getLatestManualNoteBatch,
  buildExportRows,
  formatDateOnlyLiteral,
  formatInstantAsMMDDYYYY,
  formatPhoneUs,
  sanitizeCsvValue,
  csvTextCell,
  csvEscape,
  toCsv,
  recordExportAudit,
};
