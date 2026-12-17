/**
 * EmailInvalidBanner — Lead Detail warning shown when this lead's email
 * address has been confirmed as a hard bounce (lib/emailSuppression.js).
 *
 * Every automated email to this address (marketing campaigns, estimate
 * follow-ups, appointment/phone/task reminders, the Sold welcome email —
 * anything) is suppressed at the source (lib/emailService.js#send()) for
 * as long as this flag is set — never just a cosmetic warning.
 *
 * Admin-only "Resume Email Delivery" action: a deliberate, explicit step
 * (never auto-cleared by simply editing the email field) so resuming
 * delivery always reflects a real administrator decision, per the
 * explicit "resume only after an administrator corrects and validates"
 * requirement. Correct the email field first, then click Resume.
 */
import { useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { resolveLeadEmailSuppression } from "@/api/railway/emailHardBounces";

const REASON_LABELS = {
  address_not_found: "Address not found",
  domain_not_found: "Domain not found",
  no_such_user: "No such user",
  mailbox_does_not_exist: "Mailbox does not exist",
  user_unknown: "User unknown",
  permanent_smtp_failure: "Permanent delivery failure",
  hard_bounce: "Hard bounce",
};

export default function EmailInvalidBanner({ lead, currentUser, onLeadUpdate }) {
  const [resolving, setResolving] = useState(false);
  const [error, setError] = useState(null);

  if (!lead?.email_invalid) return null;

  const isAdmin = currentUser?.role === "admin";
  const reasonLabel = REASON_LABELS[lead.email_invalid_reason] || "Hard bounce";

  const handleResume = async () => {
    setResolving(true);
    setError(null);
    try {
      await resolveLeadEmailSuppression(lead.id);
      onLeadUpdate?.({
        ...lead,
        email_invalid: false,
        email_invalid_reason: null,
        email_invalid_detail: null,
      });
    } catch (e) {
      setError(e.data?.message || e.message || "Failed to resume email delivery");
    } finally {
      setResolving(false);
    }
  };

  return (
    <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3">
      <p className="text-xs font-bold text-red-700 mb-1 flex items-center gap-1.5">
        <AlertTriangle className="w-3.5 h-3.5" /> Invalid Email / Hard Bounce
      </p>
      <p className="text-[11px] text-red-600">
        {reasonLabel} — automated emails to this address (campaigns, estimate follow-ups, reminders, and all
        other automated sends) are suppressed{lead.email_invalid_at ? ` since ${new Date(lead.email_invalid_at).toLocaleDateString()}` : ""}.
      </p>
      {lead.email_invalid_detail && (
        <p className="text-[10px] text-red-500 mt-1 break-words">{lead.email_invalid_detail}</p>
      )}
      {isAdmin ? (
        <div className="mt-2">
          <p className="text-[10px] text-slate-500 mb-1.5">
            Correct the email address above first, then resume delivery once you've validated it.
          </p>
          <button
            onClick={handleResume}
            disabled={resolving}
            className="text-xs font-semibold bg-red-600 text-white px-3 py-1.5 rounded-lg hover:bg-red-700 transition-colors disabled:opacity-50 flex items-center gap-1.5"
          >
            {resolving && <Loader2 className="w-3 h-3 animate-spin" />}
            Resume Email Delivery
          </button>
          {error && <p className="text-[10px] text-red-600 mt-1">{error}</p>}
        </div>
      ) : (
        <p className="text-[10px] text-slate-500 mt-1">An administrator must correct and resume this.</p>
      )}
    </div>
  );
}
