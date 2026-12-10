/* eslint-disable no-undef */
'use strict';

/**
 * seedHolidayCampaignDraft — the core, idempotent logic for ensuring the
 * 2026 Christmas/Hanukkah/New Year greeting exists in the CRM as a
 * reusable template plus a 'draft' campaign. Extracted out of
 * scripts/seedHolidayCampaignDraft.js (which now just calls this and
 * closes the pool) so server.js can also call it directly, once, on
 * boot — this environment has no production database credential of its
 * own to run the standalone script manually, so the one-time seed has to
 * happen through the same deploy pipeline every other production change
 * already goes through. Never ends the DB pool itself — the caller owns
 * that (the CLI wrapper does; server.js's live pool must never be closed).
 *
 * Exactly the same behavior as before this refactor: creates the
 * template/campaign if missing, refreshes their content in place if an
 * existing row is still draft/scheduled, and makes NO change if a
 * same-named campaign has progressed past draft/scheduled. Never sends,
 * approves, or schedules anything.
 */

const templates = require('./emailCampaignTemplates');
const engine = require('./emailCampaignEngine');
const holidayContent = require('./emailCampaignHolidayContent');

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

async function ensureHolidayCampaignSeeded({ log = console.log } = {}) {
  let template = await findTemplateByName(holidayContent.name);
  if (template) {
    await templates.updateTemplate(template.id, {
      subject: holidayContent.subject,
      bodyHtml: holidayContent.bodyHtml,
      bodyText: holidayContent.bodyText,
      preheader: holidayContent.preheader,
    });
    log(`[seed] Refreshed existing template "${template.name}" (id ${template.id}) with the current approved content — no duplicate created.`);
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
    log(`[seed] Created reusable template "${template.name}" (id ${template.id}).`);
  }

  let campaign = await findCampaignByName(CAMPAIGN_NAME);
  let created = false;
  if (campaign) {
    if (campaign.status === 'draft' || campaign.status === 'scheduled') {
      await engine.updateCampaign(campaign.id, {
        subject: holidayContent.subject,
        bodyHtml: holidayContent.bodyHtml,
        bodyText: holidayContent.bodyText,
        preheader: holidayContent.preheader,
      });
      campaign = await engine.getCampaign(campaign.id);
      log(`[seed] Refreshed existing ${campaign.status} campaign "${campaign.name}" (id ${campaign.id}) with the current approved content. Any prior approval was reset — it needs fresh approval before it can send. Recipient filter/snapshot untouched.`);
    } else {
      log(`[seed] A campaign named "${CAMPAIGN_NAME}" already exists (id ${campaign.id}) but its status is "${campaign.status}" — NOT editable, making NO change. If this is stale/rejected content that already sent or was cancelled, a NEW campaign must be created by hand in the CRM instead.`);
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
      // the one filter that satisfies that requirement. Leaving `source`
      // unset defaults to 'both' (CRM + Google Contacts), per the later
      // explicit requirement to reach the entire business contact
      // database, not only CRM leads.
      recipientFilter: { mode: 'filter', scope: 'sold_customers' },
      createdBy: CREATED_BY,
      sourceTemplateId: template.id,
    });
    created = true;
    log(`[seed] Created DRAFT campaign "${campaign.name}" (id ${campaign.id}, status ${campaign.status}).`);
  }

  log('[seed] Done. Nothing was sent, approved, or scheduled — the campaign remains a draft until an authorized campaign manager confirms it in the CRM.');
  return { template, campaign, created };
}

module.exports = { ensureHolidayCampaignSeeded, CAMPAIGN_NAME };
