import { useState, useEffect, useCallback, useRef } from "react";
import * as railwayLeads from "@/api/railway/leads";
import * as railwaySettings from "@/api/railway/settings";
import * as railwayUsers from "@/api/railway/users";
import { useAuth } from "@/lib/AuthContext";
import { Link, useNavigate, useLocation } from "react-router-dom";
import { Plus, Search, Phone, Mail, MapPin, ArrowRight, User, CheckCircle, RefreshCw, ExternalLink, AlertCircle, Calendar, Trash2 } from "lucide-react";
import { parseFollowUpDate, getTodayLocal } from "@/lib/sortActiveLeads";
import { STATUS_STYLES, statusBadgeClass } from "@/lib/design-system";
import { formatPhone, toTitleCase } from "@/lib/formatters";
import { usePullToRefresh } from "@/hooks/usePullToRefresh";
import { filterAndSortLeads } from "@/lib/leadsListFilter";
import PullToRefreshIndicator from "@/components/PullToRefreshIndicator";
import ContactActions from "@/components/ContactActions";
import TruncatedTooltip from "@/components/TruncatedTooltip";
import { callPhone } from "@/lib/contactActions";
import DragStatusOverlay, { STATUSES } from "@/components/DragStatusOverlay";
import LeadsExportPanel from "@/components/LeadsExportPanel";

function fmtCreateDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// Email → display name mapping for sales reps
const USER_OWNER_MAP = {
  'yaron@ecconstructiongroup.com': 'Yaron Drilevich',
  'yaron.ecrenewables@gmail.com': 'Yaron Drilevich',
  'ethan@ecconstructiongroup.com': 'Ethan Magen',
  'micky@ecconstructiongroup.com': 'Micky Gad',
  'michelle@ecconstructiongroup.com': 'Michelle Roitman Drilevich',
  'matt@ecconstructiongroup.com': 'Matt Aharoni',
  'karen@ecconstructiongroup.com': 'Karen Hirschorn',
  'michelle.roitman@ecconstructiongroup.com': 'Michelle Roitman Drilevich',
};

