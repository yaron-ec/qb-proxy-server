/* eslint-disable no-undef */
/**
 * bookingService — Phase 1 core booking engine.
 *
 * createBooking: one PostgreSQL transaction that
 *   1. checks idempotency (same key+request → return original; same key+diff → 409)
 *   2. resolves the canonical owner (UUID; email is a convenience key)
 *   3. resolves the canonical Lead via the Lead Resolution Policy
 *   4. resolves duration (override ?? type default)
 *   5. takes the owner-schedule advisory lock + checks busy_range overlap
 *      (lib/booking/appointmentWriter — replaces the EXCLUDE constraint that
 *      migration 2026-33 dropped), then inserts the appointment
 *   6. writes the immutable audit 'created' event
 *   7. records the idempotency key
 *   Any DB step fails → full ROLLBACK.
 *   start_at is OPTIONAL: without it only the Lead is created (New Lead with a
 *   follow-up only, or with neither). The appointment never writes the lead's
 *   follow_up_* fields — those are the independent Follow-Up (input.follow_up).
 *
 * createAppointmentForLead / cancelAppointment / rescheduleAppointment /
 * updateAppointment: the canonical mutations of an existing lead's appointment.
 * Each accepts an optional onWrite(client, appointmentRow|null) hook that runs
 * INSIDE the transaction before COMMIT (used for the reminder projection).
 *
 * cancelAppointment / rescheduleAppointment: status changes only (no hard delete).
 * Cancelled/rescheduled rows are excluded from the active EXCLUDE constraint
 * via its partial predicate, so they immediately free the slot.
 *
 * Google + Base44 projection outboxes are NOT touched in Phase 1.
 */
'use strict';

const crypto = require('crypto');
const { pool, query, ensureSchema } = require('../../db/client');
const { resolveLead, lockLeadIdentity } = require('./leadResolution');
const { getType, resolveDuration, validateDurationOverride } = require('./appointmentTypes');
const calendarOutbox = require('./calendarOutbox');
const { processAddress, ensureAddressColumns, buildAddressFieldMap } = require('../addressPipeline');
const { acquireOwnerLockAndCheckConflict } = require('./appointmentWriter');
const { isPhoneCallAppointment } = require('./appointmentKind');
const { normalizeFollowUp } = require('../followUp');
const { getGoogleConflictWindows } = require('./availabilityService');
const { CANCELED_WAITING_RESCHEDULE_STATUS } = require('../leadStatus');
const { toUtcIso } = require('./slotBlocking');
const { isoToLaParts } = calendarOutbox;

// The installation's configured travel-buffer minutes (company_settings.
// appointment_travel_buffer_minutes — PRODUCTIZATION PHASE 2). Defaults to 60
// (the product default, EC's exact historical behavior) via
// lib/companyConfig.js#PRODUCT_DEFAULTS when unconfigured. Resolved fresh per
// call (companyConfig has its own short in-process cache) rather than cached
// here, so an admin's Company Settings change takes effect on the next booking
// without a restart.
async function getTravelBufferMinutes() {
  const cfg = await require('../companyConfig').getCompanyConfig();
  return cfg.appointment_travel_buffer_minutes;
}

class BookingError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// CANONICAL RULE: an appointment is a real Site Visit. A Phone Call (and a
// Meeting follow-up) is a CRM follow-up — it never becomes an appointments row,
// so it can never reserve a calendar window, a 1h buffer or a Driving / Travel
// Time event. Routes turn a Phone Call request into a follow-up before calling
// the booking service; any caller that still asks for one is refused here.
function assertNotPhoneCall(skip_travel) {
  if (skip_travel === true) {
    throw new BookingError(422, 'phone_call_is_follow_up',
      'A Phone Call is a follow-up, not an appointment. Save it as a follow-up (follow_up_type "Phone Call").');
  }
}

let _ready;
function ready() {
  if (!_ready) _ready = ensureSchema();
  return _ready;
}

function hashRequest(input) {
  const canon = {
    owner_id: input.owner_id || null,
    owner_email: input.owner_email ? String(input.owner_email).toLowerCase() : null,
    lead_id: input.lead_id || null,
    external_ref: input.external_ref || null,
    first_name: input.first_name || null,
    last_name: input.last_name || null,
    email: input.email || null,
    phone: input.phone || null,
    property_address: input.property_address || null,
    appointment_type_id: input.appointment_type_id || null,
    start_at: input.start_at || null,
    duration_override_minutes: input.duration_override_minutes != null ? Number(input.duration_override_minutes) : null,
    force_new_lead: !!input.force_new_lead,
    override_conflict: !!input.override_conflict,
  };
  return crypto.createHash('sha256').update(JSON.stringify(canon)).digest('hex');
}

// Owner resolution scoped to the transaction client (creation rolls back on failure).
async function resolveOwnerClient(client, input) {
  if (input.owner_id) {
    const r = await client.query('SELECT * FROM owners WHERE id = $1', [input.owner_id]);
    if (r.rows[0]) return r.rows[0];
  }
  if (input.owner_email) {
    const email = String(input.owner_email).trim().toLowerCase();
    const r = await client.query('SELECT * FROM owners WHERE lower(email) = lower($1)', [email]);
    if (r.rows[0]) return r.rows[0];
    // Two first-ever submissions for the same new owner race here: the loser
    // of the owners.email UNIQUE race reads the winner's row instead of
    // failing the whole submission with a unique violation.
    const ins = await client.query(
      'INSERT INTO owners (email, display_name) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING *',
      [email, input.owner_display_name || null]
    );
    if (ins.rows[0]) return ins.rows[0];
    const again = await client.query('SELECT * FROM owners WHERE lower(email) = lower($1)', [email]);
    if (again.rows[0]) return again.rows[0];
  }
  throw new BookingError(400, 'owner_required', 'owner_id or owner_email is required');
}

// Busy window an appointment RESERVES for others (stored as busy_range):
// Meetings reserve 1h travel before and after, Phone Calls reserve only the
// call itself. This is NEVER used as the candidate window for the conflict
// check itself (see assertSlotFree) — only for what gets stored.
function busyWindow(start, end, skipTravel, bufferMinutes = 60) {
  // skipTravel is only ever true for a LEGACY Phone Call row being resized in
  // place (updateAppointment); no new write creates one (assertNotPhoneCall).
  // bufferMinutes: the installation's configured travel buffer (default 60 —
  // see getTravelBufferMinutes() above — preserves EC's exact historical
  // behavior when unconfigured).
  const bufferMs = bufferMinutes * 60 * 1000;
  return {
    busyStart: skipTravel ? start : new Date(start.getTime() - bufferMs),
    busyEnd: skipTravel ? end : new Date(end.getTime() + bufferMs),
  };
}

// Owner-schedule lock + overlap check (same tx as the write). Matches the
// availability DISPLAY's single-buffer rule exactly (lib/booking/slotBlocking):
// the candidate is checked as its ACTUAL, UNBUFFERED meeting window
// [candidateStart, candidateEnd] against existing rows' already-buffered
// busy_range — never re-buffered here (that would double the effective gap
// and reject slots the UI correctly showed as available). An authorized
// admin override books anyway; the overlap is recorded on the new row.
async function assertSlotFree(client, ownerId, candidateStart, candidateEnd, excludeId, overrideConflict, excludeLeadId) {
  try {
    return await acquireOwnerLockAndCheckConflict(client, ownerId, candidateStart, candidateEnd, excludeId, !!overrideConflict, excludeLeadId);
  } catch (e) {
    if (e && e.code === 'SLOT_CONFLICT') {
      await client.query('ROLLBACK');
      throw new BookingError(409, 'slot_conflict', 'the requested slot conflicts with an existing active appointment',
        { conflicts: (e.conflicts || []).map(c => c.id) });
    }
    throw e;
  }
}

