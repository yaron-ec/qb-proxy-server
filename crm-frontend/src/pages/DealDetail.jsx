import { useState, useEffect } from "react";
import { useParams, useNavigate } from "react-router-dom";
import * as railwayDeals from "@/api/railway/deals";
import * as railwayLeads from "@/api/railway/leads";
import * as railwayInvoices from "@/api/railway/invoices";
import { TrendingUp, LayoutDashboard, FileText, Briefcase, Clock, PieChart, AlertCircle } from "lucide-react";
import AddNewProjectModal from "@/components/AddNewProjectModal";
import AddAddendumModal from "@/components/AddAddendumModal";
import { useAuth } from "@/lib/AuthContext";
import { TabBar } from "@/components/DesignSystem";
import { deriveStageFromPayments } from "@/components/DealPaymentPanel";
import DealHeader from "@/components/dealdetail/DealHeader";
import OverviewTab from "@/components/dealdetail/OverviewTab";
import FinancialsTab from "@/components/financials/FinancialsTab";
import DocumentsTab from "@/components/dealdetail/DocumentsTab";
import ProjectTab from "@/components/dealdetail/ProjectTab";
import ActivityTab from "@/components/dealdetail/ActivityTab";

const DEAL_TO_LEAD_MAP = {
  assigned_rep: "assigned_rep",
  project_type: "project_type",
  property_address: "property_address",
  sold_date: "sold_date",
  notes: "notes",
  amount: "estimated_value",
};

const TABS = [
  { id: "overview",   label: "Overview",   icon: LayoutDashboard },
  { id: "financials", label: "Financials", icon: PieChart },
  { id: "documents",  label: "Documents",  icon: FileText },
  { id: "project",    label: "Project",    icon: Briefcase },
  { id: "activity",   label: "Activity",   icon: Clock },
];

