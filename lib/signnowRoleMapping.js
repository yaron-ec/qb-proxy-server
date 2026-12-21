/* eslint-disable no-undef */
'use strict';

/**
 * signnowRoleMapping — admin-configurable SignNow template ROLE -> CRM
 * recipient mapping layer.
 *
 * ROOT CAUSE this module fixes: lib/signnowClient.js#sendInvite always sent
 * `role: 'Signer 1'` for every invite, in every template, unconditionally.
 * A live, read-only audit of this account's real SignNow templates
 * (scripts/auditSignnowRolesAndRecipients.js, run against production)
 * confirmed none of the 5 real templates has a role named "Signer 1" at
 * all — real role names are things like "Yaron Drilevich", "Recipient 1",
 * "Recipient 2", and (on the Notice of Completion template specifically) a
 * role literally named after what looks like a stale, unrelated person's
 * own email address. An invite whose `role` string doesn't exactly match
 * one of the document's own real role names never binds the recipient to
 * that role's signature/initial fields — SignNow still "accepts" the
 * invite, but the signer shows up with nothing assigned, which is exactly
 * why an admin has had to open SignNow and manually configure recipients
 * every time (production example: Bruce Nelson's Notice of Completion).
 *
 * DESIGN DECISION (explicit, per product sign-off on the legal-document
 * stakes here — these are contracts/legal notices, not cosmetic UI):
 * role -> recipient mapping is NEVER auto-applied from a name-matching
 * heuristic alone. A template is only eligible for fully-automatic,
 * zero-manual-entry recipient building once an admin has explicitly
 * reviewed and saved a mapping for EVERY role that template defines — see
 * isFullyConfigured() below. suggestRoleMapping() below is used ONLY to
 * pre-fill the admin's one-time review screen with a sensible starting
 * guess; it is never called by the /prepare send path.
 *
 * A role's NAME string is used PURELY as an opaque matching key against
 * SignNow's own role-name string — this module and its callers must NEVER
 * read an email address or a display name out of a role's own `name`
 * field (the stale-email-as-role-name finding above is exactly why: that
 * string must never be treated as "the email to invite").
 */
const { query } = require('../db/client');

// 'company_no_signature' (added for the Notice of Completion workflow,
// per explicit product requirement: "only the customer is required to
// sign; the Company role must not require any manual action or
// signature") is DELIBERATELY DISTINCT from 'company_rep' — a role mapped
// to it is NEVER invited at all (see resolveRecipientsForRoles below),
// never requires a configured company-signer email, and can never block
// /prepare on a missing identity. 'company_rep' is kept exactly as-is for
// any template that genuinely needs a company representative to actually
// sign (e.g. a two-signature contract) — this is an addition, not a
// replacement.
const CRM_ROLES = Object.freeze(['customer', 'company_rep', 'company_no_signature']);

/** All configured role mappings for one template, in creation order. */
async function getRoleMappingsForTemplate(templateId) {
  const { rows } = await query(
    `SELECT id, template_id, signnow_role_name, display_label, crm_role, signing_order, created_at, updated_at
     FROM signnow_template_role_mappings WHERE template_id = $1 ORDER BY created_at ASC`,
    [templateId]
  );
  return rows;
}

/**
 * Replace ALL role mappings for a template with the given list (admin
 * save) — the same "validate everything before writing anything, replace
 * atomically" shape lib/signnowFieldMapping.js#setMappingsForTemplate
 * already uses for text-field mappings.
 */