// Pre-transaction Google Calendar conflict check (network I/O — must never
// run inside a DB transaction, see CLAUDE.md). Checks the candidate's ACTUAL
// meeting window against real Google Calendar events, same buffer rule as
// the CRM check, so a slot already taken by a manually-added Google event
// (no CRM appointment row) is rejected the same way — matching the
// availability display, which already merges CRM + Google. If Google can't
// be reached, this resolves to no conflict (non-blocking): the availability
// DISPLAY already fails closed (503) when Google is unreachable, so a user
// can never reach submit with stale/unknown Google state in the first place;
// the CRM check below remains authoritative either way.
async function assertNoGoogleConflict(candidateStart, candidateEnd, timezone, overrideConflict, excludeLeadId) {
  if (overrideConflict) return; // admin explicitly authorized booking over a known conflict
  const conflicts = await getGoogleConflictWindows({ start: candidateStart, end: candidateEnd, timezone, excludeLeadId });
  if (conflicts.length > 0) {
    throw new BookingError(409, 'slot_conflict', 'the requested slot conflicts with an existing Google Calendar event');
  }
}

async function recordOverride(client, apptId, overrideConflict, overrideActor, conflicts) {
  if (!overrideConflict || !conflicts || !conflicts.length) return;
  await client.query(
    `UPDATE appointments SET override_authorized = true, override_authorized_by = $1,
            override_authorized_at = NOW() WHERE id = $2`,
    [overrideActor || null, apptId]
  );
}

// PostgreSQL deadlock_detected / serialization_failure: the transaction was
// rolled back in full, so re-running it is safe. Bounded, logged, and only for
// those two codes — any other failure (including every BookingError such as a
// real slot conflict or duplicate) is returned immediately.
const RETRYABLE_PG_CODES = new Set(['40P01', '40001']);
const TX_ATTEMPTS = 3;
async function withTxRetry(label, fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const code = e && ((e.details && e.details.pgCode) || e.code);
      if (attempt >= TX_ATTEMPTS || !RETRYABLE_PG_CODES.has(code)) throw e;
      console.warn(`[booking] ${label}: transient ${code} on attempt ${attempt}/${TX_ATTEMPTS} — retrying`);
      await new Promise(r => setTimeout(r, 20 * attempt + Math.floor(Math.random() * 30)));
    }
  }
}

