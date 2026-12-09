#!/usr/bin/env node
/* eslint-disable no-undef */
/**
 * auditFollowUpAppointmentDrift — finds and safely repairs EXISTING leads
 * whose Meeting Follow-Up / Next Update went stale relative to their active
 * Appointment because it was rescheduled directly through the Appointment
 * editor, before lib/booking/bookingService.js#rescheduleAppointment gained
 * the missing reverse sync (December 2026 "Saleem Sheriff" production
 * report: Appointment rescheduled Dec 6 -> Dec 13, Follow-Up stayed at Dec 6,
 * producing a false "doesn't match" warning — see routes/leads.js
 * #followUpAppointmentMismatch and bookingService.js's own header comment
 * for the live-code fix this backfills around).
 *
 * READ-ONLY BY DEFAULT.
 *
 *   node scripts/auditFollowUpAppointmentDrift.js [--json] [--since=YYYY-MM-DD]
 *   node scripts/auditFollowUpAppointmentDrift.js --apply --confirm-host=<db host> [--json]
 *
 * ── What counts as a CANDIDATE (per the now-fixed mismatch signal) ─────────
 * A lead with an active appointment (status IN ('scheduled','confirmed'))
 * AND a dated Meeting follow-up whose date/time currently differs from that
 * appointment's. (A Phone Call/Text/Email/Other follow-up is NEVER a
 * candidate — per the Murray Davis fix, it was never meant to represent an
 * Appointment in the first place, so there is nothing to repair for it; the
 * bug there was purely in the DISPLAY signal, which the code fix alone
 * already resolves with no data change needed.)
 *
 * ── CONFIRMED vs AMBIGUOUS (no guessing which appointments belong together,
 * per explicit instruction) ─────────────────────────────────────────────────
 * For each candidate, the appointment's own reschedule lineage is walked
 * backward through the immutable appointment_events audit log (every
 * 'created' event's new_values.rescheduled_from points at the row it
 * replaced; a rescheduled row is flipped to status='rescheduled' and kept,
 * never deleted — lib/booking/bookingService.js#rescheduleAppointment).
 *   - CONFIRMED_STALE: some ancestor in that exact lineage has (or had, at
 *     the moment it was superseded) the SAME local date/time the follow-up
 *     currently holds. This is not a guess — it is direct, immutable
 *     evidence that this specific follow-up was tracking this specific
 *     appointment before it moved. --apply moves the follow-up to the
 *     appointment's CURRENT date/time, exactly as the live reverse-sync
 *     code now does for a NEW reschedule, and logs an activity note.
 *   - AMBIGUOUS: no ancestor in the lineage matches. This could be a
 *     follow-up that was always independent (coincidentally dated-but-
 *     distinct), or one whose tracking relationship predates this
 *     appointment's own event history. Never touched by --apply; reported
 *     for manual review, same as scripts/auditAppointmentFollowUp.js's own
 *     DIV_OTHER class.
 *
 * ── Idempotency ──────────────────────────────────────────────────────────
 * Re-running after a successful --apply finds the follow-up now matches the
 * appointment, so that lead no longer appears as a candidate — a second run
 * is a safe no-op. Never touches a completed follow-up (historical, never
 * silently reopened) or any appointment row directly.
 *
 * --apply requires --confirm-host=<DATABASE_URL host>. This script was
 * written and tested in a sandboxed environment with no production
 * database access — it has NOT itself been run against production.
 */
'use strict';

const { pool } = require('../db/client');
const { isoToLaParts } = require('../lib/booking/calendarOutbox');

const ACTOR_PREFIX = 'remediation:follow-up-appointment-drift:';

const args = process.argv.slice(2);
const flag = (name) => args.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
const flagVal = (name) => { const f = flag(name); return f && f.includes('=') ? f.split('=').slice(1).join('=') : null; };

// Every lead with an active Meeting follow-up that currently mismatches its
// active appointment — the exact logic of routes/leads.js#followUpAppointmentMismatch,
// expressed as SQL so the full candidate set can be found in one query.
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

// Walk the appointment's reschedule lineage backward via the immutable
// appointment_events log. Returns the chain, oldest-first, INCLUDING the
// starting (active) appointment's own row.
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
    // Re-check under lock: a concurrent edit (live reschedule/follow-up save)
    // between the report query and this apply step must never be clobbered.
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

async function main() {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL not set'); process.exit(1); }
  const host = (() => { try { return new URL(process.env.DATABASE_URL).hostname; } catch (_) { return '?'; } })();
  const apply = !!flag('apply');
  const since = flagVal('since');
  if (apply && flagVal('confirm-host') !== host) {
    console.error(`--apply requires --confirm-host=${host} (the DATABASE_URL host). Nothing changed.`);
    process.exit(2);
  }
  const runId = apply ? new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) : null;
  const actor = runId ? ACTOR_PREFIX + runId : null;

  const candidates = await findCandidateLeads(since);
  const report = {
    database_host: host, generated_at: new Date().toISOString(), since: since || null,
    mode: apply ? 'apply' : 'report-only', run_id: runId,
    candidates: candidates.length, records: [],
  };

  for (const c of candidates) {
    const lineage = await getLineage(c.appointment_id);
    const { verdict, matched_ancestor_id } = classify(c, lineage);
    const record = {
      lead_id: c.lead_id, external_ref: c.external_ref,
      name: `${c.first_name || ''} ${c.last_name || ''}`.trim(),
      follow_up: { date: c.follow_up_date, time: c.follow_up_time, status: c.follow_up_status },
      active_appointment: { id: c.appointment_id, date: c.appointment_local.date, time: c.appointment_local.hhmmColon },
      lineage_length: lineage.length,
      verdict,
      matched_ancestor_id: matched_ancestor_id || null,
    };
    if (apply && verdict === 'CONFIRMED_STALE') {
      record.apply_result = await applyFix(c, actor);
    }
    report.records.push(record);
  }

  if (flag('json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const confirmed = report.records.filter(r => r.verdict === 'CONFIRMED_STALE').length;
    const ambiguous = report.records.filter(r => r.verdict === 'AMBIGUOUS').length;
    console.log(`[audit-followup-drift] db host=${host} mode=${report.mode} run=${runId || '-'} since=${since || 'all'}`);
    console.log(`[audit-followup-drift] candidates: ${report.candidates} (confirmed-stale: ${confirmed}, ambiguous-needs-review: ${ambiguous})`);
    if (apply) {
      const applied = report.records.filter(r => r.apply_result && r.apply_result.applied).length;
      console.log(`[audit-followup-drift] follow-ups repaired: ${applied}`);
      for (const r of report.records.filter(r => r.verdict === 'AMBIGUOUS')) {
        console.log(`  AMBIGUOUS (needs human review, not touched): lead ${r.lead_id} "${r.name}" follow-up ${r.follow_up.date} ${r.follow_up.time} vs appointment ${r.active_appointment.date} ${r.active_appointment.time}`);
      }
    } else {
      console.log('[audit-followup-drift] report only — nothing changed. Re-run with --apply --confirm-host=' + host + ' to fix CONFIRMED_STALE cases only.');
    }
  }
  await pool.end();
}

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}

module.exports = { findCandidateLeads, getLineage, classify };
