import { Fragment } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft } from "lucide-react";

/**
 * PageHeader — the ONE shared top navigation bar for every CRM page reached
 * as a "subpage" of another section (Settings, Marketing, etc.): a back
 * control plus a breadcrumb trail, followed by an optional title/subtitle/
 * actions row.
 *
 * Built December 2026 to replace several independently-hand-rolled headers
 * (Settings, Integrations, PlatformCompanies, SystemHealth, EstimateFollowUps,
 * Marketing, EmailCampaigns, EmailCampaignDetail) that had drifted into
 * visibly different heights, spacing, typography, and back-navigation
 * patterns — some with a breadcrumb bar AND a separate "Back to X" button
 * (redundant), some with no back-navigation at all. This is the one place
 * that pattern lives now; a future page should use this rather than
 * hand-rolling its own header again.
 *
 * Deliberately never renders a Logout control — the main sidebar
 * (components/Layout.jsx) already has the one, permanent Logout button, on
 * both the expanded and collapsed sidebar states. A per-page Logout button
 * here would just be a second, redundant way to do the same thing.
 *
 * @param {string} [backTo] - route to navigate to for the leading "Back"
 *   link (e.g. "/leads" for a true top-level page). Omit when the page's
 *   own crumbs already provide a way back (e.g. a Settings subpage, where
 *   the first crumb IS "Settings").
 * @param {string} [backLabel="Back"]
 * @param {Array<{label: string, to?: string, onClick?: () => void}>} [crumbs]
 *   Ordered breadcrumb trail. An entry with `to` renders as a real route
 *   Link; an entry with `onClick` (and no `to`) renders as a button — used
 *   by a page like Settings whose "category" navigation is internal React
 *   state, not a route change, so the exact same header can still be
 *   reused there. An entry with neither renders as plain, non-interactive
 *   text. The LAST entry is always styled as the current page (amber),
 *   whether or not it's interactive.
 * @param {string} [title] - optional page title (renders as <h1>); omit
 *   when a page wants the breadcrumb bar only (e.g. Settings' own landing
 *   page already renders its own "Settings" heading inline with its intro
 *   copy, so it only uses the breadcrumb-bar half of this component).
 * @param {string} [subtitle]
 * @param {import('react').ReactNode} [actions] - right-aligned buttons in
 *   the title row (e.g. a Refresh button).
 */
export function PageHeader({ backTo, backLabel = "Back", crumbs = [], title, subtitle, actions }) {
  return (
    <>
      <div className="bg-white border-b border-border px-4 sm:px-6 py-4 flex items-center gap-2 flex-wrap flex-shrink-0">
        {backTo && (
          <>
            <Link to={backTo} className="flex items-center gap-1.5 typography-helper-text hover:text-slate-900 transition-colors btn-compact">
              <ArrowLeft className="w-3.5 h-3.5" /> {backLabel}
            </Link>
            {crumbs.length > 0 && <span className="text-border">/</span>}
          </>
        )}
        {crumbs.map((crumb, i) => {
          const isLast = i === crumbs.length - 1;
          return (
            <Fragment key={i}>
              {i > 0 && <span className="text-border">/</span>}
              {crumb.to ? (
                <Link
                  to={crumb.to}
                  className={`typography-helper-text hover:text-slate-900 transition-colors btn-compact ${isLast ? "text-amber-600 font-semibold" : ""}`}
                >
                  {crumb.label}
                </Link>
              ) : crumb.onClick ? (
                <button
                  onClick={crumb.onClick}
                  className={`typography-helper-text hover:text-slate-900 transition-colors btn-compact ${isLast ? "text-amber-600 font-semibold" : ""}`}
                >
                  {crumb.label}
                </button>
              ) : (
                <span className={isLast ? "typography-label text-amber-600" : "typography-helper-text"}>{crumb.label}</span>
              )}
            </Fragment>
          );
        })}
      </div>
      {(title || actions) && (
        <div className="px-4 sm:px-6 pt-6 pb-1 flex items-start justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            {title && <h1 className="typography-page-title">{title}</h1>}
            {subtitle && <p className="typography-helper-text mt-1">{subtitle}</p>}
          </div>
          {actions && <div className="flex items-center gap-2 flex-shrink-0">{actions}</div>}
        </div>
      )}
    </>
  );
}
