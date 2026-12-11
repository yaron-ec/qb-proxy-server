// Rebuild trigger 2026-09-03: QB internal path fixes — (1) QuickBooksSyncTab
// OAuth popup listener/timer now stored in refs and cleaned up on unmount,
// preventing stale postMessage from re-setting connectError on page load;
// (2) QBStatusPanel not_found handling now uses includes() to catch both exact
// "not_found" and "Railway API 404" (non-JSON response); (3) ProjectTab label
// corrected from "HANDOFF ESTIMATE" to "QUICKBOOKS ESTIMATES" to match the
// panel's actual data source (HandoffEstimatesPanel shows QB estimates).
// Rebuild trigger 2026-09-01: auth reconciliation — apiCall now refreshes on
// 403 (stale JWT role recovery), ADMIN_EMAILS bypass removed, DealDetail
// distinguishes 403/401/404. Forces Base44 published app to serve current code.
import { Toaster } from "@/components/ui/toaster"
import { TooltipProvider } from "@/components/ui/tooltip"
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClientInstance } from '@/lib/query-client'
import { BrowserRouter as Router, Route, Routes, useLocation, Navigate } from 'react-router-dom';
import React from 'react';
import PageNotFound from './lib/PageNotFound';
import { AuthProvider, useAuth } from '@/lib/AuthContext';
import { SyncProvider } from '@/lib/syncContext';
import SyncStatusPremium from '@/components/SyncStatusPremium';
import UserNotRegisteredError from '@/components/UserNotRegisteredError';
import MobileNav from '@/components/MobileNav';
import FollowUpReminderPopup from '@/components/FollowUpReminderPopup';
// Add page imports here
import MyDiag from './pages/MyDiag';
import Login from './pages/Login';
import Layout from './components/Layout';
import Dashboard from './pages/Dashboard';
import Leads from './pages/LeadsModern';
import DNQLeads from './pages/DNQLeads';
import LeadDetailModern from './pages/LeadDetailModern';
import LeadCapture from './pages/LeadCapture';
import Settings from './pages/Settings';
import SystemHealth from './pages/SystemHealth';
import Integrations from './pages/Integrations';
import EstimateFollowUps from './pages/EstimateFollowUps';
import EmailCampaigns from './pages/EmailCampaigns';
import Marketing from './pages/Marketing';
import EmailCampaignDetail from './pages/EmailCampaignDetail';
import QBCallback from './pages/QBCallback';
import DealDetail from './pages/DealDetail';
import Deals from './pages/Deals';
import Reports from './pages/Reports';
import MobileDayView from './pages/MobileDayView';
import KanbanBoard from './pages/KanbanBoard';
import ErrorBoundary from './components/ErrorBoundary';
import AcceptInvite from './pages/AcceptInvite';
import PlatformCompanies from './pages/PlatformCompanies';

// Page content wrapper — renders children directly.
// The previous AnimatePresence mode="wait" wrapper caused detail pages to
// stay invisible (opacity:0) when navigating from list → detail: React reused
// the same PageContentWrapper instance, AnimatePresence saw a key change, and
// mode="wait" delayed mounting the new content until the old content's exit
// animation completed. If anything interrupted the enter animation, the new
// page stayed at opacity:0 — invisible. This affected BOTH leads and deals
// detail pages identically. Removing the wrapper ensures immediate render.
//
// ErrorBoundary here is NOT that same mistake — it adds no animation/timing
// behavior, only a catch for uncaught render errors. Production defect: Lead
// Detail's Owner field crashed the ENTIRE app to a blank white screen because
// no boundary existed anywhere above any page. Every route gets one here
// (Lead Detail also keeps its own, more specific one — defense in depth);
// resetKey=pathname means navigating to a different page/record always
// clears a stale error instead of getting stuck.
const PageContentWrapper = ({ children }) => {
  const location = useLocation();
  return (
    <div className="h-full">
      <ErrorBoundary name="PageContentWrapper" resetKey={location.pathname}>
        {children}
      </ErrorBoundary>
    </div>
  );
};

