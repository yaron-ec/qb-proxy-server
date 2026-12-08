/* eslint-disable no-undef */
'use strict';

/**
 * emailCampaignRecipients.test.js — pure unit coverage (DB-stubbed) for
 * lib/emailCampaignRecipients.js: buildCandidateQuery's filter-mode SQL
 * shape, resolveCandidates' dedup/invalid-email/suppression classification
 * logic, and the recipient-count/exclusion query shapes.
 */
const test = require('node:test');
const assert = require('node:assert');

function stub(modPath, exportsObj) {
  const p = require.resolve(modPath);
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

function freshModule() {
  delete require.cache[require.resolve('../lib/emailCampaignRecipients')];
  return require('../lib/emailCampaignRecipients');
}

test('normalizeEmail: trims and lowercases, tolerates null/undefined', () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    assert.strictEqual(m.normalizeEmail('  Alice@Example.COM '), 'alice@example.com');
    assert.strictEqual(m.normalizeEmail(null), '');
    assert.strictEqual(m.normalizeEmail(undefined), '');
  } finally { restore(); }
});

test('resolveCandidates: "individual" mode with an empty email list resolves with zero candidates, no query issued', async () => {
  let queried = false;
  const restore = stub('../db/client', { query: async () => { queried = true; return { rows: [] }; } });
  try {
    const m = freshModule();
    const out = await m.resolveCandidates({ mode: 'individual', emails: [] });
    assert.deepStrictEqual(out, []);
    assert.strictEqual(queried, false);
  } finally { restore(); }
});

test('resolveCandidates: classifies queued, duplicate, invalid, and suppressed candidates correctly', async () => {
  const leadsRows = [
    { id: 'lead-alice', email: 'alice@example.com', first_name: 'Alice', zip: '90210', updated_at: '2026-01-01T00:00:00Z' },
    { id: 'lead-alice-dup', email: 'Alice@Example.com', first_name: 'Alice', zip: '90210', updated_at: '2026-06-01T00:00:00Z' },
    { id: 'lead-bob', email: 'bob@example.com', first_name: 'Bob', zip: '94105', updated_at: '2026-01-01T00:00:00Z' },
    { id: 'lead-dana', email: 'not-an-email', first_name: 'Dana', zip: '90210', updated_at: '2026-01-01T00:00:00Z' },
  ];
  let sentSql = null;
  const restore = stub('../db/client', {
    query: async (sql, params) => {
      if (/FROM leads l/.test(sql)) { sentSql = sql; return { rows: leadsRows }; }
      if (/FROM email_campaign_suppressions/.test(sql)) {
        // bob@example.com is unsubscribed
        return { rows: [{ email: 'bob@example.com', reason: 'unsubscribe' }] };
      }
      throw new Error('unexpected query: ' + sql);
    },
  });
  try {
    const m = freshModule();
    const out = await m.resolveCandidates({ mode: 'filter', scope: 'sold_customers' });
    assert.ok(/l\.status = 'Sold'/.test(sentSql));

    const byLeadId = Object.fromEntries(out.map((r) => [r.leadId, r]));
    // The most-recently-updated of the Alice pair wins and is queued.
    assert.strictEqual(byLeadId['lead-alice-dup'].status, 'queued');
    assert.strictEqual(byLeadId['lead-alice-dup'].skipReason, null);
    // The older duplicate is skipped as duplicate_email.
    assert.strictEqual(byLeadId['lead-alice'].status, 'skipped');
    assert.strictEqual(byLeadId['lead-alice'].skipReason, 'duplicate_email');
    // Bob is unsubscribed.
    assert.strictEqual(byLeadId['lead-bob'].status, 'skipped');
    assert.strictEqual(byLeadId['lead-bob'].skipReason, 'unsubscribed');
    // Dana's malformed email is invalid.
    assert.strictEqual(byLeadId['lead-dana'].status, 'skipped');
    assert.strictEqual(byLeadId['lead-dana'].skipReason, 'invalid_email');
  } finally { restore(); }
});

test('resolveCandidates: a hard_bounce suppression reason is reported as hard_bounce, not a generic "suppressed"', async () => {
  const restore = stub('../db/client', {
    query: async (sql) => {
      if (/FROM leads l/.test(sql)) {
        return { rows: [{ id: 'lead-x', email: 'bounced@example.com', first_name: 'X', zip: '90210', updated_at: '2026-01-01T00:00:00Z' }] };
      }
      return { rows: [{ email: 'bounced@example.com', reason: 'hard_bounce' }] };
    },
  });
  try {
    const m = freshModule();
    const out = await m.resolveCandidates({ mode: 'filter', scope: 'all_leads' });
    assert.strictEqual(out[0].status, 'skipped');
    assert.strictEqual(out[0].skipReason, 'hard_bounce');
  } finally { restore(); }
});

test('resolveCandidates: a manual suppression reason is reported generically as "suppressed"', async () => {
  const restore = stub('../db/client', {
    query: async (sql) => {
      if (/FROM leads l/.test(sql)) {
        return { rows: [{ id: 'lead-x', email: 'manual@example.com', first_name: 'X', zip: '90210', updated_at: '2026-01-01T00:00:00Z' }] };
      }
      return { rows: [{ email: 'manual@example.com', reason: 'manual' }] };
    },
  });
  try {
    const m = freshModule();
    const out = await m.resolveCandidates({ mode: 'filter', scope: 'all_leads' });
    assert.strictEqual(out[0].skipReason, 'suppressed');
  } finally { restore(); }
});

