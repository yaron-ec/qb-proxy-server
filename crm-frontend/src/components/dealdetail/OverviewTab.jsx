/**
 * OverviewTab — client info, project info, notes, pipeline stages.
 */
import { useState, useEffect } from "react";
import { Calendar, MapPin, User, FileText } from "lucide-react";
import * as railwayDeals from "@/api/railway/deals";
import * as railwayLeads from "@/api/railway/leads";
import * as railwayDealTimeline from "@/api/railway/dealTimeline";
import { EditableInfoRow, EditableClientField, ReadOnlyInfoRow } from "./EditableFields";
import ProjectTypeSelector from "@/components/ProjectTypeSelector";
import { fmtDate } from "@/lib/formatters";
import InitialsAvatar from "@/components/ui/InitialsAvatar";

const PIPELINE_STAGES = [
  "Sold / Estimate Approved",
  "Deposit Due",
  "Deposit Paid",
  "Work Scheduled",
  "Work Started",
  "Progress Payment Due",
  "Progress Payment Paid",
  "Final Payment Due",
  "Final Payment Paid",
  "Job Completed",
];

const STAGE_COLORS = {
  "Sold / Estimate Approved": { bg: "bg-blue-100",    text: "text-blue-700",    border: "border-blue-200" },
  "Deposit Due":              { bg: "bg-amber-100",   text: "text-amber-700",   border: "border-amber-200" },
  "Deposit Paid":             { bg: "bg-emerald-100", text: "text-emerald-700", border: "border-emerald-200" },
  "Work Scheduled":           { bg: "bg-sky-100",     text: "text-sky-700",     border: "border-sky-200" },
  "Work Started":             { bg: "bg-indigo-100",  text: "text-indigo-700",  border: "border-indigo-200" },
  "Progress Payment Due":     { bg: "bg-orange-100",  text: "text-orange-700",  border: "border-orange-200" },
  "Progress Payment Paid":    { bg: "bg-teal-100",    text: "text-teal-700",    border: "border-teal-200" },
  "Final Payment Due":        { bg: "bg-orange-100",  text: "text-orange-700",  border: "border-orange-200" },
  "Final Payment Paid":       { bg: "bg-emerald-100", text: "text-emerald-700", border: "border-emerald-200" },
  "Job Completed":            { bg: "bg-green-100",   text: "text-green-700",   border: "border-green-200" },
};

