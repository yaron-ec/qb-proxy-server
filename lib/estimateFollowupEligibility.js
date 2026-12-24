/* eslint-disable no-undef */
/**
 * estimateFollowupEligibility — the ONE place eligibility for the
 * automated 14-day estimate follow-up sequence is decided. Used at THREE
 * points, deliberately sharing this single implementation so the rules
 * can never drift between them:
 *   1. The "Confirm Estimate Sent" enrollment action.
 *   2. Immediately before every single send (lib/estimateFollowupEngine.js)
 *      — eligibility is re-checked fresh every time, never assumed to
 *      still hold from enrollment.
 *   3. The dry-run eligibility report (zero side effects).
 *
 * Deliberately does NOT infer estimate delivery from estimate creation,
 * import, or an appointment — none of those are reliable evidence a
 * customer actually received the estimate. The only accepted evidence is
 * the explicit, auditable "Confirm Estimate Sent" action
 * (estimate_followup_sequences.estimate_sent_confirmed_at/_by), which this
 * module does not itself create — it only requires that one already
 * exists before computing eligibility for an ongoing sequence.
 */
'use strict';

const db = require('../db/client');
const { TERMINAL_LOST_STATUSES } = require('./leadStatus');

// 'Sold' is a positive outcome deliberately excluded from
// TERMINAL_LOST_STATUSES (lib/leadStatus.js) — it's not "lost," but a
// customer who already bought has no reason to keep receiving
// "should I keep your project on my radar?" follow-ups about an estimate
// they already accepted.
const DISQUALIFYING_LEAD_STATUSES = new Set([...TERMINAL_LOST_STATUSES, 'Sold']);

/**
 * December 2026 "change orders for a Sold customer" requirement: a
 * proposal's `proposal_role` (lib/estimateFollowupEngine.js#enroll,
 * computed ONCE at enrollment time from the lead's status at that exact
 * moment, then FIXED/immutable thereafter — never re-derived later) picks
 * which disqualifying-status set applies to IT specifically:
 *   - 'original_sale' (the default/legacy value — every pre-existing row
 *     gets this) — the full DISQUALIFYING_LEAD_STATUSES set, UNCHANGED:
 *     Sold stops it, same as every lead status transition already did
 *     before this requirement existed.
 *   - 'additional_work' — a change order/addendum/additional-work
 *     proposal that first qualified while the lead was ALREADY Sold (see
 *     enroll()'s own role-derivation comment for why that one fact is
 *     what makes this classification reliable and honest, with no new
 *     document-type metadata invented). Lost/DNQ/Cancelled still
 *     disqualify it — the business owner's project relationship ending
 *     is still a real stop condition — but Sold itself, by definition,
 *     can never be the reason an 'additional_work' proposal stops, since
 *     it already WAS Sold when this proposal started.
 */
const TERMINAL_LOST_STATUS_SET = new Set(TERMINAL_LOST_STATUSES);
function disqualifyingStatusesForRole(proposalRole) {
  return proposalRole === 'additional_work' ? TERMINAL_LOST_STATUS_SET : DISQUALIFYING_LEAD_STATUSES;
}

// The only QuickBooks Estimate TxnStatus value this codebase treats as
// "still outstanding" (see server.js's own `allStatuses` scan list and
// routes/handoffEstimates.js). 'Accepted'/'Closed'/'Rejected' are all
// treated as no-longer-eligible — "active, not voided, deleted, declined,
// or superseded" per the explicit requirement; this is the best available
// real signal, since handoff_estimates has no separate void/delete flag.
const ELIGIBLE_ESTIMATE_STATUS = 'Pending';

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;

function isValidEmail(email) {
  return !!(email && EMAIL_RE.test(String(email).trim()));
}

/**
 * The actual edge — oldStatus not disqualifying, newStatus disqualifying —
 * never a re-fire on an edit that leaves an already-disqualifying lead's
 * status unchanged, and never a re-fire moving between two disqualifying
 * statuses (e.g. Lost -> DNQ). Mirrors lib/leadStatus.js#isEnteringTerminalLostStatus's
 * own edge-detection shape, but against DISQUALIFYING_LEAD_STATUSES (which
 * additionally includes 'Sold') rather than TERMINAL_LOST_STATUSES — kept
 * as its own function, never folded into leadStatus.js, since 'Sold'
 * entering this set must never affect appointment cancellation or Google
 * Contacts exclusion, only estimate-followup termination.
 */
