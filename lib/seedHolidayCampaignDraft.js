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
 * PRODUCTION INCIDENT (December 2026): this function runs on every single
 * server boot (every deploy), and its original version unconditionally
 * called engine.updateCampaign() whenever the existing campaign's status
 * was 'draft' OR 'scheduled' — but updateCampaign() always resets status
 * back to 'draft' and clears approved_by/approved_at/approved_content_hash/
 * scheduled_at, regardless of whether the content it's writing is actually
 * different. The user approved and scheduled the real holiday campaign for
 * Dec 10, 9:00 AM Pacific; the next routine deploy's boot silently reverted
 * it to an unapproved draft before it could send. Two independent fixes,
 * both required:
 *
 *   1. Never auto-touch a campaign once a human has acted on it. Once a
 *      campaign is anything other than 'draft' (scheduled/sending/
 *      completed/cancelled), a human already confirmed it — scheduling and
 *      send-now both set approved_by. This function must leave such a
 *      campaign completely alone forever, even if the template content has
 *      since changed. A content change to an already-approved campaign has
 *      to go through a human editing it by hand in the CRM, which (by
 *      design, unchanged) correctly demands fresh approval.
 *   2. Only write at all when content has genuinely drifted. Comparing the
 *      existing row's subject/body_html/body_text/preheader against the
 *      current holidayContent avoids a no-op write on every boot even for
 *      a plain, never-approved draft — the write was harmless there
 *      (nothing to lose), but skipping it when nothing changed is cleaner
 *      and removes any future temptation to loosen rule 1 "just for an
 *      identical no-op".
 *
 * Net behavior: creates the template/campaign if missing; refreshes
 * content in place ONLY for a still-'draft', never-approved row whose
 * content has actually changed; makes NO change at all once a human has
 * scheduled, sent, completed, or cancelled it, or once its content already
 * matches. Never sends, approves, or schedules anything itself.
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

function contentDiffers(row, content) {
  return (
    row.subject !== content.subject ||
    row.body_html !== content.bodyHtml ||
    row.body_text !== content.bodyText ||
    row.preheader !== content.preheader
  );
}

async function ensureHolidayCampaignSeeded({ log = console.log } = {}) {
  let template = await findTemplateByName(holidayContent.name);
  if (template) {
    if (contentDiffers(template, holidayContent)) {
      await templates.updateTemplate(template.id, {
        subject: holidayContent.subject,
        bodyHtml: holidayContent.bodyHtml,
        bodyText: holidayContent.bodyText,
        preheader: holidayContent.preheader,
      });
      log(`[seed] Refreshed existing template "${template.name}" (id ${template.id}) — its content had drifted from the current approved copy. No duplicate created.`);
    } else {
      log(`[seed] Template "${template.name}" (id ${template.id}) already matches the current approved content — no change made.`);
    }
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
    if (campaign.status !== 'draft') {
      // A human has already acted on this exact campaign — scheduling,
      // sending, completing, or cancelling all require a prior explicit
      // confirm/approval. NEVER auto-touch it again on a routine deploy,
      // even if the template content has since changed: that is exactly
      // the incident this guard exists to prevent (a real approved/
      // scheduled send silently reverted to an unapproved draft by an
      // unrelated deploy). Content, approval, schedule, recipients, and
      // delivery progress are all left completely as-is. If the content
      // genuinely needs to change, an authorized campaign manager must
      // edit it by hand in the CRM, which correctly demands fresh
      // approval before it can send again.
      log(`[seed] Campaign "${CAMPAIGN_NAME}" (id ${campaign.id}) is "${campaign.status}" — a human has already acted on it. Leaving it COMPLETELY UNTOUCHED (content, approval, schedule, recipients, and delivery progress all preserved). If it genuinely needs new content, edit it by hand in the CRM.`);
    } else if (!contentDiffers(campaign, holidayContent)) {
      log(`[seed] Campaign "${CAMPAIGN_NAME}" (id ${campaign.id}, status draft) already matches the current approved content — no change made.`);
    } else {
      // Still a plain, never-approved draft, and the content has
      // genuinely drifted from the current approved copy — safe to
      // refresh in place.
      await engine.updateCampaign(campaign.id, {
        subject: holidayContent.subject,
        bodyHtml: holidayContent.bodyHtml,
        bodyText: holidayContent.bodyText,
        preheader: holidayContent.preheader,
      });
      campaign = await engine.getCampaign(campaign.id);
      log(`[seed] Refreshed existing draft campaign "${campaign.name}" (id ${campaign.id}) — its content had drifted from the current approved copy. It was never approved, so this was safe. Recipient filter/snapshot untouched.`);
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

  log(
    campaign.status === 'draft'
      ? '[seed] Done. Nothing was sent, approved, or scheduled by this seed — the campaign remains a draft until an authorized campaign manager confirms it in the CRM.'
      : `[seed] Done. This seed never sent, approved, scheduled, or reverted anything — campaign status "${campaign.status}" reflects a human's own prior action, untouched by this run.`
  );
  return { template, campaign, created };
}

module.exports = { ensureHolidayCampaignSeeded, CAMPAIGN_NAME };
