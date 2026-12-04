/* eslint-disable no-undef */
'use strict';

/**
 * systemHealthChecks.test.js — CRM System Health real-integration-audit pass.
 * Proves the evidence-based 6-state model (lib/systemHealthChecks.js):
 *   - credential_present is always computed from real stored/env evidence,
 *     never fabricated;
 *   - a live_check is only ever attempted when verify:true is passed, and
 *     every one of them is a stubbed version of an already-existing,
 *     already-proven-safe read-only call (never a real network request in
 *     this test file);
 *   - deriveState()'s 6-state machine (DISABLED, NOT_CONFIGURED, CONFIGURED,
 *     CONNECTED, DEGRADED, DISCONNECTED) is applied identically regardless
 *     of which integration produced the evidence;
 *   - a DISABLED-looking module whose flag has NO real enforcement
 *     (gmail/sms/website_intake) is never forced to DISABLED by the flag
 *     alone — only genuine credential absence does that.
 */
const test = require('node:test');
const assert = require('node:assert');

// ── Stub db/client + companyConfig BEFORE requiring the module under test,
// since systemHealthChecks.js requires both at its top level. ──────────────
let queryImpl = async () => { throw new Error('unexpected query in test'); };
const dbPath = require.resolve('../db/client');
delete require.cache[dbPath];
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { query: (...a) => queryImpl(...a) },
};

let enabledModulesImpl = {};
const companyConfigPath = require.resolve('../lib/companyConfig');
delete require.cache[companyConfigPath];
require.cache[companyConfigPath] = {
  id: companyConfigPath, filename: companyConfigPath, loaded: true,
  exports: { getCompanyConfig: async () => ({ enabled_modules: enabledModulesImpl }) },
};

delete require.cache[require.resolve('../lib/systemHealthChecks')];
const {
  deriveState, getIntegrationHealth, MODULE_FLAG_ENFORCED,
  checkQuickBooks, checkGmail, checkGoogleCalendar, checkGoogleContacts, checkGoogleSheetsExport,
  checkSignNow, checkHandoff, checkHandoffEstimatesSync, checkTwilio, checkMeta, checkWebsiteIntake,
} = require('../lib/systemHealthChecks');

// Helper: stub a lazily-`require()`d module (one required inside a function
// body, not at systemHealthChecks.js's top level) for the duration of a test.
function stub(modPath, exportsObj) {
  const p = require.resolve(modPath);
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) { prev[k] = process.env[k]; process.env[k] = vars[k]; }
  return Promise.resolve(fn()).finally(() => {
    for (const k of Object.keys(vars)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  });
}

// ── deriveState() — the one state machine, tested in isolation ────────────
test('deriveState: DISABLED only when the flag is both enforced and off', () => {
  assert.strictEqual(deriveState({ moduleEnabled: false, flagEnforced: true, result: { credential_present: true, live_check: { ok: true, degraded: false } } }), 'DISABLED');
  // Flag not enforced (known gap, e.g. gmail/sms/website_intake): the module
  // being "off" in Company Settings must NEVER report DISABLED — only real
  // credential absence does.
  assert.strictEqual(deriveState({ moduleEnabled: false, flagEnforced: false, result: { credential_present: true, live_check: null } }), 'CONFIGURED');
});

test('deriveState: NOT_CONFIGURED when no credential evidence exists', () => {
  assert.strictEqual(deriveState({ moduleEnabled: true, flagEnforced: true, result: { credential_present: false, live_check: null } }), 'NOT_CONFIGURED');
});

test('deriveState: CONFIGURED when credential present but no live check was run', () => {
  assert.strictEqual(deriveState({ moduleEnabled: true, flagEnforced: true, result: { credential_present: true, live_check: null } }), 'CONFIGURED');
});

test('deriveState: CONNECTED / DEGRADED / DISCONNECTED map from live_check.ok/degraded', () => {
  const base = { moduleEnabled: true, flagEnforced: true };
  assert.strictEqual(deriveState({ ...base, result: { credential_present: true, live_check: { ok: true, degraded: false } } }), 'CONNECTED');
  assert.strictEqual(deriveState({ ...base, result: { credential_present: true, live_check: { ok: true, degraded: true } } }), 'DEGRADED');
  assert.strictEqual(deriveState({ ...base, result: { credential_present: true, live_check: { ok: false, degraded: false } } }), 'DISCONNECTED');
});

// October 2026 production finding: deriveState() never actually reached its
// own DEGRADED branch for an ok:false live_check — the exact shape every
// `liveCheck(false, true, ...)` transient-failure call site in this file
// produces (QuickBooks 429/5xx, a Calendar quota error, a bare network
// exception in Gmail/SignNow/Handoff/Twilio's own catch block, even the
// top-level "health check itself failed" catch-all). Every one of those fell
// through to DISCONNECTED, so System Health showed "Disconnected" right next
// to a message that explicitly said "likely transient" — this is the EXACT
// case the previous test (deliberately) never covered.
test('deriveState: ok:false + degraded:true (the actual shape of every transient-failure live_check in this file) -> DEGRADED, never DISCONNECTED', () => {
  const base = { moduleEnabled: true, flagEnforced: true };
  assert.strictEqual(deriveState({ ...base, result: { credential_present: true, live_check: { ok: false, degraded: true } } }), 'DEGRADED');
});

test('deriveState: the full pipeline — checkQuickBooks\'s real 429 output, run through deriveState, is DEGRADED (reproduces the reported incident end-to-end)', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const restoreMgr = stub('../lib/qbTokenManager', {
    verifyConnection: async () => ({ ok: false, status: 429, reconnectRequired: false }),
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.match(result.live_check.message, /429/);
    assert.strictEqual(
      deriveState({ moduleEnabled: true, flagEnforced: true, result }),
      'DEGRADED',
      'a successful token refresh followed by a rate-limited data call must never present as Disconnected'
    );
  } finally { restoreStore(); restoreMgr(); }
});

// ── QuickBooks ──────────────────────────────────────────────────────────
test('checkQuickBooks: no persisted tokens -> NOT_CONFIGURED shape, never calls verifyConnection', async () => {
  const restore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => null,
    credentialStatus: async () => { throw new Error('should not be called'); },
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(result.credential_present, false);
    assert.strictEqual(result.live_check, null);
  } finally { restore(); }
});

test('checkQuickBooks: tokens present, verify:false -> CONFIGURED shape, no live call attempted', async () => {
  const restore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x', refresh_token: 'y' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  try {
    const result = await checkQuickBooks({ verify: false });
    assert.strictEqual(result.credential_present, true);
    assert.strictEqual(result.live_check, null);
  } finally { restore(); }
});

test('checkQuickBooks: surfaces api_usage and customer_cache fields, clearly labeled as locally measured, when the underlying trackers succeed', async () => {
  const restore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x', refresh_token: 'y' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const restoreUsage = stub('../lib/qbApiUsageTracker', {
    getUsageSnapshot: async () => ({
      available: true, month_key: '2026-11', locally_measured_calls: 123456, monthly_quota: 500000, pct_used: 24.7,
      measurement_note: 'Locally measured by this CRM backend — not confirmed against Intuit\'s own usage figure.',
    }),
  });
  const restoreCache = stub('../lib/qbCustomerCache', {
    getCacheStats: async () => ({ available: true, total_cached: 50, fresh_within_24h: 48, ttl_ms: 86400000 }),
  });
  try {
    const result = await checkQuickBooks({ verify: false });
    assert.strictEqual(result.api_usage.available, true);
    assert.strictEqual(result.api_usage.locally_measured_calls, 123456);
    assert.match(result.api_usage.measurement_note, /locally measured/i);
    assert.strictEqual(result.customer_cache.available, true);
    assert.strictEqual(result.customer_cache.total_cached, 50);
  } finally { restore(); restoreUsage(); restoreCache(); }
});

test('checkQuickBooks: api_usage/customer_cache degrade gracefully (available:false) when their trackers fail — never throws, never fabricates a figure', async () => {
  const restore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x', refresh_token: 'y' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const restoreUsage = stub('../lib/qbApiUsageTracker', {
    getUsageSnapshot: async () => { throw new Error('tracker module failed to load'); },
  });
  const restoreCache = stub('../lib/qbCustomerCache', {
    getCacheStats: async () => { throw new Error('cache module failed to load'); },
  });
  try {
    const result = await checkQuickBooks({ verify: false });
    assert.strictEqual(result.credential_present, true, 'a quota-tracking failure must never affect the real credential/connectivity check');
    assert.strictEqual(result.api_usage, null);
    assert.strictEqual(result.customer_cache, null);
  } finally { restore(); restoreUsage(); restoreCache(); }
});

