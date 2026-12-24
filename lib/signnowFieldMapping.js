/* eslint-disable no-undef */
'use strict';

/**
 * signnowFieldMapping — admin-configurable CRM -> SignNow template field
 * mapping layer (CRM STABILITY PHASE, completion pass, Section A).
 *
 * BACKGROUND: SignNow's documented public REST API has no persistent
 * "Contacts" resource (confirmed via docs.signnow.com's own reference
 * categories — User/OAuth/Document/Template/Folder/Document Group/Webhook/
 * Embedded; the Help Center describes Contacts as a web-app-only concept).
 * The already-working field-invite flow (lib/signnowClient.js#sendInvite ->
 * POST /document/{id}/invite) already supplies recipient email/name/role
 * directly, with no Contact object required — so there was nothing to
 * "sync" there. The genuinely missing piece was CRM data -> template TEXT
 * fields (name, address, phone, project amount, etc.), so staff don't
 * re-type information already in the CRM. This module is that layer.
 *
 * ARCHITECTURE (CLAUDE.md requirement: "do NOT scatter SignNow template
 * field IDs throughout frontend components"):
 *   - CRM_SOURCES is the one allowlist of CRM values a mapping is allowed
 *     to read (never arbitrary/eval'd) — generic, reusable for any future
 *     template, not just the HIC.
 *   - signnow_template_field_mappings (Postgres) is the per-template,
 *     admin-configured link from a real SignNow field name to one
 *     CRM_SOURCES key, with a `required` flag.
 *   - A real HIC template's actual field names are account-specific and
 *     unknowable without live SignNow credentials (none exist in this
 *     environment) — this table starts empty; an admin fills it in via
 *     the SignNow settings UI once a template's live fields can be seen
 *     (GET /api/v1/signnow/field-mappings/:templateId after a first
 *     Prepare shows the document's actual current field names).
 *
 * This is a PURE, side-effect-free data-resolution layer except for the
 * mapping CRUD functions, which only touch
 * signnow_template_field_mappings — never lead/deal data.
 */
const { query } = require('../db/client');
const { dateOnlyLiteral } = require('./dealTimeline');

