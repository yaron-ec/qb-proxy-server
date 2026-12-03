/* eslint-disable no-undef */
/**
 * estimateFollowupTemplates — the six editable, versioned email bodies for
 * the automated 14-day estimate follow-up sequence, plus rendering and the
 * CAN-SPAM compliance footer.
 *
 * Storage: estimate_followup_templates (db/migrations/2026-70-estimate-
 * followup-sequence.sql), seeded with the business owner's own exact given
 * wording at version 1 (not Claude-authored — same "one-time approval
 * record" precedent as lib/smsTemplates.js). Editing a template
 * (saveTemplateVersion) NEVER mutates an existing row — it inserts a new
 * version and flips which one is_active, so the exact wording actually
 * sent to any given customer is always reconstructable from history.
 *
 * Rendering is deliberately NOT wrapped in lib/emailTemplates.js's branded
 * logo/banner shell. These six messages are written in first person as a
 * personal note from the assigned sales rep — a corporate banner would
 * undercut exactly the tone the given wording is going for. Only a small,
 * unobtrusive compliance block (physical mailing address + unsubscribe
 * link, required by CAN-SPAM for this kind of promotional follow-up) is
 * appended at render time, never baked into body_html, so editing the
 * company's address in Company Settings never requires a new template
 * version.
 *
 * The compliance footer's address is read from company_settings via
 * lib/companyConfig.js — NEVER invented. If no address is configured,
 * rendering throws ConfigurationError rather than silently sending a
 * non-compliant email; lib/estimateFollowupEngine.js treats this as a
 * blocking configuration prerequisite, surfaced in the dry-run report and
 * admin overview, not a per-lead failure.
 */
'use strict';

const db = require('../db/client');
const companyConfig = require('./companyConfig');

// Order matters: this is the canonical 6-step cadence every sequence is
// built from. day_offset is calendar days after the verified
// estimate-sent instant, in the installation's configured timezone.
const DEFAULT_SCHEDULE = [
  { stepNumber: 1, dayOffset: 1, templateKey: 'day1' },
  { stepNumber: 2, dayOffset: 3, templateKey: 'day3' },
  { stepNumber: 3, dayOffset: 5, templateKey: 'day5' },
  { stepNumber: 4, dayOffset: 8, templateKey: 'day8' },
  { stepNumber: 5, dayOffset: 11, templateKey: 'day11' },
  { stepNumber: 6, dayOffset: 14, templateKey: 'day14' },
];

// December 2026 "Fully Automatic Estimate and Change Order Follow-Up"
// business directive §8 — a SEPARATE, context-appropriate 6-email set for
// an 'additional_work' proposal (a change order/addendum issued after the
// lead's original sale), same Day 1/3/5/8/11/14 cadence, DISTINCT
// template_key namespace so it can never collide with or be confused for
// the original-sale wording in the shared estimate_followup_templates
// table. These keys are intentionally NOT SEEDED with any content by any
// migration — see lib/changeOrderFollowupTemplates.js for the DRAFT
// wording awaiting owner review/approval. Until a human explicitly saves
// real, approved content under one of these keys (via the SAME template
// editor/saveTemplateVersion mechanism the original 6 already use),
// getActiveTemplate() returns null and renderEmailForStep() throws "no
// active template for key" — the EXACT same missing-template safety
// behavior this module has always had — which is what makes "do not
// activate/publish unapproved templates" true by construction, not by a
// separate approval flag that could itself be forgotten or bypassed.
const ADDITIONAL_WORK_SCHEDULE = [
  { stepNumber: 1, dayOffset: 1, templateKey: 'co_day1' },
  { stepNumber: 2, dayOffset: 3, templateKey: 'co_day3' },
  { stepNumber: 3, dayOffset: 5, templateKey: 'co_day5' },
  { stepNumber: 4, dayOffset: 8, templateKey: 'co_day8' },
  { stepNumber: 5, dayOffset: 11, templateKey: 'co_day11' },
  { stepNumber: 6, dayOffset: 14, templateKey: 'co_day14' },
];

const TEMPLATE_KEYS = [...DEFAULT_SCHEDULE, ...ADDITIONAL_WORK_SCHEDULE].map((s) => s.templateKey);
const ADDITIONAL_WORK_TEMPLATE_KEYS = ADDITIONAL_WORK_SCHEDULE.map((s) => s.templateKey);

class ConfigurationError extends Error {}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The currently-active version of one template. Null if somehow missing. */
async function getActiveTemplate(templateKey) {
  const { rows } = await db.query(
    `SELECT * FROM estimate_followup_templates WHERE template_key = $1 AND is_active = TRUE`,
    [templateKey]
  );
  return rows[0] || null;
}

