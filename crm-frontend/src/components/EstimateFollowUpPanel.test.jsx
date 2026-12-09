/**
 * EstimateFollowUpPanel.test.jsx — the Lead Detail section for the
 * automated 14-day estimate follow-up email sequence.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import EstimateFollowUpPanel from './EstimateFollowUpPanel';

const getState = vi.fn();
const getPreview = vi.fn();
const confirmSent = vi.fn();
const manualEnroll = vi.fn();
const pause = vi.fn();
const resume = vi.fn();
const stop = vi.fn();
vi.mock('@/api/railway/estimateFollowups', () => ({
  getState: (...a) => getState(...a),
  getPreview: (...a) => getPreview(...a),
  confirmSent: (...a) => confirmSent(...a),
  manualEnroll: (...a) => manualEnroll(...a),
  pause: (...a) => pause(...a),
  resume: (...a) => resume(...a),
  stop: (...a) => stop(...a),
}));

function lead(overrides = {}) { return { id: 'lead-1', ...overrides }; }
function admin() { return { role: 'admin', email: 'admin@example.com' }; }
function salesRep() { return { role: 'sales_rep', email: 'rep@example.com' }; }

const HEALTHY_MONITORING = { enabled: true, healthyForSending: true, status: 'healthy', lastSuccessAt: '2026-11-10T12:00:00Z' };

beforeEach(() => {
  getState.mockReset(); getPreview.mockReset(); confirmSent.mockReset();
  manualEnroll.mockReset(); pause.mockReset(); resume.mockReset(); stop.mockReset();
});

describe('EstimateFollowUpPanel', () => {
  it('reply monitoring healthy: surfaces an active/automatic banner, never the old manual-only wording', async () => {
    getState.mockResolvedValue({ state: 'not_eligible', eligibilityReasons: ['no_pending_estimate'], replyMonitoring: HEALTHY_MONITORING });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText(/Automatic reply detection is active/)).toBeInTheDocument());
    expect(screen.queryByText(/No automatic reply detection/)).not.toBeInTheDocument();
  });

  it('reply monitoring disabled: surfaces the fail-closed warning banner', async () => {
    getState.mockResolvedValue({
      state: 'not_eligible', eligibilityReasons: ['no_pending_estimate'],
      replyMonitoring: { enabled: false, healthyForSending: false, status: 'unhealthy' },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText(/Automatic reply detection is not yet enabled/)).toBeInTheDocument());
  });

  it('a canceled_obsolete post-appointment sync row is labeled distinctly, never shown as plain "pending" and never shown a Next check line (Saleem Sheriff fix)', async () => {
    getState.mockResolvedValue({
      state: 'not_eligible', eligibilityReasons: ['no_pending_estimate'],
      replyMonitoring: HEALTHY_MONITORING,
      postAppointmentSyncs: [{
        id: 'sync-1', status: 'canceled_obsolete', stoppedReason: 'appointment_rescheduled',
        attemptNumber: 1, nextAttemptAt: null, lastAttemptAt: '2026-12-06T21:30:00Z',
        lastResult: 'error',
        appointment: { id: 'appt-old', startAt: '2026-12-06T21:30:00Z', endAt: '2026-12-06T22:30:00Z', status: 'rescheduled', typeName: 'General Meeting' },
        estimate: null,
      }],
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText(/Canceled — obsolete appointment job/)).toBeInTheDocument());
    expect(screen.getByText(/This appointment was rescheduled/)).toBeInTheDocument();
    expect(screen.queryByText(/Next check:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^pending$/)).not.toBeInTheDocument();
  });

  it('a pending post-appointment sync row with a recent error is labeled "Temporary failure", distinct from a never-failed pending row', async () => {
    getState.mockResolvedValue({
      state: 'not_eligible', eligibilityReasons: ['no_pending_estimate'],
      replyMonitoring: HEALTHY_MONITORING,
      postAppointmentSyncs: [{
        id: 'sync-2', status: 'pending', stoppedReason: null,
        attemptNumber: 1, nextAttemptAt: '2026-12-09T22:30:00Z', lastAttemptAt: '2026-12-08T21:30:00Z',
        lastResult: 'error',
        appointment: { id: 'appt-active', startAt: '2026-12-13T21:30:00Z', endAt: '2026-12-13T22:30:00Z', status: 'scheduled', typeName: 'General Meeting' },
        estimate: null,
      }],
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText(/Temporary failure — will retry/)).toBeInTheDocument());
    expect(screen.getByText(/Next check:/)).toBeInTheDocument();
  });

  it('reply monitoring enabled but degraded: surfaces the not-healthy warning with its status', async () => {
    getState.mockResolvedValue({
      state: 'not_eligible', eligibilityReasons: ['no_pending_estimate'],
      replyMonitoring: { enabled: true, healthyForSending: false, status: 'degraded' },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText(/Reply monitoring is enabled but not currently healthy/)).toBeInTheDocument());
    expect(screen.getByText(/status: degraded/)).toBeInTheDocument();
  });

  it('not_eligible: shows the human-readable reasons', async () => {
    getState.mockResolvedValue({ state: 'not_eligible', eligibilityReasons: ['lead_status_disqualifying:Lost'], replyMonitoring: HEALTHY_MONITORING });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Not Eligible')).toBeInTheDocument());
    expect(screen.getByText(/Lead status disqualifies this sequence/)).toBeInTheDocument();
  });

  it('not_eligible: a cross-lead duplicate estimate (HNDF-EST-10260 shape) shows a specific, human-readable reason', async () => {
    getState.mockResolvedValue({ state: 'not_eligible', eligibilityReasons: ['competing_sequence_for_same_estimate'], replyMonitoring: HEALTHY_MONITORING });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Not Eligible')).toBeInTheDocument());
    expect(screen.getByText(/already active or paused for this exact QuickBooks estimate, under a different lead/)).toBeInTheDocument();
  });

  it('awaiting_sent_confirmation: shows Confirm Estimate Sent, and Manually Enroll only for admin/manager', async () => {
    getState.mockResolvedValue({ state: 'awaiting_sent_confirmation', eligibilityReasons: [], replyMonitoring: HEALTHY_MONITORING, candidateEstimates: [] });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Confirm Estimate Sent — Start Sequence')).toBeInTheDocument());
    expect(screen.getByText(/Manually Enroll/)).toBeInTheDocument();
  });

  it('awaiting_sent_confirmation: a sales_rep never sees the Manually Enroll control', async () => {
    getState.mockResolvedValue({ state: 'awaiting_sent_confirmation', eligibilityReasons: [], replyMonitoring: HEALTHY_MONITORING, candidateEstimates: [] });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={salesRep()} />);
    await waitFor(() => expect(screen.getByText('Confirm Estimate Sent — Start Sequence')).toBeInTheDocument());
    expect(screen.queryByText(/Manually Enroll/)).not.toBeInTheDocument();
  });

  it('clicking Confirm Estimate Sent calls the API and reloads state', async () => {
    getState.mockResolvedValueOnce({ state: 'awaiting_sent_confirmation', eligibilityReasons: [], replyMonitoring: HEALTHY_MONITORING, candidateEstimates: [] });
    confirmSent.mockResolvedValue({ sequence: { id: 'seq-1', status: 'active' } });
    getState.mockResolvedValueOnce({
      state: 'scheduled', replyMonitoring: HEALTHY_MONITORING,
      sequence: { id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent', estimateSentConfirmedAt: '2026-11-10T12:00:00Z', estimateSentConfirmedBy: 'rep@example.com', steps: [] },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Confirm Estimate Sent — Start Sequence')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Confirm Estimate Sent — Start Sequence'));
    await waitFor(() => expect(confirmSent).toHaveBeenCalledWith('lead-1', { handoffEstimateId: null, sentAt: undefined, acknowledgeHistorical: false }));
    await waitFor(() => expect(screen.getByText('Scheduled')).toBeInTheDocument());
  });

  it('a candidate estimate flagged historicalPreview.isHistorical shows an upfront warning before any action is taken', async () => {
    getState.mockResolvedValue({
      state: 'awaiting_sent_confirmation', eligibilityReasons: [], replyMonitoring: HEALTHY_MONITORING,
      candidateEstimates: [
        { id: 'est-old', qb_estimate_number: '100', historicalPreview: { isHistorical: true, reasons: ['verified_send_evidence_exceeds_max_age'], ageDays: 30, sentAt: '2026-10-01T00:00:00Z' } },
        { id: 'est-new', qb_estimate_number: '101', historicalPreview: null },
      ],
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Which estimate?')).toBeInTheDocument());
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'est-old' } });
    await waitFor(() => expect(screen.getByText(/Historical estimate:/)).toBeInTheDocument());
  });

  it('a 409 historical_confirmation_required shows a confirmation block; confirming re-submits with acknowledgeHistorical:true', async () => {
    getState.mockResolvedValue({ state: 'awaiting_sent_confirmation', eligibilityReasons: [], replyMonitoring: HEALTHY_MONITORING, candidateEstimates: [] });
    const historicalErr = Object.assign(new Error('historical'), {
      status: 409,
      data: { error: 'historical_confirmation_required', reasons: ['before_activation_cutoff'], ageDays: 22, sentAt: '2026-10-10T00:00:00Z' },
    });
    confirmSent.mockRejectedValueOnce(historicalErr);
    confirmSent.mockResolvedValueOnce({ sequence: { id: 'seq-2', status: 'active' } });

    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Confirm Estimate Sent — Start Sequence')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Confirm Estimate Sent — Start Sequence'));
    await waitFor(() => expect(screen.getByText('Confirm historical enrollment.')).toBeInTheDocument());
    expect(screen.getByText(/before the approved activation cutoff/)).toBeInTheDocument();

    fireEvent.click(screen.getByText('Yes, enroll this historical estimate'));
    await waitFor(() => expect(confirmSent).toHaveBeenCalledTimes(2));
    expect(confirmSent.mock.calls[1][1]).toMatchObject({ acknowledgeHistorical: true });
  });

  it('a multiple-pending-estimates lead shows a picker and requires a selection before enrolling', async () => {
    getState.mockResolvedValue({
      state: 'not_eligible', eligibilityReasons: ['multiple_pending_estimates'], replyMonitoring: HEALTHY_MONITORING,
      candidateEstimates: [{ id: 'est-1', qb_estimate_number: '101' }, { id: 'est-2', qb_estimate_number: '102' }],
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Which estimate?')).toBeInTheDocument());
    expect(screen.getByText('Estimate #101')).toBeInTheDocument();
    expect(screen.getByText('Estimate #102')).toBeInTheDocument();
  });

  it('active sequence: renders the 6-step timeline with statuses, and shows Pause/Stop (not Resume)', async () => {
    getState.mockResolvedValue({
      state: 'active', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent',
        estimateSentConfirmedAt: '2026-11-01T12:00:00Z', estimateSentConfirmedBy: 'rep@example.com',
        steps: [
          { id: 's1', stepNumber: 1, dayOffset: 1, status: 'sent', sentAt: '2026-11-02T17:00:00Z', dueAt: '2026-11-02T17:00:00Z' },
          { id: 's2', stepNumber: 2, dayOffset: 3, status: 'pending', dueAt: '2026-11-04T17:00:00Z' },
          { id: 's3', stepNumber: 3, dayOffset: 5, status: 'skipped', skippedReason: 'superseded_by_later_step', dueAt: '2026-11-06T17:00:00Z' },
        ],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Active')).toBeInTheDocument());
    expect(screen.getByText('Day 1 — Step 1')).toBeInTheDocument();
    expect(screen.getByText('Day 3 — Step 2')).toBeInTheDocument();
    expect(screen.getByText('Day 5 — Step 3')).toBeInTheDocument();
    expect(screen.getByText('superseded by later step')).toBeInTheDocument();
    expect(screen.getByText('Pause')).toBeInTheDocument();
    expect(screen.getByText('Stop')).toBeInTheDocument();
    expect(screen.queryByText('Resume')).not.toBeInTheDocument();
  });

  it('renders the exact QuickBooks estimate id and the sending rep\'s display name, per the "who/what/estimate ID" requirement', async () => {
    getState.mockResolvedValue({
      state: 'active', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent',
        qbEstimateId: 'QBID-78', salesRepName: 'Alex Rep',
        estimateSentConfirmedAt: '2026-11-01T12:00:00Z', estimateSentConfirmedBy: 'rep@example.com',
        steps: [{ id: 's1', stepNumber: 1, dayOffset: 1, status: 'pending', dueAt: '2026-11-02T17:00:00Z' }],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('QBID-78')).toBeInTheDocument());
    expect(screen.getByText('Alex Rep')).toBeInTheDocument();
  });

  it('with no sales rep assigned, shows a clear placeholder rather than a blank field', async () => {
    getState.mockResolvedValue({
      state: 'active', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent',
        qbEstimateId: null, salesRepName: null, steps: [],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('(no rep assigned)')).toBeInTheDocument());
  });

  it('paused sequence: shows the paused reason/by, and Resume (not Pause)', async () => {
    getState.mockResolvedValue({
      state: 'paused', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'paused', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent',
        pausedReason: 'customer_requested_pause', pausedBy: 'rep@example.com', steps: [],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Paused')).toBeInTheDocument());
    expect(screen.getByText(/customer_requested_pause/)).toBeInTheDocument();
    expect(screen.getByText('Resume')).toBeInTheDocument();
    expect(screen.queryByText('Pause')).not.toBeInTheDocument();
    expect(screen.getByText('Stop')).toBeInTheDocument();
  });

  it('stopped sequence: shows the stop reason/by, and neither Pause/Resume/Stop controls', async () => {
    getState.mockResolvedValue({
      state: 'stopped', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'stopped', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent',
        stoppedReason: 'customer_unsubscribed', stoppedBy: 'system:unsubscribe_link', steps: [],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Stopped')).toBeInTheDocument());
    expect(screen.getByText(/customer_unsubscribed/)).toBeInTheDocument();
    expect(screen.queryByText('Pause')).not.toBeInTheDocument();
    expect(screen.queryByText('Resume')).not.toBeInTheDocument();
    expect(screen.queryByText('Stop')).not.toBeInTheDocument();
  });

  it('active sequence: shows the no-automatic-approval-detection limitation note, prompting a manual Pause/Stop if signed outside QuickBooks', async () => {
    getState.mockResolvedValue({
      state: 'active', replyMonitoring: HEALTHY_MONITORING,
      sequence: { id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent', steps: [] },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Active')).toBeInTheDocument());
    expect(screen.getByText(/No automatic approval\/signature detection/)).toBeInTheDocument();
    expect(screen.getByText(/does NOT update QuickBooks' estimate status by itself/)).toBeInTheDocument();
  });

  it('paused sequence: also shows the approval-detection limitation note (still live, still sending once resumed)', async () => {
    getState.mockResolvedValue({
      state: 'paused', replyMonitoring: HEALTHY_MONITORING,
      sequence: { id: 'seq-1', status: 'paused', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent', pausedReason: 'manual_pause', pausedBy: 'rep@example.com', steps: [] },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Paused')).toBeInTheDocument());
    expect(screen.getByText(/No automatic approval\/signature detection/)).toBeInTheDocument();
  });

  it('stopped sequence: the approval-detection limitation note is NOT shown (nothing left to pause/stop)', async () => {
    getState.mockResolvedValue({
      state: 'stopped', replyMonitoring: HEALTHY_MONITORING,
      sequence: { id: 'seq-1', status: 'stopped', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent', stoppedReason: 'customer_unsubscribed', stoppedBy: 'system:unsubscribe_link', steps: [] },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Stopped')).toBeInTheDocument());
    expect(screen.queryByText(/No automatic approval\/signature detection/)).not.toBeInTheDocument();
  });

  it('clicking Pause calls the API with a reason and reloads', async () => {
    getState.mockResolvedValueOnce({
      state: 'active', replyMonitoring: HEALTHY_MONITORING,
      sequence: { id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent', steps: [] },
    });
    pause.mockResolvedValue({ sequence: { id: 'seq-1', status: 'paused' } });
    getState.mockResolvedValueOnce({
      state: 'paused', replyMonitoring: HEALTHY_MONITORING,
      sequence: { id: 'seq-1', status: 'paused', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent', pausedReason: 'manual_pause', pausedBy: 'rep@example.com', steps: [] },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Pause')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Pause'));
    await waitFor(() => expect(pause).toHaveBeenCalledWith('lead-1', 'manual_pause'));
    await waitFor(() => expect(screen.getByText('Paused')).toBeInTheDocument());
  });

  it('auto_qb_email_status enrollment renders the Automatic (QuickBooks EmailStatus) label', async () => {
    getState.mockResolvedValue({
      state: 'active', replyMonitoring: HEALTHY_MONITORING,
      sequence: { id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com', enrollmentMethod: 'auto_qb_email_status', steps: [] },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Automatic (QuickBooks EmailStatus)')).toBeInTheDocument());
  });

  it('auto_qb_sync_revision enrollment renders the Automatic (QuickBooks Sync) label, the proposal type, and "Qualifying sync detected" — never "Sent confirmed"', async () => {
    getState.mockResolvedValue({
      state: 'active', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com',
        enrollmentMethod: 'auto_qb_sync_revision', isSyncDetectedTrigger: true,
        proposalRole: 'additional_work', estimateSentConfirmedAt: '2026-12-01T10:00:00Z',
        estimateSentConfirmedBy: 'system:qb_sync_revision', steps: [],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('Automatic (QuickBooks Sync)')).toBeInTheDocument());
    expect(screen.getByText('Change Order / Additional Work')).toBeInTheDocument();
    expect(screen.getByText('Qualifying sync detected:')).toBeInTheDocument();
    expect(screen.queryByText('Sent confirmed:')).not.toBeInTheDocument();
  });

  it('a sequence permanently stopped by a detected customer reply renders a friendly "customer replied" reason — never shown as merely paused', async () => {
    // November 2026: a genuine reply now permanently STOPS the sequence
    // (status: 'stopped'), never merely pauses it — see
    // lib/estimateFollowupReplyDetection.js's own header for the rationale.
    getState.mockResolvedValue({
      state: 'stopped', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'stopped', recipientEmail: 'jane@example.com', enrollmentMethod: 'auto_qb_email_status',
        stoppedReason: 'customer_replied', stoppedBy: 'system:gmail_reply_detected', triggeringGmailMessageId: 'msg-123', steps: [],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText(/customer replied/)).toBeInTheDocument());
    expect(screen.getByText(/system:gmail_reply_detected/)).toBeInTheDocument();
    expect(screen.queryByText(/^Paused:/)).not.toBeInTheDocument();
  });

  it('a change-order sequence automatically stopped by the SignNow-aware check renders a friendly, honestly-caveated reason', async () => {
    getState.mockResolvedValue({
      state: 'stopped', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'stopped', recipientEmail: 'jane@example.com', enrollmentMethod: 'auto_qb_sync_revision',
        proposalRole: 'additional_work',
        stoppedReason: 'signnow_signed_externally', stoppedBy: 'system:auto', steps: [],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText(/a SignNow document for this lead was signed\/completed after this proposal was sent/)).toBeInTheDocument());
    expect(screen.getByText(/lead-level signal, not confirmation this exact proposal was signed/)).toBeInTheDocument();
  });

  it('an active additional_work sequence shows the SignNow-partial-detection notice, not the "no detection at all" notice', async () => {
    getState.mockResolvedValue({
      state: 'active', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com', enrollmentMethod: 'auto_qb_sync_revision',
        proposalRole: 'additional_work', steps: [],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText(/Partial, best-effort approval\/signature detection only/)).toBeInTheDocument());
    expect(screen.queryByText(/^No automatic approval\/signature detection:/)).not.toBeInTheDocument();
  });

  it('an active original_sale sequence still shows the "no automatic detection at all" notice, unaffected by the SignNow check', async () => {
    getState.mockResolvedValue({
      state: 'active', replyMonitoring: HEALTHY_MONITORING,
      sequence: {
        id: 'seq-1', status: 'active', recipientEmail: 'jane@example.com', enrollmentMethod: 'confirm_sent',
        proposalRole: 'original_sale', steps: [],
      },
    });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText(/No automatic approval\/signature detection:/)).toBeInTheDocument());
    expect(screen.queryByText(/Partial, best-effort approval\/signature detection only/)).not.toBeInTheDocument();
  });

  it('a load error renders a visible error message, not a crash', async () => {
    getState.mockRejectedValue({ data: { message: 'boom' }, message: 'request_failed' });
    render(<EstimateFollowUpPanel lead={lead()} currentUser={admin()} />);
    await waitFor(() => expect(screen.getByText('boom')).toBeInTheDocument());
  });
});
