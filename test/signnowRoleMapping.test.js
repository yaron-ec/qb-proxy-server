/* eslint-disable no-undef */
'use strict';

/**
 * signnowRoleMapping.test.js — pure unit tests for lib/signnowRoleMapping.js's
 * decision logic (suggestRoleMappings / isFullyConfigured /
 * resolveRecipientsForRoles). No database — those functions take plain
 * arrays/objects. The admin-CRUD (getRoleMappingsForTemplate/setRoleMappingsForTemplate)
 * and HTTP-route wiring are covered by test/integration/signnowRoleMapping.int.test.js
 * against a real Postgres instance.
 */
const test = require('node:test');
const assert = require('node:assert');
const {
  suggestRoleMappings,
  isFullyConfigured,
  resolveRecipientsForRoles,
  CRM_ROLES,
} = require('../lib/signnowRoleMapping');

test('CRM_ROLES is exactly customer, company_rep, and company_no_signature', () => {
  assert.deepStrictEqual(CRM_ROLES, ['customer', 'company_rep', 'company_no_signature']);
});

// ── suggestRoleMappings — pre-fill ONLY, never auto-applied ────────────────

test('suggestRoleMappings: a single-role template suggests customer', () => {
  const roles = [{ name: 'Recipient 1', signing_order: '1' }];
  const out = suggestRoleMappings(roles, null);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].suggested_crm_role, 'customer');
});

test('suggestRoleMappings: a role matching the configured company signer name (case-insensitive) suggests company_rep', () => {
  const roles = [
    { name: 'Yaron Drilevich', signing_order: '1' },
    { name: 'Lilac91304@yahoo.com', signing_order: '2' },
  ];
  const out = suggestRoleMappings(roles, 'yaron drilevich');
  const byName = Object.fromEntries(out.map((o) => [o.signnow_role_name, o.suggested_crm_role]));
  assert.strictEqual(byName['Yaron Drilevich'], 'company_rep');
  // The second role is in a 2-role template and doesn't match the signer
  // name — NEVER guessed as 'customer' just because it isn't the company
  // rep. A role literally named after a stale email is exactly the case
  // this must stay silent on.
  assert.strictEqual(byName['Lilac91304@yahoo.com'], null);
});

test('suggestRoleMappings: with no configured company signer name, a multi-role template gets no suggestions at all', () => {
  const roles = [
    { name: 'Recipient 1', signing_order: '1' },
    { name: 'Recipient 2', signing_order: '2' },
  ];
  const out = suggestRoleMappings(roles, null);
  assert.ok(out.every((o) => o.suggested_crm_role === null), 'an ambiguous multi-role template must never be guessed');
});

test('suggestRoleMappings: empty roles list returns empty suggestions, never throws', () => {
  assert.deepStrictEqual(suggestRoleMappings([], 'Someone'), []);
  assert.deepStrictEqual(suggestRoleMappings(null, 'Someone'), []);
});

test('suggestRoleMappings: a template with clean, generic "Company"/"Customer" roles (the updated Notice of Completion template) suggests company_no_signature and customer respectively', () => {
  const roles = [
    { name: 'Company', signing_order: '1' },
    { name: 'Customer', signing_order: '2' },
  ];
  const out = suggestRoleMappings(roles, null);
  const byName = Object.fromEntries(out.map((o) => [o.signnow_role_name, o.suggested_crm_role]));
  assert.strictEqual(byName.Company, 'company_no_signature');
  assert.strictEqual(byName.Customer, 'customer');
});

test('suggestRoleMappings: role-name matching is case-insensitive for the Company/Customer heuristic', () => {
  const out = suggestRoleMappings([{ name: 'company' }, { name: 'CUSTOMER' }], null);
  const byName = Object.fromEntries(out.map((o) => [o.signnow_role_name, o.suggested_crm_role]));
  assert.strictEqual(byName.company, 'company_no_signature');
  assert.strictEqual(byName.CUSTOMER, 'customer');
});

test('suggestRoleMappings: a role matching the configured company signer NAME still wins over the generic "Company" heuristic when they genuinely coincide', () => {
  // If an installation's company signer is literally named "Company" (an
  // edge case, but the signer-name match is the more specific, explicitly
  // configured signal), it should win — confirmed by checking the signer-
  // name branch runs first in the implementation.
  const out = suggestRoleMappings([{ name: 'Company' }], 'company');
  assert.strictEqual(out[0].suggested_crm_role, 'company_rep');
});

