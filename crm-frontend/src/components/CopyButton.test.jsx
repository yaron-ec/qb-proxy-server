/**
 * CopyButton.test.jsx — the shared copy-button component extracted during
 * the December 2026 mobile phone-number copy fix. Covers the behavior
 * every call site (ContactInfoEditor.jsx's phone/email/address copy icons,
 * LeadDetailModern.jsx's name/email/owner/job-type/budget/source copy
 * icons) now inherits from one place: success-only confirmation, and the
 * ManualCopyDialog fallback when every automatic path fails.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render as rtlRender, screen, fireEvent, waitFor } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import CopyButton from './CopyButton';

function render(ui) {
  return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

const toastSpy = vi.fn();
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: toastSpy }) }));

beforeEach(() => {
  toastSpy.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete global.navigator.clipboard;
});

describe('CopyButton', () => {
  it('renders nothing when value is empty/null', () => {
    const { container } = render(<CopyButton value="" label="Phone" />);
    expect(container.firstChild).toBeNull();
  });

  it('on success, copies the value and shows a success toast only after the copy actually resolves', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(<CopyButton value="+13105550123" label="Phone" />);
    expect(toastSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Copy Phone/i }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('+13105550123'));
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'Phone copied' })));
  });

  it('never shows a success toast before the copy resolves (success is gated on actual completion)', async () => {
    let resolveWrite;
    const writeText = vi.fn(() => new Promise((res) => { resolveWrite = res; }));
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(<CopyButton value="+13105550123" label="Phone" />);
    fireEvent.click(screen.getByRole('button', { name: /Copy Phone/i }));
    expect(toastSpy).not.toHaveBeenCalled();

    resolveWrite();
    await waitFor(() => expect(toastSpy).toHaveBeenCalled());
  });

  it('when every automatic copy path fails, opens ManualCopyDialog with the complete value instead of a dead-end error', async () => {
    Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = vi.fn().mockReturnValue(false);

    render(<CopyButton value="+13105550123" label="Phone" />);
    fireEvent.click(screen.getByRole('button', { name: /Copy Phone/i }));

    await waitFor(() => expect(screen.getByRole('dialog', { name: /Copy Phone/i })).toBeInTheDocument());
    expect(screen.getByDisplayValue('+13105550123')).toBeInTheDocument();
    expect(toastSpy).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Phone copied' }));
  });

  it('the manual dialog\'s "Try Copy Again" can still succeed and closes the dialog', async () => {
    Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = vi.fn().mockReturnValue(false);

    render(<CopyButton value="+13105550123" label="Phone" />);
    fireEvent.click(screen.getByRole('button', { name: /Copy Phone/i }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());

    // Simulate the environment now allowing the copy (e.g. a focus-related
    // rejection resolving itself inside the dialog's own fresh gesture).
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });

    fireEvent.click(screen.getByRole('button', { name: /Try Copy Again/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('+13105550123'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('clicking the copy button never bubbles up to a parent click handler', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });
    const parentClick = vi.fn();

    render(
      <div onClick={parentClick}>
        <CopyButton value="+13105550123" label="Phone" />
      </div>
    );
    fireEvent.click(screen.getByRole('button', { name: /Copy Phone/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('accepts a custom className for callers that need their own button styling', () => {
    render(<CopyButton value="+13105550123" label="Phone" className="my-custom-class" />);
    expect(screen.getByRole('button', { name: /Copy Phone/i }).className).toBe('my-custom-class');
  });
});
