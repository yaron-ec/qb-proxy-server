/* eslint-disable no-undef */
/**
 * emailCampaigns — REST surface for the Email Campaigns feature (December
 * 2026). Every route except the public unsubscribe link is gated by
 * lib/rbac.js#requireCampaignManager — "Only Michelle and Yaron can
 * manage, approve, schedule, or send bulk email campaigns."
 *
 *   GET    /api/v1/email-campaigns
 *   POST   /api/v1/email-campaigns
 *   GET    /api/v1/email-campaigns/filter-options
 *   GET    /api/v1/email-campaigns/google-contacts-status    (December 2026 — read-only mailbox reachability check)
 *   GET    /api/v1/email-campaigns/:id
 *   PUT    /api/v1/email-campaigns/:id
 *   DELETE /api/v1/email-campaigns/:id                      (draft only)
 *   POST   /api/v1/email-campaigns/:id/duplicate
 *   POST   /api/v1/email-campaigns/:id/rebuild-recipients
 *   GET    /api/v1/email-campaigns/:id/recipients
 *   GET    /api/v1/email-campaigns/:id/recipient-counts
 *   PUT    /api/v1/email-campaigns/:id/recipients/:recipientId/exclude
 *   GET    /api/v1/email-campaigns/:id/preview
 *   POST   /api/v1/email-campaigns/:id/test-send
 *   POST   /api/v1/email-campaigns/:id/confirm               (approval + send-now/schedule)
 *   POST   /api/v1/email-campaigns/:id/cancel
 *
 *   GET    /api/v1/email-campaign-templates
 *   POST   /api/v1/email-campaign-templates
 *   PUT    /api/v1/email-campaign-templates/:id
 *   POST   /api/v1/email-campaign-templates/:id/duplicate
 *
 *   Public, unauthenticated (a link clicked from inside a customer email):
 *   GET    /api/v1/email-campaigns/public/unsubscribe?r=<id>&t=<token>
 */
'use strict';

const express = require('express');
const { requireAuth, requireCampaignManager } = require('../lib/rbac');
const { query } = require('../db/client');
const engine = require('../lib/emailCampaignEngine');
const templates = require('../lib/emailCampaignTemplates');
const campaignTemplates = require('../lib/emailCampaignTemplates');
const recipientsLib = require('../lib/emailCampaignRecipients');
const googleContacts = require('../lib/emailCampaignGoogleContacts');
const { REGION_LABELS } = require('../lib/emailCampaignRegion');
const crmUrl = require('../lib/crmUrl');

const router = express.Router();

function logAndRespondUnexpectedError(e, res, context) {
  console.error(`[email-campaigns] ${context} failed:`, e && e.stack ? e.stack : e);
  res.status(500).json({ error: 'unexpected_error' });
}

function respondEngineError(e, res, context) {
  const KNOWN_CODES = {
    CAMPAIGN_NOT_EDITABLE: 409,
    CAMPAIGN_NOT_CANCELLABLE: 409,
    NOT_FOUND: 404,
    NO_RECIPIENTS: 400,
    MISSING_SCHEDULE_TIME: 400,
    INVALID_SCHEDULE_TIME: 400,
    INVALID_ACTION: 400,
    NO_TEST_RECIPIENTS: 400,
    CAMPAIGN_NOT_SUSPENDED: 409,
    MISSING_REVIEW_NOTE: 400,
    MISSING_RESUMED_BY: 400,
  };
  if (e.code && KNOWN_CODES[e.code]) {
    return res.status(KNOWN_CODES[e.code]).json({ error: e.code, message: e.message });
  }
  logAndRespondUnexpectedError(e, res, context);
}

// SCOPED to this router's own two path families — NEVER a bare
// router.use(requireAuth) with no path. This router is mounted at the
// bare `/api/v1` prefix (server.js), the SAME prefix several completely
// unrelated, unauthenticated routers also share (routes/cronJobs.js's
// internal worker-secret-gated cron self-calls, every inbound webhook —
// QuickBooks, Meta, website leads, SMS/Twilio — none of which ever send a
// Railway JWT). An earlier, unscoped `router.use(requireAuth)` here
// matched EVERY path reaching this router instance, including ones this
// router defines no route for, which — since requireAuth terminates the
// chain with a 401 rather than calling next() — silently blocked EVERY
// OTHER `/api/v1/*` router mounted LATER in server.js from ever being
// reached at all (confirmed in production: every QB inbound-reconcile
// cron tick failing "missing bearer token" from the moment this file
// shipped, PR #102, Dec 8 2026). Scoping to the exact prefixes this
// router actually defines routes for (see the full list below) fixes
// this without weakening this router's own auth in any way.
router.use(['/email-campaigns', '/email-campaign-templates'], requireAuth);

