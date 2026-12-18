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
 * (2) PER EXPLICIT BUSINESS INSTRUCTION (December 2026): the real
 *     operational workflow is that a rep types the actual reason into the
 *     lead's ordinary Notes at (or very near) the moment they close it,
 *     NEVER via a dedicated UI control. getClosingReasonNoteBatch() below
 *     finds, for each closed lead, the single human-authored note (author
 *     contains '@' — see "latest relevant human note" heuristic below)
 *     nearest in time to the closing action — preferring one written
 *     BEFORE/AT the closing (the common case: the rep explains why, then
 *     flips the status, producing the system "Lead marked <status>" note
 *     AFTER the real reason) and falling back to the nearest one written
 *     shortly AFTER only when no such earlier note exists — within a
 *     bounded ±CLOSING_NOTE_WINDOW_SECONDS window of the closing_date
 *     anchor. This is a deliberately bounded heuristic, not an unbounded
 *     "most recent note ever" — a note from months before/after the
 *     closing action is never treated as if it explained that specific
 *     closing; per the long-standing "never invent, guess, or classify an
 *     unrelated note as a closing reason" rule, a lead with nothing near
 *     its own closing action correctly shows a blank Closing Reason.
 *     Applies identically to historical AND future leads — no retroactive
 *     database write of any kind, purely a read-time resolution, so it is
 *     automatically available for every already-closed lead the moment
 *     this ships, with zero backfill script needed.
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

// How far (in seconds) from the closing action's own timestamp a human
// note may be and still be treated as "the reason for this closing" — see
// the module header. 7 days in each direction: generous enough to cover a
// rep writing the explanation a few days before finally flipping the
// status (a common real-world pattern — "customer going dark," confirmed
// days later), bounded enough that an unrelated note from months earlier
// or later is never mistaken for this specific closing's reason.
const CLOSING_NOTE_WINDOW_SECONDS = 7 * 24 * 60 * 60;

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
  // operational-workflow heuristic: the human note actually written at/near
  // the closing action. See getClosingReasonNoteBatch and the module header.
  const needsNoteFallback = closedLeadIds.filter(id => {
    const c = result.get(id);
    return c && !c.closing_reason;
  });
  if (needsNoteFallback.length) {
    const anchors = needsNoteFallback.map(id => ({ leadId: id, anchorDate: result.get(id).closing_date }));
    const noteReasons = await getClosingReasonNoteBatch(anchors);
    for (const [leadId, candidate] of noteReasons.entries()) {
      const closing = result.get(leadId);
      if (closing) closing.closing_reason = candidate.reason;
    }
  }

  return result;
}

// ── Closing-reason-from-notes batch resolution ───────────────────────────
// Per the module header's "real operational workflow" rationale: finds,
// for each given (leadId, anchorDate) pair, the single human-authored note
// (author LIKE '%@%') nearest in time to that lead's own closing action,
// within ±CLOSING_NOTE_WINDOW_SECONDS. Among candidates in that window, a
// note written AT OR BEFORE the anchor always wins over one written AFTER
// it (rank 0 vs rank 1 in the ORDER BY below) — matching the explicit
// business description ("if a system-generated status change appears
// after the actual closing note, retrieve the human-written note
// instead"); only when no before-or-at candidate exists in the window does
// the nearest AFTER-anchor note get used instead. A lead with no
// qualifying note at all simply has no entry in the returned Map — never a
// guessed, out-of-window note.
async function getClosingReasonNoteBatch(anchors) {
  const result = new Map();
  if (!anchors || !anchors.length) return result;
  const leadIds = anchors.map(a => a.leadId);
  const anchorDates = anchors.map(a => a.anchorDate);
  const { rows } = await db.query(
    `WITH anchors AS (
       SELECT * FROM unnest($1::uuid[], $2::timestamptz[]) AS t(lead_id, anchor_date)
     )
     SELECT DISTINCT ON (a.lead_id) a.lead_id, act.content AS reason, act.created_at AS note_date
     FROM anchors a
     JOIN activities act
       ON act.lead_id = a.lead_id
      AND act.type = 'note'
      AND act.author LIKE '%@%'
      -- Exclude routes/leads.js#logTerminalLostTransition's own
      -- auto-generated "Lead marked <status>: ..." note -- found via a
      -- real test failure: that note's author column is the REQUESTING
      -- staff member's own email (req.user?.email), which passes the
      -- author-contains-'@' human-note heuristic above even though its
      -- content is entirely system-generated (the exact text this
      -- module's own closing_date resolution query already matches via
      -- the identical 'Lead marked %' literal). Never treat it as if it
      -- were a human-written explanation for the closing.
      AND act.content NOT LIKE 'Lead marked %'
      AND ABS(EXTRACT(EPOCH FROM (act.created_at - a.anchor_date))) <= $3
     ORDER BY a.lead_id,
       CASE WHEN act.created_at <= a.anchor_date THEN 0 ELSE 1 END ASC,
       CASE WHEN act.created_at <= a.anchor_date
            THEN EXTRACT(EPOCH FROM (a.anchor_date - act.created_at))
            ELSE EXTRACT(EPOCH FROM (act.created_at - a.anchor_date))
       END ASC`,
    [leadIds, anchorDates, CLOSING_NOTE_WINDOW_SECONDS]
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
  CLOSING_NOTE_WINDOW_SECONDS,
  fetchLeadsForExport,
  getClosingInfoBatch,
  getClosingReasonNoteBatch,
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
