import { describe, it, expect, vi, afterEach } from 'vitest';
import { copyToClipboard } from './clipboard';

describe('copyToClipboard', () => {
  afterEach(() => {
    delete global.navigator.clipboard;
    vi.restoreAllMocks();
  });

  it('uses navigator.clipboard.writeText when available and it succeeds', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });

    await expect(copyToClipboard('+13105550123')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('+13105550123');
  });

  it('falls back to document.execCommand when navigator.clipboard is entirely absent (the exact pre-fix production failure mode)', async () => {
    Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
    const execCommand = vi.fn().mockReturnValue(true);
    document.execCommand = execCommand;

    await expect(copyToClipboard('+13105550123')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
  });

  it('falls back to document.execCommand when writeText() rejects (e.g. "Document is not focused")', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('Document is not focused'));
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });
    const execCommand = vi.fn().mockReturnValue(true);
    document.execCommand = execCommand;

    await expect(copyToClipboard('+13105550123')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
  });

  it('throws a real Error (never silently resolves) when both the modern API and the legacy fallback fail', async () => {
    Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = vi.fn().mockReturnValue(false);

    await expect(copyToClipboard('+13105550123')).rejects.toThrow();
  });

  it('throws without attempting anything when given an empty/null value', async () => {
    await expect(copyToClipboard('')).rejects.toThrow('Nothing to copy');
    await expect(copyToClipboard(null)).rejects.toThrow('Nothing to copy');
    await expect(copyToClipboard(undefined)).rejects.toThrow('Nothing to copy');
  });

  it('coerces a non-string value (e.g. a number) to its string form', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });

    await copyToClipboard(12345);
    expect(writeText).toHaveBeenCalledWith('12345');
  });

  it('the legacy fallback cleans up its temporary textarea element (no leftover DOM nodes)', async () => {
    Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = vi.fn().mockReturnValue(true);

    const before = document.body.querySelectorAll('textarea').length;
    await copyToClipboard('hello world');
    const after = document.body.querySelectorAll('textarea').length;
    expect(after).toBe(before);
  });
});