// ── Filter options (project types, owners, statuses, regions) for the UI ──
router.get('/email-campaigns/filter-options', requireCampaignManager, async (req, res) => {
  try {
    const [projectTypes, owners, statuses] = await Promise.all([
      query(`SELECT DISTINCT project_type FROM leads WHERE project_type IS NOT NULL AND project_type <> '' ORDER BY project_type`),
      query(`SELECT id, email, display_name FROM owners WHERE is_active = true ORDER BY display_name`),
      query(`SELECT DISTINCT status FROM leads ORDER BY status`),
    ]);
    res.json({
      projectTypes: projectTypes.rows.map((r) => r.project_type),
      owners: owners.rows,
      statuses: statuses.rows.map((r) => r.status),
      regions: Object.entries(REGION_LABELS).map(([value, label]) => ({ value, label })),
    });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'filter options'); }
});

// ── Google Contacts status — "confirm which Google accounts and contact
// collections are accessible" (December 2026). Purely read-only: calls
// only googleContactsBulkFetch#listAllContacts (a GET). Deliberately NOT
// cached — this is an explicit, on-demand admin check, not a page-load
// call, so it always reflects live reachability rather than a stale
// snapshot.
router.get('/email-campaigns/google-contacts-status', requireCampaignManager, async (req, res) => {
  try {
    const status = await googleContacts.getMailboxStatuses();
    res.json(status);
  } catch (e) { logAndRespondUnexpectedError(e, res, 'google contacts status'); }
});

// ── Campaign CRUD ──────────────────────────────────────────────────────────
router.get('/email-campaigns', requireCampaignManager, async (req, res) => {
  try {
    const campaigns = await engine.listCampaigns();
    const withCounts = await Promise.all(campaigns.map(async (c) => ({ ...c, counts: await recipientsLib.getRecipientCounts(c.id) })));
    res.json({ campaigns: withCounts });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'list campaigns'); }
});

router.post('/email-campaigns', requireCampaignManager, async (req, res) => {
  try {
    const { name, subject, bodyHtml, bodyText, preheader, recipientFilter, sourceTemplateId } = req.body || {};
    if (!name || !subject || !bodyHtml || !bodyText) {
      return res.status(400).json({ error: 'invalid_input', message: 'name, subject, bodyHtml, and bodyText are required' });
    }
    const campaign = await engine.createCampaign({
      name, subject, bodyHtml, bodyText, preheader, recipientFilter, sourceTemplateId,
      createdBy: req.user.email,
    });
    res.status(201).json({ campaign });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'create campaign'); }
});

router.get('/email-campaigns/:id', requireCampaignManager, async (req, res) => {
  try {
    const campaign = await engine.getCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ error: 'not_found' });
    const counts = await recipientsLib.getRecipientCounts(campaign.id);
    res.json({ campaign: { ...campaign, counts } });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'get campaign'); }
});

router.put('/email-campaigns/:id', requireCampaignManager, async (req, res) => {
  try {
    const { name, subject, bodyHtml, bodyText, preheader, recipientFilter } = req.body || {};
    const updated = await engine.updateCampaign(req.params.id, { name, subject, bodyHtml, bodyText, preheader, recipientFilter });
    if (!updated) return res.status(404).json({ error: 'not_found' });
    res.json({ campaign: updated });
  } catch (e) { respondEngineError(e, res, 'update campaign'); }
});

router.delete('/email-campaigns/:id', requireCampaignManager, async (req, res) => {
  try {
    const deleted = await engine.deleteCampaign(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'not_found' });
    res.json({ success: true });
  } catch (e) { respondEngineError(e, res, 'delete campaign'); }
});

router.post('/email-campaigns/:id/duplicate', requireCampaignManager, async (req, res) => {
  try {
    const dup = await engine.duplicateCampaign(req.params.id, { name: req.body?.name, createdBy: req.user.email });
    if (!dup) return res.status(404).json({ error: 'not_found' });
    res.status(201).json({ campaign: dup });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'duplicate campaign'); }
});

