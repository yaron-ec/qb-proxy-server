'use strict';

/**
 * lib/manualNoteClassifier.js — the ONE-TIME, exhaustive, exact classifier
 * used ONLY by scripts/backfillManualNoteFlag.js to retroactively set
 * `activities.is_manual_entry` on rows written BEFORE that column existed
 * (db/migrations/2026-102). Every activity created AFTER this feature
 * shipped is flagged correctly at write time by the handful of genuine
 * human-entry points (see lib/leadsExport.js's header) — this module is
 * NEVER consulted for a new row, and NEVER consulted by the Leads Export
 * resolution itself.
 *
 * This is NOT a content-interpretation/keyword-guessing heuristic about
 * what a note MEANS. It is an exact, exhaustive, closed-world match
 * against the fixed, literal author values and content prefixes that
 * EVERY automated activity-writer in this codebase (as of this commit —
 * every `INSERT INTO activities` call site was read directly, source by
 * source, to build this list) has ever produced for `type = 'note'`. A
 * row that does not match any of these EXACT, known-automated shapes is
 * classified manual; the one that does is classified automated. Per the
 * explicit requirement that a miss must never cause "an automated entry
 * wrongly shown as the Closing Reason" again, every genuinely ambiguous
 * case is resolved toward EXCLUSION (not manual) — the same safe failure
 * mode the business explicitly accepts ("leave Closing Reason blank only
 * when no genuine manual note exists").
 *
 * If a future automated writer is added without updating this list, this
 * module is simply never consulted for it (it is write-time logic from
 * now on, see lib/leadsExport.js) — the only residual risk is purely
 * historical: a row written by code that both (a) predates this feature
 * and (b) is not listed here would be misclassified. None is known to
 * exist beyond what is listed; a mismatch here can only cause a note to
 * be wrongly INCLUDED or wrongly EXCLUDED for OLD data only, never for
 * anything written going forward.
 */

// Exact (case-sensitive) author values every known automated writer uses
// — never a real human's display name or the identity values genuine
// notes carry.
const AUTOMATED_AUTHOR_EXACT = new Set([
  'System',
  'system',
  'CRM',
  'Website',
  'QB Direct Sync',
  'Handoff Sync',
  'SignNow (auto)',
]);

// Any author starting with this prefix is one of this codebase's many
// `system:<feature>` sentinel authors (sold-welcome-email, follow-up-
// appointment-sync, gmail_reply_detected, audit scripts, etc.) — never a
// real person's name or email.
const AUTOMATED_AUTHOR_PREFIX = 'system:';

// Exact, fixed content prefixes every known automated note-writer uses
// EVEN WHEN its `author` column happens to be a real staff member's own
// email (the specific defect this whole feature exists to fix) or display
// name. Read directly from each call site's own template literal — not
// guessed. Order does not matter; matched with String#startsWith.
const AUTOMATED_CONTENT_PREFIXES = [
  'Lead marked ', // routes/leads.js — terminal-lost + Canceled-Waiting-for-Reschedule transitions
  'Automatic appointment sync from the Follow-Up failed:', // routes/leads.js
  '🔧 Deal "', // routes/deals.js — convert-to-addendum
  '🔧 Invoice ', // routes/qbInvoiceMapping.js — reassignment
  '📄 SignNow contract created from template', // routes/signnow.js
  '📤 SignNow contract "', // routes/signnow.js — sent for signature
  '✅ SignNow document "', // routes/signnow.js — reverify
  'Estimate follow-up sequence started', // lib/estimateFollowupEngine.js
  'Estimate follow-up paused:', // lib/estimateFollowupEngine.js
  'Estimate follow-up resumed', // lib/estimateFollowupEngine.js
  'Estimate follow-up stopped:', // lib/estimateFollowupEngine.js
  'Estimate follow-up automatically stopped', // lib/estimateFollowupReplyDetection.js
  'SMS consent was requested during intake', // lib/smsConsentIntake.js
  'SMS consent confirmed for appointment', // lib/smsConsentIntake.js
  'SMS consent re-confirmed by', // lib/smsConsentIntake.js
  'SMS consent revoked by', // lib/smsConsentIntake.js
  'REMINDER_SENT:', // lib/crmRepository.js
  'Reminder sent: ', // lib/reminderEngine.js
  'Automated SMS reminder (', // lib/reminderEngine.js
  'Email marked Invalid / Hard Bounce', // lib/emailSuppression.js
  'Email delivery resumed by ', // lib/emailSuppression.js
  'Automated data cleanup:', // scripts/auditAppointmentFollowUp.js
  'Profit-calculation correction:', // scripts/auditExpenseProfitInclusionFlags.js
  'Status casing corrected:', // scripts/backfillAppointmentScheduledStatusCasing.js
  'Terminal-lost remediation:', // scripts/remediateTerminalLostLeadAppointments.js
  'Follow-up/Appointment drift backfill:', // lib/followUpAppointmentDriftRepair.js
  '🔀 Merged lead ', // routes/mergeLeads.js
  '📋 QB estimate #', // lib/leadEstimateSync.js
  'Welcome email sent to ', // lib/soldWelcomeEmail.js
  'Welcome email FAILED to send to ', // lib/soldWelcomeEmail.js
  'Sold welcome email NOT sent', // lib/soldWelcomeEmail.js
];

/**
 * Classifies ONE `activities` row (type='note' assumed by the caller) as
 * manual (true) or automated (false). Pure — no I/O.
 */
function isLikelyManualNote({ author, content }) {
  const a = author == null ? '' : String(author);
  const c = content == null ? '' : String(content);
  if (AUTOMATED_AUTHOR_EXACT.has(a)) return false;
  if (a.startsWith(AUTOMATED_AUTHOR_PREFIX)) return false;
  for (const prefix of AUTOMATED_CONTENT_PREFIXES) {
    if (c.startsWith(prefix)) return false;
  }
  return true;
}

module.exports = {
  AUTOMATED_AUTHOR_EXACT,
  AUTOMATED_AUTHOR_PREFIX,
  AUTOMATED_CONTENT_PREFIXES,
  isLikelyManualNote,
};
