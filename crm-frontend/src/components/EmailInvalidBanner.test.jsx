/**
 * EmailInvalidBanner.test.jsx — Lead Detail warning for the universal
 * email hard-bounce suppression (lib/emailSuppression.js, December 2026).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import EmailInvalidBanner from './EmailInvalidBanner';

const resolveLeadEmailSuppression = vi.fn();
vi.mock('@/api/railway/emailHardBounces', () => ({
  resolveLeadEmailSuppression: (...args) => resolveLeadEmailSuppression(...args),
}));

beforeEach(() => {
  resolveLeadEmailSuppression.mockReset();
});

const validLead = { id: 'lead-1', email: 'bad@example.com', email_invalid: false };
const invalidLead = {
  id: 'lead-1', email: 'bad@example.com', email_invalid: true,
  email_invalid_reason: 'address_not_found', email_invalid_detail: '550 5.1.1',
  email_invalid_at: '2026-12-14T17:00:00Z',
};

describe('EmailInvalidBanner', () => {
  it('renders nothing when the lead\'s email is not flagged invalid', () => {
    const { container } = render(<EmailInvalidBanner lead={validLead} currentUser={{ role: 'admin' }} />);
    expect(container.firstChild).toBeNull();
  });

  it('shows the warning and reason for an invalid/hard-bounced email', () => {
    render(<EmailInvalidBanner lead={invalidLead} currentUser={{ role: 'admin' }} />);
    expect(screen.getByText(/Invalid Email \/ Hard Bounce/i)).toBeInTheDocument();
    expect(screen.getByText(/Address not found/i)).toBeInTheDocument();
  });

  it('admin sees a "Resume Email Delivery" action; non-admin does not', () => {
    const { unmount } = render(<EmailInvalidBanner lead={invalidLead} currentUser={{ role: 'admin' }} />);
    expect(screen.getByText('Resume Email Delivery')).toBeInTheDocument();
    unmount();

    render(<EmailInvalidBanner lead={invalidLead} currentUser={{ role: 'sales_rep' }} />);
    expect(screen.queryByText('Resume Email Delivery')).not.toBeInTheDocument();
    expect(screen.getByText(/administrator must correct/i)).toBeInTheDocument();
  });

  it('clicking Resume calls the resolve API and clears the flag via onLeadUpdate', async () => {
    resolveLeadEmailSuppression.mockResolvedValue({ ok: true });
    const onLeadUpdate = vi.fn();
    render(<EmailInvalidBanner lead={invalidLead} currentUser={{ role: 'admin' }} onLeadUpdate={onLeadUpdate} />);

    fireEvent.click(screen.getByText('Resume Email Delivery'));

    await waitFor(() => expect(resolveLeadEmailSuppression).toHaveBeenCalledWith('lead-1'));
    await waitFor(() => expect(onLeadUpdate).toHaveBeenCalledWith(expect.objectContaining({ email_invalid: false })));
  });

  it('shows an error message when the resolve API call fails, without crashing', async () => {
    resolveLeadEmailSuppression.mockRejectedValue({ data: { message: 'This address is not currently suppressed.' } });
    render(<EmailInvalidBanner lead={invalidLead} currentUser={{ role: 'admin' }} />);

    fireEvent.click(screen.getByText('Resume Email Delivery'));

    await waitFor(() => expect(screen.getByText('This address is not currently suppressed.')).toBeInTheDocument());
  });
});
