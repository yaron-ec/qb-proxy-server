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
 * Idempotent: running it again never creates a second template or a
 * second campaign for the same holiday — it reuses whatever it finds by
 * exact name, so a re-run after this script already succeeded is a safe
 * no-op (useful if a deploy restarts mid-run, or an operator wants to
 * confirm the draft still exists).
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
    console.log(`[seed] Reusing existing template "${template.name}" (id ${template.id}) — no duplicate created.`);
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
    console.log(`[seed] A campaign named "${CAMPAIGN_NAME}" already exists (id ${campaign.id}, status ${campaign.status}) — leaving it exactly as-is, no duplicate created.`);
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
