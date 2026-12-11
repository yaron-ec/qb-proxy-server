import { useState, useEffect } from "react";
import * as railwayApi from "@/lib/railwayApi";
import * as railwaySettings from "@/api/railway/settings";
import { EC_PROJECT_TYPES } from "@/lib/projectTypes";
import {
  ArrowLeft, Plus, X, GripVertical, Building2, Users, RefreshCw,
  Database, Tag, Wrench, MapPin, UserCheck, Mail, FileSignature, Link2, AlertCircle, Clock, Trash2, DollarSign, LogOut, ClipboardList, Bell,
  Activity, FileClock, ShieldCheck, Plug, ChevronRight, ExternalLink
} from "lucide-react";
import { Card, CardContent } from "@/components/DesignSystem/Card";
import SignNowSettingsTab from "../components/SignNowSettingsTab";
import CaptureLinkTab from "../components/CaptureLinkTab";
import { Link, Link as RouterLink } from "react-router-dom";
import CompanySettingsTab from "../components/CompanySettingsTab";
import PropertiesTab from "../components/PropertiesTab";
import HubSpotSyncTab from "../components/HubSpotSyncTab.jsx";
import GoogleSyncTab from "../components/GoogleSyncTab";
import QuickBooksSyncTab from "../components/QuickBooksSyncTab";
import UsersTab from "../components/UsersTab";
import UserAllowlistTab from "../components/UserAllowlistTab";
import AccessRequestsTab from "../components/AccessRequestsTab";
import HandoffImportTab from "../components/HandoffImportTab";
import HandoffConfigTab from "../components/HandoffConfigTab";

import LeadQualificationTab from "../components/LeadQualificationTab";
import OwnerDirectoryTab from "../components/OwnerDirectoryTab";
import ReminderEngineStatus from "../components/ReminderEngineStatus";
import NotificationPreferencesTab from "../components/NotificationPreferencesTab";
import CrmAuditDashboard from "../components/CrmAuditDashboard";

// Shown on the Statuses/Project Types/Sources/Contact Owners editors when
// their backing app_lists fetch failed — the lists shown are the
// hardcoded canonical defaults, NOT necessarily what's actually saved, so
// adding/removing an item here and saving could silently overwrite a real
// saved list. Never hidden/silent — the previous behavior.
function SettingsLoadWarning({ loadError }) {
  if (!loadError) return null;
  return (
    <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4 text-xs text-amber-800">
      <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
      <span>Couldn't load your saved list ({loadError}) — showing defaults instead. Reload the page before making changes, or you may overwrite your real saved settings.</span>
    </div>
  );
}

const DEFAULT_STATUSES = [
  "Appointment scheduled", "Canceled – Waiting for Reschedule", "Answered, no appointment set", "No answer", "Proposal Sent", "No show", "DNQ", "Sold", "Lost"
];
const DEFAULT_PROJECT_TYPES = EC_PROJECT_TYPES;
// PRODUCTIZATION: generic, universal lead-source categories — no named
// individuals. This list previously included "Sharon", a real EC referral
// partner, as a hardcoded canonical default; a fresh installation would
// have silently inherited her name as one of its own "lead source" options
// before ever saving real settings. EC's own real sources list (including
// Sharon/Yair/Ethan as referral-partner entries) already lives in EC's own
// production app_settings row, unaffected by this change.
const DEFAULT_SOURCES = [
  "Website", "Google Search", "Google Maps / reviews", "Referral", "Social Media",
  "Yelp", "Repeat customer", "Other"
];
// PRODUCTIZATION: no generic default exists for "who are our sales reps" —
// unlike project types/lead sources, there is no universal placeholder
// roster. Previously hardcoded EC's own staff names here, which a fresh
// installation would see pre-populated in this editor before ever adding
// its own users/owners. Empty is the honest default: Settings.jsx already
// fetches the real saved list on mount and only falls back to this
// constant before that resolves or if the fetch fails (see
// SettingsLoadWarning above, which already surfaces that failure visibly).
const DEFAULT_CONTACT_OWNERS = [];