test('checkQuickBooks: verify:true + reconnectRequired -> DISCONNECTED-shaped live_check', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'revoked' }),
  });
  const restoreMgr = stub('../lib/qbTokenManager', {
    verifyConnection: async () => ({ ok: false, reconnectRequired: true }),
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, false);
    assert.match(result.live_check.message, /reconnect/i);
  } finally { restoreStore(); restoreMgr(); }
});

test('checkQuickBooks: verify:true + ok -> CONNECTED-shaped live_check', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const restoreMgr = stub('../lib/qbTokenManager', {
    verifyConnection: async () => ({ ok: true, reconnectRequired: false }),
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(result.live_check.ok, true);
    assert.strictEqual(result.live_check.degraded, false);
  } finally { restoreStore(); restoreMgr(); }
});

test('checkQuickBooks: verify:true + non-ok, non-reconnect HTTP status -> DEGRADED-shaped (transient)', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const restoreMgr = stub('../lib/qbTokenManager', {
    verifyConnection: async () => ({ ok: false, status: 503, reconnectRequired: false }),
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, true);
  } finally { restoreStore(); restoreMgr(); }
});

// ── Shared rate-limit circuit breaker visibility (October 2026, round 2) ──
test('checkQuickBooks: breaker OPEN and still cooling down -> DEGRADED directly, verifyConnection never called (never spends the one trial on an admin click)', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const cooldownUntil = new Date(Date.now() + 60000).toISOString();
  const restoreBreaker = stub('../lib/qbRateLimitBreaker', {
    getState: async () => ({ state: 'open', consecutive_failures: 5, opens_count: 1, cooldown_until: cooldownUntil }),
    isCoolingDown: (s) => !!(s && s.state === 'open' && s.cooldown_until && new Date(s.cooldown_until) > new Date()),
  });
  let verifyCalled = false;
  const restoreMgr = stub('../lib/qbTokenManager', {
    verifyConnection: async () => { verifyCalled = true; return { ok: true, reconnectRequired: false }; },
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(verifyCalled, false, 'the live call must be skipped entirely while cooling down');
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, true);
    assert.match(result.live_check.message, /circuit breaker open/i);
    assert.strictEqual(deriveState({ moduleEnabled: true, flagEnforced: true, result }), 'DEGRADED');
    assert.strictEqual(result.circuit_breaker.state, 'open');
  } finally { restoreStore(); restoreBreaker(); restoreMgr(); }
});

test('checkQuickBooks: breaker OPEN but the cooldown has already elapsed -> proceeds to the real verify call (doesn\'t block the recovery trial)', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const restoreBreaker = stub('../lib/qbRateLimitBreaker', {
    getState: async () => ({ state: 'open', consecutive_failures: 5, opens_count: 1, cooldown_until: new Date(Date.now() - 1000).toISOString() }),
    isCoolingDown: (s) => !!(s && s.state === 'open' && s.cooldown_until && new Date(s.cooldown_until) > new Date()),
  });
  let verifyCalled = false;
  const restoreMgr = stub('../lib/qbTokenManager', {
    verifyConnection: async () => { verifyCalled = true; return { ok: true, reconnectRequired: false }; },
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(verifyCalled, true, 'the elapsed cooldown must let the real (trial) call through');
    assert.strictEqual(result.live_check.ok, true);
  } finally { restoreStore(); restoreBreaker(); restoreMgr(); }
});

test('quotaExhaustedMessage: null for no detail, an unrelated reason, or a malformed value — never throws', () => {
  const { quotaExhaustedMessage } = require('../lib/systemHealthChecks');
  assert.strictEqual(quotaExhaustedMessage(null), null);
  assert.strictEqual(quotaExhaustedMessage(undefined), null);
  assert.strictEqual(quotaExhaustedMessage({}), null);
  assert.strictEqual(quotaExhaustedMessage({ reason: 'something_else' }), null);
});

test('quotaExhaustedMessage: names the real throttle plan and tells the operator automatic recovery will not help (November 2026 incident)', () => {
  const { quotaExhaustedMessage } = require('../lib/systemHealthChecks');
  const msg = quotaExhaustedMessage({ reason: 'quota_exhausted', throttlePlanName: 'Block All CorePlus for a Builder App', description: 'You have reached the monthly limit of 500K CorePlus API calls' });
  assert.match(msg, /monthly call quota exhausted/i);
  assert.match(msg, /Block All CorePlus for a Builder App/);
  assert.match(msg, /will NOT resolve automatically/i);
  assert.match(msg, /Intuit Developer Support/i);
});

test('checkQuickBooks: breaker OPEN with a classified quota-exhaustion failure -> the live_check message names it distinctly, never "likely transient"', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const cooldownUntil = new Date(Date.now() + 60000).toISOString();
  const restoreBreaker = stub('../lib/qbRateLimitBreaker', {
    getState: async () => ({
      state: 'open', consecutive_failures: 5, opens_count: 12, cooldown_until: cooldownUntil,
      last_failure_detail: { reason: 'quota_exhausted', throttlePlanName: 'Block All CorePlus for a Builder App', description: 'You have reached the monthly limit of 500K CorePlus API calls' },
    }),
    isCoolingDown: (s) => !!(s && s.state === 'open' && s.cooldown_until && new Date(s.cooldown_until) > new Date()),
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, true);
    assert.match(result.live_check.message, /monthly call quota exhausted/i);
    assert.doesNotMatch(result.live_check.message, /likely transient/i);
    assert.strictEqual(deriveState({ moduleEnabled: true, flagEnforced: true, result }), 'DEGRADED');
  } finally { restoreStore(); restoreBreaker(); }
});

test('checkQuickBooks: breaker OPEN with NO classified detail (an ordinary short-term 429) keeps the original generic message — byte-identical to prior behavior', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const cooldownUntil = new Date(Date.now() + 60000).toISOString();
  const restoreBreaker = stub('../lib/qbRateLimitBreaker', {
    getState: async () => ({ state: 'open', consecutive_failures: 5, opens_count: 1, cooldown_until: cooldownUntil, last_failure_detail: null }),
    isCoolingDown: (s) => !!(s && s.state === 'open' && s.cooldown_until && new Date(s.cooldown_until) > new Date()),
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.match(result.live_check.message, /circuit breaker open/i);
    assert.doesNotMatch(result.live_check.message, /monthly call quota exhausted/i);
  } finally { restoreStore(); restoreBreaker(); }
});

test('checkQuickBooks: elapsed cooldown, real verify call 429s with a quota-exhaustion body -> re-reads the freshly-updated breaker state for the message', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  let getStateCalls = 0;
  const restoreBreaker = stub('../lib/qbRateLimitBreaker', {
    getState: async () => {
      getStateCalls++;
      // First read (cooldown-elapsed check) sees no detail yet; the SECOND
      // read (after the real verify call's own qbApiRequest just classified
      // and persisted it) sees the fresh detail — proving this re-reads
      // rather than reusing the stale, pre-call state.
      return getStateCalls === 1
        ? { state: 'open', consecutive_failures: 5, opens_count: 11, cooldown_until: new Date(Date.now() - 1000).toISOString(), last_failure_detail: null }
        : { state: 'open', consecutive_failures: 6, opens_count: 12, cooldown_until: new Date(Date.now() + 1800000).toISOString(), last_failure_detail: { reason: 'quota_exhausted', throttlePlanName: 'Block All CorePlus for a Builder App', description: 'You have reached the monthly limit of 500K CorePlus API calls' } };
    },
    isCoolingDown: (s) => !!(s && s.state === 'open' && s.cooldown_until && new Date(s.cooldown_until) > new Date()),
  });
  const restoreMgr = stub('../lib/qbTokenManager', {
    verifyConnection: async () => ({ ok: false, status: 429, reconnectRequired: false }),
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(result.live_check.ok, false);
    assert.match(result.live_check.message, /monthly call quota exhausted/i);
    assert.strictEqual(getStateCalls, 2);
  } finally { restoreStore(); restoreBreaker(); restoreMgr(); }
});