/** All six active templates, in cadence order. */
async function listActiveTemplates() {
  const { rows } = await db.query(
    `SELECT * FROM estimate_followup_templates WHERE is_active = TRUE`
  );
  const byKey = new Map(rows.map((r) => [r.template_key, r]));
  // Both schedules together — `proposalRole` on each entry is what the
  // admin Templates tab groups/labels by, so the (currently unseeded,
  // awaiting-approval) change-order set is visibly distinct from the
  // live original-sale set rather than silently missing from the list.
  return [
    ...DEFAULT_SCHEDULE.map((s) => ({ ...s, proposalRole: 'original_sale', template: byKey.get(s.templateKey) || null })),
    ...ADDITIONAL_WORK_SCHEDULE.map((s) => ({ ...s, proposalRole: 'additional_work', template: byKey.get(s.templateKey) || null })),
  ];
}

/** The correct 6-step schedule for a given enrollment's proposal role. */
function scheduleForRole(proposalRole) {
  return proposalRole === 'additional_work' ? ADDITIONAL_WORK_SCHEDULE : DEFAULT_SCHEDULE;
}

/** Full version history for one template key, newest first. */
async function getTemplateHistory(templateKey) {
  const { rows } = await db.query(
    `SELECT * FROM estimate_followup_templates WHERE template_key = $1 ORDER BY version DESC`,
    [templateKey]
  );
  return rows;
}

/**
 * Save a new, active version of a template. Never mutates an existing row.
 * Transaction: insert version = max(version)+1 with is_active=true, flip
 * the previously-active row (if any) to is_active=false.
 */
