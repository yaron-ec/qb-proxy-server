import { useState, useEffect, useCallback, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "@/lib/AuthContext";
import {
  RefreshCw, ExternalLink, CheckCircle2, XCircle, AlertTriangle, Clock,
  DollarSign, Calendar, TrendingUp, Activity, Mail, ListChecks, Rss,
} from "lucide-react";
import { Card, CardHeader, CardContent } from "@/components/DesignSystem/Card";
import { PageTitle, PageSubtitle, SectionTitle, HelperText } from "@/components/DesignSystem/SectionHeader";
import { Button } from "@/components/DesignSystem/Button";
import { StatusBadge } from "@/components/DesignSystem/Badge";
import { fmtDateTime, fmtBusinessDate } from "@/lib/formatters";
import * as marketingApi from "@/api/railway/marketing";

/**
 * Marketing — the Marketing section's dashboard (December 2026 navigation
 * reorganization + Marketing Dashboard).
 *
 * Admin-only content is the Website & Growth reporting data (read-only,
 * server-proxied -- see routes/marketingReport.js); a non-admin campaign
 * manager sees ONLY the Email Campaigns card, which simply links out to
 * the existing, unchanged /email-campaigns page -- never rebuilt or
 * duplicated here. Real enforcement is server-side on each underlying
 * route; this page's own role checks are a UX courtesy only.
 *
 * Website & Growth remains the single source of truth for publishing and
 * approvals -- this page never approves, retries, schedules, or triggers
 * anything on that system. Every "Review" / "Open" link below navigates
 * to the website's own admin pages.
 */

const LAST_GOOD_KEY = "marketing_dashboard_last_good_report";
const AUTO_REFRESH_MS = 10 * 60 * 1000;

function readLastGood() {
  try {
    const raw = localStorage.getItem(LAST_GOOD_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function writeLastGood(data, fetchedAt) {
  try { localStorage.setItem(LAST_GOOD_KEY, JSON.stringify({ data, fetchedAt })); } catch { /* best-effort only */ }
}

const NOT_CONFIGURED_MESSAGE =
  "The Website & Growth reporting connection isn't configured yet. An operator needs to set CRM_REPORT_TOKEN on the qb-proxy-server Railway service, and the matching value on the website's Netlify environment variables, then redeploy both.";

function describeFailure(reason) {
  switch (reason) {
    case "not_configured": return NOT_CONFIGURED_MESSAGE;
    case "upstream_unauthorized": return "The configured token was rejected by the Website & Growth reporting API. The two sides' CRM_REPORT_TOKEN values may no longer match.";
    case "upstream_rate_limited": return "The Website & Growth reporting API is temporarily rate-limited. Showing the last successful report below.";
    case "upstream_unavailable": return "The Website & Growth reporting API couldn't reach its data source just now. Showing the last successful report below.";
    case "upstream_timeout": return "The Website & Growth reporting API didn't respond in time. Showing the last successful report below.";
    default: return "Couldn't reach the Website & Growth reporting API just now. Showing the last successful report below.";
  }
}

function Pill({ ok, label }) {
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full ${ok ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600"}`}>
      {ok ? <CheckCircle2 className="w-3 h-3" /> : <XCircle className="w-3 h-3" />}
      {label}
    </span>
  );
}

function PlatformResult({ label, result }) {
  if (!result) return <Pill ok={false} label={`${label}: no data`} />;
  const published = result.status === "published" || result.status === "already_live";
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="font-semibold text-slate-600 w-16">{label}</span>
      <Pill ok={published} label={result.status} />
      {result.published_at && <span className="text-slate-400">{fmtDateTime(result.published_at)}</span>}
      {result.url && (
        <a href={result.url} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline inline-flex items-center gap-0.5">
          View <ExternalLink className="w-3 h-3" />
        </a>
      )}
      {result.reason && <span className="text-red-500">{result.reason}</span>}
    </div>
  );
}

function ActionNote({ advice }) {
  if (!advice) return null;
  const required = String(advice.action || "").startsWith("Required:");
  const optional = String(advice.action || "").startsWith("Optional:");
  if (!required && !optional && advice.action !== "None.") return null;
  if (advice.action === "None." && !advice.reason) return null;
  return (
    <div className={`text-xs mt-1 ${required ? "text-red-600 font-semibold" : "text-slate-500"}`}>
      {advice.reason && <span>{advice.reason}. </span>}
      {advice.action && advice.action !== "None." && <span>{advice.action}</span>}
      {advice.recovery && <span className="block text-slate-400">{advice.recovery}</span>}
    </div>
  );
}

const SLOT_OUTCOME_OK = new Set(["campaign_prepared", "posted"]);

export default function Marketing() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const isAdmin = user?.role === "admin";
  const isCampaignManager = !!user?.is_campaign_manager;

  const [report, setReport] = useState(() => readLastGood()?.data || null);
  const [lastGoodAt, setLastGoodAt] = useState(() => readLastGood()?.fetchedAt || null);
  const [failure, setFailure] = useState(null); // { reason, message } for the most recent attempt, if it failed
  const [loading, setLoading] = useState(true);
  const intervalRef = useRef(null);

  const load = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    try {
      const res = await marketingApi.getGrowthReport({ days: 60 });
      if (res.ok) {
        setReport(res.data);
        setLastGoodAt(res.fetched_at);
        setFailure(null);
        writeLastGood(res.data, res.fetched_at);
      } else {
        setFailure({ reason: res.reason, message: res.message });
      }
    } catch (e) {
      setFailure({ reason: "upstream_unexpected", message: e?.data?.message || e.message || "Failed to load the Marketing report." });
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (!isAdmin) { setLoading(false); return; }
    load();
    intervalRef.current = setInterval(load, AUTO_REFRESH_MS);
    return () => clearInterval(intervalRef.current);
  }, [isAdmin, load]);

  if (!isAdmin && !isCampaignManager) {
    return (
      <div className="min-h-full bg-background">
        <div className="max-w-2xl mx-auto px-6 py-16 text-center">
          <PageTitle>Marketing</PageTitle>
          <p className="text-slate-500 mt-2">This page is available to admins and designated campaign managers only.</p>
        </div>
      </div>
    );
  }

  const EmailCampaignsCard = (
    <Card>
      <CardHeader className="flex items-center justify-between">
        <span className="text-sm font-semibold text-slate-800 flex items-center gap-2"><Mail className="w-4 h-4 text-slate-400" /> Email Campaigns</span>
      </CardHeader>
      <CardContent>
        <HelperText>Compose, approve, and send bulk customer email campaigns -- reusing the CRM's existing Gmail integration, recipient sources, and delivery safeguards.</HelperText>
        <Button variant="outline" className="mt-3" onClick={() => navigate("/email-campaigns")}>
          Open Email Campaigns <ExternalLink className="w-3.5 h-3.5 ml-1.5" />
        </Button>
      </CardContent>
    </Card>
  );

  // A campaign-manager-only (non-admin) user never sees the Website &
  // Growth reporting data at all -- only the Email Campaigns card above.
  if (!isAdmin) {
    return (
      <div className="min-h-full bg-background">
        <div className="max-w-3xl mx-auto px-6 py-8 space-y-4">
          <div>
            <PageTitle>Marketing</PageTitle>
            <PageSubtitle>Email campaign management.</PageSubtitle>
          </div>
          {EmailCampaignsCard}
        </div>
      </div>
    );
  }

  const isStale = !!failure;
  const r = report || {};
  const attentionItems = [];
  if (r.awaiting_approval?.length) attentionItems.push(`${r.awaiting_approval.length} campaign${r.awaiting_approval.length === 1 ? "" : "s"} awaiting approval`);
  if (r.recovery?.parked_topics_needing_owner?.length) attentionItems.push(`${r.recovery.parked_topics_needing_owner.length} topic${r.recovery.parked_topics_needing_owner.length === 1 ? "" : "s"} parked, needs owner`);
  if (r.health?.notifier && r.health.notifier.ok === false) attentionItems.push("Approval notifier hasn't run recently");
  if (r.health?.social_posting?.meta_connection?.ok === false) attentionItems.push("Meta (Facebook/Instagram) connection has a problem");
  if (r.costs && r.costs.utilization >= 0.9) attentionItems.push(`AI budget at ${Math.round(r.costs.utilization * 100)}% of this month's limit`);

  return (
    <div className="min-h-full bg-background">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <PageTitle>Marketing</PageTitle>
            <PageSubtitle>Website &amp; Growth publishing performance, read-only -- the website remains the source of truth.</PageSubtitle>
          </div>
          <div className="text-right">
            <Button variant="outline" size="sm" onClick={load} disabled={loading}>
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
            </Button>
            <p className="text-[11px] text-slate-400 mt-1">
              {lastGoodAt ? `Last successful refresh: ${fmtDateTime(lastGoodAt)}` : "No successful refresh yet"}
            </p>
          </div>
        </div>

        {isStale && (
          <Card className="border-amber-300 bg-amber-50">
            <CardContent className="flex items-start gap-2 py-3">
              <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-amber-800">{failure.reason === "not_configured" ? "Not configured yet" : "Showing stale data"}</p>
                <p className="text-xs text-amber-700 mt-0.5">{failure.message || describeFailure(failure.reason)}</p>
              </div>
            </CardContent>
          </Card>
        )}

        {!report && !isStale && loading && <HelperText>Loading…</HelperText>}

        {report && (
          <>
            {/* Overview */}
            <Card>
              <CardHeader><SectionTitle>Marketing Overview</SectionTitle></CardHeader>
              <CardContent className="space-y-3">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="bg-slate-50 rounded-lg p-3">
                    <p className="text-[11px] text-slate-500">Window</p>
                    <p className="text-sm font-semibold text-slate-800">{fmtBusinessDate(r.window?.from)} – {fmtBusinessDate(r.window?.to)}</p>
                  </div>
                  <div className="bg-slate-50 rounded-lg p-3">
                    <p className="text-[11px] text-slate-500">Campaigns tracked</p>
                    <p className="text-sm font-semibold text-slate-800">{r.campaigns?.length ?? 0}</p>
                  </div>
                  <div className="bg-slate-50 rounded-lg p-3">
                    <p className="text-[11px] text-slate-500">Awaiting approval</p>
                    <p className="text-sm font-semibold text-slate-800">{r.awaiting_approval?.length ?? 0}</p>
                  </div>
                  <div className="bg-slate-50 rounded-lg p-3">
                    <p className="text-[11px] text-slate-500">AI budget used</p>
                    <p className="text-sm font-semibold text-slate-800">{r.costs ? `${Math.round(r.costs.utilization * 100)}%` : "—"}</p>
                  </div>
                </div>
                {attentionItems.length > 0 ? (
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
                    <p className="text-xs font-semibold text-amber-800 mb-1">Needs owner attention</p>
                    <ul className="text-xs text-amber-700 list-disc list-inside space-y-0.5">
                      {attentionItems.map((a, i) => <li key={i}>{a}</li>)}
                    </ul>
                  </div>
                ) : (
                  <p className="text-xs text-emerald-700">Nothing currently needs owner attention.</p>
                )}
                {(r.links?.campaigns_admin || r.links?.growth_admin) && (
                  <div className="flex gap-3 text-xs">
                    {r.links?.campaigns_admin && <a href={r.links.campaigns_admin} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline inline-flex items-center gap-1">Open website campaigns admin <ExternalLink className="w-3 h-3" /></a>}
                    {r.links?.growth_admin && <a href={r.links.growth_admin} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline inline-flex items-center gap-1">Open website growth admin <ExternalLink className="w-3 h-3" /></a>}
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Pending approvals */}
            <Card>
              <CardHeader><SectionTitle>Pending Approvals</SectionTitle></CardHeader>
              <CardContent className="space-y-3">
                {(!r.awaiting_approval || r.awaiting_approval.length === 0) && <HelperText>Nothing is currently awaiting approval.</HelperText>}
                {r.awaiting_approval?.map((a) => (
                  <div key={a.campaign_id} className="border border-slate-200 rounded-lg p-3">
                    <div className="flex items-center justify-between">
                      <p className="text-sm font-semibold text-slate-800">{a.title}</p>
                      {a.review_url && (
                        <a href={a.review_url} target="_blank" rel="noreferrer">
                          <Button size="sm" variant="outline">Review / Approve <ExternalLink className="w-3 h-3 ml-1" /></Button>
                        </a>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-400">Created {fmtDateTime(a.created_at)}{a.approve_by ? ` — approve by ${fmtDateTime(a.approve_by)}` : ""}</p>
                    <div className="flex gap-3 mt-1.5">
                      {a.approval_email?.map((e) => (
                        <span key={e.approver} className="text-xs flex items-center gap-1">
                          <span className="text-slate-500">{e.approver}:</span>
                          <Pill ok={!!e.delivered} label={e.delivered ? "email delivered" : "not delivered"} />
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>

            {/* Publishing performance */}
            <Card>
              <CardHeader><SectionTitle>Website &amp; Social Media Publishing Performance</SectionTitle></CardHeader>
              <CardContent className="space-y-3">
                {(!r.campaigns || r.campaigns.length === 0) && <HelperText>No campaigns in this window.</HelperText>}
                {r.campaigns?.map((c) => (
                  <div key={c.campaign_id} className="border border-slate-200 rounded-lg p-3">
                    <div className="flex items-center justify-between flex-wrap gap-1">
                      <p className="text-sm font-semibold text-slate-800">{c.title}</p>
                      <StatusBadge variant={c.fully_published ? "success" : "warning"}>
                        {c.fully_published ? "Fully published" : "Partial / incomplete"}
                      </StatusBadge>
                    </div>
                    <p className="text-[11px] text-slate-400">{c.mode === "pair" ? "Article + social pair" : "Article"} · created {fmtDateTime(c.created_at)}{c.cost_usd != null ? ` · $${c.cost_usd.toFixed(2)}` : ""}</p>
                    <div className="mt-2 space-y-1">
                      <PlatformResult label="Website" result={c.website} />
                      <PlatformResult label="Facebook" result={c.facebook} />
                      <PlatformResult label="Instagram" result={c.instagram} />
                    </div>
                    {c.review_url && <a href={c.review_url} target="_blank" rel="noreferrer" className="text-xs text-blue-600 hover:underline inline-flex items-center gap-1 mt-1">Open in website admin <ExternalLink className="w-3 h-3" /></a>}
                  </div>
                ))}
              </CardContent>
            </Card>

            {/* Weekly planned vs actual */}
            <Card>
              <CardHeader><SectionTitle>Weekly Planned vs. Actual</SectionTitle></CardHeader>
              <CardContent>
                {(!r.weeks || r.weeks.length === 0) && <HelperText>No weekly data available.</HelperText>}
                {r.weeks?.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-left text-slate-400 border-b border-slate-100">
                          <th className="py-1.5 pr-3">Week</th>
                          <th className="py-1.5 pr-3">Article slots planned</th>
                          <th className="py-1.5 pr-3">Campaigns prepared</th>
                          <th className="py-1.5 pr-3">Articles published</th>
                          <th className="py-1.5 pr-3">FB posts</th>
                          <th className="py-1.5 pr-3">IG posts</th>
                          <th className="py-1.5 pr-3">Slots w/o output</th>
                        </tr>
                      </thead>
                      <tbody>
                        {r.weeks.map((w) => (
                          <tr key={w.week_start} className="border-b border-slate-50">
                            <td className="py-1.5 pr-3 whitespace-nowrap">{fmtBusinessDate(w.week_start)} – {fmtBusinessDate(w.week_end)}</td>
                            <td className="py-1.5 pr-3">{w.planned?.article_slots ?? "—"}</td>
                            <td className="py-1.5 pr-3">{w.actual?.campaigns_prepared ?? "—"}</td>
                            <td className="py-1.5 pr-3">{w.actual?.articles_published ?? "—"}</td>
                            <td className="py-1.5 pr-3">{w.actual?.facebook_posts ?? "—"}</td>
                            <td className="py-1.5 pr-3">{w.actual?.instagram_posts ?? "—"}</td>
                            <td className={`py-1.5 pr-3 ${w.actual?.slots_without_output > 0 ? "text-amber-600 font-semibold" : ""}`}>{w.actual?.slots_without_output ?? "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Publishing history & calendar */}
            <Card>
              <CardHeader><SectionTitle>Publishing History &amp; Calendar</SectionTitle></CardHeader>
              <CardContent className="space-y-2">
                {(!r.slots || r.slots.length === 0) && <HelperText>No slot history available.</HelperText>}
                {r.slots?.map((s, i) => {
                  const ok = SLOT_OUTCOME_OK.has(s.outcome);
                  return (
                    <div key={i} className="flex items-start gap-2 border-b border-slate-50 py-1.5 last:border-0">
                      <Pill ok={ok} label={s.outcome} />
                      <div className="flex-1 min-w-0">
                        <p className="text-xs text-slate-600">{fmtBusinessDate(s.date)} ({s.weekday}) — {s.type === "article_preparation" ? "Article preparation" : "Social posting"}</p>
                        {s.reason && <p className="text-xs text-slate-400">{s.reason}</p>}
                        <ActionNote advice={s.advice} />
                      </div>
                    </div>
                  );
                })}
              </CardContent>
            </Card>

            {/* Upcoming schedule */}
            <Card>
              <CardHeader><SectionTitle><span className="inline-flex items-center gap-2"><Calendar className="w-4 h-4" /> Upcoming Publishing Schedule</span></SectionTitle></CardHeader>
              <CardContent className="space-y-2">
                {r.schedule?.rules && (
                  <HelperText>
                    Article slots: {r.schedule.rules.article_slots} · Social posting: {r.schedule.rules.social_posting} · Min {r.schedule.rules.min_hours_between_pairs}h between pairs
                  </HelperText>
                )}
                {(!r.schedule?.upcoming || r.schedule.upcoming.length === 0) && <HelperText>Nothing scheduled in the next 14 days.</HelperText>}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
                  {r.schedule?.upcoming?.map((u, i) => (
                    <div key={i} className="text-xs bg-slate-50 rounded-lg p-2 flex items-center gap-2">
                      <Clock className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                      <span>{fmtBusinessDate(u.date)} ({u.weekday}) — {u.type === "article_preparation" ? "Article prep" : "Social posting"}{u.note ? ` — ${u.note}` : ""}</span>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>

            {/* Missed / failed / blocked / recovery */}
            <Card>
              <CardHeader><SectionTitle><span className="inline-flex items-center gap-2"><ListChecks className="w-4 h-4" /> Missed, Failed, Blocked &amp; Recovery</span></SectionTitle></CardHeader>
              <CardContent className="space-y-3 text-xs">
                {r.recovery?.automatic_release_retries?.length > 0 && (
                  <div><span className="font-semibold text-slate-700">Automatic release retries pending:</span> {r.recovery.automatic_release_retries.join(", ")}</div>
                )}
                {r.recovery?.social_pairs_waiting?.length > 0 && (
                  <div>
                    <p className="font-semibold text-slate-700">Social pairs waiting on the other half:</p>
                    {r.recovery.social_pairs_waiting.map((p) => (
                      <p key={p.campaign_id} className="text-slate-500">{p.campaign_id}: Facebook {p.facebook}, Instagram {p.instagram}</p>
                    ))}
                  </div>
                )}
                {r.recovery?.held_drafts?.length > 0 && (
                  <div>
                    <p className="font-semibold text-slate-700">Held drafts (automatic correction in progress):</p>
                    {r.recovery.held_drafts.map((d) => (
                      <p key={d.topic_id} className="text-slate-500">{d.title} — held since {fmtDateTime(d.since)} ({d.recovery})</p>
                    ))}
                  </div>
                )}
                {r.recovery?.parked_topics_needing_owner?.length > 0 && (
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-2">
                    <p className="font-semibold text-amber-800">Parked topics needing owner action:</p>
                    {r.recovery.parked_topics_needing_owner.map((t) => (
                      <p key={t.topic_id} className="text-amber-700">{t.title || t.topic_id} ({fmtBusinessDate(t.date)}) — {t.reason}</p>
                    ))}
                  </div>
                )}
                {!r.recovery?.automatic_release_retries?.length && !r.recovery?.social_pairs_waiting?.length && !r.recovery?.held_drafts?.length && !r.recovery?.parked_topics_needing_owner?.length && (
                  <HelperText>Nothing is currently stuck, retrying, or waiting on recovery.</HelperText>
                )}
              </CardContent>
            </Card>

            {/* AI budget */}
            <Card>
              <CardHeader><SectionTitle><span className="inline-flex items-center gap-2"><DollarSign className="w-4 h-4" /> AI Budget Utilization</span></SectionTitle></CardHeader>
              <CardContent className="space-y-2 text-xs">
                {!r.costs && <HelperText>No budget data available.</HelperText>}
                {r.costs && (
                  <>
                    <p className="text-sm font-semibold text-slate-800">
                      {r.costs.month}: ${r.costs.spent_usd?.toFixed(2)} of ${r.costs.monthly_budget_usd?.toFixed(2)} ({Math.round((r.costs.utilization || 0) * 100)}%)
                      {r.costs.reserved_open_usd ? ` (+ $${r.costs.reserved_open_usd.toFixed(2)} reserved)` : ""}
                    </p>
                    <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                      <div className={`h-full ${r.costs.utilization >= 0.9 ? "bg-red-500" : r.costs.utilization >= 0.7 ? "bg-amber-500" : "bg-emerald-500"}`} style={{ width: `${Math.min(100, Math.round((r.costs.utilization || 0) * 100))}%` }} />
                    </div>
                    <p className="text-slate-400">Per-article limit: ${r.costs.per_article_limit_usd?.toFixed(2)}{r.costs.note ? ` — ${r.costs.note}` : ""}</p>
                    {r.costs.per_topic?.length > 0 && (
                      <table className="w-full mt-2">
                        <thead><tr className="text-left text-slate-400 border-b border-slate-100"><th className="py-1 pr-3">Topic</th><th className="py-1 pr-3">Cost</th><th className="py-1 pr-3">Campaign</th></tr></thead>
                        <tbody>
                          {r.costs.per_topic.map((t) => (
                            <tr key={t.topic_id} className="border-b border-slate-50">
                              <td className="py-1 pr-3">{t.title || t.topic_id}</td>
                              <td className="py-1 pr-3">${t.usd?.toFixed(2)}</td>
                              <td className="py-1 pr-3">{t.campaign_id || "—"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </>
                )}
              </CardContent>
            </Card>

            {/* Scheduler & integration health */}
            <Card>
              <CardHeader><SectionTitle><span className="inline-flex items-center gap-2"><Activity className="w-4 h-4" /> Scheduler &amp; Integration Health</span></SectionTitle></CardHeader>
              <CardContent className="space-y-2 text-xs">
                {!r.health && <HelperText>No health data available.</HelperText>}
                {r.health && (
                  <>
                    <div className="flex items-center gap-2"><Pill ok={!!r.health.notifier?.ok} label="Approval notifier" /> <span className="text-slate-400">last run {fmtDateTime(r.health.notifier?.last_run_at)}</span></div>
                    {r.health.notifier?.failed_deliveries?.length > 0 && <p className="text-red-600">Failed deliveries: {r.health.notifier.failed_deliveries.join(", ")}</p>}
                    <div className="flex items-center gap-2"><Rss className="w-3.5 h-3.5 text-slate-400" /> <span className="text-slate-600">Article preparation last recorded {fmtBusinessDate(r.health.article_preparation?.last_recorded_slot)} — {r.health.article_preparation?.last_outcome || "—"}</span></div>
                    <div className="flex items-center gap-2"><TrendingUp className="w-3.5 h-3.5 text-slate-400" /> <span className="text-slate-600">Last social publication {fmtDateTime(r.health.social_posting?.last_publication_at)}</span></div>
                    <div className="flex items-center gap-2"><Pill ok={!!r.health.social_posting?.meta_connection?.ok} label="Meta connection" /> {r.health.social_posting?.meta_connection?.problems?.length > 0 && <span className="text-red-600">{r.health.social_posting.meta_connection.problems.join("; ")}</span>}</div>
                    <div className="flex items-center gap-2"><Pill ok={!!r.health.repository?.ok} label="Repository" /></div>
                    {r.health.note && <p className="text-slate-400">{r.health.note}</p>}
                    {r.alerts_since && <p className="text-slate-400">Alerts since {fmtBusinessDate(r.alerts_since)} are emailed by the website's own notifier, not re-sent here.</p>}
                  </>
                )}
              </CardContent>
            </Card>

            {EmailCampaignsCard}
          </>
        )}
      </div>
    </div>
  );
}
