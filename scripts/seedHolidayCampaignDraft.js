/* eslint-disable no-undef */
'use strict';

/**
 * seedHolidayCampaignDraft.js — manual CLI entry point for the one-time
 * holiday-campaign seed. The actual logic lives in
 * lib/seedHolidayCampaignDraft.js#ensureHolidayCampaignSeeded (shared with
 * server.js's own boot-time call — see that file's header for why this
 * also runs automatically on deploy). This wrapper exists only for an
 * operator who has a direct database credential to run it by hand; it is
 * otherwise unused in the normal deploy path.
 *
 * Usage: node scripts/seedHolidayCampaignDraft.js
 */

const db = require('../db/client');
const { ensureHolidayCampaignSeeded } = require('../lib/seedHolidayCampaignDraft');

async function main() {
  const { campaign } = await ensureHolidayCampaignSeeded();
  const counts = await require('../lib/emailCampaignRecipients').getRecipientCounts(campaign.id);
  console.log('[seed] Recipient snapshot (as of this run):', counts);
}

main()
  .then(() => db.pool.end())
  .catch((e) => { console.error('[seed] FAILED:', e); db.pool.end().finally(() => process.exit(1)); });
