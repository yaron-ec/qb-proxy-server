/* eslint-disable no-undef */
/**
 * googleContactsBulkFetch — read-only, paginated retrieval of ALL contacts
 * in one impersonated Google Workspace mailbox's own Contacts list, for
 * Email Campaigns' "Google Contacts" recipient source (December 2026).
 *
 * This is a NEW capability layered on the EXISTING googleContactsClient.js
 * service-account/domain-wide-delegation auth (same GOOGLE_SERVICE_ACCOUNT_KEY,
 * same `https://www.googleapis.com/auth/contacts` scope, same getAccessToken
 * function, reused verbatim — not duplicated). The `contacts` scope already
 * covers reading (people.connections.list is a GET), so listing contacts
 * needs NO additional Google permission beyond what this installation
 * already has configured for the existing per-lead contact sync.
 *
 * STRICTLY READ-ONLY: this file calls only people.connections.list (a GET).
 * It never creates, updates, or deletes a Google Contact — confirmed by a
 * source-level regression test asserting no write-verb fetch call exists
 * in this file.
 */
'use strict';

const { getAccessToken } = require('./googleContactsClient');

const PEOPLE_BASE = 'https://people.googleapis.com/v1';
const PAGE_SIZE = 1000;
const MAX_PAGES = 20; // safety cap — 20,000 contacts per mailbox is far beyond any realistic single-user Workspace Contacts list

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

function firstEmail(person) {
  const emails = person.emailAddresses || [];
  const e = emails.find((x) => x && x.value) || null;
  return e ? e.value : null;
}

function displayName(person) {
  const names = person.names || [];
  const n = names[0];
  if (!n) return null;
  return n.givenName || n.displayName || null;
}

/**
 * Lists every contact in `subEmail`'s own Google Contacts, impersonated via
 * the existing domain-wide-delegation service account. Returns
 * [{ resourceName, email, name }] — only contacts with at least one email
 * address (a campaign recipient needs one; name-only contacts are skipped).
 *
 * Throws (never swallows) on a real failure — CONTACTS_SCOPE_NOT_CONFIGURED
 * (from getAccessToken, domain-wide delegation not granted for this sub),
 * or a generic Error for an API-level failure (e.g. this mailbox has no
 * Contacts product license). The caller (lib/emailCampaignGoogleContacts.js)
 * is responsible for catching this PER MAILBOX so one unreachable account
 * never fails the whole recipient build.
 */
async function listAllContacts(subEmail) {
  const token = await getAccessToken(subEmail);
  const contacts = [];
  let pageToken = null;
  let pages = 0;
  let truncated = false;

  do {
    const url = new URL(`${PEOPLE_BASE}/people/me/connections`);
    url.searchParams.set('personFields', 'names,emailAddresses');
    url.searchParams.set('pageSize', String(PAGE_SIZE));
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetch(url.toString(), { headers: authHeaders(token) });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`Google people.connections.list failed ${res.status} for ${subEmail}: ${t.substring(0, 300)}`);
    }
    const data = await res.json();
    for (const person of data.connections || []) {
      const email = firstEmail(person);
      if (!email) continue; // no email on file — not usable as a campaign recipient
      contacts.push({ resourceName: person.resourceName || null, email, name: displayName(person) });
    }
    pageToken = data.nextPageToken || null;
    pages += 1;
    if (pageToken && pages >= MAX_PAGES) { truncated = true; break; }
  } while (pageToken);

  return { contacts, truncated };
}

module.exports = { listAllContacts };
