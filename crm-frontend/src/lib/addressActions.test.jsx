import { describe, it, expect } from 'vitest';
import { getFullAddress, getDirectionsUrl, getPropertyViewUrl } from './addressActions';

describe('getDirectionsUrl — Apple Maps is the permanent navigation standard', () => {
  it('prefers resolved coordinates over any address text', () => {
    const url = getDirectionsUrl({ property_lat: 34.05, property_lng: -118.24, property_address: '1 Main St', city: 'LA', state: 'CA', zip: '90001' });
    expect(url).toBe('https://maps.apple.com/?daddr=34.05%2C-118.24&dirflg=d');
  });

  it('falls back to verified_property_address when there are no coordinates', () => {
    const url = getDirectionsUrl({ verified_property_address: '123 Main St, Los Angeles, CA 90001' });
    expect(url).toBe(`https://maps.apple.com/?daddr=${encodeURIComponent('123 Main St, Los Angeles, CA 90001')}&dirflg=d`);
  });

  it('falls back to the raw address fields when neither coordinates nor a verified address exist — directions must still work when "Address needs review" is flagged', () => {
    const lead = { property_address: '1 Main St', city: 'Los Angeles', state: 'CA', zip: '90001', property_geocode_status: 'needs_review' };
    const url = getDirectionsUrl(lead);
    expect(url).toBe(`https://maps.apple.com/?daddr=${encodeURIComponent(getFullAddress(lead))}&dirflg=d`);
  });

  it('never uses Google Maps', () => {
    const url = getDirectionsUrl({ verified_property_address: '1 Main St' });
    expect(url).not.toContain('google.com');
    expect(url.startsWith('https://maps.apple.com/')).toBe(true);
  });

  it('returns null when there is no address of any kind', () => {
    expect(getDirectionsUrl({})).toBeNull();
    expect(getDirectionsUrl(null)).toBeNull();
    expect(getDirectionsUrl(undefined)).toBeNull();
  });
});

describe('getPropertyViewUrl — Street View has no Apple Maps equivalent, deliberately unchanged', () => {
  it('still uses Google Maps Street View when real coordinates exist', () => {
    const url = getPropertyViewUrl({ property_lat: 34.05, property_lng: -118.24 });
    expect(url).toContain('google.com');
  });

  it('returns null without real coordinates (never fabricated)', () => {
    expect(getPropertyViewUrl({})).toBeNull();
  });
});