async function createBooking(input) {
  await ready();
  const {
    idempotency_key, start_at, appointment_type_id,
    duration_override_minutes, timezone, actor,
    override_conflict, override_actor,
    skip_travel,
  } = input;

  if (!idempotency_key) throw new BookingError(400, 'idempotency_key_required', 'idempotency_key is required');
  assertNotPhoneCall(skip_travel);
  const withAppointment = !!start_at;
  if (withAppointment && !appointment_type_id) throw new BookingError(400, 'appointment_type_id_required', 'appointment_type_id is required');
  validateDurationOverride(duration_override_minutes);
  let followUp = null;
  if (input.follow_up) {
    const fu = normalizeFollowUp(input.follow_up);
    if (!fu.ok) throw new BookingError(400, 'invalid_follow_up', fu.errors.join('; '), { errors: fu.errors });
    followUp = fu.value;
  }

  const reqHash = hashRequest(input);

  // ── Resolve appointment type/duration + Google conflict pre-check ───────
  // BEFORE the DB transaction (Google read is network I/O; see CLAUDE.md —
  // never hold a transaction open across an external API call). Resolving
  // the type here (instead of inside the transaction, as before) lets the
  // Google check compute the ACTUAL candidate window up front; the result is
  // reused inside the transaction so the type is never looked up twice.
  let preResolvedType = null;
  let preResolvedDuration = null;
  if (withAppointment) {
    preResolvedType = await getType(appointment_type_id);
    if (!preResolvedType) throw new BookingError(400, 'invalid_appointment_type', 'appointment_type_id not found');
    preResolvedDuration = resolveDuration(preResolvedType, duration_override_minutes);
    const preStart = new Date(start_at);
    const preEnd = new Date(preStart.getTime() + preResolvedDuration * 60 * 1000);
    await assertNoGoogleConflict(preStart, preEnd, timezone, override_conflict);
  }

  // ── Canonical address pipeline (BEFORE the DB transaction) ──────────────
  // Run the address through the canonical pipeline BEFORE opening a DB
  // transaction so the pool connection is not held across slow Google Maps
  // geocoding I/O. The result (addrFields) is used inside the transaction
  // for the INSERT. This is non-blocking (try/catch) — failures fall back
  // to the raw input values, same as before.
  await ensureAddressColumns();
  let addrFields = null;
  if (input.property_address) {
    try {
      const addressResult = await processAddress({
        street: input.property_address,
        city: input.city,
        state: input.state || '',
        zip: input.zip || '',
      });
      addrFields = buildAddressFieldMap(addressResult, null);
    } catch (e) { console.warn('[booking] address pipeline failed (non-blocking):', e.message); }
  }

  // The whole transaction is one unit of work: a transient PostgreSQL deadlock
  // or serialization failure rolls back everything, so it is retried a bounded
  // number of times (defense in depth — the lock ORDER below is what prevents
  // intake deadlocks; see lockLeadIdentity).
  return withTxRetry('createBooking', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 0. per-identity intake lock — ALWAYS the first lock this transaction
      //    takes (lock order: identity → lead rows → owner schedule → writes).
      //    Serializes only submissions that share a phone / email / external_ref
      //    / idempotency key, so a concurrent retry or same-person resubmission
      //    sees the first one's committed lead instead of duplicating it.
      await lockLeadIdentity(client, {
        email: input.email, phone: input.phone, external_ref: input.external_ref, idempotency_key,
      });

      // 1. idempotency check (lead-only creates have no appointment row, so they
      //    are de-duplicated by the Lead Resolution Policy instead)
      const idem = !withAppointment ? { rows: [] } : await client.query('SELECT * FROM booking_idempotency WHERE idempotency_key = $1', [idempotency_key]);
      if (idem.rows[0]) {
        if (idem.rows[0].request_hash !== reqHash) {
          await client.query('ROLLBACK');
          throw new BookingError(409, 'idempotency_conflict', 'same idempotency_key with a materially different request');
        }
        const appt = await client.query('SELECT * FROM appointments WHERE id = $1', [idem.rows[0].appointment_id]);
        const lead = await client.query('SELECT * FROM leads WHERE id = $1', [idem.rows[0].lead_id]);
        await client.query('COMMIT');
        return { idempotent: true, lead: lead.rows[0], appointment: appt.rows[0] };
      }

      // 2. resolve owner
      const owner = await resolveOwnerClient(client, input);

      // 3. resolve lead
      const res = await resolveLead(client, { ...input, owner_id: owner.id });
      let leadId;
      if (res.action === 'duplicate') {
        await client.query('ROLLBACK');
        throw new BookingError(409, 'potential_duplicate', 'potential duplicate leads found; review before creating', { candidates: res.candidates });
      }
      if (res.action === 'reuse') {
        leadId = res.leadId;
        if (!withAppointment) {
          // Lead-only submit that matched an existing lead (e.g. a retried
          // submit): return it unchanged — never duplicate, never overwrite.
          await client.query('COMMIT');
          const lead = await client.query('SELECT * FROM leads WHERE id = $1', [leadId]);
          return { idempotent: true, lead: lead.rows[0], appointment: null };
        }
      } else {
        // ── Canonical address pipeline (BEFORE the INSERT) ───────────────
        // Run the address through the canonical pipeline so the lead is
        // created with verified Street/City/State/ZIP + lat/lng from the start.
        // addrFields pre-computed before the transaction (above pool.connect)
        // Initial status: a lead born WITH its first appointment starts as
        // "Appointment scheduled" / "First Meeting"; a lead born without one
        // starts as "New". Lowercase 's' is the canonical spelling every
        // reader in this codebase compares against (Dashboard/Reports/
        // Kanban/Settings/LeadDetailModern/design-system.js/cronJobs.js's
        // mark-invalid-contacts exclusion) — this literal was previously
        // capitalized ('Appointment Scheduled'), silently excluding these
        // leads from all of those (see CLAUDE.md's reliability-fixes entry).
        // The appointment is NEVER mirrored into follow_up_*:
        // follow_up_* is the independent Follow-Up (input.follow_up) only.
        // A reused lead (branch above) never has its status/stage touched.
        const ins = await client.query(
          `INSERT INTO leads
             (external_ref, first_name, last_name, email, phone, property_address, city, state, zip,
              project_type, budget_range, start_timeframe, source, referral_name, owner_id, status, notes,
              origin_system,
              verified_property_address, property_lat, property_lng, google_place_id,
              property_geocode_status, original_property_address, original_city,
              meeting_stage, follow_up_type, follow_up_date, follow_up_time,
              follow_up_notes, follow_up_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$24,$16,'railway',
                   $17,$18,$19,$20,$21,$22,$23,$25,$26,$27,$28,$29,$30)
           RETURNING *`,
          [
            input.external_ref || null, input.first_name, input.last_name,
            input.email || null, input.phone || null,
            addrFields?.property_address || input.property_address || null,
            addrFields?.city || input.city || null,
            addrFields?.state || input.state || null,
            addrFields?.zip || input.zip || null,
            input.project_type || null,
            input.budget_range || null, input.start_timeframe || null, input.source || null,
            input.referral_name || null, owner.id, input.notes || null,
            addrFields?.verified_property_address || null,
            addrFields?.property_lat || null,
            addrFields?.property_lng || null,
            addrFields?.google_place_id || null,
            addrFields?.property_geocode_status || 'pending',
            addrFields?.original_property_address || null,
            addrFields?.original_city || null,
            withAppointment ? 'Appointment scheduled' : 'New',
            withAppointment ? 'First Meeting' : null,
            followUp ? followUp.follow_up_type : null,
            followUp ? followUp.follow_up_date : null,
            followUp ? followUp.follow_up_time : null,
            followUp ? followUp.follow_up_notes : null,
            followUp ? followUp.follow_up_status : null,
          ]
        );
        leadId = ins.rows[0].id;
      }

      if (!withAppointment) {
        if (typeof input.onWrite === 'function') await input.onWrite(client, null, leadId);
        await client.query('COMMIT');
        const lead = await client.query('SELECT * FROM leads WHERE id = $1', [leadId]);
        return { idempotent: false, lead: lead.rows[0], appointment: null };
      }

      // 4. duration (already resolved before the transaction, above)
      const duration = preResolvedDuration;

      // 5. insert appointment (EXCLUDE enforces active overlap)
      const start = new Date(start_at);
      const end = new Date(start.getTime() + duration * 60 * 1000);
      // Phone Calls (skip_travel=true): no travel buffer. Meetings: 1hr before/after.
      // busyWindow() is what gets STORED (busy_range) — the conflict CHECK below
      // uses the actual, unbuffered [start, end] (see assertSlotFree's doc comment).
      const bufferMinutes = await getTravelBufferMinutes();
      const { busyStart, busyEnd } = busyWindow(start, end, skip_travel, bufferMinutes);
      const slot = await assertSlotFree(client, owner.id, start, end, null, override_conflict, leadId);
      let appt;
      try {
        const ins = await client.query(
          `INSERT INTO appointments
             (lead_id, owner_id, appointment_type_id, start_at, end_at,
              duration_override_minutes, timezone, busy_range, status, idempotency_key, calendar_sync_status,
              override_conflict)
            VALUES ($1,$2,$3,$4,$5,$6,$7,tstzrange($8,$9,'[)'), 'scheduled', $10, 'pending', $11)
            RETURNING *`,
          [
            leadId, owner.id, appointment_type_id,
            start.toISOString(), end.toISOString(),
            duration_override_minutes != null ? Number(duration_override_minutes) : null,
            timezone || 'America/Los_Angeles',
            busyStart.toISOString(), busyEnd.toISOString(),
            idempotency_key,
            !!override_conflict,
          ]
        );
        appt = ins.rows[0];
        await recordOverride(client, appt.id, override_conflict, override_actor, slot.conflicts);
      } catch (e) {
        if (e.code === '23P01') { // exclusion_violation
          await client.query('ROLLBACK');
          throw new BookingError(409, 'slot_conflict', 'the requested slot conflicts with an existing active appointment');
        }
        throw e;
      }

      // 6. immutable audit event
      await client.query(
        `INSERT INTO appointment_events (appointment_id, actor, action, new_values)
         VALUES ($1, $2, 'created', $3)`,
        [
          appt.id, actor || null,
          JSON.stringify({
            start_at: appt.start_at, end_at: appt.end_at,
            appointment_type_id, duration_minutes: duration,
            timezone: appt.timezone, owner_id: owner.id, lead_id: leadId,
            override_conflict: !!override_conflict,
            override_actor: override_actor || null,
          }),
        ]
      );

      // 7. idempotency record
      await client.query(
        `INSERT INTO booking_idempotency (idempotency_key, lead_id, appointment_id, request_hash)
         VALUES ($1, $2, $3, $4)`,
        [idempotency_key, leadId, appt.id, reqHash]
      );

      // 8. calendar outbox — enqueued in the SAME tx; no Google API here.
      const leadRow = (await client.query('SELECT * FROM leads WHERE id = $1', [leadId])).rows[0];
      await calendarOutbox.enqueueCreate(client, appt, leadRow, owner.email, !!skip_travel);
      if (typeof input.onWrite === 'function') await input.onWrite(client, appt, leadId);

      // SMS appointment-intake consent (CRM New Lead intake form, phone-based
      // representative confirmation) — MUST be applied and committed in this
      // SAME transaction, BEFORE the post-commit confirmation SMS below reads
      // `result.lead.sms_consent` from the row this function returns. Applying
      // it after COMMIT would race (and lose to) that read. See
      // lib/smsConsentIntake.js for the opt-out guard and audit trail.
      if (input.sms_consent_confirmed) {
        await require('../smsConsentIntake').applyAppointmentSmsConsent(
          client.query.bind(client), leadId,
          { confirmed: true, recordedBy: input.sms_consent_recorded_by }
        );
      }

      // "Canceled – Waiting for Reschedule" (December 2026) — a genuinely
      // new appointment for this lead (here: the res.action === 'reuse'
      // path — an existing lead rebooking, e.g. through public capture or
      // the Meta webhook) is exactly the signal that resolves that waiting
      // state. Narrowly scoped to the exact literal, read fresh above
      // under this transaction's own lock, so a lead already moved to a
      // different status is never silently overwritten.
      if (leadRow && leadRow.status === CANCELED_WAITING_RESCHEDULE_STATUS) {
        await client.query(
          `UPDATE leads SET status = 'Appointment scheduled', updated_at = NOW() WHERE id = $1`,
          [leadId]
        );
      }

      await client.query('COMMIT');
      const lead = await client.query('SELECT * FROM leads WHERE id = $1', [leadId]);
      return { idempotent: false, lead: lead.rows[0], appointment: appt };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
      if (e instanceof BookingError) throw e;
      throw new BookingError(500, 'booking_failed', e.message, { pgCode: e.code });
    } finally {
      client.release();
    }
  }).then((result) => {
    // POST-COMMIT side effect — the transaction above has already committed
    // (or this is an idempotent replay, which must NEVER re-send). Fire-and-
    // forget: never await-blocks the caller's response on a Twilio round
    // trip, and a failure here must never fail the booking itself. This is
    // the ONE place every booking path (admin, public capture, Meta webhook)
    // funnels through, so wiring it here — rather than at each call site —
    // covers all of them uniformly with no per-caller duplication.
    if (!result.idempotent && result.appointment) {
      sendBookingConfirmationSmsBestEffort(result.lead, result.appointment).catch(() => {});
      sendBookingConfirmationEmailBestEffort(result.lead, result.appointment).catch(() => {});
    }
    return result;
  });
}

