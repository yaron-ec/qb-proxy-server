/* eslint-disable no-undef */
'use strict';

/**
 * estimateFollowupRuntimeConfig.test.js — pure unit coverage (DB stubbed,
 * no real Postgres) for lib/estimateFollowupRuntimeConfig.js: the single,
 * shared source of truth for the three estimate-followup runtime flags
 * that previously drifted between qb-proxy-server and
 * artistic-determination because each read an independent env var.
 */
const test = require('node:test');
const assert = require('node:assert');

function stubDb(queryFn) {
  const p = require.resolve('../db/client');
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: { query: queryFn } };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

function freshModule() {
  delete require.cache[require.resolve('../lib/estimateFollowupRuntimeConfig')];
  return require('../lib/estimateFollowupRuntimeConfig');
}

test('getRuntimeFlags falls back to env vars when no app_settings row exists', async () => {
  const restore = stubDb(async () => ({ rows: [] }));
  const prevDry = process.env.ESTIMATE_FOLLOWUP_DRY_RUN;
  const prevDetect = process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED;
  try {
    delete process.env.ESTIMATE_FOLLOWUP_DRY_RUN; // default true
    process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED = 'true';
    const flags = await freshModule().getRuntimeFlags();
    assert.strictEqual(flags.dryRun, true);
    assert.strictEqual(flags.replyDetectionEnabled, true);
    assert.strictEqual(flags.source, 'env_fallback');
  } finally {
    restore();
    if (prevDry === undefined) delete process.env.ESTIMATE_FOLLOWUP_DRY_RUN; else process.env.ESTIMATE_FOLLOWUP_DRY_RUN = prevDry;
    if (prevDetect === undefined) delete process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED; else process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED = prevDetect;
  }
});

test('getRuntimeFlags prefers the DB row over env vars once seeded — this is the actual fix: both services reading the same row can never drift apart again', async () => {
  const restore = stubDb(async () => ({
    rows: [{ value: { dryRun: true, replyDetectionEnabled: true, replyNotificationsEnabled: false, setBy: 'migration:2026-93', setAt: null } }],
  }));
  const prevDetect = process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED;
  try {
    delete process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED; // env says disabled; DB row must win
    const flags = await freshModule().getRuntimeFlags();
    assert.strictEqual(flags.replyDetectionEnabled, true, 'DB row must win over the (unset) env var — this is the exact split the fix closes');
    assert.strictEqual(flags.source, 'app_settings');
  } finally {
    restore();
    if (prevDetect === undefined) delete process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED; else process.env.ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED = prevDetect;
  }
});

test('getRuntimeFlags fails open to env vars on a DB read error', async () => {
  const restore = stubDb(async () => { throw new Error('connection refused'); });
  try {
    const flags = await freshModule().getRuntimeFlags();
    assert.strictEqual(flags.source, 'env_fallback');
    assert.strictEqual(typeof flags.dryRun, 'boolean');
  } finally { restore(); }
});

test('setRuntimeFlags merges onto the current value — never silently resets a flag the caller did not mention', async () => {
  let written = null;
  const restore = stubDb(async (sql, params) => {
    if (/SELECT value/.test(sql)) return { rows: [{ value: { dryRun: true, replyDetectionEnabled: true, replyNotificationsEnabled: true } }] };
    written = params[1];
    return { rows: [] };
  });
  try {
    await freshModule().setRuntimeFlags({ replyNotificationsEnabled: false, setBy: 'yaron@ecconstructiongroup.com' });
    const saved = JSON.parse(written);
    assert.strictEqual(saved.dryRun, true, 'untouched field preserved');
    assert.strictEqual(saved.replyDetectionEnabled, true, 'untouched field preserved');
    assert.strictEqual(saved.replyNotificationsEnabled, false, 'the one field the caller changed');
    assert.strictEqual(saved.setBy, 'yaron@ecconstructiongroup.com');
  } finally { restore(); }
});

test('setRuntimeFlags requires setBy — must be attributable to a real operator', async () => {
  const restore = stubDb(async () => ({ rows: [] }));
  try {
    await assert.rejects(() => freshModule().setRuntimeFlags({ dryRun: false }), /setBy is required/);
  } finally { restore(); }
});
