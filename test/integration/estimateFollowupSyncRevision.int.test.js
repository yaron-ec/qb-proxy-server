/* eslint-disable no-undef */
'use strict';

/**
 * estimateFollowupSyncRevision.int.test.js — REAL-Postgres proof of the
 * December 2026 "Fully Automatic Estimate and Change Order Follow-Up"
 * business directive's NEW primary automatic-enrollment trigger: a
 * qualifying new/revised QuickBooks estimate SYNC EVENT (content
 * fingerprint, lib/estimateRevisionDetection.js), never QuickBooks
 * EmailStatus/DeliveryInfo.DeliveryTime, never manual confirmation.
 *
 * Exercises lib/estimateFollowupEngine.js#recordRevisionIfQualifying
 * (the sync-time write hook) and #runSyncRevisionEnrollmentScan (the
 * periodic enrollment scan) directly against real tables — this is the
 * mechanism server.js#runQbEstimateSyncInner, lib/qbSyncTrigger.js, and
 * lib/leadEstimateSync.js all call after persisting a new fingerprint;
 * those three files' own HTTP/QuickBooks-fetch plumbing is exercised by
 * their existing, separate test files (test/qbEstimateSyncManualMatch.test.js,
 * test/estimateSyncRestoration.test.js, etc.), unchanged by this directive.
 *
 * Covers (numbering matches the business directive's own 20 enumerated
 * scenarios, Part A §12): #1 first sync, #2 new proposal for an existing
 * lead, #3 same-ID substantive revision, #4 price/scope adjustment
 * (subsumed by #3's mechanism), #5 routine no-op sync, #6 historical
 * import / baseline establishment, #7 genuine revision of an older
 * estimate, #9 duplicate/concurrent events, #13 Sold customer change
 * order (independent 'additional_work' sequence), #14 multiple
 * independent pending proposals.
 *
 * Skipped without TEST_DATABASE_URL.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const DB_URL = process.env.TEST_DATABASE_URL;
const skip = !DB_URL ? 'TEST_DATABASE_URL not set (needs a disposable, migrated Postgres)' : false;
const ROOT = path.join(__dirname, '..', '..');

if (DB_URL) {
  process.env.DATABASE_URL = DB_URL;
  if (!process.env.DATABASE_SSL) process.env.DATABASE_SSL = 'false';
  process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'int-test-secret-int-test-secret-0123456789';
}

function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
}

let db, engine, revisionDetection, activationCutoff, owner, eligibility;
let companySettingsRestore = null;
let companySettingsIdToCleanUp = null;
const sentEmails = [];
const RUN = `efsr${Date.now().toString(36)}`;

async function makeLead({ email, status = 'Appointment scheduled' } = {}) {
  const r = await db.query(
    `INSERT INTO leads (first_name, last_name, owner_id, status, phone, email, created_at)
     VALUES ('Jane', $1, $2, $3, $4, $5, '2099-01-01') RETURNING id`,
    [RUN, owner, status, `310${Math.floor(1000000 + Math.random() * 8999999)}`, email]
  );
  return r.rows[0].id;
}

// Mirrors the real handoff_estimates shape server.js's sync writes —
// proposal_fingerprint/qb_sync_token/qb_last_updated_time start NULL for a
// "pre-existing, never-fingerprinted" row (the baseline-establishment case).
async function makeHandoffEstimateRow({ leadId, qbEstimateId, status = 'Pending', fingerprint = null, amount = 1000 }) {
  const r = await db.query(
    `INSERT INTO handoff_estimates (lead_id, customer_name, estimate_status, qb_estimate_number, qb_estimate_id, estimate_amount, proposal_fingerprint)
     VALUES ($1, 'Jane Test', $2, $3, $4, $5, $6) RETURNING *`,
    [leadId, status, `EST-${RUN}-${Math.random().toString(36).slice(2, 8)}`, qbEstimateId, amount, fingerprint]
  );
  return r.rows[0];
}

async function countSequencesForLead(leadId) {
  const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM estimate_followup_sequences WHERE lead_id = $1`, [leadId]);
  return rows[0].n;
}

async function countPendingEvents() {
  const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM estimate_revision_events WHERE outcome = 'pending_enrollment'`);
  return rows[0].n;
}

test.before(async () => {
  if (skip) return;
  // Reply monitoring's own module resolves its mailbox key from
  // GMAIL_FROM_ADDRESS as a top-level `const` AT REQUIRE TIME — must be
  // set, and that module's require-cache entry cleared, BEFORE anything
  // (including estimateFollowupEngine, which requires it internally)
  // first loads it, or the checkpoint row below would be inserted under
  // the wrong key. A generic placeholder, never the real mailbox.
  process.env.GMAIL_FROM_ADDRESS = process.env.GMAIL_FROM_ADDRESS || 'followup-test-mailbox@example.com';
  process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED = 'true';
  db = require(path.join(ROOT, 'db/client'));
  stubModule('lib/emailService', {
    send: async (msg) => { sentEmails.push(msg); return { ok: true, gmailMessageId: `m${sentEmails.length}`, threadId: `t${sentEmails.length}` }; },
  });
  for (const mod of ['lib/estimateFollowupEngine', 'lib/estimateFollowupEligibility', 'lib/estimateRevisionDetection', 'lib/estimateFollowupReplyDetection']) {
    delete require.cache[require.resolve(path.join(ROOT, mod))];
  }
  engine = require(path.join(ROOT, 'lib/estimateFollowupEngine'));
  revisionDetection = require(path.join(ROOT, 'lib/estimateRevisionDetection'));
  activationCutoff = require(path.join(ROOT, 'lib/estimateFollowupActivationCutoff'));
  eligibility = require(path.join(ROOT, 'lib/estimateFollowupEligibility'));

  await db.query('TRUNCATE estimate_followup_steps, estimate_followup_sequences, estimate_followup_suppressions, estimate_revision_events CASCADE');
  await db.query(`DELETE FROM handoff_estimates WHERE customer_name = 'Jane Test'`);

  // A permissive, already-approved cutoff (dated safely in the past) so
  // this file's "should enroll" scenarios actually enroll — the dedicated
  // cutoff-interaction tests below temporarily narrow/clear it and restore
  // this same default afterward.
  await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });

  await db.query(`INSERT INTO owners (email, display_name, is_active) VALUES ($1, 'Sync Revision Test Owner', true) ON CONFLICT DO NOTHING`, [`${RUN}.owner@example.com`]);
  owner = (await db.query(`SELECT id FROM owners WHERE email = $1`, [`${RUN}.owner@example.com`])).rows[0].id;

  const existing = (await db.query('SELECT id, company_address, company_city, company_state, company_zip FROM company_settings ORDER BY created_at ASC LIMIT 1')).rows[0];
  if (existing) {
    companySettingsRestore = existing;
    await db.query(`UPDATE company_settings SET company_address='123 Main St', company_city='Los Angeles', company_state='CA', company_zip='90001' WHERE id=$1`, [existing.id]);
  } else {
    const { rows } = await db.query(
      `INSERT INTO company_settings (company_name, company_address, company_city, company_state, company_zip)
       VALUES ('EC Construction Group', '123 Main St', 'Los Angeles', 'CA', '90001') RETURNING id`
    );
    companySettingsIdToCleanUp = rows[0].id;
  }
  require(path.join(ROOT, 'lib/companyConfig')).invalidate();

  // Reply monitoring defaults to unhealthy without a checkpoint row, which
  // would hold every real send (heldForMonitoring) before it ever reaches
  // template rendering — this file's own processEstimateFollowups() test
  // needs a healthy checkpoint to actually exercise the render/send path.
  // Keyed by the SAME GMAIL_FROM_ADDRESS placeholder set above.
  await db.query(
    `INSERT INTO estimate_followup_gmail_checkpoint (mailbox, history_id, status, last_success_at)
     VALUES ($1, '1', 'healthy', NOW())
     ON CONFLICT (mailbox) DO UPDATE SET history_id='1', status='healthy', last_success_at=NOW(), consecutive_failures=0`,
    [process.env.GMAIL_FROM_ADDRESS]
  );
});

test.after(async () => {
  if (skip) return;
  if (companySettingsIdToCleanUp) {
    await db.query('DELETE FROM company_settings WHERE id = $1', [companySettingsIdToCleanUp]);
  } else if (companySettingsRestore) {
    await db.query(
      `UPDATE company_settings SET company_address=$2, company_city=$3, company_state=$4, company_zip=$5 WHERE id=$1`,
      [companySettingsRestore.id, companySettingsRestore.company_address, companySettingsRestore.company_city, companySettingsRestore.company_state, companySettingsRestore.company_zip]
    );
  }
  require(path.join(ROOT, 'lib/companyConfig')).invalidate();
  delete process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED;
  delete process.env.GMAIL_FROM_ADDRESS;
  await db.query(`DELETE FROM app_settings WHERE key = 'estimate_followup_activation_cutoff'`);
  // The "co_day* template set" test (above) saves a REAL active co_day1
  // template via saveTemplateVersion — confirmed, via a December 2026
  // test-pollution audit, to otherwise leak into any later run of this
  // same file (or any other file/admin view that checks for an absence
  // of active co_day* content) sharing this disposable database. Delete
  // every version this file ever wrote, not just deactivate the latest,
  // so a later fresh run starts from the same "no active template" state
  // this file's own tests assume.
  await db.query(`DELETE FROM estimate_followup_templates WHERE template_key LIKE 'co_day%'`);
  await db.pool.end();
});

// ── #1 First sync: a brand-new estimate qualifies on first sight ─────────
test('a brand-new handoff_estimates row (isNewRow=true) records a pending_enrollment event, and the scan enrolls it with method auto_qb_sync_revision', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.firstsync@example.com` });
  const qbEstimateId = `QBID-first-${RUN}`;
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 5000 });
  const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 5000, CustomerMemo: { value: 'Roof' }, Line: [] });

  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fp, previousAmount: null, newAmount: 5000,
  });

  const { rows: evRows } = await db.query(`SELECT * FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId]);
  assert.strictEqual(evRows.length, 1);
  assert.strictEqual(evRows[0].outcome, 'pending_enrollment');

  const summary = await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  assert.ok(summary.enrolled >= 1);

  const sequence = await engine.getSequenceForLead(leadId);
  assert.ok(sequence);
  assert.strictEqual(sequence.status, 'active');
  assert.strictEqual(sequence.enrollment_method, 'auto_qb_sync_revision');
  assert.strictEqual(sequence.estimate_sent_confirmed_by, 'system:qb_sync_revision');
  assert.strictEqual(sequence.proposal_fingerprint, fp);
  assert.strictEqual(sequence.proposal_role, 'original_sale');

  const { rows: evAfter } = await db.query(`SELECT outcome, resulting_sequence_id FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId]);
  assert.strictEqual(evAfter[0].outcome, 'enrolled');
  assert.strictEqual(evAfter[0].resulting_sequence_id, sequence.id);
});

// ── #5 Routine no-op sync: identical content never records an event ──────
test('an existing row re-synced with the IDENTICAL fingerprint is a complete no-op — no event, no error, never re-enrolled', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.noop@example.com` });
  const qbEstimateId = `QBID-noop-${RUN}`;
  const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 2000, CustomerMemo: { value: 'Kitchen' }, Line: [] });
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 2000, fingerprint: fp });

  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: false, previousFingerprint: fp, newFingerprint: fp, previousAmount: 2000, newAmount: 2000,
  });

  const { rows: evRows } = await db.query(`SELECT * FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId]);
  assert.strictEqual(evRows.length, 0, 'an unchanged fingerprint must never create a revision event');

  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  assert.strictEqual(await engine.getSequenceForLead(leadId), null);
});

// ── December 2026 safety-review item: a historical/missing-SyncToken
// record (should not occur in practice — QuickBooks always returns one —
// but migration 2026-89's own design explicitly defends against it)
// must still be recorded and still enroll correctly, honestly WITHOUT
// duplicate protection for that one write, exactly as documented in that
// migration's header and in recordRevisionIfQualifying's own comment.
test('a qualifying revision with a MISSING (null) qb_sync_token is still recorded and enrolled — never silently dropped, and honestly has no duplicate protection for that one write', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.nullsync@example.com` });
  const qbEstimateId = `QBID-nullsync-${RUN}`;
  const fpA = revisionDetection.computeProposalFingerprint({ TotalAmt: 5000, CustomerMemo: {}, Line: [] });
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 5000, fingerprint: null });

  // A genuine new-row transition, but with no SyncToken available (the
  // defended-against edge case) — must not throw, must still record a
  // pending_enrollment event.
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fpA, previousAmount: null, newAmount: 5000,
    qbSyncToken: null,
  });
  let evRows = (await db.query(`SELECT * FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId])).rows;
  assert.strictEqual(evRows.length, 1, 'a missing SyncToken must never cause the event to be silently dropped');
  assert.strictEqual(evRows[0].qb_sync_token, null);
  assert.strictEqual(evRows[0].outcome, 'pending_enrollment');

  // Honest limitation, exercised directly: calling it again with the
  // SAME content and the SAME null SyncToken is NOT deduped (there is no
  // partial-index entry for a null value), unlike a real SyncToken, which
  // IS deduped (covered by the earlier "concurrent/duplicate sync" test
  // above). This is deliberate, documented behavior, not a bug — a
  // second row is expected here specifically because no SyncToken was
  // available to dedupe on.
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fpA, previousAmount: null, newAmount: 5000,
    qbSyncToken: null,
  });
  evRows = (await db.query(`SELECT * FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId])).rows;
  assert.strictEqual(evRows.length, 2, 'without a SyncToken, a repeated call is NOT deduped — the documented, honest tradeoff');

  // Enrollment-time safety (the "one LIVE sequence per lead/estimate"
  // indexes — unaffected by this gap) still holds: there is never more
  // than ONE active/paused sequence at the end. But a REAL, honestly-
  // documented consequence of having no SyncToken to dedupe the events
  // on: the engine has no way to tell "this is the same duplicate event
  // again" from "this is a genuinely new revision that happens to match
  // old content," so it treats the second event exactly like a fresh
  // revision — superseding (stopping) the sequence the first event just
  // created and enrolling a brand-new one in its place. The customer's
  // 6-email schedule restarts from Day 1 rather than continuing
  // uninterrupted; no duplicate send and no two competing live sequences
  // occur, but the reset itself is the real, accepted cost of a missing
  // SyncToken (never observed in practice, since QuickBooks always
  // returns one). This is exactly why item 6 of the December 2026 safety
  // review calls this out explicitly rather than claiming full safety.
  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  const seqRows = (await db.query(
    `SELECT status FROM estimate_followup_sequences WHERE lead_id = $1 ORDER BY created_at ASC`, [leadId]
  )).rows;
  assert.strictEqual(seqRows.length, 2, 'the missing-SyncToken duplicate is treated as a fresh revision — a schedule restart, not a crash or a silently-dropped event');
  assert.strictEqual(seqRows[0].status, 'stopped');
  assert.strictEqual(seqRows[1].status, 'active');
  const liveCount = (await db.query(
    `SELECT COUNT(*)::int AS n FROM estimate_followup_sequences WHERE lead_id = $1 AND status IN ('active','paused')`, [leadId]
  )).rows[0].n;
  assert.strictEqual(liveCount, 1, 'never two competing LIVE sequences, even with the missing-SyncToken gap');
});

// ── #6 Historical import / baseline establishment ─────────────────────────
test('an existing row getting its FIRST-EVER fingerprint (previousFingerprint null, isNewRow false) establishes a baseline and never enrolls', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.baseline@example.com` });
  const qbEstimateId = `QBID-baseline-${RUN}`;
  // Row already existed (e.g. imported before this feature shipped) with
  // no fingerprint on file yet — the exact "every pre-existing row has
  // proposal_fingerprint IS NULL" shape the migration's own header
  // describes.
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 3000, fingerprint: null });
  const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 3000, CustomerMemo: {}, Line: [] });

  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: false, previousFingerprint: null, newFingerprint: fp, previousAmount: 3000, newAmount: 3000,
  });

  const { rows: evRows } = await db.query(`SELECT * FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId]);
  assert.strictEqual(evRows.length, 1);
  assert.strictEqual(evRows[0].outcome, 'baseline_established');

  const summary = await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  // The scan only ever reads outcome='pending_enrollment' — a
  // baseline_established row is never even selected, let alone enrolled.
  assert.strictEqual(summary.scanned, 0);
  assert.strictEqual(await engine.getSequenceForLead(leadId), null, 'a baseline establishment must never auto-enroll');
});

// ── #3/#4/#7 Same-ID substantive revision: supersedes the prior sequence ──
test('a genuine content change on the SAME qb_estimate_id stops the prior sequence and enrolls a brand-new one, linked via superseded_by_sequence_id', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.revision@example.com` });
  const qbEstimateId = `QBID-revised-${RUN}`;
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 1000 });
  const fp1 = revisionDetection.computeProposalFingerprint({ TotalAmt: 1000, CustomerMemo: {}, Line: [] });

  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fp1, previousAmount: null, newAmount: 1000,
  });
  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  const seq1 = await engine.getSequenceForLead(leadId);
  assert.strictEqual(seq1.status, 'active');

  // A real price/scope revision — same estimate, different content.
  await db.query(`UPDATE handoff_estimates SET proposal_fingerprint = $2, estimate_amount = $3 WHERE id = $1`, [row.id, fp1, 1000]);
  const fp2 = revisionDetection.computeProposalFingerprint({ TotalAmt: 1800, CustomerMemo: {}, Line: [] });
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: false, previousFingerprint: fp1, newFingerprint: fp2, previousAmount: 1000, newAmount: 1800,
  });
  const summary2 = await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  assert.ok(summary2.enrolled >= 1);

  const { rows: seq1Rows } = await db.query('SELECT * FROM estimate_followup_sequences WHERE id = $1', [seq1.id]);
  assert.strictEqual(seq1Rows[0].status, 'stopped');
  assert.strictEqual(seq1Rows[0].stopped_reason, 'superseded_by_revision');

  const seq2 = await engine.getSequenceForLead(leadId); // most recent by created_at
  assert.notStrictEqual(seq2.id, seq1.id);
  assert.strictEqual(seq2.status, 'active');
  assert.strictEqual(seq2.proposal_fingerprint, fp2);
  assert.strictEqual(seq1Rows[0].superseded_by_sequence_id, seq2.id, 'the OLD sequence must durably point at its replacement');

  // Never two live sequences for the same estimate at once.
  const { rows: liveCount } = await db.query(
    `SELECT COUNT(*)::int AS n FROM estimate_followup_sequences WHERE qb_estimate_id = $1 AND status IN ('active','paused')`, [qbEstimateId]
  );
  assert.strictEqual(liveCount[0].n, 1);
});

// ── #2/#14 New proposal for an existing lead / independent proposals ─────
test('two genuinely different qb_estimate_ids for the same lead both enroll their own independent active sequence', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.independent@example.com` });
  const row1 = await makeHandoffEstimateRow({ leadId, qbEstimateId: `QBID-ind1-${RUN}`, amount: 1000 });
  const row2 = await makeHandoffEstimateRow({ leadId, qbEstimateId: `QBID-ind2-${RUN}`, amount: 2000 });
  const fp1 = revisionDetection.computeProposalFingerprint({ TotalAmt: 1000, CustomerMemo: {}, Line: [] });
  const fp2 = revisionDetection.computeProposalFingerprint({ TotalAmt: 2000, CustomerMemo: {}, Line: [] });

  await engine.recordRevisionIfQualifying({ leadId, handoffEstimateId: row1.id, qbEstimateId: row1.qb_estimate_id, qbEstimateNumber: row1.qb_estimate_number, isNewRow: true, previousFingerprint: null, newFingerprint: fp1, previousAmount: null, newAmount: 1000 });
  await engine.recordRevisionIfQualifying({ leadId, handoffEstimateId: row2.id, qbEstimateId: row2.qb_estimate_id, qbEstimateNumber: row2.qb_estimate_number, isNewRow: true, previousFingerprint: null, newFingerprint: fp2, previousAmount: null, newAmount: 2000 });

  const summary = await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  assert.strictEqual(summary.enrolled, 2);
  assert.strictEqual(await countSequencesForLead(leadId), 2);

  const { rows } = await db.query(`SELECT status FROM estimate_followup_sequences WHERE lead_id = $1`, [leadId]);
  assert.ok(rows.every((r) => r.status === 'active'));
});

// ── #9 Duplicate/concurrent sync events never double-enroll ───────────────
// Updated for migration 2026-89: identity is now (qb_estimate_id,
// qb_sync_token) — QuickBooks' own optimistic-concurrency counter — never
// content fingerprint alone. A real duplicate/concurrent/retried sync of
// the exact SAME QuickBooks state reports the exact SAME SyncToken, which
// is the scenario this test reproduces (all three concurrent calls carry
// the identical qbSyncToken, exactly as three racing workers processing
// the same webhook/cron tick would observe for one unchanged estimate).
test('the SAME (qb_estimate_id, qb_sync_token) pair recorded concurrently (a duplicate/retried sync) is idempotent — one event, one enrollment', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.dupe@example.com` });
  const qbEstimateId = `QBID-dupe-${RUN}`;
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 4000 });
  const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 4000, CustomerMemo: {}, Line: [] });

  const args = { leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number, isNewRow: true, previousFingerprint: null, newFingerprint: fp, previousAmount: null, newAmount: 4000, qbSyncToken: '3' };
  await Promise.all([engine.recordRevisionIfQualifying(args), engine.recordRevisionIfQualifying(args), engine.recordRevisionIfQualifying(args)]);

  const { rows: evRows } = await db.query(`SELECT * FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId]);
  assert.strictEqual(evRows.length, 1, 'ON CONFLICT (qb_estimate_id, qb_sync_token) DO NOTHING — never a duplicate event row for the same real sync observation');

  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  assert.strictEqual(await countSequencesForLead(leadId), 1);
});

// ── #9b A -> B -> A revision sequence: all three genuinely re-issued
// proposal versions must independently qualify (the exact bug migration
// 2026-89 fixes — previously, returning to a PREVIOUSLY-SEEN fingerprint
// was silently suppressed because BOTH of migration 2026-87's uniqueness
// mechanisms keyed off content alone) ──────────────────────────────────
test('a genuine A -> B -> A revision sequence (three distinct QuickBooks SyncTokens) records THREE qualifying events and enrolls a sequence for the third, not just the first', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.abaRevision@example.com` });
  const qbEstimateId = `QBID-aba-${RUN}`;
  const fpA = revisionDetection.computeProposalFingerprint({ TotalAmt: 20000, CustomerMemo: {}, Line: [] });
  const fpB = revisionDetection.computeProposalFingerprint({ TotalAmt: 18000, CustomerMemo: {}, Line: [] });
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 20000 });

  // Event 1: baseline -> A ($20,000), SyncToken "1".
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fpA, previousAmount: null, newAmount: 20000,
    qbSyncToken: '1',
  });
  // Event 2: A -> B ($18,000), SyncToken "2".
  await db.query(`UPDATE handoff_estimates SET proposal_fingerprint = $2, estimate_amount = $3 WHERE id = $1`, [row.id, fpA, 20000]);
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: false, previousFingerprint: fpA, newFingerprint: fpB, previousAmount: 20000, newAmount: 18000,
    qbSyncToken: '2',
  });
  // Event 3: B -> A again ($20,000 restored), SyncToken "3" — the exact
  // transition migration 2026-87's old constraints silently swallowed.
  await db.query(`UPDATE handoff_estimates SET proposal_fingerprint = $2, estimate_amount = $3 WHERE id = $1`, [row.id, fpB, 18000]);
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: false, previousFingerprint: fpB, newFingerprint: fpA, previousAmount: 18000, newAmount: 20000,
    qbSyncToken: '3',
  });

  const { rows: evRows } = await db.query(
    `SELECT outcome, new_fingerprint, qb_sync_token FROM estimate_revision_events WHERE qb_estimate_id = $1 ORDER BY qb_sync_token::int ASC`,
    [qbEstimateId]
  );
  assert.strictEqual(evRows.length, 3, 'all three genuinely re-issued versions must be recorded — the third (a return to fingerprint A) must NOT be silently discarded');
  // Event 1 is isNewRow=true -> 'first_proposal' transition, which already
  // qualifies for immediate enrollment (same as test #1 above) — the
  // original $20,000 proposal is itself a real, follow-up-worthy event,
  // not merely a silent baseline.
  assert.strictEqual(evRows[0].outcome, 'pending_enrollment');
  assert.strictEqual(evRows[1].outcome, 'pending_enrollment');
  assert.strictEqual(evRows[2].outcome, 'pending_enrollment');
  assert.strictEqual(evRows[2].new_fingerprint, fpA, 'the third event correctly reports a return to fingerprint A');

  const summary = await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  assert.strictEqual(summary.enrolled, 3, 'the original $20,000 proposal, the $18,000 revision, and the return-to-$20,000 revision must each get their own qualifying enrollment');

  const { rows: seqRows } = await db.query(
    `SELECT status, proposal_fingerprint FROM estimate_followup_sequences WHERE lead_id = $1 ORDER BY created_at ASC`,
    [leadId]
  );
  assert.strictEqual(seqRows.length, 3, 'three independent sequences must exist — A, then B, then the return to A — the third must not be blocked by a stale fingerprint-level index entry from the first time A was seen');
  assert.strictEqual(seqRows[0].status, 'stopped');
  assert.strictEqual(seqRows[1].status, 'stopped');
  assert.strictEqual(seqRows[2].status, 'active', 'the most recent (return-to-A) sequence must be active, not silently discarded');
  assert.strictEqual(seqRows[2].proposal_fingerprint, fpA);
});

// ── #9c the SAME qb_sync_token for a GENUINE revision (not merely an
// unchanged resync) observed concurrently via two racing code paths (e.g.
// the 15-minute cron and a webhook-triggered sync both processing the
// same Intuit notification for the same underlying change) is still
// correctly deduplicated to exactly one event/enrollment ──────────────
test('two concurrent workers racing on the SAME genuine revision (identical qb_sync_token, previous->new fingerprint) record exactly one event and one enrollment', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.raceSameToken@example.com` });
  const qbEstimateId = `QBID-race-${RUN}`;
  const fpA = revisionDetection.computeProposalFingerprint({ TotalAmt: 5000, CustomerMemo: {}, Line: [] });
  const fpB = revisionDetection.computeProposalFingerprint({ TotalAmt: 5500, CustomerMemo: {}, Line: [] });
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 5000, fingerprint: fpA });

  const raceArgs = {
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: false, previousFingerprint: fpA, newFingerprint: fpB, previousAmount: 5000, newAmount: 5500,
    qbSyncToken: '9',
  };
  await Promise.all([
    engine.recordRevisionIfQualifying(raceArgs),
    engine.recordRevisionIfQualifying(raceArgs),
    engine.recordRevisionIfQualifying(raceArgs),
  ]);

  const { rows: evRows } = await db.query(`SELECT * FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId]);
  assert.strictEqual(evRows.length, 1, 'three racing workers reporting the identical SyncToken for the SAME genuine revision must produce exactly one event row');

  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  assert.strictEqual(await countSequencesForLead(leadId), 1, 'and exactly one enrolled sequence, never three');
});

// ── #13 Sold customer change order: independent additional_work sequence ──
test('a lead already Sold gets its own additional_work sequence for a NEW estimate synced after the sale', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.soldchangeorder@example.com`, status: 'Sold' });
  const qbEstimateId = `QBID-changeorder-${RUN}`;
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 6000 });
  const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 6000, CustomerMemo: { value: 'Change order — add deck' }, Line: [] });

  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fp, previousAmount: null, newAmount: 6000,
  });
  const summary = await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  assert.ok(summary.enrolled >= 1);

  const sequence = await engine.getSequenceForLead(leadId);
  assert.strictEqual(sequence.status, 'active');
  assert.strictEqual(sequence.proposal_role, 'additional_work');

  // Confirm the lead's own status is untouched by this (Sold stays Sold —
  // never reopened/changed by an additional-work enrollment).
  const { rows: leadRows } = await db.query('SELECT status FROM leads WHERE id = $1', [leadId]);
  assert.strictEqual(leadRows[0].status, 'Sold');
});

// ── Cutoff interaction: anchored to detected_at, not "now" ────────────────
test('a pending_enrollment event detected BEFORE the approved cutoff stays excluded even once the scan runs well after the cutoff was approved', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.beforecutoff@example.com` });
  const qbEstimateId = `QBID-beforecutoff-${RUN}`;
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 1500 });
  const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 1500, CustomerMemo: {}, Line: [] });

  // Record the event with a detected_at 10 days in the past — simulating
  // an event that accumulated DURING a pre-approval baseline window.
  await db.query(
    `INSERT INTO estimate_revision_events (lead_id, handoff_estimate_id, qb_estimate_id, qb_estimate_number, previous_fingerprint, new_fingerprint, previous_amount, new_amount, outcome, detected_at)
     VALUES ($1,$2,$3,$4,NULL,$5,NULL,$6,'pending_enrollment', NOW() - INTERVAL '10 days')`,
    [leadId, row.id, qbEstimateId, row.qb_estimate_number, fp, 1500]
  );

  // Approve a cutoff dated only 2 days ago — the event's own detected_at
  // (10 days ago) is BEFORE that cutoff.
  await activationCutoff.setActivationCutoff({ cutoffAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(), maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  try {
    const summary = await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
    assert.ok(summary.historicalExcluded >= 1);
    assert.ok(summary.historicalExclusionReasons.before_activation_cutoff >= 1);
    assert.strictEqual(await engine.getSequenceForLead(leadId), null, 'never a catch-up flood for an event that predates the approved cutoff');

    const { rows: evRows } = await db.query(`SELECT outcome FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId]);
    assert.strictEqual(evRows[0].outcome, 'pending_enrollment', 'left retryable, never marked blocked — a FUTURE, earlier-dated cutoff could still include it');
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
    // This event is DELIBERATELY left 'pending_enrollment' by design (the
    // whole point of the assertion above) — but once the cutoff above is
    // restored to the permissive default for every OTHER test in this
    // file, a later test's own call to runSyncRevisionEnrollmentScan()
    // would otherwise pick this stale, 10-day-old event back up and
    // enroll it, polluting that test's own due-step expectations. Resolve
    // it here so it can never leak into another test's scan call.
    await db.query(`DELETE FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId]);
  }
});

test('no activation cutoff configured at all: every pending_enrollment event is excluded, never enrolled', { skip }, async () => {
  await db.query(`DELETE FROM app_settings WHERE key = 'estimate_followup_activation_cutoff'`);
  try {
    const leadId = await makeLead({ email: `${RUN}.nocutoff@example.com` });
    const qbEstimateId = `QBID-nocutoff-${RUN}`;
    const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 900 });
    const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 900, CustomerMemo: {}, Line: [] });
    await engine.recordRevisionIfQualifying({
      leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
      isNewRow: true, previousFingerprint: null, newFingerprint: fp, previousAmount: null, newAmount: 900,
    });
    const summary = await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
    assert.ok(summary.historicalExclusionReasons.activation_cutoff_not_configured >= 1);
    assert.strictEqual(await engine.getSequenceForLead(leadId), null);
    // Left 'pending_enrollment' by design — resolved here (not left for a
    // later test's own scan call to pick up) for the same test-isolation
    // reason as the "before the approved cutoff" test above.
    await db.query(`DELETE FROM estimate_revision_events WHERE qb_estimate_id = $1`, [qbEstimateId]);
  } finally {
    await activationCutoff.setActivationCutoff({ cutoffAt: '2020-01-01T00:00:00Z', maxAgeDays: 36500, setBy: 'test-setup@example.com' });
  }
});

// ── §8 Change-order template set: structural safety + real content works ──
test('an additional_work sequence is given co_day* step keys, never sends with no active co_day1 template on file (retries then fails terminally), and sends correctly once real content is saved', { skip }, async () => {
  const templates = require(path.join(ROOT, 'lib/estimateFollowupTemplates'));
  const leadId = await makeLead({ email: `${RUN}.cotemplate@example.com`, status: 'Sold' });
  const qbEstimateId = `QBID-cotemplate-${RUN}`;
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 1200 });
  const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 1200, CustomerMemo: {}, Line: [] });

  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fp, previousAmount: null, newAmount: 1200,
  });
  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  const sequence = await engine.getSequenceForLead(leadId);
  assert.strictEqual(sequence.proposal_role, 'additional_work');

  const steps = (await engine.getStepsForSequence(sequence.id)).sort((a, b) => a.step_number - b.step_number);
  assert.deepStrictEqual(steps.map((s) => s.template_key), ['co_day1', 'co_day3', 'co_day5', 'co_day8', 'co_day11', 'co_day14']);

  // Make step 1 due now, then process — co_day1 has no active template yet.
  const leadEmail = `${RUN}.cotemplate@example.com`;
  await db.query(`UPDATE estimate_followup_steps SET due_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [steps[0].id]);
  sentEmails.length = 0;
  for (let i = 0; i < 5; i++) {
    await engine.processEstimateFollowups({ dryRun: false, triggeredBy: 'test' });
  }
  // A real, internal staff FAILURE-ALERT email (lib/estimateFollowupAlerts.js,
  // to the staff SYSTEM_FAILURE recipients) is expected and correct once the
  // step fails terminally — this assertion checks specifically that the
  // CUSTOMER was never sent any placeholder/draft content, which is the
  // actual safety property this test exists to prove.
  assert.ok(!sentEmails.some((m) => (Array.isArray(m.to) ? m.to : [m.to]).includes(leadEmail)), 'never sends placeholder/draft content to the customer for an unapproved template');
  const { rows: afterRetries } = await db.query('SELECT status, attempts FROM estimate_followup_steps WHERE id = $1', [steps[0].id]);
  assert.strictEqual(afterRetries[0].status, 'failed', 'exhausts MAX_STEP_ATTEMPTS and fails terminally, never sends anything in the meantime');
  assert.ok(afterRetries[0].attempts >= 5);

  // Now the owner approves real content via the SAME saveTemplateVersion
  // mechanism the original 6 templates already use.
  await templates.saveTemplateVersion({ templateKey: 'co_day1', subject: 'Approved change order follow-up', bodyHtml: '<p>Hi {{first_name}}, approved content from {{sales_rep_name}}.</p>', createdBy: 'owner@example.com' });
  await db.query(`UPDATE estimate_followup_steps SET status='pending', attempts=0, last_error=NULL WHERE id = $1`, [steps[0].id]);
  sentEmails.length = 0;
  const summary = await engine.processEstimateFollowups({ dryRun: false, triggeredBy: 'test' });
  assert.strictEqual(summary.sent, 1);
  const customerSends = sentEmails.filter((m) => (Array.isArray(m.to) ? m.to : [m.to]).includes(leadEmail));
  assert.strictEqual(customerSends.length, 1);
  assert.ok(customerSends[0].subject.includes('Approved change order follow-up'));
});

// ── December 2026 safety review item 3: SignNow-aware final eligibility
// check, additional_work (change-order) sequences only — real Postgres,
// a genuine signnow_documents row, end to end through
// processEstimateFollowups' own stop-on-ineligible path. ──────────────
test('an additional_work sequence is automatically stopped once a SignNow document for the lead is signed/completed after the proposal was sent — the new final eligibility check', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.signnowstop@example.com`, status: 'Sold' });
  const qbEstimateId = `QBID-signnowstop-${RUN}`;
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 2500 });
  const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 2500, CustomerMemo: {}, Line: [] });

  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fp, previousAmount: null, newAmount: 2500,
  });
  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  const sequence = await engine.getSequenceForLead(leadId);
  assert.strictEqual(sequence.proposal_role, 'additional_work');
  assert.strictEqual(sequence.status, 'active');

  // A real SignNow document for this SAME lead, signed AFTER the
  // proposal's own confirmed-sent instant — the exact signal this check
  // reacts to. document_name/template_id deliberately carry no reference
  // to this specific estimate — signnow_documents has no such column, by
  // design (the honest limitation this check documents).
  await db.query(
    `INSERT INTO signnow_documents (lead_id, document_name, status, signed_at)
     VALUES ($1, 'Change Order Agreement', 'completed', NOW())`,
    [leadId]
  );

  const steps = (await engine.getStepsForSequence(sequence.id)).sort((a, b) => a.step_number - b.step_number);
  await db.query(`UPDATE estimate_followup_steps SET due_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [steps[0].id]);

  const summary = await engine.processEstimateFollowups({ dryRun: false, triggeredBy: 'test' });
  assert.strictEqual(summary.stopped, 1, 'the due step must be caught by the eligibility re-check and stop the sequence, never send');
  assert.strictEqual(summary.sent, 0);

  const after = await engine.getSequenceForLead(leadId);
  assert.strictEqual(after.status, 'stopped');
  assert.strictEqual(after.stopped_reason, 'signnow_signed_externally');
});

test('an additional_work sequence is NOT stopped by a SignNow document signed BEFORE the proposal was sent (the original contract, not this change order)', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.signnowbefore@example.com`, status: 'Sold' });
  // The lead's ORIGINAL contract was signed well before this change-order
  // proposal even existed — must never be mistaken for approval of the
  // change order itself.
  await db.query(
    `INSERT INTO signnow_documents (lead_id, document_name, status, signed_at)
     VALUES ($1, 'Home Improvement Contract', 'completed', NOW() - INTERVAL '30 days')`,
    [leadId]
  );
  const qbEstimateId = `QBID-signnowbefore-${RUN}`;
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 1800 });
  const fp = revisionDetection.computeProposalFingerprint({ TotalAmt: 1800, CustomerMemo: {}, Line: [] });

  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fp, previousAmount: null, newAmount: 1800,
  });
  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  const sequence = await engine.getSequenceForLead(leadId);
  assert.strictEqual(sequence.proposal_role, 'additional_work');

  const elig = await eligibility.checkEligibilityForSend(sequence);
  assert.strictEqual(elig.eligible, true, 'a signature that predates this proposal must never be treated as approving it');
});

// ── recordRevisionIfQualifying: no leadId means no event at all ──────────
test('recordRevisionIfQualifying is a complete no-op when there is no matched lead yet', { skip }, async () => {
  const before = await countPendingEvents();
  await engine.recordRevisionIfQualifying({
    leadId: null, handoffEstimateId: null, qbEstimateId: `QBID-unmatched-${RUN}`, qbEstimateNumber: 'EST-X',
    isNewRow: true, previousFingerprint: null, newFingerprint: 'deadbeef', previousAmount: null, newAmount: 100,
  });
  assert.strictEqual(await countPendingEvents(), before);
});

// ── §11 Dry-Run Report surfaces the new fields, never labels a sync as a
// verified email delivery ───────────────────────────────────────────────
test('getDryRunEligibilityReport surfaces proposal_type, revision identifier, baseline status, and pending_sync_enrollment state — never labeling a sync as verified email delivery', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.report@example.com`, status: 'Sold' });
  const qbEstimateId = `QBID-report-${RUN}`;
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 2500, fingerprint: null });

  // Not yet baselined — proposal_fingerprint is still NULL on the row.
  const reportBefore = await engine.getDryRunEligibilityReport();
  const rowBefore = reportBefore.leads.find((l) => l.estimate_id === row.id);
  assert.ok(rowBefore);
  assert.strictEqual(rowBefore.has_baseline, false);
  assert.strictEqual(rowBefore.current_revision_identifier, null);
  assert.strictEqual(rowBefore.proposal_type, 'additional_work', 'Sold lead -> additional_work preview, even before enrollment');
  assert.ok(reportBefore.pending_estimates_without_baseline >= 1);

  // Sync establishes the baseline, then a genuine revision records a
  // pending_enrollment event — the report must now show
  // pending_sync_enrollment with a real qualifying_sync_timestamp.
  const fp1 = revisionDetection.computeProposalFingerprint({ TotalAmt: 2500, CustomerMemo: {}, Line: [] });
  await db.query(`UPDATE handoff_estimates SET proposal_fingerprint = $2 WHERE id = $1`, [row.id, fp1]);
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: false, previousFingerprint: null, newFingerprint: fp1, previousAmount: 2500, newAmount: 2500,
  });
  // That first fingerprint write was itself the baseline-establishment
  // event (previousFingerprint null) — never enrolled, never reported as
  // pending. A SECOND, genuine content change is what actually qualifies.
  const fp2 = revisionDetection.computeProposalFingerprint({ TotalAmt: 3200, CustomerMemo: {}, Line: [] });
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: false, previousFingerprint: fp1, newFingerprint: fp2, previousAmount: 2500, newAmount: 3200,
  });
  await db.query(`UPDATE handoff_estimates SET proposal_fingerprint = $2 WHERE id = $1`, [row.id, fp2]);

  const reportMid = await engine.getDryRunEligibilityReport();
  const rowMid = reportMid.leads.find((l) => l.estimate_id === row.id);
  assert.strictEqual(rowMid.state, 'pending_sync_enrollment');
  assert.ok(rowMid.qualifying_sync_timestamp);
  assert.strictEqual(rowMid.has_baseline, true);
  assert.strictEqual(rowMid.current_revision_identifier, fp2.slice(0, 12));

  // Never, anywhere in this report row, a field claiming verified email
  // delivery for a sync-triggered event.
  assert.strictEqual(JSON.stringify(rowMid).includes('verified_sent_at'), false);

  // Once enrolled, the report shows the full enrollment detail.
  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  const reportAfter = await engine.getDryRunEligibilityReport();
  const rowAfter = reportAfter.leads.find((l) => l.estimate_id === row.id);
  assert.strictEqual(rowAfter.state, 'already_enrolled');
  assert.strictEqual(rowAfter.enrollment_method, 'auto_qb_sync_revision');
  assert.strictEqual(rowAfter.proposal_role, 'additional_work');
  assert.ok(rowAfter.qualifying_sync_timestamp);
});

// ── #14b "original-sale proposal revised after the lead already became
// Sold" must NOT be misclassified as a change order — end-to-end through
// the real sync-revision engine + a genuine leads.status DB update, not
// just the eligibility module's own unit coverage. ───────────────────────
test('a REVISION of the ORIGINAL proposal that only syncs/enrolls AFTER the lead has become Sold still inherits proposal_role="original_sale" from its own earlier history, and is correctly stopped by Sold — never misclassified as additional_work', { skip }, async () => {
  const leadId = await makeLead({ email: `${RUN}.lateRevisionSold@example.com` });
  const qbEstimateId = `QBID-laterevsold-${RUN}`;
  const fpOriginal = revisionDetection.computeProposalFingerprint({ TotalAmt: 20000, CustomerMemo: {}, Line: [] });
  const row = await makeHandoffEstimateRow({ leadId, qbEstimateId, amount: 20000 });

  // Step 1: the ORIGINAL proposal is synced and enrolled while the lead is
  // still an ordinary open lead — correctly 'original_sale'.
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: true, previousFingerprint: null, newFingerprint: fpOriginal, previousAmount: null, newAmount: 20000,
    qbSyncToken: '1',
  });
  await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });
  const seq1 = await engine.getSequenceForLead(leadId);
  assert.strictEqual(seq1.proposal_role, 'original_sale');

  // Step 2: the customer signs — the lead becomes Sold on the strength of
  // this exact proposal. The real stop hook (routes/leads.js's Sold-entry
  // handler) calls stopActiveSequencesForLead(leadId, reason, {onlyRole:
  // 'original_sale'}) — exercised directly here, matching that call site
  // exactly (same args, same order).
  await db.query(`UPDATE leads SET status = 'Sold' WHERE id = $1`, [leadId]);
  await engine.stopActiveSequencesForLead(leadId, 'lead_status_Sold', { onlyRole: 'original_sale' });
  const { rows: seq1AfterStop } = await db.query('SELECT status FROM estimate_followup_sequences WHERE id = $1', [seq1.id]);
  assert.strictEqual(seq1AfterStop[0].status, 'stopped');

  // Step 3: days later, QuickBooks/Handoff issues a genuine REVISION of
  // THAT SAME original estimate (same qb_estimate_id, new SyncToken) —
  // e.g. a scope/price correction before final invoicing. This is NOT a
  // new change order; it is the same proposal continuing. Before the fix,
  // proposalRole would have been re-derived from the lead's CURRENT status
  // (now Sold) and wrongly classified as 'additional_work'.
  await db.query(`UPDATE handoff_estimates SET proposal_fingerprint = $2, estimate_amount = $3 WHERE id = $1`, [row.id, fpOriginal, 20000]);
  const fpRevised = revisionDetection.computeProposalFingerprint({ TotalAmt: 20500, CustomerMemo: {}, Line: [] });
  await engine.recordRevisionIfQualifying({
    leadId, handoffEstimateId: row.id, qbEstimateId, qbEstimateNumber: row.qb_estimate_number,
    isNewRow: false, previousFingerprint: fpOriginal, newFingerprint: fpRevised, previousAmount: 20000, newAmount: 20500,
    qbSyncToken: '2',
  });
  const summary = await engine.runSyncRevisionEnrollmentScan({ triggeredBy: 'test' });

  // Correctly classified 'original_sale' (inherited from qb_estimate_id's
  // own history) means it is immediately disqualified by the lead's
  // CURRENT Sold status — never silently enrolled as a live, sending
  // change-order sequence for a customer who has already signed and
  // whose original contract is simply being corrected.
  assert.strictEqual(summary.enrolled, 0, 'a revision of the ORIGINAL proposal must never enroll a live sequence once the lead is Sold — it is not a change order');
  const { rows: seq2Rows } = await db.query(
    `SELECT proposal_role, status FROM estimate_followup_sequences WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  // No second sequence was ever created for this correctly-disqualified
  // revision — the pre-existing, now-stopped seq1 remains the only row.
  const { rows: countRows } = await db.query('SELECT COUNT(*)::int AS n FROM estimate_followup_sequences WHERE lead_id = $1', [leadId]);
  assert.strictEqual(countRows[0].n, 1, 'the disqualified revision never created a second sequence row');
  assert.strictEqual(seq2Rows[0].status, 'stopped');
  assert.strictEqual(seq2Rows[0].proposal_role, 'original_sale');
});
