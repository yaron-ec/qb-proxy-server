/**
 * myDayDirections.js — Google Maps directions link for My Day's
 * "Directions"/"Navigate" actions (MobileDayView.jsx and its embedded Map
 * view, components/dailymap/{MapView,AppointmentList}.jsx).
 *
 * Replaces the former Apple-Maps-only helper (lib/appleMapsDirections.js,
 * removed) so My Day uses the SAME Google Maps provider as the rest of the
 * CRM (Lead Detail's lib/addressActions.js#getDirectionsUrl) — standardized,
 * not a second independent link format. Uses Google's official, free,
 * no-API-key "Directions" universal URL
 * (https://www.google.com/maps/dir/?api=1&destination=...), which opens the
 * Google Maps app on iOS/Android (if installed) or falls back to
 * maps.google.com in a desktop or mobile browser — no paid Maps Platform
 * dependency beyond the geocoding this CRM already pays for to resolve the
 * destination itself.
 */

/**
 * destination: either "lat,lng" (preferred — exact pin) or a free-text
 * address string. Returns null for a missing/blank destination so callers
 * can safely hide the action rather than link to an empty/invalid query.
 */
export function getGoogleMapsDirectionsUrl(destination) {
  const dest = typeof destination === 'string' ? destination.trim() : '';
  if (!dest) return null;
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}`;
}

/** "lat,lng" destination from a {lat, lng} pair, or null if either is missing/invalid. */
export function getGoogleMapsDirectionsUrlFromCoords(lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) return null;
  return getGoogleMapsDirectionsUrl(`${lat},${lng}`);
}
