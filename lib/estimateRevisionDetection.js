/* eslint-disable no-undef */
/**
 * estimateRevisionDetection — distinguishes a genuinely NEW or
 * SUBSTANTIVELY REVISED customer-facing proposal from routine QuickBooks
 * synchronization noise, for the "Fully Automatic Estimate and Change
 * Order Follow-Up" business requirement (December 2026).
 *
 * THE ACTUAL BUSINESS TRIGGER (per explicit business-owner direction):
 * "the successful synchronization of a qualifying new or substantively
 * revised proposal" from Handoff -> QuickBooks -> CRM. This is NOT proof
 * an email was delivered, opened, or read — it is a sync event, recorded
 * as exactly that; lib/estimateFollowupEngine.js's own enrollment audit
 * trail must never describe it as "verified sent" the way the OLD
 * QuickBooks-EmailStatus-based trigger (still present, but no longer the
 * active path — see that module's own header) correctly could.
 *
 * WHAT'S ACTUALLY AVAILABLE, confirmed by reading the real sync code
 * (server.js#runQbEstimateSyncInner, lib/qbSyncTrigger.js,
 * lib/leadEstimateSync.js — all three issue `SELECT * FROM Estimate`,
 * which per QuickBooks' own documented API returns the COMPLETE Estimate
 * object, Line items and SyncToken included, at ZERO additional API
 * call): every QuickBooks Estimate object (`qbEst`) already carries
 * `TotalAmt`, `Line` (the array of line items — each with `Amount`,
 * `Description`, `DetailType`, `SalesItemLineDetail.{ItemRef,Qty,UnitPrice}`,
 * `LineNum`), `CustomerMemo.value` (customer-facing memo text),
 * `PrivateNote` (internal-only — explicitly NEVER included below),
 * `SyncToken` (QuickBooks' own monotonic edit counter for this specific
 * estimate id), `MetaData.LastUpdatedTime`, `TxnDate`, `DocNumber`,
 * `TxnStatus`, `EmailStatus`. None of this requires a new QuickBooks API
 * call, a new OAuth scope, or a direct Handoff integration — it's already
 * fetched, just not previously extracted/persisted (migration 2026-87).
 *
 * THE FINGERPRINT (computeProposalFingerprint): a SHA-256 hash of the
 * normalized TotalAmt + CustomerMemo + every substantive Line item
 * (DetailType, ItemRef, description, quantity, unit price, amount —
 * sorted by LineNum, which is QuickBooks' own stable line-position field,
 * so an identical-content resync whose lines happen to arrive in the same
 * order never produces a spurious change, while a genuine reorder, which
 * also changes LineNum, correctly does). DELIBERATELY EXCLUDED:
 *   - TxnDate — an administrative date, not customer-facing proposal
 *     content; changing it alone is not a reason to re-follow-up.
 *   - SyncToken alone — a version counter, not content. QuickBooks bumps
 *     it on ANY save, including ones that touch nothing a customer would
 *     recognize as a revision (see PrivateNote below) — using it as the
 *     trigger would misfire on routine internal edits.
 *   - PrivateNote — explicitly internal-only per QuickBooks' own field
 *     semantics; this is exactly the "internal bookkeeping metadata" the
 *     business requirement says to exclude.
 *   - MetaData.LastUpdatedTime — a timestamp, not content; persisted
 *     (handoff_estimates.qb_last_updated_time) purely as corroborating/
 *     diagnostic evidence, never as a decision input, per the explicit
 *     "do not rely exclusively on the last-modified timestamp" instruction.
 *   - DocNumber/qb_estimate_id — tracked and reported, but NEVER used
 *     ALONE to decide "unchanged": a revised estimate may keep the exact
 *     same id and DocNumber (QuickBooks "Edit" keeps the Id; this is the
 *     documented, standard QBO behavior for an in-place edit) — the
 *     CONTENT fingerprint is what actually decides.
 *
 * CONFIRMED LIMITATION (reported, not papered over, per the explicit
 * "if our existing integration cannot reliably distinguish a particular
 * type of revision, report that limitation" instruction): there is no
 * QuickBooks or Handoff field anywhere in this integration that reliably
 * links one qb_estimate_id to an EARLIER, DIFFERENT qb_estimate_id as "a
 * revision of that one" — QuickBooks has no "supersedes transaction"
 * field on Estimate, and Handoff does not appear to populate one either
 * (unconfirmed from this environment, since this engagement has no live
 * Handoff account access — see lib/estimateSentDetection.js's own,
 * similarly-worded limitation for the EmailStatus question). This
 * integration can therefore ONLY reliably detect a "revision" when
 * QuickBooks keeps the SAME Id across the edit (confirmed, standard QBO
 * behavior for its own "Edit Estimate" action, which is how Handoff most
 * plausibly pushes a revision). If Handoff instead creates a wholly NEW
 * Estimate id for every revision rather than editing in place, THIS
 * module cannot distinguish that from "a genuinely new, independent
 * proposal" — and, per explicit design decision, it does not need to:
 * EVERY distinct qb_estimate_id already gets its own independent
 * follow-up track regardless (lib/estimateFollowupEngine.js's
 * estimate-level liveness/uniqueness guards — hasLiveSequenceForEstimate,
 * the estimate_followup_sequences_one_live_per_estimate/
 * estimate_followup_sequences_one_per_fingerprint indexes — are scoped per
 * qb_estimate_id, never per lead, precisely so this falls out correctly
 * with no separate "proposal identity" classifier needed), which is the
 * CORRECT outcome
 * for a change order / additional work proposal / genuinely new estimate
 * either way — the only case this limitation could mis-serve is a true
 * revision that happens to get a new Id, which would then (harmlessly,
 * not incorrectly) run its OWN fresh 6-email sequence rather than
 * "superseding" the prior one; the prior one still correctly stops once
 * ITS OWN estimate_status leaves Pending (e.g. the original is marked
 * Closed when QuickBooks/Handoff retires it in favor of the new one).
 *
 * DURABLE REVISION-EVENT IDENTITY (migration 2026-89, fixing a confirmed
 * bug in the original migration 2026-87 design): a genuine A -> B -> A
 * revision sequence (e.g. an estimate re-issued at $20,000, then revised
 * to $18,000, then genuinely revised AGAIN back to $20,000 — all three
 * real, business-approved proposal versions) was silently losing its
 * THIRD event, because the original design deduplicated
 * estimate_revision_events, and a second table's own uniqueness index,
 * on CONTENT FINGERPRINT ALONE — so the third transition's fingerprint
 * (A) collided with the row already on file from the FIRST transition
 * into A, and was silently discarded as "already recorded." Content
 * fingerprint correctly decides WHETHER something qualifies as a
 * revision (see above); it is the WRONG key for WHICH SYNC OBSERVATION
 * produced that content, because content can legitimately repeat. Fixed
 * by re-keying duplicate protection on `(qb_estimate_id, qb_sync_token)`
 * instead (`extractRevisionEvidence`, below, already captures
 * `qbSyncToken` off every real `qbEst.SyncToken`) — QuickBooks' own
 * optimistic-concurrency counter, confirmed to strictly increase on
 * every real save of an Estimate regardless of which fields changed, so
 * it uniquely identifies the SYNC EVENT, never the content. A real
 * duplicate/retried/concurrent sync of the exact same unchanged
 * QuickBooks state reports the exact same SyncToken and is still
 * correctly deduplicated (see estimateFollowupSyncRevision.int.test.js's
 * "race" and "A -> B -> A" tests for the real-Postgres proof of both).
 *
 * CONFIRMED, HONESTLY-REPORTED LIMITATION — reissuing IDENTICAL proposal
 * content has no detectable signal in this integration at all: if a
 * sales rep or Handoff re-sends the customer the exact same, unmodified
 * proposal a second time (e.g. "the customer says they never got the
 * email, please resend it"), QuickBooks' own SyncToken may or may not
 * even change (a pure re-send with no edit to the Estimate record itself
 * does not touch SyncToken at all), and even if some save DOES occur
 * with byte-identical TotalAmt/Line/CustomerMemo content,
 * `classifyFingerprintTransition` correctly, deliberately classifies
 * that as `'unchanged'` and this integration will NOT start a fresh
 * follow-up sequence for it — there is no field anywhere in QuickBooks
 * or (so far as confirmed from this environment) Handoff that records
 * "this exact content was re-transmitted to the customer again, with no
 * substantive change." This is the correct, intended behavior for
 * "nothing changed about the proposal" (re-triggering a 6-email sequence
 * over a routine internal resync would be wrong), but it means a
 * legitimate "please resend the SAME proposal" business event is
 * invisible to automatic enrollment. The existing, pre-built manual
 * "Confirm Estimate Sent" / "Manually Enroll" controls in the Lead
 * Detail Estimate Follow-Up panel remain the correct, available fallback
 * for this specific case — this module does not attempt to infer re-send
 * intent from any available QuickBooks signal, because none exists.
 *
 * "Qualifying new revision of an OLDER estimate" (business requirement
 * #9's "an estimate originally created months ago may still qualify if
 * it receives a genuine substantive revision after the approved
 * activation cutoff") falls out of this design automatically: the
 * fingerprint comparison is keyed on content, not on the estimate's own
 * age or creation date — an old estimate's fingerprint changing is
 * exactly as qualifying as a brand-new estimate's first fingerprint.
 */
