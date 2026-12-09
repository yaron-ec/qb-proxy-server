/* eslint-disable no-undef */
'use strict';

/**
 * emailCampaignGoogleContacts.test.js — pure unit coverage (DB + bulk-fetch
 * stubbed) for lib/emailCampaignGoogleContacts.js: which mailboxes are
 * considered configured (active owners + the GOOGLE_CONTACTS_SUB
 * fallback, deduplicated), per-mailbox status reporting (never silently
 * assuming one account covers everything), and cross-mailbox contact
 * aggregation/dedup.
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
  delete require.cache[require.resolve('../lib/emailCampaignGoogleContacts')];
  return require('../lib/emailCampaignGoogleContacts');
}

// process.env.X = undefined coerces to the STRING "undefined" rather than
// deleting the key — this restores a possibly-unset env var correctly.
function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

test('getConfiguredMailboxes: lists active owners plus the GOOGLE_CONTACTS_SUB fallback, deduplicated', async () => {
  const restoreDb = stub('../db/client', {
    query: async () => ({ rows: [
      { email: 'rep1@ecconstructiongroup.com', display_name: 'Rep One' },
      { email: 'yaron@ecconstructiongroup.com', display_name: 'Yaron' }, // happens to also be the fallback
    ] }),
  });
  const orig = process.env.GOOGLE_CONTACTS_SUB;
  process.env.GOOGLE_CONTACTS_SUB = 'yaron@ecconstructiongroup.com';
  try {
    const m = freshModule();
    const mailboxes = await m.getConfiguredMailboxes();
    assert.strictEqual(mailboxes.length, 2); // deduplicated, not 3
    assert.ok(mailboxes.some((x) => x.email === 'rep1@ecconstructiongroup.com'));
    assert.ok(mailboxes.some((x) => x.email === 'yaron@ecconstructiongroup.com'));
  } finally { restoreDb(); restoreEnv('GOOGLE_CONTACTS_SUB', orig); }
});

test('getConfiguredMailboxes: with no active owners, the fallback alone is still listed', async () => {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  const orig = process.env.GOOGLE_CONTACTS_SUB;
  process.env.GOOGLE_CONTACTS_SUB = 'fallback@ecconstructiongroup.com';
  try {
    const m = freshModule();
    const mailboxes = await m.getConfiguredMailboxes();
    assert.strictEqual(mailboxes.length, 1);
    assert.strictEqual(mailboxes[0].email, 'fallback@ecconstructiongroup.com');
    assert.ok(/default\/fallback/.test(mailboxes[0].label));
  } finally { restoreDb(); restoreEnv('GOOGLE_CONTACTS_SUB', orig); }
});

test('getMailboxStatuses: reports configured:false with zero mailboxes when nothing is configured at all', async () => {
  const restoreDb = stub('../db/client', { query: async () => ({ rows: [] }) });
  const orig = process.env.GOOGLE_CONTACTS_SUB;
  delete process.env.GOOGLE_CONTACTS_SUB;
  try {
    const m = freshModule();
    const status = await m.getMailboxStatuses();
    assert.strictEqual(status.configured, false);
    assert.deepStrictEqual(status.mailboxes, []);
  } finally { restoreDb(); restoreEnv('GOOGLE_CONTACTS_SUB', orig); }
});

test('getMailboxStatuses: reports each mailbox individually — one unreachable account never hides another that works', async () => {
  const restoreDb = stub('../db/client', {
    query: async () => ({ rows: [
      { email: 'reachable@ecconstructiongroup.com', display_name: 'Reachable' },
      { email: 'unreachable@ecconstructiongroup.com', display_name: 'Unreachable' },
    ] }),
  });
  const restoreFetch = stub('../lib/googleContactsBulkFetch', {
    listAllContacts: async (sub) => {
      if (sub === 'unreachable@ecconstructiongroup.com') {
        const e = new Error('contacts_scope_not_configured');
        e.code = 'CONTACTS_SCOPE_NOT_CONFIGURED';
        throw e;
      }
      return { contacts: [{ email: 'a@example.com' }, { email: 'b@example.com' }], truncated: false };
    },
  });
  try {
    const m = freshModule();
    const status = await m.getMailboxStatuses();
    assert.strictEqual(status.configured, true);
    const reachable = status.mailboxes.find((x) => x.email === 'reachable@ecconstructiongroup.com');
    const unreachable = status.mailboxes.find((x) => x.email === 'unreachable@ecconstructiongroup.com');
    assert.strictEqual(reachable.ok, true);
    assert.strictEqual(reachable.contactCount, 2);
    assert.strictEqual(unreachable.ok, false);
    assert.strictEqual(unreachable.reason, 'contacts_scope_not_configured');
  } finally { restoreDb(); restoreFetch(); }
});

test('fetchAllGoogleContacts: aggregates across mailboxes and deduplicates a contact shared by two reps', async () => {
  const restoreDb = stub('../db/client', {
    query: async () => ({ rows: [
      { email: 'rep1@ecconstructiongroup.com', display_name: 'Rep One' },
      { email: 'rep2@ecconstructiongroup.com', display_name: 'Rep Two' },
    ] }),
  });
  const restoreFetch = stub('../lib/googleContactsBulkFetch', {
    listAllContacts: async (sub) => {
      if (sub === 'rep1@ecconstructiongroup.com') {
        return { contacts: [{ email: 'shared@example.com', name: 'Shared', resourceName: 'people/1' }], truncated: false };
      }
      return { contacts: [{ email: 'Shared@Example.com', name: 'Shared (dup)', resourceName: 'people/2' }, { email: 'unique2@example.com', name: 'Unique2', resourceName: 'people/3' }], truncated: false };
    },
  });
  try {
    const m = freshModule();
    const { contacts, mailboxStatus } = await m.fetchAllGoogleContacts();
    assert.strictEqual(contacts.length, 2); // shared@example.com deduplicated + unique2@example.com
    const shared = contacts.find((c) => c.email === 'shared@example.com');
    assert.strictEqual(shared.sourceMailbox, 'rep1@ecconstructiongroup.com'); // first mailbox iterated wins
    assert.strictEqual(mailboxStatus.length, 2);
    assert.ok(mailboxStatus.every((s) => s.ok));
  } finally { restoreDb(); restoreFetch(); }
});

test('fetchAllGoogleContacts: a mailbox fetch failure is recorded in mailboxStatus but never throws or drops the other mailboxes\' contacts', async () => {
  const restoreDb = stub('../db/client', {
    query: async () => ({ rows: [
      { email: 'ok@ecconstructiongroup.com', display_name: 'OK' },
      { email: 'bad@ecconstructiongroup.com', display_name: 'Bad' },
    ] }),
  });
  const restoreFetch = stub('../lib/googleContactsBulkFetch', {
    listAllContacts: async (sub) => {
      if (sub === 'bad@ecconstructiongroup.com') throw new Error('Google people.connections.list failed 500');
      return { contacts: [{ email: 'ok@example.com', name: 'OK Contact', resourceName: 'people/1' }], truncated: false };
    },
  });
  try {
    const m = freshModule();
    const { contacts, mailboxStatus } = await m.fetchAllGoogleContacts();
    assert.strictEqual(contacts.length, 1);
    assert.strictEqual(contacts[0].email, 'ok@example.com');
    const bad = mailboxStatus.find((s) => s.email === 'bad@ecconstructiongroup.com');
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.reason, 'fetch_failed');
  } finally { restoreDb(); restoreFetch(); }
});

test('source guard: this module never calls a Google write-verb function, only listAllContacts', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(require.resolve('../lib/emailCampaignGoogleContacts'), 'utf8');
  assert.ok(!/createOrUpdateContact|deleteContact/.test(src), 'emailCampaignGoogleContacts.js must never call a Google Contacts write function');
});