function isEnteringDisqualifyingStatus(oldStatus, newStatus) {
  return DISQUALIFYING_LEAD_STATUSES.has(newStatus) && !DISQUALIFYING_LEAD_STATUSES.has(oldStatus);
}

/**
 * Checks BOTH estimate_followup_suppressions (this feature's own
 * unsubscribe table) AND email_hard_bounces (the universal,
 * permanently-undeliverable table every real send already consults via
 * lib/emailService.js). A real gap found and fixed here (December 2026,
 * auditing every automated email workflow against the Dec 14 campaign's
 * 268 suppressed addresses): this previously checked ONLY the
 * feature-scoped table, so a confirmed hard-bounced/synthetic-placeholder
 * lead could still be enrolled and show as eligible/active in the CRM
 * right up until the real send attempt refused it — the final send-time
 * gate always protected the ACTUAL delivery, but eligibility/enrollment
 * never reflected the real, already-known-bad state.
 */
async function isSuppressed(email) {
  if (!email) return false;
  const normalized = String(email).trim().toLowerCase();
  const { rows: featureRows } = await db.query(
    `SELECT 1 FROM estimate_followup_suppressions WHERE email = $1 LIMIT 1`,
    [normalized]
  );
  if (featureRows.length > 0) return true;
  const { rows: hardBounceRows } = await db.query(
    `SELECT 1 FROM email_hard_bounces WHERE status = 'active' AND lower(email) = $1 LIMIT 1`,
    [normalized]
  );
  return hardBounceRows.length > 0;
}

async function hasLiveSequence(leadId, excludeSequenceId) {
  const { rows } = await db.query(
    `SELECT id FROM estimate_followup_sequences
      WHERE lead_id = $1 AND status IN ('active', 'paused') AND id != COALESCE($2, '00000000-0000-0000-0000-000000000000'::uuid)`,
    [leadId, excludeSequenceId || null]
  );
  return rows.length > 0;
}

/**
 * Estimate-level companion to hasLiveSequence (November 2026 — closes the
 * cross-lead duplicate-estimate gap a production audit found for
 * HNDF-EST-10260: two different leads each matched to the same real
 * qb_estimate_id). This is the application-level pre-check; the actual,
 * concurrency-safe backstop is the partial unique index added in
 * db/migrations/2026-74-estimate-followup-estimate-level-dedup.sql — same
 * two-layer shape (pre-check + DB constraint) hasLiveSequence/the lead-level
 * index already use. `excludeSequenceId` lets a caller re-checking an
 * existing sequence's own continued eligibility ignore itself.
 */
async function hasLiveSequenceForEstimate(qbEstimateId, excludeSequenceId) {
  if (!qbEstimateId) return false;
  const { rows } = await db.query(
    `SELECT id FROM estimate_followup_sequences
      WHERE qb_estimate_id = $1 AND status IN ('active', 'paused') AND id != COALESCE($2, '00000000-0000-0000-0000-000000000000'::uuid)`,
    [qbEstimateId, excludeSequenceId || null]
  );
  return rows.length > 0;
}

/**
 * Resolves the correct proposal_role for a SPECIFIC qb_estimate_id —
 * inheriting it from the EARLIEST sequence ever created for that same
 * estimate id (any status: active/paused/completed/stopped), never
 * re-deriving it from the lead's CURRENT status on every enrollment
 * attempt. Closes a confirmed misclassification risk: proposal_role was
 * previously computed fresh as `lead.status === 'Sold' ? 'additional_work'
 * : 'original_sale'` at EVERY enrollment, including a re-enrollment for a
 * LATER REVISION of the ORIGINAL estimate (a SyncToken-bumped edit of the
 * SAME qb_estimate_id — see lib/estimateRevisionDetection.js's own
 * "revision = same id" design). If that original estimate's first
 * revision happened to be excluded (e.g. by the activation cutoff) and its
 * next revision wasn't synced/enrolled until AFTER the lead had already
 * become Sold (on the strength of that exact proposal, or any other), the
 * old logic would wrongly reclassify a REVISION OF THE ORIGINAL SALE
 * PROPOSAL as 'additional_work' — triggering the wrong (change-order-
 * worded) email template for a customer who is not receiving a NEW,
 * separate proposal at all, and incorrectly exempting that sequence from
 * Sold-triggered stops it should still be subject to (disqualifyingStatusesForRole
 * treats 'additional_work' as correctly NEVER stopped by Sold, since a
 * genuine change order legitimately continues after the sale it followed
 * — but an original-proposal revision misclassified this way would
 * inherit that same, wrong exemption).
 *
 * A genuinely independent, NEW change-order estimate is, by this
 * integration's own architecture, always a DIFFERENT qb_estimate_id (see
 * estimateRevisionDetection.js's header: QuickBooks/Handoff issue a
 * change order as its own transaction, not an edit of the original) — so
 * its OWN first-ever sequence correctly has no prior row to inherit from,
 * and correctly falls through to the lead-status-based derivation below,
 * unaffected by this fix. This uses only data this integration already
 * has on file — no new QuickBooks/Handoff call, no new integration.
 */
