import { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "@/lib/AuthContext";
import { useToast } from "@/components/ui/use-toast";
import { Plus, Loader2, Copy, Trash2, Mail, FileText } from "lucide-react";
import { Card, CardContent } from "@/components/DesignSystem/Card";
import { PageTitle, SectionTitle, HelperText } from "@/components/DesignSystem/SectionHeader";
import { PageHeader } from "@/components/DesignSystem/PageHeader";
import { Button } from "@/components/DesignSystem/Button";
import { StatusBadge } from "@/components/DesignSystem/Badge";
import * as campaignsApi from "@/api/railway/emailCampaigns";

/**
 * EmailCampaigns — the Email Campaigns oversight page (December 2026).
 * Campaign-manager-only (currentUser?.is_campaign_manager from GET /me —
 * the server's lib/rbac.js#requireCampaignManager is the real boundary;
 * this page simply never renders for anyone else, same pattern as
 * PlatformCompanies.jsx's own client-side gate).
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

function NewCampaignModal({ templates, onClose, onCreate, creating }) {
  const [name, setName] = useState("");
  const [sourceTemplateId, setSourceTemplateId] = useState("");

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-slate-100"><h2 className="text-sm font-bold text-slate-900">New Campaign</h2></div>
        <div className="px-5 py-4 space-y-3">
          <div>
            <label className="text-xs font-semibold text-slate-500">Campaign name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. 2026 Holiday Greeting"
              className="mt-1 w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm" />
          </div>
          <div>
            <label className="text-xs font-semibold text-slate-500">Start from a template (optional)</label>
            <select value={sourceTemplateId} onChange={(e) => setSourceTemplateId(e.target.value)}
              className="mt-1 w-full px-2.5 py-1.5 border border-slate-200 rounded-lg text-sm">
              <option value="">Blank campaign</option>
              {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </div>
        </div>
        <div className="px-5 py-3 border-t border-slate-100 flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={!name.trim() || creating} onClick={() => onCreate({ name: name.trim(), sourceTemplateId: sourceTemplateId || null })}>
            {creating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Create"}
          </Button>
        </div>
      </div>
    </div>
  );
}

export default function EmailCampaigns() {
  const { user } = useAuth();
  const { toast } = useToast();
  const navigate = useNavigate();
  const [campaigns, setCampaigns] = useState(null);
  const [templates, setTemplates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [showNewModal, setShowNewModal] = useState(false);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const [campaignsRes, templatesRes] = await Promise.all([campaignsApi.listCampaigns(), campaignsApi.listTemplates()]);
      setCampaigns(campaignsRes.campaigns || []);
      setTemplates(templatesRes.templates || []);
    } catch (e) {
      setError(e?.data?.message || e.message || "Failed to load campaigns.");
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { if (user?.is_campaign_manager) load(); }, [user, load]);

  const EMAIL_CAMPAIGNS_CRUMBS = [{ label: "Marketing", to: "/marketing" }, { label: "Email Campaigns" }];

  if (user && !user.is_campaign_manager) {
    return (
      <div className="min-h-full bg-background">
        <PageHeader backTo="/marketing" crumbs={EMAIL_CAMPAIGNS_CRUMBS} />
        <div className="max-w-2xl mx-auto px-6 py-16 text-center">
          <PageTitle>Email Campaigns</PageTitle>
          <p className="text-slate-500 mt-2">This page is available to designated campaign managers only.</p>
        </div>
      </div>
    );
  }

  const handleCreate = async ({ name, sourceTemplateId }) => {
    setCreating(true);
    try {
      const tpl = sourceTemplateId ? templates.find((t) => t.id === sourceTemplateId) : null;
      const res = await campaignsApi.createCampaign({
        name,
        subject: tpl ? tpl.subject : "New Campaign",
        bodyHtml: tpl ? tpl.body_html : "<p>Write your campaign content here.</p>",
        bodyText: tpl ? tpl.body_text : "Write your campaign content here.",
        preheader: tpl ? tpl.preheader : null,
        sourceTemplateId: sourceTemplateId || null,
        recipientFilter: { mode: "filter", scope: "sold_customers" },
      });
      navigate(`/email-campaigns/${res.campaign.id}`);
    } catch (e) {
      toast({ title: "Couldn't create campaign", description: e?.data?.message || e.message, variant: "destructive" });
    } finally { setCreating(false); setShowNewModal(false); }
  };

  const handleDuplicate = async (id) => {
    try {
      const res = await campaignsApi.duplicateCampaign(id, {});
      navigate(`/email-campaigns/${res.campaign.id}`);
    } catch (e) { toast({ title: "Couldn't duplicate campaign", description: e?.data?.message || e.message, variant: "destructive" }); }
  };

  const handleDelete = async (id) => {
    if (!window.confirm("Delete this draft campaign? This cannot be undone.")) return;
    try {
      await campaignsApi.deleteCampaign(id);
      load();
    } catch (e) { toast({ title: "Couldn't delete campaign", description: e?.data?.message || e.message, variant: "destructive" }); }
  };

  return (
    <div className="min-h-full bg-background">
      <PageHeader
        backTo="/marketing"
        crumbs={EMAIL_CAMPAIGNS_CRUMBS}
        title="Email Campaigns"
        subtitle="Create, schedule, and track bulk email campaigns to customers and leads."
        actions={<Button onClick={() => setShowNewModal(true)}><Plus className="w-4 h-4" /> New Campaign</Button>}
      />
      <div className="max-w-[1100px] mx-auto px-6 py-8 space-y-6">
        {error && <Card><CardContent className="p-4 text-sm text-red-600">{error}</CardContent></Card>}

        {loading ? (
          <div className="flex justify-center py-16"><Loader2 className="w-6 h-6 animate-spin text-slate-400" /></div>
        ) : (
          <Card>
            <CardContent className="p-0">
              {!campaigns || campaigns.length === 0 ? (
                <div className="p-10 text-center">
                  <Mail className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                  <p className="text-sm text-slate-500">No campaigns yet. Click "New Campaign" to create one.</p>
                </div>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-slate-100 text-left text-xs font-semibold text-slate-400 uppercase">
                      <th className="px-4 py-3">Name</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3">Recipients</th>
                      <th className="px-4 py-3">Sent / Failed</th>
                      <th className="px-4 py-3">Created</th>
                      <th className="px-4 py-3"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {campaigns.map((c) => (
                      <tr key={c.id} className="border-b border-slate-50 hover:bg-slate-50 cursor-pointer" onClick={() => navigate(`/email-campaigns/${c.id}`)}>
                        <td className="px-4 py-3 font-semibold text-slate-800">{c.name}</td>
                        <td className="px-4 py-3"><StatusPill status={c.status} /></td>
                        <td className="px-4 py-3 text-slate-600">{c.counts?.will_send ?? 0}</td>
                        <td className="px-4 py-3 text-slate-600">{c.counts?.sent ?? 0} / {c.counts?.failed ?? 0}</td>
                        <td className="px-4 py-3 text-slate-500">{new Date(c.created_at).toLocaleDateString()}</td>
                        <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                          <div className="flex items-center gap-1 justify-end">
                            <button title="Duplicate" onClick={() => handleDuplicate(c.id)} className="p-1.5 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700">
                              <Copy className="w-3.5 h-3.5" />
                            </button>
                            {c.status === "draft" && (
                              <button title="Delete" onClick={() => handleDelete(c.id)} className="p-1.5 rounded hover:bg-red-50 text-slate-400 hover:text-red-600">
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </CardContent>
          </Card>
        )}

        <div>
          <SectionTitle>Reusable Templates</SectionTitle>
          <HelperText>Templates can be reused as a starting point for a new campaign — the holiday greeting, birthday message, and any future announcement are saved here.</HelperText>
          <Card className="mt-2">
            <CardContent className="p-0">
              {templates.length === 0 ? (
                <div className="p-6 text-center text-sm text-slate-500"><FileText className="w-6 h-6 text-slate-300 mx-auto mb-1" />No templates saved yet.</div>
              ) : (
                <ul className="divide-y divide-slate-50">
                  {templates.map((t) => (
                    <li key={t.id} className="px-4 py-3 flex items-center justify-between">
                      <div>
                        <div className="text-sm font-semibold text-slate-800">{t.name}</div>
                        <div className="text-xs text-slate-400">{t.category || "uncategorized"} &middot; {t.subject}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {showNewModal && (
        <NewCampaignModal templates={templates} creating={creating} onClose={() => setShowNewModal(false)} onCreate={handleCreate} />
      )}
    </div>
  );
}
