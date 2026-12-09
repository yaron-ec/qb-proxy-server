/* eslint-disable no-undef */
'use strict';

/**
 * seedHolidayCampaignDraft.js — one-time setup script for the 2026
 * Christmas/Hanukkah/New Year greeting campaign, per the explicit
 * instruction: "Prepare the Christmas, Hanukkah, and New Year campaign as
 * a saved draft" — this script ONLY creates a reusable template and a
 * 'draft' campaign row. It never sends anything, never approves/schedules
 * the campaign, and never calls lib/emailCampaignEngine#confirmCampaign.
 *
 * Idempotent, AND content-refreshing (December 2026 revision): the
 * business owner rejected the ORIGINAL content this script seeded (an
 * HTML/CSS recreation, "too childish") and supplied the real, final
 * approved image instead — lib/emailCampaignHolidayContent.js was updated
 * in place to ship that exact image. Running this script again now
 * refreshes the EXISTING template/campaign row's content (subject/body/
 * preheader) to match the current lib/emailCampaignHolidayContent.js
 * export, rather than silently leaving stale, rejected content behind a
 * same-named row — but ONLY while the campaign is still in an editable
 * status (`draft`/`scheduled`; `updateCampaign` itself refuses anything
 * else). If the campaign has progressed past draft/scheduled (sending/
 * completed/cancelled), this script reports that explicitly and makes NO
 * change — it never risks touching a campaign that is already running or
 * done. A content update also resets any prior approval (`updateCampaign`'s
 * own behavior) — intentional: new content needs fresh approval. The
 * recipient filter/snapshot is left completely untouched by a content-only
 * refresh.
 *
 * Usage: node scripts/seedHolidayCampaignDraft.js
 */

const db = require('../db/client');
const templates = require('../lib/emailCampaignTemplates');
const engine = require('../lib/emailCampaignEngine');
const holidayContent = require('../lib/emailCampaignHolidayContent');

const CREATED_BY = 'system:holiday_campaign_seed';
const CAMPAIGN_NAME = '2026 Christmas, Hanukkah & New Year Greeting';

async function findTemplateByName(name) {
  const all = await templates.listTemplates();
  return all.find((t) => t.name === name) || null;
}

async function findCampaignByName(name) {
  const all = await engine.listCampaigns();
  return all.find((c) => c.name === name) || null;
}

async function main() {
  let template = await findTemplateByName(holidayContent.name);
  if (template) {
    await templates.updateTemplate(template.id, {
      subject: holidayContent.subject,
      bodyHtml: holidayContent.bodyHtml,
      bodyText: holidayContent.bodyText,
      preheader: holidayContent.preheader,
    });
    console.log(`[seed] Refreshed existing template "${template.name}" (id ${template.id}) with the current approved content — no duplicate created.`);
  } else {
    template = await templates.createTemplate({
      name: holidayContent.name,
      category: holidayContent.category,
      subject: holidayContent.subject,
      bodyHtml: holidayContent.bodyHtml,
      bodyText: holidayContent.bodyText,
      preheader: holidayContent.preheader,
      createdBy: CREATED_BY,
    });
    console.log(`[seed] Created reusable template "${template.name}" (id ${template.id}).`);
  }

  let campaign = await findCampaignByName(CAMPAIGN_NAME);
  if (campaign) {
    if (campaign.status === 'draft' || campaign.status === 'scheduled') {
      await engine.updateCampaign(campaign.id, {
        subject: holidayContent.subject,
        bodyHtml: holidayContent.bodyHtml,
        bodyText: holidayContent.bodyText,
        preheader: holidayContent.preheader,
      });
      campaign = await engine.getCampaign(campaign.id);
      console.log(`[seed] Refreshed existing ${campaign.status} campaign "${campaign.name}" (id ${campaign.id}) with the current approved content. Any prior approval was reset — it needs fresh approval before it can send. Recipient filter/snapshot untouched.`);
    } else {
      console.log(`[seed] A campaign named "${CAMPAIGN_NAME}" already exists (id ${campaign.id}) but its status is "${campaign.status}" — NOT editable, making NO change. If this is stale/rejected content that already sent or was cancelled, a NEW campaign must be created by hand in the CRM instead.`);
    }
  } else {
    campaign = await engine.createCampaign({
      name: CAMPAIGN_NAME,
      subject: holidayContent.subject,
      bodyHtml: holidayContent.bodyHtml,
      bodyText: holidayContent.bodyText,
      preheader: holidayContent.preheader,
      // "For this holiday campaign, default to existing and former
      // customers including Sold leads, rather than all prospective
      // leads." This CRM has no separate "customer" entity from a Sold
      // lead (see lib/emailCampaignRecipients.js's own header) — this is
      // the one filter that satisfies that requirement.
      recipientFilter: { mode: 'filter', scope: 'sold_customers' },
      createdBy: CREATED_BY,
      sourceTemplateId: template.id,
    });
    console.log(`[seed] Created DRAFT campaign "${campaign.name}" (id ${campaign.id}, status ${campaign.status}).`);
  }

  const counts = await require('../lib/emailCampaignRecipients').getRecipientCounts(campaign.id);
  console.log('[seed] Recipient snapshot (as of this run):', counts);
  console.log('[seed] Done. Nothing was sent, approved, or scheduled — the campaign remains a draft until an authorized campaign manager confirms it in the CRM.');
}

main()
  .then(() => db.pool.end())
  .catch((e) => { console.error('[seed] FAILED:', e); db.pool.end().finally(() => process.exit(1)); });