async function resolveProposalRole(qbEstimateId, leadStatus) {
  const fallback = leadStatus === 'Sold' ? 'additional_work' : 'original_sale';
  if (!qbEstimateId) return fallback;
  const { rows } = await db.query(
    `SELECT proposal_role FROM estimate_followup_sequences WHERE qb_estimate_id = $1
      ORDER BY created_at ASC LIMIT 1`,
    [qbEstimateId]
  );
  if (rows.length && rows[0].proposal_role) return rows[0].proposal_role;
  return fallback;
}

/**
 * Eligibility to START a brand-new sequence for a specific lead + estimate.
 * Pure read — no writes. Returns { eligible, reasons[], lead, estimate }.
 * `reasons` is always populated (even when eligible — it stays empty) so a
 * caller can surface exactly why a lead is or isn't eligible.
 */
async function checkEligibilityForEnrollment({ leadId, handoffEstimateId }) {
  const reasons = [];
  const { rows: leadRows } = await db.query(
    `SELECT id, first_name, last_name, email, status, owner_id, customer_reminders_disabled, project_type
       FROM leads WHERE id = $1`,
    [leadId]
  );
  const lead = leadRows[0] || null;
  if (!lead) {
    return { eligible: false, reasons: ['lead_not_found'], lead: null, estimate: null, proposalRole: null };
  }

  if (!isValidEmail(lead.email)) {
    reasons.push('lead_email_invalid_or_missing');
  }
  if (lead.customer_reminders_disabled) {
    reasons.push('customer_reminders_disabled');
  }
  if (lead.email && (await isSuppressed(lead.email))) {
    reasons.push('email_suppressed_unsubscribed');
  }
  // December 2026 "Fully Automatic Estimate and Change Order Follow-Up":
  // the LEAD-WIDE "does this lead have any other live sequence at all"
  // check is deliberately REMOVED here — a lead may now have multiple,
  // independently pending proposals (a revised estimate, a change order,
  // an additional work proposal) each running its own sequence at once.
  // hasLiveSequenceForEstimate (below, scoped to THIS SPECIFIC
  // qb_estimate_id) is what still prevents two competing sequences for
  // the SAME proposal — that guard is unchanged.

  let estimate = null;
  let proposalRole = null;
  if (!handoffEstimateId) {
    reasons.push('no_estimate_specified');
    // No estimate to inherit a role from — falls back to the lead-status
    // derivation alone, same as before this fix, for this edge case only.
    proposalRole = lead.status === 'Sold' ? 'additional_work' : 'original_sale';
  } else {
    const { rows: estRows } = await db.query(
      `SELECT id, lead_id, estimate_status, qb_estimate_id, customer_email FROM handoff_estimates WHERE id = $1`,
      [handoffEstimateId]
    );
    estimate = estRows[0] || null;
    if (!estimate) {
      reasons.push('estimate_not_found');
      proposalRole = lead.status === 'Sold' ? 'additional_work' : 'original_sale';
    } else {
      // Resolved from THIS estimate's own history (see resolveProposalRole's
      // header) — must happen before the disqualifying-status check below,
      // since that check's own disqualifying-status SET depends on it.
      proposalRole = await resolveProposalRole(estimate.qb_estimate_id, lead.status);
      if (String(estimate.lead_id) !== String(leadId)) {
        reasons.push('estimate_not_linked_to_this_lead');
      } else if (estimate.estimate_status !== ELIGIBLE_ESTIMATE_STATUS) {
        reasons.push(`estimate_not_pending:${estimate.estimate_status || 'unknown'}`);
      } else if (await hasLiveSequenceForEstimate(estimate.qb_estimate_id)) {
        // A DIFFERENT lead's row for the SAME real qb_estimate_id already has
        // a live sequence — e.g. HNDF-EST-10260's two-leads shape. Checked
        // only once the estimate itself is otherwise valid/Pending, so this
        // reason is never reported ahead of a more fundamental one.
        reasons.push('competing_sequence_for_same_estimate');
      }
    }
  }

  if (disqualifyingStatusesForRole(proposalRole).has(lead.status)) {
    reasons.push(`lead_status_disqualifying:${lead.status}`);
  }

  return { eligible: reasons.length === 0, reasons, lead, estimate, proposalRole };
}