async function cancelAppointment(appointment_id, actor, opts) {
  opts = opts || {};
  await ready();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM appointments WHERE id = $1 FOR UPDATE', [appointment_id]);
    const appt = r.rows[0];
    if (!appt) {
      await client.query('ROLLBACK');
      throw new BookingError(404, 'not_found', 'appointment not found');
    }
    if (!['scheduled', 'confirmed'].includes(appt.status)) {
      await client.query('ROLLBACK');
      throw new BookingError(409, 'not_cancellable', 'only active appointments can be cancelled');
    }
    const prev = { status: appt.status, start_at: appt.start_at, end_at: appt.end_at };
    await client.query('UPDATE appointments SET status = $1, version = version + 1, updated_at = NOW() WHERE id = $2', ['cancelled', appointment_id]);
    await client.query(
      `INSERT INTO appointment_events (appointment_id, actor, action, previous_values, new_values)
       VALUES ($1, $2, 'cancelled', $3, $4)`,
      [appointment_id, actor || null, JSON.stringify(prev), JSON.stringify({ status: 'cancelled' })]
    );
    // Calendar outbox: cancel main + travel for this slot, same tx.
    // Phone Calls (skip_travel=true): no travel event to cancel.
    const cancelledAppt = (await client.query('SELECT * FROM appointments WHERE id = $1', [appointment_id])).rows[0];
    await calendarOutbox.enqueueCancel(client, cancelledAppt, cancelledAppt.version, isPhoneCallAppointment(cancelledAppt));
    if (typeof opts.onWrite === 'function') await opts.onWrite(client, null, cancelledAppt.lead_id);

    await client.query('COMMIT');
    return { ok: true, appointment_id };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    if (e instanceof BookingError) throw e;
    throw new BookingError(500, 'cancel_failed', e.message);
  } finally {
    client.release();
  }
}

/**
 * supersedeAppointment — close out an active appointment as 'completed'
 * because a DIFFERENT appointment now represents the real, current
 * engagement with this lead (see promoteFollowUpToAppointment below).
 *
 * Distinct from cancelAppointment: 'cancelled' means "this never happened /
 * was called off"; 'completed' means "this was a real appointment, it's
 * simply no longer the CURRENT one" — the historically accurate status for
 * an old appointment (e.g. Dec 2024) being superseded by a newly booked one
 * (e.g. Sep 2026) for the same lead. The old row is never deleted (appointments
 * are DB-immutable — see db/migrations/2026-08-crm-booking-core.sql) and
 * remains visible as appointment history.
 */
async function supersedeAppointment(appointment_id, actor, opts) {
  opts = opts || {};
  await ready();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM appointments WHERE id = $1 FOR UPDATE', [appointment_id]);
    const appt = r.rows[0];
    if (!appt) {
      await client.query('ROLLBACK');
      throw new BookingError(404, 'not_found', 'appointment not found');
    }
    if (!['scheduled', 'confirmed'].includes(appt.status)) {
      await client.query('ROLLBACK');
      throw new BookingError(409, 'not_supersedable', 'only active appointments can be superseded');
    }
    const prev = { status: appt.status, start_at: appt.start_at, end_at: appt.end_at };
    await client.query('UPDATE appointments SET status = $1, version = version + 1, updated_at = NOW() WHERE id = $2', ['completed', appointment_id]);
    await client.query(
      `INSERT INTO appointment_events (appointment_id, actor, action, previous_values, new_values)
       VALUES ($1, $2, 'updated', $3, $4)`,
      [appointment_id, actor || null, JSON.stringify(prev), JSON.stringify({ status: 'completed', reason: opts.reason || 'superseded by a newly booked appointment for this lead' })]
    );
    // Cancel any calendar event this old appointment may still hold —
    // idempotent no-op via the outbox if it never had one.
    const supersededAppt = (await client.query('SELECT * FROM appointments WHERE id = $1', [appointment_id])).rows[0];
    await calendarOutbox.enqueueCancel(client, supersededAppt, supersededAppt.version, isPhoneCallAppointment(supersededAppt));
    if (typeof opts.onWrite === 'function') await opts.onWrite(client, null, supersededAppt.lead_id);

    await client.query('COMMIT');
    return { ok: true, appointment_id, appointment: supersededAppt };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    if (e instanceof BookingError) throw e;
    throw new BookingError(500, 'supersede_failed', e.message);
  } finally {
    client.release();
  }
}

