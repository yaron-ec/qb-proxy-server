/**
 * copyToClipboard — the ONE clipboard-write implementation every "Copy"
 * button in the CRM should use (phone, email, name, address, ...), so the
 * handling of a missing or failing Clipboard API only has to be gotten
 * right in one place.
 *
 * Root cause of the production bug this fixes (Contact section's phone
 * copy icon doing nothing): the prior code called
 * `navigator.clipboard?.writeText(value).then(...)` with no `.catch()`.
 * That silently does nothing in two real situations:
 *   - `navigator.clipboard` can be entirely absent (older/restricted
 *     mobile browsers, a non-secure context) — the `?.` short-circuits to
 *     `undefined`, and calling `.then()` on `undefined` throws a
 *     synchronous, uncaught TypeError with no visible effect.
 *   - even when the API exists, `writeText()` can reject (most commonly
 *     "Document is not focused" — a real, reproducible Chrome restriction
 *     when a click fires while the window/tab doesn't have focus) with no
 *     `.catch()` to handle it, so the rejection is simply swallowed.
 *
 * This function always resolves (copy succeeded) or rejects with a real
 * Error (copy genuinely failed), so a caller can show an explicit
 * success/error state instead of nothing happening — and it never
 * silently gives up: when the modern API is missing or rejects, it falls
 * back to the legacy `document.execCommand('copy')` path via a hidden,
 * off-screen textarea, which works in every browser this CRM needs to
 * support (desktop and mobile).
 */
export async function copyToClipboard(text) {
  const str = text == null ? '' : String(text);
  if (!str) throw new Error('Nothing to copy');

  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch (_e) {
      // Fall through to the legacy path below rather than giving up —
      // this is exactly the "document not focused"/permissions-denied
      // case that previously failed silently.
    }
  }

  if (legacyCopy(str)) return true;
  throw new Error('Clipboard copy is not supported in this browser');
}

function legacyCopy(str) {
  if (typeof document === 'undefined' || !document.body) return false;
  const textarea = document.createElement('textarea');
  textarea.value = str;
  textarea.setAttribute('readonly', '');
  // Off-screen but still focusable/selectable — execCommand('copy')
  // requires a real selection, which requires the element to actually be
  // in the layout (display:none/visibility:hidden would break selection).
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  document.body.appendChild(textarea);
  const selection = typeof document.getSelection === 'function' ? document.getSelection() : null;
  const originalRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange(0, str.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (_e) {
    ok = false;
  }
  document.body.removeChild(textarea);
  if (selection && originalRange) {
    selection.removeAllRanges();
    selection.addRange(originalRange);
  }
  return ok;
}
