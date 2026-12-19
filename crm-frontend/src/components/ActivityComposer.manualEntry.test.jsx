/**
 * ActivityComposer.manualEntry.test.jsx — proves the real Lead Detail
 * "Notes" composer (the ONE genuine human-entry point lib/leadsExport.js's
 * Closing Reason resolution relies on) always sends `manual_entry: true`
 * on create — the deliberate, write-time signal that replaced the old,
 * backwards author-contains-'@' heuristic (see routes/activities.js and
 * lib/leadsExport.js's headers for the full root-cause writeup).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ActivityComposer from './ActivityComposer';

const createActivity = vi.fn();
vi.mock('@/api/railway', () => ({
  activities: { create: (...a) => createActivity(...a) },
  leads: { getByExternal: vi.fn(), updateByExternal: vi.fn() },
  tasks: { create: vi.fn() },
  owners: { list: vi.fn().mockResolvedValue({ items: [] }) },
  emails: { send: vi.fn() },
}));
const AUTH_USER = { full_name: 'Yaron Drilevich', email: 'yaron@ecconstructiongroup.com' };
vi.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({ user: AUTH_USER }),
}));

function lead(overrides = {}) {
  return { id: 'lead-1', railway_id: 'lead-1', first_name: 'Brian', last_name: 'Krantz', ...overrides };
}

beforeEach(() => {
  createActivity.mockReset();
  createActivity.mockResolvedValue({ activity: { id: 'act-1' } });
});

describe('ActivityComposer — manual_entry flag', () => {
  it('sends manual_entry: true when saving a Note', async () => {
    render(<ActivityComposer lead={lead()} onActivityCreated={vi.fn()} />);
    // Note tab is the default active type — type into the note textarea and save.
    const textarea = screen.getByPlaceholderText(/write a note about this lead/i);
    fireEvent.change(textarea, { target: { value: 'Customer went with a competitor on price.' } });
    fireEvent.click(screen.getByText('Save Note'));

    await waitFor(() => expect(createActivity).toHaveBeenCalled());
    const call = createActivity.mock.calls[0][0];
    expect(call.type).toBe('note');
    expect(call.manual_entry).toBe(true);
    expect(call.content).toBe('Customer went with a competitor on price.');
  });

  it('sends manual_entry: true on every other composer-created type too (e.g. Call)', async () => {
    render(<ActivityComposer lead={lead()} onActivityCreated={vi.fn()} />);
    fireEvent.click(screen.getByText('Call'));
    const textarea = screen.getByPlaceholderText(/what happened during the call/i);
    fireEvent.change(textarea, { target: { value: 'Left a voicemail.' } });
    const outcomeSelect = screen.getByText('Call Outcome *').parentElement.querySelector('select');
    fireEvent.change(outcomeSelect, { target: { value: 'No Answer' } });
    fireEvent.click(screen.getByText('Save Call'));

    await waitFor(() => expect(createActivity).toHaveBeenCalled());
    const call = createActivity.mock.calls[0][0];
    expect(call.type).toBe('call');
    expect(call.manual_entry).toBe(true);
  });
});
