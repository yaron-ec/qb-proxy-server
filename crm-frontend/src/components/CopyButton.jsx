/**
 * CopyButton — the ONE "Copy" icon-button implementation every CRM surface
 * (phone, email, name, address, ...) should use, extracted from two
 * previously independent, near-identical copies
 * (ContactInfoEditor.jsx#CopyBtn, LeadDetailModern.jsx#CopyButton) so a fix
 * only has to be made once.
 *
 * December 2026 mobile copy fix: copying a phone number worked on desktop
 * but silently did nothing on a real iPhone. Root cause and fix live in
 * lib/clipboard.js#copyToClipboard (the legacy execCommand fallback's
 * readonly-textarea approach doesn't work on iOS Safari at all). This
 * component is the other half of that fix: when copyToClipboard rejects —
 * meaning BOTH the modern Clipboard API and the legacy fallback genuinely
 * failed, a real possibility in some locked-down mobile/PWA environments —
 * it never just shows an error and leaves the user stuck. It opens
 * ManualCopyDialog with the complete, untruncated value pre-selected, so a
 * simple long-press still lets the user copy it via the device's own native
 * affordance. A success toast is shown ONLY once copyToClipboard has
 * actually resolved — never merely because the button was tapped.
 *
 * The click handler calls copyToClipboard as the very first awaited
 * expression, directly from the DOM event — no earlier `await` separates
 * the user's tap from the actual clipboard call, which keeps the "this
 * call is in direct response to a user gesture" context every platform's
 * Clipboard API permission check relies on.
 */
import { useState } from 'react';
import { Copy, Check } from 'lucide-react';
import { copyToClipboard } from '@/lib/clipboard';
import { useToast } from '@/components/ui/use-toast';
import Tip from '@/components/ui/Tip';
import ManualCopyDialog from '@/components/ManualCopyDialog';

const DEFAULT_CLASS = 'btn-compact flex items-center justify-center w-6 h-6 rounded text-slate-300 hover:text-amber-500 hover:bg-amber-50 transition-colors flex-shrink-0';

export default function CopyButton({ value, label, className, tipSide = 'top' }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  const [showManualCopy, setShowManualCopy] = useState(false);

  if (!value) return null;

  const handleCopy = async (e) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      await copyToClipboard(value);
      setCopied(true);
      toast({ title: `${label || 'Value'} copied`, duration: 1500 });
      setTimeout(() => setCopied(false), 1200);
    } catch (_err) {
      // Never leave the user with nothing — offer the manual, native-copy
      // fallback rather than only a dead-end error toast.
      setShowManualCopy(true);
    }
  };

  return (
    <>
      <Tip label={copied ? 'Copied!' : `Copy ${label || ''}`.trim()} side={tipSide}>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={`Copy ${label || ''}`.trim()}
          className={className || DEFAULT_CLASS}
        >
          {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
        </button>
      </Tip>
      {showManualCopy && (
        <ManualCopyDialog label={label || 'value'} value={value} onClose={() => setShowManualCopy(false)} />
      )}
    </>
  );
}