router.post('/email-campaigns/:id/rebuild-recipients', requireCampaignManager, async (req, res) => {
  try {
    const updated = await engine.rebuildRecipients(req.params.id);
    if (!updated) return res.status(404).json({ error: 'not_found' });
    res.json({ campaign: updated, counts: await recipientsLib.getRecipientCounts(req.params.id) });
  } catch (e) { respondEngineError(e, res, 'rebuild recipients'); }
});

// ── Recipients ─────────────────────────────────────────────────────────────
router.get('/email-campaigns/:id/recipients', requireCampaignManager, async (req, res) => {
  try {
    const rows = await recipientsLib.listRecipients(req.params.id);
    res.json({ recipients: rows, count: rows.length });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'list recipients'); }
});

router.get('/email-campaigns/:id/recipient-counts', requireCampaignManager, async (req, res) => {
  try {
    res.json({ counts: await recipientsLib.getRecipientCounts(req.params.id) });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'recipient counts'); }
});

router.put('/email-campaigns/:id/recipients/:recipientId/exclude', requireCampaignManager, async (req, res) => {
  try {
    const campaign = await engine.getCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ error: 'not_found' });
    if (!engine.isEditableStatus(campaign.status)) {
      return res.status(409).json({ error: 'CAMPAIGN_NOT_EDITABLE', message: `Cannot change recipients for a campaign that is already ${campaign.status}` });
    }
    const excluded = !!(req.body && req.body.excluded);
    const updated = await recipientsLib.setManualExclusion(req.params.id, req.params.recipientId, excluded, req.user.email);
    if (!updated) return res.status(404).json({ error: 'not_found' });
    // Excluding/re-including a recipient changes who will actually receive
    // the campaign — same renewed-approval rule as editing content.
    await query(`UPDATE email_campaigns SET status='draft', approved_by=NULL, approved_at=NULL, approved_content_hash=NULL, scheduled_at=NULL WHERE id=$1`, [req.params.id]);
    res.json({ recipient: updated });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'exclude recipient'); }
});

// ── Preview / test send ────────────────────────────────────────────────────
router.get('/email-campaigns/:id/preview', requireCampaignManager, async (req, res) => {
  try {
    const campaign = await engine.getCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ error: 'not_found' });
    const firstName = (req.user.full_name || req.user.email || 'there').split(' ')[0];
    const rendered = await campaignTemplates.renderCampaignEmail({
      subject: campaign.subject, bodyHtml: campaign.body_html, bodyText: campaign.body_text,
      firstName, unsubscribeUrl: `${crmUrl.getCrmBaseUrl()}/email-campaigns`,
    });
    res.json({ preview: rendered });
  } catch (e) {
    if (e instanceof templates.ConfigurationError) return res.status(409).json({ error: 'CONFIGURATION_ERROR', message: e.message });
    logAndRespondUnexpectedError(e, res, 'preview campaign');
  }
});

router.post('/email-campaigns/:id/test-send', requireCampaignManager, async (req, res) => {
  try {
    const results = await engine.sendTestEmails(req.params.id, { toEmails: req.body?.toEmails, sentBy: req.user.email });
    res.json({ results });
  } catch (e) {
    if (e instanceof templates.ConfigurationError) return res.status(409).json({ error: 'CONFIGURATION_ERROR', message: e.message });
    respondEngineError(e, res, 'test send');
  }
});

// ── Confirm (approval + send-now/schedule) / cancel ────────────────────────
router.post('/email-campaigns/:id/confirm', requireCampaignManager, async (req, res) => {
  try {
    const { action, scheduledDate, scheduledTime } = req.body || {};
    const campaign = await engine.confirmCampaign(req.params.id, { action, scheduledDate, scheduledTime, confirmedBy: req.user.email });
    res.json({ campaign });
  } catch (e) {
    if (e instanceof templates.ConfigurationError) return res.status(409).json({ error: 'CONFIGURATION_ERROR', message: e.message });
    respondEngineError(e, res, 'confirm campaign');
  }
});

router.post('/email-campaigns/:id/cancel', requireCampaignManager, async (req, res) => {
  try {
    const cancelled = await engine.cancelCampaign(req.params.id, req.user.email);
    if (!cancelled) return res.status(404).json({ error: 'not_found' });
    res.json({ campaign: cancelled });
  } catch (e) { respondEngineError(e, res, 'cancel campaign'); }
});

