/* eslint-disable no-undef */
'use strict';

/**
 * signnowFieldMapping.test.js — pure unit tests for CRM_SOURCES and
 * resolveMappingValues, in particular the Notice of Completion work's
 * additions: company_name/company_address/company_phone/
 * company_license_number (read from the `company` snapshot a caller pre-
 * fetches via lib/companyConfig.js#getCompanyConfig()) and completion_date
 * (the one ad-hoc, not-already-in-the-CRM value, read only from an
 * explicit `overrides` object — never guessed, never defaulted to "today").
 *
 * No database access — getMappingsForTemplate/setMappingsForTemplate
 * (the only DB-touching exports) are covered by
 * test/integration/signnowFieldMapping.int.test.js instead.
 */
const test = require('node:test');
const assert = require('node:assert');
const { CRM_SOURCES, listCrmSources, resolveMappingValues } = require('../lib/signnowFieldMapping');

test('listCrmSources includes every company-identity, completion_date, job_description, and assigned_rep_name source', () => {
  const keys = listCrmSources().map((s) => s.key);
  for (const k of ['company_name', 'company_address', 'company_phone', 'company_license_number', 'company_name_and_license', 'completion_date', 'job_description', 'assigned_rep_name']) {
    assert.ok(keys.includes(k), `expected ${k} in CRM_SOURCES`);
  }
});

test('company_name_and_license: combines both, degrades to whichever half exists, blank when neither does', () => {
  assert.strictEqual(
    CRM_SOURCES.company_name_and_license.get({ company: { company_name: 'EC Construction Group', contractor_license_number: '1132619' } }),
    'EC Construction Group, Lic. #1132619'
  );
  assert.strictEqual(
    CRM_SOURCES.company_name_and_license.get({ company: { company_name: 'EC Construction Group' } }),
    'EC Construction Group',
    'no license on file -> just the name, never a stray ", Lic. #"'
  );
  assert.strictEqual(
    CRM_SOURCES.company_name_and_license.get({ company: { contractor_license_number: '1132619' } }),
    'Lic. #1132619'
  );
  assert.strictEqual(CRM_SOURCES.company_name_and_license.get({}), '');
});

test('job_description: full fallback chain — override > deals.description > deals.project_type > deals.name > empty', () => {
  assert.strictEqual(CRM_SOURCES.job_description.get({}), '', 'no deal/override at all -> empty, never throws');
  assert.strictEqual(
    CRM_SOURCES.job_description.get({ deal: { description: 'Full kitchen remodel' } }),
    'Full kitchen remodel',
    'a genuine scope-of-work on the deal wins over everything but an explicit override'
  );
  assert.strictEqual(
    CRM_SOURCES.job_description.get({ deal: { description: null, project_type: 'Other, Fence' } }),
    'Other, Fence',
    'no description -> falls back to the deal\'s own project_type'
  );
  assert.strictEqual(
    CRM_SOURCES.job_description.get({ deal: { description: null, project_type: null, name: 'Bruce Nelson - railing' } }),
    'Bruce Nelson - railing',
    'no description or project_type -> falls back to the deal\'s own name (every deal has one)'
  );
  assert.strictEqual(
    CRM_SOURCES.job_description.get({ deal: { description: 'Stale deal text' }, overrides: { job_description: 'Fresh, rep-entered scope' } }),
    'Fresh, rep-entered scope',
    'an explicit override takes precedence over a stale/unrelated deal description'
  );
});

test('company_* sources read from ctx.company, never from ctx.lead/ctx.deal', () => {
  const ctx = {
    lead: { first_name: 'Should', last_name: 'NeverBeUsedHere' },
    company: {
      company_name: 'EC Construction Group',
      company_address: '123 Builder Way, Anytown, CA',
      company_phone: '555-000-1111',
      contractor_license_number: 'CSLB #1132619',
    },
  };
  assert.strictEqual(CRM_SOURCES.company_name.get(ctx), 'EC Construction Group');
  assert.strictEqual(CRM_SOURCES.company_address.get(ctx), '123 Builder Way, Anytown, CA');
  assert.strictEqual(CRM_SOURCES.company_phone.get(ctx), '555-000-1111');
  assert.strictEqual(CRM_SOURCES.company_license_number.get(ctx), 'CSLB #1132619');
});

test('company_* sources degrade to empty string (never throw) when no company snapshot is supplied', () => {
  for (const key of ['company_name', 'company_address', 'company_phone', 'company_license_number']) {
    assert.strictEqual(CRM_SOURCES[key].get({}), '');
    assert.strictEqual(CRM_SOURCES[key].get({ lead: {}, deal: {} }), '');
  }
});

