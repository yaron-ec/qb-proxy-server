/**
 * ManualCopyDialog — the last-resort fallback for a copy button whose
 * automatic attempt (modern Clipboard API, then the legacy
 * execCommand('copy') path — see lib/clipboard.js) genuinely failed.
 *
 * This happens for real, non-buggy reasons on some mobile environments
 * (the installed PWA/webview denying clipboard-write permission, a browser
 * with neither mechanism available) that no amount of client-side retrying
 * can paper over. Rather than leaving the user with nothing (or a bare
 * error toast with no way to actually get the value), this shows the
 * complete, untruncated value in a real text field, pre-selected the
 * moment it opens, so a simple tap-and-hold / long-press uses the device's
 * own native "Copy" affordance — something every mobile OS supports
 * regardless of what the page's own JavaScript can do.
 *
 * "Try Copy Again" re-attempts the same copyToClipboard path from inside
 * this dialog's own fresh user gesture — worth offering since a transient
 * failure (e.g. Chrome's "Document is not focused" rejection) can
 * genuinely succeed on a second, differently-focused attempt even when
 * nothing else about the environment has changed.
 */
import { useEffect, useRef, useState } from 'react';
import { X, Copy, Check } from 'lucide-react';
import { copyToClipboard } from '@/lib/clipboard';

export default function ManualCopyDialog({ label, value, onClose }) {
  const inputRef = useRef(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
    try { el.setSelectionRange(0, String(value ?? '').length); } catch (_e) { /* not all input types support this */ }
  }, [value]);

  const tryCopyAgain = async (e) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      await copyToClipboard(value);
      setCopied(true);
      setTimeout(onClose, 900);
    } catch (_e) {
      // Still failed — leave the dialog open with the value re-selected so
      // the manual long-press path stays the available option.
      inputRef.current?.select();
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-[100] p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Copy ${label}`}
    >
      <div className="bg-white rounded-xl shadow-xl w-full max-w-sm p-5" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-bold text-slate-800">Copy {label}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600">
            <X className="w-4 h-4" />
          </button>
        </div>
        <p className="text-xs text-slate-500 mb-2">
          Automatic copying isn&rsquo;t available right now. Tap the box below, then use your device&rsquo;s Select All / Copy.
        </p>
        <input
          ref={inputRef}
          readOnly
          value={value ?? ''}
          onFocus={(e) => e.target.select()}
          className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm font-mono text-slate-800 bg-slate-50"
        />
        <button
          type="button"
          onClick={tryCopyAgain}
          className="mt-3 w-full flex items-center justify-center gap-2 px-3 py-2 bg-amber-600 text-white rounded-lg text-sm font-semibold hover:bg-amber-700 transition-colors"
        >
          {copied ? <><Check className="w-4 h-4" /> Copied!</> : <><Copy className="w-4 h-4" /> Try Copy Again</>}
        </button>
      </div>
    </div>
  );
}
