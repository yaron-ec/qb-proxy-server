/**
 * EstimateFollowUpPanel — Lead Detail section for the automated 14-day
 * estimate follow-up email sequence.
 *
 * Visible to every role Lead Detail itself is visible to — ownership/
 * authorization (admin/manager see everything, office read-only, sales_rep
 * only their own leads) is enforced server-side via the SAME
 * routes/leads.js#resolveOwnerScope every other lead sub-resource reuses;
 * this component never duplicates that check, it just renders what the API
 * returns or a 403.
 *
 * Reply detection is now AUTOMATIC (lib/estimateFollowupReplyDetection.js
 * polls Gmail and pauses a sequence the moment a genuine customer reply is
 * detected — no rep action required in normal operation). The banner below
 * surfaces the live health of that monitoring (never a static claim) since
 * the engine's fail-closed gate holds ALL due sends, for every sequence,
 * whenever reply monitoring is disabled or unhealthy. Pause/Stop below
 * remain available as a manual override for exceptional cases.
 */
import { useEffect, useState, useCallback } from "react";
import { Loader2, Mail, Pause, Play, Square, Eye, CheckCircle2, AlertTriangle, Clock, XCircle } from "lucide-react";
import * as api from "@/api/railway/estimateFollowups";
import { reasonLabel } from "@/lib/estimateFollowupReasonLabels";

const STATE_LABEL = {
  not_eligible: "Not Eligible",
  awaiting_sent_confirmation: "Awaiting Sent Confirmation",
  scheduled: "Scheduled",
  active: "Active",
  paused: "Paused",
  completed: "Completed",
  stopped: "Stopped",
  failed: "Failed",
};

const STATE_BADGE = {
  not_eligible: "bg-slate-100 text-slate-500",
  awaiting_sent_confirmation: "bg-amber-100 text-amber-700",
  scheduled: "bg-blue-100 text-blue-700",
  active: "bg-emerald-100 text-emerald-700",
  paused: "bg-amber-100 text-amber-700",
  completed: "bg-slate-100 text-slate-700",
  stopped: "bg-red-100 text-red-700",
  failed: "bg-red-100 text-red-700",
};

const STEP_STATUS_ICON = {
  sent: { Icon: CheckCircle2, color: "text-emerald-600" },
  pending: { Icon: Clock, color: "text-slate-400" },
  processing: { Icon: Loader2, color: "text-blue-500" },
  skipped: { Icon: AlertTriangle, color: "text-amber-500" },
  failed: { Icon: XCircle, color: "text-red-600" },
  cancelled: { Icon: XCircle, color: "text-slate-400" },
};