// Allowlisted CRM sources a template field may be mapped to. Add new
// entries here only — never let a mapping row reach into arbitrary CRM
// data. `get(ctx)` must be a pure function of { lead, deal, company, overrides }.
// `company` is a pre-fetched lib/companyConfig.js#getCompanyConfig() snapshot
// (fetched once by the caller route — this module stays side-effect-free
// and never calls companyConfig itself). `overrides` is a small, explicit,
// caller-supplied object for the rare field that is NOT sourced from
// existing CRM data at all — e.g. the Notice of Completion workflow's
// "project completion date," a value a rep picks/edits at document-
// creation time, never stored anywhere else in the CRM beforehand (see
// routes/signnow.js's `field_overrides` request parameter). Never
// arbitrary — only the exact keys named below are ever read from it.
const CRM_SOURCES = Object.freeze({
  lead_first_name: { label: 'Customer First Name', get: (ctx) => ctx.lead?.first_name || '' },
  lead_last_name: { label: 'Customer Last Name', get: (ctx) => ctx.lead?.last_name || '' },
  lead_full_name: { label: 'Customer Full Name', get: (ctx) => `${ctx.lead?.first_name || ''} ${ctx.lead?.last_name || ''}`.trim() },
  lead_email: { label: 'Customer Email', get: (ctx) => ctx.lead?.email || '' },
  lead_phone: { label: 'Customer Phone', get: (ctx) => ctx.lead?.phone || '' },
  lead_street_address: { label: 'Street Address', get: (ctx) => ctx.lead?.property_address || '' },
  lead_city: { label: 'City', get: (ctx) => ctx.lead?.city || '' },
  lead_state: { label: 'State', get: (ctx) => ctx.lead?.state || '' },
  lead_zip: { label: 'ZIP', get: (ctx) => ctx.lead?.zip || '' },
  job_address_full: {
    label: 'Job / Project Address (full)',
    get: (ctx) => [ctx.lead?.property_address, ctx.lead?.city, ctx.lead?.state, ctx.lead?.zip].filter(Boolean).join(', '),
  },
  deal_project_name: { label: 'Project / Deal Name', get: (ctx) => ctx.deal?.name || '' },
  deal_amount: { label: 'Contract / Project Amount', get: (ctx) => (ctx.deal?.amount != null ? String(ctx.deal.amount) : '') },
  deal_sold_date: {
    label: 'Sold Date',
    get: (ctx) => (ctx.deal?.sold_date ? new Date(ctx.deal.sold_date).toISOString().slice(0, 10) : ''),
  },
  today_date: { label: "Today's Date", get: () => new Date().toISOString().slice(0, 10) },
  // Company identity — reused, never duplicated, from the SAME
  // lib/companyConfig.js fields the branded estimate PDF generator
  // already reads (see lib/brandedEstimatePdf.js) — this is the one
  // installation-wide source of truth for company name/address/phone/
  // license number, never a hardcoded literal.
  company_name: { label: 'Company Name', get: (ctx) => ctx.company?.company_name || '' },
  company_address: { label: 'Company Address', get: (ctx) => ctx.company?.company_address || '' },
  company_phone: { label: 'Company Phone', get: (ctx) => ctx.company?.company_phone || '' },
  company_license_number: { label: 'Company Contractor License Number', get: (ctx) => ctx.company?.contractor_license_number || '' },
  // Combined "Company Name, Lic. #<number>" — some templates print a single
  // blank for both (e.g. the Senior Client Waiver's "Company Name &
  // License #:" line) rather than two separate blanks. Degrades to just
  // whichever half is actually on file, never a stray ", Lic. #" with
  // nothing after it.
  company_name_and_license: {
    label: 'Company Name & License #',
    get: (ctx) => {
      const name = ctx.company?.company_name || '';
      const lic = ctx.company?.contractor_license_number || '';
      if (name && lic) return `${name}, Lic. #${lic}`;
      return name || (lic ? `Lic. #${lic}` : '');
    },
  },
  // Assigned rep's display name — reads the SAME `owners` FK join
  // lib/leadResolver.js#resolveLeadByIdentifier already attaches to every
  // lead it resolves (`owner_display_name`), never a heuristic
  // reconstruction. Falls back to the owner's email only when no display
  // name is on file, and finally blank for an unowned lead — never
  // guesses a name.
  assigned_rep_name: {
    label: "Assigned Rep's Name",
    get: (ctx) => ctx.lead?.owner_display_name || ctx.lead?.owner_email || '',
  },
  // Project Completion Date: prefers the deal's own actual completion
  // date (deals.work_end_date, a plain DATE column) — read via
  // dateOnlyLiteral() so it is never run through any timezone conversion
  // (a DATE column has no time-of-day to convert; CLAUDE.md's own
  // DATE-vs-timestamp rule). An explicit override (the rep correcting/
  // entering a date at creation time, e.g. when work_end_date isn't set
  // yet) always takes precedence when supplied. Never defaults to
  // "today" — a document prepared before the real completion date is
  // known should show that date BLANK, not an incorrect guess.
  completion_date: {
    label: 'Project Completion Date',
    get: (ctx) => ctx.overrides?.completion_date || dateOnlyLiteral(ctx.deal?.work_end_date) || '',
  },
  // Job Description: a fallback CHAIN, never a single source — per
  // explicit product requirement ("use the existing project description
  // or scope of work... if the detailed scope is unavailable, use the
  // existing project name or job type... only request manual input when
  // the information genuinely does not exist"). Order: an explicit
  // override (rep-entered at creation time) > deals.description (the
  // genuine scope-of-work text, when a rep has entered one) >
  // deals.project_type (a real, already-captured "job type" field,
  // e.g. "Other, Fence") > deals.name (every deal has one — `name` is
  // NOT NULL in the schema — so this is the last-resort, always-available
  // fallback, never a fabricated value: it's the deal's own real name).
  job_description: {
    label: 'Job / Scope of Work Description',
    get: (ctx) => ctx.overrides?.job_description || ctx.deal?.description || ctx.deal?.project_type || ctx.deal?.name || '',
  },
});

function listCrmSources() {
  return Object.entries(CRM_SOURCES).map(([key, v]) => ({ key, label: v.label }));
}

/** All configured field mappings for one template, in creation order. */
async function getMappingsForTemplate(templateId) {
  const { rows } = await query(
    `SELECT id, template_id, signnow_field_name, field_label, crm_source, required, created_at, updated_at
     FROM signnow_template_field_mappings WHERE template_id = $1 ORDER BY created_at ASC`,
    [templateId]
  );
  return rows;
}

/**
 * Replace ALL mappings for a template with the given list (admin save).
 * Validates every crm_source against the allowlist before writing anything
 * — a typo'd source must never silently become a no-op mapping.
 */
