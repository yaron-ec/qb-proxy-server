/**
 * tailwindOrangeShades.test.jsx — regression guard for the real root cause
 * of the "missing avatar" production report (Amelie Frank, Active Leads,
 * December 2026).
 *
 * Root cause (confirmed by inspecting the actual production build output,
 * not guessed): tailwind.config.js's theme.extend.colors.orange used to be
 * a bare string ('#D4A017', the brand gold) — which, in a Tailwind
 * `extend`, REPLACES Tailwind's entire default `orange` shade scale rather
 * than merging into it. That silently deleted every numbered orange-NNN
 * utility class (bg-orange-500, text-orange-700, border-orange-200,
 * from-orange-500, to-orange-600, ...) from the generated CSS everywhere
 * in the app — confirmed directly: the real `npm run build:exit` output
 * contained ZERO `orange-NNN` rules before the fix.
 *
 * InitialsAvatar.jsx's ROTATING_PALETTE includes 'bg-orange-500'. Any lead
 * whose id hashes (via getAvatarColorForId's charCodeAt(0) % 6) to that
 * palette slot got an avatar box with no background color and invisible
 * (white-on-white) text — "no colored square, no initials, no question
 * mark, only empty white space," exactly as reported. Amelie Frank's lead
 * id starts with 'd' (charCodeAt(0) === 100; 100 % 6 === 4 ->
 * ROTATING_PALETTE[4] === 'bg-orange-500') — reproduced below with her
 * real id. This also silently broke every OTHER pre-existing orange-NNN
 * usage across the CRM (status badges, Deals.jsx's own solid
 * bg-orange-500 avatar, several gradient end-stops) — not merely this one
 * component, which is why the fix is in tailwind.config.js, not in
 * InitialsAvatar.jsx itself.
 *
 * Fix: restore the real default orange-50..950 scale via
 * `{ ...defaultColors.orange, DEFAULT: '#D4A017' }`, so every bare
 * `orange` (no shade suffix) call site — the brand-gold gradients this
 * override was originally added for — is completely unaffected, while
 * every numbered shade is real again.
 */
import { describe, it, expect } from 'vitest';
import resolveConfig from 'tailwindcss/resolveConfig';
import rawConfig from '../../tailwind.config.js';
import { getAvatarColorForId, getInitials } from '../components/ui/InitialsAvatar';

const resolved = resolveConfig(rawConfig);

describe('tailwind.config.js — orange color token never silently drops the default shade scale', () => {
  it('every numbered orange shade (50 through 900) resolves to a real color, not undefined', () => {
    const orange = resolved.theme.colors.orange;
    expect(typeof orange).toBe('object');
    for (const shade of ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900']) {
      expect(orange[shade], `orange.${shade} must be a real color`).toBeTruthy();
      expect(typeof orange[shade]).toBe('string');
    }
    // The real Tailwind default orange-500, not a coincidental brand-gold value.
    expect(orange['500']).toBe('#f97316');
  });

  it('the brand-gold bare "orange" token (DEFAULT) is unchanged — existing bare-orange call sites are unaffected', () => {
    expect(resolved.theme.colors.orange.DEFAULT).toBe('#D4A017');
  });

  it("the exact reported production shape: Amelie Frank's lead id hashes to the orange-500 palette slot, and that slot now resolves to a real color", () => {
    const AMELIE_LEAD_ID = 'dfc8ae97-e953-4150-9406-49238ee4b625';
    const colorClass = getAvatarColorForId(AMELIE_LEAD_ID);
    expect(colorClass).toBe('bg-orange-500');
    // The class the component would render resolves to a real background
    // color in the live config — this is what the earlier, broken config
    // could not satisfy (orange-500 was undefined there).
    expect(resolved.theme.colors.orange['500']).toBeTruthy();
    // Her name data itself was always correct — confirming (again) this
    // was never a data or getInitials() bug.
    expect(getInitials({ firstName: 'Amelie', lastName: 'Frank' })).toBe('AF');
  });

  it('every class in InitialsAvatar\'s ROTATING_PALETTE resolves to a real Tailwind color, for every possible id hash', () => {
    // Exercises every rotation slot, not just Amelie's, so a future edit
    // to the palette (or another orange-shaded addition) is guarded too.
    const ids = Array.from({ length: 10 }, (_, i) => String.fromCharCode(97 + i) + '-probe');
    const seenClasses = new Set();
    for (const id of ids) seenClasses.add(getAvatarColorForId(id));
    expect(seenClasses.size).toBeGreaterThan(1);
    for (const cls of seenClasses) {
      const m = cls.match(/^bg-([a-z]+)-(\d+)$/);
      expect(m, `unexpected class shape: ${cls}`).toBeTruthy();
      const [, colorName, shade] = m;
      const colorToken = resolved.theme.colors[colorName];
      expect(typeof colorToken, `color "${colorName}" missing from theme`).toBe('object');
      expect(colorToken[shade], `${cls} has no resolved color (the exact bug class this test guards against)`).toBeTruthy();
    }
  });
});