test('checkQuickBooks: a revoked credential is NEVER masked as DEGRADED by the breaker, even while closed', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'revoked' }),
  });
  const restoreBreaker = stub('../lib/qbRateLimitBreaker', {
    getState: async () => ({ state: 'closed', consecutive_failures: 0, opens_count: 0, cooldown_until: null }),
    isCoolingDown: (s) => !!(s && s.state === 'open' && s.cooldown_until && new Date(s.cooldown_until) > new Date()),
  });
  const restoreMgr = stub('../lib/qbTokenManager', {
    verifyConnection: async () => ({ ok: false, reconnectRequired: true }),
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, false, 'a genuine revocation must stay distinguishable from a transient/rate-limited state');
    assert.strictEqual(deriveState({ moduleEnabled: true, flagEnforced: true, result }), 'DISCONNECTED');
  } finally { restoreStore(); restoreBreaker(); restoreMgr(); }
});

test('checkQuickBooks: circuit_breaker is surfaced even when verify is false (cheap, read-only, no live call needed)', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const restoreBreaker = stub('../lib/qbRateLimitBreaker', {
    getState: async () => ({ state: 'closed', consecutive_failures: 2, opens_count: 0, cooldown_until: null }),
  });
  try {
    const result = await checkQuickBooks({ verify: false });
    assert.strictEqual(result.live_check, null);
    assert.strictEqual(result.circuit_breaker.consecutive_failures, 2);
  } finally { restoreStore(); restoreBreaker(); }
});

test('checkQuickBooks: a breaker read failure degrades gracefully (circuit_breaker: null), never crashes the whole health check', async () => {
  const restoreStore = stub('../lib/qbTokenStore', {
    loadPersistedTokens: async () => ({ access_token: 'x' }),
    credentialStatus: async () => ({ status: 'active' }),
  });
  const restoreBreaker = stub('../lib/qbRateLimitBreaker', {
    getState: async () => { throw new Error('breaker DB unreachable'); },
    isCoolingDown: (s) => !!(s && s.state === 'open' && s.cooldown_until && new Date(s.cooldown_until) > new Date()),
  });
  const restoreMgr = stub('../lib/qbTokenManager', {
    verifyConnection: async () => ({ ok: true, reconnectRequired: false }),
  });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(result.circuit_breaker, null);
    assert.strictEqual(result.live_check.ok, true, 'a breaker-read bug must never block the real verify call');
  } finally { restoreStore(); restoreBreaker(); restoreMgr(); }
});

// ── Gmail ───────────────────────────────────────────────────────────────
test('checkGmail: no refresh token -> NOT_CONFIGURED shape', async () => {
  const restore = stub('../lib/gmailCredentialStore', { loadGmailCredential: async () => null });
  try {
    const result = await checkGmail({ verify: true });
    assert.strictEqual(result.credential_present, false);
  } finally { restore(); }
});

test('checkGmail: verify:true + profile fetch succeeds -> CONNECTED-shaped', async () => {
  const restoreCred = stub('../lib/gmailCredentialStore', { loadGmailCredential: async () => ({ refresh_token: 'rt' }) });
  class FakeGmailCredentialsError extends Error {}
  const restoreSender = stub('../lib/gmailSender', {
    refreshAccessToken: async () => 'tok',
    GmailCredentialsError: FakeGmailCredentialsError,
  });
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ emailAddress: 'a@b.com' }) });
  try {
    const result = await checkGmail({ verify: true });
    assert.strictEqual(result.live_check.ok, true);
    assert.strictEqual(result.live_check.degraded, false);
  } finally { restoreCred(); restoreSender(); global.fetch = origFetch; }
});

test('checkGmail: verify:true + GmailCredentialsError -> DISCONNECTED-shaped (never degraded)', async () => {
  class FakeGmailCredentialsError extends Error {}
  const restoreCred = stub('../lib/gmailCredentialStore', { loadGmailCredential: async () => ({ refresh_token: 'rt' }) });
  const restoreSender = stub('../lib/gmailSender', {
    refreshAccessToken: async () => { throw new FakeGmailCredentialsError('revoked'); },
    GmailCredentialsError: FakeGmailCredentialsError,
  });
  try {
    const result = await checkGmail({ verify: true });
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, false);
  } finally { restoreCred(); restoreSender(); }
});

// ── Google Calendar ─────────────────────────────────────────────────────
test('checkGoogleCalendar: missing GOOGLE_SERVICE_ACCOUNT_KEY -> NOT_CONFIGURED shape', async () => {
  await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: undefined }, async () => {
    delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
    const result = await checkGoogleCalendar({ verify: true });
    assert.strictEqual(result.credential_present, false);
    assert.ok(result.missing_env.includes('GOOGLE_SERVICE_ACCOUNT_KEY'));
  });
});

test('checkGoogleCalendar: key present + verify:true + listEvents succeeds -> CONNECTED-shaped', async () => {
  const restore = stub('../lib/booking/googleCalendarClient', { listEvents: async () => [] });
  try {
    await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: '{"fake":true}' }, async () => {
      const result = await checkGoogleCalendar({ verify: true });
      assert.strictEqual(result.credential_present, true);
      assert.strictEqual(result.live_check.ok, true);
    });
  } finally { restore(); }
});

// ── Google Contacts ─────────────────────────────────────────────────────
test('checkGoogleContacts: GOOGLE_CONTACTS_SUB unset -> CONFIGURED but supports_live_check:false (honest cannot-verify)', async () => {
  await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: '{"fake":true}', GOOGLE_CONTACTS_SUB: undefined }, async () => {
    delete process.env.GOOGLE_CONTACTS_SUB;
    const result = await checkGoogleContacts({ verify: true });
    assert.strictEqual(result.credential_present, true);
    assert.strictEqual(result.supports_live_check, false);
    assert.strictEqual(result.live_check, null);
    // November 2026 fix: sub_configured explicitly distinguishes "no live
    // check possible because GOOGLE_CONTACTS_SUB isn't set" from a generic
    // "cannot verify" — a production report found an operator reading this
    // exact shape as "nothing is confirmed" despite real sync evidence
    // existing on the same card.
    assert.strictEqual(result.sub_configured, false);
  });
});

test('checkGoogleContacts: GOOGLE_CONTACTS_SUB set + verify:true -> calls people:searchContacts (the same RPC method the real sync uses), never people/me', async () => {
  const restore = stub('../lib/googleContactsClient', { getAccessToken: async (sub) => `tok-for-${sub}` });
  const origFetch = global.fetch;
  let calledWithAuth = null;
  let calledUrl = null;
  global.fetch = async (url, opts) => { calledUrl = url; calledWithAuth = opts.headers.Authorization; return { ok: true, json: async () => ({}) }; };
  try {
    await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: '{"fake":true}', GOOGLE_CONTACTS_SUB: 'ops@example.com' }, async () => {
      const result = await checkGoogleContacts({ verify: true });
      assert.strictEqual(result.live_check.ok, true);
      assert.strictEqual(calledWithAuth, 'Bearer tok-for-ops@example.com');
      assert.strictEqual(result.sub_configured, true);
      // November 2026 incident regression guard: the live check must use
      // people:searchContacts (the exact RPC method lib/googleContactsClient.js
      // #findContact already uses for every real sync) and must NEVER call
      // people.get('people/me') again -- that call returned a genuine
      // production 403 even with a valid token/scope/impersonation that the
      // real sync path already proved works.
      assert.match(calledUrl, /people:searchContacts/);
      assert.ok(!calledUrl.includes('/people/me?'), 'must not call the old people.get(people/me) endpoint shape');
    });
  } finally { restore(); global.fetch = origFetch; }
});

test('checkGoogleContacts: November 2026 incident reproduced -- a 403 from the live People API call is still correctly reported as a failed (not Connected) live_check', async () => {
  const restore = stub('../lib/googleContactsClient', { getAccessToken: async (sub) => `tok-for-${sub}` });
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
  try {
    await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: '{"fake":true}', GOOGLE_CONTACTS_SUB: 'ops@example.com' }, async () => {
      const result = await checkGoogleContacts({ verify: true });
      assert.strictEqual(result.live_check.ok, false);
      assert.match(result.live_check.message, /HTTP 403/);
      // sub_configured and sync_evidence must still be reported even when
      // the live check itself fails -- a failed live check is not reported
      // as if credentials/config were absent.
      assert.strictEqual(result.sub_configured, true);
    });
  } finally { restore(); global.fetch = origFetch; }
});

