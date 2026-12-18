/**
 * addressActions.js — Apple Maps directions link (+ Google Street View)
 * helpers for a Lead's verified address.
 *
 * Deliberately thin: no geocoding happens here. It only builds URLs from
 * coordinates/addresses ALREADY resolved by the one canonical pipeline
 * (lib/addressPipeline.js + lib/googleMapsClient.js on the backend, exposed
 * on the lead as property_lat/property_lng/verified_property_address/
 * property_geocode_status) — that Google-based geocoding pipeline is
 * completely unchanged by the December 2026 Apple Maps switch below; only
 * the outbound Directions link's provider changed. This is the same
 * coordinate data My Day's Map view and the daily routing calculation
 * (routes/routing.js) consume — never a second, independent address
 * interpretation.
 *
 * Directions always work even when `property_geocode_status` flags the
 * address for review — we still have SOME address string in that case
 * (just not our own confirmed coordinates), and Apple Maps can resolve many
 * addresses our own geocoder can't.
 */

export function getFullAddress(lead) {
  return [lead?.property_address, lead?.city, lead?.state, lead?.zip].filter(Boolean).join(', ');
}

/** Apple Maps directions to this lead's resolved location, or its raw address as a fallback. */
export function getDirectionsUrl(lead) {
  const dest = (lead?.property_lat != null && lead?.property_lng != null)
    ? `${lead.property_lat},${lead.property_lng}`
    : (lead?.verified_property_address || getFullAddress(lead));
  if (!dest) return null;
  return `https://maps.apple.com/?daddr=${encodeURIComponent(dest)}&dirflg=d`;
}

/**
 * "View Property" — opens Google Maps' Street View panorama closest to the
 * resolved coordinates. Only offered when we have real coordinates (never
 * fabricated for an unverified/ungeocoded address). If Google has no Street
 * View imagery at this exact point, Maps itself falls back to a normal map
 * view of the location — that's standard Google Maps behavior, not a broken
 * link, so this never claims guaranteed imagery.
 */
export function getPropertyViewUrl(lead) {
  if (lead?.property_lat == null || lead?.property_lng == null) return null;
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lead.property_lat},${lead.property_lng}`;
}