// ── isFullyConfigured ────────────────────────────────────────────────────

test('isFullyConfigured: true only when every live role has a saved mapping', () => {
  const liveRoles = [{ name: 'A' }, { name: 'B' }];
  assert.strictEqual(isFullyConfigured(liveRoles, [{ signnow_role_name: 'A' }, { signnow_role_name: 'B' }]), true);
  assert.strictEqual(isFullyConfigured(liveRoles, [{ signnow_role_name: 'A' }]), false, 'role B has no mapping');
  assert.strictEqual(isFullyConfigured(liveRoles, []), false);
});

test('isFullyConfigured: a template with zero live roles is never considered configured (nothing to resolve safely)', () => {
  assert.strictEqual(isFullyConfigured([], []), false);
  assert.strictEqual(isFullyConfigured(null, []), false);
});

test('isFullyConfigured: extra saved mappings for roles that no longer exist on the live document do not matter', () => {
  const liveRoles = [{ name: 'A' }];
  assert.strictEqual(isFullyConfigured(liveRoles, [{ signnow_role_name: 'A' }, { signnow_role_name: 'StaleRoleNoLongerOnDoc' }]), true);
});

// ── resolveRecipientsForRoles — the actual recipient-building logic ────────

test('resolveRecipientsForRoles: builds a correct multi-recipient list for a 2-role template (customer + company_rep)', () => {
  const liveRoles = [
    { name: 'Yaron Drilevich', signing_order: '1' },
    { name: 'Lilac91304@yahoo.com', signing_order: '2' },
  ];
  const savedMappings = [
    { signnow_role_name: 'Yaron Drilevich', display_label: 'Company Representative', crm_role: 'company_rep' },
    { signnow_role_name: 'Lilac91304@yahoo.com', display_label: 'Property Owner', crm_role: 'customer' },
  ];
  const ctx = {
    lead: { first_name: 'Bruce', last_name: 'Nelson', email: 'bnelson22@socal.rr.com' },
    companySigner: { name: 'Yaron Dahan', email: 'yaron@ecconstructiongroup.com' },
  };
  const { signers, errors } = resolveRecipientsForRoles(liveRoles, savedMappings, ctx);
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(signers.length, 2);

  const companyRep = signers.find((s) => s.role === 'Yaron Drilevich');
  assert.strictEqual(companyRep.email, 'yaron@ecconstructiongroup.com');
  assert.strictEqual(companyRep.order, 1);

  const customer = signers.find((s) => s.role === 'Lilac91304@yahoo.com');
  // THE critical guarantee: the role's own NAME (which looks like an email
  // address) must NEVER be used as the actual invited email — the real
  // lead's email is used instead.
  assert.strictEqual(customer.email, 'bnelson22@socal.rr.com');
  assert.notStrictEqual(customer.email, 'Lilac91304@yahoo.com');
  assert.strictEqual(customer.name, 'Bruce Nelson');
  assert.strictEqual(customer.order, 2);
});

test('resolveRecipientsForRoles: a customer role with no lead email on file is reported as an error, not silently invited with no address', () => {
  const liveRoles = [{ name: 'Recipient 1', signing_order: '1' }];
  const savedMappings = [{ signnow_role_name: 'Recipient 1', display_label: 'Customer', crm_role: 'customer' }];
  const { signers, errors } = resolveRecipientsForRoles(liveRoles, savedMappings, { lead: { first_name: 'No', last_name: 'Email', email: null }, companySigner: {} });
  assert.strictEqual(signers.length, 0);
  assert.strictEqual(errors.length, 1);
  assert.ok(/no email on file/i.test(errors[0]));
});

test('resolveRecipientsForRoles: a company_rep role with no configured/resolvable signer email is reported as an error, never a blank signer', () => {
  const liveRoles = [{ name: 'Yaron Drilevich', signing_order: '1' }];
  const savedMappings = [{ signnow_role_name: 'Yaron Drilevich', crm_role: 'company_rep' }];
  const { signers, errors } = resolveRecipientsForRoles(liveRoles, savedMappings, { lead: { email: 'x@example.com' }, companySigner: { name: null, email: null } });
  assert.strictEqual(signers.length, 0);
  assert.strictEqual(errors.length, 1);
  assert.ok(/no company signer email is configured/i.test(errors[0]));
});