async function rescheduleAppointment(appointment_id, { new_start_at, duration_override_minutes, appointment_type_id, actor, skip_travel, override_conflict, override_actor, onWrite }) {
  await ready();
  if (!new_start_at) throw new BookingError(400, 'new_start_at_required', 'new_start_at is required');
  assertNotPhoneCall(skip_travel);
  validateDurationOverride(duration_override_minutes);

  // ── Pre-transaction Google conflict check (network I/O — never inside the
  // transaction). A light, unlocked read just to resolve type/duration for
  // the check; the authoritative, lock-protected read happens below.
  const peek = await query('SELECT appointment_type_id, duration_override_minutes, lead_id FROM appointments WHERE id = $1', [appointment_id]);
  if (peek.rows[0]) {
    const peekTypeId = appointment_type_id || peek.rows[0].appointment_type_id;
    const peekType = await getType(peekTypeId);
    if (peekType) {
      const peekDuration = resolveDuration(peekType, duration_override_minutes != null ? duration_override_minutes : peek.rows[0].duration_override_minutes);
      const peekStart = new Date(new_start_at);
      const peekEnd = new Date(peekStart.getTime() + peekDuration * 60 * 1000);
      await assertNoGoogleConflict(peekStart, peekEnd, null, override_conflict, peek.rows[0].lead_id);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM appointments WHERE id = $1 FOR UPDATE', [appointment_id]);
    const old = r.rows[0];
    if (!old) {
      await client.query('ROLLBACK');
      throw new BookingError(404, 'not_found', 'appointment not found');
    }
    if (!['scheduled', 'confirmed'].includes(old.status)) {
      await client.query('ROLLBACK');
      throw new BookingError(409, 'not_reschedulable', 'only active appointments can be rescheduled');
    }
    if (isPhoneCallAppointment(old)) {
      // A legacy Phone Call row is not a real appointment: moving it must go
      // through the follow-up (routes/leads.js converts it), never re-book it.
      await client.query('ROLLBACK');
      throw new BookingError(422, 'phone_call_is_follow_up',
        'This is a legacy Phone Call booking. Reschedule the call as a follow-up (follow_up_type "Phone Call").');
    }

    // PRODUCTION FIX (December 2026 "Saleem Sheriff" incident): the Follow-Up ->
    // Appointment sync (lib/booking/followUpAppointmentSync.js) only ever ran
    // one direction — editing the Follow-Up could move the Appointment, but
    // rescheduling the Appointment directly (this function, via the
    // Appointment editor or the generic /bookings reschedule route) never
    // touched the Follow-Up, leaving it silently stale and triggering a false
    // "doesn't match" warning (routes/leads.js#followUpAppointmentMismatch).
    // Fix: read the lead's CURRENT follow-up (locked, so a concurrent
    // follow-up edit can't race this), and if it is a dated Meeting whose
    // date/time is an EXACT match of the OLD appointment's current date/time
    // (i.e. this follow-up is tracking the exact appointment being moved —
    // never a coincidental match on an unrelated future date), move it to
    // the NEW date/time in the same transaction below. An independent
    // follow-up that never matched the old appointment (Murray Davis's
    // shape — a Phone Call, or a Meeting on an unrelated date) is never
    // touched, by construction: the comparison can only match the one
    // follow-up that actually represented this exact appointment.
    const oldLocal = isoToLaParts(old.start_at, old.timezone);
    const leadForFollowUp = (await client.query(
      'SELECT id, follow_up_date, follow_up_time, follow_up_type, follow_up_status FROM leads WHERE id = $1 FOR UPDATE', [old.lead_id]
    )).rows[0];
    const followUpTracksOld = !!leadForFollowUp
      && leadForFollowUp.follow_up_type === 'Meeting'
      && !!leadForFollowUp.follow_up_date
      && String(leadForFollowUp.follow_up_date).slice(0, 10) === oldLocal.date
      && (leadForFollowUp.follow_up_time ? String(leadForFollowUp.follow_up_time).slice(0, 5) : null) === oldLocal.hhmmColon;

    // Flip old to 'rescheduled' (excluded from active constraint immediately).
    const prev = { status: old.status, start_at: old.start_at, end_at: old.end_at, appointment_type_id: old.appointment_type_id };
    await client.query('UPDATE appointments SET status = $1, version = version + 1, updated_at = NOW() WHERE id = $2', ['rescheduled', old.id]);
    await client.query(
      `INSERT INTO appointment_events (appointment_id, actor, action, previous_values, new_values)
       VALUES ($1, $2, 'rescheduled', $3, $4)`,
      [old.id, actor || null, JSON.stringify(prev), JSON.stringify({ status: 'rescheduled' })]
    );
    // Calendar outbox (Phase 2): cancel old slot's main + travel, same tx.
    const oldRow = (await client.query('SELECT * FROM appointments WHERE id = $1', [old.id])).rows[0];
    await calendarOutbox.enqueueCancel(client, oldRow, oldRow.version, isPhoneCallAppointment(oldRow));
    // Every rescheduled appointment is a real Site Visit (buffer + travel).
    skip_travel = false;

    // New appointment.
    const typeId = appointment_type_id || old.appointment_type_id;
    const type = await getType(typeId);
    if (!type) {
      await client.query('ROLLBACK');
      throw new BookingError(400, 'invalid_appointment_type', 'appointment_type_id not found');
    }
    const duration = resolveDuration(type, duration_override_minutes != null ? duration_override_minutes : old.duration_override_minutes);
    const start = new Date(new_start_at);
    const end = new Date(start.getTime() + duration * 60 * 1000);
    // Phone Calls (skip_travel=true): no travel buffer. Meetings: 1hr before/after.
    // busyWindow() is what gets STORED (busy_range) — the conflict CHECK uses
    // the actual, unbuffered [start, end] (see assertSlotFree's doc comment).
    const bufferMinutes = await getTravelBufferMinutes();
    const { busyStart, busyEnd } = busyWindow(start, end, skip_travel, bufferMinutes);
    const slot = await assertSlotFree(client, old.owner_id, start, end, old.id, override_conflict, old.lead_id);
    let appt;
    try {
      const ins = await client.query(
        `INSERT INTO appointments
           (lead_id, owner_id, appointment_type_id, start_at, end_at,
            duration_override_minutes, timezone, busy_range, status, idempotency_key, calendar_sync_status,
            override_conflict)
         VALUES ($1,$2,$3,$4,$5,$6,$7,tstzrange($8,$9,'[)'), 'scheduled', $10, 'pending', $11)
         RETURNING *`,
        [
          old.lead_id, old.owner_id, typeId,
          start.toISOString(), end.toISOString(),
          duration_override_minutes != null ? Number(duration_override_minutes) : null,
          old.timezone,
          busyStart.toISOString(), busyEnd.toISOString(),
          `${old.idempotency_key}:rs:${old.version || 1}`,
          !!override_conflict,
        ]
      );
      appt = ins.rows[0];
      await recordOverride(client, appt.id, override_conflict, override_actor, slot.conflicts);
    } catch (e) {
      if (e.code === '23P01') {
        await client.query('ROLLBACK');
        throw new BookingError(409, 'slot_conflict', 'the new slot conflicts with an existing active appointment');
      }
      throw e;
    }
    await client.query(
      `INSERT INTO appointment_events (appointment_id, actor, action, new_values)
       VALUES ($1, $2, 'created', $3)`,
      [appt.id, actor || null, JSON.stringify({ rescheduled_from: old.id, start_at: appt.start_at, end_at: appt.end_at, duration_minutes: duration })]
    );
    // Calendar outbox: create main + travel for the new slot, same tx.
    const newLead = (await client.query('SELECT * FROM leads WHERE id = $1', [old.lead_id])).rows[0];
    const newOwner = (await client.query('SELECT * FROM owners WHERE id = $1', [old.owner_id])).rows[0];
    await calendarOutbox.enqueueCreate(client, appt, newLead, newOwner.email, !!skip_travel);

    // Reverse sync (see the comment above `followUpTracksOld`): move the
    // Follow-Up to mirror the rescheduled appointment's new date/time —
    // never its type (a Meeting stays a Meeting; this never creates a new
    // follow-up, only relocates an existing tracking one), and never when
    // the follow-up is already marked completed (a completed follow-up is
    // historical and is never silently reopened by an unrelated reschedule).
    let followUpSyncedToNewTime = false;
    if (followUpTracksOld && leadForFollowUp.follow_up_status !== 'completed') {
      const newLocal = isoToLaParts(appt.start_at, appt.timezone);
      await client.query(
        `UPDATE leads SET follow_up_date = $1, follow_up_time = $2, updated_at = NOW() WHERE id = $3`,
        [newLocal.date, newLocal.hhmmColon, old.lead_id]
      );
      await client.query(
        `INSERT INTO activities (lead_id, type, content, author, source)
         VALUES ($1, 'note', $2, $3, 'manual')`,
        [old.lead_id,
          `Follow-Up automatically moved to match the rescheduled Appointment (now ${newLocal.date} ${newLocal.hhmmColon}).`,
          'system:follow-up-appointment-sync']
      );
      followUpSyncedToNewTime = true;
    }

    if (typeof onWrite === 'function') await onWrite(client, appt, old.lead_id);

    await client.query('COMMIT');
    return { ok: true, old_id: old.id, appointment: appt, follow_up_synced: followUpSyncedToNewTime };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    if (e instanceof BookingError) throw e;
    throw new BookingError(500, 'reschedule_failed', e.message);
  } finally {
    client.release();
  }
}

// updateAppointment — scoped PATCH (D4). Permits only: owner, appointment_type,
// duration_override_minutes, status (confirm/complete/no_show transitions).
// start_at is NOT mutable here (use reschedule). When the effective duration
// changes, busy_range + end_at are recomputed in the same transaction and the
// active EXCLUDE constraint re-validates. Emits immutable appointment_events:
// 'updated' (umbrella) + 'owner_changed'/'appointment_type_changed'/
// 'duration_changed'/'status_changed' as applicable. No second active appointment.
async function updateAppointment(appointment_id, patch, actor) {
  await ready();
  const { owner_id, owner_email, owner_display_name, appointment_type_id, duration_override_minutes, status } = patch || {};
  validateDurationOverride(duration_override_minutes);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query('SELECT * FROM appointments WHERE id = $1 FOR UPDATE', [appointment_id]);
    const appt = r.rows[0];
    if (!appt) {
      await client.query('ROLLBACK');
      throw new BookingError(404, 'not_found', 'appointment not found');
    }
    if (!['scheduled', 'confirmed'].includes(appt.status)) {
      await client.query('ROLLBACK');
      throw new BookingError(409, 'not_updatable', 'only active appointments can be updated');
    }

    const changes = {};
    let newOwnerId = appt.owner_id;
    let newTypeId = appt.appointment_type_id;
    let newDurationOverride = appt.duration_override_minutes;

    if (owner_id != null || owner_email != null) {
      const newOwner = await resolveOwnerClient(client, { owner_id, owner_email, owner_display_name });
      if (String(newOwner.id) !== String(appt.owner_id)) {
        changes.owner = { prev: appt.owner_id, new: newOwner.id };
        newOwnerId = newOwner.id;
      }
    }
    if (appointment_type_id != null && String(appointment_type_id) !== String(appt.appointment_type_id)) {
      const t = await getType(appointment_type_id);
      if (!t) {
        await client.query('ROLLBACK');
        throw new BookingError(400, 'invalid_appointment_type', 'appointment_type_id not found');
      }
      changes.appointment_type = { prev: appt.appointment_type_id, new: appointment_type_id };
      newTypeId = appointment_type_id;
    }
    if (duration_override_minutes !== undefined) {
      const newVal = duration_override_minutes == null ? null : Number(duration_override_minutes);
      if (newVal !== appt.duration_override_minutes) {
        changes.duration_override = { prev: appt.duration_override_minutes, new: newVal };
        newDurationOverride = newVal;
      }
    }
    if (status != null && status !== appt.status) {
      const allowed = { scheduled: ['confirmed', 'completed', 'no_show'], confirmed: ['scheduled', 'completed', 'no_show'] };
      const allow = allowed[appt.status];
      if (!allow || !allow.includes(status)) {
        await client.query('ROLLBACK');
        throw new BookingError(400, 'invalid_status_transition', `cannot transition ${appt.status} -> ${status} via PATCH; use cancel/reschedule endpoints for those`);
      }
      changes.status = { prev: appt.status, new: status };
    }

    const oldType = await getType(appt.appointment_type_id);
    const newType = newTypeId !== appt.appointment_type_id ? await getType(newTypeId) : oldType;
    const oldEffDur = appt.duration_override_minutes != null ? appt.duration_override_minutes : (oldType ? oldType.default_duration_minutes : 60);
    const newEffDur = newDurationOverride != null ? newDurationOverride : (newType ? newType.default_duration_minutes : 60);
    const durationChanged = oldEffDur !== newEffDur;
    // Phone Call vs Meeting (travel buffer) comes from the appointment itself.
    const isPhoneCall = isPhoneCallAppointment(appt);

    if (!Object.keys(changes).length && !durationChanged) {
      await client.query('ROLLBACK');
      return { ok: true, unchanged: true, appointment: appt };
    }

    const sets = ['updated_at = NOW()', 'version = version + 1'];
    const vals = [];
    let p = 1;
    if (changes.owner) { sets.push(`owner_id = $${p}`); vals.push(newOwnerId); p++; }
    if (changes.appointment_type) { sets.push(`appointment_type_id = $${p}`); vals.push(newTypeId); p++; }
    if (changes.duration_override) { sets.push(`duration_override_minutes = $${p}`); vals.push(newDurationOverride); p++; }
    if (changes.status) { sets.push(`status = $${p}`); vals.push(changes.status.new); p++; }
    if (durationChanged) {
      const start = new Date(appt.start_at);
      const end = new Date(start.getTime() + newEffDur * 60 * 1000);
      // busyWindow() is what gets STORED (busy_range) — the conflict CHECK
      // uses the actual, unbuffered [start, end] (see assertSlotFree's doc
      // comment); passing the buffered window here double-buffers the check.
      const bufferMinutes = await getTravelBufferMinutes();
      const { busyStart, busyEnd } = busyWindow(start, end, isPhoneCall, bufferMinutes);
      await assertSlotFree(client, newOwnerId, start, end, appt.id, false, appt.lead_id);
      sets.push(`end_at = $${p}`); vals.push(end.toISOString()); p++;
      sets.push(`busy_range = tstzrange($${p}, $${p + 1}, '[)')`); vals.push(busyStart.toISOString(), busyEnd.toISOString()); p += 2;
    }
    vals.push(appointment_id);
    let updated;
    try {
      await client.query(`UPDATE appointments SET ${sets.join(', ')} WHERE id = $${p}`, vals);
      const u = await client.query('SELECT * FROM appointments WHERE id = $1', [appointment_id]);
      updated = u.rows[0];
    } catch (e) {
      if (e.code === '23P01') {
        await client.query('ROLLBACK');
        throw new BookingError(409, 'slot_conflict', 'updated busy_range conflicts with an existing active appointment');
      }
      throw e;
    }

    const prevAll = {}, newAll = {};
    for (const k of Object.keys(changes)) { prevAll[k] = changes[k].prev; newAll[k] = changes[k].new; }
    if (durationChanged) { prevAll.duration_minutes = oldEffDur; newAll.duration_minutes = newEffDur; }

    await client.query(
      `INSERT INTO appointment_events (appointment_id, actor, action, previous_values, new_values) VALUES ($1, $2, 'updated', $3, $4)`,
      [appointment_id, actor || null, JSON.stringify(prevAll), JSON.stringify(newAll)]
    );
    if (changes.owner) {
      await client.query(
        `INSERT INTO appointment_events (appointment_id, actor, action, previous_values, new_values) VALUES ($1, $2, 'owner_changed', $3, $4)`,
        [appointment_id, actor || null, JSON.stringify({ owner_id: changes.owner.prev }), JSON.stringify({ owner_id: changes.owner.new })]
      );
    }
    if (changes.appointment_type) {
      await client.query(
        `INSERT INTO appointment_events (appointment_id, actor, action, previous_values, new_values) VALUES ($1, $2, 'appointment_type_changed', $3, $4)`,
        [appointment_id, actor || null, JSON.stringify({ appointment_type_id: changes.appointment_type.prev }), JSON.stringify({ appointment_type_id: changes.appointment_type.new })]
      );
    }
    if (durationChanged) {
      await client.query(
        `INSERT INTO appointment_events (appointment_id, actor, action, previous_values, new_values) VALUES ($1, $2, 'duration_changed', $3, $4)`,
        [appointment_id, actor || null, JSON.stringify({ minutes: oldEffDur }), JSON.stringify({ minutes: newEffDur })]
      );
    }
    if (changes.status) {
      await client.query(
        `INSERT INTO appointment_events (appointment_id, actor, action, previous_values, new_values) VALUES ($1, $2, 'status_changed', $3, $4)`,
        [appointment_id, actor || null, JSON.stringify({ status: changes.status.prev }), JSON.stringify({ status: changes.status.new })]
      );
    }

    // Calendar outbox: refresh the Google event when event-relevant
    // fields change (owner / appointment_type / duration). Status-only changes
    // do NOT touch Google (preserves existing behavior). Same tx as the mutation.
    const eventRelevant = !!(changes.owner || changes.appointment_type || durationChanged);
    if (eventRelevant) {
      const updAppt = (await client.query('SELECT * FROM appointments WHERE id = $1', [appointment_id])).rows[0];
      const updLead = (await client.query('SELECT * FROM leads WHERE id = $1', [updAppt.lead_id])).rows[0];
      const updOwner = (await client.query('SELECT * FROM owners WHERE id = $1', [updAppt.owner_id])).rows[0];
      await calendarOutbox.enqueueUpdate(client, updAppt, updLead, updOwner.email, updAppt.version, isPhoneCall);
    }

    await client.query('COMMIT');
    return { ok: true, unchanged: false, appointment: updated };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    if (e instanceof BookingError) throw e;
    throw new BookingError(500, 'update_failed', e.message);
  } finally {
    client.release();
  }
}