// December 2026 navigation reorganization: Settings is now where System
// Health, Company Management, and a few other separate-page destinations
// are reached from, instead of the main sidebar (see components/Layout.jsx's
// own header comment). An item with a `path` is a LINK to that existing,
// unchanged route/page — rendered as a real navigation, never re-fetched or
// re-rendered inline — so none of this duplicates or rebuilds anything;
// every id-only item below is still the original inline tab it always was.
// `platformAdminOnly` narrows a link-type item further than the surrounding
// admin-only section, matching exactly the gating components/Layout.jsx's
// old PLATFORM_NAV_ITEM used before this move (currentUser?.is_platform_admin).
const NAV_SECTIONS = [
  {
    group: "General Settings",
    description: "Company name, branding, and core business information.",
    categoryIcon: Building2,
    items: [
      { id: "company", label: "Company Info", icon: Building2 },
    ]
  },
  {
    group: "Company Management",
    description: "Multi-company platform administration.",
    categoryIcon: Building2,
    items: [
      { id: "platform-companies", label: "Company Management", icon: Building2, path: "/platform/companies", platformAdminOnly: true },
    ]
  },
  {
    group: "Users & Permissions",
    description: "Manage CRM users, access control, and pending access requests.",
    categoryIcon: Users,
    items: [
      { id: "users", label: "Users", icon: Users },
      { id: "allowlist", label: "Access Control", icon: UserCheck },
      { id: "access-requests", label: "Access Requests", icon: Mail },
    ]
  },
  {
    group: "Automations",
    description: "Appointment reminders, notification preferences, and email settings.",
    categoryIcon: Clock,
    items: [
      { id: "reminders", label: "Appointment Reminders", icon: Clock },
      { id: "notification-preferences", label: "Notification Preferences", icon: Bell },
      { id: "email", label: "Email Settings", icon: Mail },
    ]
  },
  {
    group: "Estimate Follow-Ups",
    description: "Automated follow-up email sequence for sent estimates.",
    categoryIcon: FileClock,
    items: [
      { id: "estimate-followups-link", label: "Estimate Follow-Ups", icon: FileClock, path: "/estimate-followups" },
    ]
  },
  {
    group: "Integrations",
    description: "QuickBooks, SignNow, and data sync configuration.",
    categoryIcon: Plug,
    items: [
      { id: "quickbooks", label: "QuickBooks", icon: DollarSign },
      { id: "syncs", label: "Syncs", icon: RefreshCw },
      { id: "properties", label: "Properties", icon: Database },
      { id: "signnow", label: "SignNow", icon: FileSignature },
      { id: "integrations-link", label: "Integrations Diagnostics", icon: Plug, path: "/integrations" },
    ]
  },
  {
    group: "CRM Configuration",
    description: "Lead statuses, project types, sources, and owner directory.",
    categoryIcon: Tag,
    items: [
      { id: "statuses", label: "Lead Statuses", icon: Tag },
      { id: "projectTypes", label: "Project Types", icon: Wrench },
      { id: "sources", label: "Lead Sources", icon: MapPin },
      { id: "contactOwners", label: "Contact Owners", icon: UserCheck },
      { id: "ownerDirectory", label: "Owner Directory", icon: Mail },
      { id: "qualification", label: "Lead Qualification", icon: UserCheck },
    ]
  },
  {
    group: "Call Center",
    description: "Public lead capture form link.",
    categoryIcon: Link2,
    items: [
      { id: "capturelink", label: "Capture Form Link", icon: Link2 },
    ]
  },
  {
    group: "System Health",
    description: "Live integration status and connectivity diagnostics.",
    categoryIcon: Activity,
    items: [
      { id: "system-health-link", label: "System Health", icon: Activity, path: "/system-health" },
    ]
  },
  {
    group: "Backups & Recovery",
    description: "Database backup status and recovery tools.",
    categoryIcon: ShieldCheck,
    items: [
      { id: "backups-link", label: "Backups & Recovery", icon: ShieldCheck, path: "/system-health#database_backup" },
    ]
  },
  {
    group: "Admin Tools",
    description: "CRM-wide data audit and integrity checks.",
    categoryIcon: ClipboardList,
    items: [
      { id: "crm-audit", label: "CRM Audit", icon: ClipboardList },
    ]
  },
  {
    group: "Account",
    description: "Manage your own account.",
    categoryIcon: AlertCircle,
    items: [
      { id: "account-deletion", label: "Delete Account", icon: AlertCircle },
    ]
  },
  ];

const TAB_LABELS = NAV_SECTIONS.flatMap(s => s.items).reduce((acc, item) => {
  acc[item.id] = item.label;
  return acc;
}, {});

