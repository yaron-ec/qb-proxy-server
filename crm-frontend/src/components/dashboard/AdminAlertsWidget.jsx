import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { AlertTriangle, Megaphone, ChevronRight } from "lucide-react";
import * as railwaySystemInfo from "@/api/railway/systemInfo";
import * as marketingApi from "@/api/railway/marketing";

/**
 * AdminAlertsWidget — admin-only Dashboard surfacing (December 2026
 * navigation reorganization + Marketing Dashboard):
 *
 *   1. A compact Marketing status indicator, always visible, reusing the
 *      SAME server-proxied Website & Growth report Marketing.jsx itself
 *      calls -- never a second source of truth for that data.
 *   2. A System Health warning banner, visible ONLY when a critical
 *      integration issue exists (state === 'DISCONNECTED'), reusing the
 *      existing GET /api/v1/system/info -- System Health itself moved
 *      under Settings, but a critical issue must still surface here.
 *
 * Both are read-only, best-effort (never throw into the rest of the
 * Dashboard), and fetched once on mount -- this is a summary glance, not
 * a live monitor; the full detail lives on /marketing and /system-health.
 */
export default function AdminAlertsWidget() {
  const navigate = useNavigate();
  const [systemAlert, setSystemAlert] = useState(null); // { count, names } or null
  const [marketingStatus, setMarketingStatus] = useState({ state: "loading" }); // loading | ok | attention | unavailable

  useEffect(() => {
    let cancelled = false;

    railwaySystemInfo.get({ verify: false })
      .then((info) => {
        if (cancelled) return;
        const integrations = info?.integrations || {};
        const disconnected = Object.entries(integrations).filter(([, v]) => v?.state === "DISCONNECTED");
        setSystemAlert(disconnected.length > 0 ? { count: disconnected.length, names: disconnected.map(([k]) => k) } : null);
      })
      .catch(() => { if (!cancelled) setSystemAlert(null); });

    marketingApi.getGrowthReport({ days: 14 })
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) { setMarketingStatus({ state: "unavailable" }); return; }
        const r = res.data || {};
        let attention = 0;
        if (r.awaiting_approval?.length) attention += r.awaiting_approval.length;
        if (r.recovery?.parked_topics_needing_owner?.length) attention += r.recovery.parked_topics_needing_owner.length;
        if (r.health?.notifier && r.health.notifier.ok === false) attention += 1;
        if (r.health?.social_posting?.meta_connection?.ok === false) attention += 1;
        setMarketingStatus(attention > 0 ? { state: "attention", count: attention } : { state: "ok" });
      })
      .catch(() => { if (!cancelled) setMarketingStatus({ state: "unavailable" }); });

    return () => { cancelled = true; };
  }, []);

  return (
    <div className="space-y-2">
      {systemAlert && (
        <button
          onClick={() => navigate("/system-health")}
          className="w-full flex items-center gap-2 bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-left hover:bg-red-100 transition-colors"
        >
          <AlertTriangle className="w-4 h-4 text-red-600 flex-shrink-0" />
          <span className="text-xs font-semibold text-red-700 flex-1">
            System Health: {systemAlert.count} integration{systemAlert.count === 1 ? "" : "s"} disconnected
          </span>
          <ChevronRight className="w-3.5 h-3.5 text-red-400" />
        </button>
      )}

      <button
        onClick={() => navigate("/marketing")}
        className={`w-full flex items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors border ${
          marketingStatus.state === "attention"
            ? "bg-amber-50 border-amber-200 hover:bg-amber-100"
            : "bg-white border-slate-200 hover:border-slate-300"
        }`}
      >
        <Megaphone className={`w-4 h-4 flex-shrink-0 ${marketingStatus.state === "attention" ? "text-amber-600" : "text-slate-400"}`} />
        <span className={`text-xs font-semibold flex-1 ${marketingStatus.state === "attention" ? "text-amber-700" : "text-slate-600"}`}>
          {marketingStatus.state === "loading" && "Marketing: checking…"}
          {marketingStatus.state === "ok" && "Marketing: nothing needs attention"}
          {marketingStatus.state === "attention" && `Marketing: ${marketingStatus.count} item${marketingStatus.count === 1 ? "" : "s"} need${marketingStatus.count === 1 ? "s" : ""} owner attention`}
          {marketingStatus.state === "unavailable" && "Marketing: status unavailable"}
        </span>
        <ChevronRight className="w-3.5 h-3.5 text-slate-300" />
      </button>
    </div>
  );
}
