import React, { useState, useEffect } from "react";
import { friendlyFnError } from "@/lib/fnError";
import { EC_PROJECT_TYPES } from "@/lib/projectTypes";
import { useParams, useNavigate, Link } from "react-router-dom";
import TruncatedTooltip from "@/components/TruncatedTooltip";
import { leads as railwayLeads, activities as railwayActivities, leadEmails as railwayLeadEmails, sms as railwaySms } from "@/api/railway";
import { smsMessageToActivity } from "@/lib/smsActivityAdapter";
import { useAuth } from "@/lib/AuthContext";
import { statusBadgeClass } from "@/lib/design-system";
import { parseFollowUpDate, getTodayLocal } from "@/lib/sortActiveLeads";
import { fmtMoney, formatPhone, toTitleCase, formatProjectType } from "@/lib/formatters";
import { callPhone, sendSMS, composeEmail } from "@/lib/contactActions";
import { copyToClipboard } from "@/lib/clipboard";
import {
  ArrowLeft, Phone, Mail, Calendar, CheckCircle2, Clock,
  Pencil, Trash2, MessageSquare, AlertCircle, FileText,
  Check, Copy, MapPin, Briefcase, User, RefreshCw,
  DollarSign, AlertTriangle, ExternalLink, FileSignature,
  Paperclip, TrendingUp, History, ChevronDown, ChevronUp, Bell, BellOff
} from "lucide-react";
import Tip from "@/components/ui/Tip";
import ContactActions from "@/components/ContactActions";
import ContactInfoEditor from "@/components/ContactInfoEditor";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/use-toast";
import { StatusBadge, Card, CardHeader, CardContent, SectionTitle, Label, Button } from "@/components/DesignSystem";
import DealsPanel from "../components/DealsPanel";
import AppointmentEditor from "@/components/AppointmentEditor";
import FollowUpScheduler from "../components/FollowUpScheduler";
import ActivityComposer from "../components/ActivityComposer";
import HandoffEstimatesPanel from "../components/HandoffEstimatesPanel";
import AttachmentsPanel from "../components/AttachmentsPanel";
import QBStatusPanel from "../components/QBStatusPanel";
import PartialInvoiceFlow from "../components/PartialInvoiceFlow";
import SignNowPanel from "../components/SignNowPanel";
import CalendarSyncPanel from "../components/CalendarSyncPanel";
import GoogleContactSyncPanel from "../components/GoogleContactSyncPanel";
import AppointmentReminderPanel from "../components/AppointmentReminderPanel";
import ReminderDeliveryDiagnosticsPanel from "../components/ReminderDeliveryDiagnosticsPanel";
import SoldWelcomeEmailPanel from "../components/SoldWelcomeEmailPanel";
import EstimateFollowUpPanel from "../components/EstimateFollowUpPanel";
import ClosingReasonPanel from "../components/ClosingReasonPanel";
import EstimateSyncButton from "../components/EstimateSyncButton";
import ProposalPanel from "../components/ProposalPanel";
import RightSidebarAccordion from "../components/RightSidebarAccordion";
import SubmissionHistory from "../components/SubmissionHistory";
import ErrorBoundary from "../components/ErrorBoundary";

const STATUSES = ["New", "Appointment scheduled", "Canceled – Waiting for Reschedule", "Answered, no appointment set", "No answer", "Proposal Sent", "No show", "DNQ", "Sold", "Lost"];
const DEFAULT_PROJECT_TYPES = EC_PROJECT_TYPES;
// Same default list pages/Settings.jsx's Lead Sources tab (the admin config
// surface for this value) already pre-populates — reused here, not invented,
// so this field has a real, non-empty default instead of starting at `[]`.
// PRODUCTIZATION: now also matches pages/LeadCapture.jsx's public capture
// form exactly (previously a pre-existing divergence between the two,
// AND both lists included "Sharon", a real EC referral partner, as a
// hardcoded canonical default — fixed to generic, universal categories).
const DEFAULT_LEAD_SOURCES = [
  "Website", "Google Search", "Google Maps / reviews", "Referral", "Social Media",
  "Yelp", "Repeat customer", "Other",
];

// Production defect: a single uncaught render exception anywhere in this
// large, many-widget page (e.g. a mutation handler setting state a child
// couldn't render) unmounted the ENTIRE Lead Detail page — a blank white
// screen, URL unchanged, no way back without a manual reload. There was no
// error boundary anywhere above it. ErrorBoundary catches it and shows a
// recoverable fallback instead; resetKey (the lead id) clears the boundary
// when navigating to a different lead so it never gets permanently stuck.
export default function LeadDetailModern() {
  const { id } = useParams();
  return (
    <ErrorBoundary
      name="LeadDetailModern"
      resetKey={id}
      userMessage="This lead's page hit an unexpected error. Your data was not lost — try again, or go back to Leads and reopen it."
    >
      <LeadDetailModernInner />
    </ErrorBoundary>
  );
}