async function saveTemplateVersion({ templateKey, subject, bodyHtml, createdBy }) {
  if (!TEMPLATE_KEYS.includes(templateKey)) throw new Error(`unknown template key: ${templateKey}`);
  if (!subject || !subject.trim()) throw new Error('subject is required');
  if (!bodyHtml || !bodyHtml.trim()) throw new Error('bodyHtml is required');

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    // Postgres refuses FOR UPDATE combined with an aggregate (MAX) — this
    // previously threw "FOR UPDATE is not allowed with aggregate
    // functions" on every real call, undetected until a real-Postgres
    // integration test (this work's own co_day1 approval test) finally
    // exercised this function against real Postgres rather than a stub
    // (test/estimateFollowupTemplates.test.js's own saveTemplateVersion
    // tests all use a fully-stubbed db.pool, which never executes real
    // SQL — exactly the "a test that stubs the query can never catch an
    // invalid query" gap this codebase has already paid for once with
    // lib/qbInboundSync.js#setCursorRow). Fixed: lock the actual latest
    // ROW (if any), never an aggregate over rows.
    const { rows: latestRows } = await client.query(
      `SELECT version FROM estimate_followup_templates WHERE template_key = $1 ORDER BY version DESC LIMIT 1 FOR UPDATE`,
      [templateKey]
    );
    const nextVersion = (latestRows[0] ? Number(latestRows[0].version) : 0) + 1;
    await client.query(
      `UPDATE estimate_followup_templates SET is_active = FALSE WHERE template_key = $1 AND is_active = TRUE`,
      [templateKey]
    );
    const { rows } = await client.query(
      `INSERT INTO estimate_followup_templates (template_key, version, subject, body_html, is_active, created_by)
       VALUES ($1, $2, $3, $4, TRUE, $5) RETURNING *`,
      [templateKey, nextVersion, subject.trim(), bodyHtml, createdBy || null]
    );
    await client.query('COMMIT');
    return rows[0];
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/** Replace {{first_name}} / {{sales_rep_name}} tokens — both HTML-escaped. */
function renderTokens(text, { firstName, salesRepName }) {
  return String(text || '')
    .replace(/\{\{\s*first_name\s*\}\}/g, esc(firstName || 'there'))
    .replace(/\{\{\s*sales_rep_name\s*\}\}/g, esc(salesRepName || 'Your EC Construction Group Representative'));
}

/**
 * Shared address/company-name resolution behind BOTH compliance-footer
 * renderers (html + text) — a single place that throws ConfigurationError
 * (never invents an address) so the two renditions can never silently
 * drift into reporting a different address, or one throwing while the
 * other doesn't.
 */
async function resolveComplianceFooterParts() {
  const cfg = await companyConfig.getCompanyConfig();
  const addressParts = [cfg.company_address, [cfg.company_city, cfg.company_state].filter(Boolean).join(', '), cfg.company_zip]
    .filter(Boolean);
  if (addressParts.length === 0) {
    throw new ConfigurationError(
      'No business mailing address is configured in Company Settings (company_address/city/state/zip) — ' +
      'required by CAN-SPAM for this promotional follow-up sequence. Refusing to send rather than omit it.'
    );
  }
  const companyName = cfg.company_name || cfg.legal_name || 'EC Construction Group';
  return { companyName, addressLine: addressParts.join(', ') };
}

/**
 * Build the CAN-SPAM compliance block: real physical mailing address (never
 * invented — throws ConfigurationError if unset) + a working unsubscribe
 * link. Deliberately small/unobtrusive (gray, small text) so it reads as
 * a standard footer, not as marketing chrome, consistent with the personal
 * tone of the message above it.
 */
async function buildComplianceFooterHtml(unsubscribeUrl) {
  const { companyName, addressLine } = await resolveComplianceFooterParts();
  return `
    <div style="margin-top:28px;padding-top:14px;border-top:1px solid #E2E2E2;font-size:11px;line-height:1.5;color:#8A8A8A;font-family:Arial,sans-serif;">
      <div>${esc(companyName)} &middot; ${esc(addressLine)}</div>
      <div>You are receiving this because you requested an estimate from us. <a href="${esc(unsubscribeUrl)}" style="color:#8A8A8A;text-decoration:underline;">Unsubscribe from these follow-up emails</a>.</div>
    </div>`;
}

/**
 * Plain-text equivalent of buildComplianceFooterHtml — same address/company
 * name resolution (throws the SAME ConfigurationError under the SAME
 * condition), rendered as a readable plain-text block with the real
 * unsubscribe URL spelled out (a plain-text email has no clickable link
 * markup, so the destination must be visible as literal text).
 */
async function buildComplianceFooterText(unsubscribeUrl) {
  const { companyName, addressLine } = await resolveComplianceFooterParts();
  return (
    `\n\n--\n${companyName} · ${addressLine}\n` +
    `You are receiving this because you requested an estimate from us.\n` +
    `Unsubscribe from these follow-up emails: ${unsubscribeUrl}`
  );
}

const HTML_ENTITY_MAP = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", middot: '·', nbsp: ' ' };
function decodeHtmlEntities(s) {
  return String(s == null ? '' : s).replace(/&(#39|amp|lt|gt|quot|apos|middot|nbsp);/g, (m, k) => (k in HTML_ENTITY_MAP ? HTML_ENTITY_MAP[k] : m));
}

/**
 * Converts one of the six approved, HTML-escaped template bodies into a
 * readable plain-text rendition — preserving the actual approved wording
 * (never re-worded), paragraph breaks, and any link text + its real
 * destination URL (an anchor becomes "link text (https://...)", since
 * plain text has no clickable markup). Deliberately specific to THIS
 * module's own template shape (plain <p>/<br>/<a> tags only, no tables or
 * nested structure) — not a general-purpose HTML-to-text library, since
 * these six bodies are simple by design and a general converter would be
 * unused complexity for content this codebase itself controls and never
 * lets a customer or a WYSIWYG editor inject arbitrary markup into.
 */
function htmlBodyToPlainText(html) {
  const withLinks = String(html || '').replace(
    /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi,
    (m, href, inner) => `${decodeHtmlEntities(inner.replace(/<[^>]+>/g, ''))} (${href})`
  );
  return decodeHtmlEntities(
    withLinks
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<\/div>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Compose the full, ready-to-send HTML body + subject + plain-text
 * alternative for one step. Throws ConfigurationError (never a generic
 * Error) when the business address is unset, so callers can distinguish
 * "fix Company Settings" from an ordinary per-send failure.
 *
 * The plain-text alternative (`text`) is the REAL approved body (same
 * {{first_name}}/{{sales_rep_name}} substitution, same wording — never
 * re-worded or shortened), the sales rep's name as the signature (already
 * part of the approved body's own closing line), the real mailing address,
 * and the real unsubscribe URL as literal text — never a generic
 * placeholder. This is what an email client without HTML rendering (or a
 * user who prefers plain text) actually sees.
 */
async function renderEmailForStep({ templateKey, firstName, salesRepName, unsubscribeUrl }) {
  const tpl = await getActiveTemplate(templateKey);
  if (!tpl) throw new Error(`no active template for key: ${templateKey}`);
  const footerHtml = await buildComplianceFooterHtml(unsubscribeUrl);
  const footerText = await buildComplianceFooterText(unsubscribeUrl);
  const bodyHtml = renderTokens(tpl.body_html, { firstName, salesRepName });
  const subject = renderTokens(tpl.subject, { firstName, salesRepName });
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#1A1A2E;max-width:600px;">${bodyHtml}${footerHtml}</div>`;
  const text = `${htmlBodyToPlainText(bodyHtml)}${footerText}`;
  return { subject, html, text, templateVersion: tpl.version };
}

module.exports = {
  DEFAULT_SCHEDULE,
  ADDITIONAL_WORK_SCHEDULE,
  ADDITIONAL_WORK_TEMPLATE_KEYS,
  TEMPLATE_KEYS,
  ConfigurationError,
  scheduleForRole,
  getActiveTemplate,
  listActiveTemplates,
  getTemplateHistory,
  saveTemplateVersion,
  renderTokens,
  buildComplianceFooterHtml,
  buildComplianceFooterText,
  htmlBodyToPlainText,
  renderEmailForStep,
};
