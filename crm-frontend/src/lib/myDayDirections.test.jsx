import { describe, it, expect } from 'vitest';
import { getGoogleMapsDirectionsUrl, getGoogleMapsDirectionsUrlFromCoords } from './myDayDirections';

describe('getGoogleMapsDirectionsUrl', () => {
  it('builds the standard Google Maps Directions universal link with an encoded destination', () => {
    const url = getGoogleMapsDirectionsUrl('123 Main St, Los Angeles, CA');
    expect(url).toBe('https://www.google.com/maps/dir/?api=1&destination=123%20Main%20St%2C%20Los%20Angeles%2C%20CA');
  });

  it('properly encodes special characters (&, #, unicode) in the destination', () => {
    const url = getGoogleMapsDirectionsUrl('5 & 10 Café, Unit #2');
    expect(url).toContain('destination=5%20%26%2010%20Caf%C3%A9%2C%20Unit%20%232');
    expect(url).toMatch(/^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=/);
  });

  it('never uses a custom app scheme — the official, free, no-API-key universal link only', () => {
    const url = getGoogleMapsDirectionsUrl('1 Main St');
    expect(url.startsWith('https://')).toBe(true);
    expect(url).not.toContain('maps.apple.com');
  });

  it('returns null for a missing destination', () => {
    expect(getGoogleMapsDirectionsUrl(undefined)).toBeNull();
    expect(getGoogleMapsDirectionsUrl(null)).toBeNull();
  });

  it('returns null for a blank/whitespace-only destination (invalid address, handled safely)', () => {
    expect(getGoogleMapsDirectionsUrl('')).toBeNull();
    expect(getGoogleMapsDirectionsUrl('   ')).toBeNull();
  });

  it('returns null for a non-string destination', () => {
    expect(getGoogleMapsDirectionsUrl(42)).toBeNull();
    expect(getGoogleMapsDirectionsUrl({})).toBeNull();
  });
});

describe('getGoogleMapsDirectionsUrlFromCoords', () => {
  it('builds a "lat,lng" destination', () => {
    const url = getGoogleMapsDirectionsUrlFromCoords(34.0522, -118.2437);
    expect(url).toBe('https://www.google.com/maps/dir/?api=1&destination=34.0522%2C-118.2437');
  });

  it('returns null when lat/lng are missing or not numbers (handles invalid coordinates safely)', () => {
    expect(getGoogleMapsDirectionsUrlFromCoords(null, null)).toBeNull();
    expect(getGoogleMapsDirectionsUrlFromCoords(undefined, undefined)).toBeNull();
    expect(getGoogleMapsDirectionsUrlFromCoords('34.05', '-118.24')).toBeNull();
    expect(getGoogleMapsDirectionsUrlFromCoords(NaN, NaN)).toBeNull();
  });
});