'use strict';

const crypto = require('crypto');

/** Round to cents as a fixed-point string — avoids float-equality noise. */
function money(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toFixed(2) : '0.00';
}

function normalizeText(s) {
  return String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
}

/**
 * Extracts the substantive, customer-facing fields of one QuickBooks
 * Estimate Line item. Returns null for a line type that carries no
 * customer-facing content of its own (e.g. a SubTotalLineDetail summary
 * line, which is derived from the other lines, not independent content).
 */
function normalizeLine(line, idx) {
  const detailType = line && line.DetailType;
  if (detailType === 'SubTotalLineDetail') return null;
  const detail = line.SalesItemLineDetail || line.DescriptionOnlyLineDetail || {};
  return {
    lineNum: Number.isFinite(Number(line.LineNum)) ? Number(line.LineNum) : idx,
    detailType: detailType || null,
    itemRef: (detail.ItemRef && detail.ItemRef.value) || null,
    description: normalizeText(line.Description),
    qty: Number.isFinite(Number(detail.Qty)) ? Number(detail.Qty) : null,
    unitPrice: detail.UnitPrice != null ? money(detail.UnitPrice) : null,
    amount: money(line.Amount),
  };
}

/**
 * The authoritative content fingerprint for one QuickBooks Estimate
 * snapshot. Pure, deterministic, no I/O. See this module's own header for
 * exactly which fields are in/out and why.
 */