test('checkGoogleContacts: the live check never calls findContact() directly -- that function swallows a non-ok response as "not found," which would silently mask a real failure here', async () => {
  const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'systemHealthChecks.js'), 'utf8');
  const idx = source.indexOf('async function checkGoogleContacts');
  const nextFn = source.indexOf('// ── SignNow', idx);
  const block = source.slice(idx, nextFn);
  assert.ok(!/contactsClient\.findContact\(/.test(block), 'checkGoogleContacts must not delegate to findContact(), which returns null instead of throwing on a non-ok response');
});

// ── checkGoogleSheetsExport — the December 2026 "Export to Sheets" authorization-failure incident ──
test('checkGoogleSheetsExport: GOOGLE_SERVICE_ACCOUNT_KEY missing -> not configured, required_scope still reported', async () => {
  await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: undefined }, async () => {
    delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
    const result = await checkGoogleSheetsExport({ verify: true });
    assert.strictEqual(result.credential_present, false);
    assert.deepStrictEqual(result.missing_env, ['GOOGLE_SERVICE_ACCOUNT_KEY']);
    assert.strictEqual(result.service_account, null);
    assert.strictEqual(result.required_scope, 'https://www.googleapis.com/auth/drive.file');
  });
});

test('checkGoogleSheetsExport: key present -> surfaces client_email/client_id (never private_key) regardless of verify', async () => {
  await withEnv({
    GOOGLE_SERVICE_ACCOUNT_KEY: JSON.stringify({ client_email: 'sa@project.iam.gserviceaccount.com', client_id: '123456789012345678901', private_key: 'SHOULD-NEVER-APPEAR-ANYWHERE' }),
    GOOGLE_CONTACTS_SUB: undefined,
    GOOGLE_SHEETS_EXPORT_SUB: undefined,
  }, async () => {
    delete process.env.GOOGLE_CONTACTS_SUB;
    delete process.env.GOOGLE_SHEETS_EXPORT_SUB;
    const result = await checkGoogleSheetsExport({ verify: false });
    assert.strictEqual(result.credential_present, true);
    assert.deepStrictEqual(result.service_account, { client_email: 'sa@project.iam.gserviceaccount.com', client_id: '123456789012345678901' });
    assert.ok(!JSON.stringify(result).includes('SHOULD-NEVER-APPEAR-ANYWHERE'), 'private_key must never be surfaced by this check');
  });
});

test('checkGoogleSheetsExport: no GOOGLE_SHEETS_EXPORT_SUB/GOOGLE_CONTACTS_SUB -> live check degrades gracefully, never claims exports are broken', async () => {
  await withEnv({
    GOOGLE_SERVICE_ACCOUNT_KEY: JSON.stringify({ client_email: 'sa@project.iam.gserviceaccount.com', client_id: '1' }),
    GOOGLE_CONTACTS_SUB: undefined,
    GOOGLE_SHEETS_EXPORT_SUB: undefined,
  }, async () => {
    delete process.env.GOOGLE_CONTACTS_SUB;
    delete process.env.GOOGLE_SHEETS_EXPORT_SUB;
    const result = await checkGoogleSheetsExport({ verify: true });
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, true);
    assert.match(result.live_check.message, /does not mean exports are broken/);
  });
});

test('checkGoogleSheetsExport: verify:true + sub configured -> calls getAccessToken(sub) AND probeSheetsApiReachable(token), reports CONNECTED only when BOTH succeed', async () => {
  let probedWithToken = null;
  const restore = stub('../lib/leadsExportSheets', {
    getAccessToken: async (sub) => `tok-for-${sub}`,
    probeSheetsApiReachable: async (token) => { probedWithToken = token; return { ok: true }; },
  });
  try {
    await withEnv({
      GOOGLE_SERVICE_ACCOUNT_KEY: JSON.stringify({ client_email: 'sa@project.iam.gserviceaccount.com', client_id: '1' }),
      GOOGLE_CONTACTS_SUB: 'ops@example.com',
    }, async () => {
      const result = await checkGoogleSheetsExport({ verify: true });
      assert.strictEqual(result.live_check.ok, true);
      assert.strictEqual(probedWithToken, 'tok-for-ops@example.com', 'must pass the real token from getAccessToken into the API-reachability probe');
      assert.strictEqual(deriveState({ moduleEnabled: true, flagEnforced: false, result }), 'CONNECTED');
    });
  } finally { restore(); }
});

test('checkGoogleSheetsExport: December 2026 incident reproduced — DWD scope works (getAccessToken succeeds) but the Sheets API is not enabled on the Cloud project -> reported as a genuine failure, DISCONNECTED, with the real console link, never silently CONNECTED', async () => {
  const apiErr = new Error('Google Sheets export failed while verifying API access: the sheets.googleapis.com API is not enabled for this installation\'s Google Cloud project (project 16651702368). Enable it at https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368.');
  apiErr.code = 'SHEETS_API_NOT_ENABLED';
  apiErr.consoleUrl = 'https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368';
  apiErr.service = 'sheets.googleapis.com';
  const restore = stub('../lib/leadsExportSheets', {
    getAccessToken: async (sub) => `tok-for-${sub}`,
    probeSheetsApiReachable: async () => ({ ok: false, error: apiErr }),
  });
  try {
    await withEnv({
      GOOGLE_SERVICE_ACCOUNT_KEY: JSON.stringify({ client_email: 'sa@project.iam.gserviceaccount.com', client_id: '1' }),
      GOOGLE_CONTACTS_SUB: 'ops@example.com',
    }, async () => {
      const result = await checkGoogleSheetsExport({ verify: true });
      assert.strictEqual(result.live_check.ok, false);
      assert.strictEqual(result.live_check.detail.code, 'SHEETS_API_NOT_ENABLED');
      assert.strictEqual(result.live_check.detail.consoleUrl, apiErr.consoleUrl);
      assert.strictEqual(result.live_check.detail.service, 'sheets.googleapis.com');
      assert.match(result.live_check.message, /console\.developers\.google\.com/);
      assert.strictEqual(deriveState({ moduleEnabled: true, flagEnforced: false, result }), 'DISCONNECTED');
    });
  } finally { restore(); }
});

test('checkGoogleSheetsExport: verify:true + the real SHEETS_SCOPE_NOT_CONFIGURED failure -> reported as a genuine (not degraded/transient) failure, with the exact remediation message intact', async () => {
  const err = new Error('Google Sheets export failed to authorize for "ops@example.com". This means EITHER (1) a Google Workspace admin has not yet added "https://www.googleapis.com/auth/drive.file"...');
  err.code = 'SHEETS_SCOPE_NOT_CONFIGURED';
  const restore = stub('../lib/leadsExportSheets', { getAccessToken: async () => { throw err; } });
  try {
    await withEnv({
      GOOGLE_SERVICE_ACCOUNT_KEY: JSON.stringify({ client_email: 'sa@project.iam.gserviceaccount.com', client_id: '987654321' }),
      GOOGLE_CONTACTS_SUB: 'ops@example.com',
    }, async () => {
      const result = await checkGoogleSheetsExport({ verify: true });
      assert.strictEqual(result.live_check.ok, false);
      assert.strictEqual(result.live_check.degraded, false, 'a missing DWD scope grant is not transient — it will never self-resolve, so it must not be reported DEGRADED');
      assert.strictEqual(result.live_check.detail.code, 'SHEETS_SCOPE_NOT_CONFIGURED');
      assert.match(result.live_check.message, /drive\.file/);
      assert.strictEqual(deriveState({ moduleEnabled: true, flagEnforced: false, result }), 'DISCONNECTED');
    });
  } finally { restore(); }
});

test('checkGoogleSheetsExport: wired into getIntegrationHealth under the "google_sheets_export" key with service_account/required_scope passed through', async () => {
  await withEnv({
    GOOGLE_SERVICE_ACCOUNT_KEY: JSON.stringify({ client_email: 'sa@project.iam.gserviceaccount.com', client_id: '42' }),
  }, async () => {
    const all = await getIntegrationHealth({ verify: false });
    assert.ok(all.google_sheets_export, 'google_sheets_export must be present in the integration health map');
    assert.strictEqual(all.google_sheets_export.service_account.client_id, '42');
    assert.strictEqual(all.google_sheets_export.required_scope, 'https://www.googleapis.com/auth/drive.file');
    // Every OTHER integration must never suddenly carry these two new fields.
    assert.strictEqual(all.quickbooks.service_account, null);
    assert.strictEqual(all.google_contacts.service_account, null);
  });
});