// createAppointmentForLead — book the FIRST active appointment for an existing
// lead (Lead Detail → Schedule → Appointment). A lead has at most one active
// appointment; changing it goes through rescheduleAppointment.
async function createAppointmentForLead({ lead_id, start_at, skip_travel, appointment_type_id, duration_override_minutes,
  actor, override_conflict, override_actor, onWrite }) {
  await ready();
  if (!lead_id) throw new BookingError(400, 'lead_id_required', 'lead_id is required');
  if (!start_at) throw new BookingError(400, 'start_at_required', 'start_at is required');
  assertNotPhoneCall(skip_travel);
  validateDurationOverride(duration_override_minutes);

  // ── Pre-transaction Google conflict check (network I/O — never inside the
  // transaction). Resolves type/duration the same way the transaction below
  // does (falling back to the default active type when none is given) — the
  // Google calendar is a single shared calendar (not owner-scoped), so no
  // lead/owner lock is needed for this check.
  let peekTypeId = appointment_type_id;
  if (!peekTypeId) {
    const t = await query("SELECT id FROM appointment_types WHERE is_active = true ORDER BY (name = 'Consultation') DESC, name LIMIT 1");
    peekTypeId = t.rows[0] && t.rows[0].id;
  }
  const peekType = peekTypeId ? await getType(peekTypeId) : null;
  if (peekType) {
    const peekDuration = resolveDuration(peekType, duration_override_minutes);
    const peekStart = new Date(start_at);
    const peekEnd = new Date(peekStart.getTime() + peekDuration * 60 * 1000);
    await assertNoGoogleConflict(peekStart, peekEnd, null, override_conflict, lead_id);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lr = await client.query('SELECT * FROM leads WHERE id = $1 FOR UPDATE', [lead_id]);
    const lead = lr.rows[0];
    if (!lead) { await client.query('ROLLBACK'); throw new BookingError(404, 'not_found', 'lead not found'); }
    if (!lead.owner_id) { await client.query('ROLLBACK'); throw new BookingError(400, 'owner_required', 'assign the lead to an owner before booking an appointment'); }
    const active = await client.query(
      "SELECT id FROM appointments WHERE lead_id = $1 AND status IN ('scheduled','confirmed') LIMIT 1", [lead_id]);
    if (active.rows[0]) {
      await client.query('ROLLBACK');
      throw new BookingError(409, 'appointment_exists', 'this lead already has an active appointment — reschedule it instead',
        { appointment_id: active.rows[0].id });
    }
    let typeId = appointment_type_id;
    if (!typeId) {
      const t = await client.query(
        "SELECT id FROM appointment_types WHERE is_active = true ORDER BY (name = 'Consultation') DESC, name LIMIT 1");
      typeId = t.rows[0] && t.rows[0].id;
    }
    const type = typeId ? await getType(typeId) : null;
    if (!type) { await client.query('ROLLBACK'); throw new BookingError(400, 'invalid_appointment_type', 'no active appointment type'); }
    const duration = resolveDuration(type, duration_override_minutes);
    const start = new Date(start_at);
    const end = new Date(start.getTime() + duration * 60 * 1000);
    // busyWindow() is what gets STORED (busy_range) — the conflict CHECK uses
    // the actual, unbuffered [start, end] (see assertSlotFree's doc comment).
    const bufferMinutes = await getTravelBufferMinutes();
    const { busyStart, busyEnd } = busyWindow(start, end, skip_travel, bufferMinutes);
    const slot = await assertSlotFree(client, lead.owner_id, start, end, null, override_conflict, lead.id);
    const ins = await client.query(
      `INSERT INTO appointments
         (lead_id, owner_id, appointment_type_id, start_at, end_at,
          duration_override_minutes, timezone, busy_range, status, idempotency_key, calendar_sync_status,
          override_conflict)
       VALUES ($1,$2,$3,$4,$5,$6,'America/Los_Angeles',tstzrange($7,$8,'[)'), 'scheduled', $9, 'pending', $10)
       RETURNING *`,
      [lead_id, lead.owner_id, typeId, start.toISOString(), end.toISOString(),
       duration_override_minutes != null ? Number(duration_override_minutes) : null,
       busyStart.toISOString(), busyEnd.toISOString(),
       `lead-appt:${lead_id}:${start.toISOString()}:${crypto.randomUUID()}`,
       !!override_conflict]
    );
    const appt = ins.rows[0];
    await recordOverride(client, appt.id, override_conflict, override_actor, slot.conflicts);
    await client.query(
      `INSERT INTO appointment_events (appointment_id, actor, action, new_values)
       VALUES ($1, $2, 'created', $3)`,
      [appt.id, actor || null, JSON.stringify({
        start_at: appt.start_at, end_at: appt.end_at, appointment_type_id: typeId, duration_minutes: duration,
        owner_id: lead.owner_id, lead_id, kind: skip_travel ? 'Phone Call' : 'Meeting',
        override_conflict: !!override_conflict, override_actor: override_actor || null,
      })]
    );
    const owner = (await client.query('SELECT * FROM owners WHERE id = $1', [lead.owner_id])).rows[0];
    await calendarOutbox.enqueueCreate(client, appt, lead, owner && owner.email, !!skip_travel);
    if (typeof onWrite === 'function') await onWrite(client, appt, lead_id);
    // "Canceled – Waiting for Reschedule" (December 2026) — the rep
    // booking a genuine new appointment for this lead is exactly the
    // signal that resolves that waiting state. Narrowly scoped to the
    // EXACT literal (never a fuzzy/partial match) and to the lead's status
    // as read under THIS transaction's own FOR UPDATE lock above, so a
    // lead already moved to some other status (e.g. a rep separately set
    // it to 'Proposal Sent' first) is never silently overwritten.
    if (lead.status === CANCELED_WAITING_RESCHEDULE_STATUS) {
      await client.query(
        `UPDATE leads SET status = 'Appointment scheduled', updated_at = NOW() WHERE id = $1`,
        [lead_id]
      );
    }
    await client.query('COMMIT');
    return { ok: true, appointment: appt };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    if (e instanceof BookingError) throw e;
    if (e && e.code === 'invalid_duration') throw new BookingError(400, 'invalid_duration', e.message);
    throw new BookingError(500, 'booking_failed', e.message);
  } finally {
    client.release();
  }
}

