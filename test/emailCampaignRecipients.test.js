/* eslint-disable no-undef */
'use strict';

/**
 * emailCampaignRecipients.test.js — pure unit coverage (DB-stubbed) for
 * lib/emailCampaignRecipients.js: buildCandidateQuery's filter-mode SQL
 * shape, resolveCandidates' CRM+Google merge/dedup/invalid-email/
 * suppression classification logic, and the recipient-count/exclusion
 * query shapes.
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

// No Google contacts by default — most tests exercise the CRM-only path
// (source: 'crm') so they never need to stub the Google fetch at all.
function noGoogleContacts() {
  return stub('../lib/emailCampaignGoogleContacts', {
    fetchAllGoogleContacts: async () => ({ contacts: [], mailboxStatus: [] }),
  });
}

test('normalizeEmail: trims and lowercases, tolerates null/undefined', () => {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    assert.strictEqual(m.normalizeEmail('  Alice@Example.COM '), 'alice@example.com');
    assert.strictEqual(m.normalizeEmail(null), '');
    assert.strictEqual(m.normalizeEmail(undefined), '');
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates: "individual" mode with an empty email list resolves with zero candidates, no query issued', async () => {
  let queried = false;
  const restoreDb = stub('../db/client', { query: async () => { queried = true; return { rows: [] }; } });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    const { results, summary } = await m.resolveCandidates({ mode: 'individual', emails: [] });
    assert.deepStrictEqual(results, []);
    assert.strictEqual(summary.crmRawCount, null);
    assert.strictEqual(queried, false);
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates (source: crm): classifies queued, duplicate, invalid, and suppressed candidates correctly', async () => {
  const leadsRows = [
    { id: 'lead-alice', email: 'alice@example.com', first_name: 'Alice', zip: '90210', updated_at: '2026-01-01T00:00:00Z' },
    { id: 'lead-alice-dup', email: 'Alice@Example.com', first_name: 'Alice', zip: '90210', updated_at: '2026-06-01T00:00:00Z' },
    { id: 'lead-bob', email: 'bob@example.com', first_name: 'Bob', zip: '94105', updated_at: '2026-01-01T00:00:00Z' },
    { id: 'lead-dana', email: 'not-an-email', first_name: 'Dana', zip: '90210', updated_at: '2026-01-01T00:00:00Z' },
  ];
  let sentSql = null;
  const restoreDb = stub('../db/client', {
    query: async (sql, params) => {
      if (/FROM leads l/.test(sql)) { sentSql = sql; return { rows: leadsRows }; }
      if (/FROM email_campaign_suppressions/.test(sql)) {
        // bob@example.com is unsubscribed
        return { rows: [{ email: 'bob@example.com', reason: 'unsubscribe' }] };
      }
      if (/FROM email_hard_bounces/.test(sql)) return { rows: [] };
      throw new Error('unexpected query: ' + sql);
    },
  });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    const { results: out, summary } = await m.resolveCandidates({ mode: 'filter', scope: 'sold_customers', source: 'crm' });
    assert.ok(/l\.status = 'Sold'/.test(sentSql));
    assert.strictEqual(summary.crmRawCount, 4);
    assert.strictEqual(summary.duplicateCount, 1); // the older Alice row

    const byLeadId = Object.fromEntries(out.map((r) => [r.leadId, r]));
    // The most-recently-updated of the Alice pair wins and is queued; the
    // older duplicate is no longer a separate persisted row at all — it's
    // counted in summary.duplicateCount instead (see above).
    assert.strictEqual(byLeadId['lead-alice-dup'].status, 'queued');
    assert.strictEqual(byLeadId['lead-alice-dup'].skipReason, null);
    assert.strictEqual(byLeadId['lead-alice'], undefined);
    // Bob is unsubscribed.
    assert.strictEqual(byLeadId['lead-bob'].status, 'skipped');
    assert.strictEqual(byLeadId['lead-bob'].skipReason, 'unsubscribed');
    // Dana's malformed email is invalid.
    assert.strictEqual(byLeadId['lead-dana'].status, 'skipped');
    assert.strictEqual(byLeadId['lead-dana'].skipReason, 'invalid_email');
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates: a hard_bounce suppression reason is reported as hard_bounce, not a generic "suppressed"', async () => {
  const restoreDb = stub('../db/client', {
    query: async (sql) => {
      if (/FROM leads l/.test(sql)) {
        return { rows: [{ id: 'lead-x', email: 'bounced@example.com', first_name: 'X', zip: '90210', updated_at: '2026-01-01T00:00:00Z' }] };
      }
      if (/FROM email_campaign_suppressions/.test(sql)) return { rows: [{ email: 'bounced@example.com', reason: 'hard_bounce' }] };
      return { rows: [] };
    },
  });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    const { results: out } = await m.resolveCandidates({ mode: 'filter', scope: 'all_leads', source: 'crm' });
    assert.strictEqual(out[0].status, 'skipped');
    assert.strictEqual(out[0].skipReason, 'hard_bounce');
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates: a manual suppression reason is reported generically as "suppressed"', async () => {
  const restoreDb = stub('../db/client', {
    query: async (sql) => {
      if (/FROM leads l/.test(sql)) {
        return { rows: [{ id: 'lead-x', email: 'manual@example.com', first_name: 'X', zip: '90210', updated_at: '2026-01-01T00:00:00Z' }] };
      }
      if (/FROM email_campaign_suppressions/.test(sql)) return { rows: [{ email: 'manual@example.com', reason: 'manual' }] };
      return { rows: [] };
    },
  });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    const { results: out } = await m.resolveCandidates({ mode: 'filter', scope: 'all_leads', source: 'crm' });
    assert.strictEqual(out[0].skipReason, 'suppressed');
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates: an active email_hard_bounces row suppresses even with no email_campaign_suppressions row at all (the real production gap this fix closes)', async () => {
  const restoreDb = stub('../db/client', {
    query: async (sql) => {
      if (/FROM leads l/.test(sql)) {
        return { rows: [{ id: 'lead-y', email: 'placeholder@hubspot.local', first_name: 'Y', zip: '90210', updated_at: '2026-01-01T00:00:00Z' }] };
      }
      if (/FROM email_campaign_suppressions/.test(sql)) return { rows: [] };
      if (/FROM email_hard_bounces/.test(sql)) {
        assert.match(sql, /status = 'active'/);
        return { rows: [{ email: 'placeholder@hubspot.local', reason: 'synthetic_placeholder_domain' }] };
      }
      return { rows: [] };
    },
  });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    const { results: out } = await m.resolveCandidates({ mode: 'filter', scope: 'all_leads', source: 'crm' });
    assert.strictEqual(out[0].status, 'skipped');
    assert.strictEqual(out[0].skipReason, 'hard_bounce');
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates: region filter restricts to the requested region(s), computed in JS from ZIP, CRM source only', async () => {
  const restoreDb = stub('../db/client', {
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
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    const { results: out } = await m.resolveCandidates({ mode: 'filter', scope: 'all_leads', regions: ['southern_california'], source: 'crm' });
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].leadId, 'lead-socal');
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates: status_list scope builds a status = ANY($1) filter', async () => {
  let sentSql = null, sentParams = null;
  const restoreDb = stub('../db/client', {
    query: async (sql, params) => {
      if (/FROM leads l/.test(sql)) { sentSql = sql; sentParams = params; return { rows: [] }; }
      return { rows: [] };
    },
  });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    await m.resolveCandidates({ mode: 'filter', scope: 'status_list', statuses: ['New', 'Contacted'], source: 'crm' });
    assert.ok(/l\.status = ANY\(\$1::text\[\]\)/.test(sentSql));
    assert.deepStrictEqual(sentParams, [['New', 'Contacted']]);
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates: projectTypes and ownerIds filters both apply when both are given', async () => {
  let sentSql = null, sentParams = null;
  const restoreDb = stub('../db/client', {
    query: async (sql, params) => {
      if (/FROM leads l/.test(sql)) { sentSql = sql; sentParams = params; return { rows: [] }; }
      return { rows: [] };
    },
  });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    await m.resolveCandidates({ mode: 'filter', scope: 'all_leads', projectTypes: ['Kitchen'], ownerIds: ['owner-1'], source: 'crm' });
    assert.ok(/l\.project_type = ANY\(\$1::text\[\]\)/.test(sentSql));
    assert.ok(/l\.owner_id = ANY\(\$2::uuid\[\]\)/.test(sentSql));
    assert.deepStrictEqual(sentParams, [['Kitchen'], ['owner-1']]);
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates: "individual" mode selects by normalized email, never by lead id', async () => {
  let sentSql = null, sentParams = null;
  const restoreDb = stub('../db/client', {
    query: async (sql, params) => {
      if (/FROM leads l/.test(sql)) { sentSql = sql; sentParams = params; return { rows: [] }; }
      return { rows: [] };
    },
  });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    await m.resolveCandidates({ mode: 'individual', emails: [' Alice@Example.com ', 'bob@example.com', ''] });
    assert.ok(/lower\(l\.email\) = ANY\(\$1::text\[\]\)/.test(sentSql));
    assert.deepStrictEqual(sentParams, [['alice@example.com', 'bob@example.com']]);
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates (source: google): draws only from Google Contacts, CRM query never issued', async () => {
  let crmQueried = false;
  const restoreDb = stub('../db/client', {
    query: async (sql) => {
      if (/FROM leads l/.test(sql)) { crmQueried = true; return { rows: [] }; }
      return { rows: [] }; // suppressions
    },
  });
  const restoreG = stub('../lib/emailCampaignGoogleContacts', {
    fetchAllGoogleContacts: async () => ({
      contacts: [{ email: 'carol@example.com', name: 'Carol', resourceName: 'people/c1', sourceMailbox: 'rep@ecconstructiongroup.com' }],
      mailboxStatus: [{ email: 'rep@ecconstructiongroup.com', ok: true, contactCount: 1 }],
    }),
  });
  try {
    const m = freshModule();
    const { results, summary } = await m.resolveCandidates({ mode: 'filter', scope: 'all_leads', source: 'google' });
    assert.strictEqual(crmQueried, false);
    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].email, 'carol@example.com');
    assert.strictEqual(results[0].source, 'google');
    assert.strictEqual(results[0].googleResourceName, 'people/c1');
    assert.strictEqual(results[0].googleSourceMailbox, 'rep@ecconstructiongroup.com');
    assert.strictEqual(summary.crmRawCount, 0);
    assert.strictEqual(summary.googleRawCount, 1);
    assert.deepStrictEqual(summary.googleMailboxStatus, [{ email: 'rep@ecconstructiongroup.com', ok: true, contactCount: 1 }]);
  } finally { restoreDb(); restoreG(); }
});

test('resolveCandidates (source: both, default): combines CRM + Google, CRM wins a same-email overlap, reported as a duplicate', async () => {
  const restoreDb = stub('../db/client', {
    query: async (sql) => {
      if (/FROM leads l/.test(sql)) {
        return { rows: [{ id: 'lead-dana', email: 'dana@example.com', first_name: 'Dana', zip: '94105', updated_at: '2026-01-01T00:00:00Z' }] };
      }
      return { rows: [] }; // suppressions
    },
  });
  const restoreG = stub('../lib/emailCampaignGoogleContacts', {
    fetchAllGoogleContacts: async () => ({
      contacts: [
        { email: 'dana@example.com', name: 'Dana (personal copy)', resourceName: 'people/d1', sourceMailbox: 'rep@ecconstructiongroup.com' },
        { email: 'erin@example.com', name: 'Erin', resourceName: 'people/e1', sourceMailbox: 'rep@ecconstructiongroup.com' },
      ],
      mailboxStatus: [],
    }),
  });
  try {
    const m = freshModule();
    const { results, summary } = await m.resolveCandidates({ mode: 'filter', scope: 'all_leads' }); // source unset -> 'both'
    assert.strictEqual(summary.crmRawCount, 1);
    assert.strictEqual(summary.googleRawCount, 2);
    assert.strictEqual(summary.duplicateCount, 1); // dana's Google copy lost to her CRM lead
    assert.strictEqual(results.length, 2); // dana (CRM) + erin (Google)
    const dana = results.find((r) => r.email === 'dana@example.com');
    const erin = results.find((r) => r.email === 'erin@example.com');
    assert.strictEqual(dana.source, 'crm');
    assert.strictEqual(dana.leadId, 'lead-dana');
    assert.strictEqual(erin.source, 'google');
    assert.strictEqual(erin.leadId, null);
  } finally { restoreDb(); restoreG(); }
});

test('buildRecipientSnapshot: deletes existing rows, inserts the fresh candidate list, and persists the build summary', async () => {
  const calls = [];
  const restoreDb = stub('../db/client', {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (/FROM leads l/.test(sql)) {
        return { rows: [{ id: 'lead-1', email: 'a@example.com', first_name: 'A', zip: '90210', updated_at: '2026-01-01T00:00:00Z' }] };
      }
      if (/FROM email_campaign_suppressions/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  });
  const restoreG = noGoogleContacts();
  try {
    const m = freshModule();
    const count = await m.buildRecipientSnapshot('campaign-1', { mode: 'filter', scope: 'all_leads', source: 'crm' });
    assert.strictEqual(count, 1);
    const deleteCall = calls.find((c) => /DELETE FROM email_campaign_recipients/.test(c.sql));
    assert.ok(deleteCall);
    assert.deepStrictEqual(deleteCall.params, ['campaign-1']);
    const insertCall = calls.find((c) => /INSERT INTO email_campaign_recipients/.test(c.sql));
    assert.ok(insertCall);
    assert.ok(/ON CONFLICT \(campaign_id, lower\(email\)\) DO NOTHING/.test(insertCall.sql));
    assert.deepStrictEqual(insertCall.params, ['campaign-1', 'lead-1', 'a@example.com', 'A', 'queued', null, 'crm', null, null]);
    const summaryCall = calls.find((c) => /UPDATE email_campaigns SET recipient_build_summary/.test(c.sql));
    assert.ok(summaryCall);
    assert.strictEqual(summaryCall.params[0], 'campaign-1');
    assert.deepStrictEqual(JSON.parse(summaryCall.params[1]), { crmRawCount: 1, googleRawCount: 0, duplicateCount: 0, googleMailboxStatus: [] });
  } finally { restoreDb(); restoreG(); }
});

test('getRecipientCounts: parses every bucket to an integer and merges the stored build summary', async () => {
  const restoreDb = stub('../db/client', {
    query: async () => ({
      rows: [{
        recipient_build_summary: { crmRawCount: 10, googleRawCount: 5, duplicateCount: 2, googleMailboxStatus: [{ email: 'a@b.com', ok: true, contactCount: 5 }] },
        will_send: '3', manually_excluded: '0', skipped: '2', processing: '0', sent: '5', delivered: '0', failed: '1', bounced: '0', unsubscribed: '0', total: '11',
      }],
    }),
  });
  try {
    const m = freshModule();
    const counts = await m.getRecipientCounts('campaign-1');
    assert.strictEqual(counts.will_send, 3);
    assert.strictEqual(counts.skipped, 2);
    assert.strictEqual(counts.total, 11);
    assert.strictEqual(counts.crm_count, 10);
    assert.strictEqual(counts.google_count, 5);
    assert.strictEqual(counts.duplicate_count, 2);
    assert.strictEqual(counts.excluded_count, 2); // skipped(2) + manually_excluded(0)
    assert.strictEqual(counts.final_count, 3); // == will_send
    assert.deepStrictEqual(counts.google_mailbox_status, [{ email: 'a@b.com', ok: true, contactCount: 5 }]);
  } finally { restoreDb(); }
});

test('getRecipientCounts: a campaign with no recipient_build_summary yet (never built) defaults source counts to 0', async () => {
  const restoreDb = stub('../db/client', {
    query: async () => ({
      rows: [{
        recipient_build_summary: null,
        will_send: '0', manually_excluded: '0', skipped: '0', processing: '0', sent: '0', delivered: '0', failed: '0', bounced: '0', unsubscribed: '0', total: '0',
      }],
    }),
  });
  try {
    const m = freshModule();
    const counts = await m.getRecipientCounts('campaign-1');
    assert.strictEqual(counts.crm_count, 0);
    assert.strictEqual(counts.google_count, 0);
    assert.strictEqual(counts.duplicate_count, 0);
    assert.deepStrictEqual(counts.google_mailbox_status, []);
  } finally { restoreDb(); }
});

test('setManualExclusion: sets excluded_by/excluded_at only when excluding, clears both when including', async () => {
  let capturedParams = null;
  const restoreDb = stub('../db/client', {
    query: async (sql, params) => { capturedParams = params; return { rows: [{ id: 'rec-1', excluded_manually: params[2] }] }; },
  });
  try {
    const m = freshModule();
    await m.setManualExclusion('campaign-1', 'rec-1', true, 'yaron@ecconstructiongroup.com');
    assert.deepStrictEqual(capturedParams, ['campaign-1', 'rec-1', true, 'yaron@ecconstructiongroup.com']);
    await m.setManualExclusion('campaign-1', 'rec-1', false, null);
    assert.deepStrictEqual(capturedParams, ['campaign-1', 'rec-1', false, null]);
  } finally { restoreDb(); }
});