test('checkGoogleContacts: GOOGLE_SERVICE_ACCOUNT_KEY missing entirely -> sub_configured is still false (never undefined)', async () => {
  await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: undefined, GOOGLE_CONTACTS_SUB: undefined }, async () => {
    delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY; delete process.env.GOOGLE_CONTACTS_SUB;
    const result = await checkGoogleContacts({ verify: false });
    assert.strictEqual(result.credential_present, false);
    assert.strictEqual(result.sub_configured, false);
  });
});

test('checkGoogleContacts: real sync evidence (recent successful sync, zero backlog) is reported alongside the no-live-check state, never discarded', async () => {
  const recentAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  queryImpl = async (sql) => {
    assert.match(sql, /google_contacts_outbox/);
    return { rows: [{ pending: '0', dead: '0', last_synced_at: recentAt }] };
  };
  await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: '{"fake":true}', GOOGLE_CONTACTS_SUB: undefined }, async () => {
    delete process.env.GOOGLE_CONTACTS_SUB;
    const result = await checkGoogleContacts({ verify: true });
    assert.strictEqual(result.sub_configured, false);
    assert.strictEqual(result.live_check, null, 'no live check ran — evidence must never be presented as if it were one');
    assert.deepStrictEqual(result.sync_evidence, { pending_count: 0, dead_count: 0, last_synced_at: recentAt });
  });
});

test('checkGoogleContacts: sync_evidence reports outbox backlog/dead-letter/last-synced independent of credential state', async () => {
  queryImpl = async (sql) => {
    assert.match(sql, /google_contacts_outbox/);
    return { rows: [{ pending: '3', dead: '1', last_synced_at: '2026-01-01T00:00:00Z' }] };
  };
  await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: undefined, GOOGLE_CONTACTS_SUB: undefined }, async () => {
    delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY; delete process.env.GOOGLE_CONTACTS_SUB;
    // Even with NO credential at all (service account key missing), real
    // outbox history is still genuine evidence and must still be reported.
    const result = await checkGoogleContacts({ verify: false });
    assert.strictEqual(result.credential_present, false);
    assert.deepStrictEqual(result.sync_evidence, { pending_count: 3, dead_count: 1, last_synced_at: '2026-01-01T00:00:00Z' });
  });
});

test('checkGoogleContacts: sync_evidence never crashes the check when the outbox query fails', async () => {
  queryImpl = async () => { throw new Error('db hiccup'); };
  await withEnv({ GOOGLE_SERVICE_ACCOUNT_KEY: '{"fake":true}', GOOGLE_CONTACTS_SUB: undefined }, async () => {
    delete process.env.GOOGLE_CONTACTS_SUB;
    const result = await checkGoogleContacts({ verify: false });
    assert.strictEqual(result.credential_present, true);
    assert.strictEqual(result.sync_evidence, null);
  });
});

// ── SignNow ─────────────────────────────────────────────────────────────
test('checkSignNow: getAuthMethod "none" -> NOT_CONFIGURED shape', async () => {
  const restore = stub('../lib/signnowClient', { getAuthMethod: () => 'none' });
  try {
    const result = await checkSignNow({ verify: true });
    assert.strictEqual(result.credential_present, false);
  } finally { restore(); }
});

test('checkSignNow: configured + verify:true + checkConnection connected -> CONNECTED-shaped', async () => {
  const restore = stub('../lib/signnowClient', {
    getAuthMethod: () => 'api_key',
    checkConnection: async () => ({ connected: true, environment: 'sandbox', email: 'ops@example.com' }),
  });
  try {
    const result = await checkSignNow({ verify: true });
    assert.strictEqual(result.credential_source, 'env');
    assert.strictEqual(result.live_check.ok, true);
    assert.strictEqual(result.live_check.detail.environment, 'sandbox');
  } finally { restore(); }
});

test('checkSignNow: configured + verify:true + checkConnection not connected -> DISCONNECTED-shaped', async () => {
  const restore = stub('../lib/signnowClient', {
    getAuthMethod: () => 'password_grant',
    checkConnection: async () => ({ connected: false, message: 'Reconnect required' }),
  });
  try {
    const result = await checkSignNow({ verify: true });
    assert.strictEqual(result.credential_source, 'database');
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, false);
  } finally { restore(); }
});

// ── Handoff ─────────────────────────────────────────────────────────────
test('checkHandoff: getApiKey throws (no key anywhere) -> NOT_CONFIGURED shape', async () => {
  const restore = stub('../lib/handoffClient', {
    getApiKey: async () => { throw new Error('OFFICIAL_API_KEY_REQUIRED'); },
  });
  try {
    const result = await checkHandoff({ verify: true });
    assert.strictEqual(result.credential_present, false);
  } finally { restore(); }
});

test('checkHandoff: key present + verify:true + checkAuth connected -> CONNECTED-shaped', async () => {
  const restore = stub('../lib/handoffClient', {
    getApiKey: async () => 'key-123',
    checkAuth: async () => ({ connected: true }),
  });
  try {
    const result = await checkHandoff({ verify: true });
    assert.strictEqual(result.live_check.ok, true);
    assert.strictEqual(result.live_check.degraded, false);
  } finally { restore(); }
});

test('checkHandoff: key present + verify:true + checkAuth connected-with-warning -> DEGRADED-shaped', async () => {
  const restore = stub('../lib/handoffClient', {
    getApiKey: async () => 'key-123',
    checkAuth: async () => ({ connected: true, warning: 'rate limited' }),
  });
  try {
    const result = await checkHandoff({ verify: true });
    assert.strictEqual(result.live_check.ok, true);
    assert.strictEqual(result.live_check.degraded, true);
  } finally { restore(); }
});

test('checkHandoff: key present + verify:true + checkAuth invalid_key -> DISCONNECTED-shaped', async () => {
  const restore = stub('../lib/handoffClient', {
    getApiKey: async () => 'key-123',
    checkAuth: async () => ({ connected: false, reason: 'invalid_key' }),
  });
  try {
    const result = await checkHandoff({ verify: true });
    assert.strictEqual(result.live_check.ok, false);
    assert.strictEqual(result.live_check.degraded, false);
  } finally { restore(); }
});

// ── Twilio (sms) ─────────────────────────────────────────────────────────
test('checkTwilio: missing env vars -> NOT_CONFIGURED shape, never calls Twilio', async () => {
  await withEnv({ TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined }, async () => {
    delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM;
    const origFetch = global.fetch;
    global.fetch = async () => { throw new Error('must never be called'); };
    try {
      const result = await checkTwilio({ verify: true });
      assert.strictEqual(result.credential_present, false);
    } finally { global.fetch = origFetch; }
  });
});

test('checkTwilio: verify:true + 401 -> DISCONNECTED-shaped (never degraded)', async () => {
  const origFetch = global.fetch;
  global.fetch = async () => ({ status: 401, ok: false });
  try {
    await withEnv({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_FROM: '+15555550100' }, async () => {
      const result = await checkTwilio({ verify: true });
      assert.strictEqual(result.live_check.ok, false);
      assert.strictEqual(result.live_check.degraded, false);
    });
  } finally { global.fetch = origFetch; }
});

test('checkTwilio: verify:true + active account -> CONNECTED-shaped, uses a read-only Account-fetch (never sends SMS)', async () => {
  const origFetch = global.fetch;
  let calledUrl = null;
  global.fetch = async (url) => { calledUrl = url; return { ok: true, status: 200, json: async () => ({ status: 'active' }) }; };
  try {
    await withEnv({ TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_FROM: '+15555550100' }, async () => {
      const result = await checkTwilio({ verify: true });
      assert.strictEqual(result.live_check.ok, true);
      assert.match(calledUrl, /\/Accounts\/AC1\.json$/);
      assert.doesNotMatch(calledUrl, /Messages/);
    });
  } finally { global.fetch = origFetch; }
});

