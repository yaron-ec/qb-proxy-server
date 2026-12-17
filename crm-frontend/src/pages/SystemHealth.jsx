import { useState, useEffect } from "react";
import * as railwaySystemInfo from "@/api/railway/systemInfo";
import { useAuth } from "@/lib/AuthContext";
import { CheckCircle2, AlertTriangle, XCircle, Circle, RefreshCw, Zap } from "lucide-react";
import { Card, CardHeader, CardContent } from "@/components/DesignSystem/Card";
import { PageHeader } from "@/components/DesignSystem/PageHeader";
import { PageTitle, SectionTitle, HelperText } from "@/components/DesignSystem/SectionHeader";
import { Button } from "@/components/DesignSystem/Button";
import { StatusBadge } from "@/components/DesignSystem/Badge";
import { Alert } from "@/components/DesignSystem/Alert";

/**
 * SystemHealth — Admin-only System Health page (PRODUCTIZATION PHASE 2,
 * Section 8; redesigned + real-integration-audit pass), backed by
 * GET /api/v1/system/info. Never renders a secret value — the endpoint
 * itself never returns one, only credential presence, generic status
 * metadata, and missing-env-var NAMES.
 *
 * Two distinct refreshes:
 *   - "Refresh" — fast, local, credential-presence-only (no outbound calls).
 *   - "Run Live Checks" (?verify=1) — genuine read-only connectivity checks
 *     against each configured integration. Slower, rate-limited server-side.
 */

const STATE_CONFIG = {
  CONNECTED:      { icon: CheckCircle2, variant: "success", label: "Connected" },
  DEGRADED:       { icon: AlertTriangle, variant: "warning", label: "Degraded" },
  DISCONNECTED:   { icon: XCircle,      variant: "error",   label: "Disconnected" },
  CONFIGURED:     { icon: Circle,       variant: "info",    label: "Configured" },
  NOT_CONFIGURED: { icon: Circle,       variant: "default", label: "Not Configured" },
  DISABLED:       { icon: Circle,       variant: "draft",   label: "Disabled" },
};

function StateBadge({ state }) {
  const s = STATE_CONFIG[state] || STATE_CONFIG.NOT_CONFIGURED;
  const Icon = s.icon;
  return (
    <StatusBadge variant={s.variant} className="gap-1">
      <Icon className="w-3 h-3" />
      {s.label}
    </StatusBadge>
  );
}

const MODULE_LABELS = {
  quickbooks: "QuickBooks", gmail: "Gmail", google_calendar: "Google Calendar",
  google_contacts: "Google Contacts", google_sheets_export: "Google Sheets Export (Leads)",
  signnow: "SignNow", handoff: "Handoff (Direct API)",
  handoff_estimates_sync: "Handoff Estimates (via QuickBooks)",
  meta: "Meta / Facebook Lead Ads", sms: "Twilio (SMS)", website_intake: "Website Lead Intake",
  database_backup: "Database Backup", email_suppression: "Email Suppression",
};

const MODULE_ORDER = [
  "quickbooks", "gmail", "google_calendar", "google_contacts", "google_sheets_export",
  "signnow", "handoff", "handoff_estimates_sync", "meta", "sms", "website_intake",
  "database_backup", "email_suppression",
];

function fmt(ts) {
  return ts ? new Date(ts).toLocaleString() : "—";
}

