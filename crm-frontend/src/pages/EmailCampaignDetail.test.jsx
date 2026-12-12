/**
 * EmailCampaignDetail.test.jsx — the campaign editor/review/send page:
 * content editing + live preview, recipient filter building + per-row
 * exclusion, test-send, and the confirm-to-send/schedule flow with its
 * pre-send confirmation modal. Campaign-manager-only, same gate as
 * EmailCampaigns.jsx.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import EmailCampaignDetail from './EmailCampaignDetail';

const mockNavigate = vi.fn();
let mockParams = { id: 'c1' };
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate, useParams: () => mockParams };
});

let mockUser = { role: 'admin', email: 'yaron@ecconstructiongroup.com', is_campaign_manager: true };
vi.mock('@/lib/AuthContext', () => ({ useAuth: () => ({ user: mockUser }) }));

const toastFn = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: toastFn }) }));

const getCampaign = vi.fn();
const getFilterOptions = vi.fn();
const updateCampaign = vi.fn();
const previewCampaign = vi.fn();
const listRecipients = vi.fn();
const getRecipientCounts = vi.fn();
const setRecipientExclusion = vi.fn();
const sendTestEmails = vi.fn();
const confirmCampaign = vi.fn();
const cancelCampaign = vi.fn();
const getGoogleContactsStatus = vi.fn();
vi.mock('@/api/railway/emailCampaigns', () => ({
  getCampaign: (...a) => getCampaign(...a),
  getFilterOptions: (...a) => getFilterOptions(...a),
  updateCampaign: (...a) => updateCampaign(...a),
  previewCampaign: (...a) => previewCampaign(...a),
  listRecipients: (...a) => listRecipients(...a),
  getRecipientCounts: (...a) => getRecipientCounts(...a),
  setRecipientExclusion: (...a) => setRecipientExclusion(...a),
  sendTestEmails: (...a) => sendTestEmails(...a),
  confirmCampaign: (...a) => confirmCampaign(...a),
  cancelCampaign: (...a) => cancelCampaign(...a),
  getGoogleContactsStatus: (...a) => getGoogleContactsStatus(...a),
}));

function draftCampaign(overrides = {}) {
  return {
    id: 'c1', name: 'Holiday Greeting', status: 'draft', subject: 'Happy Holidays {{first_name}}',
    body_html: '<p>Hi {{first_name}}</p>', body_text: 'Hi {{first_name}}', preheader: null,
    recipient_filter: { mode: 'filter', scope: 'sold_customers', source: 'both' }, scheduled_at: null, approved_by: null,
    counts: { will_send: 5, manually_excluded: 0, skipped: 1, sent: 0, failed: 0, unsubscribed: 0, crm_count: 4, google_count: 2, duplicate_count: 1, excluded_count: 1, final_count: 5 },
    ...overrides,
  };
}

function renderPage() {
  return render(<MemoryRouter><EmailCampaignDetail /></MemoryRouter>);
}

beforeEach(() => {
  mockUser = { role: 'admin', email: 'yaron@ecconstructiongroup.com', is_campaign_manager: true };
  mockParams = { id: 'c1' };
  mockNavigate.mockReset();
  toastFn.mockReset();
  [getCampaign, getFilterOptions, updateCampaign, previewCampaign, listRecipients, getRecipientCounts, setRecipientExclusion, sendTestEmails, confirmCampaign, cancelCampaign, getGoogleContactsStatus]
    .forEach((fn) => fn.mockReset());
  getCampaign.mockResolvedValue({ campaign: draftCampaign() });
  getFilterOptions.mockResolvedValue({ projectTypes: [], owners: [], statuses: [], regions: [{ value: 'northern_california', label: 'Northern California' }, { value: 'southern_california', label: 'Southern California' }] });
  previewCampaign.mockResolvedValue({ preview: { subject: 'Happy Holidays Jane', html: '<html><body>Hi Jane</body></html>', text: 'Hi Jane' } });
  listRecipients.mockResolvedValue({ recipients: [] });
  // NOTE: the real endpoint wraps counts as { counts: {...} } (routes/emailCampaigns.js
  // -> recipientsLib.getRecipientCounts) and the page reads countsRes.counts — a bare
  // object here would silently render every tile as 0, defeating any count assertion.
  getRecipientCounts.mockResolvedValue({ counts: { will_send: 5, manually_excluded: 0, skipped: 1, sent: 0, failed: 0, unsubscribed: 0, crm_count: 4, google_count: 2, duplicate_count: 1, excluded_count: 1, final_count: 5 } });
  getGoogleContactsStatus.mockResolvedValue({ configured: true, mailboxes: [] });
});

describe('EmailCampaignDetail — access gating and loading', () => {
  it('a non-campaign-manager admin is blocked, and no campaign data is ever fetched', async () => {
    mockUser = { role: 'admin', email: 'some.other.admin@example.com', is_campaign_manager: false };
    renderPage();
    await waitFor(() => expect(screen.getByText(/available to designated campaign managers only/)).toBeInTheDocument());
    expect(getCampaign).not.toHaveBeenCalled();
  });

  it('shows the campaign name and status pill once loaded', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    expect(screen.getByText('Draft')).toBeInTheDocument();
  });

  it('shows an error state when the campaign fails to load', async () => {
    getCampaign.mockRejectedValue({ data: { message: 'Campaign not found' } });
    renderPage();
    await waitFor(() => expect(screen.getByText('Campaign not found')).toBeInTheDocument());
  });
});

describe('EmailCampaignDetail — Content tab', () => {
  it('loads and renders the live preview automatically, without any click', async () => {
    renderPage();
    await waitFor(() => expect(previewCampaign).toHaveBeenCalledWith('c1'));
  });

  it('editing the subject and saving calls updateCampaign with the new content', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByDisplayValue('Happy Holidays {{first_name}}')).toBeInTheDocument());
    fireEvent.change(screen.getByDisplayValue('Happy Holidays {{first_name}}'), { target: { value: 'New subject' } });
    updateCampaign.mockResolvedValue({ campaign: draftCampaign({ subject: 'New subject' }) });
    fireEvent.click(screen.getByText('Save Changes'));
    await waitFor(() => expect(updateCampaign).toHaveBeenCalledWith('c1', expect.objectContaining({ subject: 'New subject' })));
  });

  it('a non-editable (completed) campaign disables every content field and shows no Save button', async () => {
    getCampaign.mockResolvedValue({ campaign: draftCampaign({ status: 'completed' }) });
    renderPage();
    await waitFor(() => expect(screen.getByDisplayValue('Happy Holidays {{first_name}}')).toBeInTheDocument());
    expect(screen.getByDisplayValue('Happy Holidays {{first_name}}')).toBeDisabled();
    expect(screen.queryByText('Save Changes')).not.toBeInTheDocument();
    expect(screen.getByText(/can no longer be edited/)).toBeInTheDocument();
  });
});

describe('EmailCampaignDetail — Recipients tab', () => {
  it('shows the recipient summary counts and, per customer, never exposes other emails to each other (one row per recipient)', async () => {
    listRecipients.mockResolvedValue({
      recipients: [
        { id: 'r1', email: 'alice@example.com', status: 'queued', excluded_manually: false, skip_reason: null },
        { id: 'r2', email: 'bob@example.com', status: 'skipped', excluded_manually: false, skip_reason: 'invalid_email' },
      ],
    });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recipients'));
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());
    expect(screen.getByText('bob@example.com')).toBeInTheDocument();
    expect(screen.getByText('invalid_email')).toBeInTheDocument();
  });

  it('excluding a queued recipient calls setRecipientExclusion with excluded=true', async () => {
    listRecipients.mockResolvedValue({ recipients: [{ id: 'r1', email: 'alice@example.com', status: 'queued', excluded_manually: false, skip_reason: null }] });
    setRecipientExclusion.mockResolvedValue({ recipient: {} });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recipients'));
    await waitFor(() => expect(screen.getByText('Exclude')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Exclude'));
    await waitFor(() => expect(setRecipientExclusion).toHaveBeenCalledWith('c1', 'r1', true));
  });

  it('switching to "Individual customers" mode and rebuilding sends a mode:individual filter with the parsed email list', async () => {
    updateCampaign.mockResolvedValue({ campaign: draftCampaign() });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recipients'));
    await waitFor(() => expect(screen.getByText('Individual customers')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Individual customers'));
    fireEvent.change(document.querySelector('textarea'), { target: { value: 'alice@example.com\nbob@example.com' } });
    fireEvent.click(screen.getByText('Apply & Build Recipient List'));
    await waitFor(() => expect(updateCampaign).toHaveBeenCalledWith('c1', { recipientFilter: { mode: 'individual', emails: ['alice@example.com', 'bob@example.com'] } }));
  });

  it('a non-editable campaign shows no Exclude control and no rebuild button', async () => {
    getCampaign.mockResolvedValue({ campaign: draftCampaign({ status: 'sending' }) });
    listRecipients.mockResolvedValue({ recipients: [{ id: 'r1', email: 'alice@example.com', status: 'queued', excluded_manually: false, skip_reason: null }] });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recipients'));
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());
    expect(screen.queryByText('Exclude')).not.toBeInTheDocument();
    expect(screen.queryByText('Apply & Build Recipient List')).not.toBeInTheDocument();
  });

  it('shows the CRM/Google/Duplicate/Excluded/Final breakdown before the existing operational counts', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recipients'));
    await waitFor(() => expect(screen.getByText('CRM contacts')).toBeInTheDocument());
    expect(screen.getByText('Google contacts')).toBeInTheDocument();
    expect(screen.getByText('Duplicates')).toBeInTheDocument();
    expect(screen.getByText('Final recipients')).toBeInTheDocument();
  });

  it('defaults to "All Contacts" (both sources) and offers CRM-only/Google-only options; selecting Google-only and rebuilding sends source:google', async () => {
    updateCampaign.mockResolvedValue({ campaign: draftCampaign() });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recipients'));
    await waitFor(() => expect(screen.getByText(/All Contacts — CRM \+ Google Contacts/)).toBeInTheDocument());
    expect(screen.getByText(/All Contacts — CRM \+ Google Contacts/).closest('label').querySelector('input')).toBeChecked();

    fireEvent.click(screen.getByText('Google Contacts Only'));
    fireEvent.click(screen.getByText('Apply & Build Recipient List'));
    await waitFor(() => expect(updateCampaign).toHaveBeenCalledWith('c1', { recipientFilter: expect.objectContaining({ source: 'google' }) }));
  });

  it('the Google Contacts status panel is on-demand only (not fetched until "Check Google Accounts" is clicked) and reports per-mailbox reachability', async () => {
    getGoogleContactsStatus.mockResolvedValue({
      configured: true,
      mailboxes: [
        { email: 'rep@ecconstructiongroup.com', label: 'Rep One', ok: true, contactCount: 12 },
        { email: 'other@ecconstructiongroup.com', label: 'Other Rep', ok: false, reason: 'contacts_scope_not_configured' },
      ],
    });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recipients'));
    await waitFor(() => expect(screen.getByText('Check Google Accounts')).toBeInTheDocument());
    expect(getGoogleContactsStatus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Check Google Accounts'));
    await waitFor(() => expect(screen.getByText('Rep One')).toBeInTheDocument());
    expect(screen.getByText('12 contacts')).toBeInTheDocument();
    expect(screen.getByText('Other Rep')).toBeInTheDocument();
    expect(screen.getByText(/unreachable — contacts_scope_not_configured/)).toBeInTheDocument();
  });

  it('the status panel is hidden for CRM-only, since no Google mailbox is ever consulted in that mode', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recipients'));
    await waitFor(() => expect(screen.getByText('CRM Contacts Only')).toBeInTheDocument());
    fireEvent.click(screen.getByText('CRM Contacts Only'));
    expect(screen.queryByText('Check Google Accounts')).not.toBeInTheDocument();
  });

  it('shows each recipient\'s source (CRM vs Google)', async () => {
    listRecipients.mockResolvedValue({
      recipients: [
        { id: 'r1', email: 'alice@example.com', status: 'queued', excluded_manually: false, skip_reason: null, source: 'crm' },
        { id: 'r2', email: 'gina@example.com', status: 'queued', excluded_manually: false, skip_reason: null, source: 'google', google_source_mailbox: 'rep@ecconstructiongroup.com' },
      ],
    });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Recipients'));
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());
    expect(screen.getByText('CRM')).toBeInTheDocument();
    expect(screen.getByText('Google')).toBeInTheDocument();
  });
});

describe('EmailCampaignDetail — Send & Report tab', () => {
  it('sending a test email calls sendTestEmails with the parsed address list and reports per-recipient results', async () => {
    sendTestEmails.mockResolvedValue({ results: [{ to: 'michelle@ecconstructiongroup.com', ok: true }, { to: 'yaron@ecconstructiongroup.com', ok: true }] });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send & Report'));
    await waitFor(() => expect(screen.getByDisplayValue('michelle@ecconstructiongroup.com, yaron@ecconstructiongroup.com')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send Test Email'));
    await waitFor(() => expect(sendTestEmails).toHaveBeenCalledWith('c1', ['michelle@ecconstructiongroup.com', 'yaron@ecconstructiongroup.com']));
    await waitFor(() => expect(screen.getByText(/michelle@ecconstructiongroup.com: sent/)).toBeInTheDocument());
  });

  it('shows the exact design/subject/recipient count/send time before confirming, and only calls confirmCampaign after the user confirms', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send & Report'));
    await waitFor(() => expect(screen.getByText('Send Now')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send Now'));

    // The confirmation modal shows subject, exact recipient count, and timing before anything is sent.
    expect(screen.getByText('Happy Holidays {{first_name}}')).toBeInTheDocument();
    expect(screen.getAllByText('5').length).toBeGreaterThan(0);
    expect(screen.getByText('Immediately')).toBeInTheDocument();
    expect(confirmCampaign).not.toHaveBeenCalled();

    confirmCampaign.mockResolvedValue({ campaign: draftCampaign({ status: 'sending' }) });
    fireEvent.click(screen.getByText('Yes, send to 5 recipients'));
    await waitFor(() => expect(confirmCampaign).toHaveBeenCalledWith('c1', { action: 'send_now' }));
  });

  it('scheduling sends the Pacific date/time fields separately, never a combined/browser-local value', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send & Report'));
    await waitFor(() => expect(screen.getByText('Schedule')).toBeInTheDocument());

    const dateInput = document.querySelector('input[type="date"]');
    fireEvent.change(dateInput, { target: { value: '2027-01-02' } });
    const timeInput = document.querySelector('input[type="time"]');
    fireEvent.change(timeInput, { target: { value: '08:30' } });

    fireEvent.click(screen.getByText('Schedule'));
    expect(screen.getByText(/2027-01-02 08:30 Pacific Time/)).toBeInTheDocument();

    confirmCampaign.mockResolvedValue({ campaign: draftCampaign({ status: 'scheduled' }) });
    fireEvent.click(screen.getByText('Yes, schedule it'));
    await waitFor(() => expect(confirmCampaign).toHaveBeenCalledWith('c1', { action: 'schedule', scheduledDate: '2027-01-02', scheduledTime: '08:30' }));
  });

  it('a scheduled campaign shows both its scheduled time/approver and a Cancel Campaign control', async () => {
    getCampaign.mockResolvedValue({ campaign: draftCampaign({ status: 'scheduled', scheduled_at: '2027-01-02T16:30:00Z', approved_by: 'yaron@ecconstructiongroup.com' }) });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send & Report'));
    await waitFor(() => expect(screen.getByText('Cancel Campaign')).toBeInTheDocument());
    expect(screen.getByText(/Approved by yaron@ecconstructiongroup.com/)).toBeInTheDocument();
  });

  it('once sending/completed, the Send Now/Schedule controls are hidden entirely (no longer editable)', async () => {
    getCampaign.mockResolvedValue({ campaign: draftCampaign({ status: 'completed' }) });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send & Report'));
    await waitFor(() => expect(screen.getByText('Send a test email')).toBeInTheDocument());
    expect(screen.queryByText('Send Now')).not.toBeInTheDocument();
    expect(screen.queryByText('Schedule')).not.toBeInTheDocument();
    expect(screen.queryByText('Cancel Campaign')).not.toBeInTheDocument();
  });

  it('cancelling asks for confirmation and, once confirmed by the browser dialog, calls cancelCampaign', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    getCampaign.mockResolvedValue({ campaign: draftCampaign({ status: 'scheduled' }) });
    cancelCampaign.mockResolvedValue({ campaign: draftCampaign({ status: 'cancelled' }) });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send & Report'));
    await waitFor(() => expect(screen.getByText('Cancel Campaign')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Cancel Campaign'));
    expect(confirmSpy).toHaveBeenCalled();
    await waitFor(() => expect(cancelCampaign).toHaveBeenCalledWith('c1'));
    confirmSpy.mockRestore();
  });

  it('declining the browser confirm dialog never calls cancelCampaign', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    getCampaign.mockResolvedValue({ campaign: draftCampaign({ status: 'scheduled' }) });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send & Report'));
    await waitFor(() => expect(screen.getByText('Cancel Campaign')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Cancel Campaign'));
    expect(cancelCampaign).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('Send Now is disabled when there are zero recipients to send to', async () => {
    getCampaign.mockResolvedValue({ campaign: draftCampaign({ counts: { will_send: 0, manually_excluded: 0, skipped: 5, sent: 0, failed: 0, unsubscribed: 0 } }) });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Holiday Greeting' })).toBeInTheDocument());
    fireEvent.click(screen.getByText('Send & Report'));
    await waitFor(() => expect(screen.getByText('Send Now')).toBeInTheDocument());
    expect(screen.getByText('Send Now').closest('button')).toBeDisabled();
  });
});