export default function OverviewTab({ deal, lead, updateField, setDeal, setLead, saving }) {
  const getFieldValue = (dealField, leadField) => dealField ?? leadField;
  const stageIndex = PIPELINE_STAGES.indexOf(deal.stage);
  const [notesDraft, setNotesDraft] = useState(deal.notes || "");
  useEffect(() => { setNotesDraft(deal.notes || ""); }, [deal.notes]);

  // Contract Signed is an AUTHORITATIVE fact — the same "earliest SignNow
  // document that reached signed/completed" derivation the Deal Activity
  // timeline already computes (lib/dealTimeline.js), fetched from the exact
  // same endpoint so Overview and Activity can never disagree. This field
  // used to display deal.deposit_paid_date under this label, which is a
  // different business fact (a payment, not a signature) — see CLAUDE.md.
  // undefined = still loading, null = confirmed no authoritative record.
  const [contractSigned, setContractSigned] = useState(undefined);
  useEffect(() => {
    let cancelled = false;
    if (!deal?.id) return;
    railwayDealTimeline.getTimeline(deal.id)
      .then(res => {
        if (cancelled) return;
        const contractEvent = (res?.events || []).find(e => e.category === "contract");
        setContractSigned(contractEvent || null);
      })
      .catch(() => { if (!cancelled) setContractSigned(null); });
    return () => { cancelled = true; };
  }, [deal?.id]);

  return (
    // Widened from PAGE_WIDTH_STANDARD (max-w-4xl / 896px) to PAGE_WIDTH_WIDE
    // (max-w-[1600px], lib/design-system.js — the same token Dashboard,
    // Leads, and Financials already use). A production visual review found
    // Overview's two-column workspace compressed into a narrow centered
    // block on a wide desktop monitor, leaving most of the Deal Detail
    // content area empty — Financials solved the identical problem the same
    // way. Columns below are intentionally NOT an even 50/50 split at this
    // width: Client (name + phone only) is capped near its natural content
    // width instead of stretching a two-field card across ~700px of empty
    // space; Project Info gets the remaining width and arranges its own
    // fields two-per-row on wider viewports since it genuinely carries more
    // information. Same idea for Notes (wide, useful writing space) vs
    // Pipeline (capped — a list of stage buttons doesn't benefit from being
    // very wide either).
    <div className="max-w-[1600px] mx-auto px-4 md:px-6 py-5 space-y-5">
      {/* WHO is the customer + WHAT/WHERE/WHO OWNS/WHEN is the project —
          the two answers this page should lead with, side by side. */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(280px,380px)_1fr] gap-5">
        {/* Client Card */}
        <div className="card-premium p-4">
          <p className="typography-section-header mb-3">CLIENT</p>
          {lead ? (
            <div className="flex items-center gap-3">
              <InitialsAvatar
                firstName={lead.first_name}
                lastName={lead.last_name}
                email={lead.email}
                size="md"
                bgClassName="bg-gradient-to-br from-orange to-amber-600"
              />
              <div className="flex-1 min-w-0 space-y-1">
                <EditableClientField
                  label="Name"
                  value={`${lead.first_name || ""} ${lead.last_name || ""}`.trim()}
                  onSave={async (fullName) => {
                    const [first, ...rest] = fullName.split(" ");
                    const last = rest.join(" ");
                    await railwayLeads.update(lead.id, { first_name: first, last_name: last || first });
                    setLead(prev => ({ ...prev, first_name: first, last_name: last || first }));
                    const newName = `${first} ${last || first}`;
                    await railwayDeals.update(deal.id, { name: newName });
                    setDeal(prev => ({ ...prev, name: newName }));
                  }}
                />
                <EditableClientField
                  label="Phone"
                  value={lead.phone || ""}
                  type="tel"
                  onSave={async (phone) => {
                    await railwayLeads.update(lead.id, { phone });
                    setLead(prev => ({ ...prev, phone }));
                  }}
                />
              </div>
            </div>
          ) : (
            <p className="text-sm text-slate-400 py-2">No lead linked to this deal.</p>
          )}
        </div>

        {/* Project Info — two-per-row on wider viewports; more content lives
            here than in Client, so it gets both the extra width AND a denser
            internal arrangement rather than one tall, sparse single column. */}
        <div className="card-premium p-4 space-y-3">
          <p className="typography-section-header">PROJECT INFO</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6">
            <EditableInfoRow icon={MapPin} label="Address" value={getFieldValue(deal.property_address, lead?.property_address)}
              onSave={v => updateField("property_address", v)} saving={saving === "property_address"} />
            <div className="group cursor-pointer hover:bg-slate-50 p-1.5 rounded -mx-1.5 transition-colors">
              <ProjectTypeSelector
                value={getFieldValue(deal.project_type, lead?.project_type || lead?.job_type || lead?.job_types)}
                onSave={types => updateField("project_type", Array.isArray(types) ? types.join(", ") : types)}
                label="Project Type"
              />
            </div>
            <EditableInfoRow icon={User} label="Owner / Sales Rep" value={getFieldValue(deal.assigned_rep, lead?.assigned_rep)}
              onSave={v => updateField("assigned_rep", v)} saving={saving === "assigned_rep"} />
            <EditableInfoRow icon={Calendar} label="Sold Date" value={getFieldValue(deal.sold_date, lead?.sold_date)}
              type="date" onSave={v => updateField("sold_date", v)} saving={saving === "sold_date"} />
            <ReadOnlyInfoRow icon={FileText} label="Contract Signed"
              displayValue={contractSigned === undefined ? "Loading…" : (contractSigned ? fmtDate(contractSigned.date) : "Not recorded")} />
          </div>
        </div>
      </div>

      {/* WHAT'S NEXT (notes) + CURRENT STATUS (pipeline) — secondary detail,
          still side by side on desktop; Notes gets useful writing width,
          Pipeline stays a capped, compact list of stage buttons. */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_380px] gap-5">
        {/* Notes */}
        <div className="card-premium p-4">
          <p className="typography-section-header mb-2">NOTES</p>
          <textarea
            value={notesDraft}
            onChange={e => setNotesDraft(e.target.value)}
            onBlur={() => {
              if (notesDraft !== (deal.notes || "")) updateField("notes", notesDraft);
            }}
            placeholder="Project notes…"
            rows={4}
            className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/20 resize-none"
          />
        </div>

        {/* Pipeline Stages */}
        <div className="card-premium p-4">
          <p className="typography-section-header mb-3">PIPELINE</p>
          <div className="space-y-2">
            {PIPELINE_STAGES.map((stage, i) => {
              const isActive = deal.stage === stage;
              const isPast = i < stageIndex;
              const sc = STAGE_COLORS[stage];
              return (
                <button
                  key={stage}
                  onClick={async () => {
                    await updateField("stage", stage);
                    setDeal(prev => ({ ...prev, stage }));
                  }}
                  className={`w-full flex items-center justify-between px-4 py-3 rounded-lg border-2 text-sm font-semibold transition-all ${
                    isActive ? `${sc.bg} ${sc.text} ${sc.border} shadow-md`
                    : isPast ? "bg-slate-50 border-slate-200 text-slate-400"
                    : "bg-white border-slate-200 text-slate-600 hover:border-amber-300"
                  }`}
                >
                  <span>{stage}</span>
                  {isActive && <span className="w-2 h-2 rounded-full bg-current"></span>}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}