function fmtDate(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

function StepRow({ step }) {
  const { Icon, color } = STEP_STATUS_ICON[step.status] || STEP_STATUS_ICON.pending;
  return (
    <div className="flex items-center justify-between gap-3 py-1.5 border-b border-slate-100 last:border-b-0">
      <div className="flex items-center gap-2 min-w-0">
        <Icon className={`w-3.5 h-3.5 flex-shrink-0 ${color} ${step.status === "processing" ? "animate-spin" : ""}`} />
        <span className="text-xs text-slate-700 truncate">Day {step.dayOffset} — Step {step.stepNumber}</span>
      </div>
      <div className="text-right flex-shrink-0">
        <div className="text-[11px] font-semibold text-slate-600 capitalize">{step.status}</div>
        <div className="text-[10px] text-slate-400">Scheduled: {fmtDate(step.dueAt)}</div>
        {step.sentAt && <div className="text-[10px] text-slate-400">Sent: {fmtDate(step.sentAt)}</div>}
        {step.attempts > 1 && <div className="text-[9px] text-amber-600">{step.attempts} attempts</div>}
        {step.skippedReason && <div className="text-[9px] text-amber-600">{step.skippedReason.replace(/_/g, " ")}</div>}
        {step.lastError && <div className="text-[9px] text-red-600 max-w-[180px] truncate" title={step.lastError}>{step.lastError}</div>}
      </div>
    </div>
  );
}

const ENROLLMENT_METHOD_LABEL = {
  manual_enroll: "Manual",
  confirm_sent: "Confirm Sent",
  auto_qb_email_status: "Automatic (QuickBooks EmailStatus)",
  auto_post_appointment_sync: "Automatic (Post-Appointment Sync)",
  auto_qb_sync_revision: "Automatic (QuickBooks Sync)",
};

const PROPOSAL_ROLE_LABEL = {
  original_sale: "Original Sale",
  additional_work: "Change Order / Additional Work",
};

const SYNC_RESULT_LABEL = {
  not_found: "No estimate found yet",
  found_unverified: "Estimate found — awaiting delivery confirmation",
  found_verified_enrolled: "Estimate confirmed sent — enrolled",
  lead_ineligible: "Stopped — lead no longer eligible",
  error: "QuickBooks check failed — will retry",
};

// Required distinction (December 2026 "Saleem Sheriff" incident): the CRM
// must clearly tell apart Pending / Successful / No estimate found /
// Temporary failure / Permanent failure / Canceled-or-obsolete-appointment-
// job — never collapse a genuine retryable error into the same plain
// "Pending" badge a row that simply hasn't failed yet would show, and never
// confuse a row invalidated because ITS OWN appointment was rescheduled/
// cancelled with any of the above. See lib/postAppointmentEstimateSync.js
// #reconcileObsoleteRows for the backend fix this label surfaces.
function displayStatusLabel(s) {
  if (s.status === "canceled_obsolete") return "Canceled — obsolete appointment job";
  if (s.status === "completed") return "Successful synchronization";
  if (s.status === "expired") return "Permanent failure — no estimate found within the 7-day window";
  if (s.status === "stopped") return "Stopped — lead no longer eligible";
  if (s.status === "processing") return "Checking now";
  if (s.status === "pending") return s.lastResult === "error" ? "Temporary failure — will retry" : "Pending";
  return s.status;
}

const OBSOLETE_REASON_LABEL = {
  appointment_rescheduled: "This appointment was rescheduled — the new appointment time gets its own sync job automatically.",
  appointment_cancelled: "This appointment was cancelled.",
};

function fmtDateTime(iso) {
  if (!iso) return "—";
  try { return new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }); } catch { return iso; }
}