async function setRoleMappingsForTemplate(templateId, mappings) {
  if (!templateId) throw new Error('templateId required');
  const list = Array.isArray(mappings) ? mappings : [];
  for (const m of list) {
    if (!m.signnow_role_name) throw new Error('each mapping requires signnow_role_name');
    if (!CRM_ROLES.includes(m.crm_role)) throw new Error(`unknown crm_role: ${m.crm_role}`);
  }
  const client = await require('../db/client').pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM signnow_template_role_mappings WHERE template_id = $1', [templateId]);
    for (const m of list) {
      await client.query(
        `INSERT INTO signnow_template_role_mappings
           (template_id, signnow_role_name, display_label, crm_role, signing_order)
         VALUES ($1, $2, $3, $4, $5)`,
        [templateId, m.signnow_role_name, m.display_label || m.signnow_role_name, m.crm_role, m.signing_order || null]
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  return getRoleMappingsForTemplate(templateId);
}

/**
 * Pre-fill suggestion ONLY — never auto-applied. For each live role,
 * suggests 'company_rep' when the role's name case-insensitively matches
 * the installation's configured company-signer name (never a hardcoded
 * person's name — this installation's own Company Settings value), and
 * suggests 'customer' when a template has exactly one role (the
 * overwhelmingly common single-signer case). Anything else returns no
 * suggestion at all (null) — a multi-role template with no name match is
 * genuinely ambiguous (e.g. an applicant + co-applicant on a finance
 * application) and must be a deliberate admin choice, never a guess.
 *
 * @param {Array<{name: string, signing_order: string}>} roles
 * @param {string|null} companySignerName
 * @returns {Array<{signnow_role_name: string, signing_order: string, suggested_crm_role: 'customer'|'company_rep'|null}>}
 */
function suggestRoleMappings(roles, companySignerName) {
  const list = Array.isArray(roles) ? roles : [];
  const normalizedSignerName = (companySignerName || '').trim().toLowerCase();
  return list.map((r) => {
    const normalizedRoleName = (r.name || '').trim().toLowerCase();
    let suggested = null;
    if (normalizedSignerName && normalizedRoleName === normalizedSignerName) {
      suggested = 'company_rep';
    } else if (normalizedRoleName === 'customer') {
      // A role literally NAMED "Customer" — the clean, generic naming this
      // feature was built for (Notice of Completion's own two roles are
      // exactly "Company"/"Customer", with no pre-assigned identity) — is
      // an unambiguous, name-based match distinct from the single-role
      // heuristic below, which still applies to older, differently-named
      // single-role templates.
      suggested = 'customer';
    } else if (normalizedRoleName === 'company') {
      // Likewise, a role literally named "Company" (as opposed to a real
      // person's name matching companySignerName above) suggests the
      // never-invited, no-signature-required mapping by default — the
      // admin's one-time review can still override this to 'company_rep'
      // if a given template genuinely needs that role to sign.
      suggested = 'company_no_signature';
    } else if (list.length === 1) {
      suggested = 'customer';
    }
    return { signnow_role_name: r.name, signing_order: r.signing_order || null, suggested_crm_role: suggested };
  });
}

/**
 * True only when EVERY live role on the document/template has a saved
 * mapping. A partially-configured template is treated identically to a
 * completely unconfigured one by the /prepare route — there is no
 * "half-automatic" state, since a role left out would otherwise get no
 * recipient at all with no obvious explanation.
 */
function isFullyConfigured(liveRoles, savedMappings) {
  const mappedNames = new Set((savedMappings || []).map((m) => m.signnow_role_name));
  return (liveRoles || []).length > 0 && (liveRoles || []).every((r) => mappedNames.has(r.name));
}

/**
 * Resolve a fully-configured template's live roles into a ready-to-invite
 * signer list, using CRM data for 'customer' and the configured company
 * signer identity for 'company_rep'. Returns errors (never throws) for a
 * genuinely missing identity, so the caller can report a clear, actionable
 * message instead of silently sending a partial/empty recipient list.
 *
 * @param {Array<{name: string, signing_order: string}>} liveRoles
 * @param {Array} savedMappings
 * @param {{ lead: object, companySigner: { name: string|null, email: string|null } }} ctx
 * @returns {{ signers: Array<{email, name, role, order}>, errors: Array<string> }}
 */
function resolveRecipientsForRoles(liveRoles, savedMappings, ctx) {
  const mappingByName = new Map((savedMappings || []).map((m) => [m.signnow_role_name, m]));
  const errors = [];
  const signers = [];
  const customerName = `${ctx.lead?.first_name || ''} ${ctx.lead?.last_name || ''}`.trim() || 'Customer';

  for (const role of liveRoles || []) {
    const mapping = mappingByName.get(role.name);
    if (!mapping) {
      errors.push(`Role "${role.name}" has no saved mapping.`);
      continue;
    }
    const order = role.signing_order ? Number(role.signing_order) : signers.length + 1;
    if (mapping.crm_role === 'customer') {
      if (!ctx.lead?.email) {
        errors.push(`Role "${mapping.display_label || role.name}" is mapped to the customer, but this lead has no email on file.`);
        continue;
      }
      signers.push({ email: ctx.lead.email, name: customerName, role: role.name, order });
    } else if (mapping.crm_role === 'company_rep') {
      if (!ctx.companySigner?.email) {
        errors.push(`Role "${mapping.display_label || role.name}" is mapped to the company representative, but no company signer email is configured (Settings -> SignNow -> Company Signer).`);
        continue;
      }
      signers.push({ email: ctx.companySigner.email, name: ctx.companySigner.name || 'Authorized Representative', role: role.name, order });
    } else if (mapping.crm_role === 'company_no_signature') {
      // Deliberately never invited, and never an error — this role
      // requires no recipient at all. Its only purpose is holding
      // already-known company text fields (name/address/phone/license),
      // which prefillTexts already fills by FIELD NAME, independent of
      // role — so skipping the invite here never leaves those fields
      // blank. The document completes once the customer alone signs.
    }
  }

  return { signers, errors };
}

/**
 * The installation's authorized company-representative signer identity
 * (signnow_company_signer — a standalone, one-row singleton table; see
 * the 2026-101 migration's header for why this is deliberately NOT a
 * column on company_settings). Never a real name/email until an admin
 * explicitly sets one.
 */
async function getCompanySignerConfig() {
  const { rows } = await query('SELECT signer_name, signer_email, updated_by, updated_at FROM signnow_company_signer LIMIT 1');
  const row = rows[0];
  return { name: row?.signer_name || null, email: row?.signer_email || null, updated_by: row?.updated_by || null, updated_at: row?.updated_at || null };
}

/** Upsert the one-row singleton. Either field may be cleared by passing null. */
async function setCompanySignerConfig({ name, email }, updatedBy) {
  await query(
    `INSERT INTO signnow_company_signer (singleton, signer_name, signer_email, updated_by, updated_at)
     VALUES (TRUE, $1, $2, $3, NOW())
     ON CONFLICT (singleton) DO UPDATE SET signer_name = $1, signer_email = $2, updated_by = $3, updated_at = NOW()`,
    [name || null, email || null, updatedBy || null]
  );
  return getCompanySignerConfig();
}

/**
 * Full orchestration: given a document's LIVE roles (as read from SignNow
 * right now) plus its template id and lead context, builds a ready-to-
 * invite signer list using that template's saved role mapping — the exact
 * same decision sequence routes/signnow.js's POST /prepare already used
 * inline to build a BRAND NEW document's signers. Extracted here so the
 * identical logic can also REPAIR an EXISTING document whose `signers`
 * column was left empty (e.g. because it was created before this
 * template's role mapping was ever configured — the real Bruce Nelson
 * Notice of Completion production case: the document was created on
 * 2026-12-18, the role mapping for this template wasn't saved until
 * 2026-12-20, so /prepare's own (now-fixed) logic never ran against a
 * configured mapping for it).
 *
 * Never throws — returns a status so a caller can report *why* no signers
 * could be resolved (still unconfigured, vs. this document's roles simply
 * couldn't be read) rather than silently leaving a document stuck.
 *
 * @param {{ liveRoles: Array<{name:string, signing_order:string}>, templateId: string, lead: object, getUserInfo?: () => Promise<{email:string, full_name:string}> }} args
 * @returns {Promise<{ signers: Array, roleMappingStatus: 'fully_configured'|'unconfigured'|'no_live_roles', unmappedRoles: Array<string>, errors: Array<string> }>}
 */
async function resolveSignersForDocument({ liveRoles, templateId, lead, getUserInfo }) {
  if (!Array.isArray(liveRoles) || liveRoles.length === 0) {
    return { signers: [], roleMappingStatus: 'no_live_roles', unmappedRoles: [], errors: [] };
  }
  const roleMappings = await getRoleMappingsForTemplate(templateId);
  if (!isFullyConfigured(liveRoles, roleMappings)) {
    const mappedNames = new Set(roleMappings.map((m) => m.signnow_role_name));
    const unmappedRoles = liveRoles.filter((r) => !mappedNames.has(r.name)).map((r) => r.name);
    return { signers: [], roleMappingStatus: 'unconfigured', unmappedRoles, errors: [] };
  }
  let companySigner = { name: null, email: null };
  const needsCompanyRep = roleMappings.some((m) => m.crm_role === 'company_rep');
  if (needsCompanyRep) {
    companySigner = await getCompanySignerConfig();
    if (!companySigner.email && typeof getUserInfo === 'function') {
      const userInfo = await getUserInfo().catch(() => null);
      if (userInfo?.email) companySigner = { name: userInfo.full_name || userInfo.first_name || null, email: userInfo.email };
    }
  }
  const resolution = resolveRecipientsForRoles(liveRoles, roleMappings, { lead, companySigner });
  return { signers: resolution.signers, roleMappingStatus: 'fully_configured', unmappedRoles: [], errors: resolution.errors };
}

module.exports = {
  CRM_ROLES,
  getRoleMappingsForTemplate,
  setRoleMappingsForTemplate,
  suggestRoleMappings,
  isFullyConfigured,
  resolveRecipientsForRoles,
  resolveSignersForDocument,
  getCompanySignerConfig,
  setCompanySignerConfig,
};
