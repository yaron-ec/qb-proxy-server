/**
 * EstimateFollowUps — admin/manager-only global oversight page for the
 * automated 14-day estimate follow-up email sequence: state counts across
 * every lead, a dry-run eligibility report, and the versioned template
 * editor for the 6 email steps.
 *
 * Client-side role gating here is a UX courtesy only — every call this page
 * makes is independently enforced server-side (requireRole('admin'|'manager'),
 * requireRole('admin') for template saves) via routes/estimateFollowups.js.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, Loader2, RefreshCw, Save, Eye } from "lucide-react";
import * as railwayApi from "@/lib/railwayApi";
import * as api from "@/api/railway/estimateFollowups";
import { reasonLabel } from "@/lib/estimateFollowupReasonLabels";
import { fmtDateTime } from "@/lib/formatters";

// A real UTC instant's own Pacific wall-clock date/time, for populating an
// editable date+time control — never a bare `.slice(0, 10)` off the raw
// ISO string, which reads the UTC calendar date/time, not Pacific's. This
// is the read-back half of the same December 2026 "Activation Cutoff
// showed one day earlier than saved" fix as pacificToUtcMs's write half.
function isoToPacificDateTimeParts(isoStr) {
  if (!isoStr) return { date: "", time: "" };
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(isoStr)).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  const hour = parts.hour === "24" ? "00" : parts.hour;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${hour}:${parts.minute}` };
}

const STATUS_LABEL = { active: "Active", paused: "Paused", completed: "Completed", stopped: "Stopped" };

const DRY_RUN_STATE_LABEL = {
  eligible_awaiting_sent_confirmation: "Eligible — awaiting sent confirmation",
  pending_sync_enrollment: "Pending — qualifying sync detected",
  not_eligible: "Not eligible",
  already_enrolled: "Already enrolled",
  historical_excluded_requires_manual_enrollment: "Historical — requires manual enrollment",
};

const PROPOSAL_TYPE_LABEL = { original_sale: "Original Sale", additional_work: "Change Order / Additional Work" };

function fmtDate(v) {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString();
}
function OverviewTab() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = () => {
    setLoading(true);
    setError(null);
    api.getAdminOverview()
      .then((res) => { setData(res); setLoading(false); })
      .catch((e) => { setError(e.data?.message || e.message || "Failed to load"); setLoading(false); });
  };

  useEffect(() => { load(); }, []);

  if (loading) return <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>;
  if (error) return <div className="p-3 bg-red-50 border border-red-200 rounded text-sm text-red-700">{error}</div>;

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <div className="flex gap-3">
          {Object.entries(STATUS_LABEL).map(([key, label]) => (
            <div key={key} className="bg-white border border-slate-200 rounded-lg px-4 py-3 text-center min-w-[90px]">
              <div className="text-2xl font-bold text-slate-800">{data?.counts?.[key] || 0}</div>
              <div className="text-[10px] font-semibold text-slate-400 uppercase">{label}</div>
            </div>
          ))}
        </div>
        <button onClick={load} className="flex items-center gap-1 text-xs font-bold text-blue-600 hover:text-blue-700">
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 text-slate-500">
            <tr>
              <th className="text-left px-3 py-2 font-semibold">Lead</th>
              <th className="text-left px-3 py-2 font-semibold">Status</th>
              <th className="text-left px-3 py-2 font-semibold">Recipient</th>
              <th className="text-left px-3 py-2 font-semibold">Sales Rep</th>
              <th className="text-left px-3 py-2 font-semibold">Sent</th>
              <th className="text-left px-3 py-2 font-semibold">Failed</th>
              <th className="text-left px-3 py-2 font-semibold">Enrolled</th>
            </tr>
          </thead>
          <tbody>
            {(data?.sequences || []).map((s) => (
              <tr key={s.leadId} className="border-t border-slate-100 hover:bg-slate-50">
                <td className="px-3 py-2"><Link to={`/leads/${s.leadId}`} className="text-blue-600 hover:underline">{s.leadName || s.leadId}</Link></td>
                <td className="px-3 py-2">{STATUS_LABEL[s.status] || s.status}</td>
                <td className="px-3 py-2">{s.recipientEmail}</td>
                <td className="px-3 py-2">{s.salesRepName || "—"}</td>
                <td className="px-3 py-2">{s.sentCount}</td>
                <td className="px-3 py-2">{s.failedCount > 0 ? <span className="text-red-600 font-semibold">{s.failedCount}</span> : 0}</td>
                <td className="px-3 py-2 text-slate-400">{new Date(s.createdAt).toLocaleDateString()}</td>
              </tr>
            ))}
            {(data?.sequences?.length || 0) === 0 && (
              <tr><td colSpan={7} className="px-3 py-6 text-center text-slate-400">No estimate follow-up sequences yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ActivationCutoffControl({ isAdminOrManager, isAdmin }) {
  const [cutoff, setCutoff] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(false);
  const [cutoffDate, setCutoffDate] = useState("");
  const [cutoffTime, setCutoffTime] = useState("00:00");
  const [maxAgeDays, setMaxAgeDays] = useState("14");
  const [saving, setSaving] = useState(false);

  const load = () => {
    api.getActivationCutoff()
      .then((res) => {
        setCutoff(res);
        const parts = isoToPacificDateTimeParts(res.cutoffAt);
        setCutoffDate(parts.date);
        setCutoffTime(parts.time || "00:00");
        setMaxAgeDays(String(res.maxAgeDays));
      })
      .catch((e) => setError(e.data?.message || e.message || "Failed to load"));
  };
  useEffect(() => { if (isAdminOrManager) load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [isAdminOrManager]);

  if (!isAdminOrManager) return null;

  const save = async () => {
    if (!cutoffDate) { setError("Pick a cutoff date first."); return; }
    setSaving(true);
    setError(null);
    try {
      // Sent as raw Pacific wall-clock date/time, same convention as the
      // Email Campaign scheduler — the backend converts via
      // lib/reminderTime.js#pacificToUtcMs (DST-safe), never a bare
      // `${cutoffDate}T00:00:00Z` literal, which silently stored UTC
      // midnight (4pm Pacific the PREVIOUS day in December) regardless of
      // what date/time the admin actually intended.
      await api.setActivationCutoff({ cutoffDate, cutoffTime: cutoffTime || "00:00", maxAgeDays: Number(maxAgeDays) || undefined });
      setEditing(false);
      load();
    } catch (e) {
      setError(e.data?.message || e.message || "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mb-4 p-3 bg-slate-50 border border-slate-200 rounded-lg">
      <div className="flex items-center justify-between mb-1">
        <h3 className="text-xs font-bold text-slate-700">Historical-Estimate Protection — Activation Cutoff</h3>
        {isAdmin && !editing && (
          <button onClick={() => setEditing(true)} className="text-[11px] font-bold text-blue-600 hover:underline">
            {cutoff?.cutoffAt ? "Change" : "Set a cutoff"}
          </button>
        )}
      </div>
      {error && <div className="mb-2 p-1.5 bg-red-50 border border-red-200 rounded text-[11px] text-red-700">{error}</div>}
      {!cutoff ? (
        <p className="text-[11px] text-slate-400">Loading…</p>
      ) : !editing ? (
        cutoff.cutoffAt ? (
          <p className="text-[11px] text-slate-600">
            Automatic enrollment is allowed only for estimates verified sent on/after{" "}
            <strong>{fmtDateTime(cutoff.cutoffAt)} Pacific Time</strong>, and no older than{" "}
            <strong>{cutoff.maxAgeDays} days</strong>. Approved by {cutoff.setBy} on {fmtDateTime(cutoff.setAt)} Pacific Time.
          </p>
        ) : (
          <p className="text-[11px] text-amber-700 font-semibold">
            No activation cutoff has been approved yet — automatic enrollment is held for EVERY estimate until an
            admin sets one. Historical estimates remain enrollable through explicit manual action in the meantime.
          </p>
        )
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className="block text-[10px] font-bold text-slate-500 uppercase">Cutoff date (Pacific)</label>
            <input type="date" value={cutoffDate} onChange={(e) => setCutoffDate(e.target.value)} className="text-xs border border-slate-200 rounded px-2 py-1" />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-500 uppercase">Cutoff time (Pacific)</label>
            <input type="time" value={cutoffTime} onChange={(e) => setCutoffTime(e.target.value)} className="text-xs border border-slate-200 rounded px-2 py-1" />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-500 uppercase">Max evidence age (days)</label>
            <input type="number" min="1" value={maxAgeDays} onChange={(e) => setMaxAgeDays(e.target.value)} className="w-20 text-xs border border-slate-200 rounded px-2 py-1" />
          </div>
          <button onClick={save} disabled={saving} className="px-3 py-1.5 bg-blue-600 text-white text-[11px] font-bold rounded hover:bg-blue-700 disabled:opacity-50">
            {saving ? "Saving…" : "Save"}
          </button>
          <button onClick={() => setEditing(false)} disabled={saving} className="px-3 py-1.5 bg-white border border-slate-300 text-slate-600 text-[11px] font-bold rounded hover:bg-slate-50 disabled:opacity-50">
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function DryRunReportTab({ isAdminOrManager, isAdmin }) {
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [eligibleOnly, setEligibleOnly] = useState(false);

  const run = () => {
    setLoading(true);
    setError(null);
    api.getDryRunReport()
      .then((res) => { setReport(res); setLoading(false); })
      .catch((e) => { setError(e.data?.message || e.message || "Failed to load"); setLoading(false); });
  };

  // Defensive: a malformed/unexpected report response must never crash this
  // page (see the same class of production incident fixed on the Overview
  // tab above) -- `leads` always resolves to a real array.
  const leads = report?.leads || [];
  const rows = eligibleOnly ? leads.filter((l) => l.state !== "not_eligible") : leads;

  return (
    <div>
      <ActivationCutoffControl isAdminOrManager={isAdminOrManager} isAdmin={isAdmin} />
      <p className="text-xs text-slate-500 mb-3">
        Read-only report: every Pending QuickBooks estimate linked to a lead, and whether it would be eligible to
        enroll in the estimate follow-up sequence today. Never sends anything, never enrolls anything — a
        <strong> Pending</strong> QuickBooks status alone is never treated as proof the estimate was actually sent
        to the customer; only QuickBooks' own confirmed-sent evidence or an explicit human confirmation does that.
      </p>
      <button onClick={run} disabled={loading} className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-xs font-bold rounded hover:bg-blue-700 disabled:opacity-50 mb-3">
        {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Eye className="w-3.5 h-3.5" />} Run Report
      </button>
      {error && <div className="p-3 bg-red-50 border border-red-200 rounded text-sm text-red-700">{error}</div>}
      {report && (
        <>
          <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
            <div className="flex gap-3">
              {Object.entries(report.by_state || {}).map(([state, count]) => (
                <div key={state} className="bg-white border border-slate-200 rounded-lg px-4 py-2 text-center">
                  <div className="text-xl font-bold text-slate-800">{count}</div>
                  <div className="text-[10px] font-semibold text-slate-400 uppercase">{DRY_RUN_STATE_LABEL[state] || state.replace(/_/g, " ")}</div>
                </div>
              ))}
            </div>
            <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-600 cursor-pointer select-none">
              <input type="checkbox" checked={eligibleOnly} onChange={(e) => setEligibleOnly(e.target.checked)} />
              Eligible / enrolled only
            </label>
          </div>
          <div className="text-xs text-slate-500 mb-2">
            <strong className="text-slate-700">{report.unique_customers ?? leads.length}</strong> unique customer{(report.unique_customers ?? leads.length) === 1 ? "" : "s"}
            {" "}across <strong className="text-slate-700">{report.total ?? leads.length}</strong> individual estimate{(report.total ?? leads.length) === 1 ? "" : "s"}
            {rows.length !== leads.length && <> &middot; showing {rows.length} of {leads.length}</>}
          </div>
          {report.pending_estimates_without_baseline > 0 && (
            <div className="mb-3 p-2 bg-amber-50 border border-amber-200 rounded text-xs text-amber-800">
              <strong>{report.pending_estimates_without_baseline}</strong> Pending estimate{report.pending_estimates_without_baseline === 1 ? "" : "s"} still
              {" "}have no content-revision baseline on file yet — the automatic sync-based trigger only starts recognizing a NEW or REVISED proposal once a
              {" "}baseline exists for it. Let at least one full sync cycle complete before approving an activation cutoff.
            </div>
          )}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden max-h-[600px] overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left px-3 py-2 font-semibold">Customer</th>
                  <th className="text-left px-3 py-2 font-semibold">Sales Rep</th>
                  <th className="text-left px-3 py-2 font-semibold">Lead Status</th>
                  <th className="text-left px-3 py-2 font-semibold">Proposal Type</th>
                  <th className="text-left px-3 py-2 font-semibold">Estimate #</th>
                  <th className="text-left px-3 py-2 font-semibold">Estimate Date</th>
                  <th className="text-left px-3 py-2 font-semibold">Qualifying Sync</th>
                  <th className="text-left px-3 py-2 font-semibold">Eligibility</th>
                  <th className="text-left px-3 py-2 font-semibold">Reasons</th>
                  <th className="text-left px-3 py-2 font-semibold">Next Follow-Up</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((l) => {
                  // Deliberately NEVER "verified sent" — the new sync-based
                  // trigger's own timestamp is a SYNC EVENT, not proof of
                  // email delivery (see this page's own disclaimer above
                  // the table). The old qb_email_delivery_time, when
                  // present, genuinely is QuickBooks-confirmed-sent
                  // evidence from the separate, superseded trigger —
                  // labeled identically here since both answer the same
                  // "when did this qualify" question for this row.
                  const qualifyingSync = l.qualifying_sync_timestamp || l.qb_email_delivery_time || null;
                  return (
                    <tr key={`${l.lead_id}-${l.estimate_id}`} className="border-t border-slate-100">
                      <td className="px-3 py-2">
                        <Link to={`/leads/${l.lead_id}`} className="text-blue-600 hover:underline font-medium">
                          {l.customer_name || l.lead_id}
                        </Link>
                      </td>
                      <td className="px-3 py-2 text-slate-500">{l.assigned_rep || "—"}</td>
                      <td className="px-3 py-2 text-slate-500">{l.lead_status || "—"}</td>
                      <td className="px-3 py-2 text-slate-500">{PROPOSAL_TYPE_LABEL[l.proposal_role || l.proposal_type] || "—"}</td>
                      <td className="px-3 py-2">{l.qb_estimate_number || "—"}</td>
                      <td className="px-3 py-2 text-slate-500">{fmtDate(l.estimate_date)}</td>
                      <td className="px-3 py-2 text-slate-500">
                        {qualifyingSync ? fmtDateTime(qualifyingSync) : <span className="text-slate-400">Not yet detected</span>}
                      </td>
                      <td className="px-3 py-2">
                        <span className={
                          l.state === "already_enrolled" ? "text-emerald-700 font-semibold"
                            : (l.state === "eligible_awaiting_sent_confirmation" || l.state === "pending_sync_enrollment") ? "text-blue-700 font-semibold"
                              : l.state === "historical_excluded_requires_manual_enrollment" ? "text-amber-700 font-semibold"
                                : "text-slate-500"
                        }>
                          {DRY_RUN_STATE_LABEL[l.state] || l.state.replace(/_/g, " ")}
                          {l.state === "already_enrolled" && l.sequence_status ? ` (${STATUS_LABEL[l.sequence_status] || l.sequence_status})` : ""}
                          {l.state === "historical_excluded_requires_manual_enrollment" && l.historical_age_days != null ? ` (~${l.historical_age_days}d old)` : ""}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-slate-500">
                        {(l.reasons || []).length > 0 ? (
                          <ul className="list-disc pl-3">
                            {l.reasons.map((r) => <li key={r}>{reasonLabel(r)}</li>)}
                          </ul>
                        ) : "—"}
                      </td>
                      <td className="px-3 py-2 text-slate-500">
                        {l.next_scheduled_step
                          ? `Day ${l.next_scheduled_step.stepNumber} — due ${fmtDateTime(l.next_scheduled_step.dueAt)}`
                          : "—"}
                      </td>
                    </tr>
                  );
                })}
                {rows.length === 0 && (
                  <tr><td colSpan={10} className="px-3 py-6 text-center text-slate-400">No estimates match this filter.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="text-[10px] text-slate-400 mt-2">Generated: {new Date(report.generated_at).toLocaleString()}</div>
        </>
      )}
    </div>
  );
}

function AutomationStatusTab({ isAdmin }) {
  const [status, setStatus] = useState(null);
  const [sendingConfig, setSendingConfig] = useState(null);
  const [ambiguous, setAmbiguous] = useState(null);
  const [postAppointmentSync, setPostAppointmentSync] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [resolving, setResolving] = useState(null);
  const [savingFlags, setSavingFlags] = useState(false);
  const [confirmingDisableDryRun, setConfirmingDisableDryRun] = useState(false);

  const load = () => {
    setLoading(true);
    setError(null);
    Promise.all([api.getAutomationStatus(), api.getAmbiguousReplies(), api.getPostAppointmentSyncStatus()])
      .then(([statusRes, ambiguousRes, syncRes]) => {
        // Defensive fallbacks (same production-incident class as the
        // Overview/Dry-Run tabs above): a malformed or unexpected response
        // must never crash this page via an unguarded property/array access.
        setStatus(statusRes?.replyMonitoring || {});
        setSendingConfig(statusRes?.sendingConfig || null);
        setAmbiguous(ambiguousRes?.ambiguousReplies || []);
        setPostAppointmentSync(syncRes || {});
        setLoading(false);
      })
      .catch((e) => { setError(e.data?.message || e.message || "Failed to load"); setLoading(false); });
  };

  useEffect(() => { load(); }, []);

  const resolve = async (id) => {
    setResolving(id);
    try {
      await api.resolveAmbiguousReply(id);
      load();
    } catch (e) {
      setError(e.data?.message || e.message || "Failed to resolve");
    } finally {
      setResolving(null);
    }
  };

  const setFlag = async (flags) => {
    setSavingFlags(true);
    setError(null);
    try {
      await api.setRuntimeFlags(flags);
      setConfirmingDisableDryRun(false);
      load();
    } catch (e) {
      setError(e.data?.message || e.message || "Failed to update sending mode");
    } finally {
      setSavingFlags(false);
    }
  };

  if (loading) return <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>;
  if (error) return <div className="p-3 bg-red-50 border border-red-200 rounded text-sm text-red-700">{error}</div>;

  const healthy = status.enabled && status.healthyForSending;

  return (
    <div>
      {sendingConfig && (
        <div className={`mb-4 p-3 rounded-lg border text-sm ${sendingConfig.dryRun ? "bg-slate-50 border-slate-200 text-slate-800" : "bg-red-50 border-red-300 text-red-800"}`}>
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="font-bold mb-1">
              Sending mode: {sendingConfig.dryRun ? "DRY-RUN (no real customer emails are sent)" : "⚠ LIVE — real customer emails CAN send"}
            </div>
            {isAdmin && !confirmingDisableDryRun && (
              <button
                onClick={() => (sendingConfig.dryRun ? setConfirmingDisableDryRun(true) : setFlag({ dryRun: true }))}
                disabled={savingFlags}
                className={`text-[11px] font-bold px-2.5 py-1 rounded whitespace-nowrap disabled:opacity-50 ${sendingConfig.dryRun ? "bg-red-600 text-white hover:bg-red-700" : "bg-slate-600 text-white hover:bg-slate-700"}`}
              >
                {savingFlags ? "Saving…" : sendingConfig.dryRun ? "Disable dry-run (go LIVE)" : "Re-enable dry-run"}
              </button>
            )}
          </div>
          {isAdmin && confirmingDisableDryRun && (
            <div className="mt-2 p-2 bg-white border border-red-300 rounded">
              <p className="text-xs font-semibold text-red-700 mb-2">
                This allows real customer emails to send for every eligible due step, across every lead. Are you sure?
              </p>
              <div className="flex gap-2">
                <button onClick={() => setFlag({ dryRun: false })} disabled={savingFlags} className="text-[11px] font-bold px-3 py-1.5 bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50">
                  {savingFlags ? "Saving…" : "Yes, go live"}
                </button>
                <button onClick={() => setConfirmingDisableDryRun(false)} disabled={savingFlags} className="text-[11px] font-bold px-3 py-1.5 bg-white border border-slate-300 text-slate-600 rounded hover:bg-slate-50 disabled:opacity-50">
                  Cancel
                </button>
              </div>
            </div>
          )}
          <div className="text-xs mt-1">
            This reads the shared, DB-backed sending-config row both Railway services read — never a per-service env var, which has no effect once this row exists.
            {!sendingConfig.dryRun && sendingConfig.liveSendAllowlistActive && ` A live-send allowlist is also active, restricting real sends to ${sendingConfig.liveSendAllowlistSize} specific sequence/recipient entr${sendingConfig.liveSendAllowlistSize === 1 ? 'y' : 'ies'}.`}
            {!sendingConfig.dryRun && !sendingConfig.liveSendAllowlistActive && " No live-send allowlist is active — every eligible due step across every lead can send."}
          </div>
        </div>
      )}
      <div className={`mb-4 p-3 rounded-lg border text-sm ${healthy ? "bg-emerald-50 border-emerald-200 text-emerald-800" : "bg-amber-50 border-amber-200 text-amber-800"}`}>
        <div className="font-bold mb-1">
          Reply monitoring: {status.enabled ? (healthy ? "Healthy" : `Enabled but ${status.status || "unhealthy"}`) : "Disabled"}
        </div>
        <div className="text-xs">
          {!healthy && "Per the fail-closed safety rule, EVERY estimate follow-up send across EVERY lead is currently held until this recovers."}
          {healthy && "Automated estimate follow-up emails may send normally — reply detection is active and polling Gmail successfully."}
        </div>
        {status.lastSuccessAt && (
          <div className="text-[11px] mt-1 opacity-75">Last successful poll: {new Date(status.lastSuccessAt).toLocaleString()}</div>
        )}
        {status.lastError && (
          <div className="text-[11px] mt-1 opacity-75">Last error: {status.lastError}</div>
        )}
      </div>

      <h3 className="text-sm font-bold text-slate-700 mb-2">Automatic Post-Appointment QuickBooks Sync — Failed/Overdue Jobs</h3>
      <p className="text-xs text-slate-500 mb-3">
        A row is "overdue" when it has waited more than {postAppointmentSync?.overdueMinutesThreshold ?? 90} minutes past
        its scheduled check — a sign the reminder worker tick itself isn't running, not a normal scheduling gap.
      </p>
      <div className="mb-4 flex gap-3 text-xs">
        {Object.entries(postAppointmentSync?.counts || {}).map(([k, v]) => (
          <span key={k} className="px-2.5 py-1 bg-slate-100 rounded font-semibold text-slate-600">{k}: {v}</span>
        ))}
        {Object.keys(postAppointmentSync?.counts || {}).length === 0 && (
          <span className="text-slate-400">No post-appointment sync jobs tracked yet.</span>
        )}
      </div>
      {(postAppointmentSync?.overdue?.length > 0) && (
        <div className="mb-4 bg-white border border-amber-200 rounded-lg overflow-hidden">
          <div className="px-3 py-1.5 bg-amber-50 text-amber-800 text-xs font-bold">Overdue</div>
          <table className="w-full text-xs">
            <tbody>
              {postAppointmentSync.overdue.map((r) => (
                <tr key={r.id} className="border-t border-slate-100">
                  <td className="px-3 py-2">{r.leadName}</td>
                  <td className="px-3 py-2 text-slate-400">attempt {r.attemptNumber}</td>
                  <td className="px-3 py-2 text-slate-400">due {new Date(r.nextAttemptAt).toLocaleString()}</td>
                  <td className="px-3 py-2 text-slate-500">{r.lastResult || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(postAppointmentSync?.recentErrors?.length > 0) && (
        <div className="mb-4 bg-white border border-red-200 rounded-lg overflow-hidden">
          <div className="px-3 py-1.5 bg-red-50 text-red-800 text-xs font-bold">Recent QuickBooks check failures (retry pending)</div>
          <table className="w-full text-xs">
            <tbody>
              {postAppointmentSync.recentErrors.map((r) => (
                <tr key={r.id} className="border-t border-slate-100">
                  <td className="px-3 py-2">{r.leadName}</td>
                  <td className="px-3 py-2 text-slate-400">attempt {r.attemptNumber}</td>
                  <td className="px-3 py-2 text-red-600">{r.lastError}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3 className="text-sm font-bold text-slate-700 mb-2">Ambiguous Replies — Manual Triage</h3>
      <p className="text-xs text-slate-500 mb-3">
        An inbound reply that could not be matched to exactly one active/paused sequence (zero or multiple
        candidates) is recorded here rather than guessed. Resolve once reviewed.
      </p>
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 text-slate-500">
            <tr>
              <th className="text-left px-3 py-2 font-semibold">From</th>
              <th className="text-left px-3 py-2 font-semibold">Reason</th>
              <th className="text-left px-3 py-2 font-semibold">Candidates</th>
              <th className="text-left px-3 py-2 font-semibold">Received</th>
              <th className="text-left px-3 py-2 font-semibold">Status</th>
              <th className="px-3 py-2"></th>
            </tr>
          </thead>
          <tbody>
            {ambiguous.map((r) => (
              <tr key={r.id} className="border-t border-slate-100">
                <td className="px-3 py-2">{r.from_address}</td>
                <td className="px-3 py-2 text-slate-500">{r.reason.replace(/_/g, " ")}</td>
                <td className="px-3 py-2">{(r.candidate_sequence_ids || []).length}</td>
                <td className="px-3 py-2 text-slate-400">{r.received_at ? new Date(r.received_at).toLocaleString() : "—"}</td>
                <td className="px-3 py-2">{r.resolved ? <span className="text-emerald-600">Resolved</span> : <span className="text-amber-600">Needs review</span>}</td>
                <td className="px-3 py-2">
                  {!r.resolved && (
                    <button disabled={resolving === r.id} onClick={() => resolve(r.id)} className="text-blue-600 hover:underline disabled:opacity-50">
                      Mark Resolved
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {ambiguous.length === 0 && (
              <tr><td colSpan={6} className="px-3 py-6 text-center text-slate-400">No ambiguous replies.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function TemplateEditorTab({ isAdmin }) {
  const [templates, setTemplates] = useState(null);
  const [selected, setSelected] = useState(null);
  const [subject, setSubject] = useState("");
  const [bodyHtml, setBodyHtml] = useState("");
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const load = () => {
    api.listTemplates()
      .then((res) => {
        setTemplates(res.templates);
        if (res.templates.length) selectTemplate(res.templates[0]);
      })
      .catch((e) => setError(e.data?.message || e.message || "Failed to load templates"));
  };

  useEffect(() => { load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);

  const selectTemplate = (t) => {
    setSelected(t);
    setSubject(t.template?.subject || "");
    setBodyHtml(t.template?.body_html || "");
    setSaved(false);
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.saveTemplate(selected.templateKey, { subject, bodyHtml });
      setSaved(true);
      load();
    } catch (e) {
      setError(e.data?.message || e.message || "Save failed");
    } finally {
      setSaving(false);
    }
  };

  if (!templates) return <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>;

  return (
    <div className="flex gap-4">
      <div className="w-48 flex-shrink-0">
        {templates.map((t) => (
          <button
            key={t.templateKey}
            onClick={() => selectTemplate(t)}
            className={`w-full text-left px-3 py-2 text-xs rounded mb-1 ${selected?.templateKey === t.templateKey ? "bg-blue-50 text-blue-700 font-semibold" : "text-slate-600 hover:bg-slate-50"}`}
          >
            Day {t.dayOffset} — Step {t.stepNumber}
            <div className="text-[10px] text-slate-400">v{t.template?.version || 1}</div>
          </button>
        ))}
      </div>
      <div className="flex-1">
        {error && <div className="mb-2 p-2 bg-red-50 border border-red-200 rounded text-xs text-red-700">{error}</div>}
        {saved && <div className="mb-2 p-2 bg-emerald-50 border border-emerald-200 rounded text-xs text-emerald-700">Saved as a new version.</div>}
        <label className="text-[10px] font-bold text-slate-500 uppercase">Subject</label>
        <input
          type="text" value={subject} onChange={(e) => { setSubject(e.target.value); setSaved(false); }}
          disabled={!isAdmin}
          className="w-full mb-3 text-sm border border-slate-200 rounded px-2 py-1.5 disabled:bg-slate-50"
        />
        <label className="text-[10px] font-bold text-slate-500 uppercase">Body (HTML, supports {"{{first_name}}"} / {"{{sales_rep_name}}"})</label>
        <textarea
          value={bodyHtml} onChange={(e) => { setBodyHtml(e.target.value); setSaved(false); }}
          disabled={!isAdmin}
          rows={12}
          className="w-full text-sm border border-slate-200 rounded px-2 py-1.5 font-mono disabled:bg-slate-50"
        />
        {isAdmin ? (
          <button onClick={save} disabled={saving} className="mt-2 flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-xs font-bold rounded hover:bg-blue-700 disabled:opacity-50">
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save as New Version
          </button>
        ) : (
          <p className="mt-2 text-[11px] text-slate-400">Template editing is admin-only.</p>
        )}
      </div>
    </div>
  );
}

export default function EstimateFollowUps() {
  const [currentUser, setCurrentUser] = useState(null);
  const [tab, setTab] = useState("overview");

  useEffect(() => { railwayApi.me().then((r) => setCurrentUser(r.user)).catch(() => {}); }, []);

  const isAdminOrManager = currentUser && (currentUser.role === "admin" || currentUser.role === "manager");

  // Wait for the role to be known before rendering any tab — otherwise the
  // default Overview tab's own effect would optimistically call the
  // admin-only API before we know whether this user is actually allowed to
  // see it (server-side 403 is the real enforcement either way, but there's
  // no reason to fire the call at all for someone we're about to turn away).
  if (!currentUser) return null;

  if (!isAdminOrManager) {
    return (
      <div className="max-w-xl mx-auto mt-10 bg-white border border-slate-200 rounded-lg p-8 text-center">
        <h2 className="text-lg font-bold text-slate-800 mb-2">Admins and Managers Only</h2>
        <p className="text-sm text-slate-500">This page requires admin or manager access.</p>
        <Link to="/" className="inline-block mt-4 text-sm text-blue-600 hover:underline">← Back to Dashboard</Link>
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto p-6">
      <Link to="/settings" className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 transition-colors mb-4">
        <ArrowLeft className="w-3.5 h-3.5" /> Back to Settings
      </Link>
      <h1 className="text-xl font-bold text-slate-800 mb-4">Estimate Follow-Up Automation</h1>

      {/* Matches Settings' own category pill bar (navy-and-gold, not the
          generic blue this tab bar used before). */}
      <div className="flex bg-white border border-slate-200 rounded-lg p-1 gap-0.5 mb-6 flex-wrap">
        {[["overview", "Overview"], ["automation", "Automation Status"], ["dry-run", "Dry-Run Report"], ["templates", "Templates"]].map(([key, label]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`px-3 py-2 text-xs font-semibold rounded-md transition-all ${
              tab === key ? "bg-amber-600 text-white shadow-sm" : "text-slate-500 hover:text-slate-700 hover:bg-slate-50"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "overview" && <OverviewTab />}
      {tab === "automation" && <AutomationStatusTab isAdmin={currentUser?.role === "admin"} />}
      {tab === "dry-run" && <DryRunReportTab isAdminOrManager={isAdminOrManager} isAdmin={currentUser?.role === "admin"} />}
      {tab === "templates" && <TemplateEditorTab isAdmin={currentUser?.role === "admin"} />}
    </div>
  );
}
