/* eslint-disable no-undef */
/**
 * emailCampaignRegion — classifies a California lead into "Northern
 * California" or "Southern California" for the Email Campaigns recipient
 * filter's "Region" criterion.
 *
 * This codebase has NO existing region concept to reuse: `leads` stores
 * only `zip`/`city` (confirmed via schema read — there is no `state`/
 * `region` column). This is a NEW, deliberately approximate classifier,
 * not a re-derivation of some existing authoritative value.
 *
 * Boundary used: California ZIP codes are split at the Kern/San Luis
 * Obispo county line, which is the commonly used NorCal/SoCal boundary —
 * 90000–93599 => Southern California, 93600–96199 => Northern California.
 * Any ZIP outside the 90000–96199 CA range, or missing/malformed, is
 * reported 'unknown' rather than guessed — this filter is a convenience
 * for a CA-based contractor's own customer list, not a general US
 * geocoder, and a wrong guess (sending a "Southern California wishes you"
 * line, if this were ever used for region-specific copy) is worse than an
 * honest "unknown" bucket an admin can review before sending.
 */
'use strict';

const SOCAL_MIN = 90000;
const SOCAL_MAX = 93599;
const NORCAL_MIN = 93600;
const NORCAL_MAX = 96199;

function classifyRegionByZip(zip) {
  if (!zip) return 'unknown';
  const digits = String(zip).trim().match(/^\d{5}/);
  if (!digits) return 'unknown';
  const n = parseInt(digits[0], 10);
  if (n >= SOCAL_MIN && n <= SOCAL_MAX) return 'southern_california';
  if (n >= NORCAL_MIN && n <= NORCAL_MAX) return 'northern_california';
  return 'unknown';
}

const REGION_LABELS = {
  northern_california: 'Northern California',
  southern_california: 'Southern California',
  unknown: 'Unknown / Outside CA ZIP ranges',
};

module.exports = { classifyRegionByZip, REGION_LABELS };
