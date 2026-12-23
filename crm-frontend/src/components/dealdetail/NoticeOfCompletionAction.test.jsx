/**
 * NoticeOfCompletionAction.test.jsx — proves the shared "Send Completion
 * Form" workflow (deal/project-scoped, rendered identically in the Deal
 * Activity tab and the Documents tab — see ActivityTab.jsx/DocumentsTab.jsx):
 *   - renders a "not configured" hint, never a button, until an admin has
 *     saved a NOC template id in Settings → SignNow (signnow_template_config)
 *   - finds (or doesn't find) an existing document for THIS deal by
 *     matching BOTH template_id AND deal_id — never a different project's
 *     document for the same lead
 *   - once configured with no existing document, opens a form and calls
 *     the SAME /prepare endpoint every other template uses, with
 *     deal_id + field_overrides, never auto-sending (send_invite: false)
 *   - reuses the existing duplicate-contract (409) guard
 *   - status maps onto exactly the four required labels: Not Sent /
 *     Pending Signature / Signed / Failed
 *   - Preview / Send / View Signed PDF actions call the right endpoints
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import NoticeOfCompletionAction from './NoticeOfCompletionAction';

const listDocuments = vi.fn();
const prepareFromTemplate = vi.fn();
const sendDocument = vi.fn();
const getOpenLink = vi.fn();
const downloadSignedPdf = vi.fn();
vi.mock('@/api/railway', () => ({
  signnow: {
    listDocuments: (...a) => listDocuments(...a),
    prepareFromTemplate: (...a) => prepareFromTemplate(...a),
    sendDocument: (...a) => sendDocument(...a),
    getOpenLink: (...a) => getOpenLink(...a),
    downloadSignedPdf: (...a) => downloadSignedPdf(...a),
  },
}));

const settingsGet = vi.fn();
vi.mock('@/api/railway/settings', () => ({
  get: (...a) => settingsGet(...a),
  upsert: vi.fn(),
}));

const toastSpy = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: toastSpy }) }));

const LEAD = { id: 'lead-noc-1', first_name: 'Deena', last_name: 'Novak', email: 'deena@example.com', property_address: '123 Main St', city: 'San Jose', state: 'CA', zip: '95110' };
const DEAL_A = { id: 'deal-aaa', description: '', project_type: null, name: 'Deena Novak - Kitchen', work_end_date: '2026-12-14T00:00:00.000Z' };
const DEAL_B = { id: 'deal-bbb', description: '' };

async function renderAction(props = {}) {
  const utils = render(<NoticeOfCompletionAction lead={LEAD} deal={DEAL_A} {...props} />);
  await waitFor(() => expect(settingsGet).toHaveBeenCalled());
  return utils;
}

beforeEach(() => {
  listDocuments.mockReset().mockResolvedValue({ documents: [] });
  prepareFromTemplate.mockReset();
  sendDocument.mockReset();
  getOpenLink.mockReset();
  downloadSignedPdf.mockReset();
  settingsGet.mockReset();
  toastSpy.mockReset();
});

describe('NoticeOfCompletionAction — not configured', () => {
  it('shows a "not configured" hint and no button when no NOC template is saved', async () => {
    settingsGet.mockResolvedValue({ value: { ec_hic_id: 'tmpl-hic' } }); // no noc_id
    await renderAction();
    expect(await screen.findByText(/Notice of Completion template not configured yet/i)).toBeTruthy();
    expect(screen.queryByText('Send Completion Form')).toBeNull();
  });

  it('also shows the hint when the settings read fails outright (e.g. 403 for a non-admin/manager role)', async () => {
    settingsGet.mockRejectedValue(new Error('forbidden'));
    await renderAction();
    expect(await screen.findByText(/Notice of Completion template not configured yet/i)).toBeTruthy();
  });
});

describe('NoticeOfCompletionAction — deal scoping', () => {
  beforeEach(() => {
    settingsGet.mockResolvedValue({ value: { noc_id: 'tmpl-noc', noc_name: 'EC Notice of Completion' } });
  });

  it('matches an existing document by BOTH template_id AND deal_id — never a different deal\'s own document for the same lead', async () => {
    listDocuments.mockResolvedValue({
      documents: [
        { document_id: 'doc-for-deal-b', template_id: 'tmpl-noc', deal_id: DEAL_B.id, status: 'signed' },
        { document_id: 'doc-other-template', template_id: 'tmpl-hic', deal_id: DEAL_A.id, status: 'signed' },
      ],
    });
    await renderAction({ deal: DEAL_A });
    // Neither document matches deal A + tmpl-noc — starting state is "Send Completion Form".
    expect(await screen.findByText('Send Completion Form')).toBeTruthy();
  });

  it('finds the matching document for THIS deal and renders its status', async () => {
    listDocuments.mockResolvedValue({
      documents: [{ document_id: 'doc-for-deal-a', template_id: 'tmpl-noc', deal_id: DEAL_A.id, status: 'sent' }],
    });
    await renderAction({ deal: DEAL_A });
    expect(await screen.findByText('Pending Signature')).toBeTruthy();
  });
});

describe('NoticeOfCompletionAction — create/preview/send', () => {
  beforeEach(() => {
    settingsGet.mockResolvedValue({ value: { noc_id: 'tmpl-noc', noc_name: 'EC Notice of Completion' } });
    listDocuments.mockResolvedValue({ documents: [] });
  });

  it('pre-populates Completion Date from the deal\'s own work_end_date (never "today"), and Job Description from project_type/name when no description exists, then calls /prepare with deal_id + field_overrides, never auto-sending', async () => {
    prepareFromTemplate.mockResolvedValue({ document: { document_name: 'Deena Novak - Notice of Completion', document_id: 'doc-fresh', deal_id: DEAL_A.id }, prefilled_fields: 5 });
    getOpenLink.mockResolvedValue({ url: 'https://app.signnow.com/editor/doc-fresh' });
    window.open = vi.fn();
    await renderAction({ deal: DEAL_A });

    fireEvent.click(await screen.findByText('Send Completion Form'));
    // DEAL_A has work_end_date = 2026-12-14 -> auto-populated, never today.
    const dateInput = await screen.findByDisplayValue('2026-12-14');
    expect(dateInput).toBeTruthy();
    // DEAL_A has no description and no project_type -> falls back to its own name.
    expect(await screen.findByDisplayValue('Deena Novak - Kitchen')).toBeTruthy();
    expect(screen.getByText(/no detailed scope of work is on file/i)).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/describe the completed work/i), {
      target: { value: 'Full kitchen remodel completed per contract.' },
    });
    fireEvent.click(screen.getByText('Create & Preview'));

    await waitFor(() => expect(prepareFromTemplate).toHaveBeenCalled());
    const [leadId, body] = prepareFromTemplate.mock.calls[0];
    expect(leadId).toBe(LEAD.id);
    expect(body.template_id).toBe('tmpl-noc');
    expect(body.deal_id).toBe(DEAL_A.id);
    expect(body.send_invite).toBe(false);
    expect(body.field_overrides).toEqual({
      completion_date: '2026-12-14',
      job_description: 'Full kitchen remodel completed per contract.',
    });
    // The preview opens automatically right after a successful create —
    // "one simple workflow," no second click needed to see the result.
    await waitFor(() => expect(getOpenLink).toHaveBeenCalledWith('doc-fresh'));
    expect(window.open).toHaveBeenCalledWith('https://app.signnow.com/editor/doc-fresh', '_blank', 'noopener,noreferrer');
  });

  it('leaves Completion Date blank (never defaults to today) and disables Create until a date is picked, when the deal has no work_end_date yet', async () => {
    await renderAction({ deal: { id: 'deal-no-date', description: '', project_type: null, name: 'No Date Yet' } });
    fireEvent.click(await screen.findByText('Send Completion Form'));

    expect(screen.queryByDisplayValue(new Date().toISOString().slice(0, 10))).toBeNull();
    expect(screen.getByText(/this project has no completion date on file yet/i)).toBeTruthy();
    const createButton = screen.getByText('Create & Preview').closest('button');
    expect(createButton.disabled).toBe(true);
  });

  it('shows no fallback hint, and pre-fills the real scope of work, when the deal already has a genuine description', async () => {
    await renderAction({ deal: { ...DEAL_A, description: 'Full kitchen remodel completed per contract.' } });
    fireEvent.click(await screen.findByText('Send Completion Form'));
    expect(await screen.findByDisplayValue('Full kitchen remodel completed per contract.')).toBeTruthy();
    expect(screen.queryByText(/no detailed scope of work is on file/i)).toBeNull();
  });

  it('a duplicate (409) response is handled the same way every other template duplicate already is', async () => {
    const err = new Error('duplicate');
    err.data = { error: 'duplicate', message: 'A pending contract from this template already exists for this deal.' };
    prepareFromTemplate.mockRejectedValue(err);

    await renderAction({ deal: DEAL_A });
    fireEvent.click(await screen.findByText('Send Completion Form'));
    fireEvent.click(await screen.findByText('Create & Preview'));

    await waitFor(() => expect(toastSpy).toHaveBeenCalled());
    expect(await screen.findByText('Send Completion Form')).toBeTruthy();
  });

  it('the Send Completion Form action is disabled when the lead has no email on file', async () => {
    await renderAction({ lead: { ...LEAD, email: '' }, deal: DEAL_A });
    const button = await screen.findByText('Send Completion Form');
    expect(button.closest('button').disabled).toBe(true);
  });

  it('Preview opens the embedded SignNow editor link for a drafted (not-yet-sent) document', async () => {
    listDocuments.mockResolvedValue({
      documents: [{ document_id: 'doc-draft', template_id: 'tmpl-noc', deal_id: DEAL_A.id, status: 'pending' }],
    });
    getOpenLink.mockResolvedValue({ url: 'https://app.signnow.com/editor/doc-draft' });
    window.open = vi.fn();

    await renderAction({ deal: DEAL_A });
    fireEvent.click(await screen.findByText('Preview'));
    await waitFor(() => expect(getOpenLink).toHaveBeenCalledWith('doc-draft'));
    expect(window.open).toHaveBeenCalledWith('https://app.signnow.com/editor/doc-draft', '_blank', 'noopener,noreferrer');
  });

  it('Send for Signature calls sendDocument for the drafted document', async () => {
    listDocuments.mockResolvedValue({
      documents: [{ document_id: 'doc-draft', template_id: 'tmpl-noc', deal_id: DEAL_A.id, status: 'pending' }],
    });
    sendDocument.mockResolvedValue({ success: true, document: { status: 'sent' } });

    await renderAction({ deal: DEAL_A });
    fireEvent.click(await screen.findByText('Send for Signature'));
    await waitFor(() => expect(sendDocument).toHaveBeenCalledWith('doc-draft'));
  });

  it('View Signed PDF downloads the signed PDF for a completed document', async () => {
    listDocuments.mockResolvedValue({
      documents: [{ document_id: 'doc-signed', template_id: 'tmpl-noc', deal_id: DEAL_A.id, status: 'completed' }],
    });
    downloadSignedPdf.mockResolvedValue(new Blob(['%PDF-fake']));
    window.URL.createObjectURL = vi.fn(() => 'blob:fake');
    window.URL.revokeObjectURL = vi.fn();

    await renderAction({ deal: DEAL_A });
    expect(await screen.findByText('Signed')).toBeTruthy();
    fireEvent.click(screen.getByText('View Signed PDF'));
    await waitFor(() => expect(downloadSignedPdf).toHaveBeenCalledWith('doc-signed'));
  });

  it('a document needing review (possible stale data) shows Failed and blocks sending', async () => {
    listDocuments.mockResolvedValue({
      documents: [{ document_id: 'doc-risk', template_id: 'tmpl-noc', deal_id: DEAL_A.id, status: 'needs_review' }],
    });
    await renderAction({ deal: DEAL_A });
    expect(await screen.findByText('Failed')).toBeTruthy();
    expect(screen.queryByText('Send for Signature')).toBeNull();
  });
});
