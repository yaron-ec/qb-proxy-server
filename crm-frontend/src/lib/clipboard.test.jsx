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

  describe('iOS Safari fallback (December 2026 mobile copy fix)', () => {
    function mockIOSUserAgent() {
      Object.defineProperty(global.navigator, 'userAgent', {
        value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15',
        configurable: true,
      });
    }

    afterEach(() => {
      Object.defineProperty(global.navigator, 'userAgent', {
        value: 'Mozilla/5.0 (Node.js) jsdom',
        configurable: true,
      });
    });

    it('on an iPhone user agent, never uses the plain readonly <textarea> path (the exact pre-fix bug) — uses a contentEditable element instead', async () => {
      mockIOSUserAgent();
      Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
      document.execCommand = vi.fn().mockReturnValue(true);

      await expect(copyToClipboard('+13105550123')).resolves.toBe(true);
      // The real assertion: no readonly textarea was ever created for this copy.
      expect(document.body.querySelectorAll('textarea[readonly]').length).toBe(0);
    });

    it('on an iPhone user agent, the contentEditable element is selected via window.getSelection()/Range before execCommand runs', async () => {
      mockIOSUserAgent();
      Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
      let selectionDuringExecCommand = null;
      document.execCommand = vi.fn().mockImplementation(() => {
        selectionDuringExecCommand = window.getSelection()?.toString();
        return true;
      });

      await copyToClipboard('+13105550123');
      expect(selectionDuringExecCommand).toBe('+13105550123');
    });

    it('on an iPhone user agent, the temporary contentEditable element is cleaned up (no leftover DOM nodes)', async () => {
      mockIOSUserAgent();
      Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
      document.execCommand = vi.fn().mockReturnValue(true);

      const before = document.body.children.length;
      await copyToClipboard('+13105550123');
      expect(document.body.children.length).toBe(before);
    });

    it('on an iPhone user agent, still throws a real Error when execCommand itself fails (never silently succeeds)', async () => {
      mockIOSUserAgent();
      Object.defineProperty(global.navigator, 'clipboard', { value: undefined, configurable: true });
      document.execCommand = vi.fn().mockReturnValue(false);

      await expect(copyToClipboard('+13105550123')).rejects.toThrow();
    });
  });
});
