import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { getInitials, getAvatarColorForId } from './InitialsAvatar';
import InitialsAvatar from './InitialsAvatar';

describe('getInitials — robust initials for every real-world name shape', () => {
  it('the normal case: first + last name', () => {
    expect(getInitials({ firstName: 'Amelie', lastName: 'Frank' })).toBe('AF');
  });

  it('lowercase input is uppercased', () => {
    expect(getInitials({ firstName: 'amelie', lastName: 'frank' })).toBe('AF');
  });

  it('a single name only (no last name) falls back to the sole initial', () => {
    expect(getInitials({ firstName: 'Cher', lastName: null })).toBe('C');
    expect(getInitials({ firstName: 'Cher', lastName: '' })).toBe('C');
    expect(getInitials({ firstName: 'Cher', lastName: undefined })).toBe('C');
  });

  it('only a last name (no first name)', () => {
    expect(getInitials({ firstName: null, lastName: 'Madonna' })).toBe('M');
  });

  it('both name fields null/undefined, no fallback — "?" never a blank avatar', () => {
    expect(getInitials({ firstName: null, lastName: null })).toBe('?');
    expect(getInitials({})).toBe('?');
    expect(getInitials()).toBe('?');
  });

  it('both name fields missing, but a combined fallback name exists — the exact "missing avatar" root-cause shape', () => {
    expect(getInitials({ firstName: null, lastName: null, fallbackName: 'Amelie Frank' })).toBe('AF');
  });

  it('couples joined by "&" use the first and last word, not the connector', () => {
    expect(getInitials({ fallbackName: 'Jaime & Lesly Zarco' })).toBe('JZ');
  });

  it('couples joined by "and"', () => {
    expect(getInitials({ fallbackName: 'Daisy and Leroy Hogg' })).toBe('DH');
  });

  it('a single-word combined name (company-style lead, or just one name) uses its one initial', () => {
    expect(getInitials({ fallbackName: 'Madonna' })).toBe('M');
  });

  it('one structured field set, the other missing, with a fallback available — borrows a real second initial instead of staying single-letter', () => {
    expect(getInitials({ firstName: 'Jaime', lastName: null, fallbackName: 'Jaime & Lesly Zarco' })).toBe('JZ');
  });

  it('nicknames/parentheses/quotes in a combined name are stripped, not treated as the name', () => {
    expect(getInitials({ fallbackName: 'Thomas ("Tom") Rieker' })).toBe('TR');
  });

  it('accented/unicode letters are handled correctly', () => {
    expect(getInitials({ firstName: 'Édouard', lastName: 'Œuvre' })).toBe('ÉŒ');
  });

  it('leading punctuation/whitespace never blanks out a real letter', () => {
    expect(getInitials({ firstName: '  Amelie', lastName: '-Frank' })).toBe('AF');
  });

  it('a whitespace-only field behaves exactly like a missing one', () => {
    expect(getInitials({ firstName: 'Amelie', lastName: '   ' })).toBe('A');
  });

  it('a numeric-leading or company-style name still produces a usable initial, never a crash', () => {
    expect(() => getInitials({ fallbackName: '123 Main St LLC' })).not.toThrow();
    expect(getInitials({ fallbackName: '123 Main St LLC' })).toBe('1L');
  });
});

describe('getAvatarColorForId — deterministic, never crashes on a missing id', () => {
  it('returns a stable color for the same id', () => {
    expect(getAvatarColorForId('lead-123')).toBe(getAvatarColorForId('lead-123'));
  });

  it('never throws and always returns a usable Tailwind class for a missing/empty id', () => {
    expect(() => getAvatarColorForId(null)).not.toThrow();
    expect(getAvatarColorForId(null)).toMatch(/^bg-/);
    expect(getAvatarColorForId(undefined)).toMatch(/^bg-/);
    expect(getAvatarColorForId('')).toMatch(/^bg-/);
  });
});

describe('<InitialsAvatar /> — never renders a visually empty box', () => {
  it('renders "?" rather than nothing when no name data exists at all', () => {
    const { getByText } = render(<InitialsAvatar id="lead-1" />);
    expect(getByText('?')).toBeInTheDocument();
  });

  it('renders the real two-letter initials for a normal lead', () => {
    const { getByText } = render(<InitialsAvatar firstName="Amelie" lastName="Frank" id="lead-1" />);
    expect(getByText('AF')).toBeInTheDocument();
  });

  it('honors a fixed bgClassName/textClassName (a page with its own deliberate color scheme)', () => {
    const { container } = render(
      <InitialsAvatar firstName="Jane" lastName="Doe" bgClassName="bg-red-100" textClassName="text-red-700" />
    );
    expect(container.firstChild.className).toContain('bg-red-100');
    expect(container.firstChild.className).toContain('text-red-700');
  });
});