// ── checkTwilio's webhook_config / recency / delivery_failures — October
// 2026 inbound-SMS incident diagnostics. Inbound-webhook evidence must be
// reported even when outbound credentials are entirely missing (DB-only,
// no outbound call), mirroring checkWebsiteIntake's established pattern.
test('checkTwilio: webhook_config reports the dedicated TWILIO_WEBHOOK_BASE_URL (not the frontend-URL fallback) when set', async () => {
  const restoreSmsService = stub('../lib/smsService', {
    getInboundWebhookHealth: async () => ({
      recency: { last_lead_received_at: '2026-10-24T12:00:00.000Z', total_leads_received: 3 },
      delivery_failures: { recent_24h: 0, total: 0, last_rejected_at: null },
    }),
  });
  try {
    await withEnv({ TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined, TWILIO_WEBHOOK_BASE_URL: 'https://qb-proxy-server-production.up.railway.app' }, async () => {
      delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM;
      const result = await checkTwilio({ verify: false });
      assert.strictEqual(result.webhook_config.base_url_source, 'TWILIO_WEBHOOK_BASE_URL');
      assert.strictEqual(result.webhook_config.inbound_webhook_url, 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/inbound');
      assert.strictEqual(result.webhook_config.status_webhook_url, 'https://qb-proxy-server-production.up.railway.app/api/v1/sms-webhook/status');
      assert.strictEqual(result.recency.total_leads_received, 3);
      assert.strictEqual(result.delivery_failures.total, 0);
    });
  } finally {
    restoreSmsService();
    delete process.env.TWILIO_WEBHOOK_BASE_URL;
  }
});

test('checkTwilio: webhook_config visibly flags the CRM_PUBLIC_URL fallback (the exact misconfiguration behind the October 2026 incident) rather than reporting it as correct', async () => {
  const restoreSmsService = stub('../lib/smsService', {
    getInboundWebhookHealth: async () => ({
      recency: { last_lead_received_at: null, total_leads_received: 0 },
      delivery_failures: { recent_24h: 2, total: 5, last_rejected_at: '2026-10-24T12:00:00.000Z' },
    }),
  });
  try {
    await withEnv({ TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined, TWILIO_WEBHOOK_BASE_URL: undefined, CRM_PUBLIC_URL: 'https://crm.ecconstructiongroup.com' }, async () => {
      delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM; delete process.env.TWILIO_WEBHOOK_BASE_URL;
      const result = await checkTwilio({ verify: false });
      assert.strictEqual(result.webhook_config.base_url_source, 'CRM_PUBLIC_URL_fallback');
      assert.strictEqual(result.webhook_config.inbound_webhook_url, 'https://crm.ecconstructiongroup.com/api/v1/sms-webhook/inbound');
      assert.strictEqual(result.delivery_failures.total, 5, 'rejection evidence must surface even when inbound has never succeeded');
      assert.strictEqual(result.recency.total_leads_received, 0);
    });
  } finally {
    restoreSmsService();
    delete process.env.CRM_PUBLIC_URL;
  }
});

test('checkTwilio: a failing inbound-health lookup degrades gracefully (recency/delivery_failures null), never crashes the whole check', async () => {
  const restoreSmsService = stub('../lib/smsService', {
    getInboundWebhookHealth: async () => { throw new Error('db hiccup'); },
  });
  try {
    await withEnv({ TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined }, async () => {
      delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM;
      const result = await checkTwilio({ verify: false });
      assert.strictEqual(result.recency, null);
      assert.strictEqual(result.delivery_failures, null);
      assert.ok(result.webhook_config, 'webhook_config itself has no DB dependency and must still be reported');
    });
  } finally { restoreSmsService(); }
});

// ── notification_config — October 2026 production report: an inbound SMS
// reply was received and matched correctly, but neither the assigned rep nor
// Yaron received a notification. Surfaces SMS_REPLY_NOTIFICATIONS_ENABLED —
// the one remaining gate; November 2026's revised notification design
// retired the SMS-to-Yaron forward and its SMS_REPLY_FORWARD_TO gate
// entirely, so notification_config no longer reports a forward-destination
// field at all, and a stray SMS_REPLY_FORWARD_TO left in the environment
// must never resurrect it.
test('checkTwilio: notification_config reports the reply-notification gate as off by default', async () => {
  const restoreSmsService = stub('../lib/smsService', { getInboundWebhookHealth: async () => ({ recency: null, delivery_failures: null }) });
  try {
    await withEnv({ TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined, SMS_REPLY_NOTIFICATIONS_ENABLED: undefined }, async () => {
      delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM;
      delete process.env.SMS_REPLY_NOTIFICATIONS_ENABLED;
      const result = await checkTwilio({ verify: false });
      assert.strictEqual(result.notification_config.reply_notifications_enabled, false);
      assert.strictEqual(result.notification_config.yaron_forward_configured, undefined, 'the retired forward field must never reappear');
      assert.ok(!JSON.stringify(result).includes('+1'), 'never leak a configured phone number, even as a stray value');
    });
  } finally { restoreSmsService(); }
});

test('checkTwilio: notification_config reflects the gate once set', async () => {
  const restoreSmsService = stub('../lib/smsService', { getInboundWebhookHealth: async () => ({ recency: null, delivery_failures: null }) });
  try {
    await withEnv({
      TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined,
      SMS_REPLY_NOTIFICATIONS_ENABLED: 'true',
    }, async () => {
      delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM;
      const result = await checkTwilio({ verify: false });
      assert.strictEqual(result.notification_config.reply_notifications_enabled, true);
    });
  } finally { restoreSmsService(); delete process.env.SMS_REPLY_NOTIFICATIONS_ENABLED; }
});

test('checkTwilio: a stray SMS_REPLY_FORWARD_TO left in the environment is never read or reported — the retired feature cannot be revived by configuration alone', async () => {
  const restoreSmsService = stub('../lib/smsService', { getInboundWebhookHealth: async () => ({ recency: null, delivery_failures: null }) });
  try {
    await withEnv({
      TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined,
      SMS_REPLY_NOTIFICATIONS_ENABLED: undefined, SMS_REPLY_FORWARD_TO: '+13105551234',
    }, async () => {
      delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM;
      delete process.env.SMS_REPLY_NOTIFICATIONS_ENABLED;
      const result = await checkTwilio({ verify: false });
      assert.strictEqual(result.notification_config.yaron_forward_configured, undefined);
      assert.ok(!JSON.stringify(result).includes('3105551234'), 'a stray forward-destination number must never appear in the report');
    });
  } finally { restoreSmsService(); delete process.env.SMS_REPLY_FORWARD_TO; }
});

// ── outbound_delivery / sms_sent + sms_delivery_failure notification_config
// — November 2026, the Manuel Manalo Twilio-error-30006 incident. Reuses
// the existing sms_messages table + status-callback updates only; no new
// table, no new dashboard.
test('checkTwilio: outbound_delivery reports real attempts/delivered/failed counts and recent error codes', async () => {
  const restoreSmsService = stub('../lib/smsService', {
    getInboundWebhookHealth: async () => ({ recency: null, delivery_failures: null }),
    getOutboundDeliveryEvidence: async () => ({
      available: true, attempts: 42, delivered: 38, failed: 2,
      recent_error_codes: [{ error_code: '30006', count: 2 }],
      last_status_update_at: '2026-11-05T08:02:00.000Z',
    }),
  });
  try {
    await withEnv({ TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined }, async () => {
      delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM;
      const result = await checkTwilio({ verify: false });
      assert.strictEqual(result.outbound_delivery.attempts, 42);
      assert.strictEqual(result.outbound_delivery.delivered, 38);
      assert.strictEqual(result.outbound_delivery.failed, 2);
      assert.deepStrictEqual(result.outbound_delivery.recent_error_codes, [{ error_code: '30006', count: 2 }]);
      assert.strictEqual(result.outbound_delivery.last_status_update_at, '2026-11-05T08:02:00.000Z');
    });
  } finally { restoreSmsService(); }
});

test('checkTwilio: a failing outbound-delivery-evidence lookup degrades gracefully (outbound_delivery null), never crashes the whole check', async () => {
  const restoreSmsService = stub('../lib/smsService', {
    getInboundWebhookHealth: async () => ({ recency: null, delivery_failures: null }),
    getOutboundDeliveryEvidence: async () => { throw new Error('db hiccup'); },
  });
  try {
    await withEnv({ TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined }, async () => {
      delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM;
      const result = await checkTwilio({ verify: false });
      assert.strictEqual(result.outbound_delivery, null);
    });
  } finally { restoreSmsService(); }
});

test('checkTwilio: notification_config reports sms_sent/sms_delivery_failure gates off by default and reflects them once set', async () => {
  const restoreSmsService = stub('../lib/smsService', { getInboundWebhookHealth: async () => ({ recency: null, delivery_failures: null }) });
  try {
    await withEnv({
      TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_FROM: undefined,
      SMS_SENT_NOTIFICATIONS_ENABLED: undefined, SMS_DELIVERY_FAILURE_NOTIFICATIONS_ENABLED: undefined,
    }, async () => {
      delete process.env.TWILIO_ACCOUNT_SID; delete process.env.TWILIO_AUTH_TOKEN; delete process.env.TWILIO_FROM;
      delete process.env.SMS_SENT_NOTIFICATIONS_ENABLED; delete process.env.SMS_DELIVERY_FAILURE_NOTIFICATIONS_ENABLED;
      const off = await checkTwilio({ verify: false });
      assert.strictEqual(off.notification_config.sms_sent_notifications_enabled, false);
      assert.strictEqual(off.notification_config.sms_delivery_failure_notifications_enabled, false);

      process.env.SMS_SENT_NOTIFICATIONS_ENABLED = 'true';
      process.env.SMS_DELIVERY_FAILURE_NOTIFICATIONS_ENABLED = 'true';
      const on = await checkTwilio({ verify: false });
      assert.strictEqual(on.notification_config.sms_sent_notifications_enabled, true);
      assert.strictEqual(on.notification_config.sms_delivery_failure_notifications_enabled, true);
    });
  } finally {
    restoreSmsService();
    delete process.env.SMS_SENT_NOTIFICATIONS_ENABLED;
    delete process.env.SMS_DELIVERY_FAILURE_NOTIFICATIONS_ENABLED;
  }
});

// ── Meta / Website Intake (inbound-webhook-only, DB recency signal) ──────
test('checkMeta: missing META_APP_SECRET -> NOT_CONFIGURED, supports_live_check:false, no DB query attempted', async () => {
  queryImpl = async () => { throw new Error('must never query when not configured'); };
  await withEnv({ META_APP_SECRET: undefined }, async () => {
    delete process.env.META_APP_SECRET;
    const result = await checkMeta({ verify: true });
    assert.strictEqual(result.credential_present, false);
    assert.strictEqual(result.supports_live_check, false);
  });
});

test('checkMeta: configured -> reports recency from a read-only leads query, no live_check possible', async () => {
  queryImpl = async (sql) => {
    assert.match(sql, /SELECT MAX\(created_at\)/);
    return { rows: [{ last_at: '2026-01-01T00:00:00Z', total: 3 }] };
  };
  await withEnv({ META_APP_SECRET: 'secret' }, async () => {
    const result = await checkMeta({ verify: true });
    assert.strictEqual(result.credential_present, true);
    assert.strictEqual(result.supports_live_check, false);
    assert.strictEqual(result.live_check, null);
    assert.strictEqual(result.recency.total_leads_received, 3);
  });
});

test('checkWebsiteIntake: configured -> reports recency from website_lead_receipts, never a live call', async () => {
  queryImpl = async (sql) => {
    assert.match(sql, /website_lead_receipts/);
    return { rows: [{ last_at: null, total: 0 }] };
  };
  await withEnv({ WEBSITE_LEAD_WEBHOOK_SECRET: 'secret' }, async () => {
    const result = await checkWebsiteIntake({ verify: true });
    assert.strictEqual(result.credential_present, true);
    assert.strictEqual(result.recency.total_leads_received, 0);
  });
});

test('checkWebsiteIntake: end_to_end.verified is false and honest when nothing has ever been received', async () => {
  queryImpl = async () => ({ rows: [{ last_at: null, total: 0 }] });
  await withEnv({ WEBSITE_LEAD_WEBHOOK_SECRET: 'secret' }, async () => {
    const result = await checkWebsiteIntake({ verify: false });
    assert.strictEqual(result.end_to_end.verified, false);
    assert.match(result.end_to_end.message, /ever been received/);
    assert.match(result.end_to_end.manual_check, /test-flagged payload/);
  });
});

test('checkWebsiteIntake: end_to_end.verified is true for a recent real receipt (within the proof window)', async () => {
  queryImpl = async () => ({ rows: [{ last_at: new Date().toISOString(), total: 7 }] });
  await withEnv({ WEBSITE_LEAD_WEBHOOK_SECRET: 'secret' }, async () => {
    const result = await checkWebsiteIntake({ verify: false });
    assert.strictEqual(result.end_to_end.verified, true);
    assert.match(result.end_to_end.message, /full pipeline/);
  });
});

test('checkWebsiteIntake: end_to_end.verified is false for a stale receipt outside the proof window', async () => {
  queryImpl = async () => ({ rows: [{ last_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), total: 7 }] });
  await withEnv({ WEBSITE_LEAD_WEBHOOK_SECRET: 'secret' }, async () => {
    const result = await checkWebsiteIntake({ verify: false });
    assert.strictEqual(result.end_to_end.verified, false);
    assert.match(result.end_to_end.message, /unconfirmed/);
  });
});