function computeProposalFingerprint(qbEst) {
  const lines = Array.isArray(qbEst.Line) ? qbEst.Line.map(normalizeLine).filter(Boolean) : [];
  lines.sort((a, b) => a.lineNum - b.lineNum);
  const payload = {
    totalAmt: money(qbEst.TotalAmt),
    customerMemo: normalizeText(qbEst.CustomerMemo && qbEst.CustomerMemo.value),
    lines,
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * The evidence block to persist onto handoff_estimates on every sync —
 * the fingerprint (the decision input) plus SyncToken/LastUpdatedTime
 * (corroborating/diagnostic only — never used to decide "changed").
 */
function extractRevisionEvidence(qbEst) {
  return {
    fingerprint: computeProposalFingerprint(qbEst),
    qbSyncToken: qbEst.SyncToken != null ? String(qbEst.SyncToken) : null,
    qbLastUpdatedTime: (qbEst.MetaData && qbEst.MetaData.LastUpdatedTime) || null,
  };
}

/**
 * Classifies a fingerprint comparison into one of three cases — pure,
 * DB-free, the one place this decision is made so every sync call site
 * (server.js, lib/qbSyncTrigger.js, lib/leadEstimateSync.js) and every
 * test agree on its exact meaning:
 *   - 'first_proposal'      — no prior handoff_estimates row existed at
 *     all for this qb_estimate_id (isNewRow=true). A customer's
 *     genuinely first estimate — QUALIFIES.
 *   - 'baseline_established' — a prior row existed, but its
 *     proposal_fingerprint was never computed before now (NULL). This is
 *     either a legacy row from before this feature shipped, or the very
 *     first sync tick after this migration/deploy. NEVER qualifies —
 *     silently records the baseline so a FUTURE genuine change can be
 *     detected relative to it.
 *   - 'unchanged'            — a fingerprint was already on file and
 *     matches. Routine resync. NEVER qualifies, never even logged.
 *   - 'revised'              — a fingerprint was already on file and
 *     differs. A genuine substantive revision — QUALIFIES.
 */
function classifyFingerprintTransition({ isNewRow, previousFingerprint, newFingerprint }) {
  if (isNewRow) return 'first_proposal';
  if (previousFingerprint == null) return 'baseline_established';
  if (previousFingerprint === newFingerprint) return 'unchanged';
  return 'revised';
}

module.exports = {
  computeProposalFingerprint,
  extractRevisionEvidence,
  classifyFingerprintTransition,
  normalizeLine,
};
