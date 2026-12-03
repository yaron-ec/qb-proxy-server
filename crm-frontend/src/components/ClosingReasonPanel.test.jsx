/**
 * ClosingReasonPanel.test.jsx — the Lead Detail panel for recording/
 * reviewing a Closing Reason (db/migrations/2026-90-lead-closing-reasons.sql).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import ClosingReasonPanel from './ClosingReasonPanel';

const getClosingReasons = vi.fn();
const recordClosingReason = vi.fn();
vi.mock('@/api/railway/leads', () => ({
  getClosingReasons: (...a) => getClosingReasons(...a),
  recordClosingReason: (...a) => recordClosingReason(...a),
}));

beforeEach(() => {
  getClosingReasons.mockReset();
  recordClosingReason.mockReset();
});

describe('ClosingReasonPanel', () => {
  it('renders nothing for a lead that is not currently closed', () => {
    const { container } = render(<ClosingReasonPanel lead={{ id: 'lead-1', status: 'New' }} />);
    expect(container.firstChild).toBeNull();
    expect(getClosingReasons).not.toHaveBeenCalled();
  });

  it('never fetches on mount — only after the Closing Reason header is clicked', () => {
    render(<ClosingReasonPanel lead={{ id: 'lead-1', status: 'Lost' }} />);
    expect(screen.getByText('Closing Reason')).toBeInTheDocument();
    expect(getClosingReasons).not.toHaveBeenCalled();
  });

  it('missing reason for the current episode: shows the amber notice and a textarea + Record Reason button', async () => {
    getClosingReasons.mockResolvedValue({ closingReasons: [], currentlyClosed: true, currentStatus: 'Lost', missingReasonForCurrentEpisode: true });
    render(<ClosingReasonPanel lead={{ id: 'lead-1', status: 'Lost' }} />);
    fireEvent.click(screen.getByText('Closing Reason'));
    await waitFor(() => expect(getClosingReasons).toHaveBeenCalledWith('lead-1'));
    await waitFor(() => expect(screen.getByText(/No reason recorded yet for this Lost closing/)).toBeInTheDocument());
    expect(screen.getByText('Record Reason')).toBeDisabled();
  });

  it('a real reason already recorded for the current episode is shown, never the textarea', async () => {
    getClosingReasons.mockResolvedValue({
      closingReasons: [{ id: 'cr-1', closing_status: 'Lost', reason: 'Price too high.', author: 'rep@example.com', recorded_at: '2026-12-01T10:00:00Z' }],
      currentlyClosed: true, currentStatus: 'Lost', missingReasonForCurrentEpisode: false,
    });
    render(<ClosingReasonPanel lead={{ id: 'lead-1', status: 'Lost' }} />);
    fireEvent.click(screen.getByText('Closing Reason'));
    await waitFor(() => expect(screen.getByText('Price too high.')).toBeInTheDocument());
    expect(screen.queryByText('Record Reason')).not.toBeInTheDocument();
    expect(screen.getByText(/Recorded.*by rep@example.com/)).toBeInTheDocument();
  });

  it('typing a reason and clicking Record Reason calls the API and reloads', async () => {
    getClosingReasons.mockResolvedValueOnce({ closingReasons: [], currentlyClosed: true, currentStatus: 'DNQ', missingReasonForCurrentEpisode: true });
    recordClosingReason.mockResolvedValue({ closingReason: { id: 'cr-2' } });
    getClosingReasons.mockResolvedValueOnce({
      closingReasons: [{ id: 'cr-2', closing_status: 'DNQ', reason: 'Not a fit.', author: 'rep@example.com', recorded_at: '2026-12-02T10:00:00Z' }],
      currentlyClosed: true, currentStatus: 'DNQ', missingReasonForCurrentEpisode: false,
    });
    render(<ClosingReasonPanel lead={{ id: 'lead-1', status: 'DNQ' }} />);
    fireEvent.click(screen.getByText('Closing Reason'));
    await waitFor(() => expect(screen.getByPlaceholderText(/Why was this lead marked DNQ/)).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText(/Why was this lead marked DNQ/), { target: { value: 'Not a fit.' } });
    fireEvent.click(screen.getByText('Record Reason'));
    await waitFor(() => expect(recordClosingReason).toHaveBeenCalledWith('lead-1', 'Not a fit.'));
    await waitFor(() => expect(screen.getByText('Not a fit.')).toBeInTheDocument());
  });

  it('shows the full history (past episodes) only when expanded', async () => {
    getClosingReasons.mockResolvedValue({
      closingReasons: [
        { id: 'cr-1', closing_status: 'Lost', reason: 'Budget fell through.', author: 'rep@example.com', recorded_at: '2026-11-01T10:00:00Z' },
        { id: 'cr-2', closing_status: 'DNQ', reason: 'Not a fit.', author: 'rep@example.com', recorded_at: '2026-12-02T10:00:00Z' },
      ],
      currentlyClosed: true, currentStatus: 'DNQ', missingReasonForCurrentEpisode: false,
    });
    render(<ClosingReasonPanel lead={{ id: 'lead-1', status: 'DNQ' }} />);
    fireEvent.click(screen.getByText('Closing Reason'));
    await waitFor(() => expect(screen.getByText('Not a fit.')).toBeInTheDocument());
    expect(screen.queryByText('Budget fell through.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(/Show full history/));
    expect(screen.getByText('Budget fell through.')).toBeInTheDocument();
  });
});
