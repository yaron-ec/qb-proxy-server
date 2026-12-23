/**
 * NoticeOfCompletionAction — "Send Completion Form" (Notice of Completion),
 * SHARED between the Deal Activity tab (next to "Upload Completion Form")
 * and the Documents tab. ONE implementation, rendered in both places —
 * never a second, parallel workflow.
 *
 * Deal/project-scoped (db/migrations/2026-104-signnow-documents-deal-id.sql):
 * every action here is keyed to THIS deal's own Notice of Completion
 * document, never just "the lead's" — a customer with multiple projects
 * gets one independently-trackable document per project.
 *
 * Reuses the exact same template-copy/prepare/send/track infrastructure
 * (lib/signnowClient.js, routes/signnow.js, lib/signnowFieldMapping.js,
 * lib/signnowRoleMapping.js) every other SignNow document in this CRM
 * already goes through — no new backend mechanism, and the automatic
 * signature-status sync + signed-PDF save + Activity log entry are already
 * handled by the existing SignNow webhook (routes/signnowWebhook.js) the
 * moment the customer signs.
 *
 * Status vocabulary (per explicit product requirement) is a small, fixed
 * mapping from signnow_documents.status onto exactly four states:
 *   Not Sent | Pending Signature | Signed | Failed
 */
import { useState, useEffect, useCallback } from "react";
import { signnow as railwaySignnow } from "@/api/railway";
import * as railwaySettings from "@/api/railway/settings";
import { FileSignature, Loader2, ExternalLink, Download, Send, AlertCircle, CheckCircle2, Clock, XCircle, Info } from "lucide-react";
import { useToast } from "@/components/ui/use-toast";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";

// Plain 'YYYY-MM-DD' extraction for a <input type="date"> value — mirrors
// lib/dealTimeline.js#dateOnlyLiteral on the backend: a DATE column (e.g.
// deals.work_end_date) has no time-of-day to convert, so this deliberately
// never constructs a timezone-aware Date object, just reads the Y-M-D
// digits straight out of whatever ISO-shaped string/Date the API returned.
function dateOnlyLiteral(v) {
  if (!v) return "";
  const iso = v instanceof Date ? v.toISOString() : String(v);
  const m = iso.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}

// signnow_documents.status -> one of exactly four required states.
// 'needs_review' and 'declined' both report as 'failed' — both require a
// human to intervene (fix the fields in SignNow, or follow up with the
// customer) before this document can move forward on its own.
function toDisplayStatus(status) {
  if (status === 'signed' || status === 'completed') return 'signed';
  if (status === 'sent' || status === 'viewed') return 'pending_signature';
  if (status === 'needs_review' || status === 'declined' || status === 'error' || status === 'voided') return 'failed';
  return 'not_sent'; // 'pending' (created, not yet sent) or no document at all
}

const STATUS_DISPLAY = {
  not_sent: { label: 'Not Sent', color: 'text-slate-500', bg: 'bg-slate-50 border-slate-200', icon: Clock },
  pending_signature: { label: 'Pending Signature', color: 'text-blue-600', bg: 'bg-blue-50 border-blue-200', icon: Send },
  signed: { label: 'Signed', color: 'text-emerald-600', bg: 'bg-emerald-50 border-emerald-200', icon: CheckCircle2 },
  failed: { label: 'Failed', color: 'text-red-600', bg: 'bg-red-50 border-red-200', icon: XCircle },
};