function LeadDetailModernInner() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [lead, setLead] = useState(null);
  // PRODUCTION DEFECT ROOT CAUSE: every lead-returning backend response
  // already includes `id` (the canonical Railway UUID — routes/leads.js's
  // serializeLead). `railway_id` is a legacy convenience alias several child
  // panels read, but it was only ever stamped once, right after the initial
  // load — any of the ~10 sibling panels below (AppointmentEditor,
  // DealsPanel, HandoffEstimatesPanel, SignNowPanel, CalendarSyncPanel, ...)
  // calling onLeadUpdate(res.lead) with a raw backend response silently
  // wiped it from state. The NEXT Status/Owner/etc. save then fell back to
  // the raw URL param (which can be a non-UUID external_ref, e.g. for a
  // lead opened via its legacy id) instead of the real UUID, producing
  // "invalid_id" against a perfectly valid, existing lead. Every consumer
  // of `onLeadUpdate` now goes through this ONE wrapper so railway_id can
  // never go stale again, instead of trusting each of 10+ call sites to
  // remember to re-stamp it themselves.
  const setLeadSafe = (updater) => {
    setLead(prev => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      if (next && next.id) next.railway_id = next.id;
      return next;
    });
  };
  const [loading, setLoading] = useState(true);
  const [activities, setActivities] = useState([]);
  const [saving, setSaving] = useState(false);
  const [projectTypes, setProjectTypes] = useState(DEFAULT_PROJECT_TYPES);
  const [contactOwners, setContactOwners] = useState([]);
  const [leadSources, setLeadSources] = useState(DEFAULT_LEAD_SOURCES);
  const [activeTab, setActiveTab] = useState("all");
  const [qbSectionExpanded, setQbSectionExpanded] = useState(false);
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false);
  const [mobileSection, setMobileSection] = useState("activity");
  const [loadError, setLoadError] = useState(null);
  const [deals, setDeals] = useState([]);
  const [currentUser, setCurrentUser] = useState(null);
  const { user: authUser } = useAuth();

  useEffect(() => {
    if (authUser) setCurrentUser(authUser);
  }, [authUser]);

  useEffect(() => {
    const loadData = async () => {
      try {
        let leadData, acts, dealList, owners, pTypes, lSources;

        const data = await railwayLeads.getDetailByExternal(id);
        leadData = data.lead;
        if (leadData) {
          leadData.railway_id = leadData.id;
        }
        acts = data.activities || [];
        dealList = data.deals || [];
        owners = data.contactOwners || [];
        // REGRESSION (production defect: Job Type editor opened with an empty
        // checkbox list): routes/leads.js's /detail composite always returns
        // `projectTypes: appLists.projectTypes || []` — a real, empty array
        // whenever the app_settings 'app_lists' row doesn't exist or has no
        // projectTypes saved. `if (data.projectTypes)` is true for `[]` too
        // (empty arrays are truthy in JS), so that empty array was silently
        // overwriting the canonical EC_PROJECT_TYPES default `projectTypes`
        // state was initialized with, leaving the "Job Type" multiselect
        // editor with zero options to render. Only override the canonical
        // default when the server actually sent a non-empty list.
        if (Array.isArray(data.projectTypes) && data.projectTypes.length > 0) pTypes = data.projectTypes;
        // Same bug class as projectTypes above, found in the system-wide audit:
        // routes/leads.js's /detail composite always returns
        // `leadSources: appLists.sources || []` — a real, empty array
        // whenever the app_settings 'app_lists' row has no sources saved.
        // The bare truthy check below previously accepted that empty array
        // as a valid override, but leadSources state had NO canonical default
        // at all (it started at `[]`), so the "Source" dropdown had zero
        // options to pick from. Now defaults to DEFAULT_LEAD_SOURCES and only
        // overrides when the server actually sent a non-empty list.
        if (Array.isArray(data.leadSources) && data.leadSources.length > 0) lSources = data.leadSources;

        setLead(leadData);
        setActivities(acts || []);
        setDeals(dealList || []);
        setContactOwners(owners || []);
        if (pTypes) setProjectTypes(pTypes);
        if (lSources) setLeadSources(lSources);
        setLoading(false);

        // Clear new intake marker via Railway — update by Railway UUID (not external_ref)
        if (leadData?.is_new_intake_lead) {
          try {
            await railwayLeads.update(leadData.id || leadData.railway_id || id, { is_new_intake_lead: false, reviewed_at: new Date().toISOString() });
          } catch { /* non-critical */ }
        }
      } catch (error) {
        // apiCall throws errors with a .status property (not .response.status).
        // 403 = authorization denied, 401 = session expired, 404 = not found,
        // 500/503 = server/network error. Distinguish so the UI doesn't mask
        // auth failures as generic "Failed to load".
        const status = error?.status;
        const isForbidden = status === 403 || error?.message?.includes('Forbidden');
        const isAuthExpired = status === 401;
        const isNotFound = status === 404;
        const msg = isForbidden
          ? 'You do not have access to this lead.'
          : isAuthExpired
          ? 'Your session has expired. Please sign in again.'
          : isNotFound
          ? 'Lead not found. It may have been deleted.'
          : (error.message || 'Failed to load page. Please try again.');
        setLoadError(msg);
        setLoading(false);
      }
    };
    loadData();
  }, [id]);

  // Gmail correspondence — fetched separately (not part of the composite
  // getDetailByExternal payload) via the lead-scoped GET /api/v1/leads/:id/emails
  // (routes/leadEmails.js). This is what makes "real Gmail correspondence"
  // appear automatically on open, without a manual "Sync Now" click:
  // the backend itself fetches+idempotently-persists on every call (safe —
  // it upserts via activities.external_ref's existing unique index, so
  // reopening this page repeatedly can never create duplicates). Merged
  // into `activities` by id since some may already exist there too.
  const [gmailStatus, setGmailStatus] = useState(null); // { status: 'ok'|'unavailable'|'no_email_on_file', error } | null while loading
  useEffect(() => {
    if (!lead?.railway_id) return;
    let cancelled = false;
    railwayLeadEmails.getEmails(lead.railway_id)
      .then(res => {
        if (cancelled) return;
        const emailActivities = res?.items || [];
        setActivities(prev => {
          const byId = new Map(prev.map(a => [a.id, a]));
          for (const a of emailActivities) byId.set(a.id, a);
          return Array.from(byId.values());
        });
        // Surface the ACTUAL result on the page itself — never silently
        // "no history" when the real cause is an unreachable/unauthorized
        // Gmail read (e.g. an OAuth scope error). Visible without DevTools.
        setGmailStatus({ status: res?.gmail_status || 'ok', error: res?.gmail_error || null });
      })
      .catch(e => { if (!cancelled) setGmailStatus({ status: 'unavailable', error: e?.message || 'request failed' }); });
    return () => { cancelled = true; };
  }, [lead?.railway_id]);

  // SMS conversation — fetched separately (sms_messages, routes/sms.js) and
  // merged into the SAME `activities` array as a 'sms' entry
  // (lib/smsActivityAdapter.js), the exact same pattern as the Gmail merge
  // above: sms_messages stays the one source of truth, this never writes a
  // mirror row anywhere. Polled (not just fetched once) so an inbound
  // customer reply, or a delivery-status transition on an already-sent
  // message, appears in the central timeline without a manual refresh —
  // this codebase has no push/websocket channel to the frontend today.
  useEffect(() => {
    if (!lead?.id) return undefined;
    let cancelled = false;
    const load = () => {
      railwaySms.getConversation(lead.id)
        .then(res => {
          if (cancelled) return;
          const smsActivities = (res?.items || []).map(smsMessageToActivity);
          setActivities(prev => {
            const byId = new Map(prev.map(a => [a.id, a]));
            for (const a of smsActivities) byId.set(a.id, a);
            return Array.from(byId.values());
          });
        })
        .catch(() => { /* SMS history failing to load is non-fatal for the rest of the timeline */ });
    };
    load();
    const t = setInterval(load, 15000);
    return () => { cancelled = true; clearInterval(t); };
  }, [lead?.id]);

  // Refresh lead from DB — used by QB panel after actions so financial sections update
  const refreshLead = async () => {
    try {
      const res = await railwayLeads.getByExternal(id);
      if (res?.lead) {
        const r = res.lead;
        r.railway_id = r.id;
        setLead(r);
      }
    } catch { /* non-critical */ }
  };

  useEffect(() => {
    if (lead?.status === "Sold") setQbSectionExpanded(true);
  }, [lead?.status, lead?.id]);

  const updateField = async (field, value) => {
    // Always update by Railway UUID — NEVER by external_ref. Updating by
    // external_ref via updateByExternal() INSERTs with external_ref as the key,
    // which creates DUPLICATE leads for Railway-native records (no external_ref).
    // The backend PUT /:id now handles both contact and CRM fields with duplicate
    // checking, so this single path covers all field types safely.
    // lead.id (always present — see setLeadSafe above) is the reliable source;
    // lead.railway_id is a legacy alias kept only as a defensive fallback.
    const railwayId = lead?.id || lead?.railway_id || id;
    const prevLead = lead;
    setLead(prev => ({ ...prev, [field]: value }));
    setSaving(true);
    try {
      const res = await railwayLeads.update(railwayId, { [field]: value });
      if (res?.lead) {
        const r = res.lead;
                r.railway_id = r.id;
        setLead(r);
      }
    } catch (e) {
      // Revert the optimistic update so the UI reflects the actual saved state.
      setLead(prevLead);
      throw e;
    } finally {
      setSaving(false);
    }
  };

  const handleActivityCreated = async () => {
    try {
      const data = await railwayLeads.getDetailByExternal(id);
      if (data?.activities) setActivities(data.activities);
    } catch { /* non-critical */ }
  };

  const handleDeleteLead = async () => {
    if (confirm("Delete this lead permanently?")) {
      try {
        await railwayLeads.remove(lead.id || lead.railway_id || id);
        navigate("/leads");
      } catch (e) {
        alert("Failed to delete lead: " + (e.message || "You may not have permission."));
      }
    }
  };

  if (loading) return (
    <div className="h-full flex items-center justify-center bg-slate-50">
      <div className="w-7 h-7 border-2 border-slate-200 border-t-amber-600 rounded-full animate-spin"></div>
    </div>
  );

  if (loadError) return (
    <div className="h-full flex items-center justify-center bg-slate-50 p-4">
      <div className="max-w-sm bg-white rounded-xl border border-red-200 p-6 text-center">
        <AlertCircle className="w-7 h-7 text-red-600 mx-auto mb-3" />
        <h2 className="text-sm font-bold text-slate-900 mb-2">Error Loading Lead</h2>
        <p className="text-xs text-slate-600 mb-4">{loadError}</p>
        <button onClick={() => window.location.reload()} className="px-4 py-2 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded-lg">Reload</button>
      </div>
    </div>
  );

  if (!lead) return (
    <div className="h-full flex items-center justify-center bg-slate-50 p-4">
      <div className="max-w-sm bg-white rounded-xl border border-slate-200 p-6 text-center">
        <AlertCircle className="w-7 h-7 text-slate-400 mx-auto mb-3" />
        <h2 className="text-sm font-bold text-slate-900 mb-2">Lead Not Found</h2>
        <Link to="/leads" className="inline-block px-4 py-2 text-xs font-semibold text-white bg-amber-600 rounded-lg">Back to Leads</Link>
      </div>
    </div>
  );

  const handleActivityUpdated = (updated) => {
    setActivities(prev => prev.map(a => a.id === updated.id ? updated : a));
  };
  const handleActivityDeleted = (id) => {
    setActivities(prev => prev.filter(a => a.id !== id));
  };

  const filteredActivities = activities
    .filter(a => activeTab === "all" || a.type === activeTab)
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  // Right sidebar accordion sections
  const accordionSections = [
    {
      id: "estimates",
      title: "Estimates",
      icon: FileText,
      content: <HandoffEstimatesPanel lead={lead} onLeadUpdate={setLeadSafe} />,
    },
    {
      id: "deals",
      title: "Deals",
      icon: TrendingUp,
      badge: deals.length || undefined,
      content: <DealsPanel lead={lead} onLeadUpdate={setLeadSafe} />,
    },
    {
      id: "quickbooks",
      title: "QuickBooks",
      icon: DollarSign,
      content: (
        <>
          <QBStatusPanel lead={lead} onLeadUpdated={refreshLead} />
          <PartialInvoiceFlow lead={lead} onLeadUpdate={setLeadSafe} />
        </>
      ),
    },
    {
      id: "contracts",
      title: "Contracts & Signatures",
      icon: FileSignature,
      content: <SignNowPanel lead={lead} onLeadUpdate={setLeadSafe} />,
    },
    {
      id: "attachments",
      title: "Attachments",
      icon: Paperclip,
      content: <AttachmentsPanel lead={lead} />,
    },
    {
      id: "submissions",
      title: "Submission History",
      icon: History,
      content: <SubmissionHistory lead={lead} />,
    },
  ];

  return (
    <div className="flex flex-col h-full bg-slate-50 overflow-hidden">
      {/* ── Header ── */}
      <div className="bg-white border-b border-border px-4 md:px-6 py-4 flex items-center justify-between flex-shrink-0 z-30" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
        <div className="flex items-center gap-2 md:gap-3 min-w-0">
          <Link to="/leads" className="flex items-center justify-center w-10 h-10 rounded-lg bg-slate-100 text-slate-600 hover:bg-slate-200 transition-colors flex-shrink-0 md:hidden btn-compact">
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <Link to="/leads" className="hidden md:flex items-center gap-1 typography-helper-text hover:text-slate-900 flex-shrink-0 btn-compact transition-colors">
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Leads</span>
          </Link>
        </div>
        <div className="flex items-center gap-1.5 md:hidden">
          <ContactActions phone={lead.phone} email={lead.email} size="md" />
        </div>
      </div>

      {/* ── Mobile Action Bar ── */}
      {(lead.phone || lead.email) && (
        <div className="md:hidden flex items-center gap-2 px-4 py-2.5 bg-white border-b border-slate-100 flex-shrink-0">
          <ContactActions phone={lead.phone} email={lead.email} size="lg" />
        </div>
      )}

      {/* ── Mobile Tab Bar ── */}
      <div className="md:hidden flex border-b border-slate-100 bg-white flex-shrink-0">
        {[
          { id: "activity", label: "Activity" },
          { id: "info", label: "Info" },
          { id: "integrations", label: "Integrations" },
        ].map(tab => (
          <button key={tab.id} onClick={() => setMobileSection(tab.id)}
            className={`flex-1 py-2.5 text-xs font-semibold border-b-2 transition-colors btn-compact ${
              mobileSection === tab.id ? 'border-amber-500 text-amber-700' : 'border-transparent text-slate-400'
            }`}>
            {tab.label}
          </button>
        ))}
      </div>

      {/* ── Mobile View ── */}
      <div className="md:hidden flex-1 overflow-y-auto p-3 space-y-3" style={{ paddingBottom: 'max(3rem, env(safe-area-inset-bottom) + 1rem)' }}>
        {mobileSection === "activity" && (
          <>
            <ActivityComposer lead={lead} onActivityCreated={handleActivityCreated} onLeadUpdate={setLeadSafe} />
            <GmailStatusBanner gmailStatus={gmailStatus} />
            {filteredActivities.length === 0 ? (
              <div className="py-12 text-center">
                <Clock className="w-6 h-6 text-slate-200 mx-auto mb-2" />
                <p className="text-xs text-slate-400">No activity yet</p>
              </div>
            ) : filteredActivities.map(a => <ActivityCard key={a.id} activity={a} currentUser={currentUser} onUpdated={handleActivityUpdated} onDeleted={handleActivityDeleted} />)}
          </>
        )}
        {mobileSection === "info" && (
          <>
            <LeftSidebarContent lead={lead} updateField={updateField} onLeadUpdate={setLeadSafe} contactOwners={contactOwners}
              projectTypes={projectTypes} leadSources={leadSources} deals={deals}
              handleDeleteLead={handleDeleteLead} currentUser={currentUser} />
          </>
        )}
        {mobileSection === "integrations" && (
          <>
            <div className="bg-white rounded-xl border border-slate-100 shadow-sm p-4">
              <ProposalPanel lead={lead} onLeadUpdate={setLeadSafe} />
            </div>
            {/* Compact integration actions row */}
            <MobileIntegrationActions lead={lead} onLeadUpdate={setLeadSafe} />
            {/* Admin: calendar sync error alert + repair */}
            {lead.google_calendar_sync_status === 'error' && (
              <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3">
                <p className="text-xs font-bold text-red-700 mb-1">⚠️ Calendar sync failed</p>
                <p className="text-[11px] text-red-600">{lead.google_calendar_sync_error || 'Unknown error at intake'}</p>
                <p className="text-[11px] text-slate-500 mt-1">Use "Calendar" button above to repair.</p>
              </div>
            )}
            <EstimateFollowUpPanel lead={lead} currentUser={currentUser} />
            <ClosingReasonPanel lead={lead} />
            {currentUser?.role === 'admin' && (
              <ReminderDeliveryDiagnosticsPanel lead={lead} />
            )}
            {currentUser?.role === 'admin' && (
              <SoldWelcomeEmailPanel lead={lead} />
            )}
            {currentUser?.role === 'admin' && (
              <AdminCalendarRepairButton />
            )}
            <RightSidebarAccordion sections={accordionSections} defaultOpen="handoff" />
          </>
        )}
      </div>

      {/* ── Desktop 3-Column Layout ── */}
      <div className="hidden md:grid md:grid-cols-[minmax(300px,340px)_1fr_minmax(300px,340px)] flex-1 overflow-hidden gap-0 bg-white">

        {/* LEFT COLUMN */}
        <div className="overflow-y-auto border-r border-slate-100 bg-slate-50">
          <LeftSidebarContent lead={lead} updateField={updateField} onLeadUpdate={setLeadSafe} contactOwners={contactOwners}
            projectTypes={projectTypes} leadSources={leadSources} deals={deals}
            handleDeleteLead={handleDeleteLead} currentUser={currentUser} />
          {/* Desktop-only integration panels */}
          {lead.google_calendar_sync_status === 'error' && (
            <div className="mx-3 mb-2 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
              <p className="text-xs font-bold text-red-700">⚠️ Calendar sync failed</p>
              <p className="text-[11px] text-red-600 mt-0.5">{lead.google_calendar_sync_error || 'Unknown error at intake'}</p>
            </div>
          )}
          <div className="px-0">
            <CalendarSyncPanel lead={lead} onLeadUpdate={setLeadSafe} />
          </div>
          <GoogleContactSyncPanel lead={lead} onLeadUpdate={setLeadSafe} />
          <div className="border-t border-slate-100">
            <EstimateSyncButton lead={lead} />
          </div>
          <div className="border-t border-slate-100">
            <AppointmentReminderPanel lead={lead} />
          </div>
          <div className="border-t border-slate-100 p-3">
            <EstimateFollowUpPanel lead={lead} currentUser={currentUser} />
          </div>
          <div className="border-t border-slate-100 p-3">
            <ClosingReasonPanel lead={lead} />
          </div>
          {currentUser?.role === 'admin' && (
            <div className="border-t border-slate-100 p-3">
              <ReminderDeliveryDiagnosticsPanel lead={lead} />
            </div>
          )}
          {currentUser?.role === 'admin' && (
            <div className="border-t border-slate-100 p-3">
              <SoldWelcomeEmailPanel lead={lead} />
            </div>
          )}
          {currentUser?.role === 'admin' && (
            <div className="border-t border-slate-100 p-3">
              <AdminCalendarRepairButton />
            </div>
          )}
        </div>

        {/* CENTER COLUMN */}
        <div className="overflow-y-auto bg-white px-5 py-4">
          {/* Proposal launcher */}
          <div className="mb-4">
            <ProposalPanel lead={lead} onLeadUpdate={setLeadSafe} />
          </div>

          {/* Activity Composer */}
          <div className="mb-4">
            <ActivityComposer lead={lead} onActivityCreated={handleActivityCreated} onLeadUpdate={setLeadSafe} />
          </div>

          <GmailStatusBanner gmailStatus={gmailStatus} />

          {/* Activity Filter Tabs */}
          <div className="flex gap-1 flex-wrap mb-3">
            {[
              { id: "all", label: "All" },
              { id: "note", label: "Notes" },
              { id: "call", label: "Calls" },
              { id: "email", label: "Emails" },
              { id: "sms", label: "Text Messages" },
              { id: "task", label: "Tasks" },
              { id: "meeting", label: "Meetings" },
            ].map(tab => (
              <button key={tab.id} onClick={() => setActiveTab(tab.id)}
                className={`btn-compact px-3 py-1 text-xs font-medium rounded-full transition-all ${
                  activeTab === tab.id
                    ? "bg-slate-900 text-white"
                    : "text-slate-500 hover:text-slate-700 hover:bg-white"
                }`}>
                {tab.label}
              </button>
            ))}
          </div>

          {/* Activity Feed */}
          <div className="space-y-px">
            {filteredActivities.length === 0 ? (
              <div className="py-16 text-center">
                <Clock className="w-6 h-6 text-slate-200 mx-auto mb-2" />
                <p className="text-xs text-slate-400">No activity yet</p>
              </div>
            ) : filteredActivities.map(activity => (
              <ActivityCard key={activity.id} activity={activity} currentUser={currentUser} onUpdated={handleActivityUpdated} onDeleted={handleActivityDeleted} />
            ))}
          </div>
        </div>

        {/* RIGHT COLUMN */}
        <div className="overflow-y-auto border-l border-slate-100 bg-white py-3 px-3 space-y-3">
          <RightSidebarAccordion sections={accordionSections} defaultOpen={lead.status === "Sold" ? "quickbooks" : "handoff"} />
        </div>
      </div>
    </div>
  );
}