/**
 * Fresh re-check for an EXISTING sequence, called immediately before every
 * send. Re-reads the lead and its linked estimate from scratch — never
 * trusts the snapshot taken at enrollment. Returns { eligible, reason }
 * (singular — the engine only needs the first disqualifying fact to stop
 * the sequence; it is not asking "would enrollment succeed today").
 */
async function checkEligibilityForSend(sequence) {
  const { rows: leadRows } = await db.query(
    `SELECT id, first_name, email, status, customer_reminders_disabled FROM leads WHERE id = $1`,
    [sequence.lead_id]
  );
  const lead = leadRows[0];
  if (!lead) return { eligible: false, reason: 'lead_not_found' };
  // sequence.proposal_role is FIXED at enrollment time (enroll()) — never
  // recomputed here from the lead's possibly-since-changed status. See
  // disqualifyingStatusesForRole's own header.
  if (disqualifyingStatusesForRole(sequence.proposal_role).has(lead.status)) {
    return { eligible: false, reason: `lead_status_disqualifying:${lead.status}` };
  }
  if (!isValidEmail(lead.email)) return { eligible: false, reason: 'lead_email_invalid_or_missing' };
  if (lead.customer_reminders_disabled) return { eligible: false, reason: 'customer_reminders_disabled' };
  if (await isSuppressed(lead.email)) return { eligible: false, reason: 'email_suppressed_unsubscribed' };

  if (sequence.handoff_estimate_id) {
    const { rows: estRows } = await db.query(
      `SELECT estimate_status FROM handoff_estimates WHERE id = $1`,
      [sequence.handoff_estimate_id]
    );
    const estimate = estRows[0];
    if (!estimate) return { eligible: false, reason: 'estimate_not_found' };
    if (estimate.estimate_status !== ELIGIBLE_ESTIMATE_STATUS) {
      return { eligible: false, reason: `estimate_not_pending:${estimate.estimate_status || 'unknown'}` };
    }
  } else {
    return { eligible: false, reason: 'estimate_not_found' };
  }

  // December 2026 — SignNow-aware final check, ADDITIONAL_WORK (change
  // order) sequences only. HONEST LIMITATION, by design: signnow_documents
  // is keyed by lead_id only — it has no qb_estimate_id/SyncToken column,
  // so this can never confirm THIS specific change-order revision was the
  // document signed, only that SOME SignNow document for this lead was
  // signed/completed after this change-order proposal's own confirmed-sent
  // instant. That is deliberately treated as "possibly approved — stop
  // sending" rather than "confirmed approved": for an additional_work
  // sequence, continuing to ask a customer to approve something they may
  // have already signed is the worse failure mode than stopping one tick
  // early on an imperfect signal. Never applied to 'original_sale'
  // sequences — those are governed only by QuickBooks' own estimate_status
  // (see ELIGIBLE_ESTIMATE_STATUS above), unchanged by this check.
  if (sequence.proposal_role === 'additional_work') {
    const { rows: signedRows } = await db.query(
      `SELECT id FROM signnow_documents
        WHERE lead_id = $1 AND status IN ('signed', 'completed')
          AND COALESCE(signed_at, updated_at) >= $2
        LIMIT 1`,
      [sequence.lead_id, sequence.estimate_sent_confirmed_at]
    );
    if (signedRows.length) {
      return { eligible: false, reason: 'signnow_signed_externally' };
    }
  }

  return { eligible: true, reason: null, lead };
}

module.exports = {
  DISQUALIFYING_LEAD_STATUSES,
  ELIGIBLE_ESTIMATE_STATUS,
  isValidEmail,
  isEnteringDisqualifyingStatus,
  disqualifyingStatusesForRole,
  isSuppressed,
  hasLiveSequence,
  hasLiveSequenceForEstimate,
  resolveProposalRole,
  checkEligibilityForEnrollment,
  checkEligibilityForSend,
};