export default function NoticeOfCompletionAction({ lead, deal, onChanged, className = "" }) {
  const { toast } = useToast();
  const [nocConfig, setNocConfig] = useState(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [doc, setDoc] = useState(null);
  const [docsLoading, setDocsLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [completionDate, setCompletionDate] = useState("");
  const [jobDescription, setJobDescription] = useState("");
  // Tracks whether jobDescription came from a genuine scope-of-work
  // (deal.description) vs. a fallback (project type / deal name) — used
  // only to show a "review this" hint; never changes what gets sent.
  const [jobDescriptionIsFallback, setJobDescriptionIsFallback] = useState(false);
  const [creating, setCreating] = useState(false);
  const [sending, setSending] = useState(false);
  const [opening, setOpening] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await railwaySettings.get('signnow_template_config');
        if (!cancelled && res?.value?.noc_id) {
          setNocConfig({ id: res.value.noc_id, name: res.value.noc_name || 'Notice of Completion' });
        }
      } catch {
        // Not configured, or this role lacks the admin/manager scope
        // /prepare itself already requires — leave nocConfig null.
      } finally {
        if (!cancelled) setConfigLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const loadDoc = useCallback(async () => {
    if (!lead?.id || !deal?.id || !nocConfig?.id) {
      setDocsLoading(false);
      return;
    }
    setDocsLoading(true);
    try {
      const data = await railwaySignnow.listDocuments(lead.id);
      const match = (data?.documents || []).find(
        (d) => d.template_id === nocConfig.id && d.deal_id === deal.id
      );
      setDoc(match || null);
    } catch {
      setDoc(null);
    } finally {
      setDocsLoading(false);
    }
  }, [lead?.id, deal?.id, nocConfig?.id]);

  useEffect(() => { loadDoc(); }, [loadDoc]);

  const handleCreate = async () => {
    if (!nocConfig?.id || !lead?.id || !deal?.id) return;
    setCreating(true);
    try {
      const result = await railwaySignnow.prepareFromTemplate(lead.id, {
        template_id: nocConfig.id,
        template_name: nocConfig.name,
        deal_id: deal.id,
        send_invite: false,
        field_overrides: { completion_date: completionDate, job_description: jobDescription },
      });
      toast({
        title: 'Completion Form prepared',
        description: `"${result.document?.document_name || 'Notice of Completion'}" created — opening preview now.`,
        duration: 5000,
      });
      setShowForm(false);
      await loadDoc();
      onChanged?.();
      // Auto-open the populated preview right away — "one simple workflow"
      // (create -> preview -> review/edit -> send), rather than requiring a
      // second click to see what was just built. Uses the freshly-returned
      // document_id directly rather than waiting on `doc` state (which
      // hasn't necessarily re-rendered yet at this point in the same tick).
      const freshDocId = result.document?.document_id;
      if (freshDocId) {
        try {
          const { url } = await railwaySignnow.getOpenLink(freshDocId);
          window.open(url, '_blank', 'noopener,noreferrer');
        } catch {
          // Non-fatal — the document was created successfully either way;
          // the admin can still click Preview manually below.
        }
      }
    } catch (e) {
      if (e.data?.error === 'duplicate') {
        toast({ title: 'A Completion Form already exists for this project', variant: 'destructive', duration: 5000 });
        setShowForm(false);
        await loadDoc();
      } else if (e.data?.error === 'missing_required_fields' || e.data?.error === 'missing_customer_email') {
        toast({ title: 'Cannot prepare Completion Form', description: e.data.message, variant: 'destructive', duration: 8000 });
      } else {
        toast({ title: 'Failed to prepare Completion Form', description: e.data?.message || e.message, variant: 'destructive', duration: 5000 });
      }
    } finally {
      setCreating(false);
    }
  };

  const handlePreview = async () => {
    if (!doc?.document_id) return;
    setOpening(true);
    try {
      const { url } = await railwaySignnow.getOpenLink(doc.document_id);
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e) {
      toast({ title: 'Could not open preview', description: e.data?.message || e.message, variant: 'destructive', duration: 6000 });
    } finally {
      setOpening(false);
    }
  };

  const handleSend = async () => {
    if (!doc?.document_id) return;
    setSending(true);
    try {
      await railwaySignnow.sendDocument(doc.document_id);
      toast({ title: 'Sent for signature', duration: 3000 });
      await loadDoc();
      onChanged?.();
    } catch (e) {
      if (e.data?.error === 'unverified_fields_present') {
        toast({ title: 'Blocked — may contain another record\'s data', description: e.data.message, variant: 'destructive', duration: 9000 });
      } else if (e.data?.error === 'already_sent') {
        toast({ title: 'Already sent', description: e.data.message, duration: 4000 });
      } else {
        toast({ title: 'Failed to send', description: e.data?.message || e.message, variant: 'destructive', duration: 5000 });
      }
      await loadDoc();
    } finally {
      setSending(false);
    }
  };

  const handleDownloadSigned = async () => {
    if (!doc?.document_id) return;
    setDownloading(true);
    try {
      const blob = await railwaySignnow.downloadSignedPdf(doc.document_id);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Signed_Notice_Of_Completion_${deal?.id?.slice(0, 8) || ''}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
    } catch (e) {
      toast({ title: 'Download failed', description: e.message, variant: 'destructive' });
    } finally {
      setDownloading(false);
    }
  };

  if (configLoading || docsLoading) {
    return (
      <div className={`flex items-center gap-1.5 text-xs text-slate-400 ${className}`}>
        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Checking Completion Form status…
      </div>
    );
  }

  if (!nocConfig) {
    return (
      <p className={`text-xs text-slate-400 ${className}`}>
        Notice of Completion template not configured yet (Settings → SignNow).
      </p>
    );
  }

  const displayStatus = toDisplayStatus(doc?.status);
  const statusMeta = STATUS_DISPLAY[displayStatus];
  const StatusIcon = statusMeta.icon;

  // A document exists but hasn't been sent yet — never 'pending' with no
  // document, which is the "nothing created yet" starting state below.
  const isDraft = !!doc && displayStatus === 'not_sent' && doc.status === 'pending';
  const isNeedsReview = doc?.status === 'needs_review';

  return (
    <div className={className}>
      <div className="flex items-center gap-2 flex-wrap">
        {!doc && !showForm && (
          <button
            onClick={() => {
              // Auto-populate from the deal's REAL data — never "today" for
              // a completion date (left blank, requiring an explicit pick,
              // when the deal has no work_end_date yet) and never a blank
              // job description when a real fallback exists (project_type,
              // then the deal's own name — every deal has one).
              setCompletionDate(dateOnlyLiteral(deal?.work_end_date));
              const description = deal?.description || deal?.project_type || deal?.name || "";
              setJobDescription(description);
              setJobDescriptionIsFallback(!deal?.description);
              setShowForm(true);
            }}
            disabled={!lead?.email}
            title={!lead?.email ? 'Add an email to this lead first' : undefined}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-lg border border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100 transition-colors disabled:opacity-50"
          >
            <FileSignature className="w-3.5 h-3.5" />
            Send Completion Form
          </button>
        )}

        {doc && (
          <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold border ${statusMeta.bg} ${statusMeta.color}`}>
            <StatusIcon className="w-3 h-3" /> {statusMeta.label}
          </span>
        )}

        {isDraft && (
          <>
            <button
              onClick={handlePreview}
              disabled={opening}
              className="flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-bold rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 transition-colors disabled:opacity-50"
            >
              {opening ? <Loader2 className="w-3 h-3 animate-spin" /> : <ExternalLink className="w-3 h-3" />} Preview
            </button>
            <button
              onClick={handleSend}
              disabled={sending}
              className="flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-bold rounded-lg border border-amber-500 bg-amber-500 text-white hover:bg-amber-600 transition-colors disabled:opacity-50"
            >
              {sending ? <Loader2 className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />} Send for Signature
            </button>
          </>
        )}

        {isNeedsReview && (
          <span className="text-[11px] text-red-600">
            This document may still contain another record's data — an admin must review it in SignNow before it can be sent.
          </span>
        )}

        {displayStatus === 'signed' && (
          <button
            onClick={handleDownloadSigned}
            disabled={downloading}
            className="flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-bold rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 transition-colors disabled:opacity-50"
          >
            {downloading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Download className="w-3 h-3" />} View Signed PDF
          </button>
        )}

        {displayStatus === 'pending_signature' && (
          <button
            onClick={handlePreview}
            disabled={opening}
            className="flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-bold rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 transition-colors disabled:opacity-50"
          >
            {opening ? <Loader2 className="w-3 h-3 animate-spin" /> : <ExternalLink className="w-3 h-3" />} View in SignNow
          </button>
        )}
      </div>

      <Dialog open={showForm} onOpenChange={(open) => { if (!creating) setShowForm(open); }}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileSignature className="w-5 h-5 text-amber-600" /> Send Notice of Completion
            </DialogTitle>
            <DialogDescription>
              Every available field below is already populated from this project's CRM record. Review, edit if needed, then click Create — you'll preview the completed document before anything is sent.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
              <div><span className="text-slate-500">Customer:</span> <span className="font-semibold text-slate-800">{`${lead?.first_name || ''} ${lead?.last_name || ''}`.trim() || '—'}</span></div>
              <div><span className="text-slate-500">Email:</span> <span className="font-semibold text-slate-800">{lead?.email || '—'}</span></div>
              <div className="sm:col-span-2"><span className="text-slate-500">Project Address:</span> <span className="font-semibold text-slate-800">{[lead?.property_address, lead?.city, lead?.state, lead?.zip].filter(Boolean).join(', ') || '—'}</span></div>
            </div>

            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-1">
                Project Completion Date {!completionDate && <span className="text-red-500">*</span>}
              </label>
              <input
                type="date"
                value={completionDate}
                onChange={(e) => setCompletionDate(e.target.value)}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-medium text-slate-900 bg-white focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500"
              />
              {!completionDate && (
                <p className="text-xs text-amber-600 font-medium mt-1 flex items-center gap-1">
                  <AlertCircle className="w-3 h-3" /> This project has no completion date on file yet — pick the actual date; it is never defaulted to today.
                </p>
              )}
            </div>

            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-1">Job / Scope of Work Description</label>
              <textarea
                value={jobDescription}
                onChange={(e) => { setJobDescription(e.target.value); setJobDescriptionIsFallback(false); }}
                placeholder="Describe the completed work..."
                rows={3}
                className="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-medium text-slate-900 bg-white focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 resize-none"
              />
              {jobDescriptionIsFallback && jobDescription && (
                <p className="text-xs text-blue-600 font-medium mt-1 flex items-center gap-1">
                  <Info className="w-3 h-3" /> No detailed scope of work is on file for this project — this was filled in from the project type/name. Review and edit if a more specific description is wanted.
                </p>
              )}
            </div>

            {!lead?.email && (
              <p className="text-sm text-red-600 font-semibold flex items-center gap-1.5 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                <AlertCircle className="w-4 h-4 flex-shrink-0" /> This lead has no email on file — add one before this can be prepared.
              </p>
            )}
          </div>

          <DialogFooter>
            <button
              onClick={() => setShowForm(false)}
              disabled={creating}
              className="px-4 py-2 text-sm font-semibold text-slate-600 hover:text-slate-900 rounded-lg transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              onClick={handleCreate}
              disabled={creating || !lead?.email || !completionDate}
              title={!completionDate ? 'Pick the project completion date first' : undefined}
              className="flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-bold text-white bg-amber-500 hover:bg-amber-600 disabled:opacity-50 rounded-lg transition-colors"
            >
              {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSignature className="w-4 h-4" />}
              {creating ? 'Creating...' : 'Create & Preview'}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