test('checkWebsiteIntake: delivery_failures reports rejected-attempt evidence independent of recency', async () => {
  // CRM PRODUCTION reliability audit: a rejection (bad/rotated secret,
  // module disabled) never reaches website_lead_receipts, so without this
  // field "0 total received" is indistinguishable from "the website has
  // been trying and failing the whole time." Two queries now run — recency
  // (website_lead_receipts) then rejections (website_lead_intake_rejections)
  // — distinguished here by table name so each returns its own real shape.
  queryImpl = async (sql) => {
    if (/website_lead_receipts/.test(sql)) return { rows: [{ last_at: null, total: 0 }] };
    if (/website_lead_intake_rejections/.test(sql)) return { rows: [{ recent_24h: 3, total: 11, last_at: '2026-01-02T00:00:00Z' }] };
    throw new Error('unexpected query: ' + sql);
  };
  await withEnv({ WEBSITE_LEAD_WEBHOOK_SECRET: 'secret' }, async () => {
    const result = await checkWebsiteIntake({ verify: false });
    assert.deepStrictEqual(result.delivery_failures, { recent_24h: 3, total: 11, last_rejected_at: '2026-01-02T00:00:00Z' });
  });
});

test('checkWebsiteIntake: delivery_failures is zeroed, never crashes, when the rejections query fails', async () => {
  queryImpl = async (sql) => {
    if (/website_lead_receipts/.test(sql)) return { rows: [{ last_at: null, total: 0 }] };
    throw new Error('db hiccup');
  };
  await withEnv({ WEBSITE_LEAD_WEBHOOK_SECRET: 'secret' }, async () => {
    const result = await checkWebsiteIntake({ verify: false });
    assert.strictEqual(result.delivery_failures, null);
  });
});

// ── Handoff Estimates via QuickBooks (SEPARATE from checkHandoff above) ──
// October 2026 Handoff audit: the production workflow is Handoff ->
// QuickBooks -> CRM (no direct Handoff API key, none intended). This check
// must report THAT pipeline's own evidence, completely independent of the
// unused Direct Handoff API credential checkHandoff reports on.
test('checkHandoffEstimatesSync: no sync_cursors row, zero handoff_estimates, no webhook activity -> NOT_CONFIGURED shape (missing sync data)', async () => {
  queryImpl = async () => ({ rows: [] });
  const result = await checkHandoffEstimatesSync({ verify: false });
  assert.strictEqual(result.credential_present, false);
  assert.strictEqual(result.live_check, null);
});

