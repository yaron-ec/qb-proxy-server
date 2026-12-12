/**
 * ReminderEngineStatus.test.jsx — December 2026 redesign. Previously this
 * card always showed a static red warning regardless of actual health, and
 * "Run Reminder Check Now" called a nonexistent `/reminders/test` endpoint
 * (always failed). Proves: the health badge reflects the real backend
 * state (never a hardcoded warning), the diagnostic check calls the real
 * admin-JWT route and renders its real dry-run shape, and a success toast/
 * report is never shown before the real check actually resolves.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import ReminderEngineStatus from './ReminderEngineStatus';

const getReminderEngineStatus = vi.fn();
const runReminderEngineCheck = vi.fn();
vi.mock('@/api/railway/reminderEngineStatus', () => ({
  getReminderEngineStatus: (...a) => getReminderEngineStatus(...a),
  runReminderEngineCheck: (...a) => runReminderEngineCheck(...a),
}));

beforeEach(() => {
  getReminderEngineStatus.mockReset();
  runReminderEngineCheck.mockReset();
});

describe('ReminderEngineStatus — automatic status (never a static warning)', () => {
  it('shows a green "Healthy" badge when the backend reports state: healthy', async () => {
    getReminderEngineStatus.mockResolvedValue({
      state: 'healthy', hasEverRun: true,
      lastSuccessfulRunAt: new Date(Date.now() - 5 * 60000).toISOString(),
      lastReminderSentAt: null, lastReminderWindow: null,
      consecutiveFailures: 0, pending: { processing: 0, awaitingRetry: 0, available: true },
      staleThresholdMs: 70 * 60000, ageMs: 5 * 60000,
    });
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText('Healthy')).toBeInTheDocument());
    expect(screen.queryByText(/handled by the Railway reminder service/)).not.toBeInTheDocument();
  });

  it('shows a red "Issue Detected" badge with the real reason when the backend reports state: unhealthy', async () => {
    getReminderEngineStatus.mockResolvedValue({
      state: 'unhealthy', hasEverRun: true,
      lastSuccessfulRunAt: new Date(Date.now() - 90 * 60000).toISOString(),
      lastReminderSentAt: null, lastReminderWindow: null,
      consecutiveFailures: 0, pending: { processing: 0, awaitingRetry: 0, available: true },
      staleThresholdMs: 70 * 60000, ageMs: 90 * 60000,
    });
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText('Issue Detected')).toBeInTheDocument());
    expect(screen.getByText(/longer than expected/)).toBeInTheDocument();
  });

  it('shows real consecutive-failure count and last error text when failures are reported', async () => {
    getReminderEngineStatus.mockResolvedValue({
      state: 'unhealthy', hasEverRun: true,
      lastSuccessfulRunAt: new Date(Date.now() - 5 * 60000).toISOString(),
      consecutiveFailures: 4, lastRunError: 'ECONNREFUSED to Gmail API', lastRunErrorType: 'network_error',
      pending: { processing: 0, awaitingRetry: 0, available: true },
      staleThresholdMs: 70 * 60000, ageMs: 5 * 60000,
    });
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText(/4 consecutive failed runs/)).toBeInTheDocument());
    expect(screen.getByText(/ECONNREFUSED to Gmail API/)).toBeInTheDocument();
  });

  it('shows a neutral "No Data Yet" state when the engine has never run, never a false healthy/unhealthy claim', async () => {
    getReminderEngineStatus.mockResolvedValue({ state: 'unknown', hasEverRun: false });
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText('No Data Yet')).toBeInTheDocument());
    expect(screen.getByText(/has not recorded a run yet/)).toBeInTheDocument();
  });

  it('shows real last-successful-execution and last-reminder-delivered timestamps', async () => {
    getReminderEngineStatus.mockResolvedValue({
      state: 'healthy', hasEverRun: true,
      lastSuccessfulRunAt: new Date(Date.now() - 10 * 60000).toISOString(),
      lastReminderSentAt: new Date(Date.now() - 20 * 60000).toISOString(),
      lastReminderWindow: '12h',
      consecutiveFailures: 0, pending: { processing: 1, awaitingRetry: 0, available: true },
      staleThresholdMs: 70 * 60000, ageMs: 10 * 60000,
    });
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText('Last Successful Execution')).toBeInTheDocument());
    expect(screen.getByText('Last Reminder Delivered')).toBeInTheDocument();
    expect(screen.getByText(/12 hours window/)).toBeInTheDocument();
    expect(screen.getByText(/1 processing/)).toBeInTheDocument();
  });

  it('shows "Unavailable" for pending counts rather than a fabricated zero when the backend reports pending.available: false', async () => {
    getReminderEngineStatus.mockResolvedValue({
      state: 'healthy', hasEverRun: true,
      lastSuccessfulRunAt: new Date().toISOString(),
      consecutiveFailures: 0, pending: { processing: 0, awaitingRetry: 0, available: false },
      staleThresholdMs: 70 * 60000, ageMs: 1000,
    });
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText('Unavailable')).toBeInTheDocument());
  });

  it('a status-load failure shows a neutral explanatory message, never a destructive/red claim about the engine itself', async () => {
    getReminderEngineStatus.mockRejectedValue(new Error('network error'));
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText(/Engine status is unavailable right now/)).toBeInTheDocument());
  });
});

describe('ReminderEngineStatus — diagnostic check (real endpoint, never the dead /reminders/test path)', () => {
  beforeEach(() => {
    getReminderEngineStatus.mockResolvedValue({ state: 'healthy', hasEverRun: true, lastSuccessfulRunAt: new Date().toISOString(), consecutiveFailures: 0, pending: { processing: 0, awaitingRetry: 0, available: true }, staleThresholdMs: 70 * 60000, ageMs: 1000 });
  });

  it('clicking "Run Reminder Check Now" calls the real runReminderEngineCheck endpoint and renders its real dry-run shape', async () => {
    runReminderEngineCheck.mockResolvedValue({
      ok: true,
      appointment: { ok: true, dryRun: true, stats: { scanned: 42, eligible: 2, windows: [{ lead: 'l1', key: '12h', isCatchUp: false, name: 'Jane Doe' }] }, durationMs: 120 },
      phone: { ok: true, dryRun: true, stats: { scanned: 17, eligible: 0 }, durationMs: 30 },
    });
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText('Healthy')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Run Reminder Check Now'));
    await waitFor(() => expect(runReminderEngineCheck).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText('42')).toBeInTheDocument());
    expect(screen.getByText('17')).toBeInTheDocument();
    expect(screen.getByText('Jane Doe')).toBeInTheDocument();
    expect(screen.getByText('12 hours', { exact: false })).toBeInTheDocument();
  });

  it('never shows a report before the real check resolves', async () => {
    let resolveCheck;
    runReminderEngineCheck.mockReturnValue(new Promise((res) => { resolveCheck = res; }));
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText('Healthy')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Run Reminder Check Now'));
    expect(screen.queryByText('Dry-Run Summary')).not.toBeInTheDocument();
    resolveCheck({ ok: true, appointment: { stats: { scanned: 1, eligible: 0, windows: [] } }, phone: { stats: { scanned: 1, eligible: 0 } } });
    await waitFor(() => expect(screen.getByText('Dry-Run Summary')).toBeInTheDocument());
  });

  it('shows a clear error message when the diagnostic check itself fails, rather than a silent no-op', async () => {
    runReminderEngineCheck.mockRejectedValue(new Error('engine crashed'));
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText('Healthy')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Run Reminder Check Now'));
    await waitFor(() => expect(screen.getByText(/engine crashed/)).toBeInTheDocument());
  });

  it('shows the skipped reason when the appointment check itself was skipped (e.g. a Gmail lock)', async () => {
    runReminderEngineCheck.mockResolvedValue({
      ok: true,
      appointment: { ok: false, skipped: true, reason: 'gmail_credentials_lock_active' },
      phone: { ok: true, dryRun: true, stats: { scanned: 5, eligible: 0 }, durationMs: 10 },
    });
    render(<ReminderEngineStatus />);
    await waitFor(() => expect(screen.getByText('Healthy')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Run Reminder Check Now'));
    await waitFor(() => expect(screen.getByText(/gmail_credentials_lock_active/)).toBeInTheDocument());
  });
});
