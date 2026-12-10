/* eslint-disable no-undef */
/**
 * emailCampaignGoogleContacts — orchestrates the "Google Contacts" Email
 * Campaign recipient source: which mailboxes this installation's existing
 * Google service account can read, and the aggregated, deduplicated
 * contact list across all of them (December 2026).
 *
 * WHICH GOOGLE ACCOUNT(S) ARE QUERIED, and why — answered explicitly
 * rather than assumed (per business requirement: "Do not silently assume
 * that one Google account contains every business contact"):
 *
 * This CRM's existing per-lead Google Contacts sync
 * (lib/googleContactsOutbox.js) does NOT write every contact into one
 * shared mailbox — it impersonates EACH LEAD'S OWN ASSIGNED REP (owner)
 * via domain-wide delegation, falling back to GOOGLE_CONTACTS_SUB only for
 * an unowned lead. That means this business's real "contact database" in
 * Google is, by this CRM's own existing design, SPREAD ACROSS every
 * active rep's individual Workspace mailbox, not concentrated in one
 * account. Reading only one mailbox (e.g. just the fallback default) would
 * silently miss every contact that synced into a rep's own Contacts —
 * exactly the wrong assumption the business asked not to make.
 *
 * So this module queries: every ACTIVE owner's email (the same `owners`
 * table every other CRM feature already treats as the authoritative rep
 * list), PLUS the configured GOOGLE_CONTACTS_SUB fallback mailbox (for
 * contacts that synced there because their lead had no owner at the
 * time) — deduplicated by email, so a rep who is also the configured
 * fallback is only queried once. Each mailbox is reported individually
 * (reachable/not, contact count) via getMailboxStatuses(), so the CRM can
 * show exactly which accounts were actually read rather than asserting a
 * single, unverified account covers everything.
 *
 * NO NEW GOOGLE PERMISSION IS REQUIRED: every one of these mailboxes is
 * already covered by the existing domain-wide-delegation grant for the
 * `contacts` scope — this module calls the identical auth path
 * (lib/googleContactsClient.js#getAccessToken) the existing contact-sync
 * feature already uses successfully today, for the exact same universe
 * of candidate mailboxes (active owners + the configured fallback).
 *
 * STRICTLY READ-ONLY: only lib/googleContactsBulkFetch.js#listAllContacts
 * (a GET) is called. Nothing here ever creates, updates, or deletes a
 * Google Contact.
 */
'use strict';

const db = require('../db/client');
const { listAllContacts } = require('./googleContactsBulkFetch');

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/**
 * The full candidate mailbox list this installation's Google integration
 * can reach: every active owner (rep) with an email on file, plus the
 * configured GOOGLE_CONTACTS_SUB fallback (if set) — deduplicated.
 * Returns [{ email, label }], label distinguishing an owner's display
 * name from the bare "(default/fallback mailbox)" marker.
 */
async function getConfiguredMailboxes() {
  const { rows } = await db.query(
    `SELECT email, display_name FROM owners WHERE is_active = TRUE AND email IS NOT NULL AND email <> ''`
  );
  const seen = new Map(); // normalized email -> label
  for (const r of rows) {
    const norm = normalizeEmail(r.email);
    if (!norm) continue;
    seen.set(norm, r.display_name || r.email);
  }
  const fallback = normalizeEmail(process.env.GOOGLE_CONTACTS_SUB);
  if (fallback && !seen.has(fallback)) {
    seen.set(fallback, `${process.env.GOOGLE_CONTACTS_SUB} (default/fallback mailbox)`);
  }
  return Array.from(seen.entries()).map(([email, label]) => ({ email, label }));
}

/**
 * Attempts to read every configured mailbox and reports, per mailbox,
 * whether it was reachable and how many contacts (with an email) it has
 * on file — WITHOUT building the full aggregated recipient list. This is
 * the "confirm which Google accounts and contact collections are
 * accessible" check, meant to be shown to an admin before relying on the
 * Google Contacts recipient source for a real send.
 */
async function getMailboxStatuses() {
  const mailboxes = await getConfiguredMailboxes();
  if (!mailboxes.length) {
    return { mailboxes: [], configured: false, reason: 'no_active_owners_or_fallback_configured' };
  }
  const results = [];
  for (const m of mailboxes) {
    try {
      const { contacts, truncated } = await listAllContacts(m.email);
      results.push({ email: m.email, label: m.label, ok: true, contactCount: contacts.length, truncated });
    } catch (e) {
      const reason = e.code === 'CONTACTS_SCOPE_NOT_CONFIGURED' ? 'contacts_scope_not_configured' : 'fetch_failed';
      results.push({ email: m.email, label: m.label, ok: false, reason, error: e.message });
    }
  }
  return { mailboxes: results, configured: true };
}

/**
 * The aggregated, deduplicated Google Contacts recipient candidate list
 * across every configured mailbox. Returns
 * { contacts: [{ email, name, sourceMailbox, resourceName }], mailboxStatus: [...] }
 * — a contact appearing in more than one mailbox (e.g. two reps both have
 * the same customer saved) is reported only once, keeping the FIRST
 * mailbox it was found in as sourceMailbox (deterministic by mailbox
 * iteration order, since there is no principled way to prefer one rep's
 * copy over another's for a bare contact-card scenario).
 */
async function fetchAllGoogleContacts() {
  const mailboxes = await getConfiguredMailboxes();
  const byEmail = new Map();
  const mailboxStatus = [];

  for (const m of mailboxes) {
    try {
      const { contacts, truncated } = await listAllContacts(m.email);
      for (const c of contacts) {
        const norm = normalizeEmail(c.email);
        if (!norm || byEmail.has(norm)) continue;
        byEmail.set(norm, { email: norm, name: c.name, sourceMailbox: m.email, resourceName: c.resourceName });
      }
      mailboxStatus.push({ email: m.email, label: m.label, ok: true, contactCount: contacts.length, truncated });
    } catch (e) {
      const reason = e.code === 'CONTACTS_SCOPE_NOT_CONFIGURED' ? 'contacts_scope_not_configured' : 'fetch_failed';
      mailboxStatus.push({ email: m.email, label: m.label, ok: false, reason, error: e.message });
    }
  }

  return { contacts: Array.from(byEmail.values()), mailboxStatus };
}

module.exports = { getConfiguredMailboxes, getMailboxStatuses, fetchAllGoogleContacts };
