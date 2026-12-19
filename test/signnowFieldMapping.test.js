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

test('listCrmSources includes every company-identity, completion_date, and job_description source', () => {
  const keys = listCrmSources().map((s) => s.key);
  for (const k of ['company_name', 'company_address', 'company_phone', 'company_license_number', 'completion_date', 'job_description']) {
    assert.ok(keys.includes(k), `expected ${k} in CRM_SOURCES`);
  }
});

test('job_description prefers an explicit override, falls back to deals.description, never throws when neither exists', () => {
  assert.strictEqual(CRM_SOURCES.job_description.get({}), '');
  assert.strictEqual(CRM_SOURCES.job_description.get({ deal: { description: 'Full kitchen remodel' } }), 'Full kitchen remodel');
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

test('completion_date reads ONLY ctx.overrides.completion_date — never defaults to "today" or any other field', () => {
  assert.strictEqual(CRM_SOURCES.completion_date.get({}), '', 'no overrides at all -> empty, never today');
  assert.strictEqual(CRM_SOURCES.completion_date.get({ overrides: {} }), '');
  assert.strictEqual(CRM_SOURCES.completion_date.get({ overrides: { completion_date: '2026-12-25' } }), '2026-12-25');
  // A sibling CRM_SOURCES key that DOES default to "today" must stay
  // completely independent of this one.
  assert.notStrictEqual(CRM_SOURCES.completion_date.get({}), CRM_SOURCES.today_date.get({}));
});

test('resolveMappingValues: a required mapping to completion_date is "missing" until overrides supplies it', () => {
  const mappings = [{ signnow_field_name: 'completion_field', crm_source: 'completion_date', required: true, field_label: 'Completion Date' }];

  const withoutOverride = resolveMappingValues(mappings, { lead: {}, deal: {} });
  assert.strictEqual(withoutOverride.missing.length, 1);
  assert.strictEqual(withoutOverride.missing[0].signnow_field_name, 'completion_field');

  const withOverride = resolveMappingValues(mappings, { lead: {}, deal: {}, overrides: { completion_date: '2026-12-25' } });
  assert.strictEqual(withOverride.missing.length, 0);
  assert.strictEqual(withOverride.resolved[0].value, '2026-12-25');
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
