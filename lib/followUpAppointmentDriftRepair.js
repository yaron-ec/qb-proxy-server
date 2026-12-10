/* eslint-disable no-undef */
'use strict';

/**
 * followUpAppointmentDriftRepair — core, pool-safe logic for
 * scripts/auditFollowUpAppointmentDrift.js, extracted so server.js can also
 * run it once on boot (December 2026: Saleem Sheriff's own lead still
 * showed the stale-follow-up mismatch warning in production weeks after
 * the live reverse-sync fix shipped, because this script was built and
 * tested but never actually run against production — no production
 * database credential is available outside the deploy pipeline to run it
 * by hand, the same gap the holiday-campaign seed and other boot-time
 * repairs in this codebase already work around). Never calls pool.end()
 * itself — the CLI wrapper owns that; server.js's live pool must never be
 * closed.
 *
 * See scripts/auditFollowUpAppointmentDrift.js's own header for the full
 * CONFIRMED_STALE vs AMBIGUOUS design rationale — unchanged by this
 * extraction. Only CONFIRMED_STALE records (objective, immutable
 * reschedule-history evidence) are ever touched; AMBIGUOUS ones are only
 * ever reported, never guessed at.
 */

const { pool } = require('../db/client');
const { isoToLaParts } = require('./booking/calendarOutbox');

const ACTOR_PREFIX = 'remediation:follow-up-appointment-drift:';

async function findCandidateLeads(since) {
  const { rows } = await pool.query(
    `SELECT l.id AS lead_id, l.external_ref, l.first_name, l.last_name,
            l.follow_up_date, l.follow_up_time, l.follow_up_type, l.follow_up_status,
            a.id AS appointment_id, a.start_at, a.timezone
       FROM leads l
       JOIN appointments a ON a.lead_id = l.id AND a.status IN ('scheduled', 'confirmed')
      WHERE l.follow_up_type = 'Meeting' AND l.follow_up_date IS NOT NULL
        AND ($1::date IS NULL OR l.created_at >= $1::date)
      ORDER BY l.created_at DESC`,
    [since || null]
  );
  const out = [];
  for (const row of rows) {
    const local = isoToLaParts(row.start_at, row.timezone);
    const fuDate = String(row.follow_up_date).slice(0, 10);
    const fuTime = row.follow_up_time ? String(row.follow_up_time).slice(0, 5) : null;
    if (fuDate === local.date && fuTime === local.hhmmColon) continue; // already in sync
    out.push({ ...row, appointment_local: local });
  }
  return out;
}

async function getLineage(activeApptId) {
  const chain = [];
  let currentId = activeApptId;
  const seen = new Set();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const apptR = await pool.query('SELECT id, start_at, timezone, status FROM appointments WHERE id = $1', [currentId]);
    const appt = apptR.rows[0];
    if (!appt) break;
    chain.push(appt);
    const evR = await pool.query(
      `SELECT new_values FROM appointment_events WHERE appointment_id = $1 AND action = 'created' ORDER BY created_at ASC LIMIT 1`,
      [currentId]
    );
    const predecessorId = evR.rows[0] && evR.rows[0].new_values && evR.rows[0].new_values.rescheduled_from;
    currentId = predecessorId || null;
  }
  return chain.reverse(); // oldest first
}

function classify(candidate, lineage) {
  const fuDate = String(candidate.follow_up_date).slice(0, 10);
  const fuTime = candidate.follow_up_time ? String(candidate.follow_up_time).slice(0, 5) : null;
  const match = lineage.find(a => {
    const local = isoToLaParts(a.start_at, a.timezone);
    return local.date === fuDate && local.hhmmColon === fuTime;
  });
  return match ? { verdict: 'CONFIRMED_STALE', matched_ancestor_id: match.id } : { verdict: 'AMBIGUOUS' };
}