async function setMappingsForTemplate(templateId, mappings) {
  if (!templateId) throw new Error('templateId required');
  const list = Array.isArray(mappings) ? mappings : [];
  for (const m of list) {
    if (!m.signnow_field_name) throw new Error('each mapping requires signnow_field_name');
    if (!CRM_SOURCES[m.crm_source]) throw new Error(`unknown crm_source: ${m.crm_source}`);
  }
  const client = await require('../db/client').pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM signnow_template_field_mappings WHERE template_id = $1', [templateId]);
    for (const m of list) {
      await client.query(
        `INSERT INTO signnow_template_field_mappings
           (template_id, signnow_field_name, field_label, crm_source, required)
         VALUES ($1, $2, $3, $4, $5)`,
        [templateId, m.signnow_field_name, m.field_label || CRM_SOURCES[m.crm_source].label, m.crm_source, !!m.required]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return getMappingsForTemplate(templateId);
}

/**
 * Resolve a template's configured mappings against actual CRM data (lead,
 * optional deal), WITHOUT making any SignNow API call — this is the
 * pre-flight validator required by Section A2: "the CRM must identify
 * exactly what is missing BEFORE creating a malformed contract."
 *
 * Returns:
 *   { missing: [{ signnow_field_name, field_label }],   // required + empty
 *     resolved: [{ signnow_field_name, value }] }        // every mapped value (incl. optional empties, which the caller omits from prefill)
 */
function resolveMappingValues(mappings, ctx) {
  const missing = [];
  const resolved = [];
  for (const m of mappings || []) {
    const source = CRM_SOURCES[m.crm_source];
    const value = source ? String(source.get(ctx) || '').trim() : '';
    resolved.push({ signnow_field_name: m.signnow_field_name, value });
    if (m.required && !value) {
      missing.push({ signnow_field_name: m.signnow_field_name, field_label: m.field_label || m.signnow_field_name });
    }
  }
  return { missing, resolved };
}

/**
 * findIdentityRisks — pure, side-effect-free detector for the "wrong
 * customer's data on a new document" defect class (production incident,
 * November 2026: a Notice of Completion prepared for Ali & Mohemmed Lalani
 * displayed a PRIOR customer's name/address/job description instead).
 *
 * ROOT CAUSE this guards against: `POST /template/{id}/copy` always returns
 * a genuinely NEW document id — this codebase never reuses a document id or
 * another lead's recipient data. But if the SignNow TEMPLATE itself was
 * created via SignNow's own "Make Template from Document" feature from an
 * already-filled-in document, every copy inherits that prior document's
 * text-field VALUES as its starting content. Any field this installation
 * has no configured mapping for (or whose mapping's resolved value doesn't
 * match what's actually on the live document) silently keeps that stale,
 * wrong-customer content — invisible to admins because, before this fix,
 * nothing in this codebase ever read a field's current VALUE, only its
 * name (see lib/signnowClient.js#getDocumentFields's `value` property).
 *
 * @param {Array<{signnow_field_name: string, crm_source: string}>} mappings - this template's configured mappings
 * @param {Array<{signnow_field_name: string, value: string}>} resolved - resolveMappingValues()'s own `resolved` output
 * @param {Array<{name: string, value: *}>} liveFields - signnowClient.getDocumentFields()'s `fields`
 * @returns {Array<{field_name: string, kind: 'unmapped_content'|'mismatch', expected: string|null, current: string}>}
 */
function findIdentityRisks(mappings, resolved, liveFields) {
  const mappedNames = new Set((mappings || []).map((m) => m.signnow_field_name));
  const expectedByName = new Map((resolved || []).map((r) => [r.signnow_field_name, r.value]));
  const risks = [];
  for (const f of liveFields || []) {
    const current = f.value == null ? '' : String(f.value).trim();
    if (!current) continue; // blank fields carry no risk either way
    if (!mappedNames.has(f.name)) {
      // No mapping exists for this field at all, yet it already has
      // non-blank content — the template-inherited-stale-data signature.
      risks.push({ field_name: f.name, kind: 'unmapped_content', expected: null, current });
      continue;
    }
    const expected = expectedByName.get(f.name) || '';
    if (expected && current !== expected) {
      // A mapping exists and resolved to a real value, but the live
      // document's current value is something else — either prefill
      // silently failed, or the field already held different content
      // that prefill (which never overwrites blindly outside this check)
      // left in place.
      risks.push({ field_name: f.name, kind: 'mismatch', expected, current });
    }
  }
  return risks;
}

module.exports = {
  CRM_SOURCES,
  listCrmSources,
  getMappingsForTemplate,
  setMappingsForTemplate,
  resolveMappingValues,
  findIdentityRisks,
};
