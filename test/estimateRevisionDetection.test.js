/* eslint-disable no-undef */
'use strict';

/**
 * estimateRevisionDetection.test.js — pure unit coverage (no DB, no
 * network) for the content-fingerprint computation and the
 * fingerprint-transition classifier that decide whether a QuickBooks
 * Estimate sync is a genuinely new/revised customer-facing proposal.
 */
const test = require('node:test');
const assert = require('node:assert');
const m = require('../lib/estimateRevisionDetection');

function baseEstimate(overrides = {}) {
  return {
    Id: '123',
    DocNumber: 'HNDF-EST-100',
    TotalAmt: 1000,
    TxnDate: '2026-01-01',
    SyncToken: '0',
    MetaData: { LastUpdatedTime: '2026-01-01T10:00:00-08:00' },
    CustomerMemo: { value: 'Bathroom remodel' },
    PrivateNote: 'internal note nobody should see',
    Line: [
      { LineNum: 1, DetailType: 'SalesItemLineDetail', Amount: 1000, Description: 'Remodel shower',
        SalesItemLineDetail: { ItemRef: { value: '1', name: 'Labor' }, Qty: 1, UnitPrice: 1000 } },
    ],
    ...overrides,
  };
}

test('computeProposalFingerprint: identical content produces the identical fingerprint', () => {
  const a = m.computeProposalFingerprint(baseEstimate());
  const b = m.computeProposalFingerprint(baseEstimate());
  assert.strictEqual(a, b);
});

test('computeProposalFingerprint: a changed TotalAmt changes the fingerprint', () => {
  const a = m.computeProposalFingerprint(baseEstimate());
  const b = m.computeProposalFingerprint(baseEstimate({ TotalAmt: 1200 }));
  assert.notStrictEqual(a, b);
});

test('computeProposalFingerprint: a changed line item (quantity) changes the fingerprint', () => {
  const a = m.computeProposalFingerprint(baseEstimate());
  const revised = baseEstimate();
  revised.Line[0].SalesItemLineDetail.Qty = 2;
  const b = m.computeProposalFingerprint(revised);
  assert.notStrictEqual(a, b);
});

test('computeProposalFingerprint: an added line item changes the fingerprint', () => {
  const a = m.computeProposalFingerprint(baseEstimate());
  const revised = baseEstimate();
  revised.Line.push({ LineNum: 2, DetailType: 'SalesItemLineDetail', Amount: 300, Description: 'Add tile backsplash',
    SalesItemLineDetail: { ItemRef: { value: '2', name: 'Materials' }, Qty: 1, UnitPrice: 300 } });
  const b = m.computeProposalFingerprint(revised);
  assert.notStrictEqual(a, b);
});

test('computeProposalFingerprint: a changed customer-facing memo changes the fingerprint', () => {
  const a = m.computeProposalFingerprint(baseEstimate());
  const b = m.computeProposalFingerprint(baseEstimate({ CustomerMemo: { value: 'Bathroom + kitchen remodel' } }));
  assert.notStrictEqual(a, b);
});

test('computeProposalFingerprint: a SubTotalLineDetail summary line never affects the fingerprint', () => {
  const withoutSubtotal = baseEstimate();
  const withSubtotal = baseEstimate();
  withSubtotal.Line.push({ LineNum: 2, DetailType: 'SubTotalLineDetail', Amount: 1000 });
  assert.strictEqual(m.computeProposalFingerprint(withoutSubtotal), m.computeProposalFingerprint(withSubtotal));
});

test('computeProposalFingerprint: PrivateNote (internal-only) never affects the fingerprint', () => {
  const a = m.computeProposalFingerprint(baseEstimate({ PrivateNote: 'original internal note' }));
  const b = m.computeProposalFingerprint(baseEstimate({ PrivateNote: 'a completely different internal note' }));
  assert.strictEqual(a, b);
});

test('computeProposalFingerprint: TxnDate alone (an administrative date) never affects the fingerprint', () => {
  const a = m.computeProposalFingerprint(baseEstimate({ TxnDate: '2026-01-01' }));
  const b = m.computeProposalFingerprint(baseEstimate({ TxnDate: '2026-06-15' }));
  assert.strictEqual(a, b);
});

test('computeProposalFingerprint: SyncToken alone (a version counter) never affects the fingerprint', () => {
  const a = m.computeProposalFingerprint(baseEstimate({ SyncToken: '0' }));
  const b = m.computeProposalFingerprint(baseEstimate({ SyncToken: '7' }));
  assert.strictEqual(a, b);
});

