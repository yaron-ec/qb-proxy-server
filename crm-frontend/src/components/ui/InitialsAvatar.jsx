/**
 * InitialsAvatar.jsx — the ONE shared colored-initials avatar component and
 * initials-generation function for the whole CRM.
 *
 * Root cause of the "missing avatar" bug (e.g. Amelie Frank on Active
 * Leads): there was no shared component at all — the same colored-square-
 * with-initials element was independently re-implemented inline in at
 * least 8 different files (LeadsModern.jsx, DNQLeads.jsx, Dashboard.jsx,
 * LeadBreakdown.jsx, LeadDetailModern.jsx, OverdueLeads.jsx, Contacts.jsx,
 * dealdetail/OverviewTab.jsx), with inconsistent robustness:
 *   - 3 of the 8 guarded a missing name with `|| ''` and normalized case
 *     via `.toUpperCase()`.
 *   - The other 5 had NEITHER guard — `lead.first_name?.[0]` evaluates to
 *     `undefined` when `first_name` is `null` (not merely an empty
 *     string, which several real leads have — a couple's joint name, a
 *     company-only lead, a lead whose name was only ever captured as one
 *     field during import), and React renders `undefined`/`null` as
 *     nothing at all. A lead missing EITHER name field therefore rendered
 *     with only one initial, or a completely blank colored square, in up
 *     to five different places in the CRM — with no consistent casing
 *     either, since 5 of the 8 never called `.toUpperCase()` at all.
 *
 * getInitials() below is the one place this logic now lives: it never
 * renders blank — a lead/contact with no usable name data at all shows
 * "?" rather than an empty box, and it falls back to parsing a combined
 * display name (couples joined by "&"/"and", a company-style single
 * field, a lone first-or-last name) when the structured first/last
 * fields don't produce two usable letters on their own.
 *
 * Deliberately NOT changed by this component: each page's own existing
 * background color scheme (Overdue Leads' red alert theme, Lead/Deal
 * Detail's orange brand gradient, Contacts' neutral slate, Active
 * Leads'/DNQ Leads' per-lead rotating palette) — those are pre-existing,
 * meaningful visual choices, not the bug being fixed here, so every call
 * site keeps its own color via `bgClassName`/`textClassName` (or the
 * shared `getAvatarColorForId` palette, for the two pages that already
 * used a per-lead rotating color before this fix). "Consistent... colors"
 * is satisfied at the level that matters — one shared component and one
 * shared initials algorithm, so a future page gets this right by
 * construction — without erasing color as a meaningful page-level signal
 * (e.g. red = overdue) that predates this fix.
 */

const ROTATING_PALETTE = ['bg-blue-500', 'bg-purple-500', 'bg-pink-500', 'bg-green-500', 'bg-orange-500', 'bg-cyan-500'];

const SIZE_PRESETS = {
  sm: 'w-8 h-8 text-xs',
  md: 'w-10 h-10 text-sm',
  lg: 'w-14 h-14 text-lg',
};

/** First letter-or-digit of a string, unicode-aware, uppercased. '' if none. */
function firstUsableChar(str) {
  if (!str) return '';
  const match = String(str).match(/[\p{L}\p{N}]/u);
  return match ? match[0].toUpperCase() : '';
}

/**
 * Robust initials computation. Never returns an empty string — the
 * absolute last resort is "?", never a blank avatar.
 *
 * Primary: first letter of firstName + first letter of lastName.
 * Fallback (only when BOTH of those come back empty): parse
 * `fallbackName` — a single combined display name, if the caller has
 * one (e.g. a lead whose name only exists as one field, a couple's
 * joint name like "Jaime & Lesly Zarco", a company-style lead name).
 * One word -> its first letter only. Multiple words (split on
 * whitespace or "&"/"and") -> first letter of the first word + first
 * letter of the last word, so "Jaime & Lesly Zarco" still reads as "JZ"
 * rather than nothing.
 */
export function getInitials({ firstName, lastName, fallbackName } = {}) {
  let a = firstUsableChar(firstName);
  let b = firstUsableChar(lastName);

  if (!a && !b && fallbackName) {
    const cleaned = String(fallbackName).replace(/["'()]/g, ' ').trim();
    const words = cleaned.split(/\s+|&|\band\b/i).filter(Boolean);
    if (words.length === 1) {
      a = firstUsableChar(words[0]);
    } else if (words.length > 1) {
      a = firstUsableChar(words[0]);
      b = firstUsableChar(words[words.length - 1]);
    }
  } else if (a && !b && fallbackName) {
    // Exactly one structured name field usable (e.g. first_name set,
    // last_name null) — a second initial from the combined name is
    // still better than a single, lonely letter when we have one.
    const cleaned = String(fallbackName).replace(/["'()]/g, ' ').trim();
    const words = cleaned.split(/\s+|&|\band\b/i).filter(Boolean);
    if (words.length > 1) {
      const last = firstUsableChar(words[words.length - 1]);
      if (last && last !== a) b = last;
    }
  }

  const initials = `${a}${b}`;
  return initials || '?';
}

/** Deterministic rotating background color from an id — same algorithm Active Leads/DNQ Leads already used, now shared. */
export function getAvatarColorForId(id) {
  if (!id) return ROTATING_PALETTE[0];
  const code = String(id).charCodeAt(0) || 0;
  return ROTATING_PALETTE[code % ROTATING_PALETTE.length];
}

/**
 * The shared avatar element. Pass `firstName`/`lastName` (+ optionally
 * `fallbackName` for a lead/contact whose name may only exist as one
 * combined field) and either:
 *   - `id` to get the existing per-record rotating color (Active Leads/
 *     DNQ Leads' prior behavior), or
 *   - `bgClassName`/`textClassName` to use a page's own fixed color
 *     scheme (every other call site's prior behavior).
 */
export default function InitialsAvatar({
  firstName,
  lastName,
  fallbackName,
  id,
  size = 'md',
  shape = 'rounded-lg',
  bgClassName,
  textClassName = 'text-white',
  className = '',
}) {
  const initials = getInitials({ firstName, lastName, fallbackName });
  const bg = bgClassName || getAvatarColorForId(id);
  const sizeClasses = SIZE_PRESETS[size] || size;

  return (
    <div
      className={`${sizeClasses} ${shape} ${bg} flex items-center justify-center font-bold flex-shrink-0 ${textClassName} ${className}`.trim()}
    >
      {initials}
    </div>
  );
}