/**
 * promoteFollowUpToAppointment — a dated Meeting Follow-Up that a human has
 * confirmed actually represents this lead's real, current appointment
 * becomes the canonical Appointment. Any existing active appointment for
 * the lead is superseded (marked 'completed', kept as history — see
 * supersedeAppointment) rather than silently overwritten or deleted, since
 * appointments are DB-immutable. The Follow-Up fields are then cleared,
 * since the appointment now represents that fact — this is NOT automatic/
 * inferred: it must be invoked per-lead, by a human who has confirmed the
 * Follow-Up genuinely duplicates/represents the real booking (see
 * routes/leads.js's route and scripts/auditAppointmentFollowUp.js's
 * --promote flag, both of which require an explicit actor/confirmation —
 * this function itself performs no such judgment, it only executes it).
 *
 * Phone Call follow-ups can NEVER be promoted: a Phone Call is a follow-up
 * reminder, never an appointment (assertNotPhoneCall — the same rule
 * createAppointmentForLead itself enforces). Attempting to promote one is
 * rejected, not silently no-op'd, so the caller/UI can tell the human why.
 *
 * Never silently applied to every DIVERGENT case found by the audit tool:
 * a genuinely independent future Follow-Up (e.g. "call to confirm Tuesday"
 * on top of a real Monday appointment) must never be promoted — only call
 * this when the Follow-Up IS the appointment, not a separate action.
 */