test('computeProposalFingerprint: MetaData.LastUpdatedTime alone (a sync timestamp) never affects the fingerprint', () => {
  const a = m.computeProposalFingerprint(baseEstimate({ MetaData: { LastUpdatedTime: '2026-01-01T10:00:00-08:00' } }));
  const b = m.computeProposalFingerprint(baseEstimate({ MetaData: { LastUpdatedTime: '2026-11-01T10:00:00-08:00' } }));
  assert.strictEqual(a, b);
});

test('computeProposalFingerprint: reordered-but-identical lines (same LineNum values) produce the identical fingerprint regardless of array order', () => {
  const inOrder = baseEstimate({
    Line: [
      { LineNum: 1, DetailType: 'SalesItemLineDetail', Amount: 500, Description: 'Labor', SalesItemLineDetail: { ItemRef: { value: '1' }, Qty: 1, UnitPrice: 500 } },
      { LineNum: 2, DetailType: 'SalesItemLineDetail', Amount: 300, Description: 'Materials', SalesItemLineDetail: { ItemRef: { value: '2' }, Qty: 1, UnitPrice: 300 } },
    ],
  });
  const outOfOrder = baseEstimate({
    Line: [
      { LineNum: 2, DetailType: 'SalesItemLineDetail', Amount: 300, Description: 'Materials', SalesItemLineDetail: { ItemRef: { value: '2' }, Qty: 1, UnitPrice: 300 } },
      { LineNum: 1, DetailType: 'SalesItemLineDetail', Amount: 500, Description: 'Labor', SalesItemLineDetail: { ItemRef: { value: '1' }, Qty: 1, UnitPrice: 500 } },
    ],
  });
  assert.strictEqual(m.computeProposalFingerprint(inOrder), m.computeProposalFingerprint(outOfOrder));
});

test('computeProposalFingerprint: a genuine reorder (swapped LineNum values on different content) DOES change the fingerprint', () => {
  const original = baseEstimate({
    Line: [
      { LineNum: 1, DetailType: 'SalesItemLineDetail', Amount: 500, Description: 'Demo', SalesItemLineDetail: { ItemRef: { value: '1' }, Qty: 1, UnitPrice: 500 } },
      { LineNum: 2, DetailType: 'SalesItemLineDetail', Amount: 300, Description: 'Install', SalesItemLineDetail: { ItemRef: { value: '2' }, Qty: 1, UnitPrice: 300 } },
    ],
  });
  const reordered = baseEstimate({
    Line: [
      { LineNum: 1, DetailType: 'SalesItemLineDetail', Amount: 300, Description: 'Install', SalesItemLineDetail: { ItemRef: { value: '2' }, Qty: 1, UnitPrice: 300 } },
      { LineNum: 2, DetailType: 'SalesItemLineDetail', Amount: 500, Description: 'Demo', SalesItemLineDetail: { ItemRef: { value: '1' }, Qty: 1, UnitPrice: 500 } },
    ],
  });
  assert.notStrictEqual(m.computeProposalFingerprint(original), m.computeProposalFingerprint(reordered));
});

test('extractRevisionEvidence: returns fingerprint + SyncToken + LastUpdatedTime, never fabricating a value when absent', () => {
  const ev = m.extractRevisionEvidence(baseEstimate());
  assert.strictEqual(typeof ev.fingerprint, 'string');
  assert.strictEqual(ev.qbSyncToken, '0');
  assert.strictEqual(ev.qbLastUpdatedTime, '2026-01-01T10:00:00-08:00');

  const noMeta = m.extractRevisionEvidence(baseEstimate({ SyncToken: undefined, MetaData: undefined }));
  assert.strictEqual(noMeta.qbSyncToken, null);
  assert.strictEqual(noMeta.qbLastUpdatedTime, null);
});

test('classifyFingerprintTransition: brand-new row -> first_proposal (qualifies)', () => {
  assert.strictEqual(m.classifyFingerprintTransition({ isNewRow: true, previousFingerprint: null, newFingerprint: 'abc' }), 'first_proposal');
});

test('classifyFingerprintTransition: existing row, no fingerprint on file yet -> baseline_established (never qualifies)', () => {
  assert.strictEqual(m.classifyFingerprintTransition({ isNewRow: false, previousFingerprint: null, newFingerprint: 'abc' }), 'baseline_established');
});

test('classifyFingerprintTransition: existing row, identical fingerprint -> unchanged (never qualifies)', () => {
  assert.strictEqual(m.classifyFingerprintTransition({ isNewRow: false, previousFingerprint: 'abc', newFingerprint: 'abc' }), 'unchanged');
});

test('classifyFingerprintTransition: existing row, different fingerprint -> revised (qualifies)', () => {
  assert.strictEqual(m.classifyFingerprintTransition({ isNewRow: false, previousFingerprint: 'abc', newFingerprint: 'def' }), 'revised');
});
