/* eslint-disable no-undef */
/**
 * changeOrderFollowupTemplates — DRAFT wording for the December 2026
 * "Fully Automatic Estimate and Change Order Follow-Up" business
 * directive §8's separate, context-appropriate 6-email set for a change
 * order / addendum / additional-work proposal issued AFTER a lead's
 * original sale.
 *
 * IMPORTANT: unlike the original 6 templates (lib/estimateFollowupTemplates.js,
 * the business owner's own exact given wording), the content below is
 * CLAUDE-AUTHORED DRAFT COPY, explicitly not yet approved. Per the
 * directive's own instruction ("Provide full rendered previews for owner
 * approval; do not activate/publish unapproved templates"), this module:
 *
 *   - Is NEVER consulted by the real send path
 *     (lib/estimateFollowupEngine.js#processEstimateFollowups /
 *     lib/estimateFollowupTemplates.js#renderEmailForStep) — those only
 *     ever read from the estimate_followup_templates DB table, keyed by
 *     the SAME co_day1..co_day14 keys this draft covers, and NO migration
 *     seeds any row under those keys. Until a human explicitly saves
 *     approved content there (via the existing Templates tab /
 *     saveTemplateVersion — the SAME mechanism that governs the original
 *     6), those keys have no active template, and the engine's existing
 *     "no active template for key" failure is what keeps this feature
 *     structurally unable to send anything — not a separate approval
 *     flag that could itself be forgotten or bypassed.
 *   - Exists ONLY to power a read-only, admin-only preview endpoint
 *     (routes/estimateFollowups.js's GET .../change-order-templates/preview)
 *     so the business owner has real, fully-rendered starting copy to
 *     review/edit/approve, rather than a blank text box.
 *
 * Tone, per the explicit requirement: natural and professional — never
 * "new prospect" language (no "we'd love to earn your business," no
 * discovery-call framing), never implying the ORIGINAL contract is
 * unsigned (the opening line always acknowledges the existing, completed
 * project relationship), and never inventing a signing link (no
 * "[SIGN HERE]" placeholder or fabricated URL — the message simply asks
 * the customer to reach out or reply, consistent with how a real signing
 * link would only come from a real SignNow/QuickBooks document, which
 * this module has no way to generate and must never pretend to).
 */
'use strict';

const templates = require('./estimateFollowupTemplates');

const DRAFT_SOURCE = 'draft_claude_authored_pending_owner_approval';

// Keys match lib/estimateFollowupTemplates.js#ADDITIONAL_WORK_SCHEDULE
// exactly — {{first_name}}/{{sales_rep_name}} tokens render the same way
// the real engine's renderTokens() already does.
const DRAFT_TEMPLATES = {
  co_day1: {
    subject: 'Following up on your change order — {{sales_rep_name}}',
    bodyHtml:
      '<p>Hi {{first_name}},</p>' +
      '<p>I wanted to follow up on the additional work we discussed for your project. I\'ve sent over the updated proposal covering the extra scope — take a look whenever you get a chance.</p>' +
      '<p>If you have any questions about the pricing or what\'s included, just reply to this email or give me a call.</p>' +
      '<p>Thanks,<br>{{sales_rep_name}}</p>',
  },
  co_day3: {
    subject: 'Quick check-in on the additional work proposal',
    bodyHtml:
      '<p>Hi {{first_name}},</p>' +
      '<p>Just checking in on the change order proposal I sent a few days ago. No rush at all — I know schedules get busy.</p>' +
      '<p>Happy to walk through any part of it with you, whether that\'s the scope, timing, or cost.</p>' +
      '<p>Best,<br>{{sales_rep_name}}</p>',
  },
  co_day5: {
    subject: 'Any questions on the additional scope?',
    bodyHtml:
      '<p>Hi {{first_name}},</p>' +
      '<p>Wanted to make sure the proposal for the additional work made it to you and that everything in it makes sense. Sometimes these get buried in an inbox!</p>' +
      '<p>If it\'s helpful, I\'m glad to hop on a quick call to go over it together.</p>' +
      '<p>Talk soon,<br>{{sales_rep_name}}</p>',
  },
  co_day8: {
    subject: 'Still here if you\'d like to move forward on the change order',
    bodyHtml:
      '<p>Hi {{first_name}},</p>' +
      '<p>Following up again on the additional work proposal. If you\'re ready to move forward, just let me know and I\'ll get everything scheduled. If you\'d like any adjustments to the scope first, I\'m happy to revise it.</p>' +
      '<p>Looking forward to hearing from you,<br>{{sales_rep_name}}</p>',
  },
  co_day11: {
    subject: 'Keeping the additional work proposal on your radar',
    bodyHtml:
      '<p>Hi {{first_name}},</p>' +
      '<p>I don\'t want this additional work proposal to fall through the cracks, so I\'m giving it one more nudge. Whenever you\'re ready to take the next step — or if your plans have changed — just reply and let me know.</p>' +
      '<p>Thanks for your time,<br>{{sales_rep_name}}</p>',
  },
  co_day14: {
    subject: 'One last note on the additional work proposal',
    bodyHtml:
      '<p>Hi {{first_name}},</p>' +
      '<p>This will be my last check-in on the additional work proposal for now — I don\'t want to keep filling up your inbox. The offer stands whenever the timing is right for you; just reach out and we\'ll pick it back up.</p>' +
      '<p>Thanks again for working with us,<br>{{sales_rep_name}}</p>',
  },
};

function draftTemplatesByKey() {
  return DRAFT_TEMPLATES;
}

/**
 * Renders one draft template fully — subject, HTML body, and plain-text
 * alternative — reusing the EXACT same token-substitution/compliance-
 * footer/HTML-to-text logic the real, approved templates use, so the
 * preview faithfully represents what a real send would eventually look
 * like once this content (or an edited version of it) is approved and
 * saved as the real co_day* template. `unsubscribeUrl` is always a
 * placeholder here — no real sequence/token exists for draft content.
 */
async function renderDraftPreview(templateKey, { firstName = 'Jane', salesRepName = 'Alex Rodriguez' } = {}) {
  const draft = DRAFT_TEMPLATES[templateKey];
  if (!draft) throw new Error(`no draft change-order template for key: ${templateKey}`);
  const placeholderUnsubscribeUrl = 'https://crm.example.com/unsubscribe/preview-only-not-a-real-link';
  const footerHtml = await templates.buildComplianceFooterHtml(placeholderUnsubscribeUrl);
  const footerText = await templates.buildComplianceFooterText(placeholderUnsubscribeUrl);
  const bodyHtml = templates.renderTokens(draft.bodyHtml, { firstName, salesRepName });
  const subject = templates.renderTokens(draft.subject, { firstName, salesRepName });
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#1A1A2E;max-width:600px;">${bodyHtml}${footerHtml}</div>`;
  const text = `${templates.htmlBodyToPlainText(bodyHtml)}${footerText}`;
  return { templateKey, subject, html, text, source: DRAFT_SOURCE };
}

/** Full rendered preview set, in cadence order — for the admin preview endpoint. */
async function renderAllDraftPreviews(opts) {
  const previews = [];
  for (const { stepNumber, dayOffset, templateKey } of templates.ADDITIONAL_WORK_SCHEDULE) {
    const rendered = await renderDraftPreview(templateKey, opts);
    previews.push({ stepNumber, dayOffset, ...rendered });
  }
  return previews;
}

module.exports = {
  DRAFT_SOURCE,
  draftTemplatesByKey,
  renderDraftPreview,
  renderAllDraftPreviews,
};
