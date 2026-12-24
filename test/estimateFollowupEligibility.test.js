/* eslint-disable no-undef */
'use strict';

/**
 * estimateFollowupEligibility.test.js — pure unit coverage (no DB) for
 * lib/estimateFollowupEligibility.js, the one place eligibility for the
 * automated 14-day estimate follow-up sequence is decided. db/client is
 * stubbed with a routed fake queryFn so every branch (lead status, email
 * validity, suppression, competing sequence, estimate status) can be
 * driven directly without a live Postgres.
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
  delete require.cache[require.resolve('../lib/estimateFollowupEligibility')];
  return require('../lib/estimateFollowupEligibility');
}

const DEFAULT_LEAD = {
  id: 'lead-1', first_name: 'Jane', last_name: 'Doe', email: 'jane@example.com',
  status: 'Appointment scheduled', owner_id: 'owner-1', customer_reminders_disabled: false, project_type: 'Roofing',
};
const DEFAULT_ESTIMATE = { id: 'est-1', lead_id: 'lead-1', estimate_status: 'Pending', qb_estimate_id: 'QBE-1', customer_email: 'jane@example.com' };

function makeDb({ lead = DEFAULT_LEAD, estimate = DEFAULT_ESTIMATE, suppressed = false, liveSequences = [], liveSequencesForEstimate = [], priorProposalRole = null, signnowSigned = false } = {}) {
  return {
    query: async (sql, params) => {
      if (/FROM leads WHERE id = \$1/.test(sql)) return { rows: lead ? [lead] : [] };
      if (/FROM estimate_followup_suppressions/.test(sql)) return { rows: suppressed ? [{ x: 1 }] : [] };
      if (/FROM email_hard_bounces/.test(sql)) return { rows: [] };
      // Most specific first: resolveProposalRole's own inheritance lookup
      // (SELECT proposal_role ... ORDER BY created_at ASC LIMIT 1) must
      // never fall into hasLiveSequenceForEstimate's broader
      // "WHERE qb_estimate_id ... AND status IN" branch below it.
      if (/SELECT proposal_role FROM estimate_followup_sequences/.test(sql)) {
        return { rows: priorProposalRole ? [{ proposal_role: priorProposalRole }] : [] };
      }
      if (/FROM estimate_followup_sequences\s+WHERE qb_estimate_id/.test(sql)) return { rows: liveSequencesForEstimate.map((id) => ({ id })) };
      if (/FROM estimate_followup_sequences\s+WHERE lead_id/.test(sql)) return { rows: liveSequences.map((id) => ({ id })) };
      if (/FROM handoff_estimates WHERE id = \$1/.test(sql)) return { rows: estimate ? [estimate] : [] };
      if (/FROM signnow_documents/.test(sql)) return { rows: signnowSigned ? [{ id: 'doc-1' }] : [] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

test('isValidEmail: accepts a normal address, rejects missing/malformed ones', () => {
  const restore = stub('../db/client', makeDb());
  try {
    const m = freshModule();
    assert.strictEqual(m.isValidEmail('jane@example.com'), true);
    assert.strictEqual(m.isValidEmail(''), false);
    assert.strictEqual(m.isValidEmail(null), false);
    assert.strictEqual(m.isValidEmail('not-an-email'), false);
    assert.strictEqual(m.isValidEmail('missing@tld'), false);
  } finally { restore(); }
});

test('isSuppressed: true via estimate_followup_suppressions, true via email_hard_bounces alone, false when neither has a row', async () => {
  let queries;
  const restore = stub('../db/client', {
    query: async (sql) => {
      queries = queries || [];
      queries.push(sql);
      if (/FROM estimate_followup_suppressions/.test(sql)) return { rows: queries.featureRow ? [{ x: 1 }] : [] };
      if (/FROM email_hard_bounces/.test(sql)) {
        assert.match(sql, /status = 'active'/);
        return { rows: queries.hardBounceRow ? [{ x: 1 }] : [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  });
  try {
    const m = freshModule();
    assert.strictEqual(await m.isSuppressed(null), false);
    assert.strictEqual(await m.isSuppressed('nobody@example.com'), false);

    queries.featureRow = true;
    assert.strictEqual(await m.isSuppressed('unsubscribed@example.com'), true);

    queries.featureRow = false;
    queries.hardBounceRow = true;
    assert.strictEqual(await m.isSuppressed('bounced@example.com'), true, 'a confirmed hard bounce with NO estimate_followup_suppressions row must still be caught');
  } finally { restore(); }
});

test('DISQUALIFYING_LEAD_STATUSES includes every TERMINAL_LOST_STATUSES value plus Sold', () => {
  const restore = stub('../db/client', makeDb());
  try {
    const m = freshModule();
    const { TERMINAL_LOST_STATUSES } = require('../lib/leadStatus');
    for (const s of TERMINAL_LOST_STATUSES) assert.ok(m.DISQUALIFYING_LEAD_STATUSES.has(s), `missing ${s}`);
    assert.ok(m.DISQUALIFYING_LEAD_STATUSES.has('Sold'));
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: eligible lead + Pending estimate -> eligible, zero reasons', async () => {
  const restore = stub('../db/client', makeDb());
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, true);
    assert.deepStrictEqual(result.reasons, []);
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: lead not found -> not eligible, single reason, null lead/estimate', async () => {
  const restore = stub('../db/client', makeDb({ lead: null }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'nope', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.deepStrictEqual(result.reasons, ['lead_not_found']);
    assert.strictEqual(result.lead, null);
  } finally { restore(); }
});

// 'Sold' is deliberately excluded from this loop — per the December 2026
// "Fully Automatic Estimate and Change Order Follow-Up" requirement, a
// Pending proposal first qualifying while the lead is ALREADY Sold is
// classified proposal_role='additional_work' and is explicitly NOT
// disqualified by Sold (see the dedicated proposalRole/disqualifyingStatusesForRole
// tests below). Lost/Closed Lost/DNQ/Cancelled remain disqualifying for
// EVERY proposal regardless of role — unchanged.
for (const status of ['Lost', 'Closed Lost', 'DNQ', 'Cancelled']) {
  test(`checkEligibilityForEnrollment: disqualifying lead status "${status}" is rejected`, async () => {
    const restore = stub('../db/client', makeDb({ lead: { ...DEFAULT_LEAD, status } }));
    try {
      const m = freshModule();
      const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
      assert.strictEqual(result.eligible, false);
      assert.ok(result.reasons.some((r) => r.startsWith('lead_status_disqualifying')), JSON.stringify(result.reasons));
    } finally { restore(); }
  });
}

test('checkEligibilityForEnrollment: invalid/missing email is rejected', async () => {
  const restore = stub('../db/client', makeDb({ lead: { ...DEFAULT_LEAD, email: null } }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.ok(result.reasons.includes('lead_email_invalid_or_missing'));
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: customer_reminders_disabled is rejected', async () => {
  const restore = stub('../db/client', makeDb({ lead: { ...DEFAULT_LEAD, customer_reminders_disabled: true } }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.ok(result.reasons.includes('customer_reminders_disabled'));
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: a suppressed (unsubscribed) email is rejected even with every other field valid', async () => {
  const restore = stub('../db/client', makeDb({ suppressed: true }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.ok(result.reasons.includes('email_suppressed_unsubscribed'));
  } finally { restore(); }
});

test('checkEligibilityForEnrollment (December 2026 "multiple independent proposals" change): an UNRELATED live sequence elsewhere on the SAME lead (a different qb_estimate_id) no longer blocks enrollment', async () => {
  // liveSequences simulates the OLD lead-wide query returning a row for a
  // different proposal — checkEligibilityForEnrollment must never even
  // issue that query anymore (a change order/revised-estimate scenario:
  // the lead already has another live sequence for a DIFFERENT estimate).
  const restore = stub('../db/client', makeDb({ liveSequences: ['other-seq-for-a-different-estimate'] }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, true);
    assert.deepStrictEqual(result.reasons, []);
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: a competing active/paused sequence for the SAME qb_estimate_id is still rejected (per-estimate liveness unchanged)', async () => {
  const restore = stub('../db/client', makeDb({ liveSequencesForEstimate: ['other-seq-same-estimate'] }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.ok(result.reasons.includes('competing_sequence_for_same_estimate'));
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: proposalRole is derived as "additional_work" when the lead is currently Sold, "original_sale" otherwise', async () => {
  const soldRestore = stub('../db/client', makeDb({ lead: { ...DEFAULT_LEAD, status: 'Sold' } }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.proposalRole, 'additional_work');
    assert.strictEqual(result.eligible, true, 'Sold must not disqualify an additional_work proposal');
  } finally { soldRestore(); }

  const normalRestore = stub('../db/client', makeDb());
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.proposalRole, 'original_sale');
  } finally { normalRestore(); }
});

// ── A->B->A / "revision of an already-Sold lead's ORIGINAL proposal"
// misclassification risk — confirmed and fixed via resolveProposalRole's
// history-based inheritance, not the current lead.status snapshot. ───────
test('resolveProposalRole: with no prior sequence for this qb_estimate_id, falls back to the lead-status derivation (unchanged default behavior)', async () => {
  const restore = stub('../db/client', makeDb({ priorProposalRole: null }));
  try {
    const m = freshModule();
    assert.strictEqual(await m.resolveProposalRole('QBE-1', 'Sold'), 'additional_work');
    assert.strictEqual(await m.resolveProposalRole('QBE-1', 'Appointment scheduled'), 'original_sale');
    assert.strictEqual(await m.resolveProposalRole(null, 'Sold'), 'additional_work', 'a missing qb_estimate_id never queries the DB — falls back immediately');
  } finally { restore(); }
});

test('resolveProposalRole: a prior sequence already exists for this SAME qb_estimate_id as "original_sale" — inherited even though the lead is now Sold (closes the A->B->A / late-revision misclassification bug)', async () => {
  const restore = stub('../db/client', makeDb({ priorProposalRole: 'original_sale' }));
  try {
    const m = freshModule();
    // The lead has since become Sold, but this estimate's REVISION must
    // still be classified as the original sale proposal continuing, never
    // reclassified as a change order just because of when this particular
    // revision happened to sync/enroll.
    assert.strictEqual(await m.resolveProposalRole('QBE-1', 'Sold'), 'original_sale');
  } finally { restore(); }
});

test('resolveProposalRole: a prior sequence already exists for this SAME qb_estimate_id as "additional_work" — inherited regardless of the lead\'s current status', async () => {
  const restore = stub('../db/client', makeDb({ priorProposalRole: 'additional_work' }));
  try {
    const m = freshModule();
    assert.strictEqual(await m.resolveProposalRole('QBE-1', 'Appointment scheduled'), 'additional_work');
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: a REVISION of an ORIGINAL proposal that first qualified before Sold inherits proposal_role="original_sale" on re-enrollment, even though the lead is now Sold — and IS correctly disqualified by Sold, unlike a genuine additional_work proposal', async () => {
  const restore = stub('../db/client', makeDb({ lead: { ...DEFAULT_LEAD, status: 'Sold' }, priorProposalRole: 'original_sale' }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.proposalRole, 'original_sale');
    assert.ok(result.reasons.some((r) => r.startsWith('lead_status_disqualifying')), 'an original-sale proposal must still be stopped by Sold, exactly as before this fix');
  } finally { restore(); }
});

test('disqualifyingStatusesForRole: Lost/DNQ/Cancelled still disqualify an additional_work proposal; only Sold is exempted', async () => {
  const restore = stub('../db/client', makeDb());
  try {
    const m = freshModule();
    const additionalWork = m.disqualifyingStatusesForRole('additional_work');
    assert.ok(!additionalWork.has('Sold'));
    assert.ok(additionalWork.has('Lost'));
    assert.ok(additionalWork.has('DNQ'));
    assert.ok(additionalWork.has('Cancelled'));
    const originalSale = m.disqualifyingStatusesForRole('original_sale');
    assert.ok(originalSale.has('Sold'));
  } finally { restore(); }
});

test('hasLiveSequenceForEstimate: returns false for a null/undefined qb_estimate_id without querying', async () => {
  const restore = stub('../db/client', { query: async () => { throw new Error('must not query when qb_estimate_id is falsy'); } });
  try {
    const m = freshModule();
    assert.strictEqual(await m.hasLiveSequenceForEstimate(null), false);
    assert.strictEqual(await m.hasLiveSequenceForEstimate(undefined), false);
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: a DIFFERENT lead\'s live sequence for the SAME real qb_estimate_id is rejected (HNDF-EST-10260 cross-lead fix)', async () => {
  const restore = stub('../db/client', makeDb({ liveSequencesForEstimate: ['some-other-sequence-on-a-different-lead'] }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.ok(result.reasons.includes('competing_sequence_for_same_estimate'), JSON.stringify(result.reasons));
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: no estimate specified at all is rejected', async () => {
  const restore = stub('../db/client', makeDb());
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: null });
    assert.strictEqual(result.eligible, false);
    assert.ok(result.reasons.includes('no_estimate_specified'));
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: estimate not found is rejected', async () => {
  const restore = stub('../db/client', makeDb({ estimate: null }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'ghost' });
    assert.strictEqual(result.eligible, false);
    assert.ok(result.reasons.includes('estimate_not_found'));
  } finally { restore(); }
});

test('checkEligibilityForEnrollment: estimate linked to a DIFFERENT lead is rejected (never silently re-attributed)', async () => {
  const restore = stub('../db/client', makeDb({ estimate: { ...DEFAULT_ESTIMATE, lead_id: 'some-other-lead' } }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.ok(result.reasons.includes('estimate_not_linked_to_this_lead'));
  } finally { restore(); }
});

for (const status of ['Accepted', 'Closed', 'Rejected', 'Voided']) {
  test(`checkEligibilityForEnrollment: estimate status "${status}" (not Pending) is rejected`, async () => {
    const restore = stub('../db/client', makeDb({ estimate: { ...DEFAULT_ESTIMATE, estimate_status: status } }));
    try {
      const m = freshModule();
      const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
      assert.strictEqual(result.eligible, false);
      assert.ok(result.reasons.some((r) => r === `estimate_not_pending:${status}`));
    } finally { restore(); }
  });
}

test('checkEligibilityForEnrollment: multiple simultaneous disqualifications are ALL reported, not just the first', async () => {
  const restore = stub('../db/client', makeDb({ lead: { ...DEFAULT_LEAD, status: 'Lost', email: null } }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForEnrollment({ leadId: 'lead-1', handoffEstimateId: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.ok(result.reasons.some((r) => r.startsWith('lead_status_disqualifying')));
    assert.ok(result.reasons.includes('lead_email_invalid_or_missing'));
  } finally { restore(); }
});

// ── checkEligibilityForSend — the fresh re-check before every send ────────
test('checkEligibilityForSend: eligible sequence -> eligible:true, reason:null, lead attached', async () => {
  const restore = stub('../db/client', makeDb());
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({ lead_id: 'lead-1', handoff_estimate_id: 'est-1' });
    assert.strictEqual(result.eligible, true);
    assert.strictEqual(result.reason, null);
    assert.strictEqual(result.lead.id, 'lead-1');
  } finally { restore(); }
});

test('checkEligibilityForSend: lead not found', async () => {
  const restore = stub('../db/client', makeDb({ lead: null }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({ lead_id: 'gone', handoff_estimate_id: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.strictEqual(result.reason, 'lead_not_found');
  } finally { restore(); }
});

test('checkEligibilityForSend: lead became terminal-lost since enrollment -> stop reason surfaced', async () => {
  const restore = stub('../db/client', makeDb({ lead: { ...DEFAULT_LEAD, status: 'Sold' } }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({ lead_id: 'lead-1', handoff_estimate_id: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.match(result.reason, /^lead_status_disqualifying:Sold$/);
  } finally { restore(); }
});

test('checkEligibilityForSend: a sequence with proposal_role "additional_work" is NOT stopped by the lead being Sold', async () => {
  const restore = stub('../db/client', makeDb({ lead: { ...DEFAULT_LEAD, status: 'Sold' } }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({ lead_id: 'lead-1', handoff_estimate_id: 'est-1', proposal_role: 'additional_work' });
    assert.strictEqual(result.eligible, true);
  } finally { restore(); }
});

test('checkEligibilityForSend: an "additional_work" sequence IS still stopped by Lost (only Sold is exempted)', async () => {
  const restore = stub('../db/client', makeDb({ lead: { ...DEFAULT_LEAD, status: 'Lost' } }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({ lead_id: 'lead-1', handoff_estimate_id: 'est-1', proposal_role: 'additional_work' });
    assert.strictEqual(result.eligible, false);
    assert.match(result.reason, /^lead_status_disqualifying:Lost$/);
  } finally { restore(); }
});

test('checkEligibilityForSend: an "additional_work" sequence is stopped when a SignNow document for this lead was signed/completed AFTER the proposal was sent — the honest, lead-level safety check', async () => {
  const restore = stub('../db/client', makeDb({ signnowSigned: true }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({
      lead_id: 'lead-1', handoff_estimate_id: 'est-1', proposal_role: 'additional_work',
      estimate_sent_confirmed_at: '2026-11-01T00:00:00Z',
    });
    assert.strictEqual(result.eligible, false);
    assert.strictEqual(result.reason, 'signnow_signed_externally');
  } finally { restore(); }
});

test('checkEligibilityForSend: an "additional_work" sequence with no matching signed SignNow document stays eligible', async () => {
  const restore = stub('../db/client', makeDb({ signnowSigned: false }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({
      lead_id: 'lead-1', handoff_estimate_id: 'est-1', proposal_role: 'additional_work',
      estimate_sent_confirmed_at: '2026-11-01T00:00:00Z',
    });
    assert.strictEqual(result.eligible, true);
  } finally { restore(); }
});

test('checkEligibilityForSend: an "original_sale" sequence is NEVER affected by the SignNow check, even with a matching signed document — the check is additional_work-only by design', async () => {
  const restore = stub('../db/client', makeDb({ signnowSigned: true }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({
      lead_id: 'lead-1', handoff_estimate_id: 'est-1', proposal_role: 'original_sale',
      estimate_sent_confirmed_at: '2026-11-01T00:00:00Z',
    });
    assert.strictEqual(result.eligible, true, 'original_sale sequences are governed only by QuickBooks\' own estimate_status, never by this heuristic');
  } finally { restore(); }
});

test('checkEligibilityForSend: estimate no longer Pending (accepted/voided/declined since enrollment) -> stopped', async () => {
  const restore = stub('../db/client', makeDb({ estimate: { ...DEFAULT_ESTIMATE, estimate_status: 'Accepted' } }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({ lead_id: 'lead-1', handoff_estimate_id: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.strictEqual(result.reason, 'estimate_not_pending:Accepted');
  } finally { restore(); }
});

test('checkEligibilityForSend: sequence with no handoff_estimate_id at all is never eligible', async () => {
  const restore = stub('../db/client', makeDb());
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({ lead_id: 'lead-1', handoff_estimate_id: null });
    assert.strictEqual(result.eligible, false);
    assert.strictEqual(result.reason, 'estimate_not_found');
  } finally { restore(); }
});

test('checkEligibilityForSend: email suppressed since enrollment -> stopped', async () => {
  const restore = stub('../db/client', makeDb({ suppressed: true }));
  try {
    const m = freshModule();
    const result = await m.checkEligibilityForSend({ lead_id: 'lead-1', handoff_estimate_id: 'est-1' });
    assert.strictEqual(result.eligible, false);
    assert.strictEqual(result.reason, 'email_suppressed_unsubscribed');
  } finally { restore(); }
});

// ── isEnteringDisqualifyingStatus (November 2026 — Sold/Lost/DNQ auto-stop) ──
test('isEnteringDisqualifyingStatus: New -> Sold is an entry', () => {
  const m = freshModule();
  assert.strictEqual(m.isEnteringDisqualifyingStatus('New', 'Sold'), true);
});

test('isEnteringDisqualifyingStatus: New -> Lost is an entry', () => {
  const m = freshModule();
  assert.strictEqual(m.isEnteringDisqualifyingStatus('New', 'Lost'), true);
});

test('isEnteringDisqualifyingStatus: New -> DNQ is an entry', () => {
  const m = freshModule();
  assert.strictEqual(m.isEnteringDisqualifyingStatus('New', 'DNQ'), true);
});

test('isEnteringDisqualifyingStatus: Appointment scheduled -> New is never an entry', () => {
  const m = freshModule();
  assert.strictEqual(m.isEnteringDisqualifyingStatus('Appointment scheduled', 'New'), false);
});

test('isEnteringDisqualifyingStatus: an edit that leaves an already-Sold lead Sold is not a re-entry', () => {
  const m = freshModule();
  assert.strictEqual(m.isEnteringDisqualifyingStatus('Sold', 'Sold'), false);
});

test('isEnteringDisqualifyingStatus: moving between two disqualifying statuses (Lost -> DNQ) is not a fresh entry', () => {
  const m = freshModule();
  assert.strictEqual(m.isEnteringDisqualifyingStatus('Lost', 'DNQ'), false);
});

test('isEnteringDisqualifyingStatus: moving between Sold and Lost is not a fresh entry either', () => {
  const m = freshModule();
  assert.strictEqual(m.isEnteringDisqualifyingStatus('Sold', 'Lost'), false);
});

test('isEnteringDisqualifyingStatus: reopening away from Sold/Lost/DNQ is never an entry', () => {
  const m = freshModule();
  assert.strictEqual(m.isEnteringDisqualifyingStatus('DNQ', 'New'), false);
});