// ── Next Action — a single, deterministic answer to "what should I do next
// for this lead?" derived from existing follow-up/appointment fields. No new
// business rule: purely a display-layer summary of data already shown
// elsewhere on this page (Schedule section), surfaced once, prominently,
// at the top — the one thing this flagship screen was missing.
function nextActionFor(lead) {
  const todayNum = getTodayLocal();
  const fu = lead.follow_up_date ? parseFollowUpDate(lead.follow_up_date) : null;
  const apt = lead.appointment_date ? parseFollowUpDate(lead.appointment_date) : null;

  if (fu !== null && fu < todayNum) {
    return { tone: "overdue", text: `Overdue follow-up${lead.follow_up_type ? ` — ${lead.follow_up_type}` : ""}` };
  }
  if (apt !== null && apt === todayNum) {
    return { tone: "today", text: "Appointment today" };
  }
  if (fu !== null && fu === todayNum) {
    return { tone: "today", text: `Follow up today${lead.follow_up_type ? ` — ${lead.follow_up_type}` : ""}` };
  }
  if (apt !== null && apt > todayNum) {
    return { tone: "upcoming", text: `Appointment ${new Date(lead.appointment_date + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })}` };
  }
  if (fu !== null && fu > todayNum) {
    return { tone: "upcoming", text: `Follow up ${new Date(lead.follow_up_date + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })}` };
  }
  if (["New", "Answered, no appointment set", "No answer"].includes(lead.status)) {
    return { tone: "action", text: "No follow-up scheduled — add one" };
  }
  return null;
}

function NextActionBanner({ lead }) {
  const action = nextActionFor(lead);
  if (!action) return null;
  // A full-width block, not a small inline pill — this answers "what do I do
  // next," it should read at a glance, not require squinting at a tag.
  const styles = {
    overdue: "bg-red-50 border-red-200 text-red-800",
    today: "bg-amber-50 border-amber-200 text-amber-900",
    upcoming: "bg-blue-50 border-blue-200 text-blue-800",
    action: "bg-slate-50 border-slate-200 text-slate-600",
  };
  return (
    <div className={`mt-3 flex items-center gap-2 text-sm font-bold px-3 py-2.5 rounded-lg border ${styles[action.tone]}`}>
      <span className="text-base leading-none">{action.tone === "overdue" ? "⚠" : action.tone === "today" ? "●" : "→"}</span>
      {action.text}
    </div>
  );
}