export default function LeadsModern() {
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const [leads, setLeads] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');

  // Read ?status= from URL on mount (e.g. when navigating from Reports)
  const urlParams = new URLSearchParams(location.search);
  const initialStatus = urlParams.get('status') || 'all';
  const [statusFilter, setStatusFilter] = useState(initialStatus);
  const [sourceFilter, setSourceFilter] = useState('all');
  const [sortField, setSortField] = useState("follow_up");
  const [ownerFilter, setOwnerFilter] = useState("all");
  const [contactOwners, setContactOwners] = useState([]);
  const [newWebsiteLeadsCount, setNewWebsiteLeadsCount] = useState(0);
  const [userRole, setUserRole] = useState(null);
  const [userOwner, setUserOwner] = useState(null);
  const [userLoaded, setUserLoaded] = useState(false);
  const [loadError, setLoadError] = useState(null);

  // Export (Leads Export feature) — a lightweight selection mode, off by
  // default, so it never changes the default card-click-to-open behavior.
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [exportPanelOpen, setExportPanelOpen] = useState(false);
  const toggleSelectLead = (id) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // Drag-to-status state
  const [dragState, setDragState] = useState(null); // { lead, ghostPos, hoveredStatus }
  const [dragToast, setDragToast] = useState(null); // { message, type }
  const dragToastTimer = useRef(null);

  const showDragToast = (message, type = "success") => {
    setDragToast({ message, type });
    clearTimeout(dragToastTimer.current);
    dragToastTimer.current = setTimeout(() => setDragToast(null), 3000);
  };

  const handleDragStart = (lead, e) => {
    setDragState({ lead, ghostPos: { x: e.clientX, y: e.clientY }, hoveredStatus: null });
  };

  const handleDragEnd = useCallback(async (droppedStatus) => {
    const lead = dragState?.lead;
    setDragState(null);
    if (!droppedStatus || !lead || droppedStatus === lead.status) return;
    try {
      const updated = await railwayLeads.update(lead.id, { status: droppedStatus });
      setLeads(prev => prev.map(l => l.id === lead.id ? updated : l));
      showDragToast(`${toTitleCase(lead.first_name)} ${toTitleCase(lead.last_name)} → ${droppedStatus}`);
    } catch (e) {
      showDragToast(e.message || "Failed to update status. Try again.", "error");
    }
  }, [dragState]);

  // Track mouse position for ghost card
  useEffect(() => {
    if (!dragState) return;
    const onMove = (e) => {
      setDragState(prev => prev ? { ...prev, ghostPos: { x: e.clientX, y: e.clientY } } : null);
    };
    const onUp = () => {
      handleDragEnd(dragState?.hoveredStatus);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragState, handleDragEnd]);

  // Store resolved user in a ref so callbacks always have the latest value
  const resolvedUserRef = useRef(null);

  useEffect(() => {
    const withTimeout = (promise, ms, label) => {
      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Timeout: ${label} took longer than ${ms/1000}s`)), ms)
      );
      return Promise.race([promise, timeout]);
    };

    if (!user) return; // Wait for auth to load the user
    const init = async () => {
      try {
        // Load contact owners from the canonical users API (not hard-coded settings).
        // Also merges with unique assigned_rep values from leads (in loadLeads) to
        // include historical owners who may no longer have a user account.
        withTimeout(
          railwayUsers.list(),
          5000, 'Users'
        ).then(res => {
          const users = res.items || res.users || [];
          const salesRoles = ['admin', 'manager', 'sales_rep'];
          const excludeEmails = ['arturb@base44.com', 'igorko@base44.com', 'auth-verify@ecconstructiongroup.com'];
          const ownerNames = users
            .filter(u => salesRoles.includes(u.role) && u.user_status !== 'deactivated' && !excludeEmails.includes(u.email))
            .map(u => u.full_name)
            .filter(Boolean);
          setContactOwners(prev => [...new Set([...prev, ...ownerNames])].sort());
        }).catch(() => {});

        resolvedUserRef.current = user;
        setUserRole(user.role);
        setUserOwner(USER_OWNER_MAP[user.email] || user.full_name);
        // December 2026 ownership-policy correction: the Railway API now
        // scopes a manager to only their own leads (same as sales_rep) —
        // an "All Owners" filter default would be misleading (it would
        // never actually show another rep's leads), so manager now
        // defaults to '__mine__' exactly like sales_rep/office.
        if (user.role === 'admin') {
          const sessionPref = sessionStorage.getItem(`ownerFilter_${user.email}`);
          setOwnerFilter(sessionPref || 'all');
        } else {
          setOwnerFilter('__mine__');
        }
        setUserLoaded(true);
        await loadLeads(user);
      } catch (e) {
        console.error('[Leads] init error:', e.message);
        setLoadError(e.message || 'Failed to load. Please refresh.');
        setLoading(false);
        setUserLoaded(true);
      }
    };
    init();

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') loadLeads(resolvedUserRef.current);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    let debounceTimer = null;
    let lastReload = 0;
    // No Base44 realtime subscribe — rely on visibility-change polling + pull-to-refresh
    return () => {
      clearTimeout(debounceTimer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [user]);

  useEffect(() => {
    if (resolvedUserRef.current) loadLeads(resolvedUserRef.current);
  }, [location.key]);

  const loadLeads = useCallback(async (user) => {
    try {
      // Railway API: owner-scoped list (admin/manager: all, sales_rep: own only)
      const res = await railwayLeads.list({ sort: '-updated_date', limit: 2000 });
      const allLeads = res.items || [];

      const filtered = allLeads.filter(lead =>
        !lead.first_name?.toLowerCase().includes('unknown') &&
        !lead.last_name?.toLowerCase().includes('unknown')
      );

      setLeads(filtered);
      // Merge unique assigned_rep values from leads into contactOwners.
      // This ensures historical owners (who may not have a user account) still
      // appear in the filter dropdown so admins can find their leads.
      const repNames = [...new Set(filtered.map(l => l.assigned_rep).filter(r => r && r.trim()))];
      setContactOwners(prev => [...new Set([...prev, ...repNames])].sort());
      setLoadError(null);
      setLoading(false);
    } catch (e) {
      console.error('[Leads] loadLeads error:', e.message);
      setLoadError(e.message || 'Failed to load leads. Tap to retry.');
      setLoading(false);
    }
  }, []);

  const { pulling, refreshing, pullDistance } = usePullToRefresh(loadLeads);

  const isGlobalSearch = searchTerm.trim().length > 0;

  const filteredLeads = filterAndSortLeads(leads, {
    searchTerm, statusFilter, sourceFilter, ownerFilter, sortField, userRole, userOwner,
  });

  const soldRevenue = leads
    .filter(lead => lead.status === 'Sold')
    .reduce((sum, lead) => sum + (lead.estimated_value || 0), 0);

  // Attention count for the header — surfaces "how many need action today"
  // without adding a second widget; only meaningful on the default (active,
  // unfiltered) view, so it's suppressed during search/status filtering.
  const overdueCount = !isGlobalSearch && statusFilter === 'all'
    ? filteredLeads.filter(l => getFollowUpStatus(l.follow_up_date, l.follow_up_status) === 'overdue').length
    : 0;

  return (
    <div className="min-h-screen bg-background">
      <PullToRefreshIndicator pullDistance={pullDistance} refreshing={refreshing} />

      {/* Drag-to-status overlay */}
      {dragState && (
        <DragStatusOverlay
          lead={dragState.lead}
          ghostPos={dragState.ghostPos}
          hoveredStatus={dragState.hoveredStatus}
          onStatusHover={(s) => setDragState(prev => prev ? { ...prev, hoveredStatus: s } : null)}
        />
      )}

      {exportPanelOpen && (
        <LeadsExportPanel
          onClose={() => setExportPanelOpen(false)}
          currentFilters={{ status: statusFilter, source: sourceFilter }}
          selectedLeadIds={Array.from(selectedIds)}
        />
      )}

      {/* Drag success/error toast */}
      {dragToast && (
        <div className={`fixed bottom-8 left-1/2 -translate-x-1/2 z-[99999] flex items-center gap-2 px-5 py-3 rounded-2xl shadow-2xl text-sm font-semibold pointer-events-none transition-all ${
          dragToast.type === "error" ? "bg-red-600 text-white" : "bg-slate-900 text-white"
        }`}>
          {dragToast.type === "error" ? "⚠️" : "✓"} {dragToast.message}
        </div>
      )}

      {/* Sticky Header */}
      <div className="sticky top-0 z-40 bg-card border-b border-border">
        <div className="max-w-[1600px] mx-auto px-6 py-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h1 className="text-2xl font-bold text-foreground tracking-tight">
                {statusFilter !== 'all' ? `${statusFilter} Leads` : 'Active Leads'}
              </h1>
              <p className="text-sm text-muted-foreground mt-0.5 flex items-center gap-2 flex-wrap">
                <span>{userLoaded ? `${filteredLeads.length} lead${filteredLeads.length !== 1 ? 's' : ''}` : 'Loading…'}</span>
                {overdueCount > 0 && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 px-2 py-0.5 rounded-full">
                    {overdueCount} overdue follow-up{overdueCount !== 1 ? 's' : ''}
                  </span>
                )}
                {statusFilter !== 'all' && (
                  <button onClick={() => setStatusFilter('all')} className="text-amber-600 hover:text-amber-800 font-semibold underline text-xs">
                    Clear filter
                  </button>
                )}
              </p>
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => { setSelectMode(v => !v); if (selectMode) setSelectedIds(new Set()); }}
                className={`text-sm font-semibold transition-colors ${selectMode ? 'text-amber-700' : 'text-slate-500 hover:text-slate-700'}`}
              >
                {selectMode ? `Selecting (${selectedIds.size})` : 'Select'}
              </button>
              <button
                type="button"
                onClick={() => setExportPanelOpen(true)}
                className="text-sm font-semibold text-slate-500 hover:text-slate-700 transition-colors"
              >
                Export Leads
              </button>
              <Link
                to="/leads/dnq"
                className="text-sm font-semibold text-slate-500 hover:text-slate-700 transition-colors"
              >
                DNQ Archive
              </Link>
              <Link
                to="/capture?returnToCRM=true"
                className="inline-flex items-center gap-2 bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold px-4 py-2 rounded-lg transition-colors active:scale-95 shadow-sm"
              >
                <Plus className="w-4 h-4" />
                New Lead
              </Link>
            </div>
          </div>

          {/* Tabs: All vs Website */}
          <div className="flex gap-1 mb-4 border-b border-slate-200">
            <button
              onClick={() => setSourceFilter('all')}
              className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors ${sourceFilter === 'all' ? 'border-amber-600 text-amber-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
            >
              All Leads
            </button>
            <button
              onClick={() => setSourceFilter('website')}
              className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-all relative ${sourceFilter === 'website' ? 'border-amber-600 text-amber-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
            >
              Website Leads
              {newWebsiteLeadsCount > 0 && (
                <span className="ml-2 inline-block w-2 h-2 bg-red-500 rounded-full animate-pulse"></span>
              )}
            </button>
          </div>

          {/* Filters */}
          <div className="flex flex-wrap gap-2">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <input
                type="text"
                placeholder="Search name, email, phone..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="pl-9 pr-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-900 placeholder:text-slate-400 bg-white focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 transition-all w-64"
              />
            </div>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-2 py-1.5 border border-slate-200 rounded-lg text-sm font-medium bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 transition-all w-auto"
            >
              <option value="all">All Statuses</option>
              {Object.keys(STATUS_STYLES).map(status => (
                <option key={status} value={status}>{status}</option>
              ))}
            </select>

            {userRole === 'admin' && (
              <select
                value={ownerFilter}
                onChange={e => {
                  const newValue = e.target.value;
                  setOwnerFilter(newValue);
                  if (user) sessionStorage.setItem(`ownerFilter_${user.email}`, newValue);
                }}
                className="px-2 py-1.5 border border-slate-200 rounded-lg text-sm font-medium bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 w-auto"
              >
                <option value="all">All Leads</option>
                {contactOwners.map(owner => (
                  <option key={owner} value={owner}>{owner}</option>
                ))}
                <option value="unassigned">Unassigned</option>
              </select>
            )}
            <select
              value={sortField}
              onChange={e => setSortField(e.target.value)}
              className="px-2 py-1.5 border border-slate-200 rounded-lg text-sm font-medium bg-white text-slate-700 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 w-auto"
            >
              <option value="follow_up">Sort: Follow-up Date</option>
              <option value="created">Sort: Create Date ↓</option>
              <option value="updated">Sort: Last Updated ↓</option>
            </select>
          </div>
        </div>
      </div>

      {/* Leads List */}
      <div className="max-w-[1600px] mx-auto px-6 py-6">

        {isGlobalSearch && filteredLeads.length > 0 && (
          <div className="mb-4 px-4 py-2.5 bg-blue-50 border border-blue-200 rounded-lg text-xs font-semibold text-blue-700">
            🔍 Showing results from all leads ({filteredLeads.length} match{filteredLeads.length !== 1 ? 'es' : ''})
          </div>
        )}

        {loading || !userLoaded ? (
          <div className="flex flex-col items-center justify-center py-16 gap-3">
            <div className="w-7 h-7 border-4 border-slate-200 border-t-amber-600 rounded-full animate-spin" />
            <p className="text-xs text-slate-400">Loading leads…</p>
          </div>
        ) : loadError ? (
          <div className="flex flex-col items-center justify-center py-16 gap-4 text-center px-6">
            <AlertCircle className="w-8 h-8 text-red-400" />
            <div>
              <p className="text-sm font-semibold text-slate-700">Could not load leads</p>
              <p className="text-xs text-slate-400 mt-1">{loadError}</p>
            </div>
            <button
              onClick={() => { setLoading(true); setLoadError(null); loadLeads(resolvedUserRef.current); }}
              className="flex items-center gap-2 px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold rounded-lg transition-colors"
            >
              <RefreshCw className="w-4 h-4" /> Retry
            </button>
          </div>
        ) : filteredLeads.length === 0 ? (
          <div className="text-center py-16 text-slate-400">
            <p className="text-sm">{isGlobalSearch ? 'No leads match your search' : 'No leads match your filters'}</p>
          </div>
        ) : (
          // ONE Lead = ONE row (a multi-column card grid felt fragmented for
          // an operational list). Wide desktop space is now used INSIDE each
          // row instead — see LeadCard's own internal grid of regions
          // (Identity/Project, Contact/Location, Ownership/Source, Next
          // Action, Actions).
          <div className="grid grid-cols-1 gap-2.5">
            {filteredLeads.map(lead => (
              <LeadCard
                key={lead.id}
                lead={lead}
                navigate={navigate}
                userRole={userRole}
                onLeadUpdate={(updated) => setLeads(prev => prev.map(l => l.id === updated.id ? updated : l))}
                onDeleted={(id) => { setLeads(prev => prev.filter(l => l.id !== id)); showDragToast("Lead deleted."); }}
                onDragStart={(e) => handleDragStart(lead, e)}
                isDragging={dragState?.lead?.id === lead.id}
                selectMode={selectMode}
                selected={selectedIds.has(lead.id)}
                onToggleSelect={toggleSelectLead}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Helper components ─────────────────────────────────────────────

function fmt12(t) {
  if (!t) return '';
  const [h, m] = t.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${ampm}`;
}

// A follow-up marked completed is history, never Overdue (same rule as
// FollowUpsWidget / My Day).
function getFollowUpStatus(date, status) {
  if (!date) return null;
  if (status === 'completed') return 'completed';
  const dateNum = parseFollowUpDate(date);
  if (dateNum === null) return null;
  const todayNum = getTodayLocal();
  if (dateNum < todayNum) return 'overdue';
  if (dateNum === todayNum) return 'today';
  return 'upcoming';
}

function LabeledField({ icon, label, value, muted = false }) {
  return (
    <span className="flex items-center gap-1 text-xs">
      <span className="text-slate-400">{icon}</span>
      <span className="font-semibold text-slate-500">{label}:</span>
      <span className={muted ? 'text-slate-300 italic' : 'text-slate-700'}>{value}</span>
    </span>
  );
}

function DateField({ label, date }) {
  if (!date) {
    return (
      <span className="flex items-center gap-1 text-xs">
        <span className="font-semibold text-slate-400">{label}:</span>
        <span className="text-slate-300 italic">—</span>
      </span>
    );
  }
  const match = String(date).match(/(\d{4})-(\d{2})-(\d{2})/);
  const dateNum = match ? parseInt(match[1]) * 10000 + parseInt(match[2]) * 100 + parseInt(match[3]) : null;
  const todayNum = getTodayLocal();
  const isPast = dateNum !== null && dateNum < todayNum;
  const isToday = dateNum !== null && dateNum === todayNum;
  const formatted = match
    ? new Date(parseInt(match[1]), parseInt(match[2]) - 1, parseInt(match[3])).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : date;
  const valueClass = isToday ? 'text-amber-600 font-bold' : isPast ? 'text-slate-400 font-normal' : 'text-slate-700 font-semibold';
  return (
    <span className="flex items-center gap-1 text-xs">
      <span className="font-semibold text-slate-400">{label}:</span>
      <span className={valueClass}>{isToday ? 'Today' : formatted}</span>
    </span>
  );
}

function LeadCard({ lead, navigate, onLeadUpdate, onDragStart, isDragging, userRole, onDeleted, selectMode, selected, onToggleSelect }) {
  const mouseDownPos = useRef(null);
  const didDrag = useRef(false);
  const [completing, setCompleting] = useState(false);
  const [statusDropdownOpen, setStatusDropdownOpen] = useState(false);
  const [confirmingStatus, setConfirmingStatus] = useState(null);
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const canDelete = userRole === 'admin' || userRole === 'manager';
  const linkedRecords = [
    lead.qb_customer_id && 'QuickBooks',
    lead.qb_invoice_id && 'QuickBooks invoice',
    (lead.handoff_project_id || lead.handoff_project_number) && 'Handoff',
    lead.signed_contract_document_id && 'Signed document',
  ].filter(Boolean);
  const hasLinkedRecords = linkedRecords.length > 0;
  const fuStatus = getFollowUpStatus(lead.follow_up_date, lead.follow_up_status);
  const hasFollowUp = !!lead.follow_up_date;
  const isPhoneCall = lead.follow_up_type === 'Phone Call';
  const isMeeting = lead.follow_up_type === 'Meeting';

  const match = lead.follow_up_date ? String(lead.follow_up_date).match(/(\d{4})-(\d{2})-(\d{2})/) : null;
  const formattedDate = match
    ? new Date(parseInt(match[1]), parseInt(match[2]) - 1, parseInt(match[3])).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : lead.follow_up_date;

  const badgeClass = fuStatus === 'overdue'
    ? 'bg-red-100 text-red-700 border border-red-300'
    : fuStatus === 'today'
    ? 'bg-amber-100 text-amber-700 border border-amber-300 font-bold'
    : 'bg-slate-100 text-slate-600 border border-slate-200';

  const handleComplete = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    setCompleting(true);
    try {
      const updated = await railwayLeads.update(lead.id, {
        follow_up_date: null, follow_up_time: null, follow_up_type: null,
      });
      onLeadUpdate(updated);
    } catch (e) {
      console.error('[LeadsModern] Failed to clear follow-up:', e?.message);
    } finally {
      setCompleting(false);
    }
  };

  const majorStatusChanges = ['Closed Lost', 'DNQ', 'Sold', 'Lost', 'Closed'];

  const handleStatusChange = (newStatus) => {
    if (majorStatusChanges.includes(newStatus)) {
      setConfirmingStatus(newStatus);
      setStatusDropdownOpen(false);
      return;
    }
    updateLeadStatus(newStatus);
  };

  const updateLeadStatus = async (newStatus) => {
    setUpdatingStatus(true);
    try {
      const updated = await railwayLeads.update(lead.id, { status: newStatus });
      onLeadUpdate(updated);
      setStatusDropdownOpen(false);
      setConfirmingStatus(null);
    } catch (e) {
      console.error('Error updating status:', e);
      alert(`Could not update status: ${e.message}`);
    } finally {
      setUpdatingStatus(false);
    }
  };

  const deletingRef = useRef(false);
  const handleDeleteLead = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (deletingRef.current) return; // ignore second delete request for same lead
    deletingRef.current = true;
    setDeleting(true);
    try {
      const res = await railwayLeads.remove(lead.id);
      if (res.success) {
        setConfirmingDelete(false);
        onDeleted?.(lead.id);
        return;
      }
      throw new Error('Delete failed');
    } catch (err) {
      const status = err?.status;
      // 404 = already deleted → treat as success
      if (status === 404) {
        setConfirmingDelete(false);
        onDeleted?.(lead.id);
        return;
      }
      // 500 / network error → reconcile with one read-only re-fetch
      if (!status || status === 500) {
        try {
          await railwayLeads.get(lead.id);
          // Still exists → genuine failure
          alert("Failed to delete lead: " + (err.message || "You may not have permission."));
        } catch (refetchErr) {
          // Re-fetch failed (lead gone) → deletion succeeded
          setConfirmingDelete(false);
          onDeleted?.(lead.id);
        }
      } else {
        // 403 / 400 / other → real error
        alert("Failed to delete lead: " + (err.message || "You may not have permission."));
      }
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };

  const colors = ['bg-blue-500', 'bg-purple-500', 'bg-pink-500', 'bg-green-500', 'bg-orange-500', 'bg-cyan-500'];
  const avatarColor = colors[lead.id.charCodeAt(0) % colors.length];

  const handleMouseDown = (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, input, select, textarea, [role="button"]')) return;
    mouseDownPos.current = { x: e.clientX, y: e.clientY };
    didDrag.current = false;

    const onMove = (me) => {
      const dx = me.clientX - mouseDownPos.current.x;
      const dy = me.clientY - mouseDownPos.current.y;
      if (!didDrag.current && Math.sqrt(dx * dx + dy * dy) > 6) {
        didDrag.current = true;
        onDragStart?.(me);
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleClick = (e) => {
    if (didDrag.current) {
      e.preventDefault();
    }
  };

  return (
    <Link
      to={`/leads/${lead.external_ref || lead.id}`}
      draggable={false}
      onMouseDown={handleMouseDown}
      onClick={(e) => {
        if (selectMode) {
          e.preventDefault();
          e.stopPropagation();
          onToggleSelect?.(lead.id);
          return;
        }
        handleClick(e);
      }}
      className={`relative bg-white rounded-lg border shadow-sm hover:shadow-lg hover:border-amber-300 transition-all duration-200 px-4 py-3 group block select-none ${
        isDragging ? 'opacity-50 scale-[0.98] border-amber-400 border-2' :
        selected ? 'border-amber-500 border-2 bg-amber-50/40' :
        lead.is_new_intake_lead ? 'border-amber-400 border-2 shadow-amber-100 cursor-grab' : 'border-slate-200 cursor-grab'
      }`}
    >
      {selectMode && (
        <div className="absolute top-2 left-2 z-10">
          <input
            type="checkbox"
            checked={!!selected}
            onChange={() => onToggleSelect?.(lead.id)}
            onClick={(e) => e.stopPropagation()}
            className="w-4 h-4 accent-amber-600 cursor-pointer"
          />
        </div>
      )}
      {/* Confirmation dialogs are fixed overlays — position in the tree
          doesn't matter for layout. */}
      {confirmingStatus && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}>
          <div className="bg-white rounded-lg shadow-lg p-5 max-w-sm mx-4" onClick={(e) => e.preventDefault()}>
            <div className="flex items-start gap-3 mb-4">
              <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
              <div>
                <h3 className="text-sm font-bold text-slate-900">Move to {confirmingStatus}?</h3>
                <p className="text-xs text-slate-600 mt-1">This will change the lead status and remove it from your Active Leads list.</p>
              </div>
            </div>
            <div className="flex gap-2">
              <button
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); updateLeadStatus(confirmingStatus); }}
                disabled={updatingStatus}
                className="flex-1 px-3 py-2 bg-amber-600 text-white text-xs font-bold rounded-lg hover:bg-amber-700 transition-colors disabled:opacity-50"
              >
                {updatingStatus ? 'Updating...' : 'Confirm'}
              </button>
              <button
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setConfirmingStatus(null); }}
                className="flex-1 px-3 py-2 border border-slate-200 text-slate-600 text-xs font-semibold rounded-lg hover:bg-slate-50 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmingDelete && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setConfirmingDelete(false); }}>
          <div className="bg-white rounded-lg shadow-lg p-5 max-w-sm mx-4" onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}>
            <div className="flex items-start gap-3 mb-4">
              <AlertCircle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
              <div className="flex-1">
                <h3 className="text-sm font-bold text-slate-900">Delete Lead?</h3>
                <p className="text-xs text-slate-600 mt-1">This action cannot be undone.</p>
                {hasLinkedRecords && (
                  <div className="mt-3 p-2.5 bg-amber-50 border border-amber-200 rounded-lg">
                    <p className="text-xs font-semibold text-amber-800 mb-1">⚠ This lead is linked to:</p>
                    <ul className="text-xs text-amber-700 list-disc list-inside">
                      {linkedRecords.map((r, i) => <li key={i}>{r}</li>)}
                    </ul>
                    <p className="text-[11px] text-amber-700 mt-1.5">Deleting the lead will not remove these records from QuickBooks, Handoff, or SignNow.</p>
                  </div>
                )}
              </div>
            </div>
            <div className="flex gap-2">
              <button
                onClick={handleDeleteLead}
                disabled={deleting}
                className="flex-1 px-3 py-2 bg-red-600 text-white text-xs font-bold rounded-lg hover:bg-red-700 transition-colors disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
              <button
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setConfirmingDelete(false); }}
                className="flex-1 px-3 py-2 border border-slate-200 text-slate-600 text-xs font-semibold rounded-lg hover:bg-slate-50 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ONE Lead = ONE row. Desktop (lg+): fixed-width internal regions in
          a single flex row (not fr-based grid tracks, which stretched into
          scattered dead gaps between short-content columns) — Identity gets
          a little breathing room, Contact/Ownership/Next-Action are tight
          and aligned column-to-column between rows, and Actions is pinned
          to the far right via ml-auto so the row always ends the same way.
          Below lg the same regions stack into a clean single-column card. */}
      <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:gap-4">
        {/* Identity / Project — avatar + name lead visually; status directly
            beside the name; project type quietly underneath. */}
        <div className="flex items-center gap-2.5 lg:w-[220px] lg:flex-shrink-0 min-w-0">
          <div className={`w-8 h-8 rounded-md ${avatarColor} flex items-center justify-center text-white font-bold text-xs flex-shrink-0`}>
            {`${lead.first_name?.[0] || ''}${lead.last_name?.[0] || ''}`.toUpperCase()}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap relative pointer-events-none">
              <TruncatedTooltip text={`${toTitleCase(lead.first_name)} ${toTitleCase(lead.last_name)}`} className="text-[15px] font-bold text-slate-900 leading-tight" />
            </div>
            <div className="relative mt-0.5">
              <span
                role="button"
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); setStatusDropdownOpen(!statusDropdownOpen); }}
                className={`${statusBadgeClass(lead.status)} cursor-pointer hover:opacity-80 transition-opacity btn-compact !h-5 !text-[10px]`}
              >
                {lead.status}
              </span>
              {statusDropdownOpen && (
                <div className="absolute top-full left-0 mt-1 w-48 bg-white border border-slate-200 rounded-lg shadow-lg z-50 p-1 max-h-64 overflow-y-auto">
                  {Object.keys(STATUS_STYLES).map(status => (
                    <button
                      key={status}
                      onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleStatusChange(status); }}
                      disabled={updatingStatus}
                      className={`w-full text-left px-3 py-2 text-xs font-medium rounded transition-colors whitespace-nowrap ${status === lead.status ? 'bg-amber-50 text-amber-700 font-semibold' : 'text-slate-700 hover:bg-slate-100'} disabled:opacity-50`}
                    >
                      {status}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {(lead.project_type || lead.estimated_value > 0) && (
              <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                {lead.project_type && <span className="text-[11px] text-slate-500 truncate">{lead.project_type}</span>}
                {lead.estimated_value > 0 && (
                  <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded leading-tight">
                    ${lead.estimated_value.toLocaleString()}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="hidden lg:block w-px h-9 bg-slate-100 flex-shrink-0" />

        {/* Contact / Location — always visible, never requires opening the
            Lead to find. */}
        <div className="lg:w-[190px] lg:flex-shrink-0 min-w-0 space-y-0.5">
          {lead.phone && <LabeledField icon={<Phone className="w-3 h-3 text-green-600" />} label="Phone" value={formatPhone(lead.phone)} />}
          {lead.email && (
            <div className="flex items-center gap-1 min-w-0" onClick={e => e.preventDefault()}>
              <Mail className="w-3 h-3 text-slate-400 flex-shrink-0" />
              <a
                href={`https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(lead.email)}`}
                target="_blank"
                rel="noopener"
                onClick={e => e.stopPropagation()}
                className="text-xs text-blue-600 hover:underline truncate block min-w-0"
                title={lead.email}
              >
                {lead.email}
              </a>
            </div>
          )}
          {lead.city && <LabeledField icon={<MapPin className="w-3 h-3" />} label="City" value={toTitleCase(lead.city)} />}
        </div>

        {/* Ownership / Source — reference metadata, visually quieter than
            the actionable contact info. */}
        <div className="lg:w-[150px] lg:flex-shrink-0 min-w-0 space-y-0.5 text-[11px] text-slate-400">
          <span className="flex items-center gap-1">
            <User className="w-3 h-3 flex-shrink-0" />
            <span className="truncate">{toTitleCase(lead.assigned_rep) || 'Unassigned'}</span>
          </span>
          {(lead.crm_created_date || lead.created_date) && (
            <span className="flex items-center gap-1">
              <Calendar className="w-3 h-3 flex-shrink-0" />
              {fmtCreateDate(lead.crm_created_date || lead.created_date)}
            </span>
          )}
          {lead.source && <span className="block truncate">{lead.source}</span>}
        </div>

        <div className="hidden lg:block w-px h-9 bg-slate-100 flex-shrink-0" />

        {/* Next Action — the follow-up/appointment state gets its own
            restrained-but-clear treatment (a single semantic chip) so a rep
            can scan overdue/due-today/type at a glance without extra colors. */}
        <div className="lg:w-[180px] lg:flex-shrink-0 min-w-0">
          {hasFollowUp ? (
            <>
              <div className="text-xs text-slate-800 font-semibold">
                {fuStatus === 'today' ? 'Today' : formattedDate}
                {lead.follow_up_time ? ` • ${fmt12(lead.follow_up_time)}` : ''}
              </div>
              <span className={`inline-flex items-center gap-1 mt-1 text-[10px] font-bold px-1.5 py-0.5 rounded ${badgeClass}`}>
                {isMeeting ? '📅' : '📞'}
                {fuStatus === 'overdue' ? 'Overdue' : fuStatus === 'today' ? 'Due Today' : fuStatus === 'completed' ? 'Completed' : (lead.follow_up_type || 'Follow-up')}
              </span>
            </>
          ) : lead.appointment_date ? (
            <DateField label="Appointment" date={lead.appointment_date} />
          ) : (
            <span className="text-xs text-slate-300">No next action</span>
          )}
        </div>

        {/* Actions — consistently grouped and pinned to the far right on
            desktop. Call/SMS/Email are the primary, always-visible direct-
            action set (grouped together, divided from workflow actions);
            Complete/Reschedule/Calendar only apply when a follow-up exists. */}
        <div className="flex items-center gap-1 flex-wrap lg:flex-nowrap lg:ml-auto lg:flex-shrink-0" onClick={e => e.preventDefault()}>
          {(lead.phone || lead.email) && (
            <div className="flex items-center gap-1 lg:pr-1.5 lg:mr-0.5 lg:border-r lg:border-slate-200">
              <ContactActions phone={lead.phone} email={lead.email} size="sm" />
            </div>
          )}
          {hasFollowUp && isMeeting && (
            <button onClick={(e) => { e.preventDefault(); e.stopPropagation(); navigate(`/leads/${lead.external_ref || lead.id}`); }}
              className="inline-flex items-center gap-1 h-7 px-2.5 text-[11px] font-semibold rounded-md bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 transition-colors btn-compact">
              <ExternalLink className="w-3.5 h-3.5" /> Calendar
            </button>
          )}
          {hasFollowUp && (
            <button onClick={handleComplete} disabled={completing}
              className="inline-flex items-center gap-1 h-7 px-2.5 text-[11px] font-semibold rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 transition-colors disabled:opacity-50 btn-compact">
              <CheckCircle className="w-3.5 h-3.5" /> {isMeeting ? 'Done' : 'Complete'}
            </button>
          )}
          {hasFollowUp && (
            <button onClick={(e) => { e.preventDefault(); e.stopPropagation(); navigate(`/leads/${lead.external_ref || lead.id}`); }}
              className="inline-flex items-center gap-1 h-7 px-2.5 text-[11px] font-semibold rounded-md bg-slate-50 text-slate-600 border border-slate-200 hover:bg-slate-100 transition-colors btn-compact">
              <RefreshCw className="w-3.5 h-3.5" /> Reschedule
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              disabled={deleting}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); if (!deleting) setConfirmingDelete(true); }}
              className="p-1.5 rounded text-slate-300 hover:text-red-600 hover:bg-red-50 transition-colors btn-compact disabled:opacity-40 disabled:pointer-events-none"
              title="Delete lead"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          )}
          <ArrowRight className="w-4 h-4 text-slate-300 group-hover:text-amber-500 transition-colors flex-shrink-0 ml-0.5" />
        </div>
      </div>
    </Link>
  );
}