test('checkHandoffEstimatesSync: cron enabled + a recent successful run -> healthy live_check with match/unmatch counts', async () => {
  queryImpl = async (sql) => {
    if (/sync_cursors/.test(sql)) return { rows: [{ last_successful_sync_at: new Date().toISOString(), last_attempted_at: new Date().toISOString(), last_sync_summary: { imported: 2 } }] };
    if (/handoff_estimates/.test(sql)) return { rows: [{ total: 10, matched: 8, unmatched: 2, last_synced_at: new Date().toISOString() }] };
    if (/app_settings/.test(sql)) return { rows: [] };
    throw new Error('unexpected query: ' + sql);
  };
  const result = await checkHandoffEstimatesSync({ verify: false });
  assert.strictEqual(result.credential_present, true);
  assert.strictEqual(result.live_check.ok, true);
  assert.strictEqual(result.live_check.degraded, false);
  assert.match(result.live_check.message, /completed/);
  assert.strictEqual(result.scheduled_sync.enabled, true);
  assert.ok(result.scheduled_sync.last_successful_sync_at);
  assert.ok(result.scheduled_sync.last_attempted_at);
  assert.strictEqual(result.webhook_sync.recently_active, false);
  assert.deepStrictEqual(result.recency, { total_estimates: 10, matched: 8, unmatched: 2, last_synced_at: result.recency.last_synced_at });
});

test('checkHandoffEstimatesSync: STALE CURSOR — cron enabled but last success over an hour ago -> degraded (cron may not be running)', async () => {
  const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  queryImpl = async (sql) => {
    if (/sync_cursors/.test(sql)) return { rows: [{ last_successful_sync_at: staleAt, last_attempted_at: staleAt, last_sync_summary: null }] };
    if (/handoff_estimates/.test(sql)) return { rows: [{ total: 5, matched: 5, unmatched: 0, last_synced_at: staleAt }] };
    if (/app_settings/.test(sql)) return { rows: [] };
    throw new Error('unexpected query: ' + sql);
  };
  const result = await withEnv({ QB_SYNC_CRON_ENABLED: undefined }, () => checkHandoffEstimatesSync({ verify: false }));
  assert.strictEqual(result.credential_present, true);
  assert.strictEqual(result.live_check.ok, false);
  assert.strictEqual(result.live_check.degraded, true);
  assert.match(result.live_check.message, /over an hour ago/);
  assert.strictEqual(result.scheduled_sync.enabled, true);
  assert.strictEqual(result.webhook_sync.recently_active, false);
});

test('checkHandoffEstimatesSync: DISABLED CRON — QB_SYNC_CRON_ENABLED=false is always surfaced distinctly, even with a stale cursor and no webhook activity', async () => {
  const staleAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(); // ~7 weeks-style staleness, scaled down
  queryImpl = async (sql) => {
    if (/sync_cursors/.test(sql)) return { rows: [{ last_successful_sync_at: staleAt, last_attempted_at: staleAt, last_sync_summary: { imported: 0 } }] };
    if (/handoff_estimates/.test(sql)) return { rows: [{ total: 174, matched: 158, unmatched: 16, last_synced_at: staleAt }] };
    if (/app_settings/.test(sql)) return { rows: [] };
    throw new Error('unexpected query: ' + sql);
  };
  const result = await withEnv({ QB_SYNC_CRON_ENABLED: 'false' }, () => checkHandoffEstimatesSync({ verify: false }));
  assert.strictEqual(result.credential_present, true);
  assert.strictEqual(result.scheduled_sync.enabled, false);
  assert.strictEqual(result.live_check.ok, false);
  assert.strictEqual(result.live_check.degraded, true);
  assert.match(result.live_check.message, /QB_SYNC_CRON_ENABLED=false/);
  assert.strictEqual(result.webhook_sync.recently_active, false);
  // The real-world counts must still be reported even while disabled — this
  // is NOT the same as "everything is healthy".
  assert.deepStrictEqual(result.recency, { total_estimates: 174, matched: 158, unmatched: 16, last_synced_at: staleAt });
});

test('checkHandoffEstimatesSync: RECENT WEBHOOK ACTIVITY while the cron is disabled -> still NOT reported healthy, but the message surfaces the webhook evidence', async () => {
  const staleAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const recentWebhookAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  queryImpl = async (sql) => {
    if (/sync_cursors/.test(sql)) return { rows: [{ last_successful_sync_at: staleAt, last_attempted_at: staleAt, last_sync_summary: null }] };
    if (/handoff_estimates/.test(sql)) return { rows: [{ total: 180, matched: 160, unmatched: 20, last_synced_at: recentWebhookAt }] };
    if (/app_settings/.test(sql)) return { rows: [{ value: recentWebhookAt }] };
    throw new Error('unexpected query: ' + sql);
  };
  const result = await withEnv({ QB_SYNC_CRON_ENABLED: 'false' }, () => checkHandoffEstimatesSync({ verify: false }));
  // The critical assertion this whole fix exists for: recent webhook
  // activity must NEVER flip this to healthy while the scheduled sync is
  // explicitly disabled.
  assert.strictEqual(result.live_check.ok, false);
  assert.strictEqual(result.live_check.degraded, true);
  assert.strictEqual(result.scheduled_sync.enabled, false);
  assert.strictEqual(result.webhook_sync.recently_active, true);
  assert.strictEqual(result.webhook_sync.last_triggered_at, recentWebhookAt);
  assert.match(result.live_check.message, /webhook last triggered a sync/);
  assert.match(result.live_check.message, /scheduled full rescan is NOT running/);
});

test('checkHandoffEstimatesSync: queries failing entirely degrades gracefully, never crashes', async () => {
  queryImpl = async () => { throw new Error('db hiccup'); };
  const result = await checkHandoffEstimatesSync({ verify: false });
  assert.strictEqual(result.credential_present, false);
});

test('checkHandoffEstimatesSync: MODULE_FLAG_ENFORCED is false — never forced to DISABLED (no company_settings toggle of its own)', () => {
  assert.strictEqual(MODULE_FLAG_ENFORCED.handoff_estimates_sync, false);
});

// ── getIntegrationHealth: combinator-level guarantees ─────────────────────
test('checkQuickBooks: a failing credential lookup degrades gracefully to NOT_CONFIGURED, never a crash', async () => {
  // loadPersistedTokens throwing is caught by checkQuickBooks's OWN internal
  // defense (treat as absent) — proving the check degrades gracefully before
  // getIntegrationHealth's outer per-check isolation would ever need to engage.
  const restoreQb = stub('../lib/qbTokenStore', { loadPersistedTokens: async () => { throw new Error('boom'); } });
  try {
    const result = await checkQuickBooks({ verify: true });
    assert.strictEqual(result.credential_present, false);
    assert.strictEqual(result.live_check, null);
  } finally { restoreQb(); }
});

test('getIntegrationHealth: an uncaught throw from one check never breaks the others (outer per-check isolation)', async () => {
  enabledModulesImpl = { quickbooks: true, gmail: true, google_calendar: true, google_contacts: true, signnow: true, handoff: true, sms: true, meta: true, website_intake: true };
  // signnowClient.getAuthMethod() is called directly (unwrapped) at the top
  // of checkSignNow — a genuine, uncaught synchronous throw here is exactly
  // the case getIntegrationHealth's own try/catch around each check exists for.
  const restoreSignNow = stub('../lib/signnowClient', {
    getAuthMethod: () => { throw new Error('signnowClient module boom'); },
  });
  queryImpl = async () => ({ rows: [{ last_at: null, total: 0 }] });
  try {
    await withEnv({ META_APP_SECRET: 'secret', WEBSITE_LEAD_WEBHOOK_SECRET: 'secret' }, async () => {
      const health = await getIntegrationHealth({ verify: false });
      assert.ok(health.signnow, 'signnow entry still present despite its check throwing');
      assert.match(health.signnow.live_check.message, /Health check itself failed/);
      assert.ok(health.meta, 'an unrelated integration is unaffected by signnow throwing');
      assert.strictEqual(health.meta.state, 'CONFIGURED');
    });
  } finally { restoreSignNow(); }
});

test('getIntegrationHealth: module disabled with an enforced flag reports DISABLED regardless of credential evidence', async () => {
  enabledModulesImpl = { meta: false };
  queryImpl = async () => { throw new Error('should not be reached before the DISABLED short-circuit is asserted') ; };
  await withEnv({ META_APP_SECRET: 'secret' }, async () => {
    // Even though META_APP_SECRET is present, module_enabled:false + flag_enforced:true (meta) must win.
    queryImpl = async () => ({ rows: [{ last_at: null, total: 0 }] });
    const health = await getIntegrationHealth({ verify: false });
    assert.strictEqual(health.meta.state, 'DISABLED');
  });
});
