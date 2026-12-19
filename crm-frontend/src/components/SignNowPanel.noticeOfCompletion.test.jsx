/**
 * SignNowPanel.noticeOfCompletion.test.jsx — proves the dedicated "Create
 * Notice of Completion" button inside the real Documents panel
 * (SignNowPanel):
 *   - renders a "not configured" hint, never a button, until an admin has
 *     saved a NOC template id in Settings → SignNow (signnow_template_config)
 *   - once configured, opens a one-field form (Project Completion Date,
 *     defaulted to today) and calls the SAME /prepare endpoint every other
 *     template uses, with field_overrides.completion_date carrying the one
 *     value genuinely not already in the CRM
 *   - never auto-sends (send_invite: false)
 *   - reuses the existing duplicate-contract (409) guard, never a second
 *     mechanism
 *   - is disabled when the lead has no email, same as the generic flow
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import SignNowPanel from './SignNowPanel';

const listDocuments = vi.fn();
const listTemplates = vi.fn();
const prepareFromTemplate = vi.fn();
vi.mock('@/api/railway', () => ({
  signnow: {
    listDocuments: (...a) => listDocuments(...a),
    listTemplates: (...a) => listTemplates(...a),
    prepareFromTemplate: (...a) => prepareFromTemplate(...a),
    getDocumentStatus: vi.fn(),
    uploadDocument: vi.fn(),
    deleteDocument: vi.fn(),
    sendDocument: vi.fn(),
    reverifyDocument: vi.fn(),
    getOpenLink: vi.fn(),
    downloadSignedPdf: vi.fn(),
  },
}));

const settingsGet = vi.fn();
vi.mock('@/api/railway/settings', () => ({
  get: (...a) => settingsGet(...a),
  upsert: vi.fn(),
}));

vi.mock('@/lib/fileUpload', () => ({ uploadFileToStorage: vi.fn() }));

const toastSpy = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: toastSpy }) }));

function lead(overrides = {}) {
  return { id: 'lead-noc-1', first_name: 'Deena', last_name: 'Novak', email: 'deena@example.com', ...overrides };
}

async function renderPanel(props = {}) {
  const utils = render(<SignNowPanel lead={lead()} {...props} />);
  await waitFor(() => expect(listDocuments).toHaveBeenCalled());
  await waitFor(() => expect(listTemplates).toHaveBeenCalled());
  return utils;
}

beforeEach(() => {
  listDocuments.mockReset().mockResolvedValue({ documents: [] });
  listTemplates.mockReset().mockResolvedValue({ templates: [] });
  prepareFromTemplate.mockReset();
  settingsGet.mockReset();
  toastSpy.mockReset();
});

describe('SignNowPanel — Notice of Completion', () => {
  it('shows a "not configured" hint and no button when no NOC template is saved', async () => {
    settingsGet.mockResolvedValue({ value: { ec_hic_id: 'tmpl-hic' } }); // no noc_id
    await renderPanel();
    expect(await screen.findByText(/Notice of Completion template not configured yet/i)).toBeTruthy();
    expect(screen.queryByText('Create Notice of Completion')).toBeNull();
  });

  it('also shows the "not configured" hint when the settings read fails outright (e.g. 403 for a non-admin/manager role)', async () => {
    settingsGet.mockRejectedValue(new Error('forbidden'));
    await renderPanel();
    expect(await screen.findByText(/Notice of Completion template not configured yet/i)).toBeTruthy();
  });

  it('once configured, opens a Completion Date + Job Description form and calls /prepare with field_overrides, never auto-sending', async () => {
    settingsGet.mockResolvedValue({ value: { noc_id: 'tmpl-noc', noc_name: 'EC Notice of Completion' } });
    prepareFromTemplate.mockResolvedValue({ document: { document_name: 'Deena Novak - EC Notice of Completion' }, prefilled_fields: 5 });

    await renderPanel();
    const createButton = await screen.findByText('Create Notice of Completion');
    fireEvent.click(createButton);

    const dateInput = await screen.findByDisplayValue(new Date().toISOString().slice(0, 10));
    expect(dateInput).toBeTruthy();

    const jobDescInput = screen.getByPlaceholderText(/describe the completed work/i);
    fireEvent.change(jobDescInput, { target: { value: 'Full kitchen remodel completed per contract.' } });

    fireEvent.click(screen.getByText('Create'));

    await waitFor(() => expect(prepareFromTemplate).toHaveBeenCalled());
    const [leadId, body] = prepareFromTemplate.mock.calls[0];
    expect(leadId).toBe('lead-noc-1');
    expect(body.template_id).toBe('tmpl-noc');
    expect(body.template_name).toBe('EC Notice of Completion');
    expect(body.send_invite).toBe(false);
    expect(body.field_overrides).toEqual({
      completion_date: new Date().toISOString().slice(0, 10),
      job_description: 'Full kitchen remodel completed per contract.',
    });

    await waitFor(() => expect(toastSpy).toHaveBeenCalled());
    expect(listDocuments).toHaveBeenCalledTimes(2); // initial mount + post-create refresh
  });

  it('Job Description is pre-filled from the deal\'s own description when one already exists', async () => {
    settingsGet.mockResolvedValue({ value: { noc_id: 'tmpl-noc', noc_name: 'EC Notice of Completion' } });
    await renderPanel({ deal: { id: 'deal-1', description: 'Existing CRM-sourced scope of work' } });
    fireEvent.click(await screen.findByText('Create Notice of Completion'));
    expect(screen.getByDisplayValue('Existing CRM-sourced scope of work')).toBeTruthy();
  });

  it('a duplicate (409) response is handled the same way every other template duplicate already is', async () => {
    settingsGet.mockResolvedValue({ value: { noc_id: 'tmpl-noc', noc_name: 'EC Notice of Completion' } });
    const err = new Error('duplicate');
    err.data = { error: 'duplicate', message: 'A pending contract from this template already exists for this lead.' };
    prepareFromTemplate.mockRejectedValue(err);

    await renderPanel();
    fireEvent.click(await screen.findByText('Create Notice of Completion'));
    fireEvent.click(await screen.findByText('Create'));

    await waitFor(() => expect(toastSpy).toHaveBeenCalled());
    const call = toastSpy.mock.calls.find(c => c[0]?.title?.includes('already exists'));
    expect(call).toBeTruthy();
    // Form closes back to the single "Create Notice of Completion" button.
    expect(await screen.findByText('Create Notice of Completion')).toBeTruthy();
  });

  it('the Create action is disabled when the lead has no email on file', async () => {
    settingsGet.mockResolvedValue({ value: { noc_id: 'tmpl-noc', noc_name: 'EC Notice of Completion' } });
    await renderPanel({ lead: lead({ email: '' }) });
    const button = await screen.findByText('Create Notice of Completion');
    expect(button.closest('button').disabled).toBe(true);
  });
});