// ── Left Sidebar Content (shared between mobile + desktop) ──────────────────
function LeftSidebarContent({ lead, updateField, onLeadUpdate, contactOwners, projectTypes, leadSources, deals, handleDeleteLead, currentUser }) {
  const createdDate = lead.crm_created_date || lead.created_date;
  const fmt12 = (t) => {
    if (!t) return null;
    const [h, m] = t.split(':').map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2,'0')} ${h >= 12 ? 'PM' : 'AM'}`;
  };

  return (
    <div className="bg-white">
      {/* ── Identity block — the first thing a rep reads, sized to match:
          bigger avatar + name than a routine field row. ── */}
      <div className="px-5 pt-5 pb-4">
        <div className="flex items-center gap-3.5 mb-4">
          <div className="w-14 h-14 rounded-xl bg-gradient-to-br from-orange to-amber-600 flex items-center justify-center flex-shrink-0 shadow-sm">
            <span className="text-lg font-bold text-white tracking-wide">{lead.first_name?.[0]}{lead.last_name?.[0]}</span>
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-start gap-1 min-w-0">
              <h2 className="text-xl font-bold text-slate-900 flex-1 min-w-0 leading-tight break-words">{toTitleCase(lead.first_name)} {toTitleCase(lead.last_name)}</h2>
              <div className="flex items-center gap-1 flex-shrink-0 mt-0.5">
                <CopyButton value={`${toTitleCase(lead.first_name)} ${toTitleCase(lead.last_name)}`} label="Name" />
              {(currentUser?.role === 'admin' || currentUser?.role === 'manager') && (
                <EditNameButton lead={lead} onSave={async (first, last) => {
                  const res = await railwayLeads.update(lead.id || lead.railway_id, { first_name: first, last_name: last });
                  if (res?.lead) onLeadUpdate({ ...lead, first_name: res.lead.first_name, last_name: res.lead.last_name });
                }} />
              )}
              </div>
            </div>
            {/* Status + Meeting Stage */}
            <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
              <EditableField value={lead.status || "New"} onSave={v => updateField("status", v)} type="select" options={STATUSES} editable showPencil={false}>
                <span className={`${statusBadgeClass(lead.status)} cursor-pointer`}>{lead.status || "New"}</span>
              </EditableField>
              {lead.meeting_stage ? (
                <EditableField value={lead.meeting_stage} onSave={v => updateField("meeting_stage", v)} type="select" options={["First Meeting","Second Meeting","Third Meeting"]} editable showPencil={false}>
                  <span className="inline-flex items-center text-[11px] font-semibold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 cursor-pointer">{lead.meeting_stage}</span>
                </EditableField>
              ) : (
                <EditableField value="" onSave={v => updateField("meeting_stage", v)} type="select" options={["First Meeting","Second Meeting","Third Meeting"]} editable showPencil={false}>
                  <span className="text-[11px] text-slate-400 cursor-pointer hover:text-slate-600">+ stage</span>
                </EditableField>
              )}
            </div>
            {/* What should I do next — the flagship answer this page leads with. */}
            <NextActionBanner lead={lead} />
          </div>
        </div>
      </div>

      {/* ── Contact section — name/phone/email/address ONLY. Owner/Job Type/
          Budget/Source are lead/deal metadata, not contact info — see the
          "Lead / Project" section below. ── */}
      <SidebarSection title="Contact">
        <ContactInfoEditor lead={lead} onLeadUpdate={onLeadUpdate} />
      </SidebarSection>

      {/* ── Lead / Project section ── */}
      <SidebarSection title="Lead / Project">
        {/* Owner — editable (click row) + copy (no pencil).
            contactOwners is [{id, display_name, email}] (routes/leads.js's
            /detail composite) — EditableField's "select" type renders each
            option as {o}, so passing the raw objects here crashed the whole
            Lead Detail page (React "Objects are not valid as a React child")
            the moment the Owner field was opened for editing. Map to plain
            display_name strings — the same value assigned_rep already stores. */}
        <CRMField label="Owner" icon={User}>
          <EditableField value={toTitleCase(lead.assigned_rep) || "—"} onSave={v => updateField("assigned_rep", v)} type="select" options={contactOwners.map(o => o.display_name).filter(Boolean)} editable
            copyValue={lead.assigned_rep ? toTitleCase(lead.assigned_rep) : null} copyLabel="Owner">
            <span className="crm-value">{toTitleCase(lead.assigned_rep) || <span className="crm-empty">Unassigned</span>}</span>
          </EditableField>
        </CRMField>

        {/* Job Type — editable (click row) + copy (no pencil). Belt-and-suspenders:
            fall back to EC_PROJECT_TYPES directly at the call site too, so this
            editor can never render an empty option list even if `projectTypes`
            state were emptied by some future change elsewhere. */}
        <CRMField label="Job Type" icon={Briefcase}>
          <EditableField value={lead.project_type} onSave={v => updateField("project_type", v)} type="multiselect" options={projectTypes.length > 0 ? projectTypes : EC_PROJECT_TYPES} editable
            copyValue={lead.project_type ? formatProjectType(lead.project_type) : null} copyLabel="Job Type">
            <span className="crm-value">{formatProjectType(lead.project_type) || <span className="crm-empty">—</span>}</span>
          </EditableField>
        </CRMField>

        {/* Budget — editable (click row) + copy (no pencil) */}
        <CRMField label="Budget" icon={DollarSign}>
          <EditableField value={lead.budget_range || "—"} onSave={v => updateField("budget_range", v)} type="select" options={["Under $25,000","$25,000–$75,000","$75,000–$150,000","$150,000–$300,000","$300,000+"]} editable
            copyValue={lead.budget_range || null} copyLabel="Budget">
            <span className="crm-value">{lead.budget_range || <span className="crm-empty">—</span>}</span>
          </EditableField>
        </CRMField>

        {/* Source — editable (click row) + copy (no pencil) */}
        <CRMField label="Source" icon={ExternalLink}>
          <EditableField value={lead.source || "—"} onSave={v => updateField("source", v)} type="select" options={leadSources} editable
            copyValue={lead.source || null} copyLabel="Source">
            <span className="crm-value">{lead.source || <span className="crm-empty">—</span>}</span>
          </EditableField>
        </CRMField>

        {/* Added date */}
        <CRMField label="Added" icon={Calendar}>
          <span className="crm-value">
            {createdDate ? new Date(createdDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : <span className="crm-empty">—</span>}
          </span>
        </CRMField>

        {/* Customer Reminders — Master/Email/SMS (CRM repair item 10,
            November 2026): previously ONE ambiguous toggle that only ever
            stopped reminder EMAILS — SMS reminders (booking confirmation,
            12h/2h) were never gated by it at all. Master now stops BOTH
            channels; Email/SMS below are independent per-channel overrides
            a rep can use without touching the other channel. */}
        <div className={`rounded-lg border px-3 py-2.5 space-y-2 ${
          lead.customer_reminders_disabled ? 'border-amber-300 bg-amber-50' : 'border-slate-200 bg-slate-50'
        }`}>
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              {lead.customer_reminders_disabled
                ? <BellOff className="w-4 h-4 text-amber-600 flex-shrink-0" />
                : <Bell className="w-4 h-4 text-slate-400 flex-shrink-0" />
              }
              <div className="min-w-0">
                <p className="text-xs font-semibold text-slate-700 leading-tight">Customer Reminders — Master</p>
                <p className={`text-[11px] leading-tight mt-0.5 ${lead.customer_reminders_disabled ? 'text-amber-700' : 'text-slate-400'}`}>
                  {lead.customer_reminders_disabled ? 'Opted out — no reminder emails OR texts' : 'Both channels enabled (unless disabled below)'}
                </p>
              </div>
            </div>
            <Switch
              checked={!lead.customer_reminders_disabled}
              onCheckedChange={(checked) => updateField("customer_reminders_disabled", !checked)}
            />
          </div>

          <div className="flex items-center justify-between gap-3 pl-6 pt-1 border-t border-slate-200/70">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold text-slate-600 leading-tight">Email Reminders</p>
              <p className="text-[10px] text-slate-400 leading-tight mt-0.5">
                {lead.customer_reminders_disabled ? 'Off (Master is off)' : lead.customer_email_reminders_disabled ? 'Off' : 'On'}
              </p>
            </div>
            <Switch
              disabled={!!lead.customer_reminders_disabled}
              checked={!lead.customer_reminders_disabled && !lead.customer_email_reminders_disabled}
              onCheckedChange={(checked) => updateField("customer_email_reminders_disabled", !checked)}
            />
          </div>

          <div className="flex items-center justify-between gap-3 pl-6">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold text-slate-600 leading-tight">SMS Reminders</p>
              <p className="text-[10px] text-slate-400 leading-tight mt-0.5">
                {lead.customer_reminders_disabled ? 'Off (Master is off)' : lead.customer_sms_reminders_disabled ? 'Off' : 'On (also requires SMS consent)'}
              </p>
            </div>
            <Switch
              disabled={!!lead.customer_reminders_disabled}
              checked={!lead.customer_reminders_disabled && !lead.customer_sms_reminders_disabled}
              onCheckedChange={(checked) => updateField("customer_sms_reminders_disabled", !checked)}
            />
          </div>
        </div>
      </SidebarSection>

      {/* ── Schedule section ── */}
      <SidebarSection title="Schedule">
        {/* Appointment — the canonical appointments row (lead.appointment).
            Independent of the Follow-up below; each has its own editor/API. */}
        <InfoRow icon={Calendar}>
          <div className="flex-1 min-w-0">
            <AppointmentEditor
              key={`apt-${lead.appointment?.id || 'none'}-${lead.appointment?.calendar_sync_status || ''}`}
              lead={lead}
              onLeadUpdate={onLeadUpdate}
            />
          </div>
        </InfoRow>

        {/* Follow-up */}
        <div className="mt-3">
          <FollowUpScheduler key={`fup-${lead.follow_up_date}-${lead.follow_up_time}-${lead.follow_up_type}-${lead.follow_up_status}`} lead={lead} onLeadUpdate={onLeadUpdate} />
        </div>
      </SidebarSection>

      {/* ── Notes section ── */}
      {deals.length === 0 && (
        <SidebarSection title="Notes">
          <EditableField value={lead.notes || ""} onSave={v => updateField("notes", v)} editable>
            <p className="text-sm text-slate-600 leading-relaxed whitespace-pre-wrap min-h-[2rem]">
              {lead.notes || <span className="text-slate-400 italic">No notes yet</span>}
            </p>
          </EditableField>
        </SidebarSection>
      )}

      {/* ── Danger zone ── */}
      <div className="px-5 pt-6 pb-4 border-t-2 border-slate-100 mt-2">
        <p className="sidebar-section-header text-slate-300 mb-2">Danger Zone</p>
        <button onClick={handleDeleteLead} className="w-full flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-red-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors btn-compact border border-red-100 hover:border-red-200">
          <Trash2 className="w-3.5 h-3.5" /> Delete Lead
        </button>
      </div>
    </div>
  );
}

// ── Reusable sidebar section wrapper ────────────────────────────────────────
function SidebarSection({ title, children }) {
  return (
    <div className="border-t border-slate-100 px-5 py-3.5">
      <p className="sidebar-section-header mb-3">{title}</p>
      <div className="space-y-3.5">{children}</div>
    </div>
  );
}

/**
 * CRMField — single source of truth for every info row in the left sidebar.
 * icon + label stacked above value/children, all on a consistent grid.
 */
function CRMField({ label, icon: Icon, iconClass = "text-slate-400", children }) {
  return (
    <div className="flex items-start gap-3">
      <Icon className={`w-3.5 h-3.5 ${iconClass} flex-shrink-0 mt-[3px]`} />
      <div className="flex-1 min-w-0">
        <p className="crm-label">{label}</p>
        {children}
      </div>
    </div>
  );
}

// InfoRow kept for any external callers
function InfoRow({ icon: Icon, children, iconClass = "text-slate-400" }) {
  return (
    <div className="flex items-start gap-3">
      <Icon className={`w-3.5 h-3.5 ${iconClass} flex-shrink-0 mt-[3px]`} />
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  );
}

// ContactRow kept for any external callers
function ContactRow({ icon: Icon, children, iconClass = "text-slate-400" }) {
  return <InfoRow icon={Icon} iconClass={iconClass}>{children}</InfoRow>;
}

// ── Copy Button — copies a value to clipboard with a "Copied" toast ──────────
// Uses the shared lib/clipboard.js#copyToClipboard (modern Clipboard API
// with a legacy execCommand fallback for browsers/contexts where it's
// unavailable or rejects) rather than a bare navigator.clipboard.writeText
// call, so this stays correct on mobile and in every browser this CRM
// needs to support — see ContactInfoEditor.jsx's CopyBtn for the
// production incident that motivated extracting this shared helper.
function CopyButton({ value, label }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);

  const handleCopy = async (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (!value) return;
    try {
      await copyToClipboard(value);
      setCopied(true);
      toast({ title: `${label || 'Value'} copied`, duration: 1500 });
      setTimeout(() => setCopied(false), 1200);
    } catch (err) {
      toast({ title: `Couldn't copy ${(label || 'value').toLowerCase()} — please copy it manually`, variant: 'destructive', duration: 2500 });
    }
  };

  return (
    <Tip label={copied ? "Copied!" : `Copy ${label || ''}`.trim()} side="top">
      <button
        type="button"
        onClick={handleCopy}
        aria-label={`Copy ${label || ''}`.trim()}
        className="btn-compact flex items-center justify-center w-6 h-6 rounded text-slate-300 hover:text-amber-500 hover:bg-amber-50 transition-colors flex-shrink-0"
      >
        {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
      </button>
    </Tip>
  );
}

