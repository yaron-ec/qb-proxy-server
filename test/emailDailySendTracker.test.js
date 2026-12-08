/* eslint-disable no-undef */
'use strict';

/**
 * emailDailySendTracker.test.js — pure unit coverage (DB-stubbed) for
 * lib/emailDailySendTracker.js: env-var cap parsing, the exact
 * INSERT...ON CONFLICT upsert shape, and checkDailyCapacity's fail-OPEN
 * guarantee on a DB read error.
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
  delete require.cache[require.resolve('../lib/emailDailySendTracker')];
  return require('../lib/emailDailySendTracker');
}

const ORIG_CAP = process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP;
test.after(() => {
  if (ORIG_CAP === undefined) delete process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP;
  else process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP = ORIG_CAP;
});

test('getDailyCap: defaults to 1500 when the env var is unset', () => {
  delete process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP;
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    assert.strictEqual(m.getDailyCap(), 1500);
  } finally { restore(); }
});

test('getDailyCap: respects a valid positive override', () => {
  process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP = '300';
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    assert.strictEqual(m.getDailyCap(), 300);
  } finally { restore(); delete process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP; }
});

test('getDailyCap: ignores a zero/negative/non-numeric override and falls back to the default', () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    for (const bad of ['0', '-5', 'abc', '']) {
      process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP = bad;
      assert.strictEqual(m.getDailyCap(), 1500, `bad value ${JSON.stringify(bad)} should fall back to default`);
    }
  } finally { restore(); delete process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP; }
});

test('recordSend: upserts today\'s row with an ON CONFLICT additive increment', async () => {
  let captured = null;
  const restore = stub('../db/client', { query: async (sql, params) => { captured = { sql, params }; return { rows: [] }; } });
  try {
    const m = freshModule();
    await m.recordSend(3);
    assert.ok(/INSERT INTO email_daily_send_counts/.test(captured.sql));
    assert.ok(/ON CONFLICT \(send_date\) DO UPDATE SET sent_count = email_daily_send_counts\.sent_count \+ \$2/.test(captured.sql));
    assert.strictEqual(captured.params[1], 3);
    assert.match(captured.params[0], /^\d{4}-\d{2}-\d{2}$/);
  } finally { restore(); }
});

test('recordSend: defaults to incrementing by 1', async () => {
  let captured = null;
  const restore = stub('../db/client', { query: async (sql, params) => { captured = { sql, params }; return { rows: [] }; } });
  try {
    const m = freshModule();
    await m.recordSend();
    assert.strictEqual(captured.params[1], 1);
  } finally { restore(); }
});

test('getTodaysSentCount: returns 0 when no row exists yet for today', async () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [] }) });
  try {
    const m = freshModule();
    assert.strictEqual(await m.getTodaysSentCount(), 0);
  } finally { restore(); }
});

test('getTodaysSentCount: parses the stored count', async () => {
  const restore = stub('../db/client', { query: async () => ({ rows: [{ sent_count: '47' }] }) });
  try {
    const m = freshModule();
    assert.strictEqual(await m.getTodaysSentCount(), 47);
  } finally { restore(); }
});

test('checkDailyCapacity: allowed=true with correct remaining when under cap', async () => {
  process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP = '100';
  const restore = stub('../db/client', { query: async () => ({ rows: [{ sent_count: '40' }] }) });
  try {
    const m = freshModule();
    const result = await m.checkDailyCapacity();
    assert.deepStrictEqual(result, { allowed: true, sentToday: 40, cap: 100, remaining: 60 });
  } finally { restore(); delete process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP; }
});

test('checkDailyCapacity: allowed=false once the cap is reached or exceeded, remaining never negative', async () => {
  process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP = '100';
  const restore = stub('../db/client', { query: async () => ({ rows: [{ sent_count: '150' }] }) });
  try {
    const m = freshModule();
    const result = await m.checkDailyCapacity();
    assert.strictEqual(result.allowed, false);
    assert.strictEqual(result.remaining, 0);
  } finally { restore(); delete process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP; }
});

test('checkDailyCapacity: fails OPEN (allowed:true) on a DB read error, never silently blocks all sending', async () => {
  const restore = stub('../db/client', { query: async () => { throw new Error('connection refused'); } });
  try {
    const m = freshModule();
    const result = await m.checkDailyCapacity();
    assert.strictEqual(result.allowed, true);
    assert.strictEqual(result.sentToday, null);
    assert.ok(result.checkError);
  } finally { restore(); }
});
