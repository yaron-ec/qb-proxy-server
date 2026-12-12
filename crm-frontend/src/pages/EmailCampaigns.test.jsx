/**
 * EmailCampaigns.test.jsx — the Email Campaigns oversight/list page.
 * Campaign-manager-only (currentUser?.is_campaign_manager), same
 * client-side-gate convention as PlatformCompanies.jsx/EstimateFollowUps.jsx.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import EmailCampaigns from './EmailCampaigns';

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

let mockUser = { role: 'admin', email: 'yaron@ecconstructiongroup.com', is_campaign_manager: true };
vi.mock('@/lib/AuthContext', () => ({ useAuth: () => ({ user: mockUser }) }));

const toastFn = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: toastFn }) }));

const listCampaigns = vi.fn();
const listTemplates = vi.fn();
const createCampaign = vi.fn();
const duplicateCampaign = vi.fn();
const deleteCampaign = vi.fn();
vi.mock('@/api/railway/emailCampaigns', () => ({
  listCampaigns: (...a) => listCampaigns(...a),
  listTemplates: (...a) => listTemplates(...a),
  createCampaign: (...a) => createCampaign(...a),
  duplicateCampaign: (...a) => duplicateCampaign(...a),
  deleteCampaign: (...a) => deleteCampaign(...a),
}));

function renderPage() {
  return render(<MemoryRouter><EmailCampaigns /></MemoryRouter>);
}

beforeEach(() => {
  mockUser = { role: 'admin', email: 'yaron@ecconstructiongroup.com', is_campaign_manager: true };
  mockNavigate.mockReset();
  toastFn.mockReset();
  listCampaigns.mockReset();
  listTemplates.mockReset();
  createCampaign.mockReset();
  duplicateCampaign.mockReset();
  deleteCampaign.mockReset();
  listCampaigns.mockResolvedValue({ campaigns: [] });
  listTemplates.mockResolvedValue({ templates: [] });
});

describe('EmailCampaigns page — access gating', () => {
  it('a non-campaign-manager admin is blocked with an explanatory message, and no API is ever called', async () => {
    mockUser = { role: 'admin', email: 'some.other.admin@example.com', is_campaign_manager: false };
    renderPage();
    await waitFor(() => expect(screen.getByText(/available to designated campaign managers only/)).toBeInTheDocument());
    expect(listCampaigns).not.toHaveBeenCalled();
    expect(listTemplates).not.toHaveBeenCalled();
  });

  it('a campaign manager (Yaron) sees the page and the campaign list loads', async () => {
    renderPage();
    await waitFor(() => expect(listCampaigns).toHaveBeenCalled());
    expect(screen.getByRole('heading', { name: 'Email Campaigns' })).toBeInTheDocument();
    expect(screen.queryByText(/available to designated campaign managers only/)).not.toBeInTheDocument();
  });

  it('Michelle (the other configured campaign manager) is also allowed in', async () => {
    mockUser = { role: 'admin', email: 'michelle@ecconstructiongroup.com', is_campaign_manager: true };
    renderPage();
    await waitFor(() => expect(listCampaigns).toHaveBeenCalled());
    expect(screen.queryByText(/available to designated campaign managers only/)).not.toBeInTheDocument();
  });
});

describe('EmailCampaigns page — campaign list', () => {
  it('shows an empty state when there are no campaigns yet', async () => {
    renderPage();
    await waitFor(() => expect(listCampaigns).toHaveBeenCalled());
    expect(screen.getByText(/No campaigns yet/)).toBeInTheDocument();
  });

  it('renders each campaign\'s name, status, and recipient/sent/failed counts', async () => {
    listCampaigns.mockResolvedValue({
      campaigns: [
        { id: 'c1', name: '2026 Christmas, Hanukkah & New Year Greeting', status: 'draft', created_at: '2026-12-01T00:00:00Z', counts: { will_send: 42, sent: 0, failed: 0 } },
        { id: 'c2', name: 'Old campaign', status: 'completed', created_at: '2026-11-01T00:00:00Z', counts: { will_send: 10, sent: 9, failed: 1 } },
      ],
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('2026 Christmas, Hanukkah & New Year Greeting')).toBeInTheDocument());
    expect(screen.getByText('Draft')).toBeInTheDocument();
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('9 / 1')).toBeInTheDocument();
  });

  it('clicking a campaign row navigates to its detail page', async () => {
    listCampaigns.mockResolvedValue({ campaigns: [{ id: 'c1', name: 'Holiday', status: 'draft', created_at: '2026-12-01T00:00:00Z', counts: {} }] });
    renderPage();
    await waitFor(() => expect(screen.getByText('Holiday')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Holiday'));
    expect(mockNavigate).toHaveBeenCalledWith('/email-campaigns/c1');
  });

  it('only a draft campaign shows a Delete control', async () => {
    listCampaigns.mockResolvedValue({
      campaigns: [
        { id: 'c1', name: 'Draft one', status: 'draft', created_at: '2026-12-01T00:00:00Z', counts: {} },
        { id: 'c2', name: 'Sent one', status: 'completed', created_at: '2026-12-01T00:00:00Z', counts: {} },
      ],
    });
    renderPage();
    await waitFor(() => expect(screen.getByText('Draft one')).toBeInTheDocument());
    expect(screen.getAllByTitle('Delete').length).toBe(1);
    expect(screen.getAllByTitle('Duplicate').length).toBe(2);
  });

  it('duplicating a campaign navigates to the new copy\'s detail page', async () => {
    listCampaigns.mockResolvedValue({ campaigns: [{ id: 'c1', name: 'Holiday', status: 'draft', created_at: '2026-12-01T00:00:00Z', counts: {} }] });
    duplicateCampaign.mockResolvedValue({ campaign: { id: 'c2' } });
    renderPage();
    await waitFor(() => expect(screen.getByText('Holiday')).toBeInTheDocument());
    fireEvent.click(screen.getByTitle('Duplicate'));
    await waitFor(() => expect(duplicateCampaign).toHaveBeenCalledWith('c1', {}));
    expect(mockNavigate).toHaveBeenCalledWith('/email-campaigns/c2');
  });
});

describe('EmailCampaigns page — new campaign flow', () => {
  it('creating a blank campaign defaults the recipient filter to sold_customers, per the "default to existing/former customers" requirement', async () => {
    createCampaign.mockResolvedValue({ campaign: { id: 'new-1' } });
    renderPage();
    await waitFor(() => expect(listCampaigns).toHaveBeenCalled());
    fireEvent.click(screen.getByText('New Campaign'));
    fireEvent.change(screen.getByPlaceholderText(/2026 Holiday Greeting/), { target: { value: 'My New Campaign' } });
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(createCampaign).toHaveBeenCalled());
    const callArgs = createCampaign.mock.calls[0][0];
    expect(callArgs.name).toBe('My New Campaign');
    expect(callArgs.recipientFilter).toEqual({ mode: 'filter', scope: 'sold_customers' });
    expect(mockNavigate).toHaveBeenCalledWith('/email-campaigns/new-1');
  });

  it('creating from a template seeds subject/body/preheader from that template', async () => {
    listTemplates.mockResolvedValue({
      templates: [{ id: 'tpl-1', name: 'Holiday Greeting', subject: 'Happy Holidays from Our Family to Yours | EC Construction Group', body_html: '<p>Hi {{first_name}}</p>', body_text: 'Hi {{first_name}}', preheader: 'Season\'s greetings' }],
    });
    createCampaign.mockResolvedValue({ campaign: { id: 'new-2' } });
    renderPage();
    await waitFor(() => expect(listTemplates).toHaveBeenCalled());
    fireEvent.click(screen.getByText('New Campaign'));
    fireEvent.change(screen.getByPlaceholderText(/2026 Holiday Greeting/), { target: { value: 'From template' } });
    fireEvent.change(screen.getByDisplayValue('Blank campaign'), { target: { value: 'tpl-1' } });
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(createCampaign).toHaveBeenCalled());
    const callArgs = createCampaign.mock.calls[0][0];
    expect(callArgs.subject).toBe('Happy Holidays from Our Family to Yours | EC Construction Group');
    expect(callArgs.sourceTemplateId).toBe('tpl-1');
  });

  it('the Create button stays disabled until a name is typed', async () => {
    renderPage();
    await waitFor(() => expect(listCampaigns).toHaveBeenCalled());
    fireEvent.click(screen.getByText('New Campaign'));
    expect(screen.getByText('Create')).toBeDisabled();
  });
});
