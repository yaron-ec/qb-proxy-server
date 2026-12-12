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
 * back to the legacy `document.execCommand('copy')` path.
 *
 * December 2026 mobile fix: the legacy fallback's original implementation
 * (a `readonly` `<textarea>` selected via `.select()`/`.setSelectionRange()`)
 * is a real, well-documented iOS Safari bug — WebKit's `execCommand('copy')`
 * only honors the window `Selection` applied to an editable, in-layout
 * element; a `readonly` textarea's own internal selection is invisible to
 * it, so the call silently copies nothing on iPhone/iPad (desktop
 * Chrome/Firefox/Edge and Android Chrome, which this was previously tested
 * against, don't have this restriction — which is exactly why "it works on
 * desktop" but not on a real iPhone). `legacyCopyIOS` below is the
 * documented, iOS-compatible technique: a `contentEditable` element with an
 * explicit `Range`/`window.getSelection()` selection instead of the
 * textarea APIs. Every call site that renders a copy button for a value a
 * user might want on their phone (the phone number included) goes through
 * this one function, so this fix applies everywhere at once.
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

function isIOS() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const platform = navigator.platform || '';
  // iPadOS 13+ reports as "MacIntel" with touch support — the standard,
  // documented way to still detect it as iOS for exactly this class of fix.
  return /iPhone|iPad|iPod/.test(ua) || /iPhone|iPad|iPod/.test(platform)
    || (platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function legacyCopy(str) {
  if (typeof document === 'undefined' || !document.body) return false;
  return isIOS() ? legacyCopyIOS(str) : legacyCopyDefault(str);
}

function legacyCopyDefault(str) {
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

// iOS Safari's execCommand('copy') ignores a <textarea>'s own internal
// selection entirely — it only ever copies whatever the window's real
// Selection object currently spans. A contentEditable element placed into
// an explicit Range/Selection is the documented workaround.
function legacyCopyIOS(str) {
  const el = document.createElement('span');
  el.textContent = str;
  el.contentEditable = 'true';
  el.style.position = 'fixed';
  el.style.top = '0';
  el.style.left = '-9999px';
  el.style.whiteSpace = 'pre';
  // readonly-equivalent for a contentEditable element: block the OS virtual
  // keyboard from appearing (we only ever want a selection here, not input).
  el.setAttribute('inputmode', 'none');
  document.body.appendChild(el);

  const selection = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
  const originalRanges = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i++) originalRanges.push(selection.getRangeAt(i));
  }

  const range = document.createRange();
  range.selectNodeContents(el);
  if (selection) {
    selection.removeAllRanges();
    selection.addRange(range);
  }
  el.focus();

  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (_e) {
    ok = false;
  }

  document.body.removeChild(el);
  if (selection) {
    selection.removeAllRanges();
    originalRanges.forEach((r) => selection.addRange(r));
  }
  return ok;
}