async function promoteFollowUpToAppointment(lead_id, actor, opts) {
  opts = opts || {};
  await ready();
  if (!lead_id) throw new BookingError(400, 'lead_id_required', 'lead_id is required');

  const leadRow = (await query('SELECT * FROM leads WHERE id = $1', [lead_id])).rows[0];
  if (!leadRow) throw new BookingError(404, 'not_found', 'lead not found');
  if (leadRow.follow_up_type === 'Phone Call') {
    throw new BookingError(422, 'phone_call_is_follow_up', 'A Phone Call is a follow-up, not an appointment, and can never be promoted to one.');
  }
  if (!leadRow.follow_up_date || leadRow.follow_up_type !== 'Meeting') {
    throw new BookingError(400, 'no_promotable_follow_up', 'this lead has no dated Meeting follow-up to promote');
  }

  const activeRow = (await query(
    "SELECT id FROM appointments WHERE lead_id = $1 AND status IN ('scheduled','confirmed') LIMIT 1", [lead_id]
  )).rows[0];

  let superseded = null;
  if (activeRow) {
    const s = await supersedeAppointment(activeRow.id, actor, {
      reason: `superseded: lead's Follow-Up (${leadRow.follow_up_type} on ${leadRow.follow_up_date}) was promoted to the canonical appointment`,
    });
    superseded = s.appointment;
  }

  const startAt = toUtcIso(leadRow.follow_up_date, leadRow.follow_up_time || '09:00',
    opts.timezone || await require('../companyConfig').getTimezone());
  let created;
  try {
    created = await createAppointmentForLead({
      lead_id, start_at: startAt, skip_travel: false, // only 'Meeting' reaches here — see the Phone Call rejection above
      duration_override_minutes: opts.duration_override_minutes, actor,
      override_conflict: opts.override_conflict, override_actor: opts.override_conflict ? actor : null,
      onWrite: opts.onWrite,
    });
  } catch (e) {
    // The old appointment is already superseded (a safe, terminal, historically
    // accurate state) even if the new booking fails (e.g. a real conflict) —
    // never leave the lead with zero path forward; the caller sees the real
    // booking error and can retry promotion once resolved.
    throw e;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE leads SET follow_up_date = NULL, follow_up_time = NULL, follow_up_type = NULL, follow_up_status = NULL, updated_at = NOW()
        WHERE id = $1`, [lead_id]
    );
    await client.query(
      `INSERT INTO activities (lead_id, type, content, author, source) VALUES ($1, 'note', $2, $3, 'manual')`,
      [lead_id, `Promoted Follow-Up (${leadRow.follow_up_type} on ${leadRow.follow_up_date}${leadRow.follow_up_time ? ' at ' + leadRow.follow_up_time : ''}) to the canonical Appointment.` +
        (superseded ? ` Previous appointment (${new Date(superseded.start_at).toISOString().slice(0, 10)}) marked completed — kept as history.` : ''),
        actor || 'system']
    );
    await client.query('COMMIT');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* noop */ }
    // The appointment itself is already created and committed — a failure
    // here only means the follow-up mirror/activity note didn't clear/write;
    // surface it, but the canonical Appointment is correct and real either way.
    throw new BookingError(500, 'promote_followup_cleanup_failed', e.message, { appointment: created.appointment });
  } finally {
    client.release();
  }

  return { ok: true, appointment: created.appointment, superseded };
}

// ── Booking confirmation SMS (post-commit, best-effort) ─────────────────────
// Extracts the appointment's LOCAL date/time (in its own stored timezone,
// DST-correct via Intl, never the UTC instant) for lib/smsTemplates.js —
// the same "real appointment start, never the travel buffer" rule the
// existing email reminders already follow (lib/reminderTime.js).
function localDateTimeParts(utcDate, tz) {
  const d = new Date(utcDate);
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return { date, time };
}

// NOT YET APPROVED FOR PRODUCTION ACTIVATION — gated on enabled_modules.sms
// (defaults off) exactly like every other automated SMS send in this
// codebase. Idempotency is inherited for free from createBooking's own
// idempotency_key mechanism: this only ever runs on the genuine `idempotent:
// false` branch, never on a replayed/duplicate booking request.
async function sendBookingConfirmationSmsBestEffort(lead, appt) {
  try {
    // SEPARATE from enabled_modules.sms (which already gates the EXISTING
    // manual Lead Detail compose panel and may already be true in
    // production) — this is its own, independent kill switch so merging and
    // deploying this new automated-send code can never itself start real
    // customer sends. Defaults unset/false. An operator must explicitly set
    // SMS_AUTOMATED_REMINDERS_ENABLED=true, a deliberate second step after
    // this code is deployed, before ANY automated confirmation/reminder SMS
    // goes out. See CLAUDE.md's "Reminders" section for the identical
    // REMINDER_DRY_RUN precedent this mirrors.
    if (process.env.SMS_AUTOMATED_REMINDERS_ENABLED !== 'true') return;
    const companyConfig = require('../companyConfig');
    if (!(await companyConfig.isModuleEnabled('sms'))) return;
    if (!appt || !appt.start_at) return;
    if (!lead || !lead.phone || lead.sms_consent !== true) return; // smsService re-checks this; short-circuits a pointless DB round trip otherwise
    const smsService = require('../smsService');
    const smsTemplates = require('../smsTemplates');
    const tz = appt.timezone || await companyConfig.getTimezone();
    const { date, time } = localDateTimeParts(appt.start_at, tz);
    const cfg = await companyConfig.getCompanyConfig();
    const body = smsTemplates.bookingConfirmation({
      firstName: lead.first_name || 'there',
      appt: { date, time },
      company: { name: cfg.company_name || undefined, website: cfg.company_website || undefined },
      locale: cfg.locale,
    });
    await smsService.sendSms({ leadId: lead.id, body, sentBy: 'system:booking_confirmation' });
  } catch (e) {
    // SmsError for consent/opt-out/quiet-hours/not-configured is expected and
    // non-fatal here — smsService is the single source of truth for whether
    // a send is allowed; this call site never second-guesses or retries it.
    console.warn('[booking] confirmation SMS not sent:', e.message);
  }
}

// ── Booking confirmation EMAIL (post-commit, best-effort) ───────────────────
// November 2026 — approved six-customer-email schedule's FIRST touchpoint
// ("Immediately when the appointment is scheduled — confirmation with
// appointment date and time"). Mirrors sendBookingConfirmationSmsBestEffort
// exactly in shape and idempotency: called from the SAME post-commit `.then()`
// block, gated on the SAME `!result.idempotent && result.appointment` check,
// so a replayed/idempotent booking request (createBooking's own
// idempotency_key mechanism) never double-sends — no separate dedup logic
// needed here. createBooking only ever produces a real Meeting/Site-Visit
// appointment (never a Phone Call — see CLAUDE.md "A Phone Call is never an
// appointment"), so this always uses the Meeting template, unconditionally.
//
// NOT YET APPROVED FOR PRODUCTION ACTIVATION — gated behind its OWN,
// independent, off-by-default kill switch (EMAIL_BOOKING_CONFIRMATION_ENABLED)
// so merging/deploying this code can never itself start real sends, mirroring
// this codebase's SMS_AUTOMATED_REMINDERS_ENABLED precedent. Deliberately a
// SEPARATE flag from EMAIL_EXTENDED_REMINDERS_ENABLED (lib/reminderEngine.js) —
// "send a confirmation now" and "send 48h/24h reminders later" are
// independent activation decisions, per this codebase's established "one
// flag per independent concern" doctrine (e.g. SMS_AUTOMATED_REMINDERS_ENABLED
// vs SMS_REPLY_NOTIFICATIONS_ENABLED).
//
// Reuses the customer's EXISTING opt-out mechanism for email
// (`lead.customer_reminders_disabled`) — the same gate sendWindowEmails in
// lib/reminderEngine.js already checks for every other customer email; there
// is no email equivalent of SMS's per-send sms_consent column, by design
// (email reminders have always been sent whenever a lead has an email and
// hasn't opted out, unchanged by this addition).
async function sendBookingConfirmationEmailBestEffort(lead, appt) {
  try {
    if (process.env.EMAIL_BOOKING_CONFIRMATION_ENABLED !== 'true') return;
    if (!appt || !appt.start_at) return;
    // CRM repair item 10 (November 2026): Master OR the Email-specific
    // override each independently stop this customer-facing email — see
    // lib/smsService.js's sendSms gate for the matching SMS-side control.
    if (!lead || !lead.email || lead.customer_reminders_disabled || lead.customer_email_reminders_disabled) return;

    const companyConfig = require('../companyConfig');
    const notificationRecipients = require('../notificationRecipients');
    const emails = require('../reminderEmails');
    const emailService = require('../emailService');

    const tz = appt.timezone || await companyConfig.getTimezone();
    const { date: dateStr, time: timeStr } = localDateTimeParts(appt.start_at, tz);
    const cfg = await companyConfig.getCompanyConfig();
    const time = require('../reminderTime');
    const dateFormatted = time.formatDate(dateStr, cfg.locale);
    const timeFormatted = time.fmt12(timeStr);
    const companyName = cfg.company_name || 'EC Construction Group';
    const emailCompany = {
      name: companyName,
      phone: cfg.company_phone || '(310) 310-4108',
      phoneHref: cfg.company_phone ? `tel:${cfg.company_phone.replace(/\D/g, '')}` : 'tel:3103104108',
      email: cfg.company_email || 'office@ecconstructiongroup.com',
      website: cfg.company_website || 'https://ecconstructiongroup.com',
      websiteDisplay: (cfg.company_website || 'ecconstructiongroup.com').replace(/^https?:\/\//, ''),
      tagline: cfg.company_region
        ? `Licensed &amp; Insured &nbsp;·&nbsp; Serving ${cfg.company_region}`
        : 'Licensed &amp; Insured &nbsp;·&nbsp; Serving Southern &amp; Northern California',
    };
    const defaultOwner = await notificationRecipients.getDefaultOwner();
    const ownerDisplayName = lead.assigned_rep || defaultOwner.name || 'the office';
    const sender = await notificationRecipients.getSenderAddress();
    const fromName = await notificationRecipients.getSenderName();
    const address = [lead.property_address, lead.city].filter(Boolean).join(', ') || '';

    const subject = `Your Appointment is Confirmed — ${companyName}`;
    const htmlBody = emails.clientMeetingEmail({
      firstName: lead.first_name || 'there',
      date: dateFormatted, time: timeFormatted, address,
      projectType: lead.project_type || 'your project',
      ownerName: ownerDisplayName, label: 'your scheduled time',
      isCatchUp: true, // reuses the existing, already-approved "confirmed" wording
      company: emailCompany,
    });
    await emailService.send({
      to: lead.email, subject, htmlBody, fromName, fromAddress: sender,
      idempotencyKey: `booking-confirmation:${lead.id}:${appt.id}`,
    });
  } catch (e) {
    // Gmail credential/transport errors are logged, never thrown — a
    // confirmation-email failure must never fail or retry the booking itself.
    console.warn('[booking] confirmation email not sent:', e.message);
  }
}

module.exports = {
  createBooking, createAppointmentForLead, busyWindow, getTravelBufferMinutes, cancelAppointment, supersedeAppointment,
  rescheduleAppointment, updateAppointment, promoteFollowUpToAppointment, BookingError, hashRequest,
  // Exported for direct unit testing of the confirmation-send decision logic.
  sendBookingConfirmationSmsBestEffort, sendBookingConfirmationEmailBestEffort, localDateTimeParts,
};