test('resolveRecipientsForRoles: an unmapped role (no saved mapping at all) is reported as an error and simply skipped, never a half-guess', () => {
  const liveRoles = [{ name: 'Recipient 1' }, { name: 'Recipient 2' }];
  const savedMappings = [{ signnow_role_name: 'Recipient 1', crm_role: 'customer' }];
  const { signers, errors } = resolveRecipientsForRoles(liveRoles, savedMappings, { lead: { email: 'x@example.com', first_name: 'X', last_name: 'Y' }, companySigner: {} });
  assert.strictEqual(signers.length, 1);
  assert.strictEqual(errors.length, 1);
  assert.ok(/Recipient 2.*no saved mapping/.test(errors[0]));
});

test('resolveRecipientsForRoles: never throws on empty/null inputs', () => {
  assert.doesNotThrow(() => resolveRecipientsForRoles([], [], { lead: {}, companySigner: {} }));
  assert.doesNotThrow(() => resolveRecipientsForRoles(null, null, { lead: null, companySigner: null }));
});

test('resolveRecipientsForRoles: company_no_signature is NEVER invited — no signer, no error, regardless of whether a company signer is configured', () => {
  const liveRoles = [
    { name: 'Company', signing_order: '1' },
    { name: 'Customer', signing_order: '2' },
  ];
  const savedMappings = [
    { signnow_role_name: 'Company', crm_role: 'company_no_signature' },
    { signnow_role_name: 'Customer', crm_role: 'customer' },
  ];
  // No companySigner configured at all — must not matter for company_no_signature.
  const { signers, errors } = resolveRecipientsForRoles(liveRoles, savedMappings, {
    lead: { first_name: 'Deena', last_name: 'Novak', email: 'deena@example.com' },
    companySigner: { name: null, email: null },
  });
  assert.deepStrictEqual(errors, [], 'company_no_signature must never produce an error, even with no company signer configured');
  assert.strictEqual(signers.length, 1, 'only the customer is invited');
  assert.strictEqual(signers[0].role, 'Customer');
  assert.strictEqual(signers[0].email, 'deena@example.com');
  assert.ok(!signers.some((s) => s.role === 'Company'), 'the Company role must never receive an invite');
});

// ── resolveSignersForDocument — the shared orchestration used by both
//    /prepare (new documents) and /send's self-heal (existing documents
//    whose signers column was left empty) ──────────────────────────────────
// DB-backed (getRoleMappingsForTemplate/getCompanySignerConfig), so these
// stub ../db/client's query() before re-requiring the module fresh, the
// same require.cache-swap convention test/reminderDiagnosticsRoute.test.js
// already uses for lib/rbac.

const path = require('path');
const ROOT = path.join(__dirname, '..');

function stubDbClient(queryImpl) {
  const p = require.resolve(path.join(ROOT, 'db/client'));
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: { query: queryImpl } };
  delete require.cache[require.resolve(path.join(ROOT, 'lib/signnowRoleMapping'))];
  const fresh = require(path.join(ROOT, 'lib/signnowRoleMapping'));
  return {
    resolveSignersForDocument: fresh.resolveSignersForDocument,
    restore: () => {
      if (prev) require.cache[p] = prev; else delete require.cache[p];
      delete require.cache[require.resolve(path.join(ROOT, 'lib/signnowRoleMapping'))];
    },
  };
}

test('resolveSignersForDocument: no live roles at all -> no_live_roles, never throws, never queries the DB', async () => {
  let queried = false;
  const { resolveSignersForDocument, restore } = stubDbClient(async () => { queried = true; return { rows: [] }; });
  try {
    const out = await resolveSignersForDocument({ liveRoles: [], templateId: 't1', lead: {} });
    assert.strictEqual(out.roleMappingStatus, 'no_live_roles');
    assert.deepStrictEqual(out.signers, []);
    assert.strictEqual(queried, false);
  } finally {
    restore();
  }
});