test('resolveCandidates: region filter restricts to the requested region(s), computed in JS from ZIP', async () => {
  const restore = stub('../db/client', {
    query: async (sql) => {
      if (/FROM leads l/.test(sql)) {
        return {
          rows: [
            { id: 'lead-socal', email: 'socal@example.com', first_name: 'S', zip: '90210', updated_at: '2026-01-01T00:00:00Z' },
            { id: 'lead-norcal', email: 'norcal@example.com', first_name: 'N', zip: '94105', updated_at: '2026-01-01T00:00:00Z' },
          ],
        };
      }
      return { rows: [] };
    },
  });
  try {
    const m = freshModule();
    const out = await m.resolveCandidates({ mode: 'filter', scope: 'all_leads', regions: ['southern_california'] });
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].leadId, 'lead-socal');
  } finally { restore(); }
});

test('resolveCandidates: status_list scope builds a status = ANY($1) filter', async () => {
  let sentSql = null, sentParams = null;
  const restore = stub('../db/client', {
    query: async (sql, params) => {
      if (/FROM leads l/.test(sql)) { sentSql = sql; sentParams = params; return { rows: [] }; }
      return { rows: [] };
    },
  });
  try {
    const m = freshModule();
    await m.resolveCandidates({ mode: 'filter', scope: 'status_list', statuses: ['New', 'Contacted'] });
    assert.ok(/l\.status = ANY\(\$1::text\[\]\)/.test(sentSql));
    assert.deepStrictEqual(sentParams, [['New', 'Contacted']]);
  } finally { restore(); }
});

test('resolveCandidates: projectTypes and ownerIds filters both apply when both are given', async () => {
  let sentSql = null, sentParams = null;
  const restore = stub('../db/client', {
    query: async (sql, params) => {
      if (/FROM leads l/.test(sql)) { sentSql = sql; sentParams = params; return { rows: [] }; }
      return { rows: [] };
    },
  });
  try {
    const m = freshModule();
    await m.resolveCandidates({ mode: 'filter', scope: 'all_leads', projectTypes: ['Kitchen'], ownerIds: ['owner-1'] });
    assert.ok(/l\.project_type = ANY\(\$1::text\[\]\)/.test(sentSql));
    assert.ok(/l\.owner_id = ANY\(\$2::uuid\[\]\)/.test(sentSql));
    assert.deepStrictEqual(sentParams, [['Kitchen'], ['owner-1']]);
  } finally { restore(); }
});

test('resolveCandidates: "individual" mode selects by normalized email, never by lead id', async () => {
  let sentSql = null, sentParams = null;
  const restore = stub('../db/client', {
    query: async (sql, params) => {
      if (/FROM leads l/.test(sql)) { sentSql = sql; sentParams = params; return { rows: [] }; }
      return { rows: [] };
    },
  });
  try {
    const m = freshModule();
    await m.resolveCandidates({ mode: 'individual', emails: [' Alice@Example.com ', 'bob@example.com', ''] });
    assert.ok(/lower\(l\.email\) = ANY\(\$1::text\[\]\)/.test(sentSql));
    assert.deepStrictEqual(sentParams, [['alice@example.com', 'bob@example.com']]);
  } finally { restore(); }
});

test('buildRecipientSnapshot: deletes existing rows then inserts the fresh candidate list', async () => {
  const calls = [];
  const restore = stub('../db/client', {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (/FROM leads l/.test(sql)) {
        return { rows: [{ id: 'lead-1', email: 'a@example.com', first_name: 'A', zip: '90210', updated_at: '2026-01-01T00:00:00Z' }] };
      }
      if (/FROM email_campaign_suppressions/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  });
  try {
    const m = freshModule();
    const count = await m.buildRecipientSnapshot('campaign-1', { mode: 'filter', scope: 'all_leads' });
    assert.strictEqual(count, 1);
    const deleteCall = calls.find((c) => /DELETE FROM email_campaign_recipients/.test(c.sql));
    assert.ok(deleteCall);
    assert.deepStrictEqual(deleteCall.params, ['campaign-1']);
    const insertCall = calls.find((c) => /INSERT INTO email_campaign_recipients/.test(c.sql));
    assert.ok(insertCall);
    assert.ok(/ON CONFLICT \(campaign_id, lead_id\) DO NOTHING/.test(insertCall.sql));
    assert.deepStrictEqual(insertCall.params, ['campaign-1', 'lead-1', 'a@example.com', 'A', 'queued', null]);
  } finally { restore(); }
});

test('getRecipientCounts: parses every bucket to an integer, defaulting missing/NaN to 0', async () => {
  const restore = stub('../db/client', {
    query: async () => ({ rows: [{ will_send: '3', manually_excluded: '0', skipped: '2', processing: '0', sent: '5', delivered: '0', failed: '1', bounced: '0', unsubscribed: '0', total: '11' }] }),
  });
  try {
    const m = freshModule();
    const counts = await m.getRecipientCounts('campaign-1');
    assert.deepStrictEqual(counts, { will_send: 3, manually_excluded: 0, skipped: 2, processing: 0, sent: 5, delivered: 0, failed: 1, bounced: 0, unsubscribed: 0, total: 11 });
  } finally { restore(); }
});

test('setManualExclusion: sets excluded_by/excluded_at only when excluding, clears both when including', async () => {
  let capturedParams = null;
  const restore = stub('../db/client', {
    query: async (sql, params) => { capturedParams = params; return { rows: [{ id: 'rec-1', excluded_manually: params[2] }] }; },
  });
  try {
    const m = freshModule();
    await m.setManualExclusion('campaign-1', 'rec-1', true, 'yaron@ecconstructiongroup.com');
    assert.deepStrictEqual(capturedParams, ['campaign-1', 'rec-1', true, 'yaron@ecconstructiongroup.com']);
    await m.setManualExclusion('campaign-1', 'rec-1', false, null);
    assert.deepStrictEqual(capturedParams, ['campaign-1', 'rec-1', false, null]);
  } finally { restore(); }
});