const AuthenticatedApp = () => {
  const { isLoadingAuth, isLoadingPublicSettings, authError, navigateToLogin, checkAppState, user } = useAuth();
  const location = useLocation();

  // Public routes — skip auth checks entirely
  const isPublicRoute = ['/capture', '/login', '/accept-invite'].includes(window.location.pathname);
  if (isPublicRoute) {
    return (
      <Routes>
        <Route path="/capture" element={<LeadCapture />} />
        <Route path="/login" element={<Login />} />
        {/* Account activation (PRODUCTIZATION — multi-company onboarding
            workflow): reached from an invite email, by definition before
            the visitor has ever signed in — must stay public/unauthenticated,
            same as /login. */}
        <Route path="/accept-invite" element={<AcceptInvite />} />
      </Routes>
    );
  }

  // Show loading spinner while checking app public settings or auth
  if (isLoadingPublicSettings || isLoadingAuth) {
    return (
      <div className="fixed inset-0 flex flex-col items-center justify-center gap-3">
        <div className="w-8 h-8 border-4 border-slate-200 border-t-slate-800 rounded-full animate-spin"></div>
        <p className="text-xs text-slate-400">Loading EC CRM…</p>
      </div>
    );
  }

  // Handle authentication errors
  if (authError) {
    if (authError.type === 'user_not_registered' || authError.type === 'user_not_authorized') {
      return <UserNotRegisteredError authError={authError} user={user} />;
    } else if (authError.type === 'auth_required') {
      // Railway auth: route to the native login page (Google SSO + email/password).
      // Production incident (November 2026): following a New Lead/incoming-SMS
      // email link while logged out always landed on the dashboard after
      // signing in, never back on the lead the link was for — the original
      // destination was discarded right here. Preserved as ?returnTo=<path>
      // (sanitizeReturnTo validates it's a same-origin internal path on the
      // way back out in Login.jsx — never an open-redirect vector).
      {
        const dest = `${location.pathname}${location.search}`;
        const returnTo = dest && dest !== '/' ? `?returnTo=${encodeURIComponent(dest)}` : '';
        return <Navigate to={`/login${returnTo}`} replace />;
      }
    } else if (authError.type === 'network_error') {
      // Timeout or connection failure — show retry screen instead of infinite spinner
      return (
        <div className="fixed inset-0 flex flex-col items-center justify-center gap-4 px-8 text-center bg-white">
          <div className="w-12 h-12 rounded-full bg-red-50 flex items-center justify-center">
            <svg className="w-6 h-6 text-red-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M12 3a9 9 0 100 18A9 9 0 0012 3z" />
            </svg>
          </div>
          <div>
            <p className="text-base font-semibold text-slate-800">Connection problem</p>
            <p className="text-sm text-slate-500 mt-1">{authError.message}</p>
          </div>
          <button
            onClick={checkAppState}
            className="px-5 py-2.5 bg-slate-900 text-white text-sm font-semibold rounded-lg hover:bg-slate-800 active:scale-95 transition-all"
          >
            Retry
          </button>
          <button
            onClick={() => { localStorage.clear(); navigateToLogin(); }}
            className="text-xs text-slate-400 underline"
          >
            Clear session &amp; sign in again
          </button>
        </div>
      );
    }
  }

  // Render the main app — Layout wraps Routes (sidebar stays mounted, only page content changes)
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/" element={<PageContentWrapper><Dashboard /></PageContentWrapper>} />
        {/* Backward-compatible deep link — Appointment Map is retired as a
            separate primary nav destination; My Day's Map view (which
            reuses this same DailyMap implementation, see
            pages/MobileDayView.jsx) is now canonical. */}
        <Route path="/daily-map" element={<Navigate to="/my-day?view=map" replace />} />
        <Route path="/my-day" element={<PageContentWrapper><MobileDayView /></PageContentWrapper>} />
        <Route path="/kanban" element={<PageContentWrapper><KanbanBoard /></PageContentWrapper>} />
        <Route path="/leads" element={<PageContentWrapper><Leads /></PageContentWrapper>} />
        <Route path="/leads/dnq" element={<PageContentWrapper><DNQLeads /></PageContentWrapper>} />
        <Route path="/leads/:id" element={<PageContentWrapper><LeadDetailModern /></PageContentWrapper>} />
        <Route path="/deals" element={<PageContentWrapper><Deals /></PageContentWrapper>} />
        <Route path="/deals/:id" element={<PageContentWrapper><DealDetail /></PageContentWrapper>} />
        <Route path="/reports" element={<PageContentWrapper><Reports /></PageContentWrapper>} />
        {/* Admin + campaign-manager (currentUser?.role==='admin' ||
            is_campaign_manager) — Marketing.jsx itself narrows further:
            only an admin sees the Website & Growth reporting data; a
            campaign-manager-only user sees just the Email Campaigns card.
            Real enforcement is server-side (lib/rbac.js#requireRole('admin')
            on routes/marketingReport.js, requireCampaignManager on
            routes/emailCampaigns.js) -- this route renders for any
            authenticated user, same advisory-only shape as every other
            role-narrowed route here. */}
        <Route path="/marketing" element={<PageContentWrapper><Marketing /></PageContentWrapper>} />
        <Route path="/settings" element={<PageContentWrapper><Settings /></PageContentWrapper>} />
        <Route path="/system-health" element={<PageContentWrapper><SystemHealth /></PageContentWrapper>} />
        <Route path="/integrations" element={<PageContentWrapper><Integrations /></PageContentWrapper>} />
        <Route path="/estimate-followups" element={<PageContentWrapper><EstimateFollowUps /></PageContentWrapper>} />
        {/* Campaign-manager-only (currentUser?.is_campaign_manager) — same
            client-is-advisory-only/server-is-the-real-gate shape as the
            Platform Companies route just below: lib/rbac.js#requireCampaignManager
            enforces this on every backend route; these two routes render for
            any authenticated user, and EmailCampaigns.jsx itself shows nothing
            for anyone the backend would 403. */}
        <Route path="/email-campaigns" element={<PageContentWrapper><EmailCampaigns /></PageContentWrapper>} />
        <Route path="/email-campaigns/:id" element={<PageContentWrapper><EmailCampaignDetail /></PageContentWrapper>} />
        {/* Platform-admin-only — see lib/rbac.js#requirePlatformAdmin and
            PlatformCompanies.jsx's own client-side gate (the server check is
            the real boundary; this route renders for anyone authenticated,
            same as every other route here, and the page itself shows nothing
            to a non-platform-admin). */}
        <Route path="/platform/companies" element={<PageContentWrapper><PlatformCompanies /></PageContentWrapper>} />
      </Route>
      <Route path="/qb-callback" element={<QBCallback />} />
      <Route path="/my-diag" element={<MyDiag />} />
      <Route path="*" element={<PageNotFound />} />
    </Routes>
  );
};


function App() {

  return (
    <AuthProvider>
      <SyncProvider>
        <QueryClientProvider client={queryClientInstance}>
          <TooltipProvider>
          <Router>
            <div className="flex flex-col h-screen" data-build="2026-08-28-railway-only">
              <AuthenticatedApp />
              <MobileNav />
              <SyncStatusPremium />
              <FollowUpReminderPopup />
            </div>
          </Router>
          <Toaster />
          </TooltipProvider>
        </QueryClientProvider>
      </SyncProvider>
    </AuthProvider>
  )
}

export default App