function PostAppointmentSyncSection({ syncs }) {
  if (!syncs || syncs.length === 0) return null;
  return (
    <div className="mb-3 border border-slate-200 rounded">
      <div className="px-2.5 py-1.5 border-b border-slate-100 flex items-center gap-1.5">
        <Clock className="w-3.5 h-3.5 text-slate-400" />
        <span className="text-[11px] font-bold text-slate-700">Automatic Post-Appointment QuickBooks Sync</span>
      </div>
      <div className="divide-y divide-slate-100">
        {syncs.map((s) => (
          <div key={s.id} className="px-2.5 py-2 text-[11px]">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-700">
                Appointment: {fmtDateTime(s.appointment.startAt)}
                {s.appointment.typeName ? ` (${s.appointment.typeName})` : ""}
              </span>
              <span className="flex items-center gap-1">
                {s.status === "completed" && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />}
                {s.status === "stopped" && <XCircle className="w-3.5 h-3.5 text-slate-400" />}
                {s.status === "expired" && <AlertTriangle className="w-3.5 h-3.5 text-red-500" />}
                {s.status === "canceled_obsolete" && <XCircle className="w-3.5 h-3.5 text-slate-400" />}
                {s.status === "pending" && s.lastResult === "error" && <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />}
                {(s.status === "processing" || (s.status === "pending" && s.lastResult !== "error")) && <Loader2 className="w-3.5 h-3.5 text-blue-500" />}
                <span className="text-slate-500">{displayStatusLabel(s)}</span>
              </span>
            </div>
            <div className="text-slate-500 mt-0.5">
              {s.lastResult ? (SYNC_RESULT_LABEL[s.lastResult] || s.lastResult) : "Not yet checked"}
              {s.lastAttemptAt ? ` — last checked ${fmtDateTime(s.lastAttemptAt)}` : ""}
            </div>
            {s.status === "pending" && s.nextAttemptAt && (
              <div className="text-slate-400">Next check: {fmtDateTime(s.nextAttemptAt)}</div>
            )}
            {s.status === "canceled_obsolete" && (
              <div className="text-slate-400 mt-0.5">{OBSOLETE_REASON_LABEL[s.stoppedReason] || "This appointment is no longer active."}</div>
            )}
            {s.estimate && (
              <div className="mt-0.5">
                QB Estimate #{s.estimate.qbEstimateNumber} ({s.estimate.estimateStatus}) —{" "}
                {s.estimate.deliveryVerified ? (
                  <span className="text-emerald-700 font-semibold">delivery verified</span>
                ) : (
                  <span className="text-amber-700">delivery not yet verified</span>
                )}
                {s.estimate.qbAppUrl && (
                  <>
                    {" "}
                    <a href={s.estimate.qbAppUrl} target="_blank" rel="noreferrer" className="text-blue-600 underline">
                      View in QuickBooks
                    </a>
                  </>
                )}
              </div>
            )}
            {s.stoppedReason && s.status !== "canceled_obsolete" && <div className="text-slate-400 mt-0.5">Reason: {s.stoppedReason}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

function ReplyMonitoringBanner({ replyMonitoring }) {
  if (!replyMonitoring) return null;
  if (replyMonitoring.enabled && replyMonitoring.healthyForSending) {
    return (
      <div className="mb-2 p-2 bg-emerald-50 border border-emerald-200 rounded text-[10px] text-emerald-800">
        <strong>Automatic reply detection is active.</strong> A genuine customer reply will automatically pause this sequence — no rep action required.
      </div>
    );
  }
  if (replyMonitoring.enabled) {
    return (
      <div className="mb-2 p-2 bg-amber-50 border border-amber-200 rounded text-[10px] text-amber-800">
        <strong>Reply monitoring is enabled but not currently healthy</strong> (status: {replyMonitoring.status}). Per the fail-closed safety rule, automated estimate follow-up emails are held — for every lead, not just this one — until monitoring recovers. You can still Pause/Stop below if needed.
      </div>
    );
  }
  return (
    <div className="mb-2 p-2 bg-amber-50 border border-amber-200 rounded text-[10px] text-amber-800">
      <strong>Automatic reply detection is not yet enabled</strong> for this installation. Per the fail-closed safety rule, automated estimate follow-up emails are held — for every lead — until an operator enables it. You can still Pause/Stop below if a customer replies.
    </div>
  );
}

function PreviewModal({ leadId, onClose }) {
  const [previews, setPreviews] = useState(null);
  const [error, setError] = useState(null);
  const [activeStep, setActiveStep] = useState(0);

  useEffect(() => {
    api.getPreview(leadId)
      .then((res) => setPreviews(res.previews))
      .catch((e) => setError(e.data?.message || e.message || "Failed to load preview"));
  }, [leadId]);

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl max-w-2xl w-full max-h-[85vh] overflow-hidden flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
          <span className="text-sm font-bold text-slate-800">Estimate Follow-Up — Email Previews</span>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 text-sm">Close</button>
        </div>
        {error && <div className="p-4 text-xs text-red-600">{error}</div>}
        {!error && !previews && <div className="p-8 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>}
        {previews && (
          <div className="flex flex-1 min-h-0">
            <div className="w-36 border-r border-slate-100 overflow-y-auto flex-shrink-0">
              {previews.map((p, i) => (
                <button
                  key={p.stepNumber}
                  onClick={() => setActiveStep(i)}
                  className={`w-full text-left px-3 py-2 text-[11px] border-b border-slate-50 ${i === activeStep ? "bg-blue-50 text-blue-700 font-semibold" : "text-slate-600 hover:bg-slate-50"}`}
                >
                  Day {p.dayOffset} (Step {p.stepNumber})
                </button>
              ))}
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <div className="text-[11px] font-semibold text-slate-500 mb-1">Subject</div>
              <div className="text-sm text-slate-800 mb-3">{previews[activeStep].subject}</div>
              <div className="text-[11px] font-semibold text-slate-500 mb-1">Body</div>
              <iframe
                title={`Preview step ${previews[activeStep].stepNumber}`}
                srcDoc={previews[activeStep].html}
                sandbox=""
                className="w-full h-72 border border-slate-200 rounded"
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function EstimateFollowUpPanel({ lead, currentUser }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [selectedEstimateId, setSelectedEstimateId] = useState(null);
  // Historical-estimate protection (December 2026) — set when the backend
  // refuses an enrollment with 409 historical_confirmation_required
  // (lib/estimateFollowupEngine.js#enroll). Holds everything needed to
  // show the real verified-sent date + age and re-submit the SAME action
  // with acknowledgeHistorical:true once the rep/admin explicitly confirms.
  const [historicalConfirm, setHistoricalConfirm] = useState(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    api.getState(lead.id)
      .then((res) => { setData(res); setLoading(false); })
      .catch((e) => { setError(e.data?.message || e.message || "Failed to load"); setLoading(false); });
  }, [lead.id]);

  useEffect(() => { load(); }, [load]);

  const run = async (fn, { onHistorical } = {}) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      if (onHistorical && e.status === 409 && e.data?.error === "historical_confirmation_required") {
        onHistorical(e.data);
      } else {
        setError(e.data?.message || e.message || "Action failed");
      }
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="p-3 flex items-center gap-2 text-xs text-slate-400">
        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading estimate follow-up status…
      </div>
    );
  }

  const isAdminOrManager = currentUser?.role === "admin" || currentUser?.role === "manager";
  const state = data?.state;
  const candidates = data?.candidateEstimates || [];
  const selectedCandidate = candidates.find((c) => c.id === selectedEstimateId) || (candidates.length === 1 ? candidates[0] : null);
  // When QuickBooks already reports a real verified-sent date for the
  // selected estimate, use THAT real date as sentAt — never silently
  // default to "now," which would misrepresent when the estimate was
  // actually sent and reset the 6-email schedule's own anchor.
  const sentAtForAction = selectedCandidate?.historicalPreview?.sentAt || undefined;
  const historicalPreview = selectedCandidate?.historicalPreview;

  const doConfirm = (acknowledgeHistorical) => api.confirmSent(lead.id, { handoffEstimateId: selectedEstimateId, sentAt: sentAtForAction, acknowledgeHistorical });
  const doManualEnroll = (acknowledgeHistorical) => api.manualEnroll(lead.id, { handoffEstimateId: selectedEstimateId, sentAt: sentAtForAction, acknowledgeHistorical });
  const runEnroll = (doFn) => run(() => doFn(false), { onHistorical: (d) => setHistoricalConfirm({ ...d, retryFn: () => doFn(true) }) });

  return (
    <div className="border border-slate-200 rounded-lg bg-white">
      <div className="flex items-center justify-between px-3 py-2.5 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <Mail className="w-4 h-4 text-slate-400" />
          <span className="text-xs font-bold text-slate-700">Estimate Email Follow-Up</span>
        </div>
        {state && (
          <span className={`text-[10px] font-bold px-2 py-0.5 rounded ${STATE_BADGE[state]}`}>{STATE_LABEL[state]}</span>
        )}
      </div>

      <div className="px-3 py-2.5">
        <ReplyMonitoringBanner replyMonitoring={data?.replyMonitoring} />
        <PostAppointmentSyncSection syncs={data?.postAppointmentSyncs} />

        {error && <div className="mb-2 p-2 bg-red-50 border border-red-200 rounded text-[11px] text-red-700">{error}</div>}

        {state === "not_eligible" && (
          <div>
            <p className="text-[11px] text-slate-500 mb-1">This lead is not currently eligible to enroll:</p>
            <ul className="list-disc ml-4 text-[11px] text-slate-600 mb-2">
              {(data.eligibilityReasons || []).map((r) => <li key={r}>{reasonLabel(r)}</li>)}
            </ul>
          </div>
        )}

        {state === "awaiting_sent_confirmation" && (
          <div>
            <p className="text-[11px] text-slate-600 mb-2">
              This lead has a Pending estimate and is eligible to enroll. Enrollment happens automatically once
              QuickBooks itself confirms the estimate was emailed to the customer (EmailStatus=EmailSent) — no
              action is required in normal operation. Use the button below only to confirm/enroll manually for
              an exceptional case (e.g. the estimate was sent a way QuickBooks can't see).
            </p>
            {historicalPreview?.isHistorical && (
              <div className="mb-2 p-2 bg-amber-50 border border-amber-200 rounded text-[11px] text-amber-800">
                <strong>Historical estimate:</strong> QuickBooks' own verified-sent date for this estimate is{" "}
                {fmtDate(historicalPreview.sentAt)} (~{historicalPreview.ageDays} day{historicalPreview.ageDays === 1 ? "" : "s"} ago).
                {" "}Enrolling it will require an extra confirmation and will skip any already-past-due reminder step
                — never an immediate catch-up email.
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                disabled={busy}
                onClick={() => runEnroll(doConfirm)}
                className="px-3 py-1.5 bg-blue-600 text-white text-[11px] font-bold rounded hover:bg-blue-700 disabled:opacity-50"
              >
                Confirm Estimate Sent — Start Sequence
              </button>
              {isAdminOrManager && (
                <button
                  disabled={busy}
                  onClick={() => runEnroll(doManualEnroll)}
                  className="px-3 py-1.5 bg-white border border-slate-300 text-slate-700 text-[11px] font-bold rounded hover:bg-slate-50 disabled:opacity-50"
                >
                  Manually Enroll (admin/manager)
                </button>
              )}
              <button onClick={() => setShowPreview(true)} className="flex items-center gap-1 px-3 py-1.5 text-[11px] font-bold text-slate-600 hover:text-slate-800">
                <Eye className="w-3.5 h-3.5" /> Preview all 6 emails
              </button>
            </div>
            {historicalConfirm && (
              <div className="mt-2 p-3 bg-amber-50 border border-amber-300 rounded">
                <p className="text-[11px] text-amber-900 mb-1">
                  <strong>Confirm historical enrollment.</strong> The verified send date for this estimate is{" "}
                  {fmtDate(historicalConfirm.sentAt)} (~{historicalConfirm.ageDays} day{historicalConfirm.ageDays === 1 ? "" : "s"} ago):
                </p>
                <ul className="list-disc ml-4 text-[11px] text-amber-800 mb-2">
                  {(historicalConfirm.reasons || []).map((r) => <li key={r}>{reasonLabel(r)}</li>)}
                </ul>
                <p className="text-[11px] text-amber-800 mb-2">
                  Enrolling now will skip any step already past its due date — no immediate catch-up email will be sent.
                  Only steps still in the future keep their normal schedule.
                </p>
                <div className="flex gap-2">
                  <button
                    disabled={busy}
                    onClick={() => { const fn = historicalConfirm.retryFn; setHistoricalConfirm(null); run(fn); }}
                    className="px-3 py-1 bg-amber-600 text-white text-[11px] font-bold rounded hover:bg-amber-700 disabled:opacity-50"
                  >
                    Yes, enroll this historical estimate
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => setHistoricalConfirm(null)}
                    className="px-3 py-1 bg-white border border-slate-300 text-slate-600 text-[11px] font-bold rounded hover:bg-slate-50 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {state === "not_eligible" && (data.eligibilityReasons || []).includes("multiple_pending_estimates") && null}

        {data?.candidateEstimates?.length > 1 && (
          <div className="mt-2 mb-2">
            <label className="text-[10px] font-bold text-slate-500 uppercase">Which estimate?</label>
            <select
              className="w-full mt-1 text-xs border border-slate-200 rounded px-2 py-1"
              value={selectedEstimateId || ""}
              onChange={(e) => setSelectedEstimateId(e.target.value)}
            >
              <option value="">Select an estimate…</option>
              {data.candidateEstimates.map((e) => (
                <option key={e.id} value={e.id}>
                  Estimate #{e.qb_estimate_number || e.id.slice(0, 8)}
                  {e.historicalPreview?.isHistorical ? ` — historical (sent ${fmtDate(e.historicalPreview.sentAt)})` : ""}
                </option>
              ))}
            </select>
          </div>
        )}

        {data?.sequence && (
          <div>
            <div className="grid grid-cols-2 gap-2 mb-2 text-[11px]">
              <div><span className="text-slate-400">QuickBooks estimate:</span> {data.sequence.qbEstimateId || "—"}</div>
              <div><span className="text-slate-400">Recipient:</span> {data.sequence.recipientEmail}</div>
              <div><span className="text-slate-400">Sent as:</span> {data.sequence.salesRepName || "(no rep assigned)"}</div>
              <div><span className="text-slate-400">Proposal type:</span> {PROPOSAL_ROLE_LABEL[data.sequence.proposalRole] || data.sequence.proposalRole}</div>
              <div><span className="text-slate-400">Enrollment:</span> {ENROLLMENT_METHOD_LABEL[data.sequence.enrollmentMethod] || data.sequence.enrollmentMethod}</div>
              {/* Deliberately NEVER labeled "verified sent"/"delivery confirmed"
                  when the trigger was a QuickBooks sync event, not a proven
                  email delivery — per the December 2026 directive §11. */}
              <div><span className="text-slate-400">{data.sequence.isSyncDetectedTrigger ? "Qualifying sync detected:" : "Sent confirmed:"}</span> {fmtDate(data.sequence.estimateSentConfirmedAt)}</div>
              <div><span className="text-slate-400">By:</span> {data.sequence.estimateSentConfirmedBy}</div>
            </div>
            {data.sequence.pausedReason && (
              <div className="mb-2 text-[11px] text-amber-700">
                Paused: {data.sequence.pausedReason === "customer_replied" ? "customer replied" : data.sequence.pausedReason} ({data.sequence.pausedBy})
              </div>
            )}
            {data.sequence.stoppedReason && (
              <div className="mb-2 text-[11px] text-red-700">
                Stopped: {
                  data.sequence.stoppedReason === "customer_replied" ? "customer replied — no further automated emails will be sent"
                  : data.sequence.stoppedReason === "signnow_signed_externally" ? "a SignNow document for this lead was signed/completed after this proposal was sent — no further automated emails will be sent (lead-level signal, not confirmation this exact proposal was signed; review the lead's SignNow documents to confirm)"
                  : data.sequence.stoppedReason
                } ({data.sequence.stoppedBy})
              </div>
            )}

            {(data.sequence.status === "active" || data.sequence.status === "paused") && data.sequence.proposalRole === "additional_work" && (
              <div className="mb-2 p-2 bg-slate-50 border border-slate-200 rounded text-[10px] text-slate-500">
                <strong>Partial, best-effort approval/signature detection only:</strong> this sequence stops automatically when QuickBooks' own estimate status leaves "Pending", a customer reply/unsubscribe is detected, OR a SignNow document for this lead is signed/completed after this proposal was sent. That SignNow check is LEAD-LEVEL, not tied to this specific proposal/revision (SignNow has no structured link to a QuickBooks estimate or revision) — it is a precaution, not a confirmation. If this proposal was approved or signed outside QuickBooks and the sequence is still active, Pause or Stop it here manually to be certain.
              </div>
            )}
            {(data.sequence.status === "active" || data.sequence.status === "paused") && data.sequence.proposalRole !== "additional_work" && (
              <div className="mb-2 p-2 bg-slate-50 border border-slate-200 rounded text-[10px] text-slate-500">
                <strong>No automatic approval/signature detection:</strong> this sequence stops automatically only when QuickBooks' own estimate status leaves "Pending" (Accepted/Closed/Rejected) or a customer reply/unsubscribe is detected. A signature collected via SignNow or another channel does NOT update QuickBooks' estimate status by itself — if this proposal was approved or signed outside QuickBooks, Pause or Stop it here manually so no further automated emails go out.
              </div>
            )}

            <div className="mb-2">
              {data.sequence.steps.map((s) => <StepRow key={s.id} step={s} />)}
            </div>

            <div className="flex flex-wrap gap-2">
              <button onClick={() => setShowPreview(true)} className="flex items-center gap-1 px-3 py-1.5 text-[11px] font-bold text-slate-600 hover:text-slate-800">
                <Eye className="w-3.5 h-3.5" /> Preview
              </button>
              {data.sequence.status === "active" && (
                <button disabled={busy} onClick={() => run(() => api.pause(lead.id, "manual_pause"))} className="flex items-center gap-1 px-3 py-1.5 bg-white border border-slate-300 text-slate-700 text-[11px] font-bold rounded hover:bg-slate-50 disabled:opacity-50">
                  <Pause className="w-3.5 h-3.5" /> Pause
                </button>
              )}
              {data.sequence.status === "paused" && (
                <button disabled={busy} onClick={() => run(() => api.resume(lead.id))} className="flex items-center gap-1 px-3 py-1.5 bg-emerald-600 text-white text-[11px] font-bold rounded hover:bg-emerald-700 disabled:opacity-50">
                  <Play className="w-3.5 h-3.5" /> Resume
                </button>
              )}
              {(data.sequence.status === "active" || data.sequence.status === "paused") && (
                <button disabled={busy} onClick={() => run(() => api.stop(lead.id, "manual_stop"))} className="flex items-center gap-1 px-3 py-1.5 bg-white border border-red-300 text-red-700 text-[11px] font-bold rounded hover:bg-red-50 disabled:opacity-50">
                  <Square className="w-3.5 h-3.5" /> Stop
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {showPreview && <PreviewModal leadId={lead.id} onClose={() => setShowPreview(false)} />}
    </div>
  );
}