async function applyFix(candidate, actor) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const liveLead = (await client.query(
      'SELECT follow_up_date, follow_up_time, follow_up_type, follow_up_status FROM leads WHERE id = $1 FOR UPDATE', [candidate.lead_id]
    )).rows[0];
    const liveAppt = (await client.query(
      `SELECT start_at, timezone FROM appointments WHERE id = $1 AND status IN ('scheduled','confirmed')`, [candidate.appointment_id]
    )).rows[0];
    const stillMatchesOriginalCandidate = liveLead
      && liveLead.follow_up_type === 'Meeting'
      && String(liveLead.follow_up_date).slice(0, 10) === String(candidate.follow_up_date).slice(0, 10)
      && (liveLead.follow_up_time ? String(liveLead.follow_up_time).slice(0, 5) : null) === (candidate.follow_up_time ? String(candidate.follow_up_time).slice(0, 5) : null)
      && liveLead.follow_up_status !== 'completed'
      && !!liveAppt;
    if (!stillMatchesOriginalCandidate) {
      await client.query('ROLLBACK');
      return { applied: false, reason: 'changed_concurrently_since_report' };
    }
    const newLocal = isoToLaParts(liveAppt.start_at, liveAppt.timezone);
    await client.query(
      `UPDATE leads SET follow_up_date = $1, follow_up_time = $2, updated_at = NOW() WHERE id = $3`,
      [newLocal.date, newLocal.hhmmColon, candidate.lead_id]
    );
    await client.query(
      `INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', $2, $3, 'manual')`,
      [candidate.lead_id,
        `Follow-up/Appointment drift backfill: Follow-Up moved from ${candidate.follow_up_date} ${candidate.follow_up_time || ''} to ${newLocal.date} ${newLocal.hhmmColon} to match its tracked Appointment (confirmed via reschedule history).`,
        actor]
    );
    await client.query('COMMIT');
    return { applied: true, new_date: newLocal.date, new_time: newLocal.hhmmColon };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Runs the full find -> classify -> (optionally apply) pass once, without
 * ever closing the shared pool. `apply: true` repairs every CONFIRMED_STALE
 * record found (AMBIGUOUS records are only ever reported, never touched) —
 * safe to call on every server boot, since an already-repaired lead simply
 * stops matching the candidate query (idempotent by construction).
 */
async function runRepair({ apply = false, since = null, log = () => {} } = {}) {
  const runId = apply ? new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) : null;
  const actor = runId ? ACTOR_PREFIX + runId : null;

  const candidates = await findCandidateLeads(since);
  const records = [];
  for (const c of candidates) {
    const lineage = await getLineage(c.appointment_id);
    const { verdict, matched_ancestor_id } = classify(c, lineage);
    const record = {
      lead_id: c.lead_id, external_ref: c.external_ref,
      name: `${c.first_name || ''} ${c.last_name || ''}`.trim(),
      follow_up: { date: c.follow_up_date, time: c.follow_up_time, status: c.follow_up_status },
      active_appointment: { id: c.appointment_id, date: c.appointment_local.date, time: c.appointment_local.hhmmColon },
      lineage_length: lineage.length,
      verdict, matched_ancestor_id: matched_ancestor_id || null,
    };
    if (apply && verdict === 'CONFIRMED_STALE') {
      record.apply_result = await applyFix(c, actor);
    }
    records.push(record);
  }

  const confirmed = records.filter(r => r.verdict === 'CONFIRMED_STALE').length;
  const ambiguous = records.filter(r => r.verdict === 'AMBIGUOUS').length;
  const applied = records.filter(r => r.apply_result && r.apply_result.applied).length;
  log(`[drift-repair] candidates=${candidates.length} confirmed_stale=${confirmed} ambiguous=${ambiguous}${apply ? ` repaired=${applied}` : ''}`);
  for (const r of records.filter(r => r.verdict === 'AMBIGUOUS')) {
    log(`[drift-repair] AMBIGUOUS (needs human review, not touched): lead ${r.lead_id} "${r.name}"`);
  }
  return { candidates: candidates.length, confirmed, ambiguous, applied, records };
}

module.exports = { findCandidateLeads, getLineage, classify, applyFix, runRepair };
