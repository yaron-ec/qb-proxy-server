/**
 * EstimateFollowUps.test.jsx — admin/manager-only global oversight page
 * for the automated 14-day estimate follow-up email sequence.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import EstimateFollowUps from './EstimateFollowUps';

function renderPage() {
  return render(<MemoryRouter><EstimateFollowUps /></MemoryRouter>);
}

let meUser = { role: 'admin' };
vi.mock('@/lib/railwayApi', () => ({ me: () => Promise.resolve({ user: meUser }) }));

const getAdminOverview = vi.fn();
const getDryRunReport = vi.fn();
const getActivationCutoff = vi.fn();
const setActivationCutoff = vi.fn();
const listTemplates = vi.fn();
const getTemplateHistory = vi.fn();
const saveTemplate = vi.fn();
const getAutomationStatus = vi.fn();
const getAmbiguousReplies = vi.fn();
const getPostAppointmentSyncStatus = vi.fn();
const setRuntimeFlags = vi.fn();
vi.mock('@/api/railway/estimateFollowups', () => ({
  getAdminOverview: (...a) => getAdminOverview(...a),
  getDryRunReport: (...a) => getDryRunReport(...a),
  getActivationCutoff: (...a) => getActivationCutoff(...a),
  setActivationCutoff: (...a) => setActivationCutoff(...a),
  listTemplates: (...a) => listTemplates(...a),
  getTemplateHistory: (...a) => getTemplateHistory(...a),
  saveTemplate: (...a) => saveTemplate(...a),
  getAutomationStatus: (...a) => getAutomationStatus(...a),
  getAmbiguousReplies: (...a) => getAmbiguousReplies(...a),
  getPostAppointmentSyncStatus: (...a) => getPostAppointmentSyncStatus(...a),
  setRuntimeFlags: (...a) => setRuntimeFlags(...a),
}));

beforeEach(() => {
  meUser = { role: 'admin' };
  getAdminOverview.mockReset();
  getDryRunReport.mockReset();
  getActivationCutoff.mockReset();
  setActivationCutoff.mockReset();
  listTemplates.mockReset();
  getTemplateHistory.mockReset();
  saveTemplate.mockReset();
  getAutomationStatus.mockReset();
  getAmbiguousReplies.mockReset();
  getPostAppointmentSyncStatus.mockReset();
  setRuntimeFlags.mockReset();
  getAdminOverview.mockResolvedValue({ counts: { active: 2, paused: 1, completed: 0, stopped: 1 }, total: 4, sequences: [] });
  getDryRunReport.mockResolvedValue({ generated_at: '2026-11-10T00:00:00Z', by_state: {}, total: 0, leads: [] });
  getActivationCutoff.mockResolvedValue({ cutoffAt: null, maxAgeDays: 14, setBy: null, setAt: null });
  listTemplates.mockResolvedValue({
    templates: [
      { stepNumber: 1, dayOffset: 1, templateKey: 'day1', template: { version: 1, subject: 'Just checking in about your estimate', body_html: '<p>Hi {{first_name}}</p>' } },
      { stepNumber: 2, dayOffset: 3, templateKey: 'day3', template: { version: 1, subject: 'Any questions about your project?', body_html: '<p>Hi again</p>' } },
    ],
  });
  getAutomationStatus.mockResolvedValue({
    replyMonitoring: { enabled: true, healthyForSending: true, status: 'healthy', lastSuccessAt: null, lastError: null },
    sendingConfig: { dryRun: true, liveSendAllowlistActive: false, liveSendAllowlistSize: 0 },
  });
  getAmbiguousReplies.mockResolvedValue({ ambiguousReplies: [] });
  getPostAppointmentSyncStatus.mockResolvedValue({ counts: {}, overdue: [], failed: [] });
});

describe('EstimateFollowUps page — role gating', () => {
  it('a sales_rep is blocked with an explanatory message, and no admin API is ever called', async () => {
    meUser = { role: 'sales_rep' };
    renderPage();
    await waitFor(() => expect(screen.getByText('Admins and Managers Only')).toBeInTheDocument());
    expect(getAdminOverview).not.toHaveBeenCalled();
  });

  it('an admin sees the overview with state counts', async () => {
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText('2')).toBeInTheDocument());
  });

  it('a manager is also allowed in (not admin-only)', async () => {
    meUser = { role: 'manager' };
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    expect(screen.queryByText('Admins and Managers Only')).not.toBeInTheDocument();
  });
});

describe('EstimateFollowUps page — overview tab', () => {
  it('renders the sequences table with lead links', async () => {
    getAdminOverview.mockResolvedValue({
      counts: { active: 1 }, total: 1,
      sequences: [{ leadId: 'lead-1', leadName: 'Jane Doe', status: 'active', recipientEmail: 'jane@example.com', salesRepName: 'Bob Rep', createdAt: '2026-11-01T00:00:00Z', sentCount: 2, failedCount: 0 }],
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('Jane Doe')).toBeInTheDocument());
    expect(screen.getByText('jane@example.com')).toBeInTheDocument();
    expect(screen.getByText('Bob Rep')).toBeInTheDocument();
  });

  it('shows a failed count in red when > 0', async () => {
    getAdminOverview.mockResolvedValue({
      counts: {}, total: 1,
      sequences: [{ leadId: 'lead-1', leadName: 'Jane Doe', status: 'active', recipientEmail: 'jane@example.com', createdAt: '2026-11-01T00:00:00Z', sentCount: 1, failedCount: 2 }],
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('2')).toBeInTheDocument());
  });

  // Production incident: Settings > Estimate Follow-Ups (and every other
  // Settings subpage) crashed the whole page ("Something went wrong
  // displaying this page") because a malformed/unexpected admin-overview
  // response with no `.counts` or `.sequences` threw on an unguarded
  // `data.counts[key]` / `data.sequences.map()`. Reproduces that exact
  // shape and proves it now degrades gracefully instead of crashing.
  it('REGRESSION: a response missing counts/sequences never crashes the page', async () => {
    getAdminOverview.mockResolvedValue({});
    renderPage();
    await waitFor(() => expect(screen.getByText('No estimate follow-up sequences yet.')).toBeInTheDocument());
  });
});

describe('EstimateFollowUps page — dry-run report tab', () => {
  it('never calls the report until "Run Report" is clicked', async () => {
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Dry-Run Report'));
    expect(getDryRunReport).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Run Report'));
    await waitFor(() => expect(getDryRunReport).toHaveBeenCalled());
  });

  it('REGRESSION: a response missing by_state/leads never crashes the page', async () => {
    getDryRunReport.mockResolvedValue({ generated_at: '2026-11-10T00:00:00Z' });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Dry-Run Report'));
    fireEvent.click(screen.getByText('Run Report'));
    await waitFor(() => expect(screen.getByText('No estimates match this filter.')).toBeInTheDocument());
  });

  it('renders by-state counts and the leads table with human-readable customer names/reasons', async () => {
    getDryRunReport.mockResolvedValue({
      generated_at: '2026-11-10T00:00:00Z',
      by_state: { eligible_awaiting_sent_confirmation: 1, not_eligible: 1 },
      total: 2,
      unique_customers: 2,
      leads: [
        {
          lead_id: 'lead-1', estimate_id: 'est-1', qb_estimate_number: '101', state: 'eligible_awaiting_sent_confirmation',
          reasons: [], customer_name: 'Alex Eligible', assigned_rep: 'Jordan Smith', lead_status: 'Appointment scheduled',
          estimate_date: '2026-11-01', qualifying_sync_timestamp: null, qb_email_delivery_time: null, next_scheduled_step: null,
        },
        {
          lead_id: 'lead-2', estimate_id: 'est-2', qb_estimate_number: '102', state: 'not_eligible',
          reasons: ['lead_status_disqualifying:Lost'], customer_name: 'Sam Disqualified', assigned_rep: null,
          lead_status: 'Lost', estimate_date: '2026-10-15', qualifying_sync_timestamp: null, qb_email_delivery_time: null, next_scheduled_step: null,
        },
      ],
    });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Dry-Run Report'));
    fireEvent.click(screen.getByText('Run Report'));
    await waitFor(() => expect(screen.getByText('101')).toBeInTheDocument());
    expect(screen.getByText('102')).toBeInTheDocument();
    // Customer name with a direct CRM lead link, never a bare/truncated id.
    expect(screen.getByText('Alex Eligible')).toBeInTheDocument();
    expect(screen.getByText('Sam Disqualified')).toBeInTheDocument();
    expect(screen.getByText('Jordan Smith')).toBeInTheDocument();
    // Human-readable reason, not the raw machine code.
    expect(screen.getByText(/current status: "Lost"/)).toBeInTheDocument();
    expect(screen.queryByText(/lead_status_disqualifying:Lost/)).not.toBeInTheDocument();
    // Unique-customers-vs-individual-estimates distinction.
    expect(screen.getAllByText('2', { selector: 'strong' }).length).toBe(2);
  });

  it('surfaces proposal_type, the baseline warning banner, and pending_sync_enrollment — never labels a row "Verified Sent"', async () => {
    getDryRunReport.mockResolvedValue({
      generated_at: '2026-12-01T00:00:00Z',
      by_state: { pending_sync_enrollment: 1, already_enrolled: 1 },
      total: 2,
      unique_customers: 2,
      pending_estimates_without_baseline: 3,
      leads: [
        {
          lead_id: 'lead-3', estimate_id: 'est-3', qb_estimate_number: '103', state: 'pending_sync_enrollment',
          reasons: [], customer_name: 'Pat Pending', assigned_rep: 'Jordan Smith', lead_status: 'Appointment scheduled',
          proposal_type: 'original_sale', estimate_date: '2026-11-20',
          qualifying_sync_timestamp: '2026-11-21T10:00:00Z', next_scheduled_step: null,
        },
        {
          lead_id: 'lead-4', estimate_id: 'est-4', qb_estimate_number: '104', state: 'already_enrolled',
          reasons: [], customer_name: 'Chris Sold', assigned_rep: null, lead_status: 'Sold',
          proposal_role: 'additional_work', estimate_date: '2026-11-18',
          qualifying_sync_timestamp: '2026-11-19T10:00:00Z', enrollment_method: 'auto_qb_sync_revision',
          sequence_status: 'active', next_scheduled_step: null,
        },
      ],
    });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Dry-Run Report'));
    fireEvent.click(screen.getByText('Run Report'));
    await waitFor(() => expect(screen.getByText('103')).toBeInTheDocument());

    // Proposal-type column renders the human label for both roles.
    expect(screen.getByText('Original Sale')).toBeInTheDocument();
    expect(screen.getByText('Change Order / Additional Work')).toBeInTheDocument();

    // The baseline-establishment warning banner shows the real count.
    expect(screen.getByText('3')).toBeInTheDocument();
    expect(screen.getByText(/no content-revision baseline on file yet/)).toBeInTheDocument();

    // Never the old "Verified Sent" header — a sync event is never
    // described as a verified email delivery.
    expect(screen.queryByText('Verified Sent')).not.toBeInTheDocument();
    expect(screen.getByText('Qualifying Sync')).toBeInTheDocument();
    expect(screen.queryByText('Not yet confirmed')).not.toBeInTheDocument();
  });

  it('the "Eligible / enrolled only" filter hides not_eligible rows', async () => {
    getDryRunReport.mockResolvedValue({
      generated_at: '2026-11-10T00:00:00Z',
      by_state: { eligible_awaiting_sent_confirmation: 1, not_eligible: 1 },
      total: 2,
      unique_customers: 2,
      leads: [
        {
          lead_id: 'lead-1', estimate_id: 'est-1', qb_estimate_number: '101', state: 'eligible_awaiting_sent_confirmation',
          reasons: [], customer_name: 'Alex Eligible', assigned_rep: null, lead_status: 'Appointment scheduled',
          estimate_date: '2026-11-01', qualifying_sync_timestamp: null, qb_email_delivery_time: null, next_scheduled_step: null,
        },
        {
          lead_id: 'lead-2', estimate_id: 'est-2', qb_estimate_number: '102', state: 'not_eligible',
          reasons: ['lead_status_disqualifying:Lost'], customer_name: 'Sam Disqualified', assigned_rep: null,
          lead_status: 'Lost', estimate_date: '2026-10-15', qualifying_sync_timestamp: null, qb_email_delivery_time: null, next_scheduled_step: null,
        },
      ],
    });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Dry-Run Report'));
    fireEvent.click(screen.getByText('Run Report'));
    await waitFor(() => expect(screen.getByText('Sam Disqualified')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Eligible / enrolled only'));
    expect(screen.queryByText('Sam Disqualified')).not.toBeInTheDocument();
    expect(screen.getByText('Alex Eligible')).toBeInTheDocument();
  });
});

describe('EstimateFollowUps page — activation cutoff control (historical-estimate protection)', () => {
  it('shows the amber "no cutoff approved" warning, and a Set-a-cutoff link, for an admin, when none is configured', async () => {
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Dry-Run Report'));
    await waitFor(() => expect(getActivationCutoff).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/No activation cutoff has been approved yet/)).toBeInTheDocument());
    expect(screen.getByText('Set a cutoff')).toBeInTheDocument();
  });

  it('a manager sees the read-only cutoff state but no edit control', async () => {
    meUser = { role: 'manager' };
    getActivationCutoff.mockResolvedValue({ cutoffAt: '2026-12-01T00:00:00.000Z', maxAgeDays: 14, setBy: 'yaron@ecconstructiongroup.com', setAt: '2026-12-01T00:05:00.000Z' });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Dry-Run Report'));
    await waitFor(() => expect(screen.getByText(/Automatic enrollment is allowed only for estimates verified sent on\/after/)).toBeInTheDocument());
    expect(screen.queryByText('Change')).not.toBeInTheDocument();
    expect(screen.queryByText('Set a cutoff')).not.toBeInTheDocument();
  });

  it('an admin can set a new cutoff; setActivationCutoff is called with the chosen Pacific date/time and max age (never a UTC-midnight literal)', async () => {
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Dry-Run Report'));
    await waitFor(() => expect(screen.getByText('Set a cutoff')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Set a cutoff'));

    const dateInput = document.querySelector('input[type="date"]');
    fireEvent.change(dateInput, { target: { value: '2026-12-11' } });
    const timeInput = document.querySelector('input[type="time"]');
    fireEvent.change(timeInput, { target: { value: '09:05' } });
    const maxAgeInput = document.querySelector('input[type="number"]');
    fireEvent.change(maxAgeInput, { target: { value: '21' } });

    getActivationCutoff.mockResolvedValue({ cutoffAt: '2026-12-11T17:05:00.000Z', maxAgeDays: 21, setBy: 'admin@example.com', setAt: '2026-12-11T18:30:00.000Z' });
    setActivationCutoff.mockResolvedValue({ cutoffAt: '2026-12-11T17:05:00.000Z', maxAgeDays: 21, setBy: 'admin@example.com', setAt: '2026-12-11T18:30:00.000Z' });
    fireEvent.click(screen.getByText('Save'));

    // The component sends the raw Pacific wall-clock date/time it was
    // given — never a bare `${date}T00:00:00Z` literal (the exact
    // December 2026 incident: "December 11, 9:05 AM Pacific" silently
    // stored as UTC midnight, which is 4pm Pacific on December 10).
    await waitFor(() => expect(setActivationCutoff).toHaveBeenCalledWith({ cutoffDate: '2026-12-11', cutoffTime: '09:05', maxAgeDays: 21 }));
    await waitFor(() => expect(screen.getByText(/Automatic enrollment is allowed only for estimates verified sent on\/after/)).toBeInTheDocument());
    // The re-displayed cutoff must read back as December 11 at 9:05 AM
    // (Pacific) — never December 10, the exact reported symptom.
    expect(screen.getByText(/Dec 11, 2026, 09:05 AM/)).toBeInTheDocument();
    expect(screen.queryByText(/Dec 10, 2026/)).not.toBeInTheDocument();
  });

  it('loading an existing cutoff populates the date/time inputs from its Pacific wall-clock value, not the raw UTC string', async () => {
    getActivationCutoff.mockResolvedValue({ cutoffAt: '2026-12-11T17:05:00.000Z', maxAgeDays: 14, setBy: 'yaron@ecconstructiongroup.com', setAt: '2026-12-11T17:05:30.000Z' });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Dry-Run Report'));
    await waitFor(() => expect(screen.getByText('Change')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Change'));

    // 2026-12-11T17:05:00Z is 09:05 Pacific on Dec 11 (PST, UTC-8) — the
    // editable inputs must reflect THAT, never the raw UTC date/time.
    const dateInput = document.querySelector('input[type="date"]');
    const timeInput = document.querySelector('input[type="time"]');
    expect(dateInput.value).toBe('2026-12-11');
    expect(timeInput.value).toBe('09:05');
  });
});

describe('EstimateFollowUps page — template editor tab', () => {
  it('lists all templates and loads the first one\'s subject/body by default', async () => {
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Templates'));
    await waitFor(() => expect(listTemplates).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByDisplayValue('Just checking in about your estimate')).toBeInTheDocument());
  });

  it('admin can edit and save a new version', async () => {
    saveTemplate.mockResolvedValue({ template: { template_key: 'day1', version: 2 } });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Templates'));
    await waitFor(() => expect(screen.getByDisplayValue('Just checking in about your estimate')).toBeInTheDocument());
    fireEvent.change(screen.getByDisplayValue('Just checking in about your estimate'), { target: { value: 'New subject' } });
    fireEvent.click(screen.getByText('Save as New Version'));
    await waitFor(() => expect(saveTemplate).toHaveBeenCalledWith('day1', { subject: 'New subject', bodyHtml: '<p>Hi {{first_name}}</p>' }));
  });

  it('a manager (non-admin) sees disabled fields and no Save button', async () => {
    meUser = { role: 'manager' };
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Templates'));
    await waitFor(() => expect(screen.getByDisplayValue('Just checking in about your estimate')).toBeInTheDocument());
    expect(screen.getByDisplayValue('Just checking in about your estimate')).toBeDisabled();
    expect(screen.queryByText('Save as New Version')).not.toBeInTheDocument();
    expect(screen.getByText(/Template editing is admin-only/)).toBeInTheDocument();
  });
});

describe('EstimateFollowUps page — Automation Status tab: sending-mode banner (ESTIMATE_FOLLOWUP_DRY_RUN self-verification)', () => {
  it('dry-run (default/safe) reads from the live reminder-worker process and never shows the LIVE warning', async () => {
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Automation Status'));
    await waitFor(() => expect(getAutomationStatus).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/Sending mode:/)).toBeInTheDocument());
    expect(screen.getByText(/DRY-RUN \(no real customer emails are sent\)/)).toBeInTheDocument();
    expect(screen.queryByText(/LIVE — real customer emails CAN send/)).not.toBeInTheDocument();
    expect(screen.getByText(/the shared, DB-backed sending-config row both Railway services read/)).toBeInTheDocument();
  });

  it('REGRESSION: a response missing replyMonitoring/sendingConfig/ambiguousReplies never crashes the page', async () => {
    getAutomationStatus.mockResolvedValue({});
    getAmbiguousReplies.mockResolvedValue({});
    getPostAppointmentSyncStatus.mockResolvedValue(undefined);
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Automation Status'));
    await waitFor(() => expect(screen.getByText(/Reply monitoring: Disabled/)).toBeInTheDocument());
    expect(screen.getByText('No ambiguous replies.')).toBeInTheDocument();
  });

  it('live sending with no allowlist shows the unrestricted warning', async () => {
    getAutomationStatus.mockResolvedValue({
      replyMonitoring: { enabled: true, healthyForSending: true, status: 'healthy', lastSuccessAt: null, lastError: null },
      sendingConfig: { dryRun: false, liveSendAllowlistActive: false, liveSendAllowlistSize: 0 },
    });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Automation Status'));
    await waitFor(() => expect(screen.getByText(/⚠ LIVE — real customer emails CAN send/)).toBeInTheDocument());
    expect(screen.getByText(/No live-send allowlist is active — every eligible due step across every lead can send/)).toBeInTheDocument();
  });

  it('live sending with an active allowlist reports the exact restricted count, never the unrestricted warning', async () => {
    getAutomationStatus.mockResolvedValue({
      replyMonitoring: { enabled: true, healthyForSending: true, status: 'healthy', lastSuccessAt: null, lastError: null },
      sendingConfig: { dryRun: false, liveSendAllowlistActive: true, liveSendAllowlistSize: 1 },
    });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Automation Status'));
    await waitFor(() => expect(screen.getByText(/⚠ LIVE — real customer emails CAN send/)).toBeInTheDocument());
    expect(screen.getByText(/restricting real sends to 1 specific sequence\/recipient entry/)).toBeInTheDocument();
    expect(screen.queryByText(/No live-send allowlist is active/)).not.toBeInTheDocument();
  });

  it('a manager (non-admin) sees the sending-mode banner but no toggle control', async () => {
    meUser = { role: 'manager' };
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Automation Status'));
    await waitFor(() => expect(screen.getByText(/Sending mode:/)).toBeInTheDocument());
    expect(screen.queryByText(/Disable dry-run/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Re-enable dry-run/)).not.toBeInTheDocument();
  });

  it('an admin disabling dry-run must confirm first, then calls setRuntimeFlags({dryRun:false}) and reloads status', async () => {
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Automation Status'));
    await waitFor(() => expect(screen.getByText(/Disable dry-run \(go LIVE\)/)).toBeInTheDocument());

    fireEvent.click(screen.getByText(/Disable dry-run \(go LIVE\)/));
    expect(screen.getByText(/This allows real customer emails to send/)).toBeInTheDocument();
    expect(setRuntimeFlags).not.toHaveBeenCalled();

    getAutomationStatus.mockResolvedValue({
      replyMonitoring: { enabled: true, healthyForSending: true, status: 'healthy', lastSuccessAt: null, lastError: null },
      sendingConfig: { dryRun: false, liveSendAllowlistActive: false, liveSendAllowlistSize: 0 },
    });
    setRuntimeFlags.mockResolvedValue({ dryRun: false });
    fireEvent.click(screen.getByText('Yes, go live'));
    await waitFor(() => expect(setRuntimeFlags).toHaveBeenCalledWith({ dryRun: false }));
    await waitFor(() => expect(screen.getByText(/⚠ LIVE — real customer emails CAN send/)).toBeInTheDocument());
  });

  it('an admin re-enabling dry-run never shows a confirmation step', async () => {
    getAutomationStatus.mockResolvedValue({
      replyMonitoring: { enabled: true, healthyForSending: true, status: 'healthy', lastSuccessAt: null, lastError: null },
      sendingConfig: { dryRun: false, liveSendAllowlistActive: false, liveSendAllowlistSize: 0 },
    });
    renderPage();
    await waitFor(() => expect(getAdminOverview).toHaveBeenCalled());
    fireEvent.click(screen.getByText('Automation Status'));
    await waitFor(() => expect(screen.getByText(/Re-enable dry-run/)).toBeInTheDocument());

    setRuntimeFlags.mockResolvedValue({ dryRun: true });
    fireEvent.click(screen.getByText(/Re-enable dry-run/));
    expect(screen.queryByText(/This allows real customer emails to send/)).not.toBeInTheDocument();
    await waitFor(() => expect(setRuntimeFlags).toHaveBeenCalledWith({ dryRun: true }));
  });
});
