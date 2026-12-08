/* eslint-disable no-undef */
/**
 * emailCampaignTemplates — reusable template library + personalization +
 * compliance-footer rendering for the Email Campaigns feature.
 *
 * Deliberately a SEPARATE module from lib/estimateFollowupTemplates.js
 * (not a shared one) even though the shape (token rendering, a
 * ConfigurationError-guarded compliance footer reading the real business
 * address, an HTML->plain-text fallback) is nearly identical — this
 * codebase's own established pattern is that two independently-evolving
 * email features never share a compliance-footer implementation (see
 * lib/smsClient.js vs. the estimate-followup one), so a future wording
 * change to one can never silently affect the other.
 */
'use strict';

const db = require('../db/client');
const companyConfig = require('./companyConfig');
const crmUrl = require('./crmUrl');

class ConfigurationError extends Error {}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** {{first_name}} is the only token the holiday copy needs; kept generic/extensible for future campaigns. */
function renderTokens(text, { firstName } = {}) {
  return String(text || '').replace(/\{\{\s*first_name\s*\}\}/g, esc(firstName || 'Valued Customer'));
}

async function resolveComplianceFooterParts() {
  const cfg = await companyConfig.getCompanyConfig();
  const addressParts = [cfg.company_address, [cfg.company_city, cfg.company_state].filter(Boolean).join(', '), cfg.company_zip]
    .filter(Boolean);
  if (addressParts.length === 0) {
    throw new ConfigurationError(
      'No business mailing address is configured in Company Settings (company_address/city/state/zip) — ' +
      'required before sending a bulk email campaign. Refusing to send rather than omit it.'
    );
  }
  const companyName = cfg.company_name || cfg.legal_name || 'EC Construction Group';
  return { companyName, addressLine: addressParts.join(', ') };
}

async function buildComplianceFooterHtml(unsubscribeUrl) {
  const { companyName, addressLine } = await resolveComplianceFooterParts();
  return `
    <tr><td style="padding:18px 28px 26px 28px;background:#0B2D5C;">
      <div style="font-size:11px;line-height:1.6;color:#B8C4D9;font-family:Arial,Helvetica,sans-serif;text-align:center;">
        <div>${esc(companyName)} &middot; ${esc(addressLine)}</div>
        <div style="margin-top:4px;">
          <a href="${esc(unsubscribeUrl)}" style="color:#D9C27A;text-decoration:underline;">Unsubscribe from future emails</a>
        </div>
      </div>
    </td></tr>`;
}

async function buildComplianceFooterText(unsubscribeUrl) {
  const { companyName, addressLine } = await resolveComplianceFooterParts();
  return (
    `\n\n--\n${companyName} · ${addressLine}\n` +
    `Unsubscribe from future emails: ${unsubscribeUrl}`
  );
}

// ── Template CRUD (reusable library — "Create and reuse email templates") ──
async function listTemplates() {
  const { rows } = await db.query(`SELECT * FROM email_campaign_templates ORDER BY created_at DESC`);
  return rows;
}

async function getTemplate(id) {
  const { rows } = await db.query(`SELECT * FROM email_campaign_templates WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function createTemplate({ name, category, subject, bodyHtml, bodyText, preheader, createdBy }) {
  const { rows } = await db.query(
    `INSERT INTO email_campaign_templates (name, category, subject, body_html, body_text, preheader, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [name, category || null, subject, bodyHtml, bodyText, preheader || null, createdBy]
  );
  return rows[0];
}

async function updateTemplate(id, { name, category, subject, bodyHtml, bodyText, preheader }) {
  const { rows } = await db.query(
    `UPDATE email_campaign_templates
       SET name = COALESCE($2, name), category = COALESCE($3, category), subject = COALESCE($4, subject),
           body_html = COALESCE($5, body_html), body_text = COALESCE($6, body_text), preheader = COALESCE($7, preheader)
       WHERE id = $1 RETURNING *`,
    [id, name ?? null, category ?? null, subject ?? null, bodyHtml ?? null, bodyText ?? null, preheader ?? null]
  );
  return rows[0] || null;
}

async function duplicateTemplate(id, { name, createdBy }) {
  const tpl = await getTemplate(id);
  if (!tpl) return null;
  return createTemplate({
    name: name || `${tpl.name} (Copy)`,
    category: tpl.category,
    subject: tpl.subject,
    bodyHtml: tpl.body_html,
    bodyText: tpl.body_text,
    preheader: tpl.preheader,
    createdBy,
  });
}

/**
 * Compose the full, ready-to-send HTML + plain-text body + subject for one
 * recipient of one campaign. Mirrors
 * lib/estimateFollowupTemplates.js#renderEmailForStep's shape (token
 * substitution, ConfigurationError-guarded compliance footer, a real
 * unsubscribe URL as literal text in the plain-text version) but for a
 * campaign's own stored content rather than a versioned sequence step.
 *
 * `bodyHtml`/`bodyText` may optionally contain a literal
 * `{{compliance_footer_html}}`/`{{compliance_footer_text}}` placeholder to
 * control exactly where the footer is inserted (the holiday template uses
 * this to place it inside its own card as a matching navy band); when
 * absent, the footer is simply appended at the end — so a generic,
 * hand-typed future campaign body still gets a compliant footer with zero
 * extra authoring effort.
 */
async function renderCampaignEmail({ subject, bodyHtml, bodyText, firstName, unsubscribeUrl }) {
  const footerHtml = await buildComplianceFooterHtml(unsubscribeUrl);
  const footerText = await buildComplianceFooterText(unsubscribeUrl);

  const renderedSubject = renderTokens(subject, { firstName });
  let html = renderTokens(bodyHtml, { firstName });
  if (html.includes('{{compliance_footer_html}}')) {
    html = html.replace('{{compliance_footer_html}}', footerHtml);
  } else if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, `${footerHtml}</body>`);
  } else {
    html = `${html}${footerHtml}`;
  }
  let text = renderTokens(bodyText, { firstName });
  text = text.includes('{{compliance_footer_text}}')
    ? text.replace('{{compliance_footer_text}}', footerText)
    : `${text}${footerText}`;

  return { subject: renderedSubject, html, text };
}

module.exports = {
  ConfigurationError,
  esc,
  renderTokens,
  renderCampaignEmail,
  resolveComplianceFooterParts,
  buildComplianceFooterHtml,
  buildComplianceFooterText,
  listTemplates,
  getTemplate,
  createTemplate,
  updateTemplate,
  duplicateTemplate,
};
