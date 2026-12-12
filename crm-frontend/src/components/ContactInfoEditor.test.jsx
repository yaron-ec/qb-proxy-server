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
 * ContactInfoEditor.test.jsx — regression coverage for two related
 * production bugs on the Contact section's phone/email copy icons.
 *
 * Desktop bug (fixed, earlier pass): `navigator.clipboard?.writeText(value)
 * .then(...)` had no `.catch()`, so a missing Clipboard API or a rejected
 * writeText() (e.g. "Document is not focused") failed completely silently.
 * Fixed via the shared lib/clipboard.js#copyToClipboard helper (modern API
 * + legacy execCommand fallback).
 *
 * Mobile bug (fixed, December 2026): copying still silently did nothing on
 * a real iPhone even after the desktop fix — the legacy fallback's
 * readonly-textarea approach doesn't work on iOS Safari's execCommand at
 * all (see lib/clipboard.js#legacyCopyIOS). This file now renders the
 * shared src/components/CopyButton.jsx (not a locally-duplicated CopyBtn),
 * which also adds ManualCopyDialog as a last-resort, usable fallback when
 * copying genuinely fails on every path.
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

  it('shows the manual-copy fallback dialog with the complete value when automatic copying fails entirely, rather than doing nothing', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Document is not focused'));
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });
    // No document.execCommand fallback available in this test either —
    // proves BOTH copy paths failing still surfaces a real, usable fallback
    // rather than a dead-end error with no way to actually get the value
    // (December 2026 mobile copy fix — see CopyButton.jsx/ManualCopyDialog.jsx).
    const originalExecCommand = document.execCommand;
    document.execCommand = vi.fn().mockReturnValue(false);

    render(<ContactInfoEditor lead={lead} onLeadUpdate={() => {}} />);
    fireEvent.click(getPhoneCopyButton());

    await waitFor(() => expect(screen.getByRole('dialog', { name: /Copy Phone/i })).toBeInTheDocument());
    // The dialog shows the real, complete, formatted phone number — never
    // a silent error with no way to retrieve the value.
    expect(screen.getByDisplayValue('+1 (310) 555-0123')).toBeInTheDocument();
    // No bare destructive toast is shown for this case — the dialog is the
    // explicit, usable response to the failure.
    expect(toastSpy).not.toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive' }));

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

  it('shows the manual-copy fallback dialog with the complete email when automatic copying fails entirely', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('nope'));
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });
    document.execCommand = vi.fn().mockReturnValue(false);

    render(<ContactInfoEditor lead={lead} onLeadUpdate={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /Copy Email/i }));

    await waitFor(() => expect(screen.getByRole('dialog', { name: /Copy Email/i })).toBeInTheDocument());
    expect(screen.getByDisplayValue('jane@example.com')).toBeInTheDocument();
  });
});
