/* eslint-disable no-undef */
'use strict';

/**
 * estimateFollowupActivationCutoff.test.js — pure unit coverage (DB-stubbed)
 * for lib/estimateFollowupActivationCutoff.js: the persisted cutoff
 * read/write shape and classifyEnrollmentTiming's full decision matrix.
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
  delete require.cache[require.resolve('../lib/estimateFollowupActivationCutoff')];
  return require('../lib/estimateFollowupActivationCutoff');
}

const DAY_MS = 24 * 60 * 60 * 1000;

test('getActivationCutoff: no row at all -> cutoffAt null, maxAgeDays defaults to 14', async () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    const cutoff = await m.getActivationCutoff();
    assert.strictEqual(cutoff.cutoffAt, null);
    assert.strictEqual(cutoff.maxAgeDays, 14);
    assert.strictEqual(cutoff.setBy, null);
  } finally { restore(); }
});

test('getActivationCutoff: returns the persisted value verbatim', async () => {
  const value = { cutoffAt: '2026-12-01T00:00:00.000Z', maxAgeDays: 10, setBy: 'yaron@ecconstructiongroup.com', setAt: '2026-12-01T00:05:00.000Z' };
  const restore = stub('../db/client', { query: async () => ({ rows: [{ value }] }) });
  try {
    const m = freshModule();
    const cutoff = await m.getActivationCutoff();
    assert.deepStrictEqual(cutoff, value);
  } finally { restore(); }
});

test('getActivationCutoff: an invalid/missing maxAgeDays on the stored row falls back to the default rather than NaN/0', async () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [{ value: { cutoffAt: '2026-12-01T00:00:00.000Z', maxAgeDays: 0 } }] }) });
  try {
    const m = freshModule();
    const cutoff = await m.getActivationCutoff();
    assert.strictEqual(cutoff.maxAgeDays, 14);
  } finally { restore(); }
});

test('setActivationCutoff: requires setBy, a valid cutoffAt, and a positive maxAgeDays', async () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    await assert.rejects(() => m.setActivationCutoff({ cutoffAt: '2026-12-01T00:00:00Z' }), /setBy is required/);
    await assert.rejects(() => m.setActivationCutoff({ cutoffAt: 'not-a-date', setBy: 'a@b.com' }), /must be a valid timestamp/);
    await assert.rejects(() => m.setActivationCutoff({ cutoffAt: '2026-12-01T00:00:00Z', maxAgeDays: 0, setBy: 'a@b.com' }), /must be a positive number/);
    await assert.rejects(() => m.setActivationCutoff({ cutoffAt: '2026-12-01T00:00:00Z', maxAgeDays: -5, setBy: 'a@b.com' }), /must be a positive number/);
  } finally { restore(); }
});

test('setActivationCutoff: persists an upsert with the exact shape, defaulting maxAgeDays when omitted', async () => {
  let capturedSql = null;
  let capturedParams = null;
  const restore = stub('../db/client', {
    query: async (sql, params) => { capturedSql = sql; capturedParams = params; return { rows: [] }; },
  });
  try {
    const m = freshModule();
    const saved = await m.setActivationCutoff({ cutoffAt: '2026-12-01T00:00:00Z', setBy: 'yaron@ecconstructiongroup.com' });
    assert.match(capturedSql, /INSERT INTO app_settings/);
    assert.match(capturedSql, /ON CONFLICT \(key\) DO UPDATE/);
    assert.strictEqual(capturedParams[0], 'estimate_followup_activation_cutoff');
    const persisted = JSON.parse(capturedParams[1]);
    assert.strictEqual(persisted.cutoffAt, '2026-12-01T00:00:00.000Z');
    assert.strictEqual(persisted.maxAgeDays, 14);
    assert.strictEqual(persisted.setBy, 'yaron@ecconstructiongroup.com');
    assert.ok(persisted.setAt);
    assert.strictEqual(saved.maxAgeDays, 14);
  } finally { restore(); }
});

test('classifyEnrollmentTiming: no cutoff configured -> never autoEligible, even for a send from seconds ago, and never isHistorical by that reason alone', () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    const nowMs = Date.now();
    const result = m.classifyEnrollmentTiming({ sentAtMs: nowMs - 1000, nowMs, cutoff: { cutoffAt: null, maxAgeDays: 14 } });
    assert.strictEqual(result.autoEligible, false);
    assert.deepStrictEqual(result.reasons, ['activation_cutoff_not_configured']);
    assert.strictEqual(result.isHistorical, false);
  } finally { restore(); }
});

test('classifyEnrollmentTiming: sent after the cutoff and within max age -> autoEligible, never historical', () => {
  const m = freshModule();
  const nowMs = Date.now();
  const cutoff = { cutoffAt: new Date(nowMs - 30 * DAY_MS).toISOString(), maxAgeDays: 14 };
  const result = m.classifyEnrollmentTiming({ sentAtMs: nowMs - 2 * DAY_MS, nowMs, cutoff });
  assert.strictEqual(result.autoEligible, true);
  assert.deepStrictEqual(result.reasons, []);
  assert.strictEqual(result.isHistorical, false);
});

test('classifyEnrollmentTiming: sent BEFORE the configured cutoff -> never autoEligible, IS historical', () => {
  const m = freshModule();
  const nowMs = Date.now();
  const cutoff = { cutoffAt: new Date(nowMs - 5 * DAY_MS).toISOString(), maxAgeDays: 14 };
  const result = m.classifyEnrollmentTiming({ sentAtMs: nowMs - 10 * DAY_MS, nowMs, cutoff });
  assert.strictEqual(result.autoEligible, false);
  assert.ok(result.reasons.includes('before_activation_cutoff'));
  assert.strictEqual(result.isHistorical, true);
});

test('classifyEnrollmentTiming: sent AFTER the cutoff but older than maxAgeDays -> never autoEligible, IS historical', () => {
  const m = freshModule();
  const nowMs = Date.now();
  const cutoff = { cutoffAt: new Date(nowMs - 60 * DAY_MS).toISOString(), maxAgeDays: 14 };
  const result = m.classifyEnrollmentTiming({ sentAtMs: nowMs - 20 * DAY_MS, nowMs, cutoff });
  assert.strictEqual(result.autoEligible, false);
  assert.ok(result.reasons.includes('verified_send_evidence_exceeds_max_age'));
  assert.strictEqual(result.isHistorical, true);
});

test('classifyEnrollmentTiming: both reasons can apply simultaneously (before cutoff AND stale)', () => {
  const m = freshModule();
  const nowMs = Date.now();
  const cutoff = { cutoffAt: new Date(nowMs - 10 * DAY_MS).toISOString(), maxAgeDays: 14 };
  const result = m.classifyEnrollmentTiming({ sentAtMs: nowMs - 40 * DAY_MS, nowMs, cutoff });
  assert.strictEqual(result.autoEligible, false);
  assert.ok(result.reasons.includes('before_activation_cutoff'));
  assert.ok(result.reasons.includes('verified_send_evidence_exceeds_max_age'));
  assert.strictEqual(result.isHistorical, true);
});

test('classifyEnrollmentTiming: a sentAt exactly AT the cutoff instant is eligible (on-or-after, never exclusive)', () => {
  const m = freshModule();
  const nowMs = Date.now();
  const cutoffAt = new Date(nowMs - DAY_MS).toISOString();
  const result = m.classifyEnrollmentTiming({ sentAtMs: new Date(cutoffAt).getTime(), nowMs, cutoff: { cutoffAt, maxAgeDays: 14 } });
  assert.strictEqual(result.autoEligible, true);
  assert.strictEqual(result.isHistorical, false);
});

test('classifyEnrollmentTiming: reports real ageDays for display/logging', () => {
  const m = freshModule();
  const nowMs = Date.now();
  const result = m.classifyEnrollmentTiming({ sentAtMs: nowMs - 7 * DAY_MS, nowMs, cutoff: { cutoffAt: new Date(nowMs - 30 * DAY_MS).toISOString(), maxAgeDays: 14 } });
  assert.ok(Math.abs(result.ageDays - 7) < 0.01);
});

test('evaluateEnrollmentTiming: fetches the cutoff once and classifies in one call', async () => {
  const nowMs = Date.now();
  const stored = { cutoffAt: new Date(nowMs - 30 * DAY_MS).toISOString(), maxAgeDays: 14, setBy: 'a@b.com', setAt: new Date().toISOString() };
  const restore = stub('../db/client', { query: async () => ({ rows: [{ value: stored }] }) });
  try {
    const m = freshModule();
    const result = await m.evaluateEnrollmentTiming({ sentAtMs: nowMs - DAY_MS, nowMs });
    assert.strictEqual(result.autoEligible, true);
  } finally { restore(); }
});

// December 2026 production incident: an admin saved the cutoff as
// "December 11, 2026, 9:05 AM Pacific" via the CRM, but the stored/
// displayed value read back as December 10 — the CRM's own control only
// ever sent a bare date, converted as literal UTC midnight (4pm Pacific
// the PREVIOUS day in December, UTC-8). setActivationCutoff now accepts
// cutoffDate/cutoffTime (Pacific wall-clock) and converts via the same
// DST-safe pacificToUtcMs every other Pacific-wall-clock input in this
// codebase already uses.
test('setActivationCutoff: cutoffDate/cutoffTime (Pacific) converts to the correct UTC instant — the exact incident reproduced and fixed', async () => {
  let capturedParams = null;
  const restore = stub('../db/client', {
    query: async (sql, params) => { capturedParams = params; return { rows: [] }; },
  });
  try {
    const m = freshModule();
    // 9:05 AM Pacific Standard Time on Dec 11, 2026 (PST is UTC-8 in December,
    // no DST in effect) is 17:05 UTC on the SAME calendar day — never Dec 10.
    const saved = await m.setActivationCutoff({ cutoffDate: '2026-12-11', cutoffTime: '09:05', setBy: 'yaron@ecconstructiongroup.com' });
    assert.strictEqual(saved.cutoffAt, '2026-12-11T17:05:00.000Z');
    const persisted = JSON.parse(capturedParams[1]);
    assert.strictEqual(persisted.cutoffAt, '2026-12-11T17:05:00.000Z');
    // Reading it back in Pacific must reproduce the exact calendar date/time
    // the admin typed — the literal incident-reporting criterion.
    const pacificParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date(saved.cutoffAt)).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
    assert.strictEqual(`${pacificParts.year}-${pacificParts.month}-${pacificParts.day}`, '2026-12-11');
    assert.strictEqual(`${pacificParts.hour}:${pacificParts.minute}`, '09:05');
  } finally { restore(); }
});

test('setActivationCutoff: cutoffDate with no cutoffTime defaults to Pacific midnight of that date, not UTC midnight', async () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    const saved = await m.setActivationCutoff({ cutoffDate: '2026-12-11', setBy: 'yaron@ecconstructiongroup.com' });
    // Pacific midnight Dec 11 (PST, UTC-8) is 08:00 UTC Dec 11 — never
    // 00:00 UTC Dec 11 (which is 4pm Pacific on Dec 10, the exact bug).
    assert.strictEqual(saved.cutoffAt, '2026-12-11T08:00:00.000Z');
  } finally { restore(); }
});

test('setActivationCutoff: cutoffAt (raw ISO) remains accepted for backward compatibility when cutoffDate is omitted', async () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    const saved = await m.setActivationCutoff({ cutoffAt: '2026-12-01T00:00:00Z', setBy: 'yaron@ecconstructiongroup.com' });
    assert.strictEqual(saved.cutoffAt, '2026-12-01T00:00:00.000Z');
  } finally { restore(); }
});

test('setActivationCutoff: cutoffDate takes precedence over a simultaneously-passed cutoffAt', async () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    const saved = await m.setActivationCutoff({ cutoffAt: '2099-01-01T00:00:00Z', cutoffDate: '2026-12-11', cutoffTime: '09:05', setBy: 'yaron@ecconstructiongroup.com' });
    assert.strictEqual(saved.cutoffAt, '2026-12-11T17:05:00.000Z');
  } finally { restore(); }
});