test('assigned_rep_name: prefers owner_display_name, falls back to owner_email, then blank — never a guessed name', () => {
  assert.strictEqual(
    CRM_SOURCES.assigned_rep_name.get({ lead: { owner_display_name: 'Jane Rep', owner_email: 'jane@ecconstructiongroup.com' } }),
    'Jane Rep'
  );
  assert.strictEqual(
    CRM_SOURCES.assigned_rep_name.get({ lead: { owner_display_name: null, owner_email: 'jane@ecconstructiongroup.com' } }),
    'jane@ecconstructiongroup.com'
  );
  assert.strictEqual(CRM_SOURCES.assigned_rep_name.get({ lead: {} }), '');
  assert.strictEqual(CRM_SOURCES.assigned_rep_name.get({}), '');
});

test('completion_date: prefers an explicit override, then falls back to the deal\'s own work_end_date — never defaults to "today"', () => {
  assert.strictEqual(CRM_SOURCES.completion_date.get({}), '', 'no deal/override at all -> empty, never today');
  assert.strictEqual(CRM_SOURCES.completion_date.get({ overrides: {} }), '');
  assert.strictEqual(CRM_SOURCES.completion_date.get({ overrides: { completion_date: '2026-12-25' } }), '2026-12-25');
  assert.strictEqual(
    CRM_SOURCES.completion_date.get({ deal: { work_end_date: '2026-12-14T00:00:00.000Z' } }),
    '2026-12-14',
    'the deal\'s real completion date auto-populates when no override is supplied'
  );
  assert.strictEqual(
    CRM_SOURCES.completion_date.get({ deal: { work_end_date: '2026-12-14T00:00:00.000Z' }, overrides: { completion_date: '2026-12-20' } }),
    '2026-12-20',
    'an explicit override still wins over the deal\'s own work_end_date'
  );
  // A sibling CRM_SOURCES key that DOES default to "today" must stay
  // completely independent of this one.
  assert.notStrictEqual(CRM_SOURCES.completion_date.get({}), CRM_SOURCES.today_date.get({}));
});

test('resolveMappingValues: a required mapping to completion_date is "missing" only when NEITHER the deal\'s work_end_date NOR an override supplies it', () => {
  const mappings = [{ signnow_field_name: 'completion_field', crm_source: 'completion_date', required: true, field_label: 'Completion Date' }];

  const withNeither = resolveMappingValues(mappings, { lead: {}, deal: {} });
  assert.strictEqual(withNeither.missing.length, 1);
  assert.strictEqual(withNeither.missing[0].signnow_field_name, 'completion_field');

  const withWorkEndDate = resolveMappingValues(mappings, { lead: {}, deal: { work_end_date: '2026-12-14T00:00:00.000Z' } });
  assert.strictEqual(withWorkEndDate.missing.length, 0, 'the deal\'s real completion date satisfies the required check automatically');
  assert.strictEqual(withWorkEndDate.resolved[0].value, '2026-12-14');

  const withOverride = resolveMappingValues(mappings, { lead: {}, deal: {}, overrides: { completion_date: '2026-12-25' } });
  assert.strictEqual(withOverride.missing.length, 0);
  assert.strictEqual(withOverride.resolved[0].value, '2026-12-25');
});

test('resolveMappingValues: a required mapping to job_description is essentially never "missing" — the deal\'s own name is an always-available last resort (deals.name is NOT NULL in the schema)', () => {
  const mappings = [{ signnow_field_name: 'job_field', crm_source: 'job_description', required: true, field_label: 'Job Description' }];
  const result = resolveMappingValues(mappings, { lead: {}, deal: { description: null, project_type: null, name: 'Bruce Nelson - railing' } });
  assert.strictEqual(result.missing.length, 0);
  assert.strictEqual(result.resolved[0].value, 'Bruce Nelson - railing');
});

test('resolveMappingValues: company identity mappings resolve alongside lead/deal mappings in a single ctx', () => {
  const mappings = [
    { signnow_field_name: 'f_name', crm_source: 'lead_full_name', required: true },
    { signnow_field_name: 'f_company', crm_source: 'company_name', required: false },
  ];
  const { missing, resolved } = resolveMappingValues(mappings, {
    lead: { first_name: 'Deena', last_name: 'Novak' },
    company: { company_name: 'EC Construction Group' },
  });
  assert.strictEqual(missing.length, 0);
  const byName = Object.fromEntries(resolved.map((r) => [r.signnow_field_name, r.value]));
  assert.strictEqual(byName.f_name, 'Deena Novak');
  assert.strictEqual(byName.f_company, 'EC Construction Group');
});

test('an unmapped/unknown crm_source in resolveMappingValues resolves to an empty string, never throws', () => {
  const mappings = [{ signnow_field_name: 'x', crm_source: 'not_a_real_source', required: false }];
  const { missing, resolved } = resolveMappingValues(mappings, { lead: {}, deal: {} });
  assert.strictEqual(missing.length, 0);
  assert.strictEqual(resolved[0].value, '');
});
