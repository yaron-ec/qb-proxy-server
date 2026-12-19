/**
 * SignNowPanel — Full template-copy contract workflow for Lead Detail.
 *
 * PRIMARY: Select a SignNow template → create a customer-specific COPY
 * → send for e-signature → track status → download signed PDF.
 *
 * SECONDARY (collapsible): Upload a PDF for signing.
 *
 * The original SignNow template is NEVER modified — only copied.
 * Document naming: "[Customer Name] - [Template Name]"
 */
import { useState, useEffect, useCallback, useRef } from "react";
import { signnow as railwaySignnow } from "@/api/railway";
import * as railwaySettings from "@/api/railway/settings";
import { uploadFileToStorage } from "@/lib/fileUpload";
import { useToast } from "@/components/ui/use-toast";
import {
  FileSignature, RefreshCw, Upload, Download, Trash2, ExternalLink,
  AlertCircle, CheckCircle2, Clock, ChevronDown, ChevronUp, Loader2,
  Send, FileText
} from "lucide-react";

export default function SignNowPanel({ lead, onLeadUpdate, deal }) {
  const [documents, setDocuments] = useState([]);
  const [templates, setTemplates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  const [error, setError] = useState(null);
  const [templateError, setTemplateError] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [showUpload, setShowUpload] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(null);
  const [sendingDocId, setSendingDocId] = useState(null);
  const [openingDocId, setOpeningDocId] = useState(null);
  const [reverifyingDocId, setReverifyingDocId] = useState(null);
  const { toast } = useToast();
  const refreshTimer = useRef(null);

  // Notice of Completion — a dedicated, permanent shortcut over the exact
  // same template-copy/prepare/send/track infrastructure above. The admin-
  // configured template id lives in the generic `signnow_template_config`
  // setting (Settings → SignNow), the same key ec_hic_id/waiver_id already
  // use — never a second config surface. nocConfig stays null (the button
  // never renders its "Create" action) until that's actually configured.
  const [nocConfig, setNocConfig] = useState(null);
  const [nocConfigLoading, setNocConfigLoading] = useState(true);
  const [showNocForm, setShowNocForm] = useState(false);
  const [nocCompletionDate, setNocCompletionDate] = useState("");
  // Job Description: genuinely CRM-sourced (deals.description) when a deal
  // already has one — pre-filled from it below — but editable here too,
  // since no other screen in this CRM currently writes that column (see
  // lib/signnowFieldMapping.js's job_description CRM_SOURCE header).
  const [nocJobDescription, setNocJobDescription] = useState("");
  const [creatingNoc, setCreatingNoc] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await railwaySettings.get('signnow_template_config');
        if (!cancelled && res?.value?.noc_id) {
          setNocConfig({ id: res.value.noc_id, name: res.value.noc_name || 'Notice of Completion' });
        }
      } catch {
        // Not configured yet, or this role can't read settings (same
        // admin/manager scope /prepare itself already requires) — leave
        // nocConfig null, which renders the "not configured" hint below.
      } finally {
        if (!cancelled) setNocConfigLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const loadDocuments = useCallback(async () => {
    if (!lead?.id) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await railwaySignnow.listDocuments(lead.id);
      setDocuments(data.documents || []);
    } catch (e) {
      if (e.status === 404 || e.message === 'not_found') {
        setDocuments([]);
      } else if (e.message?.includes('not_configured') || e.message?.includes('SIGNNOW')) {
        setError('SignNow credentials not configured. Set SIGNNOW_API_KEY on Railway or connect via Settings → SignNow.');
      } else {
        setError(e.message || 'Failed to load documents');
      }
    } finally {
      setLoading(false);
    }
  }, [lead?.id]);

  const loadTemplates = useCallback(async () => {
    setLoadingTemplates(true);
    setTemplateError(null);
    try {
      const data = await railwaySignnow.listTemplates();
      if (data?.templates) {
        setTemplates(data.templates);
      } else {
        setTemplateError(data?.error || 'Failed to load templates');
      }
    } catch (e) {
      if (e.message?.includes('not_configured') || e.message?.includes('SIGNNOW')) {
        setTemplateError('SignNow not configured. Connect via Settings → SignNow first.');
      } else {
        setTemplateError(e.message || 'Failed to fetch templates');
      }
    } finally {
      setLoadingTemplates(false);
    }
  }, []);

  useEffect(() => {
    loadDocuments();
    loadTemplates();
  }, [loadDocuments, loadTemplates]);

  // Auto-refresh document statuses every 30s
  useEffect(() => {
    if (refreshTimer.current) clearInterval(refreshTimer.current);
    refreshTimer.current = setInterval(async () => {
      if (documents.length > 0) {
        for (const doc of documents) {
          if (doc.status === 'pending' || doc.status === 'sent' || doc.status === 'viewed') {
            try {
              await railwaySignnow.getDocumentStatus(doc.document_id);
            } catch (e) { /* ignore */ }
          }
        }
        await loadDocuments();
      }
    }, 30000);
    return () => { if (refreshTimer.current) clearInterval(refreshTimer.current); };
  }, [documents.length, loadDocuments]);

  const handlePrepareFromTemplate = async () => {
    if (!selectedTemplateId) {
      toast({ title: 'Select a template first', variant: 'destructive', duration: 3000 });
      return;
    }
    if (!lead?.id) return;

    setPreparing(true);
    try {
      const template = templates.find(t => t.id === selectedTemplateId);
      const customerName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim();

      // NEVER auto-send: prepare only. The user reviews the draft (e.g. via
      // "Open in SignNow" to complete any remaining fields) and explicitly
      // clicks "Send for Signature" below when ready — automation removes
      // duplicate data entry, not the user's final control over sending.
      const result = await railwaySignnow.prepareFromTemplate(lead.id, {
        template_id: selectedTemplateId,
        template_name: template?.name || 'Contract',
        deal_id: deal?.id || undefined,
        send_invite: false,
      });

      // apiCall throws on any non-2xx response (see api/railway/client.js
      // #parse), so a 409 (duplicate) or 422 (missing_required_fields) never
      // reaches here as a resolved `result` — only a real 2xx success does.
      const prefillNote = result.prefilled_fields > 0 ? ` ${result.prefilled_fields} field(s) auto-filled from CRM data.` : '';
      toast({
        title: 'Contract prepared',
        description: `\"${result.document?.document_name || customerName}\" created.${prefillNote} Review it, then click Send for Signature when ready.`,
        duration: 5000,
      });

      setSelectedTemplateId("");
      await loadDocuments();
    } catch (e) {
      // apiCall's #parse attaches the parsed error body as e.data (see
      // api/railway/client.js) — use its structured `error`/`message` when
      // available instead of the generic Error#message (which would just
      // be the raw error code, e.g. "duplicate").
      if (e.data?.error === 'duplicate') {
        toast({
          title: 'Contract already exists',
          description: 'A pending contract from this template already exists for this lead.',
          variant: 'destructive',
          duration: 5000,
        });
      } else if (e.data?.error === 'missing_required_fields') {
        // CRM STABILITY PHASE completion pass: the CRM identifies exactly
        // what's missing BEFORE a malformed contract is ever created — the
        // user never finds this out only after opening SignNow.
        toast({
          title: 'Cannot prepare contract',
          description: e.data.message,
          variant: 'destructive',
          duration: 8000,
        });
      } else {
        toast({
          title: 'Failed to create contract',
          description: e.data?.message || e.message || 'SignNow template error',
          variant: 'destructive',
          duration: 5000,
        });
      }
    } finally {
      setPreparing(false);
    }
  };

  const handleCreateNoc = async () => {
    if (!nocConfig?.id || !lead?.id) return;

    setCreatingNoc(true);
    try {
      // field_overrides carries ONLY the one value genuinely not already in
      // the CRM (the rep-entered completion date) — every other field on
      // the NOC comes straight from existing lead/deal/company data via
      // lib/signnowFieldMapping.js's CRM_SOURCES, exactly like every other
      // template. NEVER auto-sends (send_invite: false) — the rep reviews
      // the prepared draft and explicitly clicks "Send for Signature"
      // below, same as every other document in this list.
      const result = await railwaySignnow.prepareFromTemplate(lead.id, {
        template_id: nocConfig.id,
        template_name: nocConfig.name,
        deal_id: deal?.id || undefined,
        send_invite: false,
        field_overrides: { completion_date: nocCompletionDate, job_description: nocJobDescription },
      });

      const prefillNote = result.prefilled_fields > 0 ? ` ${result.prefilled_fields} field(s) auto-filled from CRM data.` : '';
      toast({
        title: 'Notice of Completion prepared',
        description: `"${result.document?.document_name || 'Notice of Completion'}" created.${prefillNote} Review it, then click Send for Signature when ready.`,
        duration: 5000,
      });
      setShowNocForm(false);
      await loadDocuments();
    } catch (e) {
      // The SAME /prepare idempotency guard every template already has
      // (one non-terminal document per lead+template) covers the NOC
      // template too — no second duplicate-prevention mechanism needed.
      if (e.data?.error === 'duplicate') {
        toast({
          title: 'Notice of Completion already exists',
          description: 'A pending Notice of Completion already exists for this lead — review it in the list below.',
          variant: 'destructive',
          duration: 5000,
        });
        setShowNocForm(false);
      } else if (e.data?.error === 'missing_required_fields' || e.data?.error === 'missing_customer_email') {
        toast({
          title: 'Cannot prepare Notice of Completion',
          description: e.data.message,
          variant: 'destructive',
          duration: 8000,
        });
      } else {
        toast({
          title: 'Failed to create Notice of Completion',
          description: e.data?.message || e.message || 'SignNow template error',
          variant: 'destructive',
          duration: 5000,
        });
      }
    } finally {
      setCreatingNoc(false);
    }
  };

  const handleUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const uploadRes = await uploadFileToStorage(file);
      const fileUrl = uploadRes?.url;
      if (!fileUrl) throw new Error('File upload failed');

      const signers = lead.email ? [{ email: lead.email, name: `${lead.first_name} ${lead.last_name}`, role: 'Signer 1' }] : [];
      await railwaySignnow.uploadDocument(lead.id, {
        file_url: fileUrl,
        document_name: file.name,
        signers,
      });

      toast({ title: 'Document uploaded', description: 'PDF uploaded. Click Send for Signature when ready.', duration: 4000 });
      await loadDocuments();
      setShowUpload(false);
    } catch (e) {
      toast({ title: 'Upload failed', description: e.message, variant: 'destructive', duration: 5000 });
    } finally {
      setUploading(false);
      event.target.value = '';
    }
  };

  const handleDelete = async (docId) => {
    if (!confirm('Delete this document record?')) return;
    try {
      await railwaySignnow.deleteDocument(docId);
      toast({ title: 'Document deleted', duration: 2000 });
      await loadDocuments();
    } catch (e) {
      toast({ title: 'Delete failed', description: e.message, variant: 'destructive' });
    }
  };

  const handleSendDocument = async (docId) => {
    setSendingDocId(docId);
    try {
      await railwaySignnow.sendDocument(docId);
      toast({ title: 'Sent for signature', duration: 3000 });
      await loadDocuments();
    } catch (e) {
      if (e.data?.error === 'unverified_fields_present') {
        toast({
          title: 'Blocked — may contain another record\'s data',
          description: e.data.message,
          variant: 'destructive',
          duration: 9000,
        });
      } else {
        toast({ title: 'Failed to send', description: e.data?.message || e.message, variant: 'destructive', duration: 5000 });
      }
      await loadDocuments();
    } finally {
      setSendingDocId(null);
    }
  };

  const handleReverify = async (docId) => {
    setReverifyingDocId(docId);
    try {
      const { document: doc } = await railwaySignnow.reverifyDocument(docId);
      if (doc.status === 'needs_review') {
        toast({
          title: 'Still needs review',
          description: `${doc.unverified_fields?.length || 0} field(s) still look like they may hold another record's data. Fix them in SignNow, then re-verify again.`,
          variant: 'destructive',
          duration: 7000,
        });
      } else {
        toast({ title: 'Verified — ready to send', duration: 3000 });
      }
      await loadDocuments();
    } catch (e) {
      toast({ title: 'Re-verify failed', description: e.data?.message || e.message, variant: 'destructive', duration: 5000 });
    } finally {
      setReverifyingDocId(null);
    }
  };

  const handleRefreshStatus = async (docId) => {
    try {
      await railwaySignnow.getDocumentStatus(docId);
      await loadDocuments();
      toast({ title: 'Status refreshed', duration: 2000 });
    } catch (e) {
      toast({ title: 'Refresh failed', description: e.message, variant: 'destructive' });
    }
  };

  // Production defect fixed: this used to be a plain <a href> straight to a
  // hardcoded `https://app.signnow.com/document/{docId}` — which 404s for
  // ANY document created under non-production (Eval/Sandbox) SignNow
  // credentials, since that's a completely separate account/environment
  // from the production web app. The backend now verifies the document
  // actually exists via a real SignNow API call (using THIS account's own
  // credentials) before ever handing back a URL, and uses SignNow's
  // official embedded-editor link for a not-yet-sent document — no
  // separate SignNow browser login required, and no stale/wrong-host 404s.
  const handleOpenInSignNow = async (docId) => {
    setOpeningDocId(docId);
    try {
      const { url } = await railwaySignnow.getOpenLink(docId);
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e) {
      toast({
        title: 'Could not open this document',
        description: e.data?.message || e.message || 'SignNow could not verify this document.',
        variant: 'destructive',
        duration: 7000,
      });
    } finally {
      setOpeningDocId(null);
    }
  };

  const handleDownloadPdf = async (docId) => {
    setDownloadingPdf(docId);
    try {
      const blob = await railwaySignnow.downloadSignedPdf(docId);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Signed_Contract_${docId.slice(0, 8)}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      toast({ title: 'PDF downloaded', duration: 2000 });
    } catch (e) {
      toast({ title: 'Download failed', description: e.message, variant: 'destructive' });
    } finally {
      setDownloadingPdf(null);
    }
  };

  const statusConfig = {
    pending: { color: 'text-slate-500', bg: 'bg-slate-50', icon: Clock, label: 'Pending' },
    sent: { color: 'text-blue-600', bg: 'bg-blue-50', icon: Send, label: 'Sent' },
    viewed: { color: 'text-blue-600', bg: 'bg-blue-50', icon: ExternalLink, label: 'Viewed' },
    signed: { color: 'text-amber-600', bg: 'bg-amber-50', icon: FileSignature, label: 'Signed' },
    completed: { color: 'text-emerald-600', bg: 'bg-emerald-50', icon: CheckCircle2, label: 'Completed' },
    voided: { color: 'text-red-500', bg: 'bg-red-50', icon: AlertCircle, label: 'Voided' },
    error: { color: 'text-red-500', bg: 'bg-red-50', icon: AlertCircle, label: 'Error' },
    needs_review: { color: 'text-red-600', bg: 'bg-red-50', icon: AlertCircle, label: 'Needs Review' },
  };

  if (loading) {
    return (
      <div className="p-4 flex items-center justify-center">
        <RefreshCw className="w-4 h-4 text-slate-400 animate-spin" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="p-4">
        <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          <AlertCircle className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
          <div>
            <p className="text-xs font-semibold text-amber-700">SignNow Not Configured</p>
            <p className="text-[11px] text-amber-600 mt-0.5">{error}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Notice of Completion — permanent, dedicated shortcut (admin/manager
          configures the real template once in Settings → SignNow; every
          other field auto-populates from CRM data, same as any template). */}
      {!nocConfigLoading && (
        <div className="bg-slate-900 border border-amber-500/40 rounded-lg p-3 space-y-2.5">
          <div className="flex items-center gap-1.5">
            <FileSignature className="w-3.5 h-3.5 text-amber-400" />
            <p className="text-xs font-bold text-amber-400">Notice of Completion</p>
          </div>

          {!nocConfig ? (
            <p className="text-[11px] text-slate-300">
              Notice of Completion template not configured yet. An admin can set it in Settings → SignNow.
            </p>
          ) : !showNocForm ? (
            <button
              onClick={() => {
                setNocCompletionDate(new Date().toISOString().slice(0, 10));
                setNocJobDescription(deal?.description || "");
                setShowNocForm(true);
              }}
              disabled={!lead?.email}
              className="w-full flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold text-slate-900 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 rounded-lg transition-colors"
            >
              <FileSignature className="w-3.5 h-3.5" /> Create Notice of Completion
            </button>
          ) : (
            <>
              <label className="block text-[11px] font-semibold text-slate-300">Project Completion Date</label>
              <input
                type="date"
                value={nocCompletionDate}
                onChange={e => setNocCompletionDate(e.target.value)}
                className="w-full border border-slate-600 rounded-lg px-2.5 py-2 text-xs font-medium text-slate-900 bg-white focus:outline-none focus:border-amber-400"
              />
              <label className="block text-[11px] font-semibold text-slate-300">Job / Scope of Work Description</label>
              <textarea
                value={nocJobDescription}
                onChange={e => setNocJobDescription(e.target.value)}
                placeholder="Describe the completed work..."
                rows={2}
                className="w-full border border-slate-600 rounded-lg px-2.5 py-2 text-xs font-medium text-slate-900 bg-white focus:outline-none focus:border-amber-400 resize-none"
              />
              {!lead?.email && (
                <p className="text-[10px] text-amber-400 font-semibold">
                  ⚠ No email on this lead — add an email before preparing
                </p>
              )}
              <div className="flex gap-2">
                <button
                  onClick={handleCreateNoc}
                  disabled={creatingNoc || !lead?.email || !nocCompletionDate}
                  className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold text-slate-900 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 rounded-lg transition-colors"
                >
                  {creatingNoc ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileSignature className="w-3.5 h-3.5" />}
                  {creatingNoc ? 'Creating...' : 'Create'}
                </button>
                <button
                  onClick={() => setShowNocForm(false)}
                  disabled={creatingNoc}
                  className="px-3 py-2 text-xs font-semibold text-slate-300 hover:text-white rounded-lg transition-colors"
                >
                  Cancel
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* PRIMARY: Template Selection */}
      <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-2.5">
        <div className="flex items-center gap-1.5">
          <FileText className="w-3.5 h-3.5 text-amber-600" />
          <p className="text-xs font-bold text-amber-800">Create Contract from Template</p>
        </div>

        {templateError ? (
          <div className="flex items-start gap-1.5">
            <AlertCircle className="w-3 h-3 text-red-500 flex-shrink-0 mt-0.5" />
            <p className="text-[11px] text-red-600">{templateError}</p>
          </div>
        ) : loadingTemplates ? (
          <div className="flex items-center gap-1.5 text-xs text-slate-400">
            <Loader2 className="w-3 h-3 animate-spin" /> Loading templates...
          </div>
        ) : templates.length === 0 ? (
          <p className="text-[11px] text-slate-500">
            No templates found in your SignNow account. Create templates in SignNow first.
          </p>
        ) : (
          <>
            <select
              value={selectedTemplateId}
              onChange={e => setSelectedTemplateId(e.target.value)}
              className="w-full border border-amber-200 rounded-lg px-2.5 py-2 text-xs font-medium text-slate-700 bg-white focus:outline-none focus:border-amber-500"
            >
              <option value="">— Select a template —</option>
              {templates.map(t => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>

            {selectedTemplateId && lead?.email && (
              <p className="text-[10px] text-slate-500">
                Signer will be: <span className="font-semibold">{lead.email}</span> — you'll review and send it yourself below.
              </p>
            )}
            {selectedTemplateId && !lead?.email && (
              <p className="text-[10px] text-amber-600 font-semibold">
                ⚠ No email on this lead — add an email before preparing
              </p>
            )}

            <button
              onClick={handlePrepareFromTemplate}
              disabled={!selectedTemplateId || preparing || !lead?.email}
              className="w-full flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 rounded-lg transition-colors"
            >
              {preparing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />}
              {preparing ? 'Preparing...' : 'Prepare Contract'}
            </button>
          </>
        )}
      </div>

      {/* SECONDARY: Upload PDF (collapsible, not primary) */}
      <div className="border border-slate-200 rounded-lg">
        <button
          onClick={() => setShowUpload(!showUpload)}
          className="w-full flex items-center justify-between px-3 py-2 text-xs font-semibold text-slate-500 hover:bg-slate-50 transition-colors rounded-lg"
        >
          <span className="flex items-center gap-1.5">
            <Upload className="w-3 h-3" /> Upload PDF (optional)
          </span>
          {showUpload ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
        </button>
        {showUpload && (
          <div className="px-3 pb-3">
            <label className="flex items-center justify-center gap-2 w-full px-3 py-2 text-xs font-semibold text-slate-600 bg-slate-50 hover:bg-slate-100 border border-slate-200 disabled:opacity-50 rounded-lg transition-colors cursor-pointer">
              <Upload className="w-3.5 h-3.5" />
              {uploading ? 'Uploading...' : 'Choose PDF'}
              <input type="file" accept=".pdf" onChange={handleUpload} disabled={uploading} className="hidden" />
            </label>
          </div>
        )}
      </div>

      {/* Documents List */}
      {documents.length === 0 ? (
        <div className="text-center py-4">
          <FileSignature className="w-6 h-6 text-slate-200 mx-auto mb-1.5" />
          <p className="text-xs text-slate-400">No contracts yet</p>
          <p className="text-[10px] text-slate-400 mt-0.5">Select a template above to create a contract</p>
        </div>
      ) : (
        <div className="space-y-2">
          {documents.map((doc) => {
            const cfg = statusConfig[doc.status] || statusConfig.pending;
            const StatusIcon = cfg.icon;
            return (
              <div key={doc.id} className={`border rounded-lg px-3 py-2.5 ${cfg.bg}`}>
                <div className="flex items-start justify-between gap-2 mb-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold text-slate-800 truncate">{doc.document_name || 'Untitled'}</p>
                    <div className="flex items-center gap-1.5 mt-0.5">
                      <StatusIcon className={`w-3 h-3 ${cfg.color}`} />
                      <span className={`text-[10px] font-semibold ${cfg.color} uppercase tracking-wide`}>{cfg.label || doc.status}</span>
                    </div>
                  </div>
                </div>

                {/* Signers */}
                {doc.signers && doc.signers.length > 0 && (
                  <div className="mb-1.5">
                    {doc.signers.map((s, i) => (
                      <p key={i} className="text-[10px] text-slate-500 truncate">→ {s.email}</p>
                    ))}
                  </div>
                )}

                {/* Identity-safety warning — November 2026 incident fix: a
                    document copied from a template that was itself made
                    from an already-filled document can carry a PRIOR
                    customer's name/address/etc. as stale default content.
                    This is never auto-resolved — an admin must open the
                    document, fix/clear the flagged fields, then re-verify. */}
                {doc.unverified_fields && doc.unverified_fields.length > 0 && (
                  <div className="mb-1.5 bg-red-100 border border-red-300 rounded-lg px-2.5 py-2">
                    <p className="text-[11px] font-bold text-red-700 flex items-center gap-1">
                      <AlertCircle className="w-3 h-3" /> May contain another record's data — cannot be sent
                    </p>
                    <ul className="mt-1 space-y-0.5">
                      {doc.unverified_fields.map((risk, i) => (
                        <li key={i} className="text-[10px] text-red-600">
                          • "{risk.field_name}": currently shows "{risk.current}"
                          {risk.expected ? ` (expected "${risk.expected}")` : ' (no CRM mapping for this field)'}
                        </li>
                      ))}
                    </ul>
                    <p className="text-[10px] text-red-600 mt-1">
                      Open in SignNow, fix or clear these fields, then click Re-verify.
                    </p>
                    <button
                      onClick={() => handleReverify(doc.document_id)}
                      disabled={reverifyingDocId === doc.document_id}
                      className="mt-1.5 text-[10px] text-red-700 hover:text-red-800 font-bold flex items-center gap-1 disabled:opacity-50"
                    >
                      {reverifyingDocId === doc.document_id ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                      Re-verify
                    </button>
                  </div>
                )}

                {/* Actions */}
                <div className="flex items-center gap-2 mt-1.5">
                  {doc.status === 'pending' && (
                    <button
                      onClick={() => handleSendDocument(doc.document_id)}
                      disabled={sendingDocId === doc.document_id}
                      className="text-[10px] text-amber-700 hover:text-amber-800 font-bold flex items-center gap-1 disabled:opacity-50"
                    >
                      {sendingDocId === doc.document_id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />}
                      Send for Signature
                    </button>
                  )}
                  <button
                    onClick={() => handleRefreshStatus(doc.document_id)}
                    className="text-[10px] text-slate-500 hover:text-amber-600 font-semibold flex items-center gap-1"
                  >
                    <RefreshCw className="w-3 h-3" /> Refresh
                  </button>
                  <button
                    onClick={() => handleOpenInSignNow(doc.document_id)}
                    disabled={openingDocId === doc.document_id}
                    className="text-[10px] text-blue-600 hover:text-blue-700 font-semibold flex items-center gap-1 disabled:opacity-50"
                  >
                    {openingDocId === doc.document_id ? <Loader2 className="w-3 h-3 animate-spin" /> : <ExternalLink className="w-3 h-3" />}
                    Open in SignNow
                  </button>
                  {(doc.status === 'signed' || doc.status === 'completed') && (
                    <button
                      onClick={() => handleDownloadPdf(doc.document_id)}
                      disabled={downloadingPdf === doc.document_id}
                      className="text-[10px] text-emerald-600 hover:text-emerald-700 font-semibold flex items-center gap-1 disabled:opacity-50"
                    >
                      {downloadingPdf === doc.document_id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />}
                      PDF
                    </button>
                  )}
                  <button
                    onClick={() => handleDelete(doc.document_id)}
                    className="text-[10px] text-red-400 hover:text-red-600 font-semibold flex items-center gap-1 ml-auto"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>

                {doc.error_message && (
                  <p className="text-[10px] text-red-500 mt-1">{doc.error_message}</p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
