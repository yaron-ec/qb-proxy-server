import { useState, useEffect, useCallback, useRef } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { useAuth } from "@/lib/AuthContext";
import { useToast } from "@/components/ui/use-toast";
import { Loader2, Monitor, Smartphone, Send, Clock, XCircle, ArrowLeft, Ban } from "lucide-react";
import { Card, CardContent } from "@/components/DesignSystem/Card";
import { PageTitle, PageSubtitle, SectionTitle, HelperText } from "@/components/DesignSystem/SectionHeader";
import { Button } from "@/components/DesignSystem/Button";
import { StatusBadge } from "@/components/DesignSystem/Badge";
import { Alert } from "@/components/DesignSystem/Alert";
import * as campaignsApi from "@/api/railway/emailCampaigns";

/**
 * EmailCampaignDetail — create/edit a campaign's content, build & review
 * its recipient list, preview on desktop/mobile, send test emails, and
 * confirm (= approve + send-now/schedule) or cancel it (December 2026).
 * Campaign-manager-only, same gate as EmailCampaigns.jsx.
 */

const STATUS_CONFIG = {
  draft: { label: "Draft", variant: "default" },
  scheduled: { label: "Scheduled", variant: "info" },
  sending: { label: "Sending…", variant: "info" },
  completed: { label: "Completed", variant: "success" },
  cancelled: { label: "Cancelled", variant: "default" },
  failed: { label: "Failed", variant: "error" },
};
function StatusPill({ status }) {
  const s = STATUS_CONFIG[status] || { label: status, variant: "default" };
  return <StatusBadge variant={s.variant}>{s.label}</StatusBadge>;
}

const TABS = ["Content", "Recipients", "Send & Report"];

