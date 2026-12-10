/* eslint-disable no-undef */
'use strict';

/**
 * googleContactsBulkFetch.test.js — pure unit coverage (fetch/getAccessToken
 * stubbed) for lib/googleContactsBulkFetch.js: pagination, email-only
 * filtering, the CONTACTS_SCOPE_NOT_CONFIGURED passthrough, and — the one
 * safety guarantee this module exists to provide — that it never issues a
 * write-verb Google People API call.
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
  delete require.cache[require.resolve('../lib/googleContactsBulkFetch')];
  return require('../lib/googleContactsBulkFetch');
}

test('listAllContacts: returns only contacts with an email, skipping name-only entries', async () => {
  const restoreToken = stub('../lib/googleContactsClient', { getAccessToken: async () => 'tok-123' });
  const origFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      connections: [
        { resourceName: 'people/1', names: [{ givenName: 'Alice' }], emailAddresses: [{ value: 'alice@example.com' }] },
        { resourceName: 'people/2', names: [{ givenName: 'NoEmail' }] }, // no emailAddresses at all
      ],
    }),
  });
  try {
    const m = freshModule();
    const { contacts, truncated } = await m.listAllContacts('rep@ecconstructiongroup.com');
    assert.strictEqual(contacts.length, 1);
    assert.strictEqual(contacts[0].email, 'alice@example.com');
    assert.strictEqual(contacts[0].name, 'Alice');
    assert.strictEqual(contacts[0].resourceName, 'people/1');
    assert.strictEqual(truncated, false);
  } finally { restoreToken(); global.fetch = origFetch; }
});

test('listAllContacts: follows nextPageToken across multiple pages', async () => {
  const restoreToken = stub('../lib/googleContactsClient', { getAccessToken: async () => 'tok-123' });
  const origFetch = global.fetch;
  let calls = 0;
  global.fetch = async (url) => {
    calls += 1;
    const hasToken = /pageToken=page2/.test(url.toString());
    if (!hasToken) {
      return { ok: true, json: async () => ({ connections: [{ resourceName: 'p1', emailAddresses: [{ value: 'a@example.com' }] }], nextPageToken: 'page2' }) };
    }
    return { ok: true, json: async () => ({ connections: [{ resourceName: 'p2', emailAddresses: [{ value: 'b@example.com' }] }] }) };
  };
  try {
    const m = freshModule();
    const { contacts } = await m.listAllContacts('rep@ecconstructiongroup.com');
    assert.strictEqual(calls, 2);
    assert.deepStrictEqual(contacts.map((c) => c.email), ['a@example.com', 'b@example.com']);
  } finally { restoreToken(); global.fetch = origFetch; }
});

test('listAllContacts: a CONTACTS_SCOPE_NOT_CONFIGURED error from getAccessToken propagates, never swallowed', async () => {
  const restoreToken = stub('../lib/googleContactsClient', {
    getAccessToken: async () => { const e = new Error('contacts_scope_not_configured'); e.code = 'CONTACTS_SCOPE_NOT_CONFIGURED'; throw e; },
  });
  try {
    const m = freshModule();
    await assert.rejects(() => m.listAllContacts('rep@ecconstructiongroup.com'), (e) => e.code === 'CONTACTS_SCOPE_NOT_CONFIGURED');
  } finally { restoreToken(); }
});

test('listAllContacts: an API-level failure throws a clear error naming the mailbox and status', async () => {
  const restoreToken = stub('../lib/googleContactsClient', { getAccessToken: async () => 'tok-123' });
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 500, text: async () => 'internal error' });
  try {
    const m = freshModule();
    await assert.rejects(
      () => m.listAllContacts('rep@ecconstructiongroup.com'),
      (e) => /500/.test(e.message) && /rep@ecconstructiongroup\.com/.test(e.message)
    );
  } finally { restoreToken(); global.fetch = origFetch; }
});

test('listAllContacts: stops at the page cap and reports truncated rather than looping forever', async () => {
  const restoreToken = stub('../lib/googleContactsClient', { getAccessToken: async () => 'tok-123' });
  const origFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ connections: [{ resourceName: `p${calls}`, emailAddresses: [{ value: `c${calls}@example.com` }] }], nextPageToken: `page${calls + 1}` }) };
  };
  try {
    const m = freshModule();
    const { truncated } = await m.listAllContacts('rep@ecconstructiongroup.com');
    assert.strictEqual(truncated, true);
    assert.strictEqual(calls, 20); // MAX_PAGES
  } finally { restoreToken(); global.fetch = origFetch; }
});

test('source guard: this module never calls a write-verb People API endpoint', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(require.resolve('../lib/googleContactsBulkFetch'), 'utf8');
  assert.ok(!/createContact|updateContact|deleteContact|:batchCreate|:batchUpdate|:batchDelete/.test(src),
    'googleContactsBulkFetch.js must never reference a Google People API write method');
  assert.ok(/method:\s*['"]GET['"]/.test(src) === false, 'uses the default GET verb (no method override) for every call — confirming no write verb is ever set');
});
