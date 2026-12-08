import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render as rtlRender, screen, fireEvent, waitFor } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import ContactInfoEditor from './ContactInfoEditor';

// Tip (used by every CopyBtn) requires a TooltipProvider ancestor —
// matches the existing convention in Layout.branding.test.jsx.
function render(ui) {
  return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

/**
 * ContactInfoEditor.test.jsx — regression coverage for the December 2026
 * production bug: clicking the Contact section's phone copy icon did
 * nothing at all (no copy, no toast, no error). Root cause:
 * `navigator.clipboard?.writeText(value).then(...)` had no `.catch()`, so
 * a missing Clipboard API or a rejected writeText() (e.g. "Document is
 * not focused") failed completely silently. Fixed via the shared
 * lib/clipboard.js#copyToClipboard helper (modern API + legacy
 * execCommand fallback), wired into this file's CopyBtn.
 */

const toastSpy = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: toastSpy }) }));

const lead = {
  id: 'lead-1',
  first_name: 'Jane',
  last_name: 'Doe',
  phone: '3105550123', // bare 10 digits — no country code in storage
  email: 'jane@example.com',
};

function getPhoneCopyButton() {
  return screen.getByRole('button', { name: /Copy Phone/i });
}

beforeEach(() => {
  toastSpy.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete global.navigator.clipboard;
});

describe('ContactInfoEditor — Phone copy button', () => {
  it('copies the COMPLETE phone number including the country code, even when the stored value has none', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(<ContactInfoEditor lead={lead} onLeadUpdate={() => {}} />);
    fireEvent.click(getPhoneCopyButton());

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedValue = writeText.mock.calls[0][0];
    expect(copiedValue).toMatch(/^\+1/);
    expect(copiedValue.replace(/\D/g, '')).toBe('13105550123');
  });

  it('shows a brief "Phone copied" confirmation after a successful copy', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(<ContactInfoEditor lead={lead} onLeadUpdate={() => {}} />);
    fireEvent.click(getPhoneCopyButton());

    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Phone copied' })));
    expect(toastSpy.mock.calls[0][0].variant).not.toBe('destructive');
  });

  it('shows a clear error message when copying fails, rather than doing nothing', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Document is not focused'));
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });
    // No document.execCommand fallback available in this test either —
    // proves BOTH copy paths failing still surfaces a real error message.
    const originalExecCommand = document.execCommand;
    document.execCommand = vi.fn().mockReturnValue(false);

    render(<ContactInfoEditor lead={lead} onLeadUpdate={() => {}} />);
    fireEvent.click(getPhoneCopyButton());

    await waitFor(() => expect(toastSpy).toHaveBeenCalled());
    const call = toastSpy.mock.calls[0][0];
    expect(call.variant).toBe('destructive');
    expect(call.title).toMatch(/couldn't copy phone/i);

    document.execCommand = originalExecCommand;
  });

  it('reproduces the exact production root cause (no navigator.clipboard at all) and still copies via the legacy fallback, with no silent failure', async () => {
    // Simulates the real-world case that was previously completely
    // unhandled: navigator.clipboard undefined (older/restricted mobile
    // browser, non-secure context).
    Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = vi.fn().mockReturnValue(true);

    render(<ContactInfoEditor lead={lead} onLeadUpdate={() => {}} />);
    fireEvent.click(getPhoneCopyButton());

    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Phone copied' })));
    expect(document.execCommand).toHaveBeenCalledWith('copy');
  });

  it('does not call a phone/edit action when the copy icon is clicked — stopPropagation prevents it bubbling to a parent action', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });
    const onLeadUpdate = vi.fn();

    render(<ContactInfoEditor lead={lead} onLeadUpdate={onLeadUpdate} />);
    // Clicking Copy must never open the "Edit" contact form.
    fireEvent.click(getPhoneCopyButton());
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /^Close edit$/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Edit$/i })).toBeInTheDocument();
    expect(onLeadUpdate).not.toHaveBeenCalled();
  });

  it('the copy button is a real <button type="button">, not a tel:/mailto: link that would dial or open another app', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(<ContactInfoEditor lead={lead} onLeadUpdate={() => {}} />);
    const btn = getPhoneCopyButton();
    expect(btn.tagName).toBe('BUTTON');
    expect(btn.getAttribute('type')).toBe('button');
    expect(btn.getAttribute('href')).toBeNull();
  });

  it('renders no Copy button at all when the lead has no phone number', () => {
    render(<ContactInfoEditor lead={{ ...lead, phone: '' }} onLeadUpdate={() => {}} />);
    expect(screen.queryByRole('button', { name: /Copy Phone/i })).not.toBeInTheDocument();
  });
});

describe('ContactInfoEditor — Email copy button (same fix applies to every CopyBtn instance)', () => {
  it('copies the email and shows a success toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(<ContactInfoEditor lead={lead} onLeadUpdate={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Copy Email/i }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('jane@example.com'));
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Email copied' }));
  });

  it('shows the clear error message when the email copy fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('nope'));
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });
    document.execCommand = vi.fn().mockReturnValue(false);

    render(<ContactInfoEditor lead={lead} onLeadUpdate={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Copy Email/i }));

    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' })));
  });
});