function TabBar({ active, onChange }) {
  return (
    <div className="flex gap-1 border-b border-slate-200">
      {TABS.map((t) => (
        <button key={t} onClick={() => onChange(t)}
          className={`px-4 py-2 text-sm font-semibold border-b-2 -mb-px transition-colors ${active === t ? "border-amber-600 text-amber-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
          {t}
        </button>
      ))}
    </div>
  );
}

function ContentTab({ campaign, onSaved, editable }) {
  const { toast } = useToast();
  const [form, setForm] = useState({ name: campaign.name, subject: campaign.subject, preheader: campaign.preheader || "", bodyHtml: campaign.body_html, bodyText: campaign.body_text });
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [viewport, setViewport] = useState("desktop");

  const loadPreview = useCallback(async () => {
    setLoadingPreview(true); setPreviewError(null);
    try {
      const res = await campaignsApi.previewCampaign(campaign.id);
      setPreview(res.preview);
    } catch (e) {
      setPreviewError(e?.data?.message || e.message);
    } finally { setLoadingPreview(false); }
  }, [campaign.id]);

  useEffect(() => { loadPreview(); }, [loadPreview]);

  const handleSave = async () => {
    if (!editable) return;
    setSaving(true);
    try {
      await campaignsApi.updateCampaign(campaign.id, form);
      toast({ title: "Campaign saved" });
      await loadPreview();
      onSaved();
    } catch (e) {
      toast({ title: "Couldn't save campaign", description: e?.data?.message || e.message, variant: "destructive" });
    } finally { setSaving(false); }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mt-4">
      <div className="space-y-3">
        {!editable && <Alert variant="warning" title="Read-only">This campaign is {campaign.status} and can no longer be edited.</Alert>}
        <div>
          <label className="text-xs font-semibold text-slate-500">Campaign name</label>
          <input disabled={!editable} value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            className="mt-1 w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm disabled:bg-slate-50" />
        </div>
        <div>
          <label className="text-xs font-semibold text-slate-500">Subject</label>
          <input disabled={!editable} value={form.subject} onChange={(e) => setForm((f) => ({ ...f, subject: e.target.value }))}
            className="mt-1 w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm disabled:bg-slate-50" />
        </div>
        <div>
          <label className="text-xs font-semibold text-slate-500">Preheader (optional preview text)</label>
          <input disabled={!editable} value={form.preheader} onChange={(e) => setForm((f) => ({ ...f, preheader: e.target.value }))}
            className="mt-1 w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm disabled:bg-slate-50" />
        </div>
        <div>
          <label className="text-xs font-semibold text-slate-500">HTML body &mdash; use <code>{"{{first_name}}"}</code> to personalize</label>
          <textarea disabled={!editable} value={form.bodyHtml} onChange={(e) => setForm((f) => ({ ...f, bodyHtml: e.target.value }))}
            rows={16} className="mt-1 w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-xs font-mono disabled:bg-slate-50" />
        </div>
        <div>
          <label className="text-xs font-semibold text-slate-500">Plain-text body</label>
          <textarea disabled={!editable} value={form.bodyText} onChange={(e) => setForm((f) => ({ ...f, bodyText: e.target.value }))}
            rows={8} className="mt-1 w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-xs font-mono disabled:bg-slate-50" />
        </div>
        {editable && <Button onClick={handleSave} disabled={saving}>{saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Save Changes"}</Button>}
      </div>

      <div>
        <div className="flex items-center justify-between mb-2">
          <SectionTitle>Live Preview</SectionTitle>
          <div className="flex gap-1">
            <button onClick={() => setViewport("desktop")} className={`p-1.5 rounded ${viewport === "desktop" ? "bg-amber-100 text-amber-700" : "text-slate-400"}`}><Monitor className="w-4 h-4" /></button>
            <button onClick={() => setViewport("mobile")} className={`p-1.5 rounded ${viewport === "mobile" ? "bg-amber-100 text-amber-700" : "text-slate-400"}`}><Smartphone className="w-4 h-4" /></button>
          </div>
        </div>
        {previewError && <Alert variant="error" title="Preview unavailable">{previewError}</Alert>}
        {loadingPreview ? (
          <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
        ) : preview && (
          <div className="border border-slate-200 rounded-lg overflow-hidden bg-slate-100 flex justify-center p-3">
            <iframe title="Email preview" srcDoc={preview.html} style={{ width: viewport === "mobile" ? 375 : "100%", maxWidth: viewport === "mobile" ? 375 : 650, height: 640, border: "1px solid #E2E8F0", background: "#fff" }} />
          </div>
        )}
      </div>
    </div>
  );
}

const SOURCE_OPTIONS = [
  { value: "both", label: "All Contacts — CRM + Google Contacts (default)" },
  { value: "crm", label: "CRM Contacts Only" },
  { value: "google", label: "Google Contacts Only" },
];

function GoogleContactsStatusPanel() {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const check = async () => {
    setLoading(true); setError(null);
    try {
      const res = await campaignsApi.getGoogleContactsStatus();
      setStatus(res);
    } catch (e) {
      setError(e?.data?.message || e.message);
    } finally { setLoading(false); }
  };

  return (
    <div className="border border-slate-200 rounded-lg p-3 bg-slate-50">
      <div className="flex items-center justify-between">
        <div className="text-xs font-semibold text-slate-600">Which Google accounts does this draw from?</div>
        <Button variant="outline" onClick={check} disabled={loading}>{loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Check Google Accounts"}</Button>
      </div>
      <HelperText>Reads every active rep's own Google Contacts (via this CRM's existing Google integration) plus the configured fallback mailbox — never assumes one account covers everything.</HelperText>
      {error && <div className="text-xs text-red-600 mt-2">{error}</div>}
      {status && !status.configured && (
        <div className="text-xs text-slate-500 mt-2">No active owner or fallback mailbox is configured — Google Contacts has nothing to read from yet.</div>
      )}
      {status && status.configured && (
        <ul className="mt-2 space-y-1 text-xs">
          {status.mailboxes.map((m) => (
            <li key={m.email} className="flex items-center justify-between">
              <span className="text-slate-700">{m.label || m.email}</span>
              {m.ok
                ? <span className="text-emerald-700 font-semibold">{m.contactCount} contact{m.contactCount === 1 ? "" : "s"}{m.truncated ? " (truncated)" : ""}</span>
                : <span className="text-red-600 font-semibold">unreachable — {m.reason}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RecipientsTab({ campaign, filterOptions, editable, onChanged }) {
  const { toast } = useToast();
  const [filter, setFilter] = useState(campaign.recipient_filter || { mode: "filter", scope: "sold_customers", source: "both", regions: [], projectTypes: [], ownerIds: [] });
  const [individualEmails, setIndividualEmails] = useState((campaign.recipient_filter?.emails || []).join("\n"));
  const [counts, setCounts] = useState(campaign.counts || {});
  const [recipients, setRecipients] = useState([]);
  const [loading, setLoading] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);

  const loadRecipients = useCallback(async () => {
    setLoading(true);
    try {
      const [listRes, countsRes] = await Promise.all([campaignsApi.listRecipients(campaign.id), campaignsApi.getRecipientCounts(campaign.id)]);
      setRecipients(listRes.recipients || []);
      setCounts(countsRes.counts || {});
    } finally { setLoading(false); }
  }, [campaign.id]);

  useEffect(() => { loadRecipients(); }, [loadRecipients]);

  const toggleRegion = (r) => setFilter((f) => ({ ...f, regions: (f.regions || []).includes(r) ? f.regions.filter((x) => x !== r) : [...(f.regions || []), r] }));
  const toggleProjectType = (p) => setFilter((f) => ({ ...f, projectTypes: (f.projectTypes || []).includes(p) ? f.projectTypes.filter((x) => x !== p) : [...(f.projectTypes || []), p] }));
  const toggleOwner = (id) => setFilter((f) => ({ ...f, ownerIds: (f.ownerIds || []).includes(id) ? f.ownerIds.filter((x) => x !== id) : [...(f.ownerIds || []), id] }));

  const handleRebuild = async () => {
    if (!editable) return;
    setRebuilding(true);
    try {
      const finalFilter = filter.mode === "individual"
        ? { mode: "individual", emails: individualEmails.split(/[\n,]/).map((s) => s.trim()).filter(Boolean) }
        : filter;
      await campaignsApi.updateCampaign(campaign.id, { recipientFilter: finalFilter });
      await loadRecipients();
      onChanged();
      toast({ title: "Recipient list updated" });
    } catch (e) {
      toast({ title: "Couldn't update recipients", description: e?.data?.message || e.message, variant: "destructive" });
    } finally { setRebuilding(false); }
  };

  const handleToggleExclude = async (r) => {
    try {
      await campaignsApi.setRecipientExclusion(campaign.id, r.id, !r.excluded_manually);
      await loadRecipients();
      onChanged();
    } catch (e) { toast({ title: "Couldn't update recipient", description: e?.data?.message || e.message, variant: "destructive" }); }
  };

  return (
    <div className="mt-4 space-y-6">
      {!editable && <Alert variant="warning" title="Read-only">This campaign is {campaign.status} — recipients can no longer be changed.</Alert>}

      <Card>
        <CardContent className="p-4 space-y-4">
          <SectionTitle>Who should receive this campaign?</SectionTitle>
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-1.5"><input type="radio" disabled={!editable} checked={filter.mode !== "individual"} onChange={() => setFilter((f) => ({ ...f, mode: "filter" }))} /> Filter by criteria</label>
            <label className="flex items-center gap-1.5"><input type="radio" disabled={!editable} checked={filter.mode === "individual"} onChange={() => setFilter((f) => ({ ...f, mode: "individual" }))} /> Individual customers</label>
          </div>

          {filter.mode === "individual" ? (
            <div>
              <label className="text-xs font-semibold text-slate-500">Customer emails (one per line, or comma-separated)</label>
              <textarea disabled={!editable} value={individualEmails} onChange={(e) => setIndividualEmails(e.target.value)} rows={4}
                className="mt-1 w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm disabled:bg-slate-50" />
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="md:col-span-2">
                <label className="text-xs font-semibold text-slate-500">Recipient source</label>
                <div className="mt-1 space-y-1">
                  {SOURCE_OPTIONS.map((opt) => (
                    <label key={opt.value} className="flex items-center gap-1.5 text-sm">
                      <input type="radio" disabled={!editable} checked={(filter.source || "both") === opt.value}
                        onChange={() => setFilter((f) => ({ ...f, source: opt.value }))} />
                      {opt.label}
                    </label>
                  ))}
                </div>
                <HelperText>Google Contacts are combined with CRM leads and deduplicated by email — a shared email keeps the CRM record (richer, real lead data).</HelperText>
                {(filter.source || "both") !== "crm" && <div className="mt-2"><GoogleContactsStatusPanel /></div>}
              </div>
              <div>
                <label className="text-xs font-semibold text-slate-500">Scope</label>
                <select disabled={!editable} value={filter.scope} onChange={(e) => setFilter((f) => ({ ...f, scope: e.target.value }))}
                  className="mt-1 w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm disabled:bg-slate-50">
                  <option value="sold_customers">Existing &amp; former customers (Sold leads)</option>
                  <option value="all_leads">All leads (any status)</option>
                </select>
                <HelperText>
                  This CRM has no separate "customer" record from a Sold lead — both options the business asked for resolve to the same list.
                  {(filter.source || "both") !== "crm" && " Scope, region, project type, and owner filters apply to CRM leads only — Google Contacts have no such fields and are never filtered out by them."}
                </HelperText>
              </div>
              <div>
                <label className="text-xs font-semibold text-slate-500">Region</label>
                <div className="mt-1 space-y-1">
                  {(filterOptions.regions || []).map((r) => (
                    <label key={r.value} className="flex items-center gap-1.5 text-sm">
                      <input type="checkbox" disabled={!editable} checked={(filter.regions || []).includes(r.value)} onChange={() => toggleRegion(r.value)} /> {r.label}
                    </label>
                  ))}
                  {!(filter.regions || []).length && <span className="text-xs text-slate-400">All regions</span>}
                </div>
              </div>
              <div>
                <label className="text-xs font-semibold text-slate-500">Project type</label>
                <div className="mt-1 max-h-28 overflow-y-auto space-y-1">
                  {(filterOptions.projectTypes || []).map((p) => (
                    <label key={p} className="flex items-center gap-1.5 text-sm">
                      <input type="checkbox" disabled={!editable} checked={(filter.projectTypes || []).includes(p)} onChange={() => toggleProjectType(p)} /> {p}
                    </label>
                  ))}
                </div>
              </div>
              <div>
                <label className="text-xs font-semibold text-slate-500">Assigned owner</label>
                <div className="mt-1 max-h-28 overflow-y-auto space-y-1">
                  {(filterOptions.owners || []).map((o) => (
                    <label key={o.id} className="flex items-center gap-1.5 text-sm">
                      <input type="checkbox" disabled={!editable} checked={(filter.ownerIds || []).includes(o.id)} onChange={() => toggleOwner(o.id)} /> {o.display_name || o.email}
                    </label>
                  ))}
                </div>
              </div>
            </div>
          )}

          {editable && <Button onClick={handleRebuild} disabled={rebuilding}>{rebuilding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Apply & Build Recipient List"}</Button>}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-4">
          <SectionTitle>Recipient summary</SectionTitle>
          <HelperText>Before sending: review the exact breakdown below, then the full list in the table.</HelperText>
          <div className="grid grid-cols-3 md:grid-cols-5 gap-3 mt-2 text-center">
            {[["CRM contacts", counts.crm_count], ["Google contacts", counts.google_count], ["Duplicates", counts.duplicate_count], ["Excluded", counts.excluded_count], ["Final recipients", counts.final_count]].map(([label, val]) => (
              <div key={label} className="bg-amber-50 border border-amber-100 rounded-lg py-2"><div className="text-lg font-bold text-amber-800">{val ?? 0}</div><div className="text-[10px] text-slate-600">{label}</div></div>
            ))}
          </div>
          <div className="grid grid-cols-3 md:grid-cols-6 gap-3 mt-3 text-center">
            {[["Will send", counts.will_send], ["Manually excluded", counts.manually_excluded], ["Skipped", counts.skipped], ["Sent", counts.sent], ["Failed", counts.failed], ["Unsubscribed", counts.unsubscribed]].map(([label, val]) => (
              <div key={label} className="bg-slate-50 rounded-lg py-2"><div className="text-lg font-bold text-slate-800">{val ?? 0}</div><div className="text-[10px] text-slate-500">{label}</div></div>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>
          ) : (
            <div className="max-h-[480px] overflow-y-auto">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-white">
                  <tr className="border-b border-slate-100 text-left text-xs font-semibold text-slate-400 uppercase">
                    <th className="px-4 py-2">Email</th><th className="px-4 py-2">Source</th><th className="px-4 py-2">Status</th><th className="px-4 py-2">Reason</th><th className="px-4 py-2"></th>
                  </tr>
                </thead>
                <tbody>
                  {recipients.map((r) => (
                    <tr key={r.id} className="border-b border-slate-50">
                      <td className="px-4 py-2 text-slate-700">{r.email}</td>
                      <td className="px-4 py-2 text-slate-500 text-xs" title={r.google_source_mailbox || ""}>{r.source === "google" ? "Google" : "CRM"}</td>
                      <td className="px-4 py-2 text-slate-600">{r.excluded_manually ? "excluded" : r.status}</td>
                      <td className="px-4 py-2 text-slate-400 text-xs">{r.skip_reason || r.last_error || ""}</td>
                      <td className="px-4 py-2">
                        {editable && r.status === "queued" && (
                          <button onClick={() => handleToggleExclude(r)} className="text-xs font-semibold text-amber-700 hover:underline">
                            {r.excluded_manually ? "Include" : "Exclude"}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function SendTab({ campaign, counts, editable, onChanged }) {
  const { toast } = useToast();
  const [testEmails, setTestEmails] = useState("michelle@ecconstructiongroup.com, yaron@ecconstructiongroup.com");
  const [sendingTest, setSendingTest] = useState(false);
  const [testResults, setTestResults] = useState(null);
  const [scheduleDate, setScheduleDate] = useState("");
  const [scheduleTime, setScheduleTime] = useState("09:00");
  const [confirmAction, setConfirmAction] = useState(null); // 'send_now' | 'schedule'
  const [confirming, setConfirming] = useState(false);

  const handleTestSend = async () => {
    setSendingTest(true); setTestResults(null);
    try {
      const toEmails = testEmails.split(",").map((s) => s.trim()).filter(Boolean);
      const res = await campaignsApi.sendTestEmails(campaign.id, toEmails);
      setTestResults(res.results);
      const allOk = res.results.every((r) => r.ok);
      toast({ title: allOk ? "Test emails sent" : "Some test emails failed", variant: allOk ? undefined : "destructive" });
    } catch (e) {
      toast({ title: "Couldn't send test emails", description: e?.data?.message || e.message, variant: "destructive" });
    } finally { setSendingTest(false); }
  };

  const handleConfirm = async () => {
    setConfirming(true);
    try {
      const body = confirmAction === "schedule" ? { action: "schedule", scheduledDate: scheduleDate, scheduledTime: scheduleTime } : { action: "send_now" };
      await campaignsApi.confirmCampaign(campaign.id, body);
      toast({ title: confirmAction === "schedule" ? "Campaign scheduled" : "Campaign is sending" });
      setConfirmAction(null);
      onChanged();
    } catch (e) {
      toast({ title: "Couldn't confirm campaign", description: e?.data?.message || e.message, variant: "destructive" });
    } finally { setConfirming(false); }
  };

  const handleCancel = async () => {
    if (!window.confirm("Cancel this campaign? Recipients who haven't been emailed yet will never receive it.")) return;
    try {
      await campaignsApi.cancelCampaign(campaign.id);
      toast({ title: "Campaign cancelled" });
      onChanged();
    } catch (e) { toast({ title: "Couldn't cancel campaign", description: e?.data?.message || e.message, variant: "destructive" }); }
  };

  return (
    <div className="mt-4 space-y-6 max-w-xl">
      <Card>
        <CardContent className="p-4 space-y-3">
          <SectionTitle>Send a test email</SectionTitle>
          <HelperText>Sends the real, fully rendered campaign email to the addresses below — never counted as a customer send.</HelperText>
          <input value={testEmails} onChange={(e) => setTestEmails(e.target.value)} className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm" />
          <Button variant="outline" onClick={handleTestSend} disabled={sendingTest}>{sendingTest ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Send Test Email"}</Button>
          {testResults && (
            <ul className="text-xs space-y-1">
              {testResults.map((r, i) => <li key={i} className={r.ok ? "text-emerald-700" : "text-red-600"}>{r.to}: {r.ok ? "sent" : r.error}</li>)}
            </ul>
          )}
        </CardContent>
      </Card>

      {(campaign.status === "scheduled" || campaign.status === "sending") && (
        <Card><CardContent className="p-4 flex items-center justify-between">
          <div>
            <div className="text-sm font-semibold text-slate-800">{campaign.status === "scheduled" ? `Scheduled for ${new Date(campaign.scheduled_at).toLocaleString()}` : "Currently sending…"}</div>
            <div className="text-xs text-slate-500">Approved by {campaign.approved_by}</div>
          </div>
          <Button variant="destructive" onClick={handleCancel}><Ban className="w-3.5 h-3.5" /> Cancel Campaign</Button>
        </CardContent></Card>
      )}

      {editable && (
        <Card>
          <CardContent className="p-4 space-y-4">
            <SectionTitle>Send or schedule</SectionTitle>
            <Alert variant="warning" title={`This will send to ${counts.will_send ?? 0} recipients`}>
              Review the Content and Recipients tabs before confirming — sending cannot be undone once it starts.
            </Alert>
            <div className="flex flex-wrap gap-3">
              <Button onClick={() => setConfirmAction("send_now")} disabled={!counts.will_send}><Send className="w-3.5 h-3.5" /> Send Now</Button>
            </div>
            <div className="flex items-end gap-2">
              <div>
                <label className="text-xs font-semibold text-slate-500">Schedule date (Pacific Time)</label>
                <input type="date" value={scheduleDate} onChange={(e) => setScheduleDate(e.target.value)} className="mt-1 block px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm" />
              </div>
              <div>
                <label className="text-xs font-semibold text-slate-500">Time (Pacific)</label>
                <input type="time" value={scheduleTime} onChange={(e) => setScheduleTime(e.target.value)} className="mt-1 block px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm" />
              </div>
              <Button variant="outline" onClick={() => setConfirmAction("schedule")} disabled={!counts.will_send || !scheduleDate}><Clock className="w-3.5 h-3.5" /> Schedule</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {confirmAction && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setConfirmAction(null)}>
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-5" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-sm font-bold text-slate-900 mb-3">Confirm {confirmAction === "schedule" ? "schedule" : "send"}</h2>
            <div className="text-sm space-y-1 mb-4">
              <div><span className="text-slate-500">Subject:</span> <span className="font-semibold">{campaign.subject}</span></div>
              <div><span className="text-slate-500">Recipients:</span> <span className="font-semibold">{counts.will_send ?? 0}</span></div>
              <div><span className="text-slate-500">When:</span> <span className="font-semibold">{confirmAction === "schedule" ? `${scheduleDate} ${scheduleTime} Pacific Time` : "Immediately"}</span></div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setConfirmAction(null)}>Cancel</Button>
              <Button onClick={handleConfirm} disabled={confirming}>{confirming ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : `Yes, ${confirmAction === "schedule" ? "schedule it" : `send to ${counts.will_send ?? 0} recipients`}`}</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function EmailCampaignDetail() {
  const { id } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [campaign, setCampaign] = useState(null);
  const [filterOptions, setFilterOptions] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState("Content");

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const [campaignRes, optionsRes] = await Promise.all([campaignsApi.getCampaign(id), campaignsApi.getFilterOptions()]);
      setCampaign(campaignRes.campaign);
      setFilterOptions(optionsRes);
    } catch (e) {
      setError(e?.data?.message || e.message || "Failed to load campaign.");
    } finally { setLoading(false); }
  }, [id]);

  useEffect(() => { if (user?.is_campaign_manager) load(); }, [user, load]);

  if (user && !user.is_campaign_manager) {
    return <div className="max-w-2xl mx-auto px-6 py-16 text-center"><PageTitle>Email Campaigns</PageTitle><p className="text-slate-500 mt-2">This page is available to designated campaign managers only.</p></div>;
  }
  if (loading) return <div className="flex justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-slate-400" /></div>;
  if (error || !campaign) return <div className="max-w-2xl mx-auto px-6 py-16 text-center text-red-600 text-sm">{error || "Campaign not found."}</div>;

  const editable = campaign.status === "draft" || campaign.status === "scheduled";

  return (
    <div className="min-h-full bg-background" style={{ paddingTop: "max(env(safe-area-inset-top), 1.5rem)" }}>
      <div className="max-w-[1200px] mx-auto px-6 py-8 space-y-4">
        <button onClick={() => navigate("/email-campaigns")} className="flex items-center gap-1 text-xs font-semibold text-slate-500 hover:text-slate-700"><ArrowLeft className="w-3.5 h-3.5" /> All Campaigns</button>
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-3">
            <PageTitle>{campaign.name}</PageTitle>
            <StatusPill status={campaign.status} />
          </div>
        </div>
        <TabBar active={tab} onChange={setTab} />
        {tab === "Content" && <ContentTab campaign={campaign} editable={editable} onSaved={load} />}
        {tab === "Recipients" && <RecipientsTab campaign={campaign} filterOptions={filterOptions} editable={editable} onChanged={load} />}
        {tab === "Send & Report" && <SendTab campaign={campaign} counts={campaign.counts || {}} editable={editable} onChanged={load} />}
      </div>
    </div>
  );
}