export default function Settings() {
  // null activeGroup = the card-grid landing page. Clicking a category
  // card sets both activeGroup (which category is open) and activeTab
  // (which item within it is showing) together -- the "Back to Settings"
  // action simply clears activeGroup back to null.
  const [activeGroup, setActiveGroup] = useState(null);
  const [activeTab, setActiveTab] = useState(null);
  const [userRole, setUserRole] = useState(null);
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);
  const [userRoleLoaded, setUserRoleLoaded] = useState(false);

  useEffect(() => {
    railwayApi.me().then(r => r.user).then(u => {
      setUserRole(u?.role);
      // Same flag components/Layout.jsx's old PLATFORM_NAV_ITEM used —
      // Company Management's link below is gated identically to before.
      setIsPlatformAdmin(!!u?.is_platform_admin);
      setUserRoleLoaded(true);
    });
  }, []);

  const [statuses, setStatuses] = useState(DEFAULT_STATUSES);
  const [newStatus, setNewStatus] = useState("");
  const [projectTypes, setProjectTypes] = useState(DEFAULT_PROJECT_TYPES);
  const [newProjectType, setNewProjectType] = useState("");
  const [sources, setSources] = useState(DEFAULT_SOURCES);
  const [newSource, setNewSource] = useState("");
  const [contactOwners, setContactOwners] = useState(DEFAULT_CONTACT_OWNERS);
  const [newContactOwner, setNewContactOwner] = useState("");
  const [settingsId, setSettingsId] = useState(null);
  const [syncSubTab, setSyncSubTab] = useState("hubspot");
  // When the app_lists fetch fails (network error, or a non-admin role that
  // can't read it), the state vars above silently stay at their canonical
  // DEFAULT_* values — which looks identical to "no custom list was ever
  // saved". Saving from that state would then overwrite a REAL saved list
  // with just the hardcoded defaults. Tracked separately so the editors can
  // warn before that happens, instead of silently risking data loss.
  const [listsLoadError, setListsLoadError] = useState(null);

  useEffect(() => {
    railwaySettings.get("app_lists").then(s => {
      if (s && s.value) {
        setSettingsId("app_lists");
        if (s.value?.statuses) setStatuses(s.value.statuses);
        if (s.value?.projectTypes) setProjectTypes(s.value.projectTypes);
        if (s.value?.sources) setSources(s.value.sources);
        if (s.value?.contactOwners) setContactOwners(s.value.contactOwners);
      }
    }).catch((e) => setListsLoadError(e?.message || 'Failed to load saved settings.'));
  }, []);

  if (!userRoleLoaded) return null;
  const isReadOnly = userRole !== 'admin';

  const saveListSettings = async (newStatuses, newProjectTypes, newSources, newContactOwners) => {
    const value = { statuses: newStatuses, projectTypes: newProjectTypes, sources: newSources, contactOwners: newContactOwners ?? contactOwners };
    await railwaySettings.upsert("app_lists", value, "statuses");
  };

  const addStatus = () => {
    if (!newStatus.trim()) return;
    const updated = [...statuses, newStatus];
    setStatuses(updated); setNewStatus("");
    saveListSettings(updated, projectTypes, sources);
  };
  const removeStatus = (s) => {
    const updated = statuses.filter(x => x !== s);
    setStatuses(updated); saveListSettings(updated, projectTypes, sources);
  };
  const addContactOwner = () => {
    if (!newContactOwner.trim()) return;
    const updated = [...contactOwners, newContactOwner.trim()];
    setContactOwners(updated); setNewContactOwner("");
    saveListSettings(statuses, projectTypes, sources, updated);
  };
  const removeContactOwner = (o) => {
    const updated = contactOwners.filter(x => x !== o);
    setContactOwners(updated); saveListSettings(statuses, projectTypes, sources, updated);
  };
  const addProjectType = () => {
    if (!newProjectType.trim()) return;
    const updated = [...projectTypes, newProjectType].sort((a, b) => a.localeCompare(b));
    setProjectTypes(updated); setNewProjectType("");
    saveListSettings(statuses, updated, sources);
  };
  const removeProjectType = (t) => {
    const updated = projectTypes.filter(x => x !== t);
    setProjectTypes(updated); saveListSettings(statuses, updated, sources);
  };
  const addSource = () => {
    if (!newSource.trim()) return;
    const updated = [...sources, newSource];
    setSources(updated); setNewSource("");
    saveListSettings(statuses, projectTypes, updated);
  };
  const removeSource = (s) => {
    const updated = sources.filter(x => x !== s);
    setSources(updated); saveListSettings(statuses, projectTypes, updated);
  };

  // December 2026 redesign: Settings is now a card-based landing page
  // (see the header comment above NAV_SECTIONS) instead of a secondary
  // sidebar. `visibleSections` applies the EXACT SAME role/platform-admin
  // filtering the old sidebar used -- no permission changed, only how the
  // same filtered list is presented.
  const visibleSections = NAV_SECTIONS
    .filter(s => !isReadOnly || ['General Settings', 'CRM Configuration', 'Account'].includes(s.group))
    .map(s => ({ ...s, items: s.items.filter(it => !it.platformAdminOnly || isPlatformAdmin) }))
    .filter(s => s.items.length > 0);

  const activeSection = visibleSections.find(s => s.group === activeGroup) || null;
  const activeItemLabel = TAB_LABELS[activeTab] || "";

  // Opens a multi-item (or single-item, non-link) category: sets both
  // activeGroup (which card was opened) and activeTab (which item shows
  // first, defaulting to the first tab-type item). A single-item category
  // whose one item is a `path` link is never opened this way -- its card
  // on the landing grid is itself a real <Link>, navigating away directly.
  const openCategory = (section) => {
    const firstTabItem = section.items.find(it => !it.path);
    if (!firstTabItem) return;
    setActiveGroup(section.group);
    setActiveTab(firstTabItem.id);
  };

  const backToSettings = () => {
    setActiveGroup(null);
    setActiveTab(null);
  };

  return (
    <div className="flex flex-col h-full bg-background">
      {/* Top header bar — persistent breadcrumb; no secondary sidebar or
          mobile dropdown menu needed any more. */}
      <div className="bg-white border-b border-border px-4 sm:px-6 py-4 flex items-center gap-2 flex-wrap flex-shrink-0">
        <Link to="/leads" className="flex items-center gap-1.5 typography-helper-text hover:text-slate-900 transition-colors btn-compact">
          <ArrowLeft className="w-3.5 h-3.5" /> Back
        </Link>
        <span className="text-border">/</span>
        <button
          onClick={backToSettings}
          className={`typography-helper-text hover:text-slate-900 transition-colors btn-compact ${!activeSection ? "text-amber-600 font-semibold" : ""}`}
        >
          Settings
        </button>
        {activeSection && (
          <>
            <span className="text-border">/</span>
            <span className="typography-label text-amber-600">{activeSection.group}</span>
          </>
        )}
        {activeSection && activeSection.items.length > 1 && (
          <>
            <span className="text-border hidden sm:inline">/</span>
            <span className="typography-helper-text hidden sm:inline">{activeItemLabel}</span>
          </>
        )}

        <button
          onClick={() => railwayApi.logout()}
          className="ml-auto flex items-center gap-1.5 text-xs font-semibold text-red-600 hover:text-red-700 transition-colors btn-compact"
        >
          <LogOut className="w-3.5 h-3.5" /> Logout
        </button>
      </div>

      {/* Content area */}
      <main className="flex-1 overflow-y-auto p-4 sm:p-6 md:p-8">
        {!activeSection ? (
          <>
            <div className="mb-6">
              <h1 className="typography-page-title">Settings</h1>
              <p className="typography-helper-text mt-1">Manage your CRM's configuration, users, integrations, and automations.</p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {visibleSections.map((section) => {
                const Icon = section.categoryIcon;
                const singleLinkItem = section.items.length === 1 && section.items[0].path ? section.items[0] : null;
                const cardInner = (
                  <CardContent className="flex items-start gap-4 p-5">
                    <div className="w-11 h-11 rounded-xl bg-gradient-to-br from-amber-500 to-orange-600 flex items-center justify-center flex-shrink-0">
                      <Icon className="w-5 h-5 text-white" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-bold text-slate-900">{section.group}</p>
                      <p className="text-xs text-slate-500 mt-1 leading-relaxed">{section.description}</p>
                    </div>
                    {singleLinkItem
                      ? <ExternalLink className="w-4 h-4 text-slate-300 flex-shrink-0 mt-1" />
                      : <ChevronRight className="w-4 h-4 text-slate-300 flex-shrink-0 mt-1" />}
                  </CardContent>
                );
                return singleLinkItem ? (
                  <Link key={section.group} to={singleLinkItem.path} className="block">
                    <Card className="h-full cursor-pointer">{cardInner}</Card>
                  </Link>
                ) : (
                  <button key={section.group} onClick={() => openCategory(section)} className="text-left block w-full">
                    <Card className="h-full cursor-pointer">{cardInner}</Card>
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <>
            <button
              onClick={backToSettings}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 transition-colors mb-4 btn-compact"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> Back to Settings
            </button>

            <div className="mb-6">
              <h1 className="typography-page-title">{activeSection.group}</h1>
              <p className="typography-helper-text mt-1">{activeSection.description}</p>
            </div>

            {activeSection.items.length > 1 && (
              <div className="flex bg-white border border-slate-200 rounded-lg p-1 gap-0.5 mb-6 flex-wrap">
                {activeSection.items.map(({ id, label, icon: Icon, path }) => path ? (
                  <Link
                    key={id}
                    to={path}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md transition-all text-slate-500 hover:text-slate-700 hover:bg-slate-50"
                  >
                    <Icon className="w-3.5 h-3.5" /> {label} <ExternalLink className="w-3 h-3 text-slate-300" />
                  </Link>
                ) : (
                  <button
                    key={id}
                    onClick={() => setActiveTab(id)}
                    className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md transition-all ${
                      activeTab === id ? "bg-amber-600 text-white shadow-sm" : "text-slate-500 hover:text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" /> {label}
                  </button>
                ))}
              </div>
            )}

            {/* Read-only banner for non-admins */}
            {isReadOnly && (
              <div className="mb-6 flex items-center gap-3 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
                <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0" />
                <p className="text-xs font-semibold text-amber-800">You have read-only access. Contact an administrator to make changes.</p>
              </div>
            )}

          {activeTab === "company" && <CompanySettingsTab readOnly={isReadOnly} />}
          {activeTab === "users" && <UsersTab readOnly={isReadOnly} />}
          {activeTab === "allowlist" && !isReadOnly && <UserAllowlistTab />}
          {activeTab === "allowlist" && isReadOnly && <div className="text-sm text-slate-400 p-4">Access control management is restricted to administrators.</div>}
          {activeTab === "access-requests" && !isReadOnly && <AccessRequestsTab />}
          {activeTab === "access-requests" && isReadOnly && <div className="text-sm text-slate-400 p-4">Access request management is restricted to administrators.</div>}
          {activeTab === "syncs" && !isReadOnly && (
            <div>
              {/* Syncs branded header */}
              <div className="flex items-center gap-3 mb-5">
                <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-amber-500 to-orange-600 flex items-center justify-center flex-shrink-0">
                  <RefreshCw className="w-4 h-4 text-white" />
                </div>
                <div>
                  <p className="text-xs font-semibold text-slate-700">EC Construction Group</p>
                  <p className="text-[10px] text-slate-400">Integration Sync Center</p>
                </div>
              </div>

              {/* Sub-tab bar */}
              <div className="flex bg-white border border-slate-200 rounded-lg p-1 gap-0.5 mb-6 flex-wrap">
                {[
                  { id: "hubspot",           label: "HubSpot",          emoji: "🔗" },
                  { id: "quickbooks",        label: "QuickBooks",       emoji: "💼" },
                  { id: "google",            label: "Google",           emoji: "🔍" },
                  { id: "handoff_import",    label: "Handoff",          emoji: "📤" },
                  { id: "integrations_page", label: "Integrations Hub", emoji: "🌐" },
                  { id: "estimate_followups", label: "Estimate Follow-Ups", emoji: "✉️" },
                ].map(sub => (
                  <button
                    key={sub.id}
                    onClick={() => setSyncSubTab(sub.id)}
                    className={`btn-compact inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md transition-all ${
                      syncSubTab === sub.id
                        ? "bg-amber-600 text-white shadow-sm"
                        : "text-slate-500 hover:text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    <span>{sub.emoji}</span>
                    <span>{sub.label}</span>
                  </button>
                ))}
              </div>

              {syncSubTab === "hubspot" && <HubSpotSyncTab />}
              {syncSubTab === "quickbooks" && <QuickBooksSyncTab />}
              {syncSubTab === "integrations_page" && <IntegrationsRedirect />}
              {syncSubTab === "google" && <GoogleSyncTab />}
              {syncSubTab === "handoff_import" && <HandoffImportTab />}
              {syncSubTab === "estimate_followups" && <EstimateFollowUpsRedirect />}
            </div>
          )}
          {activeTab === "quickbooks" && <QuickBooksMainTab />}
          {activeTab === "properties" && <PropertiesTab />}

          {activeTab === "statuses" && <StatusesTab statuses={statuses} newStatus={newStatus} setNewStatus={setNewStatus} addStatus={addStatus} removeStatus={removeStatus} readOnly={isReadOnly} loadError={listsLoadError} />}
          {activeTab === "projectTypes" && <ProjectTypesTab projectTypes={projectTypes} newProjectType={newProjectType} setNewProjectType={setNewProjectType} addProjectType={addProjectType} removeProjectType={removeProjectType} readOnly={isReadOnly} loadError={listsLoadError} />}
          {activeTab === "sources" && <SourcesTab sources={sources} newSource={newSource} setNewSource={setNewSource} addSource={addSource} removeSource={removeSource} setSources={(updated) => { setSources(updated); saveListSettings(statuses, projectTypes, updated); }} readOnly={isReadOnly} loadError={listsLoadError} />}
          {activeTab === "contactOwners" && <ContactOwnersTab contactOwners={contactOwners} newContactOwner={newContactOwner} setNewContactOwner={setNewContactOwner} addContactOwner={addContactOwner} removeContactOwner={removeContactOwner} readOnly={isReadOnly} loadError={listsLoadError} />}
          {activeTab === "ownerDirectory" && <OwnerDirectoryTab readOnly={isReadOnly} />}
          {activeTab === "qualification" && <LeadQualificationTab />}
          {activeTab === "email" && <EmailSettingsTab />}
          {activeTab === "notification-preferences" && !isReadOnly && <NotificationPreferencesTab readOnly={isReadOnly} />}
          {activeTab === "notification-preferences" && isReadOnly && <div className="text-sm text-slate-400 p-4">Notification preference management is restricted to administrators.</div>}
          {activeTab === "reminders" && <ReminderEngineStatus />}
          {activeTab === "signnow" && <SignNowSettingsTab />}
          {activeTab === "capturelink" && <CaptureLinkTab />}
          {activeTab === "crm-audit" && !isReadOnly && <CrmAuditDashboard />}
          {activeTab === "crm-audit" && isReadOnly && <div className="text-sm text-slate-400 p-4">CRM Audit is restricted to administrators.</div>}
          {activeTab === "account-deletion" && <AccountDeletionTab />}
          </>
        )}
      </main>
    </div>
  );
}

function StatusesTab({ statuses, newStatus, setNewStatus, addStatus, removeStatus, readOnly, loadError }) {
  return (
    <div className="max-w-3xl">
      <SettingsLoadWarning loadError={loadError} />
      {!readOnly && (
        <div className="bg-white rounded-lg border border-slate-200 p-6 mb-5">
          <h3 className="typography-card-title mb-4">Add new status</h3>
          <div className="flex gap-3">
            <input type="text" placeholder="Enter status name"
              className="flex-1 px-3 text-sm text-slate-900 placeholder:text-slate-400"
              value={newStatus} onChange={e => setNewStatus(e.target.value)}
              onKeyPress={e => e.key === "Enter" && addStatus()} />
            <button onClick={addStatus} className="h-10 bg-amber-600 text-white px-4 text-sm font-bold rounded-lg hover:bg-amber-700 active:scale-95 flex items-center gap-2">
              <Plus className="w-4 h-4" /> Add
            </button>
          </div>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        {statuses.map(status => (
          <div key={status} className="bg-white rounded-lg border border-slate-200 px-4 py-3 flex items-center justify-between hover:shadow-sm transition-shadow">
            <span className="text-sm text-slate-700 font-medium">{status}</span>
            {!readOnly && (
              <button onClick={() => removeStatus(status)} aria-label={`Remove ${status}`} className="text-red-400 hover:text-red-600 transition-colors ml-2">
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function ProjectTypesTab({ projectTypes, newProjectType, setNewProjectType, addProjectType, removeProjectType, readOnly, loadError }) {
  const sorted = [...projectTypes].sort((a, b) => a.localeCompare(b));
  return (
    <div className="max-w-4xl">
      <SettingsLoadWarning loadError={loadError} />
      {!readOnly && (
        <div className="bg-white rounded-lg border border-slate-200 p-6 mb-5">
          <h3 className="typography-card-title mb-3">Add new project type</h3>
          <div className="flex gap-3">
            <input type="text" placeholder="Enter project type"
              className="flex-1 px-3 text-sm text-slate-900 placeholder:text-slate-400"
              value={newProjectType} onChange={e => setNewProjectType(e.target.value)}
              onKeyPress={e => e.key === "Enter" && addProjectType()} />
            <button onClick={addProjectType} className="h-10 bg-amber-600 text-white px-4 text-sm font-bold rounded-lg hover:bg-amber-700 active:scale-95 flex items-center gap-2">
              <Plus className="w-4 h-4" /> Add
            </button>
          </div>
        </div>
      )}
      <div className="grid grid-cols-3 gap-2">
        {sorted.map(type => (
          <div key={type} className="bg-white rounded-lg border border-slate-200 px-3 py-2.5 flex items-center justify-between hover:shadow-sm transition-shadow">
            <span className="text-xs text-slate-700 font-medium truncate mr-2">{type}</span>
            {!readOnly && (
              <button onClick={() => removeProjectType(type)} aria-label={`Remove ${type}`} className="text-red-400 hover:text-red-600 transition-colors flex-shrink-0">
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function SourcesTab({ sources, newSource, setNewSource, addSource, removeSource, setSources, readOnly, loadError }) {
  const [dragIndex, setDragIndex] = useState(null);
  const [overIndex, setOverIndex] = useState(null);

  const handleDragStart = (i) => setDragIndex(i);
  const handleDragOver = (e, i) => { e.preventDefault(); setOverIndex(i); };
  const handleDrop = (e, i) => {
    e.preventDefault();
    if (dragIndex === null || dragIndex === i) return;
    const reordered = [...sources];
    const [moved] = reordered.splice(dragIndex, 1);
    reordered.splice(i, 0, moved);
    setSources(reordered);
    setDragIndex(null); setOverIndex(null);
  };
  const handleDragEnd = () => { setDragIndex(null); setOverIndex(null); };

  return (
    <div className="max-w-3xl">
      <SettingsLoadWarning loadError={loadError} />
      {!readOnly && (
        <div className="bg-white rounded-lg border border-slate-200 p-6 mb-5">
          <h3 className="typography-card-title mb-4">Add new lead source</h3>
          <div className="flex gap-3">
            <input type="text" placeholder="Enter source name"
              className="flex-1 px-3 text-sm text-slate-900 placeholder:text-slate-400"
              value={newSource} onChange={e => setNewSource(e.target.value)}
              onKeyPress={e => e.key === "Enter" && addSource()} />
            <button onClick={addSource} className="h-10 bg-amber-600 text-white px-4 text-sm font-bold rounded-lg hover:bg-amber-700 active:scale-95 flex items-center gap-2">
              <Plus className="w-4 h-4" /> Add
            </button>
          </div>
        </div>
      )}
      {!readOnly && <p className="text-xs text-slate-400 mb-3">Drag to reorder</p>}
      <div className="grid grid-cols-2 gap-3">
        {sources.map((source, i) => (
          <div key={source}
            draggable={!readOnly}
            onDragStart={() => !readOnly && handleDragStart(i)}
            onDragOver={e => !readOnly && handleDragOver(e, i)}
            onDrop={e => !readOnly && handleDrop(e, i)}
            onDragEnd={() => !readOnly && handleDragEnd()}
            className={`bg-white rounded-lg border p-4 flex items-center justify-between hover:shadow-sm transition-all
              ${!readOnly ? 'cursor-grab active:cursor-grabbing select-none' : ''}
              ${overIndex === i && dragIndex !== i ? 'border-amber-500 bg-amber-50' : 'border-slate-200'}
              ${dragIndex === i ? 'opacity-40' : 'opacity-100'}`}
          >
            <div className="flex items-center gap-2">
              {!readOnly && <GripVertical className="w-4 h-4 text-slate-300 flex-shrink-0" />}
              <span className="text-sm text-slate-700 font-medium">{source}</span>
            </div>
            {!readOnly && (
              <button onClick={() => removeSource(source)} aria-label={`Remove ${source}`} className="text-red-400 hover:text-red-600 transition-colors">
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function EstimateFollowUpsRedirect() {
  return (
    <div className="max-w-xl">
      <div className="bg-white border border-slate-200 rounded-lg p-8 text-center">
        <div className="text-4xl mb-3">✉️</div>
        <h2 className="text-lg font-bold text-slate-800 mb-2">Estimate Follow-Up Automation</h2>
        <p className="text-sm text-slate-500 mb-5">
          Admin/manager overview, dry-run eligibility report, and the versioned email template editor
          for the automated 14-day estimate follow-up sequence.
        </p>
        <RouterLink to="/estimate-followups" className="inline-flex items-center gap-2 bg-amber-600 text-white px-5 py-2.5 text-sm font-bold rounded-lg hover:bg-amber-700 transition-colors">
          Open Estimate Follow-Ups →
        </RouterLink>
      </div>
    </div>
  );
}

function IntegrationsRedirect() {
  return (
    <div className="max-w-xl">
      <div className="bg-white border border-slate-200 rounded-lg p-8 text-center">
        <div className="text-4xl mb-3">🔗</div>
        <h2 className="text-lg font-bold text-slate-800 mb-2">Integrations Hub</h2>
        <p className="text-sm text-slate-500 mb-5">View sync status, audit logs, failed sync queue, and QB connection details.</p>
        <RouterLink to="/integrations" className="inline-flex items-center gap-2 bg-amber-600 text-white px-5 py-2.5 text-sm font-bold rounded-lg hover:bg-amber-700 transition-colors">
          Open Integrations Hub →
        </RouterLink>
      </div>
    </div>
  );
}

function ContactOwnersTab({ contactOwners, newContactOwner, setNewContactOwner, addContactOwner, removeContactOwner, readOnly, loadError }) {
  const [ownerEmails, setOwnerEmails] = useState({});
  const [editingOwner, setEditingOwner] = useState(null);
  const [editEmail, setEditEmail] = useState("");
  const [settingsId, setSettingsId] = useState(null);
  // A failed owner_emails fetch previously left `ownerEmails` at `{}`
  // silently. saveOwnerEmail spreads `ownerEmails` into its upsert payload —
  // so editing ONE owner's email while this fetch had actually failed would
  // save `{}` plus just that one owner, wiping every OTHER owner's
  // already-saved custom email. Tracked so the editor can warn first.
  const [emailsLoadError, setEmailsLoadError] = useState(null);

  useEffect(() => {
    railwaySettings.get("owner_emails").then(s => {
      if (s && s.value) {
        setSettingsId("owner_emails");
        setOwnerEmails(s.value || {});
      }
    }).catch((e) => setEmailsLoadError(e?.message || 'Failed to load saved owner emails.'));
  }, []);

  const saveOwnerEmail = async (owner, email) => {
    const updated = { ...ownerEmails, [owner]: email };
    setOwnerEmails(updated);

    await railwaySettings.upsert("owner_emails", updated, "text");

    setEditingOwner(null);
    setEditEmail("");
  };

  return (
    <div className="max-w-3xl space-y-6">
      <SettingsLoadWarning loadError={loadError} />
      <SettingsLoadWarning loadError={emailsLoadError} />
      {!readOnly && (
        <div className="bg-white rounded-lg border border-slate-200 p-6">
          <h3 className="typography-card-title mb-4">Add contact owner</h3>
          <div className="flex gap-3">
            <input type="text" placeholder="Enter name (e.g. John Smith)"
              className="flex-1 px-3 text-sm text-slate-900 placeholder:text-slate-400"
              value={newContactOwner} onChange={e => setNewContactOwner(e.target.value)}
              onKeyPress={e => e.key === "Enter" && addContactOwner()} />
            <button onClick={addContactOwner} className="h-10 bg-amber-600 text-white px-4 text-sm font-bold rounded-lg hover:bg-amber-700 active:scale-95 flex items-center gap-2">
              <Plus className="w-4 h-4" /> Add
            </button>
          </div>
        </div>
      )}

      <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
        <p className="text-xs font-semibold text-blue-900 mb-2">📧 Email Configuration Required</p>
        <p className="text-xs text-blue-800">Each owner must have an email address configured for calendar invitations, appointment reminders, and email sending.</p>
      </div>

      {contactOwners.length === 0 ? (
        <div className="bg-white rounded-lg border border-dashed border-slate-200 p-8 text-center text-slate-400 text-sm">
          No contact owners yet. Add names above.
        </div>
      ) : (
        <div className="space-y-3">
          {contactOwners.map(owner => (
            <div key={owner} className="bg-white rounded-lg border border-slate-200 p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1">
                  <p className="text-sm font-semibold text-slate-900">{owner}</p>
                  {editingOwner === owner ? (
                    <div className="mt-2 flex gap-2">
                      <input
                        type="email"
                        value={editEmail}
                        onChange={e => setEditEmail(e.target.value)}
                        placeholder="owner@company.com"
                        className="flex-1 border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500"
                      />
                      <button
                        onClick={() => saveOwnerEmail(owner, editEmail)}
                        className="px-3 py-2 bg-emerald-600 text-white text-xs font-semibold rounded-lg hover:bg-emerald-700 transition-colors"
                      >
                        Save
                      </button>
                      <button
                        onClick={() => setEditingOwner(null)}
                        className="px-3 py-2 bg-slate-100 text-slate-600 text-xs font-semibold rounded-lg hover:bg-slate-200 transition-colors"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <div className="mt-2">
                      {ownerEmails[owner] ? (
                        <div className="flex items-center gap-2">
                          <p className="text-xs text-slate-600">
                            <span className="font-semibold">Email:</span> {ownerEmails[owner]}
                          </p>
                          <span className="w-2 h-2 bg-emerald-500 rounded-full"></span>
                        </div>
                      ) : (
                        <p className="text-xs text-red-600">⚠️ No email configured</p>
                      )}
                    </div>
                  )}
                </div>
                {!readOnly && (
                  <div className="flex gap-2">
                    <button
                      onClick={() => {
                        setEditingOwner(owner);
                        setEditEmail(ownerEmails[owner] || "");
                      }}
                      className="px-2.5 py-1.5 text-xs font-semibold text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
                    >
                      Edit Email
                    </button>
                    <button onClick={() => removeContactOwner(owner)} aria-label={`Remove ${owner}`} className="px-2.5 py-1.5 text-xs font-semibold text-red-600 border border-red-200 rounded-lg hover:bg-red-50 transition-colors">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AccountDeletionTab() {
  const [confirmEmail, setConfirmEmail] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState(null);
  const [user, setUser] = useState(null);

  useEffect(() => {
    railwayApi.me().then(r => r.user).then(u => setUser(u));
  }, []);

  const handleDelete = async () => {
    setError(null);
    if (!user || confirmEmail.toLowerCase() !== user.email.toLowerCase()) {
      setError("Email does not match");
      return;
    }

    setDeleting(true);
    try {
      // Delete user account (admin-level operation)
      // TODO: Railway user delete endpoint not yet available
      // await railwayRequest('/auth/me', { method: 'DELETE' });
      // Logout and redirect
      railwayApi.logout("/");
    } catch (e) {
      setError(e.message || "Failed to delete account");
      setDeleting(false);
    }
  };

  if (!user) return null;

  return (
    <div className="max-w-2xl">
      <div className="bg-red-50 border border-red-200 rounded-xl p-6 space-y-5">
        <div className="flex items-start gap-4">
          <Trash2 className="w-6 h-6 text-red-600 flex-shrink-0 mt-0.5" />
          <div className="flex-1">
            <h3 className="text-sm font-bold text-red-900 uppercase tracking-wide">Delete Account</h3>
            <p className="text-xs text-red-800 mt-2">
              This action is permanent. All your account data will be permanently removed from the system. This cannot be undone.
            </p>
          </div>
        </div>

        <div className="bg-white rounded-lg p-4 space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-2">
              Your Email: <span className="text-red-600 font-bold">{user.email}</span>
            </label>
            <p className="text-xs text-slate-500 mb-3">
              To confirm deletion, type your email address below:
            </p>
            <input
              type="email"
              placeholder="Type your email to confirm"
              value={confirmEmail}
              onChange={e => setConfirmEmail(e.target.value)}
              className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-500"
            />
          </div>

          {error && (
            <div className="bg-red-100 border border-red-300 rounded-lg px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}

          <button
            onClick={handleDelete}
            disabled={deleting || confirmEmail.toLowerCase() !== user.email.toLowerCase()}
            className="w-full px-4 py-3 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-sm font-bold rounded-lg transition-colors flex items-center justify-center gap-2"
          >
            <Trash2 className="w-4 h-4" />
            {deleting ? 'Deleting...' : 'Delete My Account'}
          </button>
        </div>
      </div>
    </div>
  );
}

function QuickBooksMainTab() {
  const [syncSubTab, setSyncSubTab] = useState("quickbooks");

  return (
    <div>
      {/* Sub-tab bar */}
      <div className="flex bg-white border border-slate-200 rounded-lg p-1 gap-0.5 mb-6 flex-wrap">
        {[
          { id: "quickbooks",        label: "Connection & Sync",  emoji: "💼" },
          { id: "integrations_page", label: "Full Hub",           emoji: "🌐" },
        ].map(sub => (
          <button
            key={sub.id}
            onClick={() => setSyncSubTab(sub.id)}
            className={`btn-compact inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md transition-all ${
              syncSubTab === sub.id
                ? "bg-amber-600 text-white shadow-sm"
                : "text-slate-500 hover:text-slate-700 hover:bg-slate-50"
            }`}
          >
            <span>{sub.emoji}</span>
            <span>{sub.label}</span>
          </button>
        ))}
      </div>

      {syncSubTab === "quickbooks" && <QuickBooksSyncTab />}
      {syncSubTab === "integrations_page" && <IntegrationsRedirect />}
    </div>
  );
}

function EmailSettingsTab() {
  return (
    <div className="max-w-3xl">
      <div className="bg-white rounded-lg border border-slate-200 p-6 hover:shadow-md transition-all">
        <h3 className="typography-card-title mb-4">Invoice Email Settings</h3>
        <p className="text-sm text-slate-600 mb-6">Invoices are automatically distributed and attached when created in QuickBooks.</p>
        <div className="space-y-4">
          <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-4">
            <div className="text-xs font-bold text-emerald-900 mb-2">✅ New Invoice Workflow</div>
            <div className="text-xs text-emerald-800 space-y-1">
              <div>• Email sent to: Customer email + Sales rep email</div>
              <div>• PDF automatically saved to: Lead Attachments</div>
              <div>• Metadata tracked: QB Invoice ID, Amount, Date</div>
              <div>• Badge added: "QuickBooks Invoice"</div>
              <div>• Office receives: No longer emailed (saved in lead record instead)</div>
            </div>
          </div>
          <div className="mt-6 pt-6 border-t border-slate-100">
            <h3 className="text-xs font-semibold text-slate-700 mb-3">Invoice Attachment Storage</h3>
            <div className="text-xs text-slate-600 space-y-2 bg-slate-50 rounded-lg p-3">
              <div>📎 <strong>Automatic PDF Storage:</strong></div>
              <div className="ml-4 space-y-1">
                <div>• Every QB invoice PDF is downloaded and stored</div>
                <div>• File name format: "Invoice #[NUM] - [Customer] - [DATE].pdf"</div>
                <div>• Accessible via lead's Attachments section</div>
                <div>• Includes QB invoice metadata and payment status</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}