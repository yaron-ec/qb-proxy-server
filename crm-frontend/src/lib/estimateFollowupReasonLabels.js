// Shared, human-readable labels for the estimate-followup eligibility
// reason codes lib/estimateFollowupEligibility.js reports (checkEligibilityForEnrollment/
// checkEligibilityForSend) — used by both EstimateFollowUpPanel.jsx (per-lead
// eligibility) and EstimateFollowUps.jsx's Dry-Run Report tab (every Pending
// estimate company-wide), so the two surfaces can never drift into two
// different translations of the same backend reason code.
//
// Some reasons carry a ":<detail>" suffix (e.g. "lead_status_disqualifying:Lost",
// "estimate_not_pending:Accepted") — reasonLabel() strips everything after the
// first ":" before looking up the label, then appends the detail back in a
// human-readable way for the two reasons that carry one.
export const ELIGIBILITY_REASON_LABEL = {
  lead_not_found: "Lead not found",
  lead_status_disqualifying: "Lead status disqualifies this sequence (Sold / Lost / DNQ / Cancelled)",
  lead_email_invalid_or_missing: "Lead has no valid email address",
  customer_reminders_disabled: "Customer reminders are disabled for this lead",
  email_suppressed_unsubscribed: "This email address has unsubscribed from estimate follow-ups",
  competing_sequence_already_active: "A follow-up sequence is already active or paused for this lead",
  competing_sequence_for_same_estimate: "A follow-up sequence is already active or paused for this exact QuickBooks estimate, under a different lead",
  no_estimate_specified: "No estimate specified",
  no_pending_estimate: "No Pending estimate on this lead",
  multiple_pending_estimates: "Multiple Pending estimates — pick one to enroll",
  estimate_not_found: "Estimate not found",
  estimate_not_linked_to_this_lead: "Estimate is not linked to this lead",
  estimate_not_pending: "The QuickBooks estimate is no longer Pending",
  // Historical-estimate protection (lib/estimateFollowupActivationCutoff.js)
  activation_cutoff_not_configured: "No activation cutoff has been approved yet — automatic enrollment is held until an admin sets one",
  before_activation_cutoff: "This estimate's verified-sent date is before the approved activation cutoff",
  verified_send_evidence_exceeds_max_age: "This estimate's verified-sent date is older than the configured maximum age",
  // SignNow-aware safety check for change-order (additional_work)
  // sequences only — see lib/estimateFollowupEligibility.js's own comment
  // for the honest limitation (lead-level correlation, not revision-level).
  signnow_signed_externally: "A SignNow document for this lead was signed/completed after this proposal was sent — stopped automatically as a precaution. This is a lead-level signal, not confirmation this exact proposal was the one signed; review the lead's SignNow documents to confirm.",
};

export function reasonLabel(reason) {
  const str = String(reason);
  const idx = str.indexOf(":");
  const key = idx === -1 ? str : str.slice(0, idx);
  const detail = idx === -1 ? null : str.slice(idx + 1);
  const base = ELIGIBILITY_REASON_LABEL[key] || str;
  if (!detail) return base;
  if (key === "lead_status_disqualifying") return `${base} — current status: "${detail}"`;
  if (key === "estimate_not_pending") return `${base} (current status: "${detail}")`;
  return base;
}