// ── EmailEditField — async save with loading/error state ────────────────────
function EmailEditField({ lead, updateField, composeEmail }) {
  const { toast } = useToast();
  const [isEditing, setIsEditing] = useState(false);
  const [val, setVal] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const handleSave = async () => {
    if (!val.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await updateField('email', val.trim());
      setIsEditing(false);
      setVal('');
      toast({ title: 'Email saved.', duration: 2000 });
    } catch (e) {
      setError(e?.message || 'Save failed. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  if (lead.email) {
    return (
      <div className="flex items-center justify-between gap-2 min-w-0">
        <TruncatedTooltip text={lead.email} className="crm-value flex-1 min-w-0" />
        <div className="flex items-center gap-1 flex-shrink-0">
          <Tip label={`Email ${lead.email}`} side="top">
                  <a href={`mailto:${lead.email}`} aria-label={`Email ${lead.email}`} className="crm-action-btn text-amber-700 hover:bg-amber-50 hover:border-amber-200"
              onClick={e => { e.preventDefault(); composeEmail(lead.email, e); }}>
              <Mail className="w-3 h-3" />
            </a>
          </Tip>
          <CopyButton value={lead.email} label="Email" />
        </div>
      </div>
    );
  }

  if (!isEditing) {
    return (
      <button onClick={() => { setVal(''); setError(null); setIsEditing(true); }}
        className="btn-compact flex items-center gap-1.5 text-xs text-slate-400 hover:text-amber-600 transition-colors group">
        <span className="crm-empty">—</span>
        <Pencil className="w-3 h-3 text-slate-300 group-hover:text-amber-500 transition-colors" />
      </button>
    );
  }

  return (
    <div className="space-y-1.5">
      <input
        type="email"
        value={val}
        onChange={e => { setVal(e.target.value); setError(null); }}
        onKeyDown={e => { if (e.key === 'Enter') handleSave(); if (e.key === 'Escape') setIsEditing(false); }}
        placeholder="email@example.com"
        autoFocus
        disabled={saving}
        className="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-amber-500 disabled:opacity-60"
      />
      {error && <p className="text-[11px] text-red-600 leading-tight">{error}</p>}
      <div className="flex gap-1.5">
        <button
          onClick={handleSave}
          disabled={saving || !val.trim()}
          className="flex-1 px-2 py-1 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded transition-colors disabled:opacity-50 flex items-center justify-center gap-1"
        >
          {saving && <RefreshCw className="w-3 h-3 animate-spin" />}
          {saving ? 'Saving...' : 'Save'}
        </button>
        <button
          onClick={() => { setIsEditing(false); setVal(''); setError(null); }}
          disabled={saving}
          className="flex-1 px-2 py-1 text-xs text-slate-600 border border-slate-200 rounded hover:bg-slate-50 transition-colors disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

// ── EditableField ────────────────────────────────────────────────────────────
// Defensive normalization: `options` must render as plain strings (used
// directly as React children/keys below). A caller accidentally passing
// objects (e.g. {id, display_name}) used to crash the entire page with
// "Objects are not valid as a React child" the moment the field was opened
// for editing — normalize instead of trusting every call site.
export function normalizeOptionLabel(o) {
  if (o == null) return '';
  if (typeof o === 'string' || typeof o === 'number') return String(o);
  if (typeof o === 'object') return String(o.display_name ?? o.label ?? o.name ?? o.value ?? '');
  return String(o);
}

export function EditableField({ label, value, onSave, type = "text", options = [], editable = false, showPencil = true, copyValue = null, copyLabel = null, children }) {
  const [isEditing, setIsEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const rawValue = (value === "—" || value === null || value === undefined) ? "" : String(value);
  // Maps a stored token to its canonical casing from `options`, case-
  // insensitively (e.g. a legacy "ADU / garage conversion" stored value must
  // match the canonical "ADU / Garage Conversion" checkbox). Without this, a
  // case/formatting difference between a stored value and the canonical
  // option it represents means the checkbox never shows as selected, AND
  // toggling that same checkbox later ADDS a second, differently-cased entry
  // instead of removing the existing one — silently duplicating the same
  // real-world type under two spellings. Falls back to the raw token when no
  // canonical equivalent exists in the current options list.
  const canonicalizeMulti = (raw) => {
    const normalized = options.map(normalizeOptionLabel).filter(Boolean);
    return normalized.find(o => o.toLowerCase() === raw.toLowerCase()) || raw;
  };
  const parseMulti = (v) => (v && v !== "—" ? String(v).split(",").map(x => x.trim()).filter(Boolean).map(canonicalizeMulti) : []);
  const [editVal, setEditVal] = useState(rawValue);
  const [selectedMulti, setSelectedMulti] = useState(() => type === "multiselect" ? parseMulti(value) : []);

  // Async-aware save: shows loading state, preserves edit values on error,
  // only exits edit mode on success. Prevents the "stuck Saving..." state.
  const handleSave = async () => {
    const saveVal = type === "multiselect" ? selectedMulti.join(", ") : editVal;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(saveVal);
      setIsEditing(false);
    } catch (e) {
      // Preserve entered values so the user can retry without re-typing.
      setSaveError(e?.message || 'Save failed. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  if (children && !isEditing) {
    const hasActions = copyValue || (editable && showPencil);
    return (
      <div onClick={() => editable && setIsEditing(true)} className={editable ? "cursor-pointer group" : ""}>
        {hasActions ? (
          <div className="flex items-center justify-between gap-2">
            <div className="flex-1 min-w-0">{children}</div>
            <div className="flex items-center gap-1 flex-shrink-0">
              {copyValue && <CopyButton value={copyValue} label={copyLabel} />}
              {editable && showPencil && <Pencil className="w-3 h-3 text-slate-300 group-hover:text-amber-500 transition-colors flex-shrink-0" />}
            </div>
          </div>
        ) : (
          <>{children}</>
        )}
      </div>
    );
  }

  const timeOptions = [];
  for (let h = 9; h < 19; h++) for (let m = 0; m < 60; m += 30)
    timeOptions.push(`${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}`);

  const fmt = (v) => {
    if (!v || v === "—") return "—";
    if (type === "date") return new Date(v + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    if (type === "time") { const [h,m] = v.split(":").map(Number); return `${h%12||12}:${String(m).padStart(2,"0")} ${h>=12?"PM":"AM"}`; }
    return v;
  };

  if (isEditing) return (
    <div className="space-y-1.5">
      {label && <p className="text-[10px] text-slate-400">{label}</p>}
      {type === "multiselect" ? (
        <div className="border border-slate-200 rounded-lg p-2 space-y-1.5 max-h-36 overflow-y-auto bg-white text-xs">
          {options.map(normalizeOptionLabel).filter(Boolean).map(o => (
            <label key={o} className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={selectedMulti.includes(o)} onChange={() => setSelectedMulti(p => p.includes(o) ? p.filter(x => x !== o) : [...p, o])} className="w-3.5 h-3.5 rounded" />
              {o}
            </label>
          ))}
        </div>
      ) : type === "select" ? (
        <select value={editVal} onChange={e => setEditVal(e.target.value)} className="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-amber-500">
          <option value="">— Select</option>
          {options.map(normalizeOptionLabel).filter(Boolean).map(o => <option key={o} value={o}>{o}</option>)}
        </select>
      ) : type === "date" ? (
        <input type="date" value={editVal} onChange={e => setEditVal(e.target.value)} className="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-amber-500" />
      ) : type === "time" ? (
        <select value={editVal} onChange={e => setEditVal(e.target.value)} className="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-amber-500">
          <option value="">— Time</option>
          {timeOptions.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      ) : type === "number" ? (
        <input type="number" value={editVal} onChange={e => setEditVal(e.target.value)} className="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-amber-500" />
      ) : (
        <textarea value={editVal} onChange={e => setEditVal(e.target.value)} className="w-full border border-slate-200 rounded-lg px-2 py-1.5 text-xs focus:outline-none focus:border-amber-500 resize-none" rows={3} />
      )}
      {saveError && <p className="text-[11px] text-red-600 leading-tight flex items-center gap-1"><AlertCircle className="w-3 h-3" />{saveError}</p>}
      <div className="flex gap-1.5">
        <button onClick={handleSave} disabled={saving} className="flex-1 px-2 py-1 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded transition-colors disabled:opacity-50 flex items-center justify-center gap-1">
          {saving && <RefreshCw className="w-3 h-3 animate-spin" />}
          {saving ? 'Saving...' : 'Save'}
        </button>
        <button onClick={() => { setEditVal(rawValue); setSelectedMulti(parseMulti(value)); setSaveError(null); setIsEditing(false); }} disabled={saving} className="flex-1 px-2 py-1 text-xs text-slate-600 border border-slate-200 rounded hover:bg-slate-50 transition-colors disabled:opacity-50">Cancel</button>
      </div>
    </div>
  );

  return (
    <div onClick={() => editable && setIsEditing(true)} className={editable ? "cursor-pointer group" : ""}>
      {label && <p className="text-[10px] text-slate-400 mb-0.5">{label}</p>}
      <div className="flex items-center justify-between rounded hover:bg-slate-50 transition-colors">
        {type === "multiselect" && value ? (
          <div className="flex flex-wrap gap-1">
            {String(value).split(",").map((v, i) => (
              <span key={i} className="text-[11px] bg-amber-50 text-amber-800 px-1.5 py-0.5 rounded">{v.trim()}</span>
            ))}
          </div>
        ) : (
          <p className="text-xs text-slate-800">{fmt(rawValue) || <span className="text-slate-400">—</span>}</p>
        )}
        {editable && showPencil && <Pencil className="w-3 h-3 text-slate-300 group-hover:text-amber-500 opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0" />}
      </div>
    </div>
  );
}

// ── Edit Name Button + Modal ─────────────────────────────────────────────────
function EditNameButton({ lead, onSave }) {
  const [open, setOpen] = useState(false);
  const [firstName, setFirstName] = useState(lead.first_name || '');
  const [lastName, setLastName] = useState(lead.last_name || '');
  const [saving, setSaving] = useState(false);

  const handleOpen = (e) => {
    e.stopPropagation();
    setFirstName(lead.first_name || '');
    setLastName(lead.last_name || '');
    setOpen(true);
  };

  const handleSave = async () => {
    if (!firstName.trim()) return;
    setSaving(true);
    await onSave(firstName.trim(), lastName.trim());
    setSaving(false);
    setOpen(false);
  };

  return (
    <>
      <Tip label="Edit name">
        <button
          onClick={handleOpen}
          aria-label="Edit name"
          className="btn-compact flex items-center justify-center w-6 h-6 rounded hover:bg-amber-50 text-slate-300 hover:text-amber-500 transition-colors flex-shrink-0"
        >
          <Pencil className="w-3 h-3" />
        </button>
      </Tip>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm" onClick={() => setOpen(false)}>
          <div className="bg-white rounded-xl shadow-xl border border-slate-200 w-full max-w-sm p-5 space-y-4" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">Edit Name</h3>
              <button onClick={() => setOpen(false)} className="btn-compact p-1.5 text-slate-400 hover:text-slate-600 rounded-lg hover:bg-slate-100 transition-colors">✕</button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="text-xs font-semibold text-slate-500 uppercase tracking-wide block mb-1">First Name</label>
                <input
                  type="text"
                  value={firstName}
                  onChange={e => setFirstName(e.target.value)}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20"
                  autoFocus
                  onKeyDown={e => e.key === 'Enter' && handleSave()}
                />
              </div>
              <div>
                <label className="text-xs font-semibold text-slate-500 uppercase tracking-wide block mb-1">Last Name</label>
                <input
                  type="text"
                  value={lastName}
                  onChange={e => setLastName(e.target.value)}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-500/20"
                  onKeyDown={e => e.key === 'Enter' && handleSave()}
                />
              </div>
            </div>
            <div className="flex gap-2 pt-1">
              <button
                onClick={handleSave}
                disabled={saving || !firstName.trim()}
                className="flex-1 py-2.5 text-sm font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded-lg transition-colors disabled:opacity-50"
              >
                {saving ? 'Saving…' : 'Save'}
              </button>
              <button
                onClick={() => setOpen(false)}
                className="flex-1 py-2.5 text-sm font-semibold text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ── Mobile Integration Actions — always-visible 2×2 icon grid ────────────────
function MobileIntegrationActions({ lead, onLeadUpdate }) {
  const [calendarState, setCalendarState] = useState({ loading: false, result: null });
  const [contactState, setContactState] = useState({ loading: false, result: null });
  const [estimateState, setEstimateState] = useState({ loading: false, result: null });
  const [reminderState, setReminderState] = useState({ loading: false, result: null });

  // [DEBUG v2.1] proves the updated (backend-driven) component is executing.
  // Remove after Android build verification is confirmed.
  console.log('[MobileIntegrationActions] v2.1 mounted — backend-driven path', {
    leadId: lead.id,
    contactSyncStatus: lead.google_contact_sync_status,
    hasContactResourceName: !!lead.google_contact_resource_name,
    remindersDisabled: !!lead.customer_reminders_disabled,
  });

  // Customer reminders + calendar are keyed to the canonical appointment.
  const apptDate = lead.appointment_date;
  const today = new Date().toISOString().slice(0, 10);

  const runAction = async (key, fn) => {
    const setter = { calendar: setCalendarState, contact: setContactState, estimate: setEstimateState, reminder: setReminderState }[key];
    setter({ loading: true, result: null });
    try {
      const msg = await fn();
      setter({ loading: false, result: { ok: true, msg } });
    } catch (e) {
      setter({ loading: false, result: { ok: false, msg: friendlyFnError(e) } });
    }
  };

  const actions = [
    {
      key: 'calendar',
      label: 'Calendar',
      icon: Calendar,
      state: calendarState,
      synced: !!lead.google_event_id,
      run: () => runAction('calendar', async () => {
        // Railway-owned calendar sync — service account creates the event server-side.
        // No browser-side Google Calendar OAuth connector, no Base44.
        if (!lead.appointment_date) throw new Error('No appointment set for this lead — schedule it in Schedule → Appointment.');
        const res = await railwayLeads.syncCalendar(lead.id);
        if (res?.success === false) throw new Error(res?.error || 'Calendar sync failed');
        // Refresh lead to pick up updated google_event_id / sync_status
        try {
          const updated = await railwayLeads.getByExternal(lead.id);
          if (updated?.lead) onLeadUpdate(updated.lead);
        } catch { /* non-critical */ }
        return 'Calendar sync queued for the current appointment';
      }),
    },
    {
      key: 'contact',
      label: 'Contact',
      icon: User,
      state: contactState,
      synced: !!lead.google_contact_resource_name && lead.google_contact_sync_status === 'synced',
      error: lead.google_contact_sync_status === 'error',
      pending: lead.google_contact_sync_status === 'pending',
      run: () => runAction('contact', async () => {
        // Railway-owned contact sync — service account creates the contact server-side.
        // No Base44 syncSingleContactToGoogle function call.
        const res = await railwayLeads.syncContact(lead.id);
        if (res?.success === false) throw new Error(res?.error || 'Contact sync failed');
        // Refresh lead to pick up updated google_contact_sync_status / resource_name
        try {
          const updated = await railwayLeads.getByExternal(lead.id);
          if (updated?.lead) onLeadUpdate(updated.lead);
        } catch { /* non-critical */ }
        return res?.status === 'pending' ? 'Contact marked for sync' : 'Contact synced';
      }),
    },
    {
      key: 'estimate',
      label: 'Estimate',
      icon: FileText,
      state: estimateState,
      synced: false,
      run: () => runAction('estimate', async () => {
        const { railwayRequest } = await import('@/lib/railwayClient');
        const data = await railwayRequest('/qb/sync-lead-estimates', { leadId: lead.id });
        if (data?.success === false) throw new Error(data?.error || 'Sync failed');
        return data?.message || 'Estimates synced';
      }),
    },
    {
      key: 'reminder',
      label: 'Reminder',
      icon: Mail,
      state: reminderState,
      synced: false,
      // Disabled only when customer opted out or no upcoming appointment — NOT
      // based on a browser-side Gmail connector check. Reminders are delivered
      // by the existing sendManualReminder backend function (Gmail API, server-side).
      disabled: !apptDate || apptDate < today || !!lead.customer_reminders_disabled,
      run: () => runAction('reminder', async () => {
        // [DEBUG v2.1] proves the reminder action takes the backend path (not connector).
        console.log('[MobileIntegrationActions] reminder action → sendManualReminder (backend)', { leadId: lead.id });
        // Uses existing sendManualReminder backend function — sends staff + customer
        // reminder emails via the Gmail API path (server-side). Never checks a
        // browser-side connector, so never shows "Gmail not connected."
        const { sendManualReminder } = await import('@/lib/emailTransport');
        const res = await sendManualReminder(lead.id);
        if (res.data?.success === false) throw new Error(res.data?.error || res.data?.message || 'Reminder failed');
        return res.data?.message || 'Reminder sent';
      }),
    },
  ];

  return (
    <div className="bg-white rounded-xl border border-slate-100 shadow-sm p-3">
      <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider mb-2.5 px-1">Integration Actions</p>
      <div className="grid grid-cols-2 gap-2">
        {actions.map(({ key, label, icon: Icon, state, synced, error, pending, disabled, run }) => {
          const isLoading = state.loading;
          const result = state.result;
          const hasError = result && !result.ok;
          const hasSuccess = result && result.ok;
          // A failed action never disables the card — it stays tappable for retry.
          // Only the underlying disabled condition (no appt / opted out) blocks taps.
          const isDisabled = !!disabled && !hasError;
          const statusText = isLoading
            ? 'Running…'
            : hasError
            ? 'Failed — tap to retry'
            : hasSuccess
            ? 'Done ✓'
            : disabled
            ? 'Reminder disabled'
            : error
            ? 'Sync failed'
            : pending
            ? 'Syncing…'
            : synced
            ? '✓ Synced'
            : 'Tap to run';
          return (
            <div key={key} className="flex flex-col gap-1">
              <button
                onClick={run}
                disabled={isLoading || isDisabled}
                className={`flex items-center gap-2.5 px-3 py-2.5 rounded-xl border transition-all disabled:opacity-40 ${
                  hasError
                    ? 'border-red-200 bg-red-50'
                    : hasSuccess
                    ? 'border-emerald-200 bg-emerald-50'
                    : error
                    ? 'border-red-100 bg-red-50/50'
                    : synced
                    ? 'border-emerald-100 bg-emerald-50/50 hover:bg-emerald-50'
                    : 'border-slate-200 bg-slate-50 hover:bg-white hover:border-amber-300'
                }`}
              >
                <div className={`flex items-center justify-center w-7 h-7 rounded-lg flex-shrink-0 ${
                  hasError ? 'bg-red-100' : hasSuccess ? 'bg-emerald-100' : error ? 'bg-red-100' : synced ? 'bg-emerald-100' : 'bg-white border border-slate-200'
                }`}>
                  {isLoading
                    ? <RefreshCw className="w-3.5 h-3.5 text-slate-400 animate-spin" />
                    : <Icon className={`w-3.5 h-3.5 ${hasError ? 'text-red-500' : hasSuccess ? 'text-emerald-600' : error ? 'text-red-500' : synced ? 'text-emerald-600' : 'text-slate-500'}`} />
                  }
                </div>
                <div className="min-w-0 text-left">
                  <p className={`text-xs font-semibold leading-tight ${hasError ? 'text-red-700' : hasSuccess ? 'text-emerald-700' : error ? 'text-red-700' : 'text-slate-700'}`}>
                    {label}
                  </p>
                  <p className={`text-[10px] leading-tight truncate ${hasError ? 'text-red-500' : hasSuccess ? 'text-emerald-600' : 'text-slate-400'}`}>
                    {statusText}
                  </p>
                </div>
              </button>
              {result && (
                <p className={`text-[10px] px-1 leading-snug ${result.ok ? 'text-emerald-600' : 'text-red-500'}`}>
                  {result.msg}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Admin Calendar Repair Button ──────────────────────────────────────────────
function AdminCalendarRepairButton() {
  const [state, setState] = useState({ loading: false, result: null });

  const run = async () => {
    setState({ loading: true, result: null });
    try {
      const { railwayRequest } = await import('@/lib/railwayClient');
      const data = await railwayRequest('/calendar/repair-missing-events', {});
      setState({ loading: false, result: { ok: true, data } });
    } catch (e) {
      setState({ loading: false, result: { ok: false, msg: 'Calendar repair requires Railway to be configured.' } });
    }
  };

  return (
    <div className="bg-white rounded-lg border border-slate-200 p-3">
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="text-xs font-semibold text-slate-700">Repair Missing Calendar Events</p>
        <p className="text-[11px] text-slate-400 mt-0.5">Scans all future meetings</p>
      </div>
      <button
        onClick={run}
        disabled={state.loading}
        className="flex-shrink-0 inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 hover:bg-amber-100 hover:border-amber-300 rounded-md transition-colors disabled:opacity-50"
        style={{ minHeight: 'unset', minWidth: 'unset' }}
      >
        <RefreshCw className={`w-3 h-3 ${state.loading ? 'animate-spin' : ''}`} />
        {state.loading ? 'Scanning…' : 'Run Audit'}
      </button>
    </div>
      {state.result && (
        <div className={`text-[11px] rounded-lg px-3 py-2 ${state.result.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-600'}`}>
          {state.result.ok ? (
            <>
              <p className="font-semibold">{state.result.data?.summary}</p>
              {state.result.data?.details?.missingEmail?.length > 0 && (
                <p className="mt-1 text-amber-700">⚠️ Missing email (non-blocking): {state.result.data.details.missingEmail.map(l => l.name).join(', ')}</p>
              )}
              {state.result.data?.details?.failed?.length > 0 && (
                <p className="mt-1 text-red-600">✗ Failed: {state.result.data.details.failed.map(l => `${l.name} (${l.error})`).join(', ')}</p>
              )}
            </>
          ) : (
            <p>Error: {state.result.msg}</p>
          )}
        </div>
      )}
    </div>
  );
}

// ── Reminder activity formatter — converts raw internal idempotency keys ──────
// to human-readable text for the activity feed. Handles both Base44 legacy
// ("REMINDER_SENT:reminder:...") and Railway current ("Reminder sent: reminder:...")
// formats, plus phone-call and test reminder variants.
function formatActivityContent(content) {
  if (!content) return content;

  // REMINDER_SENT:reminder:<leadId>:<windowKey>:<date>  (Base44 legacy)
  // Reminder sent: reminder:<leadId>:<windowKey>:<date>  (Railway current)
  const reminderMatch = content.match(/^(?:REMINDER_SENT:|Reminder sent:\s*)reminder:[^:]+:([^:]+)/);
  if (reminderMatch) {
    const windowKey = reminderMatch[1];
    const windowLabel = { '48h': '48 hours', '24h': '24 hours', '12h': '12 hours', '2h': '2 hours', '30min': '30 minutes' }[windowKey] || windowKey;
    return `Automated reminder sent (${windowLabel} before appointment)`;
  }

  // PHONE_REMINDER_SENT:...
  if (content.startsWith('PHONE_REMINDER_SENT:')) {
    return 'Automated phone call reminder sent';
  }

  // REMINDER_TEST_SENT:...
  if (content.startsWith('REMINDER_TEST_SENT:')) {
    return 'Test reminder sent';
  }

  // System: <windowName> reminder sent  (Base44 sendAppointmentReminders plural)
  if (content.startsWith('System: ') && content.endsWith(' reminder sent')) {
    return 'Automated ' + content.replace('System: ', '');
  }

  return content;
}

// ── Activity Card — modern feed style with edit support ───────────────────────
// GmailStatusBanner — surfaces the ACTUAL result of the live Gmail
// correspondence fetch directly on the page, so a real failure (e.g. an
// OAuth scope/authorization error) is visible without DevTools or a
// server-log lookup. Silent (renders nothing) for 'ok', 'no_email_on_file',
// or while still loading (gmailStatus === null) — only a genuine failure
// needs the reader's attention.
export function GmailStatusBanner({ gmailStatus }) {
  if (!gmailStatus || gmailStatus.status !== 'unavailable') return null;
  return (
    <div className="mb-3 flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
      <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
      <div>
        <p className="text-xs font-semibold text-amber-800">Gmail correspondence could not be loaded</p>
        <p className="text-[11px] text-amber-700 mt-0.5">{gmailStatus.error || 'Unknown error'}</p>
      </div>
    </div>
  );
}

export function ActivityCard({ activity, currentUser, onUpdated, onDeleted }) {
  const [isEditing, setIsEditing] = useState(false);
  const [editContent, setEditContent] = useState(activity.content);
  const [saving, setSaving] = useState(false);

  const cfg = {
    note:    { dot: "bg-blue-400",   label: "Note",         color: "text-blue-600"   },
    call:    { dot: "bg-green-500",  label: "Call",         color: "text-green-700"  },
    email:   { dot: "bg-amber-400",  label: "Email",        color: "text-amber-700"  },
    sms:     { dot: "bg-blue-600",   label: "Text Message", color: "text-blue-800"   },
    task:    { dot: "bg-amber-400",  label: "Task",         color: "text-amber-600"  },
    meeting: { dot: "bg-purple-400", label: "Meeting",      color: "text-purple-700" },
  }[activity.type] || { dot: "bg-slate-300", label: activity.type, color: "text-slate-500" };

  const callOutcome = activity.metadata?.call_outcome;
  const emailSubject = activity.metadata?.email_subject;

  // SMS (lib/smsActivityAdapter.js — sms_messages merged into this feed,
  // never a mirror activities row) carries its own direction/status/error
  // metadata, distinct from Gmail's gmailMeta below.
  const smsMeta = activity.type === "sms" ? activity.metadata : null;
  const SMS_STATUS_LABEL = { accepted: "Queued", queued: "Queued", sending: "Queued", sent: "Sent", delivered: "Delivered", failed: "Failed", undelivered: "Undelivered", canceled: "Canceled", receiving: "Received", received: "Received" };

  // Real Gmail correspondence (routes/leadEmails.js) carries direction/
  // participants/attachment/thread metadata the older manual-sync path
  // (EmailSyncPanel) never set — render it when present, without changing
  // how a plain manually-logged "email" activity (no metadata.direction)
  // displays.
  const gmailMeta = activity.type === "email" && activity.source === "gmail" && activity.metadata?.direction ? activity.metadata : null;

  const ts = new Date(activity.timestamp);
  const dateStr = ts.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const timeStr = ts.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

  // System-generated entries (REMINDER_SENT:, etc.) are not editable
  const isSystemEntry = activity.content?.startsWith("REMINDER_SENT:") ||
    activity.content?.startsWith("Reminder sent: reminder:") ||
    activity.content?.startsWith("PHONE_REMINDER_SENT:") ||
    activity.content?.startsWith("REMINDER_TEST_SENT:") ||
    (activity.content?.startsWith("System: ") && activity.content?.endsWith(" reminder sent")) ||
    activity.author === "System" || activity.author === "System-Test";

  // Permission: admin can edit any; others can edit their own. SMS entries
  // are never editable/deletable here — they are a read-through of
  // sms_messages (routes/sms.js), not an activities row at all; editing one
  // would have nothing real to write to.
  const canEdit = activity.type !== "sms" && !isSystemEntry && currentUser && (
    currentUser.role === "admin" ||
    currentUser.role === "manager" ||
    currentUser.full_name === activity.author ||
    currentUser.email === activity.author
  );

  const handleSave = async () => {
    if (!editContent.trim()) return;
    setSaving(true);
    try {
      const res = await railwayActivities.update(activity.id, {
        content: editContent.trim(),
        metadata: { ...(activity.metadata || {}), edited_at: new Date().toISOString() },
      });
      setSaving(false);
      setIsEditing(false);
      onUpdated?.(res?.activity || { ...activity, content: editContent.trim(), metadata: { ...(activity.metadata || {}), edited_at: new Date().toISOString() } });
    } catch (e) {
      setSaving(false);
      console.error('Failed to update activity:', e);
    }
  };

  const handleDelete = async () => {
    if (!confirm("Delete this activity entry?")) return;
    try {
      await railwayActivities.remove(activity.id);
      onDeleted?.(activity.id);
    } catch (e) {
      console.error('Failed to delete activity:', e);
    }
  };

  const editedAt = activity.metadata?.edited_at;

  return (
    <div className="group flex gap-4 py-5 px-0 border-l-2 border-l-slate-200 group-last:border-l-transparent pl-4">
      {/* Timeline dot */}
      <div className="flex flex-col items-start pt-0.5 flex-shrink-0 -ml-5">
        <div className={`w-3 h-3 rounded-full ${cfg.dot} border-2 border-white`} />
      </div>

      {/* Content */}
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline justify-between gap-2 mb-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`text-xs font-bold ${cfg.color} uppercase tracking-wide`}>{cfg.label}</span>
            {callOutcome && (
              <span className="text-[10px] text-slate-500 bg-slate-100 px-2 py-0.5 rounded-full font-medium">{callOutcome}</span>
            )}
            {emailSubject && (
              <span className="text-[10px] text-slate-500 italic truncate max-w-[180px]">"{emailSubject}"</span>
            )}
            {gmailMeta && (
              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                gmailMeta.direction === "outbound" ? "bg-slate-100 text-slate-600" : "bg-amber-100 text-amber-700"
              }`}>
                {gmailMeta.direction === "outbound" ? "Sent" : "Received"}
              </span>
            )}
            {gmailMeta?.has_attachment && (
              <Paperclip className="w-3 h-3 text-slate-400" aria-label="Has attachment" />
            )}
            {smsMeta && (
              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                smsMeta.direction === "outbound" ? "bg-slate-100 text-slate-600" : "bg-blue-100 text-blue-700"
              }`}>
                {smsMeta.direction === "outbound" ? "Sent" : "Received"}
              </span>
            )}
            {smsMeta && smsMeta.direction === "outbound" && (
              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                smsMeta.status === "delivered" ? "bg-emerald-100 text-emerald-700"
                  : (smsMeta.status === "failed" || smsMeta.status === "undelivered" || smsMeta.status === "canceled") ? "bg-red-100 text-red-600"
                  : "bg-slate-100 text-slate-500"
              }`}>
                {SMS_STATUS_LABEL[smsMeta.status] || smsMeta.status}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 flex-shrink-0">
            <span className="text-[10px] text-slate-400 whitespace-nowrap">{dateStr} at {timeStr}</span>
            {canEdit && !isEditing && (
              <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                <Tip label="Edit note">
                  <button
                    onClick={() => { setEditContent(activity.content); setIsEditing(true); }}
                    aria-label="Edit note"
                    className="btn-compact p-1 text-slate-400 hover:text-amber-600 hover:bg-amber-50 rounded transition-colors"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                </Tip>
                <Tip label="Delete note">
                  <button
                    onClick={handleDelete}
                    aria-label="Delete note"
                    className="btn-compact p-1 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded transition-colors"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </Tip>
              </div>
            )}
          </div>
        </div>

        {isEditing ? (
          <div className="space-y-2">
            <textarea
              value={editContent}
              onChange={e => setEditContent(e.target.value)}
              className="w-full border border-amber-300 rounded-lg p-2 text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 resize-none multiline-text bg-amber-50/30"
              rows={Math.max(3, editContent.split('\n').length)}
              autoFocus
            />
            <div className="flex gap-1.5">
              <button
                onClick={handleSave}
                disabled={saving || !editContent.trim()}
                className="px-3 py-1 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded transition-colors disabled:opacity-50"
              >
                {saving ? "Saving…" : "Save"}
              </button>
              <button
                onClick={() => { setIsEditing(false); setEditContent(activity.content); }}
                className="px-3 py-1 text-xs text-slate-600 border border-slate-200 rounded hover:bg-slate-50 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <p className="text-sm text-slate-700 leading-relaxed whitespace-pre-wrap mb-1.5">{formatActivityContent(activity.content)}</p>
        )}

        {gmailMeta && (
          <div className="mb-1.5 space-y-0.5">
            <p className="text-[10px] text-slate-400 truncate">
              <span className="font-semibold">{gmailMeta.direction === "outbound" ? "To" : "From"}:</span>{" "}
              {gmailMeta.direction === "outbound" ? gmailMeta.to : gmailMeta.from}
            </p>
            {gmailMeta.snippet && (
              <p className="text-xs text-slate-500 leading-relaxed line-clamp-2 whitespace-pre-wrap">{gmailMeta.snippet}</p>
            )}
            {gmailMeta.gmail_message_id && (
              <a
                href={`https://mail.google.com/mail/u/0/#all/${gmailMeta.gmail_message_id}`}
                target="_blank" rel="noreferrer"
                className="inline-flex items-center gap-1 text-[10px] font-semibold text-blue-600 hover:text-blue-800"
              >
                <ExternalLink className="w-2.5 h-2.5" /> Open in Gmail
              </a>
            )}
          </div>
        )}

        {smsMeta && (smsMeta.status === "failed" || smsMeta.status === "undelivered") && smsMeta.error_message && (
          <p className="text-[10px] text-red-500 mb-1">{smsMeta.error_message}{smsMeta.error_code ? ` (${smsMeta.error_code})` : ''}</p>
        )}
        {smsMeta?.keyword && (
          <p className="text-[10px] text-slate-500 mb-1 font-semibold">Keyword: {smsMeta.keyword}</p>
        )}

        <div className="flex items-center gap-2 flex-wrap mt-1">
          {activity.author && (
            <p className="text-[10px] text-slate-400">{activity.author}</p>
          )}
          {editedAt && (
            <span className="text-[10px] text-slate-400 italic">
              · edited {new Date(editedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })} at {new Date(editedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}