export default function DealDetail() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [deal, setDeal] = useState(null);
  const [lead, setLead] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(null);
  const [savedMsg, setSavedMsg] = useState(null);
  const [showAddProject, setShowAddProject] = useState(false);
  const [showAddAddendum, setShowAddAddendum] = useState(false);
  const [addendumRefreshKey, setAddendumRefreshKey] = useState(0);
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [invoices, setInvoices] = useState([]);
  const [activeTab, setActiveTab] = useState("overview");
  const [loadError, setLoadError] = useState(null);
  // Distinguishes "this deal genuinely has no lead_id" from "it has a
  // lead_id but fetching that lead failed/was denied" — e.g. a cross-model
  // authorization divergence where lib/dealModel.js#canAccessDeal grants
  // this deal (candidate/created_by match) but routes/leads.js's
  // resolveOwnerScope denies the linked lead itself. Both previously
  // collapsed into the same `lead: null` via a bare `.catch(() => null)`,
  // showing the same "No lead linked" message for a genuine non-link as for
  // a masked authorization failure.
  const [leadLoadError, setLeadLoadError] = useState(false);

  // Refresh deal + lead data after QB actions
  const refreshLead = async () => {
    try {
      const dealRes = await railwayDeals.get(id);
      const d = dealRes?.deal || dealRes;
      let leadFailed = false;
      const leadRes = d.lead_id ? await railwayLeads.get(d.lead_id).catch(() => { leadFailed = true; return null; }) : null;
      const leadData = leadRes?.lead || null;
      if (leadData) setLead(leadData);
      setLeadLoadError(!!d.lead_id && leadFailed);
      if (d) setDeal(d);
    } catch { /* non-critical */ }
  };

  // Load deal — Railway API: deal + lead + invoices in parallel
  useEffect(() => {
    (async () => {
      try {
        const dealRes = await railwayDeals.get(id);
        const d = dealRes?.deal || dealRes;
        let leadFailed = false;
        const leadRes = d.lead_id ? await railwayLeads.get(d.lead_id).catch(() => { leadFailed = true; return null; }) : null;
        const leadData = leadRes?.lead || null;
        setLeadLoadError(!!d.lead_id && leadFailed);
        let invoices = [];
        if (d.lead_id) {
          try {
            const invRes = await railwayInvoices.list({ lead_id: d.lead_id });
            invoices = invRes.items || [];
          } catch {}
        }
        const suggested = deriveStageFromPayments(d);
        let finalDeal = d;
        if (suggested && !d.stage_override && d.stage !== suggested) {
          try {
            const updateRes = await railwayDeals.update(id, { stage: suggested });
            finalDeal = updateRes?.deal || updateRes;
          } catch {}
        }
        setDeal(finalDeal);
        setLead(leadData);
        setInvoices(invoices.sort((a, b) => new Date(b.created_date) - new Date(a.created_date)));
        setLoading(false);
      } catch (err) {
        // Distinguish 403 (authorization) and 404 (not found) from other errors.
        // 403 must NOT render as "Deal not found" — it masks auth defects.
        setDeal(null);
        setLoadError(err);
        setLoading(false);
      }
    })();
  }, [id]);

  // Reload invoices when deal changes (no Base44 realtime — polling on tab switch)
  useEffect(() => {
    if (!deal?.lead_id) return;
    const loadInvoices = async () => {
      try {
        const invRes = await railwayInvoices.list({ lead_id: deal.lead_id });
        const invs = invRes.items || [];
        setInvoices(invs.sort((a, b) => new Date(b.created_date) - new Date(a.created_date)));
      } catch { /* non-critical */ }
    };
    loadInvoices();
  }, [deal?.lead_id]);

  const [fieldError, setFieldError] = useState(null);

  const updateField = async (field, value) => {
    const prevDeal = deal;
    setDeal(prev => ({ ...prev, [field]: value }));
    setSaving(field);
    setFieldError(null);
    try {
      const updateRes = await railwayDeals.update(id, { [field]: value });
      const updatedDeal = updateRes?.deal || updateRes;
      setDeal(updatedDeal);
      // If this field maps to a lead field, update the lead too
      const leadField = DEAL_TO_LEAD_MAP[field];
      if (leadField && lead?.id) {
        try {
          const leadUpdateRes = await railwayLeads.update(lead.id, { [leadField]: value });
          const updatedLead = leadUpdateRes?.lead || leadUpdateRes;
          if (updatedLead) setLead(updatedLead);
        } catch (leadErr) {
          // Non-critical: deal saved, lead sync failed. Show a soft warning.
          console.warn('[DealDetail] lead field sync failed:', leadErr.message);
        }
      }
      setSavedMsg("Saved");
      setTimeout(() => setSavedMsg(null), 2000);
    } catch (err) {
      // Revert the optimistic update so the UI reflects the actual saved state.
      setDeal(prevDeal);
      setFieldError(err?.message || 'Save failed. Please try again.');
      setTimeout(() => setFieldError(null), 5000);
    } finally {
      setSaving(null);
    }
  };

  const handleDeleteDeal = async () => {
    if (!window.confirm("Delete this project only?\n\n(This will not affect the customer or other projects)")) return;
    try {
      await railwayDeals.remove(id);
      navigate("/deals");
    } catch (err) {
      alert("Failed to delete deal: " + err.message);
    }
  };

  const handleAddProjectSuccess = () => {
    setShowAddProject(false);
    // Multi-deal detection via Railway API
    railwayDeals.list({ lead_id: lead.id }).then(res => {
      const deals = res.items || [];
      if (deals.length > 1) {
        const newestDeal = deals.sort((a, b) => new Date(b.created_date) - new Date(a.created_date))[0];
        if (newestDeal.id !== id) navigate(`/deals/${newestDeal.id}`);
      }
    }).catch(() => {});
  };

  const handleAddAddendumSuccess = () => {
    setShowAddAddendum(false);
    // Bump the refresh signal so AddendumPanel re-fetches GET /:id/addendums
    // immediately — this deal's own row doesn't change when a SIBLING deal
    // is linked to it (parent_deal_id is set on the sibling, not here), so
    // there is no deal-field change for a child effect to react to.
    setAddendumRefreshKey((k) => k + 1);
  };

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center bg-slate-50">
        <div className="w-10 h-10 border-4 border-slate-200 border-t-amber-500 rounded-full animate-spin"></div>
      </div>
    );
  }

  if (loadError?.status === 403) {
    return (
      <div className="h-full flex flex-col items-center justify-center bg-slate-50 gap-3 px-6 text-center">
        <AlertCircle className="w-12 h-12 text-amber-500" />
        <p className="text-base font-semibold text-slate-700">Access denied</p>
        <p className="text-sm text-slate-500">You do not have permission to view this deal. Contact an admin if you believe this is an error.</p>
      </div>
    );
  }

  if (loadError?.status === 401) {
    return (
      <div className="h-full flex flex-col items-center justify-center bg-slate-50 gap-3 px-6 text-center">
        <AlertCircle className="w-12 h-12 text-blue-500" />
        <p className="text-base font-semibold text-slate-700">Session expired</p>
        <p className="text-sm text-slate-500">Please sign in again to continue.</p>
      </div>
    );
  }

  if (loadError && !deal) {
    // 500, network errors (503), or any other failure — NEVER show "Deal not
    // found" for these. "Deal not found" is reserved for 404 (actual missing
    // resource). A 503 network error was previously misclassified as "Deal not
    // found" because the check only matched status === 500 exactly.
    const isServerError = (loadError?.status >= 500) || !loadError?.status;
    return (
      <div className="h-full flex flex-col items-center justify-center bg-slate-50 gap-3 px-6 text-center">
        <AlertCircle className="w-12 h-12 text-red-500" />
        <p className="text-base font-semibold text-slate-700">
          {isServerError ? 'Error loading deal' : 'Deal not found'}
        </p>
        <p className="text-sm text-slate-500">
          {isServerError
            ? `An error occurred while loading this deal. ${loadError?.message || 'Please try again or contact support.'}`
            : 'This deal may have been deleted or does not exist.'}
        </p>
        {isServerError && loadError?.status && (
          <p className="text-xs text-slate-400 mt-1">HTTP {loadError.status}</p>
        )}
      </div>
    );
  }

  if (!deal) {
    return (
      <div className="h-full flex flex-col items-center justify-center bg-slate-50 gap-3">
        <TrendingUp className="w-12 h-12 text-slate-300" />
        <p className="text-base font-semibold text-slate-600">Deal not found</p>
      </div>
    );
  }

  return (
    <>
      {showAddProject && lead && (
        <AddNewProjectModal lead={lead} currentDeal={deal} onClose={() => setShowAddProject(false)} onSuccess={handleAddProjectSuccess} />
      )}
      {showAddAddendum && lead && (
        <AddAddendumModal deal={deal} lead={lead} onClose={() => setShowAddAddendum(false)} onSuccess={handleAddAddendumSuccess} />
      )}
      <div className="flex flex-col h-full bg-slate-50 overflow-hidden">
        <DealHeader
          deal={deal} lead={lead} isAdmin={isAdmin}
          onAddProject={() => setShowAddProject(true)}
          onAddAddendum={() => setShowAddAddendum(true)}
          onDeleteDeal={handleDeleteDeal}
        />
        {!lead && leadLoadError && (
          <div className="bg-rose-50 border-b border-rose-200 px-4 py-2 flex items-center gap-2 flex-shrink-0">
            <AlertCircle className="w-4 h-4 text-rose-600 flex-shrink-0" />
            <p className="text-xs font-semibold text-rose-800">
              Couldn't load this deal's linked customer — you may not have access to it. Deal fields, financials, and pipeline stages remain editable.
            </p>
          </div>
        )}
        {!lead && !leadLoadError && (
          <div className="bg-amber-50 border-b border-amber-200 px-4 py-2 flex items-center gap-2 flex-shrink-0">
            <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0" />
            <p className="text-xs font-semibold text-amber-800">
              No lead linked to this deal — customer info is unavailable. Deal fields, financials, and pipeline stages remain editable.
            </p>
          </div>
        )}
        <TabBar tabs={TABS} activeTab={activeTab} onChange={setActiveTab} />
        {(savedMsg || fieldError) && (
          <div className={`px-4 py-2 text-xs font-semibold flex-shrink-0 ${fieldError ? "bg-rose-50 text-rose-700 border-b border-rose-200" : "bg-emerald-50 text-emerald-700 border-b border-emerald-200"}`}>
            {fieldError ? `⚠ ${fieldError}` : `✓ ${savedMsg}`}
          </div>
        )}
        <div className="flex-1 overflow-y-auto">
          {activeTab === "overview" && (
            <OverviewTab deal={deal} lead={lead} updateField={updateField} setDeal={setDeal} setLead={setLead} saving={saving} />
          )}
          {activeTab === "financials" && (
            <FinancialsTab deal={deal} lead={lead} invoices={invoices} setDeal={setDeal} setLead={setLead} refreshLead={refreshLead} addendumRefreshKey={addendumRefreshKey} />
          )}
          {activeTab === "documents" && <DocumentsTab lead={lead} setLead={setLead} deal={deal} />}
          {activeTab === "project" && <ProjectTab deal={deal} lead={lead} updateField={updateField} setLead={setLead} saving={saving} />}
          {activeTab === "activity" && <ActivityTab deal={deal} lead={lead} />}
        </div>
      </div>
    </>
  );
}