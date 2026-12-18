/**
 * myDayDirections.js — Apple Maps directions link for My Day's
 * "Directions"/"Navigate" actions (MobileDayView.jsx and its embedded Map
 * view, components/dailymap/{MapView,AppointmentList}.jsx).
 *
 * December 2026: standardized to Apple Maps across the entire CRM
 * (explicit product decision — Apple Maps is the permanent navigation
 * standard, Google Maps is never used as a fallback for a Directions/
 * Navigate action). Uses Apple Maps' official, free, no-API-key universal
 * web link (https://maps.apple.com/?daddr=...&dirflg=d), which opens the
 * Apple Maps app on iOS/macOS (if installed) or maps.apple.com in any other
 * browser — no paid Maps dependency beyond the Google geocoding this CRM
 * already pays for to resolve the destination coordinates themselves (that
 * internal geocoding pipeline is completely unchanged by this — only the
 * outbound navigation link's provider changed).
 *
 * NOT changed by this: DailyMap.jsx's "Open Route" multi-stop route
 * builder (one Google Maps link chaining every stop of a rep's whole day
 * as waypoints, `/maps/dir/A/B/C/...`). That is a different feature from a
 * single-destination Directions/Navigate button, and Apple Maps' public web
 * URL scheme has no documented multi-stop waypoint-chaining parameter —
 * converting it would silently drop every stop after the first, a real
 * functional regression the user did not ask for. See that file's own
 * comment for the same note.
 */

/**
 * destination: either "lat,lng" (preferred — exact pin) or a free-text
 * address string. Returns null for a missing/blank destination so callers
 * can safely hide the action rather than link to an empty/invalid query.
 */
export function getAppleMapsDirectionsUrl(destination) {
  const dest = typeof destination === 'string' ? destination.trim() : '';
  if (!dest) return null;
  return `https://maps.apple.com/?daddr=${encodeURIComponent(dest)}&dirflg=d`;
}

/** "lat,lng" destination from a {lat, lng} pair, or null if either is missing/invalid. */
export function getAppleMapsDirectionsUrlFromCoords(lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) return null;
  return getAppleMapsDirectionsUrl(`${lat},${lng}`);
}
