/**
 * DocumentsTab — contracts (SignNow), the per-project Completion Form
 * (Notice of Completion), and file uploads (attachments).
 *
 * The Completion Form action here is the EXACT SAME
 * NoticeOfCompletionAction component rendered in the Deal Activity tab —
 * one shared workflow, never a second one duplicated per tab.
 */
import SignNowPanel from "@/components/SignNowPanel";
import AttachmentsPanel from "@/components/AttachmentsPanel";
import NoticeOfCompletionAction from "@/components/dealdetail/NoticeOfCompletionAction";

export default function DocumentsTab({ lead, setLead, deal }) {
  return (
    <div className="max-w-4xl mx-auto px-4 md:px-6 py-5 space-y-5">
      {/* Completion Form (Notice of Completion) */}
      {lead?.id && deal?.id && (
        <div>
          <p className="typography-section-header mb-2">COMPLETION FORM</p>
          <div className="card-premium overflow-hidden p-4">
            <NoticeOfCompletionAction lead={lead} deal={deal} />
          </div>
        </div>
      )}

      {/* Contracts */}
      <div>
        <p className="typography-section-header mb-2">CONTRACTS</p>
        <div className="card-premium overflow-hidden">
          {lead?.id ? <SignNowPanel lead={lead} onLeadUpdate={setLead} deal={deal} /> : <p className="text-sm text-slate-400 py-3 px-4">No lead linked.</p>}
        </div>
      </div>

      {/* Uploads */}
      <div>
        <p className="typography-section-header mb-2">UPLOADS & FILES</p>
        <div className="card-premium overflow-hidden">
          {lead ? <AttachmentsPanel lead={lead} /> : <p className="text-sm text-slate-400 py-3 px-4">No lead linked.</p>}
        </div>
      </div>
    </div>
  );
}