import { useState, useEffect, useCallback } from "react";
import { getReminderEngineStatus, runReminderEngineCheck } from "@/api/railway/reminderEngineStatus";
import { RefreshCw, AlertCircle, CheckCircle2, AlertTriangle, Zap, Clock, HelpCircle } from "lucide-react";

/**
 * ReminderEngineStatus — Settings > Automations > Appointment Reminders.
 *
 * December 2026 redesign. Previously this card ALWAYS showed a static red
 * warning ("Reminder delivery is handled by the Railway reminder service")
 * regardless of whether the engine was actually healthy, and its "Run
 * Reminder Check Now" button called a `/reminders/test` endpoint that
 * never existed on this backend (a leftover from a pre-Railway/Base44-era
 * implementation) — so the button always failed and the card carried zero
 * real operational information.
 *
 * Now reuses lib/reminderEngineStatus.js's real status (itself built on
 * the EXACT same reminder_runs data and threshold the production watchdog
 * already uses — see that file's own header) for an automatic health
 * summary, and a real, admin-JWT-reachable, forced-dry-run diagnostic
 * check for "Run Reminder Check Now" — which can never send a duplicate
 * customer reminder (artistic-determination remains the one real send
 * path; this only ever runs with dryRun:true).
 */

function fmtDateTime(iso) {
  if (!iso) return null;
  try {
    return new Date(iso).toLocaleString();
  } catch (_e) {
    return iso;
  }
}