function IntegrationCard({ moduleKey, data }) {
  const label = MODULE_LABELS[moduleKey] || moduleKey;
  const lc = data.live_check;

  return (
    <Card id={moduleKey}>
      <CardHeader className="flex items-center justify-between">
        <span className="text-sm font-semibold text-slate-800">{label}</span>
        <StateBadge state={data.state} />
      </CardHeader>
      <CardContent className="space-y-2">
        {!data.module_enabled && data.flag_enforced && (
          <HelperText>Not enabled for this installation (Company Settings).</HelperText>
        )}
        {!data.module_enabled && !data.flag_enforced && (
          <HelperText>Disabled in Company Settings, but this toggle has no effect yet for this integration — state below reflects actual credential/connection evidence.</HelperText>
        )}
        {data.missing_env && data.missing_env.length > 0 && (
          <HelperText>Missing: {data.missing_env.join(", ")}</HelperText>
        )}
        {data.credential_source && data.credential_source !== "none" && (
          <HelperText>Credential source: {data.credential_source.replace(/_/g, " ")}</HelperText>
        )}
        {lc && (
          <div className="text-xs text-slate-600 bg-slate-50 rounded-md px-2.5 py-2 leading-snug">
            {lc.message}
            <div className="text-[10px] text-slate-400 mt-1">Checked {fmt(lc.checked_at)}</div>
          </div>
        )}
        {!lc && data.state === "CONFIGURED" && !data.supports_live_check && (
          <HelperText>Live connectivity check is not available for this integration — install-specific impersonation/account setup is required.</HelperText>
        )}
        {moduleKey === "google_contacts" && data.state === "CONFIGURED" && data.sub_configured === false && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            <div>
              A live check needs <code className="font-mono">GOOGLE_CONTACTS_SUB</code> set to a real mailbox to impersonate for a read-only self-lookup — not set in this installation, so this card cannot show "Connected" even while sync is working.
            </div>
            {data.sync_evidence?.last_synced_at ? (
              <div className="text-emerald-700">
                The sync evidence above is real, historical proof the integration has been working — just not a live, real-time guarantee.
              </div>
            ) : (
              <div className="text-amber-700">
                No successful sync has ever been recorded for this installation. This could mean no lead has needed syncing yet, or that sync is failing — check a specific lead's Google Contact sync status to confirm.
              </div>
            )}
          </div>
        )}
        {moduleKey === "google_sheets_export" && data.service_account && data.state !== "CONNECTED"
          && lc?.detail?.code !== "SHEETS_API_NOT_ENABLED" && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-amber-50 text-amber-900 space-y-1.5 border border-amber-200">
            <div className="font-semibold">Google Workspace admin action needed</div>
            <div>
              A Workspace super-admin must add the scope below to this service account's EXISTING Domain-Wide Delegation entry (never replacing its Calendar/Contacts scopes — add alongside them):
            </div>
            <div>
              Client ID:{" "}
              <code className="font-mono bg-white/70 px-1 rounded">{data.service_account.client_id || "unavailable — see client_email below"}</code>
            </div>
            {data.service_account.client_email && (
              <div>
                Service account email: <code className="font-mono bg-white/70 px-1 rounded">{data.service_account.client_email}</code>
              </div>
            )}
            <div>
              Scope to add: <code className="font-mono bg-white/70 px-1 rounded">{data.required_scope}</code>
            </div>
            <div>
              Steps: admin.google.com → Security → Access and data control → API controls → Domain-wide delegation → find the entry with this Client ID → add the scope above to its existing comma-separated OAuth Scopes list → Authorize. CSV export is completely unaffected either way.
            </div>
          </div>
        )}
        {moduleKey === "google_sheets_export" && lc?.detail?.code === "SHEETS_API_NOT_ENABLED" && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-amber-50 text-amber-900 space-y-1.5 border border-amber-200">
            <div className="font-semibold">Google Cloud project action needed (separate from the Workspace scope above)</div>
            <div>
              The Workspace Domain-Wide Delegation grant is working — the remaining blocker is that{" "}
              <code className="font-mono bg-white/70 px-1 rounded">{lc.detail.service || "a required Google API"}</code>{" "}
              is not enabled on this installation's Google Cloud project. A Google Cloud project owner must enable it, then retry:
            </div>
            {lc.detail.consoleUrl && (
              <div>
                <a href={lc.detail.consoleUrl} target="_blank" rel="noopener noreferrer" className="underline font-semibold break-all">
                  {lc.detail.consoleUrl}
                </a>
              </div>
            )}
            <div>CSV export is completely unaffected either way.</div>
          </div>
        )}
        {data.recency && moduleKey === "handoff_estimates_sync" && (
          <HelperText>
            {data.recency.total_estimates ?? 0} estimates synced · {data.recency.matched ?? 0} matched to a lead · {data.recency.unmatched ?? 0} unmatched
          </HelperText>
        )}
        {moduleKey === "handoff_estimates_sync" && data.scheduled_sync && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            <div>
              Scheduled sync (15-min cron):{" "}
              <span className={data.scheduled_sync.enabled ? "text-emerald-700 font-semibold" : "text-amber-700 font-semibold"}>
                {data.scheduled_sync.enabled ? "Enabled" : "Disabled (QB_SYNC_CRON_ENABLED=false)"}
              </span>
            </div>
            <div>Last successful run: {fmt(data.scheduled_sync.last_successful_sync_at)}</div>
            <div>Last attempted run: {fmt(data.scheduled_sync.last_attempted_at)}</div>
            {!data.scheduled_sync.enabled && (
              <div className="text-amber-700">
                The scheduled full rescan is not running. Estimates may still update via webhook or manual sync below, but this is not a substitute for the scheduled sync.
              </div>
            )}
          </div>
        )}
        {moduleKey === "handoff_estimates_sync" && data.webhook_sync && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            <div>
              Webhook/manual sync activity:{" "}
              <span className={data.webhook_sync.recently_active ? "text-emerald-700 font-semibold" : "text-slate-500"}>
                {data.webhook_sync.recently_active ? "Recently active" : "No recent activity"}
              </span>
            </div>
            <div>Last webhook-triggered sync: {fmt(data.webhook_sync.last_triggered_at)}</div>
          </div>
        )}
        {moduleKey === "database_backup" && data.backup_info && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            <div>Retention: {data.backup_info.retention_days ?? 30} days</div>
            <div>Last successful backup: {fmt(data.backup_info.last_success_at)}</div>
            <div>Last attempted backup: {fmt(data.backup_info.last_attempt_at)}</div>
            {data.backup_info.last_success_at && (
              <div>
                {data.backup_info.last_table_count ?? 0} tables · {data.backup_info.last_row_count ?? 0} rows ·{" "}
                {data.backup_info.last_size_bytes ? `${(data.backup_info.last_size_bytes / 1024 / 1024).toFixed(2)} MB` : "—"} (encrypted)
              </div>
            )}
            {data.backup_info.last_error && (
              <div className="text-amber-700">Most recent error: {data.backup_info.last_error}</div>
            )}
          </div>
        )}
        {moduleKey === "email_suppression" && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            <div>Active suppressions: {data.active_suppressions ?? "—"}</div>
            {data.bounce_detection?.checkpoint ? (
              <>
                <div>
                  Automatic bounce detection:{" "}
                  <span className={data.bounce_detection.checkpoint.status === "healthy" ? "text-emerald-700 font-semibold" : "text-amber-700 font-semibold"}>
                    {data.bounce_detection.enabled ? data.bounce_detection.checkpoint.status : "Disabled"}
                  </span>
                </div>
                <div>Last successful poll: {fmt(data.bounce_detection.checkpoint.last_success_at)}</div>
                <div>
                  {data.bounce_detection.checkpoint.bounces_processed_total ?? 0} bounce(s) auto-processed ·{" "}
                  {data.bounce_detection.checkpoint.bounces_unparsed_total ?? 0} unparsed (needs manual review) ·{" "}
                  {data.bounce_detection.unresolved_unparsed ?? 0} unresolved
                </div>
                {data.bounce_detection.checkpoint.last_error && (
                  <div className="text-amber-700">Most recent poll error: {data.bounce_detection.checkpoint.last_error}</div>
                )}
              </>
            ) : (
              <div>Automatic bounce detection has not run yet.</div>
            )}
          </div>
        )}
        {data.recency && moduleKey === "sms" && (
          <HelperText>
            Last inbound SMS received {fmt(data.recency.last_lead_received_at)} · {data.recency.total_leads_received ?? 0} total
          </HelperText>
        )}
        {data.recency && moduleKey !== "handoff_estimates_sync" && moduleKey !== "sms" && (
          <HelperText>
            Last lead received {fmt(data.recency.last_lead_received_at)} · {data.recency.total_leads_received ?? 0} total
          </HelperText>
        )}
        {moduleKey === "quickbooks" && data.circuit_breaker && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            <div>
              Rate-limit circuit breaker:{" "}
              <span
                className={
                  data.circuit_breaker.state === "closed" ? "text-emerald-700 font-semibold"
                  : data.circuit_breaker.state === "half_open" ? "text-amber-700 font-semibold"
                  : "text-red-700 font-semibold"
                }
              >
                {data.circuit_breaker.state === "closed" ? "Closed (normal)"
                  : data.circuit_breaker.state === "half_open" ? "Half-open (testing recovery)"
                  : "Open (blocked)"}
              </span>
            </div>
            {data.circuit_breaker.state !== "closed" && (
              <div>Cooldown until: {fmt(data.circuit_breaker.cooldown_until)}</div>
            )}
            <div>
              Consecutive failures: {data.circuit_breaker.consecutive_failures ?? 0} · Reopened {data.circuit_breaker.opens_count ?? 0} time(s)
            </div>
            {data.circuit_breaker.last_failure_detail?.reason === "quota_exhausted" && (
              <div className="text-red-700">
                Intuit has reported this as a genuine monthly CorePlus quota exhaustion — this will NOT resolve automatically before Intuit's next calendar-month reset. See the usage figures below for the locally-measured volume that led to this.
              </div>
            )}
          </div>
        )}
        {moduleKey === "quickbooks" && data.api_usage && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            {data.api_usage.available ? (
              <>
                <div>
                  API usage this month ({data.api_usage.month_key}):{" "}
                  <span className={data.api_usage.pct_used >= 95 ? "text-red-700 font-semibold" : data.api_usage.pct_used >= 70 ? "text-amber-700 font-semibold" : "text-emerald-700 font-semibold"}>
                    {data.api_usage.locally_measured_calls.toLocaleString()} / {data.api_usage.monthly_quota.toLocaleString()} ({data.api_usage.pct_used}%)
                  </span>
                </div>
                {typeof data.api_usage.projected_end_of_month_calls === "number" && (
                  <div>
                    Projected end-of-month:{" "}
                    <span className={data.api_usage.projected_pct_of_quota >= 95 ? "text-red-700 font-semibold" : data.api_usage.projected_pct_of_quota >= 70 ? "text-amber-700 font-semibold" : "text-emerald-700 font-semibold"}>
                      {data.api_usage.projected_end_of_month_calls.toLocaleString()} ({data.api_usage.projected_pct_of_quota}%)
                    </span>{" "}
                    <span className="text-slate-400">— based on {data.api_usage.projection_basis_days} of {data.api_usage.days_in_month} day(s) elapsed</span>
                  </div>
                )}
                <div className="text-[10px] text-slate-400">{data.api_usage.measurement_note}</div>
              </>
            ) : (
              <div>API usage tracking unavailable (query failed).</div>
            )}
          </div>
        )}
        {moduleKey === "quickbooks" && data.api_usage_breakdown?.available && data.api_usage_breakdown.this_month_by_entity?.length > 0 && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            <div className="font-medium text-slate-700">This month's calls by entity/subsystem (locally measured)</div>
            <ul className="space-y-0.5">
              {data.api_usage_breakdown.this_month_by_entity.slice(0, 8).map((row) => (
                <li key={`${row.entity}-${row.subsystem}`}>
                  {row.entity} <span className="text-slate-400">({row.subsystem})</span>: {row.call_count.toLocaleString()}
                </li>
              ))}
            </ul>
          </div>
        )}
        {moduleKey === "sms" && data.webhook_config && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            <div>
              Base URL source:{" "}
              <span className={data.webhook_config.base_url_source === "TWILIO_WEBHOOK_BASE_URL" ? "text-emerald-700 font-semibold" : "text-amber-700 font-semibold"}>
                {data.webhook_config.base_url_source === "TWILIO_WEBHOOK_BASE_URL" ? "TWILIO_WEBHOOK_BASE_URL" : data.webhook_config.base_url_source === "CRM_PUBLIC_URL_fallback" ? "CRM_PUBLIC_URL (fallback)" : "unset"}
              </span>
            </div>
            {data.webhook_config.base_url_source !== "TWILIO_WEBHOOK_BASE_URL" && (
              <div className="text-amber-700">
                Set TWILIO_WEBHOOK_BASE_URL to this backend service's own public URL — CRM_PUBLIC_URL is the frontend's URL and will not match Twilio's signature.
              </div>
            )}
            {data.webhook_config.inbound_webhook_url && (
              <div className="font-mono text-[10px] break-all">Inbound: {data.webhook_config.inbound_webhook_url}</div>
            )}
            {data.webhook_config.status_webhook_url && (
              <div className="font-mono text-[10px] break-all">Status: {data.webhook_config.status_webhook_url}</div>
            )}
          </div>
        )}
        {moduleKey === "sms" && data.notification_config && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            <div>
              Reply email notifications:{" "}
              <span className={data.notification_config.reply_notifications_enabled ? "text-emerald-700 font-semibold" : "text-slate-500 font-semibold"}>
                {data.notification_config.reply_notifications_enabled ? "Enabled" : "Disabled (SMS_REPLY_NOTIFICATIONS_ENABLED)"}
              </span>
            </div>
            <div>
              Outbound-sent email notifications:{" "}
              <span className={data.notification_config.sms_sent_notifications_enabled ? "text-emerald-700 font-semibold" : "text-slate-500 font-semibold"}>
                {data.notification_config.sms_sent_notifications_enabled ? "Enabled" : "Disabled (SMS_SENT_NOTIFICATIONS_ENABLED)"}
              </span>
            </div>
            <div>
              Delivery-failure email alerts:{" "}
              <span className={data.notification_config.sms_delivery_failure_notifications_enabled ? "text-emerald-700 font-semibold" : "text-slate-500 font-semibold"}>
                {data.notification_config.sms_delivery_failure_notifications_enabled ? "Enabled" : "Disabled (SMS_DELIVERY_FAILURE_NOTIFICATIONS_ENABLED)"}
              </span>
            </div>
          </div>
        )}
        {moduleKey === "sms" && data.outbound_delivery && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug bg-slate-50 text-slate-600 space-y-1">
            {data.outbound_delivery.available ? (
              <>
                <div>
                  Outbound: {data.outbound_delivery.attempts} attempts · {data.outbound_delivery.delivered} delivered · {data.outbound_delivery.failed} failed/undelivered
                </div>
                {data.outbound_delivery.recent_error_codes.length > 0 && (
                  <div>
                    Recent error codes (7d): {data.outbound_delivery.recent_error_codes.map((e) => `${e.error_code} (${e.count})`).join(", ")}
                  </div>
                )}
                <div>Last status update: {fmt(data.outbound_delivery.last_status_update_at)}</div>
              </>
            ) : (
              <div>Outbound delivery evidence unavailable (query failed).</div>
            )}
          </div>
        )}
        {data.sync_evidence && (
          <HelperText>
            Sync: {data.sync_evidence.pending_count ?? 0} pending/retrying
            {data.sync_evidence.dead_count > 0 ? ` · ${data.sync_evidence.dead_count} permanently failed` : ""}
            {" "}· last synced {fmt(data.sync_evidence.last_synced_at)}
          </HelperText>
        )}
        {data.end_to_end && (
          <div className={`text-xs rounded-md px-2.5 py-2 leading-snug ${data.end_to_end.verified ? "text-emerald-700 bg-emerald-50" : "text-slate-600 bg-slate-50"}`}>
            {data.end_to_end.verified ? "✓ " : ""}{data.end_to_end.message}
          </div>
        )}
        {data.delivery_failures && data.delivery_failures.total > 0 && (
          <div className="text-xs rounded-md px-2.5 py-2 leading-snug text-amber-700 bg-amber-50">
            {data.delivery_failures.recent_24h > 0
              ? `${data.delivery_failures.recent_24h} rejected deliveries in the last 24h`
              : `${data.delivery_failures.total} rejected deliveries total`}
            {" "}{moduleKey === "sms" ? "(signature verification failed — check the webhook base URL above)" : "(bad secret or disabled)"} — last {fmt(data.delivery_failures.last_rejected_at)}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export default function SystemHealth() {
  const { user } = useAuth();
  const [info, setInfo] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [verifying, setVerifying] = useState(false);
  // Frontend build identity (P0 production-version-verification pass,
  // November 2026): the backend already reports its own build_commit/schema
  // state above (routes/systemInfo.js, pre-existing) -- the frontend had no
  // equivalent. Rather than add a new build-time env var/Dockerfile ARG
  // (more deploy-config surface, exactly what this pass is trying to make
  // more reliable, not less), this reads the ALREADY-EXISTING build-hash
  // baked into public/sw.js's CACHE_VERSION (crm-frontend/vite.config.js's
  // swBuildHashPlugin) via a same-origin fetch -- zero new build step, zero
  // new config. /sw.js is served with Cache-Control: no-cache (nginx.conf),
  // so this always reflects what's actually live, not a cached copy.
  const [frontendBuild, setFrontendBuild] = useState({ status: "checking" });

  const load = (verify = false) => {
    (verify ? setVerifying : setLoading)(true);
    setError(null);
    railwaySystemInfo.get({ verify })
      .then((res) => setInfo(res))
      .catch((e) => setError(e?.message || "Failed to load system info"))
      .finally(() => (verify ? setVerifying : setLoading)(false));
  };

  useEffect(() => { load(false); }, []);

  // Settings' "Backups & Recovery" link (and any other deep link) points at
  // /system-health#<moduleKey> -- a client-side route change, so the browser's
  // own native on-load hash scroll never fires. Scroll to the matching card
  // once the integration cards have actually rendered.
  useEffect(() => {
    if (!info) return;
    const hash = window.location.hash?.slice(1);
    if (!hash) return;
    const el = document.getElementById(hash);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [info]);

  useEffect(() => {
    fetch("/sw.js", { cache: "no-store" })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((text) => {
        const match = text.match(/CACHE_VERSION\s*=\s*'ec-crm-v([^']+)'/);
        if (match && match[1] && match[1] !== "__BUILD_HASH__") {
          setFrontendBuild({ status: "ok", hash: match[1] });
        } else {
          setFrontendBuild({ status: "unavailable" });
        }
      })
      .catch(() => setFrontendBuild({ status: "unavailable" }));
  }, []);

  const SYSTEM_HEALTH_CRUMBS = [{ label: "Settings", to: "/settings" }, { label: "System Health" }];

  if (user && user.role !== "admin") {
    return (
      <div className="min-h-full bg-background">
        <PageHeader backTo="/settings" crumbs={SYSTEM_HEALTH_CRUMBS} />
        <div className="max-w-2xl mx-auto px-6 py-16 text-center">
          <PageTitle>System Health</PageTitle>
          <p className="text-slate-500 mt-2">This page is available to admins only.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-full bg-background">
      <PageHeader
        backTo="/settings"
        crumbs={SYSTEM_HEALTH_CRUMBS}
        title="System Health"
        subtitle={`${info?.installation?.company_name ? `${info.installation.company_name} · ` : ""}Installation status and per-integration connectivity`}
        actions={(
          <>
            <Button variant="outline" size="sm" onClick={() => load(false)} disabled={loading || verifying}>
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </Button>
            <Button variant="secondary" size="sm" onClick={() => load(true)} disabled={loading || verifying}>
              <Zap className={`w-3.5 h-3.5 ${verifying ? "animate-pulse" : ""}`} />
              {verifying ? "Running Live Checks…" : "Run Live Checks"}
            </Button>
          </>
        )}
      />
      <div className="max-w-[1600px] mx-auto px-6 py-8 space-y-10">

        {error && <Alert variant="error" title="Failed to load System Health">{error}</Alert>}

        {info && (
          <>
            {/* Installation */}
            <section className="space-y-3">
              <SectionTitle>Installation</SectionTitle>
              <Card>
                <CardContent>
                  <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-3 text-sm">
                    <div>
                      <dt className="text-slate-500 text-xs">Company</dt>
                      <dd className="text-slate-800 font-medium">{info.installation?.company_name || "—"}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 text-xs">Installation ID</dt>
                      <dd className="text-slate-800 font-mono text-xs">{info.installation?.installation_id || "—"}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 text-xs">Product version</dt>
                      <dd className="text-slate-800">{info.product_version || "—"}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 text-xs">Build commit (backend)</dt>
                      <dd className="text-slate-800 font-mono text-xs">{info.build_commit ? info.build_commit.slice(0, 12) : "unknown"}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 text-xs">Build hash (frontend, this page)</dt>
                      <dd className="text-slate-800 font-mono text-xs">
                        {frontendBuild.status === "ok" ? frontendBuild.hash.slice(0, 12)
                          : frontendBuild.status === "checking" ? "checking…"
                          : "unavailable"}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 text-xs">Migrations applied</dt>
                      <dd className="text-slate-800">{info.schema?.migrations_applied ?? "—"}</dd>
                    </div>
                    <div>
                      <dt className="text-slate-500 text-xs">Last migration</dt>
                      <dd className="text-slate-800">{fmt(info.schema?.last_migration_applied_at)}</dd>
                    </div>
                  </dl>
                </CardContent>
              </Card>
            </section>

            {/* Integrations */}
            <section className="space-y-3">
              <SectionTitle>Integrations</SectionTitle>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {MODULE_ORDER
                  .filter((key) => info.integrations?.[key])
                  .map((key) => (
                    <IntegrationCard key={key} moduleKey={key} data={info.integrations[key]} />
                  ))}
              </div>
            </section>

            <p className="text-xs text-slate-400 text-center">
              Generated {fmt(info.generated_at)}
              {info.verified ? " · live connectivity checks included" : " · credential-presence only (click “Run Live Checks” to verify)"}
              {" "}— no secret values are ever shown here.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
