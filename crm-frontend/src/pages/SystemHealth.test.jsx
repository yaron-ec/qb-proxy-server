/**
 * SystemHealth.test.jsx — Admin System Health page (redesigned in the
 * System Health UI-consistency + real-integration-audit pass). Proves:
 * admin sees data, non-admin sees an access message (never the data),
 * a disabled module never renders as Disconnected/Degraded, a module whose
 * flag has no real enforcement (sms — a deliberate, permanent exception,
 * see lib/systemHealthChecks.js's MODULE_FLAG_ENFORCED) is never silently
 * reported as Disabled from the flag alone, "Run Live Checks" triggers the
 * ?verify=1 path distinctly from the default fast refresh, and no secret
 * value ever appears in the rendered output.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render as rtlRender, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SystemHealth from './SystemHealth';

// SystemHealth now renders the shared PageHeader, which uses react-router-dom's
// <Link> for its breadcrumb -- every render() in this file needs a Router
// context, matching the established convention in Settings.test.jsx and
// Integrations.qbAuth.test.jsx.
function render(ui) {
  return rtlRender(ui, { wrapper: MemoryRouter });
}

const get = vi.fn();
vi.mock('@/api/railway/systemInfo', () => ({
  get: (...a) => get(...a),
}));

let mockUser = { role: 'admin', email: 'admin@acme.example' };
vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));

function integration(overrides = {}) {
  return {
    module_enabled: true,
    flag_enforced: true,
    state: 'CONNECTED',
    credential_source: 'database',
    missing_env: [],
    supports_live_check: true,
    live_check: { ok: true, degraded: false, message: 'Verified via a read-only call.', checked_at: new Date().toISOString() },
    recency: null,
    ...overrides,
  };
}

function fixture(overrides = {}) {
  return {
    product_version: '1.0.0',
    build_commit: 'abc123def456',
    installation: { company_name: 'Acme Remodeling', installation_id: 'inst-1' },
    schema: { migrations_applied: 45, last_migration_applied_at: new Date().toISOString() },
    integrations: {
      quickbooks: integration({ state: 'CONNECTED' }),
      meta: integration({
        module_enabled: false, flag_enforced: true, state: 'DISABLED',
        credential_source: 'none', missing_env: ['META_APP_SECRET'], supports_live_check: false, live_check: null,
      }),
      sms: integration({
        module_enabled: false, flag_enforced: false, state: 'NOT_CONFIGURED',
        credential_source: 'none', missing_env: [], supports_live_check: true, live_check: null,
      }),
    },
    verified: false,
    generated_at: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  get.mockReset();
  mockUser = { role: 'admin', email: 'admin@acme.example' };
  // Default: /sw.js fetch succeeds with a real-looking build hash, so
  // existing tests that don't care about frontend-build-hash rendering
  // aren't affected by the new effect firing on every mount.
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    text: () => Promise.resolve("const CACHE_VERSION = 'ec-crm-vTESTHASH123456';"),
  });
});

describe('SystemHealth', () => {
  it('admin sees installation identity and integration states', async () => {
    get.mockResolvedValue(fixture());
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Acme Remodeling')).toBeTruthy());
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(get).toHaveBeenCalledWith({ verify: false });
  });

  it('non-admin sees an access message, never installation data', async () => {
    mockUser = { role: 'sales_rep', email: 'rep@acme.example' };
    get.mockResolvedValue(fixture());
    render(<SystemHealth />);
    expect(screen.getByText(/admins only/i)).toBeTruthy();
    expect(screen.queryByText('Acme Remodeling')).toBeFalsy();
  });

  it('renders the frontend build hash read from the live /sw.js, distinct from the backend build commit', async () => {
    get.mockResolvedValue(fixture());
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve("/** sw */\nconst CACHE_VERSION = 'ec-crm-vdeadbeef1234567';\n"),
    });
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('deadbeef1234')).toBeTruthy());
    expect(global.fetch).toHaveBeenCalledWith('/sw.js', { cache: 'no-store' });
    // Backend's own build_commit (routes/systemInfo.js, pre-existing) still
    // renders separately -- the two must never be conflated.
    expect(screen.getByText('abc123def456')).toBeTruthy();
  });

  it('frontend build hash shows "unavailable" when /sw.js fails to fetch, never a blank or stale value', async () => {
    get.mockResolvedValue(fixture());
    global.fetch = vi.fn().mockRejectedValue(new Error('network error'));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('unavailable')).toBeTruthy());
  });

  it('frontend build hash shows "unavailable" when the build-hash placeholder was never replaced (e.g. a non-production build)', async () => {
    get.mockResolvedValue(fixture());
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve("const CACHE_VERSION = 'ec-crm-v__BUILD_HASH__';"),
    });
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('unavailable')).toBeTruthy());
  });

  it('a disabled module never renders as Disconnected or Degraded', async () => {
    get.mockResolvedValue(fixture());
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Disabled')).toBeTruthy());
    expect(screen.queryByText('Disconnected')).toBeFalsy();
    expect(screen.queryByText('Degraded')).toBeFalsy();
  });

  it('a module with an unenforced flag is never reported Disabled from the flag alone', async () => {
    // sms: module_enabled=false but flag_enforced=false (deliberate,
    // permanent exception — lib/reminderAlerts.js's Twilio critical-alert
    // channel is never gated by design) — real state must come from
    // credential evidence (NOT_CONFIGURED here), never a fabricated DISABLED.
    get.mockResolvedValue(fixture());
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Not Configured')).toBeTruthy());
    expect(screen.getByText(/toggle has no effect yet/i)).toBeTruthy();
  });

  it('"Run Live Checks" requests the verify=1 path distinctly from Refresh', async () => {
    get.mockResolvedValue(fixture());
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Acme Remodeling')).toBeTruthy());

    get.mockResolvedValue(fixture({ verified: true }));
    fireEvent.click(screen.getByText('Run Live Checks'));
    await waitFor(() => expect(get).toHaveBeenLastCalledWith({ verify: true }));
    await waitFor(() => expect(screen.getByText(/live connectivity checks included/i)).toBeTruthy());
  });

  it('surfaces recency evidence for inbound-only webhook integrations', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        website_intake: integration({
          module_enabled: true, flag_enforced: true, state: 'CONFIGURED',
          credential_source: 'webhook_secret', missing_env: [], supports_live_check: false, live_check: null,
          recency: { last_lead_received_at: '2026-01-01T00:00:00Z', total_leads_received: 7 },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/7 total/)).toBeTruthy());
  });

  it('October 2026 incident diagnostics: surfaces the SMS webhook base-URL source and flags the CRM_PUBLIC_URL fallback as a warning', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        sms: integration({
          module_enabled: true, flag_enforced: false, state: 'CONFIGURED',
          credential_source: 'env', missing_env: [], supports_live_check: true, live_check: null,
          recency: { last_lead_received_at: null, total_leads_received: 0 },
          delivery_failures: { recent_24h: 3, total: 10, last_rejected_at: '2026-10-24T12:00:00Z' },
          webhook_config: {
            base_url_source: 'CRM_PUBLIC_URL_fallback',
            inbound_webhook_url: 'https://crm.ecconstructiongroup.com/api/v1/sms-webhook/inbound',
            status_webhook_url: 'https://crm.ecconstructiongroup.com/api/v1/sms-webhook/status',
          },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/CRM_PUBLIC_URL \(fallback\)/)).toBeTruthy());
    expect(screen.getByText(/Set TWILIO_WEBHOOK_BASE_URL/)).toBeTruthy();
    expect(screen.getByText(/Last inbound SMS received/)).toBeTruthy();
    expect(screen.getByText(/3 rejected deliveries in the last 24h/)).toBeTruthy();
    expect(screen.getByText(/signature verification failed/)).toBeTruthy();
  });

  it('a correctly-configured SMS webhook base URL is shown without a warning', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        sms: integration({
          module_enabled: true, flag_enforced: false, state: 'CONFIGURED',
          credential_source: 'env', missing_env: [], supports_live_check: true, live_check: null,
          recency: { last_lead_received_at: '2026-10-24T12:00:00Z', total_leads_received: 5 },
          delivery_failures: { recent_24h: 0, total: 0, last_rejected_at: null },
          webhook_config: {
            base_url_source: 'TWILIO_WEBHOOK_BASE_URL',
            inbound_webhook_url: 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/inbound',
            status_webhook_url: 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/status',
          },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('TWILIO_WEBHOOK_BASE_URL')).toBeTruthy());
    expect(screen.queryByText(/Set TWILIO_WEBHOOK_BASE_URL/)).toBeFalsy();
    expect(screen.queryByText(/rejected deliveries/)).toBeFalsy();
  });

  it('October 2026 report, revised November 2026: shows reply EMAIL notifications as disabled when the gate is off — never a Yaron SMS forward line', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        sms: integration({
          module_enabled: true, flag_enforced: false, state: 'CONFIGURED',
          credential_source: 'env', missing_env: [], supports_live_check: true, live_check: null,
          recency: { last_lead_received_at: '2026-10-25T20:25:00Z', total_leads_received: 1 },
          delivery_failures: { recent_24h: 0, total: 0, last_rejected_at: null },
          webhook_config: {
            base_url_source: 'TWILIO_WEBHOOK_BASE_URL',
            inbound_webhook_url: 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/inbound',
            status_webhook_url: 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/status',
          },
          notification_config: { reply_notifications_enabled: false },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/Disabled \(SMS_REPLY_NOTIFICATIONS_ENABLED\)/)).toBeTruthy());
    expect(screen.queryByText(/Yaron/i)).toBeFalsy();
    expect(screen.queryByText(/SMS_REPLY_FORWARD_TO/)).toBeFalsy();
  });

  it('shows reply EMAIL notifications as Enabled once the gate is set — never shows a forward destination number', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        sms: integration({
          module_enabled: true, flag_enforced: false, state: 'CONFIGURED',
          credential_source: 'env', missing_env: [], supports_live_check: true, live_check: null,
          recency: { last_lead_received_at: '2026-10-25T20:25:00Z', total_leads_received: 1 },
          delivery_failures: { recent_24h: 0, total: 0, last_rejected_at: null },
          webhook_config: {
            base_url_source: 'TWILIO_WEBHOOK_BASE_URL',
            inbound_webhook_url: 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/inbound',
            status_webhook_url: 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/status',
          },
          notification_config: { reply_notifications_enabled: true },
        }),
      },
    }));
    const { container } = render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Acme Remodeling')).toBeTruthy());
    expect(screen.getByText('Enabled')).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/\+1\d{10}/);
  });

  it('November 2026 outbound-SMS-visibility fix: shows attempts/delivered/failed counts and recent error codes, and the two new notification gates', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        sms: integration({
          module_enabled: true, flag_enforced: false, state: 'CONFIGURED',
          credential_source: 'env', missing_env: [], supports_live_check: true, live_check: null,
          recency: { last_lead_received_at: null, total_leads_received: 0 },
          delivery_failures: { recent_24h: 0, total: 0, last_rejected_at: null },
          webhook_config: {
            base_url_source: 'TWILIO_WEBHOOK_BASE_URL',
            inbound_webhook_url: 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/inbound',
            status_webhook_url: 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/status',
          },
          notification_config: {
            reply_notifications_enabled: true,
            sms_sent_notifications_enabled: false,
            sms_delivery_failure_notifications_enabled: true,
          },
          outbound_delivery: {
            available: true, attempts: 42, delivered: 38, failed: 2,
            recent_error_codes: [{ error_code: '30006', count: 2 }],
            last_status_update_at: '2026-11-05T08:02:00Z',
          },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/42 attempts/)).toBeTruthy());
    expect(screen.getByText(/38 delivered/)).toBeTruthy();
    expect(screen.getByText(/2 failed\/undelivered/)).toBeTruthy();
    expect(screen.getByText(/30006 \(2\)/)).toBeTruthy();
    expect(screen.getByText(/Disabled \(SMS_SENT_NOTIFICATIONS_ENABLED\)/)).toBeTruthy();
    // reply_notifications_enabled and sms_delivery_failure_notifications_enabled are both true.
    expect(screen.getAllByText('Enabled').length).toBe(2);
  });

  it('a failed outbound_delivery lookup renders an "unavailable" message rather than fabricated zeros', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        sms: integration({
          module_enabled: true, flag_enforced: false, state: 'CONFIGURED',
          credential_source: 'env', missing_env: [], supports_live_check: true, live_check: null,
          recency: null, delivery_failures: null,
          webhook_config: { base_url_source: 'unset', inbound_webhook_url: null, status_webhook_url: null },
          notification_config: { reply_notifications_enabled: false, sms_sent_notifications_enabled: false, sms_delivery_failure_notifications_enabled: false },
          outbound_delivery: { available: false },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/Outbound delivery evidence unavailable/)).toBeTruthy());
  });

  it('November 2026 root-cause fix: a disabled scheduled estimate sync is shown distinctly, with last success/attempt and a warning', async () => {
    const staleAt = '2026-09-10T21:09:27Z';
    get.mockResolvedValue(fixture({
      integrations: {
        handoff_estimates_sync: integration({
          module_enabled: true, flag_enforced: false, state: 'DEGRADED',
          credential_source: 'database', missing_env: [], supports_live_check: false,
          live_check: {
            ok: false, degraded: true,
            message: 'Scheduled estimate sync is disabled (QB_SYNC_CRON_ENABLED=false), and no recent webhook-triggered sync activity was found either.',
            checked_at: new Date().toISOString(),
          },
          recency: { total_estimates: 174, matched: 158, unmatched: 16, last_synced_at: staleAt },
          scheduled_sync: { enabled: false, last_successful_sync_at: staleAt, last_attempted_at: staleAt },
          webhook_sync: { last_triggered_at: null, recently_active: false },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/Disabled \(QB_SYNC_CRON_ENABLED=false\)/)).toBeTruthy());
    expect(screen.getByText(/174 estimates synced/)).toBeTruthy();
    expect(screen.getByText(/The scheduled full rescan is not running/)).toBeTruthy();
    expect(screen.getByText(/No recent activity/)).toBeTruthy();
  });

  it('recent webhook activity never masks a disabled scheduled sync — both are shown, never collapsed into "healthy"', async () => {
    const staleAt = '2026-09-10T21:09:27Z';
    const recentAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    get.mockResolvedValue(fixture({
      integrations: {
        handoff_estimates_sync: integration({
          module_enabled: true, flag_enforced: false, state: 'DEGRADED',
          credential_source: 'database', missing_env: [], supports_live_check: false,
          live_check: {
            ok: false, degraded: true,
            message: `Scheduled estimate sync is disabled (QB_SYNC_CRON_ENABLED=false). The webhook last triggered a sync ${recentAt} — estimates may still be updating via webhook or manual sync, but the scheduled full rescan is NOT running.`,
            checked_at: new Date().toISOString(),
          },
          recency: { total_estimates: 180, matched: 160, unmatched: 20, last_synced_at: recentAt },
          scheduled_sync: { enabled: false, last_successful_sync_at: staleAt, last_attempted_at: staleAt },
          webhook_sync: { last_triggered_at: recentAt, recently_active: true },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/Disabled \(QB_SYNC_CRON_ENABLED=false\)/)).toBeTruthy());
    expect(screen.getByText(/Recently active/)).toBeTruthy();
    // State badge must still read Degraded, never Connected, however recent
    // the webhook activity is.
    expect(screen.getByText('Degraded')).toBeTruthy();
    expect(screen.queryByText('Connected')).toBeFalsy();
  });

  it('an enabled, recently-successful scheduled sync shows Enabled with no warning', async () => {
    const recentAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    get.mockResolvedValue(fixture({
      integrations: {
        handoff_estimates_sync: integration({
          module_enabled: true, flag_enforced: false, state: 'CONNECTED',
          credential_source: 'database', missing_env: [], supports_live_check: false,
          live_check: { ok: true, degraded: false, message: `Last automatic QuickBooks estimate sync completed ${recentAt}.`, checked_at: new Date().toISOString() },
          recency: { total_estimates: 174, matched: 158, unmatched: 16, last_synced_at: recentAt },
          scheduled_sync: { enabled: true, last_successful_sync_at: recentAt, last_attempted_at: recentAt },
          webhook_sync: { last_triggered_at: null, recently_active: false },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Enabled')).toBeTruthy());
    expect(screen.queryByText(/scheduled full rescan is not running/)).toBeFalsy();
  });

  it('never renders a secret-looking value', async () => {
    get.mockResolvedValue(fixture());
    const { container } = render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Acme Remodeling')).toBeTruthy());
    expect(container.innerHTML).not.toMatch(/encrypted_payload|refresh_token|client_secret/i);
  });

  it('November 2026 Google Contacts fix: Configured + no GOOGLE_CONTACTS_SUB with real recent sync evidence explains the gap, never claims Connected', async () => {
    const recentAt = '2026-10-29T18:00:00Z';
    get.mockResolvedValue(fixture({
      integrations: {
        google_contacts: integration({
          module_enabled: true, flag_enforced: true, state: 'CONFIGURED',
          credential_source: 'service_account', missing_env: [], supports_live_check: false, live_check: null,
          sync_evidence: { pending_count: 0, dead_count: 0, last_synced_at: recentAt },
          sub_configured: false,
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/GOOGLE_CONTACTS_SUB/)).toBeTruthy());
    expect(screen.getByText(/real, historical proof the integration has been working/)).toBeTruthy();
    expect(screen.queryByText('Connected')).toBeFalsy();
    expect(screen.getByText('Configured')).toBeTruthy();
  });

  it('Google Contacts Configured + no GOOGLE_CONTACTS_SUB and NO sync evidence shows a cautionary note, not a false positive', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        google_contacts: integration({
          module_enabled: true, flag_enforced: true, state: 'CONFIGURED',
          credential_source: 'service_account', missing_env: [], supports_live_check: false, live_check: null,
          sync_evidence: { pending_count: 0, dead_count: 0, last_synced_at: null },
          sub_configured: false,
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/GOOGLE_CONTACTS_SUB/)).toBeTruthy());
    expect(screen.getByText(/No successful sync has ever been recorded/)).toBeTruthy();
    expect(screen.queryByText(/real, historical proof/)).toBeFalsy();
  });

  it('Google Sheets Export DISCONNECTED (missing DWD scope) shows the exact Client ID, service account email and scope to add, never Connected', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        google_sheets_export: integration({
          module_enabled: true, flag_enforced: false, state: 'DISCONNECTED',
          credential_source: 'service_account', missing_env: [], supports_live_check: true,
          live_check: { ok: false, degraded: false, message: 'Google Sheets export failed to authorize for "ops@example.com"...', checked_at: new Date().toISOString() },
          service_account: { client_email: 'sa-123@acme-project.iam.gserviceaccount.com', client_id: '109876543210987654321' },
          required_scope: 'https://www.googleapis.com/auth/drive.file',
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/Workspace admin action needed/)).toBeTruthy());
    expect(screen.getByText(/109876543210987654321/)).toBeTruthy();
    expect(screen.getByText(/sa-123@acme-project\.iam\.gserviceaccount\.com/)).toBeTruthy();
    expect(screen.getByText(/drive\.file/)).toBeTruthy();
    expect(screen.queryByText('Connected')).toBeFalsy();
  });

  it('Google Sheets Export DISCONNECTED due to a disabled Google Cloud API (DWD scope already works) shows the Cloud-project remediation block, not the Workspace one', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        google_sheets_export: integration({
          module_enabled: true, flag_enforced: false, state: 'DISCONNECTED',
          credential_source: 'service_account', missing_env: [], supports_live_check: true,
          live_check: {
            ok: false, degraded: false,
            message: 'Google Sheets export failed while verifying API access: the sheets.googleapis.com API is not enabled for this installation\'s Google Cloud project (project 16651702368). Enable it at https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368.',
            checked_at: new Date().toISOString(),
            detail: { code: 'SHEETS_API_NOT_ENABLED', consoleUrl: 'https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368', service: 'sheets.googleapis.com' },
          },
          service_account: { client_email: 'sa-123@acme-project.iam.gserviceaccount.com', client_id: '109876543210987654321' },
          required_scope: 'https://www.googleapis.com/auth/drive.file',
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/Google Cloud project action needed/)).toBeTruthy());
    expect(screen.getByText('https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368')).toBeTruthy();
    expect(screen.queryByText(/Workspace admin action needed/)).toBeFalsy();
    expect(screen.queryByText('Connected')).toBeFalsy();
  });

  it('Google Sheets Export CONNECTED never shows the admin-action remediation block', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        google_sheets_export: integration({
          module_enabled: true, flag_enforced: false, state: 'CONNECTED',
          credential_source: 'service_account', missing_env: [], supports_live_check: true,
          live_check: { ok: true, degraded: false, message: 'Verified.', checked_at: new Date().toISOString() },
          service_account: { client_email: 'sa-123@acme-project.iam.gserviceaccount.com', client_id: '109876543210987654321' },
          required_scope: 'https://www.googleapis.com/auth/drive.file',
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Google Sheets Export (Leads)')).toBeTruthy());
    expect(screen.queryByText(/Workspace admin action needed/)).toBeFalsy();
  });

  it('Google Contacts with GOOGLE_CONTACTS_SUB configured never shows the explanatory gap note', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        google_contacts: integration({
          module_enabled: true, flag_enforced: true, state: 'CONNECTED',
          credential_source: 'service_account', missing_env: [], supports_live_check: true,
          live_check: { ok: true, degraded: false, message: 'Verified via a read-only People API call impersonating ops@example.com.', checked_at: new Date().toISOString() },
          sync_evidence: { pending_count: 0, dead_count: 0, last_synced_at: '2026-10-29T18:00:00Z' },
          sub_configured: true,
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy());
    expect(screen.queryByText(/GOOGLE_CONTACTS_SUB/)).toBeFalsy();
  });

  it('November 2026 quota-management audit: QuickBooks card shows the circuit breaker state and flags a genuine quota exhaustion distinctly', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        quickbooks: integration({
          state: 'DEGRADED',
          live_check: { ok: false, degraded: true, message: 'QuickBooks API rate-limited — circuit breaker open.', checked_at: new Date().toISOString() },
          circuit_breaker: {
            state: 'open', consecutive_failures: 5, opens_count: 8, cooldown_until: '2026-11-25T19:00:00Z',
            last_failure_detail: { reason: 'quota_exhausted', throttlePlanName: 'Block All CorePlus for a Builder App', description: 'You have reached the monthly limit of 500K CorePlus API calls' },
          },
          api_usage: { available: true, month_key: '2026-11', locally_measured_calls: 510000, monthly_quota: 500000, pct_used: 102, measurement_note: 'Locally measured — not confirmed against Intuit\'s own usage figure.' },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/Open \(blocked\)/)).toBeTruthy());
    expect(screen.getByText(/genuine monthly CorePlus quota exhaustion/)).toBeTruthy();
    expect(screen.getByText(/510,000 \/ 500,000 \(102%\)/)).toBeTruthy();
    expect(screen.getByText(/Locally measured/)).toBeTruthy();
  });

  it('QuickBooks card with a closed breaker and low usage shows a healthy, non-alarming state', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        quickbooks: integration({
          state: 'CONNECTED',
          circuit_breaker: { state: 'closed', consecutive_failures: 0, opens_count: 0, cooldown_until: null, last_failure_detail: null },
          api_usage: { available: true, month_key: '2026-11', locally_measured_calls: 50000, monthly_quota: 500000, pct_used: 10, measurement_note: 'Locally measured.' },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText(/Closed \(normal\)/)).toBeTruthy());
    expect(screen.queryByText(/genuine monthly CorePlus quota exhaustion/)).toBeFalsy();
    expect(screen.queryByText(/Cooldown until/)).toBeFalsy();
  });

  it('Email Suppression card shows active-suppression count and bounce-detection checkpoint health', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        email_suppression: integration({
          state: 'CONNECTED',
          active_suppressions: 122,
          bounce_detection: {
            enabled: true,
            mailbox: 'owner@example.com',
            checkpoint: {
              status: 'healthy', history_id: '12345', consecutive_failures: 0,
              last_checked_at: new Date().toISOString(), last_success_at: new Date().toISOString(), last_error: null,
              bounces_seen_total: 10, bounces_processed_total: 8, bounces_unparsed_total: 1,
            },
            unresolved_unparsed: 1,
          },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Email Suppression')).toBeTruthy());
    expect(screen.getByText(/Active suppressions: 122/)).toBeTruthy();
    expect(screen.getByText(/8 bounce\(s\) auto-processed/)).toBeTruthy();
  });

  it('Email Suppression card shows a clear "not run yet" message when the bounce-detection checkpoint has never fired', async () => {
    get.mockResolvedValue(fixture({
      integrations: {
        email_suppression: integration({
          state: 'CONFIGURED',
          active_suppressions: 0,
          bounce_detection: { enabled: true, mailbox: 'owner@example.com', checkpoint: null, unresolved_unparsed: null },
        }),
      },
    }));
    render(<SystemHealth />);
    await waitFor(() => expect(screen.getByText('Email Suppression')).toBeTruthy());
    expect(screen.getByText(/Automatic bounce detection has not run yet/)).toBeTruthy();
  });
});