test('resolveSignersForDocument: the Bruce Nelson production shape — Company/Customer roles already fully mapped, lead has an email -> resolves the real customer signer, Company never invited', async () => {
  const { resolveSignersForDocument, restore } = stubDbClient(async (sql) => {
    if (sql.includes('FROM signnow_template_role_mappings')) {
      return { rows: [
        { signnow_role_name: 'Company', display_label: 'Company', crm_role: 'company_no_signature' },
        { signnow_role_name: 'Customer', display_label: 'Customer', crm_role: 'customer' },
      ] };
    }
    if (sql.includes('FROM signnow_company_signer')) return { rows: [] };
    throw new Error(`unexpected query: ${sql}`);
  });
  try {
    const liveRoles = [{ name: 'Company', signing_order: '1' }, { name: 'Customer', signing_order: '1' }];
    const lead = { first_name: 'Bruce', last_name: 'Nelson', email: 'bnelson22@socal.rr.com' };
    const out = await resolveSignersForDocument({ liveRoles, templateId: '893078...', lead });
    assert.strictEqual(out.roleMappingStatus, 'fully_configured');
    assert.strictEqual(out.signers.length, 1, 'only the customer is invited — Company (company_no_signature) is never a signer');
    assert.strictEqual(out.signers[0].email, 'bnelson22@socal.rr.com');
    assert.strictEqual(out.signers[0].role, 'Customer');
    assert.deepStrictEqual(out.errors, []);
  } finally {
    restore();
  }
});

test('resolveSignersForDocument: role mapping still missing a role -> unconfigured, reports exactly the unmapped role name(s), resolves zero signers', async () => {
  const { resolveSignersForDocument, restore } = stubDbClient(async (sql) => {
    if (sql.includes('FROM signnow_template_role_mappings')) {
      return { rows: [{ signnow_role_name: 'Customer', display_label: 'Customer', crm_role: 'customer' }] };
    }
    return { rows: [] };
  });
  try {
    const liveRoles = [{ name: 'Company', signing_order: '1' }, { name: 'Customer', signing_order: '1' }];
    const out = await resolveSignersForDocument({ liveRoles, templateId: 't1', lead: { email: 'x@example.com' } });
    assert.strictEqual(out.roleMappingStatus, 'unconfigured');
    assert.deepStrictEqual(out.unmappedRoles, ['Company']);
    assert.deepStrictEqual(out.signers, []);
  } finally {
    restore();
  }
});

test('resolveSignersForDocument: fully configured but the lead has no email -> resolves zero signers with a clear error, never fabricates a recipient', async () => {
  const { resolveSignersForDocument, restore } = stubDbClient(async (sql) => {
    if (sql.includes('FROM signnow_template_role_mappings')) {
      return { rows: [{ signnow_role_name: 'Customer', display_label: 'Customer', crm_role: 'customer' }] };
    }
    return { rows: [] };
  });
  try {
    const liveRoles = [{ name: 'Customer', signing_order: '1' }];
    const out = await resolveSignersForDocument({ liveRoles, templateId: 't1', lead: { first_name: 'No', last_name: 'Email', email: null } });
    assert.strictEqual(out.roleMappingStatus, 'fully_configured');
    assert.deepStrictEqual(out.signers, []);
    assert.strictEqual(out.errors.length, 1);
    assert.ok(/no email on file/.test(out.errors[0]));
  } finally {
    restore();
  }
});

test('resolveSignersForDocument: a company_rep role with no configured company signer falls back to the connected SignNow account email via getUserInfo', async () => {
  const { resolveSignersForDocument, restore } = stubDbClient(async (sql) => {
    if (sql.includes('FROM signnow_template_role_mappings')) {
      return { rows: [{ signnow_role_name: 'Company Rep', display_label: 'Company Rep', crm_role: 'company_rep' }] };
    }
    if (sql.includes('FROM signnow_company_signer')) return { rows: [] };
    return { rows: [] };
  });
  try {
    const liveRoles = [{ name: 'Company Rep', signing_order: '1' }];
    const getUserInfo = async () => ({ email: 'yaron@ecconstructiongroup.com', full_name: 'Yaron Drilevich' });
    const out = await resolveSignersForDocument({ liveRoles, templateId: 't1', lead: {}, getUserInfo });
    assert.strictEqual(out.signers.length, 1);
    assert.strictEqual(out.signers[0].email, 'yaron@ecconstructiongroup.com');
    assert.strictEqual(out.signers[0].name, 'Yaron Drilevich');
  } finally {
    restore();
  }
});