function fmtAge(ms) {
  if (ms == null) return null;
  const mins = Math.round(ms / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hr${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

const WINDOW_LABELS = { "48h": "48 hours", "24h": "24 hours", "12h": "12 hours", "2h": "2 hours", "30min": "30 minutes" };
function windowLabel(key) {
  return WINDOW_LABELS[key] || key;
}

function HealthBadge({ state }) {
  if (state === "healthy") {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold">
        <CheckCircle2 className="w-3.5 h-3.5" /> Healthy
      </span>
    );
  }
  if (state === "unhealthy") {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-50 text-red-700 border border-red-200 text-xs font-bold">
        <AlertCircle className="w-3.5 h-3.5" /> Issue Detected
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-100 text-slate-500 border border-slate-200 text-xs font-bold">
      <HelpCircle className="w-3.5 h-3.5" /> No Data Yet
    </span>
  );
}

function StatusSection({ status, loading, error }) {
  if (loading && !status) {
    return <div className="text-xs text-slate-400 py-4 text-center">Loading engine status…</div>;
  }
  if (error) {
    return (
      <div className="bg-slate-50 border border-slate-200 rounded-lg px-4 py-3 flex gap-3">
        <HelpCircle className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
        <div className="text-xs text-slate-600">
          Engine status is unavailable right now ({error}). This does not necessarily mean the reminder engine itself is unhealthy — only that this status check could not complete.
        </div>
      </div>
    );
  }
  if (!status) return null;

  if (!status.hasEverRun) {
    return (
      <div className="bg-slate-50 border border-slate-200 rounded-lg px-4 py-3 flex gap-3">
        <HelpCircle className="w-4 h-4 text-slate-400 flex-shrink-0 mt-0.5" />
        <div className="text-xs text-slate-600">
          The reminder engine has not recorded a run yet on this installation.
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {status.state === "unhealthy" && (
        <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 flex gap-3">
          <AlertCircle className="w-4 h-4 text-red-600 flex-shrink-0 mt-0.5" />
          <div className="text-xs text-slate-700 space-y-1">
            {status.ageMs != null && status.ageMs > status.staleThresholdMs && (
              <div>The last successful run was {fmtAge(status.ageMs)} — longer than expected.</div>
            )}
            {status.consecutiveFailures >= 3 && (
              <div>{status.consecutiveFailures} consecutive failed runs{status.lastRunError ? ` — most recent error: "${status.lastRunError}"` : ""}.</div>
            )}
            {status.gmailCredentialsLock && (
              <div>Gmail credentials are locked ({status.lastRunError || status.gmailStatus}) — no reminder emails can send until this is resolved.</div>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="bg-slate-50 rounded-lg p-3">
          <div className="text-[10px] text-slate-500 uppercase tracking-wide">Last Successful Execution</div>
          <div className="text-sm font-bold text-slate-800 mt-0.5">
            {status.lastSuccessfulRunAt ? fmtAge(Date.now() - new Date(status.lastSuccessfulRunAt).getTime()) : "Never"}
          </div>
          {status.lastSuccessfulRunAt && <div className="text-[10px] text-slate-400 mt-0.5">{fmtDateTime(status.lastSuccessfulRunAt)}</div>}
        </div>
        <div className="bg-slate-50 rounded-lg p-3">
          <div className="text-[10px] text-slate-500 uppercase tracking-wide">Last Reminder Delivered</div>
          <div className="text-sm font-bold text-slate-800 mt-0.5">
            {status.lastReminderSentAt ? fmtAge(Date.now() - new Date(status.lastReminderSentAt).getTime()) : "None yet"}
          </div>
          {status.lastReminderSentAt && (
            <div className="text-[10px] text-slate-400 mt-0.5">
              {windowLabel(status.lastReminderWindow)} window · {fmtDateTime(status.lastReminderSentAt)}
            </div>
          )}
        </div>
        <div className="bg-slate-50 rounded-lg p-3">
          <div className="text-[10px] text-slate-500 uppercase tracking-wide">Pending Now</div>
          {status.pending.available ? (
            <div className="text-sm font-bold text-slate-800 mt-0.5">
              {status.pending.processing} processing · {status.pending.awaitingRetry} retrying
            </div>
          ) : (
            <div className="text-sm font-semibold text-slate-400 mt-0.5">Unavailable</div>
          )}
        </div>
        <div className="bg-slate-50 rounded-lg p-3">
          <div className="text-[10px] text-slate-500 uppercase tracking-wide">Consecutive Failures</div>
          <div className={`text-sm font-bold mt-0.5 ${status.consecutiveFailures > 0 ? "text-red-600" : "text-slate-800"}`}>
            {status.consecutiveFailures}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function ReminderEngineStatus() {
  const [status, setStatus] = useState(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState(null);

  const [checking, setChecking] = useState(false);
  const [lastReport, setLastReport] = useState(null);
  const [checkError, setCheckError] = useState(null);

  const loadStatus = useCallback(async () => {
    setStatusLoading(true);
    setStatusError(null);
    try {
      const res = await getReminderEngineStatus();
      setStatus(res);
    } catch (e) {
      setStatusError(e?.data?.message || e.message || "Failed to load status");
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => { loadStatus(); }, [loadStatus]);

  const handleTestNow = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const res = await runReminderEngineCheck();
      setLastReport(res);
      // A real check just happened -- refresh the automatic status too, in
      // case it reveals something the status snapshot above didn't (e.g. a
      // Gmail lock that only manifests on a real attempt).
      loadStatus();
    } catch (e) {
      setCheckError(e?.data?.message || e.message || "Failed to run reminder test");
    } finally {
      setChecking(false);
    }
  };

  const apptStats = lastReport?.appointment?.stats;
  const phoneStats = lastReport?.phone?.stats;
  const apptSkippedReason = lastReport?.appointment?.skipped ? lastReport.appointment.reason : null;

  return (
    <div className="bg-white rounded-xl border border-slate-200 p-6 space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-800 uppercase tracking-wide">Reminder Engine Status</h3>
          <p className="text-xs text-slate-500 mt-0.5">Real operational status, reused from the same data the production watchdog monitors</p>
        </div>
        <div className="flex items-center gap-2">
          {status && <HealthBadge state={status.state} />}
          <button
            onClick={() => loadStatus()}
            disabled={statusLoading}
            aria-label="Refresh status"
            className="flex items-center justify-center w-8 h-8 rounded-lg border border-slate-200 text-slate-500 hover:bg-slate-50 disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${statusLoading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      <StatusSection status={status} loading={statusLoading} error={statusError} />

      <div className="border-t border-slate-100 pt-5 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wide">Diagnostic Check</h4>
            <p className="text-[11px] text-slate-500 mt-0.5">
              Safe, read-only — always runs as a dry run and never sends or duplicates a customer reminder.
            </p>
          </div>
          <button
            onClick={handleTestNow}
            disabled={checking}
            className="flex items-center gap-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white px-4 py-2 text-xs font-bold rounded-lg transition-colors flex-shrink-0"
          >
            <Zap className="w-3.5 h-3.5" />
            {checking ? "Running…" : "Run Reminder Check Now"}
          </button>
        </div>

        {checkError && (
          <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-xs text-red-700">
            {checkError}
          </div>
        )}

        {lastReport && (
          <div className="space-y-4">
            {apptSkippedReason && (
              <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 flex gap-3">
                <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                <div className="text-xs text-amber-800">Appointment check skipped: {apptSkippedReason}</div>
              </div>
            )}

            <div className="bg-slate-50 rounded-lg p-4">
              <div className="text-xs font-semibold text-slate-600 uppercase tracking-wide mb-3">Dry-Run Summary</div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div>
                  <div className="text-2xl font-black text-slate-900">{apptStats?.scanned ?? "—"}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Appointment Leads Scanned</div>
                </div>
                <div>
                  <div className="text-2xl font-black text-amber-600">{apptStats?.windows?.length ?? apptStats?.eligible ?? "—"}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Appointment Reminders Eligible</div>
                </div>
                <div>
                  <div className="text-2xl font-black text-slate-900">{phoneStats?.scanned ?? "—"}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Phone Call Leads Scanned</div>
                </div>
                <div>
                  <div className="text-2xl font-black text-amber-600">{phoneStats?.eligible ?? "—"}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Phone Reminders Eligible</div>
                </div>
              </div>
              {(apptStats?.sms_sent > 0 || apptStats?.sms_skipped > 0) && (
                <div className="text-[11px] text-slate-500 mt-3">
                  SMS (would-send): {apptStats.sms_sent} eligible, {apptStats.sms_skipped} would be skipped
                </div>
              )}
            </div>

            {apptStats?.windows?.length > 0 && (
              <div>
                <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wide mb-2 flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5" /> Reminders That Would Be Sent ({apptStats.windows.length})
                </h4>
                <div className="space-y-2 max-h-48 overflow-y-auto">
                  {apptStats.windows.map((w, i) => (
                    <div key={i} className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-xs">
                      <div className="font-semibold text-amber-900">{w.name || w.lead}</div>
                      <div className="flex gap-2 mt-1 flex-wrap">
                        <span className="inline-block px-2 py-0.5 bg-amber-100 text-amber-700 rounded text-[10px] font-semibold">
                          {windowLabel(w.key)} window
                        </span>
                        {w.isCatchUp && (
                          <span className="inline-block px-2 py-0.5 bg-slate-200 text-slate-600 rounded text-[10px] font-semibold">
                            Catch-up
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="text-xs text-slate-500 italic">
              Dry-run completed in {(lastReport.appointment?.durationMs ?? 0) + (lastReport.phone?.durationMs ?? 0)}ms
            </div>
          </div>
        )}

        {!lastReport && !checkError && !checking && (
          <div className="text-center py-6 text-slate-400">
            <Clock className="w-8 h-8 mx-auto mb-2 opacity-30" />
            <p className="text-xs">Click "Run Reminder Check Now" to see which reminders are currently eligible</p>
          </div>
        )}
      </div>
    </div>
  );
}
