/**
 * ClosingReasonPanel — Lead Detail panel for the Closing Reason feature
 * (db/migrations/2026-90-lead-closing-reasons.sql, lib/leadClosingReasons.js,
 * December 2026 Leads Export directive, item 4).
 *
 * Visible only when the lead's CURRENT status is Sold or a terminal-lost
 * status (Lost/Closed Lost/DNQ/Cancelled) — there is nothing to record or
 * review for a lead that is not currently closed. Never auto-fetches on
 * page load (on-demand "Check" button, matching
 * ReminderDeliveryDiagnosticsPanel's established convention) and never
 * backfills or edits a PAST closing episode's reason — it only shows the
 * full history (read-only) and offers to record one for the CURRENT
 * episode when none exists yet.
 *
 * Authorization is enforced entirely server-side (the same
 * resolveOwnerScope every other lead sub-resource reuses) — this
 * component just renders what the API returns or an error.
 */
import { useState } from "react";
import { Loader2, RefreshCw, MessageSquareText, ChevronDown, ChevronRight } from "lucide-react";
import { getClosingReasons, recordClosingReason } from "@/api/railway/leads";

const CLOSING_STATUSES = new Set(["Sold", "Lost", "Closed Lost", "DNQ", "Cancelled"]);

function fmtDate(iso) {
  if (!iso) return "";
  try { return new Date(iso).toLocaleString(); } catch { return iso; }
}

export default function ClosingReasonPanel({ lead }) {
  const [collapsed, setCollapsed] = useState(true);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  if (!lead || !CLOSING_STATUSES.has(lead.status)) return null;

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getClosingReasons(lead.id);
      setData(res);
      setCollapsed(false);
    } catch (e) {
      setError(e.data?.message || e.message || "Failed to load closing reason");
      setCollapsed(false);
    } finally {
      setLoading(false);
    }
  };

  const save = async () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setSaving(true);
    setError(null);
    try {
      await recordClosingReason(lead.id, trimmed);
      setDraft("");
      await load();
    } catch (e) {
      setError(e.data?.message || e.message || "Failed to record reason");
    } finally {
      setSaving(false);
    }
  };

  const current = data && data.closingReasons.length ? data.closingReasons[data.closingReasons.length - 1] : null;
  const currentApplies = current && data.currentStatus && current.closing_status === data.currentStatus && !data.missingReasonForCurrentEpisode;

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4 mb-4">
      <button onClick={() => (collapsed ? load() : setCollapsed(true))} className="flex items-center gap-2 text-sm font-bold text-slate-700">
        <MessageSquareText className="w-4 h-4" />
        Closing Reason
        {collapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      </button>

      {!collapsed && (
        <div className="mt-3">
          {loading && <div className="flex items-center gap-2 text-xs text-slate-400"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading…</div>}
          {error && <div className="text-xs text-red-600 mb-2">{error}</div>}

          {data && !loading && (
            <>
              {currentApplies ? (
                <div className="p-2 bg-slate-50 border border-slate-200 rounded text-xs">
                  <div className="text-slate-700">{current.reason}</div>
                  <div className="text-[10px] text-slate-400 mt-1">Recorded {fmtDate(current.recorded_at)}{current.author ? ` by ${current.author}` : ""}</div>
                </div>
              ) : (
                <div>
                  <div className="text-xs text-amber-700 mb-2">No reason recorded yet for this {data.currentStatus} closing.</div>
                  <textarea
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder={`Why was this lead marked ${data.currentStatus}?`}
                    className="w-full text-xs border border-slate-200 rounded px-2 py-1.5 mb-2"
                    rows={2}
                    maxLength={1000}
                  />
                  <button
                    disabled={saving || !draft.trim()}
                    onClick={save}
                    className="px-3 py-1 bg-slate-800 text-white text-[11px] font-bold rounded hover:bg-slate-900 disabled:opacity-50"
                  >
                    {saving ? "Saving…" : "Record Reason"}
                  </button>
                </div>
              )}

              {data.closingReasons.length > (currentApplies ? 1 : 0) && (
                <div className="mt-3">
                  <button onClick={() => setShowHistory((v) => !v)} className="text-[11px] text-slate-400 hover:text-slate-600">
                    {showHistory ? "Hide" : "Show"} full history ({data.closingReasons.length})
                  </button>
                  {showHistory && (
                    <ul className="mt-2 space-y-1.5">
                      {data.closingReasons.map((r) => (
                        <li key={r.id} className="text-[11px] text-slate-500 border-l-2 border-slate-200 pl-2">
                          <span className="font-semibold text-slate-600">{r.closing_status}:</span> {r.reason}
                          <div className="text-[10px] text-slate-400">{fmtDate(r.recorded_at)}{r.author ? ` — ${r.author}` : ""}</div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <button onClick={load} className="mt-2 flex items-center gap-1 text-[10px] text-slate-400 hover:text-slate-600">
                <RefreshCw className="w-3 h-3" /> Refresh
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
