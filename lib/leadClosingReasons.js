'use strict';

/**
 * lib/leadClosingReasons.js — the ONE place a human-entered "why was this
 * lead closed" explanation is recorded and read, per the explicit business
 * requirement that a permanently-blank Closing Reason column does not
 * fully satisfy the need.
 *
 * ── Why nothing is backfilled for historical closings ────────────────────
 * Confirmed via exhaustive investigation (grep of every db/migrations/*.sql
 * file and every route that writes leads.status — see lib/leadsExport.js's
 * own header, which reaches the identical conclusion independently): no
 * existing column, and no existing activity note, can be RELIABLY
 * associated with a specific past closing event as a genuine human reason.
 * The only note written at a terminal-lost transition
 * (routes/leads.js#logTerminalLostTransition, "Lead marked <status>: ...")
 * is an AUTOMATED system note — never a human-entered reason, and the CRM
 * frontend has never prompted a rep for a reason at the moment of closing,
 * so no note's timestamp has ANY structural guarantee of correlating to a
 * specific closing transition rather than being an unrelated note that
 * merely happens to be the most recent one on file. Per the explicit "do
 * not invent, guess, or classify unrelated notes as closing reasons, and
 * do not retroactively modify historical customer records" instruction,
 * this module creates NOTHING for a closing that already happened without
 * a reason on file — it only gives this and every FUTURE closing a real,
 * structured, optional place for a human to record one, from now on.
 *
 * ── Schema (db/migrations/2026-90-lead-closing-reasons.sql) ─────────────
 * `lead_closing_reasons` is INSERT-ONLY (never UPDATE/overwrite) — one row
 * per recorded reason, keyed by lead_id + recorded_at. This is what makes
 * "preserve closing history when a lead is reopened and subsequently
 * closed again" true by construction: a second closing episode's reason
 * is simply a NEW row, never overwriting the first episode's row.
 *
 * ── "Latest APPLICABLE reason," never a stale one from an earlier episode ─
 * getLatestClosingReason/getLatestClosingReasonsBatch only ever return a
 * row whose recorded_at is AT OR AFTER the lead's CURRENT closing episode
 * started (the caller passes that as `sinceDate` — lib/leadsExport.js
 * computes this from the exact same closing_date it already resolves for
 * the Closing Date column: deals.sold_date for Sold, the terminal-lost
 * system note's created_at otherwise). A reason recorded during an OLDER,
 * now-superseded episode (the lead was reopened, then later re-closed with
 * no new reason given) is therefore correctly never shown as if it
 * explained the CURRENT closing — it simply returns nothing, same as a
 * closing that never had any reason recorded at all.
 */

const db = require('../db/client');

const MAX_REASON_LENGTH = 1000;

/**
 * Records ONE new closing-reason row for a lead. Never overwrites a prior
 * row — always a fresh INSERT, preserving every earlier episode's own
 * reason intact. Validates the reason is a non-empty, reasonably-sized
 * string; the caller is responsible for confirming the lead is actually
 * in a closing status right now (see routes/leads.js's own call sites and
 * the dedicated POST .../closing-reason route, both of which check this
 * before calling here) — this function itself does not re-derive or
 * second-guess that, since it may legitimately be called either at the
 * exact moment of the status transition (closingStatus = the status just
 * entered) or later, when a rep uses the "record a missing reason"
 * control for a lead that is STILL in that same closing status.
 */
async function recordClosingReason({ leadId, closingStatus, reason, author }) {
  const trimmed = String(reason || '').trim();
  if (!leadId) throw new Error('leadId is required');
  if (!closingStatus) throw new Error('closingStatus is required');
  if (!trimmed) throw new Error('reason must not be empty');
  const clipped = trimmed.slice(0, MAX_REASON_LENGTH);
  const { rows } = await db.query(
    `INSERT INTO lead_closing_reasons (lead_id, closing_status, reason, author)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [leadId, closingStatus, clipped, author || null]
  );
  return rows[0];
}

/**
 * The single most recent reason on file for this lead, optionally
 * constrained to `recorded_at >= sinceDate` (see the module header's
 * "never a stale reason from an earlier episode" rationale). Returns null
 * when none exists (or none exists within the window) — never a guess.
 */
async function getLatestClosingReason(leadId, { sinceDate } = {}) {
  if (!leadId) return null;
  const { rows } = sinceDate
    ? await db.query(
        `SELECT * FROM lead_closing_reasons WHERE lead_id = $1 AND recorded_at >= $2
          ORDER BY recorded_at DESC LIMIT 1`,
        [leadId, sinceDate]
      )
    : await db.query(
        `SELECT * FROM lead_closing_reasons WHERE lead_id = $1 ORDER BY recorded_at DESC LIMIT 1`,
        [leadId]
      );
  return rows[0] || null;
}

/**
 * Batch form of getLatestClosingReason for lib/leadsExport.js, which
 * resolves closing info for many leads at once and must never issue one
 * query per row. Returns a Map<leadId, row> of ONLY the most recent row
 * PER LEAD — the caller (buildExportRows) is responsible for comparing
 * each candidate's recorded_at against that lead's own closing_date and
 * discarding it if it predates the current episode, exactly as
 * getLatestClosingReason does for a single lead via `sinceDate` — doing
 * that comparison in JS here would require passing a different sinceDate
 * per lead into one query, which this keeps simple by fetching the
 * unfiltered latest-per-lead set instead.
 */
async function getLatestClosingReasonsBatch(leadIds) {
  const result = new Map();
  if (!leadIds || !leadIds.length) return result;
  const { rows } = await db.query(
    `SELECT DISTINCT ON (lead_id) lead_id, closing_status, reason, author, recorded_at
       FROM lead_closing_reasons
      WHERE lead_id = ANY($1)
      ORDER BY lead_id, recorded_at DESC`,
    [leadIds]
  );
  for (const r of rows) result.set(String(r.lead_id), r);
  return result;
}

/**
 * The full chronological history of every closing-reason row ever
 * recorded for this lead (oldest first) — for the "review" half of the
 * simple interface requirement, so an admin/rep can see every past
 * closing episode's own reason, not just the current one.
 */
async function getClosingReasonHistory(leadId) {
  if (!leadId) return [];
  const { rows } = await db.query(
    `SELECT * FROM lead_closing_reasons WHERE lead_id = $1 ORDER BY recorded_at ASC`,
    [leadId]
  );
  return rows;
}

module.exports = {
  MAX_REASON_LENGTH,
  recordClosingReason,
  getLatestClosingReason,
  getLatestClosingReasonsBatch,
  getClosingReasonHistory,
};