// Explicit, human-reviewed resume of an auto-suspended campaign —
// "Require a review before resuming a suspended campaign." A non-empty
// reviewNote is mandatory (enforced in the engine, not just here) as
// evidence a person actually looked at why it was suspended.
router.post('/email-campaigns/:id/resume', requireCampaignManager, async (req, res) => {
  try {
    const { reviewNote } = req.body || {};
    const campaign = await engine.resumeSuspendedCampaign(req.params.id, { resumedBy: req.user.email, reviewNote });
    res.json({ campaign });
  } catch (e) { respondEngineError(e, res, 'resume campaign'); }
});

// ── Reusable template library ──────────────────────────────────────────────
router.get('/email-campaign-templates', requireCampaignManager, async (req, res) => {
  try {
    res.json({ templates: await templates.listTemplates() });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'list templates'); }
});

router.post('/email-campaign-templates', requireCampaignManager, async (req, res) => {
  try {
    const { name, category, subject, bodyHtml, bodyText, preheader } = req.body || {};
    if (!name || !subject || !bodyHtml || !bodyText) {
      return res.status(400).json({ error: 'invalid_input', message: 'name, subject, bodyHtml, and bodyText are required' });
    }
    const tpl = await templates.createTemplate({ name, category, subject, bodyHtml, bodyText, preheader, createdBy: req.user.email });
    res.status(201).json({ template: tpl });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'create template'); }
});

router.put('/email-campaign-templates/:id', requireCampaignManager, async (req, res) => {
  try {
    const updated = await templates.updateTemplate(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: 'not_found' });
    res.json({ template: updated });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'update template'); }
});

router.post('/email-campaign-templates/:id/duplicate', requireCampaignManager, async (req, res) => {
  try {
    const dup = await templates.duplicateTemplate(req.params.id, { name: req.body?.name, createdBy: req.user.email });
    if (!dup) return res.status(404).json({ error: 'not_found' });
    res.status(201).json({ template: dup });
  } catch (e) { logAndRespondUnexpectedError(e, res, 'duplicate template'); }
});

// ── Public, unauthenticated unsubscribe link — mounted separately below
// (see module.exports at the bottom of this file) since every route above
// goes through router.use(requireAuth), and this one must never require
// a login (it's a link clicked from inside a customer email). Exported as
// { router, publicRouter } — matches routes/sms.js's existing convention
// for a route file with both an authenticated and a public surface.
const publicRouter = express.Router();
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function unsubscribePageHtml({ ok, message }) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Unsubscribe — EC Construction Group</title>
  <style>body{font-family:-apple-system,Arial,sans-serif;background:#EEF1F7;color:#1A1A2E;padding:40px 16px;text-align:center;}
  .card{max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px 24px;box-shadow:0 1px 3px rgba(0,0,0,.08);}
  h1{font-size:20px;color:#0B2D5C;margin-bottom:12px;}p{font-size:15px;color:#444;}</style></head>
  <body><div class="card"><h1>${ok ? 'You have been unsubscribed' : 'Unable to process request'}</h1><p>${esc(message)}</p></div></body></html>`;
}
publicRouter.get('/email-campaigns/public/unsubscribe', async (req, res) => {
  try {
    const { r, t } = req.query || {};
    if (!engine.verifyUnsubscribeToken(r, t)) {
      return res.status(400).type('html').send(unsubscribePageHtml({ ok: false, message: 'This unsubscribe link is invalid or has expired.' }));
    }
    const recipientRow = await query(`SELECT email FROM email_campaign_recipients WHERE id = $1`, [r]);
    const email = recipientRow.rows[0]?.email;
    if (!email) {
      return res.status(400).type('html').send(unsubscribePageHtml({ ok: false, message: 'This unsubscribe link is invalid or has expired.' }));
    }
    await query(
      `INSERT INTO email_campaign_suppressions (email, reason, source_campaign_id)
       SELECT $1, 'unsubscribe', campaign_id FROM email_campaign_recipients WHERE id = $2
       ON CONFLICT (lower(email)) DO NOTHING`,
      [email, r]
    );
    await query(`UPDATE email_campaign_recipients SET status='unsubscribed' WHERE lower(email) = lower($1) AND status = 'queued'`, [email]);
    res.type('html').send(unsubscribePageHtml({ ok: true, message: `${email} will no longer receive campaign emails from EC Construction Group.` }));
  } catch (e) {
    console.error('[email-campaigns] public unsubscribe error:', e.message);
    res.status(500).type('html').send(unsubscribePageHtml({ ok: false, message: 'Something went wrong processing your request. Please contact us directly to unsubscribe.' }));
  }
});
module.exports = { router, publicRouter };
