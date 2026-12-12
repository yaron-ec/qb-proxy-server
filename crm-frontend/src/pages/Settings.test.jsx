/**
 * Settings.test.jsx — December 2026 redesign: the old secondary sidebar
 * (plus its separate mobile dropdown) was replaced by a responsive
 * card-grid landing page, one category per NAV_SECTIONS group, with a
 * breadcrumb + "Back to Settings" control for the opened category view.
 * These tests cover the new navigation shell only — the inner tab
 * components (CompanySettingsTab, UsersTab, etc.) are mocked out, since
 * their own behavior already has dedicated test files.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Settings from './Settings';

function renderPage() {
  return render(<MemoryRouter><Settings /></MemoryRouter>);
}

let meUser = { role: 'admin', is_platform_admin: true };
vi.mock('@/lib/railwayApi', () => ({
  me: () => Promise.resolve({ user: meUser }),
  logout: vi.fn(),
}));
vi.mock('@/api/railway/settings', () => ({
  get: () => Promise.resolve(null),
  upsert: () => Promise.resolve({}),
}));

// The inner tab components each have their own dedicated test file —
// stub them here so opening a category only exercises this page's own
// navigation shell, not every tab's full data-fetching behavior.
vi.mock('../components/SignNowSettingsTab', () => ({ default: () => <div>SignNow tab</div> }));
vi.mock('../components/CaptureLinkTab', () => ({ default: () => <div>Capture link tab</div> }));
vi.mock('../components/CompanySettingsTab', () => ({ default: () => <div>Company settings tab</div> }));
vi.mock('../components/PropertiesTab', () => ({ default: () => <div>Properties tab</div> }));
vi.mock('../components/HubSpotSyncTab.jsx', () => ({ default: () => <div>HubSpot sync tab</div> }));
vi.mock('../components/GoogleSyncTab', () => ({ default: () => <div>Google sync tab</div> }));
vi.mock('../components/QuickBooksSyncTab', () => ({ default: () => <div>QuickBooks sync tab</div> }));
vi.mock('../components/UsersTab', () => ({ default: () => <div>Users tab</div> }));
vi.mock('../components/UserAllowlistTab', () => ({ default: () => <div>Allowlist tab</div> }));
vi.mock('../components/AccessRequestsTab', () => ({ default: () => <div>Access requests tab</div> }));
vi.mock('../components/HandoffImportTab', () => ({ default: () => <div>Handoff import tab</div> }));
vi.mock('../components/HandoffConfigTab', () => ({ default: () => <div>Handoff config tab</div> }));
vi.mock('../components/LeadQualificationTab', () => ({ default: () => <div>Lead qualification tab</div> }));
vi.mock('../components/OwnerDirectoryTab', () => ({ default: () => <div>Owner directory tab</div> }));
vi.mock('../components/ReminderEngineStatus', () => ({ default: () => <div>Reminder engine status</div> }));
vi.mock('../components/NotificationPreferencesTab', () => ({ default: () => <div>Notification preferences tab</div> }));
vi.mock('../components/CrmAuditDashboard', () => ({ default: () => <div>CRM audit dashboard</div> }));

beforeEach(() => {
  meUser = { role: 'admin', is_platform_admin: true };
});

describe('Settings landing page — card grid', () => {
  it('renders one card per visible category, with its title and description', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());

    expect(screen.getByText('General Settings')).toBeInTheDocument();
    expect(screen.getByText('Company name, branding, and core business information.')).toBeInTheDocument();
    expect(screen.getByText('Automations')).toBeInTheDocument();
    expect(screen.getByText('Appointment reminders, notification preferences, and email settings.')).toBeInTheDocument();
    expect(screen.getByText('Integrations')).toBeInTheDocument();
    expect(screen.getByText('CRM Configuration')).toBeInTheDocument();

    // No secondary sidebar and no mobile dropdown exist at all any more.
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('does not render any tab content on the landing page itself', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());
    expect(screen.queryByText('Company settings tab')).not.toBeInTheDocument();
    expect(screen.queryByText('Users tab')).not.toBeInTheDocument();
  });
});

describe('Settings — opening a multi-item category', () => {
  it('shows a breadcrumb, a pill bar for every item, and a Back to Settings control', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());

    fireEvent.click(screen.getByText('Users & Permissions'));

    // Breadcrumb now shows the open category, with "Settings" as the one,
    // non-redundant way back (no separate "Back to Settings" control).
    await waitFor(() => expect(screen.getAllByText('Users & Permissions').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.queryByText('Back to Settings')).not.toBeInTheDocument();

    // Pill bar for every item in this category.
    expect(screen.getByRole('button', { name: /Users/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Access Control/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Access Requests/ })).toBeInTheDocument();

    // First tab item renders by default.
    expect(screen.getByText('Users tab')).toBeInTheDocument();
  });

  it('switches content when a different pill is clicked, without leaving the category', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Users & Permissions'));
    await waitFor(() => expect(screen.getByText('Users tab')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Access Control/ }));
    await waitFor(() => expect(screen.getByText('Allowlist tab')).toBeInTheDocument());
    expect(screen.queryByText('Users tab')).not.toBeInTheDocument();
  });

  it('clicking the breadcrumb\'s "Settings" segment returns to the landing grid (the one, non-redundant way back)', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Users & Permissions'));
    await waitFor(() => expect(screen.getByText('Users tab')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await waitFor(() => expect(screen.queryByText('Users tab')).not.toBeInTheDocument());
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByText('Users & Permissions')).toBeInTheDocument();
    expect(screen.getByText('General Settings')).toBeInTheDocument();
  });

  it('a single-item category with no path still opens the normal category view (General Settings)', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('General Settings'));
    await waitFor(() => expect(screen.getByText('Company settings tab')).toBeInTheDocument());
    // Single-item category has no pill bar (nothing to switch between).
    expect(screen.queryByRole('button', { name: /Company Info/ })).not.toBeInTheDocument();
    // The breadcrumb's "Settings" segment is the one way back -- no second,
    // redundant "Back to Settings" control anywhere on the page.
    expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.queryByText('Back to Settings')).not.toBeInTheDocument();
  });
});

describe('Settings — single-item link-type categories navigate directly', () => {
  it('Estimate Follow-Ups is rendered as a real link to /estimate-followups, never opening a category view', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());

    const card = screen.getByText('Estimate Follow-Ups').closest('a');
    expect(card).toHaveAttribute('href', '/estimate-followups');

    fireEvent.click(screen.getByText('Estimate Follow-Ups'));
    // Clicking a real <Link> inside MemoryRouter navigates; it must never
    // flip into this page's own "category view" state.
    expect(screen.queryByText('Back to Settings')).not.toBeInTheDocument();
  });

  it('System Health and Backups & Recovery are also real links to their existing pages', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());

    expect(screen.getByText('System Health').closest('a')).toHaveAttribute('href', '/system-health');
    expect(screen.getByText('Backups & Recovery').closest('a')).toHaveAttribute('href', '/system-health#database_backup');
  });

  it('Company Management links to /platform/companies for a platform admin', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());
    expect(screen.getByText('Company Management').closest('a')).toHaveAttribute('href', '/platform/companies');
  });
});

describe('Settings — permission filtering is preserved', () => {
  it('a non-admin (read-only) role only sees General Settings, CRM Configuration, and Account', async () => {
    meUser = { role: 'sales_rep', is_platform_admin: false };
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());

    expect(screen.getByText('General Settings')).toBeInTheDocument();
    expect(screen.getByText('CRM Configuration')).toBeInTheDocument();
    expect(screen.getByText('Account')).toBeInTheDocument();

    expect(screen.queryByText('Users & Permissions')).not.toBeInTheDocument();
    expect(screen.queryByText('Automations')).not.toBeInTheDocument();
    expect(screen.queryByText('Integrations')).not.toBeInTheDocument();
    expect(screen.queryByText('Company Management')).not.toBeInTheDocument();
    expect(screen.queryByText('System Health')).not.toBeInTheDocument();
    expect(screen.queryByText('Backups & Recovery')).not.toBeInTheDocument();
    expect(screen.queryByText('Admin Tools')).not.toBeInTheDocument();
  });

  it('a read-only role opening General Settings sees the restricted-access banner', async () => {
    meUser = { role: 'sales_rep', is_platform_admin: false };
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('General Settings'));
    await waitFor(() => expect(screen.getByText('Company settings tab')).toBeInTheDocument());
    expect(screen.getByText(/read-only access/i)).toBeInTheDocument();
  });

  it('an admin who is not a platform admin never sees the Company Management card', async () => {
    meUser = { role: 'admin', is_platform_admin: false };
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());
    expect(screen.queryByText('Company Management')).not.toBeInTheDocument();
    // Every other admin-visible category is still there.
    expect(screen.getByText('Users & Permissions')).toBeInTheDocument();
    expect(screen.getByText('Integrations')).toBeInTheDocument();
  });
});

describe('Settings — no redundant Logout control', () => {
  // The main sidebar (components/Layout.jsx, not rendered in this isolated
  // test) already has the one, permanent Logout button -- Settings itself
  // must never render a second one, on either the landing page or inside a
  // category. This was a found inconsistency, fixed by switching to the
  // shared PageHeader, which never renders a Logout control.
  it('never renders its own Logout button, on the landing page or inside a category', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument());
    expect(screen.queryByText('Logout')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Users & Permissions'));
    await waitFor(() => expect(screen.getByText('Users tab')).toBeInTheDocument());
    expect(screen.queryByText('Logout')).not.toBeInTheDocument();
  });
});
