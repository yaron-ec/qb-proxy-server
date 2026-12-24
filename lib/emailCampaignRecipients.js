/* eslint-disable no-undef */
/**
 * emailCampaignRecipients — builds, previews, and manages the fixed
 * recipient snapshot for an Email Campaign (table email_campaign_recipients).
 *
 * Recipient-filter shape (stored verbatim as email_campaigns.recipient_filter):
 *   {
 *     mode: 'filter' | 'individual',
 *     leadIds: [uuid, ...],          // only used when mode === 'individual'
 *     scope: 'sold_customers' | 'all_leads' | 'status_list',
 *     statuses: ['Sold', ...],       // only used when scope === 'status_list'
 *     regions: ['northern_california' | 'southern_california' | 'unknown', ...],
 *     projectTypes: [string, ...],
 *     ownerIds: [uuid, ...],
 *     source: 'both' | 'crm' | 'google',   // default 'both' — which
 *       recipient source(s) to draw from (December 2026). 'crm' = this
 *       table's own `leads` only (unchanged, original behavior). 'google'
 *       = every contact readable through the existing Google Contacts /
 *       People API integration ONLY (see lib/emailCampaignGoogleContacts.js
 *       for exactly which mailboxes that covers and why). 'both' combines
 *       and deduplicates the two by normalized email, CRM winning any
 *       overlap (richer, real lead data). Only applies in 'filter' mode —
 *       'individual' mode is an admin-typed exact email list and has no
 *       source concept.
 *   }
 * Every array field is optional/empty = "no restriction on this dimension".
 *
 * IMPORTANT, confirmed during design (not guessed): this schema has NO
 * separate "customer" entity or "former customer" concept — a sold project
 * is simply a `leads` row with status = 'Sold', regardless of whether the
 * project has since completed. "All existing and former customers" and
 * "Sold leads" therefore resolve to the IDENTICAL query (`scope:
 * 'sold_customers'`) today. This is surfaced plainly rather than silently
 * building a fake distinction between the two.
 *
 * Region/project-type/owner filters apply ONLY to the CRM source — a
 * Google Contacts card generally has none of those fields reliably
 * populated, and there is no principled way to fake them. This is
 * deliberate, not an oversight: a campaign that filters by region/project/
 * owner should set source:'crm' (or leave Google contacts included
 * unfiltered by those dimensions — they are additive, never silently
 * dropped for lacking metadata the CRM happens to track).
 */
'use strict';

const db = require('../db/client');
const { classifyRegionByZip } = require('./emailCampaignRegion');
const { isValidEmail } = require('./estimateFollowupEligibility');
const { structuralInvalidReason } = require('./emailSuppression');
const { fetchAllGoogleContacts } = require('./emailCampaignGoogleContacts');

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/** Builds the base SQL + params selecting candidate CRM leads for a filter — shared by preview and build. */
function buildCandidateQuery(filter) {
  const f = filter || {};
  const params = [];
  const where = [];

  if (f.mode === 'individual') {
    // "Individual customers" — an admin-typed/pasted list of specific
    // emails (simpler and more natural for this use case than requiring a
    // lead-picker UI component): resolved by normalized email, never a
    // lead id, since that's what an admin actually has in hand.
    const emails = Array.isArray(f.emails) ? f.emails.map(normalizeEmail).filter(Boolean) : [];
    if (!emails.length) return { sql: null, params: [] }; // nothing to select
    params.push(emails);
    where.push(`lower(l.email) = ANY($${params.length}::text[])`);
  } else {
    if (f.scope === 'sold_customers') {
      where.push(`l.status = 'Sold'`);
    } else if (f.scope === 'status_list' && Array.isArray(f.statuses) && f.statuses.length) {
      params.push(f.statuses);
      where.push(`l.status = ANY($${params.length}::text[])`);
    }
    // scope === 'all_leads' (or unset): no status restriction — every
    // lead regardless of status (Sold, Lost, Closed Lost, DNQ, New,
    // everything) is eligible, per the explicit December 2026 requirement.

    if (Array.isArray(f.projectTypes) && f.projectTypes.length) {
      params.push(f.projectTypes);
      where.push(`l.project_type = ANY($${params.length}::text[])`);
    }
    if (Array.isArray(f.ownerIds) && f.ownerIds.length) {
      params.push(f.ownerIds);
      where.push(`l.owner_id = ANY($${params.length}::uuid[])`);
    }
  }

  const sql = `
    SELECT l.id, l.email, l.first_name, l.zip, l.updated_at
    FROM leads l
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
  `;
  return { sql, params };
}

/**
 * Checks BOTH suppression tables — email_campaign_suppressions
 * ("unsubscribed from marketing," campaign-scoped by design) AND
 * email_hard_bounces ("permanently undeliverable," universal — see that
 * table's own migration header). A real production gap found here
 * (December 2026): this previously checked ONLY the campaign-scoped
 * table, so a confirmed hard-bounced or synthetic-placeholder address
 * (e.g. one of the 268 addresses suppressed after the Dec 14 holiday
 * campaign) was never flagged 'skipped' at recipient-build time, or at
 * drainCampaignQueue's own pre-send recheck — it would reach the real
 * emailService.send() call every time, which DOES refuse it (no email
 * was ever actually delivered to a bad address), but the campaign's own
 * recipient row and counts never reflected that refusal correctly. Hard
 * bounces take priority when an address appears in both tables (a
 * permanently-undeliverable fact always outranks a mere unsubscribe
 * preference).
 */
async function getSuppressionMap(emails) {
  const map = new Map();
  const unique = [...new Set(emails)];
  if (!unique.length) return map;
  const { rows: campaignRows } = await db.query(
    `SELECT lower(email) AS email, reason FROM email_campaign_suppressions WHERE lower(email) = ANY($1::text[])`,
    [unique]
  );
  for (const r of campaignRows) map.set(r.email, r.reason);
  const { rows: hardBounceRows } = await db.query(
    `SELECT lower(email) AS email, reason FROM email_hard_bounces WHERE status = 'active' AND lower(email) = ANY($1::text[])`,
    [unique]
  );
  for (const r of hardBounceRows) map.set(r.email, 'hard_bounce');
  return map;
}

/**
 * Resolves the full candidate list for a filter WITHOUT writing anything —
 * used both for the real build (buildRecipientSnapshot persists this same
 * result) and anywhere a dry preview is useful.
 *
 * Returns { results, summary }:
 *   results — one row per unique normalized email (CRM+Google combined,
 *     deduplicated), ready to persist: { leadId, email, firstName, region,
 *     source, googleResourceName, googleSourceMailbox, status, skipReason }.
 *   summary — { crmRawCount, googleRawCount, duplicateCount,
 *     googleMailboxStatus } — the raw, pre-dedup counts per source plus how
 *     many combined candidates were eliminated as duplicates (by normalized
 *     email, across and within sources) before suppression/validity
 *     checks. null fields in 'individual' mode (no source split applies).
 */
async function resolveCandidates(filter) {
  const f = filter || {};

  if (f.mode === 'individual') {
    const { sql, params } = buildCandidateQuery(f);
    if (!sql) return { results: [], summary: { crmRawCount: null, googleRawCount: null, duplicateCount: null, googleMailboxStatus: [] } };
    const { rows } = await db.query(sql, params);
    const suppressed = await getSuppressionMap(rows.map((r) => normalizeEmail(r.email)).filter(Boolean));
    const results = rows.map((row) => classifyRow(row, 'crm', suppressed));
    return { results, summary: { crmRawCount: rows.length, googleRawCount: null, duplicateCount: null, googleMailboxStatus: [] } };
  }

  const wantsCrm = f.source !== 'google';
  const wantsGoogle = f.source === 'google' || f.source === 'both' || !f.source;

  let crmRows = [];
  if (wantsCrm) {
    const { sql, params } = buildCandidateQuery(f);
    if (sql) {
      const { rows } = await db.query(sql, params);
      const regionFilter = Array.isArray(f.regions) && f.regions.length ? new Set(f.regions) : null;
      const filtered = regionFilter ? rows.filter((r) => regionFilter.has(classifyRegionByZip(r.zip))) : rows;
      crmRows = filtered.map((r) => ({ ...r, source: 'crm' }));
    }
  }

  let googleRows = [];
  let googleMailboxStatus = [];
  if (wantsGoogle) {
    const { contacts, mailboxStatus } = await fetchAllGoogleContacts();
    googleMailboxStatus = mailboxStatus;
    googleRows = contacts.map((c) => ({
      id: null,
      email: c.email,
      first_name: c.name,
      zip: null,
      updated_at: null,
      source: 'google',
      google_resource_name: c.resourceName,
      google_source_mailbox: c.sourceMailbox,
    }));
  }

  const crmRawCount = crmRows.length;
  const googleRawCount = googleRows.length;

  // Dedup by normalized email across BOTH sources. CRM rows are listed
  // first so a CRM lead always wins over a Google-only contact sharing
  // the same email (richer, authoritative lead data) — a business
  // requirement, not an arbitrary tie-break. Among same-source
  // duplicates, the most-recently-updated wins (unchanged from the
  // original CRM-only behavior).
  const combined = [...crmRows, ...googleRows];
  const byEmail = new Map();
  let combinedWithEmail = 0;
  for (const row of combined) {
    const norm = normalizeEmail(row.email);
    if (!norm) continue;
    combinedWithEmail += 1;
    const existing = byEmail.get(norm);
    if (!existing) {
      byEmail.set(norm, row);
    } else if (row.source === 'crm' && existing.source === 'google') {
      byEmail.set(norm, row);
    } else if (row.source === existing.source && existing.source === 'crm' &&
               row.updated_at && (!existing.updated_at || new Date(row.updated_at) > new Date(existing.updated_at))) {
      byEmail.set(norm, row);
    }
    // otherwise `existing` wins; `row` is a duplicate loser, counted but not individually tracked.
  }
  const uniqueRows = Array.from(byEmail.values());
  const duplicateCount = combinedWithEmail - uniqueRows.length;

  const suppressed = await getSuppressionMap(uniqueRows.map((r) => normalizeEmail(r.email)).filter(Boolean));
  const results = uniqueRows.map((row) => classifyRow(row, row.source, suppressed));

  return {
    results,
    summary: { crmRawCount, googleRawCount, duplicateCount, googleMailboxStatus },
  };
}

function classifyRow(row, source, suppressed) {
  const normEmail = normalizeEmail(row.email);
  let status = 'queued';
  let skipReason = null;
  // December 2026 — found during the holiday-campaign audit: a brand-new
  // synthetic `noemail_xxx@hubspot.local` placeholder (or any other known
  // non-deliverable domain) is syntactically a VALID email address, so
  // isValidEmail() alone never caught it — only emailService's own
  // final-send gate did, meaning a placeholder sat as "queued" in the
  // recipient list (and was genuinely submitted to Gmail) right up until
  // the last moment. Checked here too, at build time, so it is excluded
  // from the list — and from ever reaching Gmail at all — before the
  // campaign is even reviewed, not merely refused at send time.
  const structural = isValidEmail(row.email) ? structuralInvalidReason(row.email) : null;
  if (!isValidEmail(row.email)) {
    status = 'skipped'; skipReason = 'invalid_email';
  } else if (structural) {
    status = 'skipped'; skipReason = structural.reason;
  } else if (suppressed.has(normEmail)) {
    const reason = suppressed.get(normEmail);
    status = 'skipped';
    skipReason = reason === 'hard_bounce' ? 'hard_bounce' : (reason === 'unsubscribe' ? 'unsubscribed' : 'suppressed');
  }
  return {
    leadId: row.id || null,
    email: normEmail || String(row.email || ''),
    firstName: row.first_name || null,
    region: source === 'crm' ? classifyRegionByZip(row.zip) : null,
    source,
    googleResourceName: row.google_resource_name || null,
    googleSourceMailbox: row.google_source_mailbox || null,
    status,
    skipReason,
  };
}

/**
 * Persists the candidate list into email_campaign_recipients, replacing
 * any existing rows for this campaign, and stores the raw per-source/
 * duplicate counts on the campaign itself (recipient_build_summary) since
 * they can't be recovered later from the recipients table alone (only
 * deduped survivors are ever persisted there) — only ever called while
 * the campaign is still a 'draft' (enforced by the caller/route, not
 * here), since rebuilding after approval/scheduling/sending would
 * silently invalidate an already-reviewed list.
 */
async function buildRecipientSnapshot(campaignId, filter) {
  const { results: candidates, summary } = await resolveCandidates(filter);
  await db.query(`DELETE FROM email_campaign_recipients WHERE campaign_id = $1`, [campaignId]);
  for (const c of candidates) {
    await db.query(
      `INSERT INTO email_campaign_recipients
         (campaign_id, lead_id, email, first_name, status, skip_reason, source, google_resource_name, google_source_mailbox)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (campaign_id, lower(email)) DO NOTHING`,
      [campaignId, c.leadId, c.email, c.firstName, c.status, c.skipReason, c.source, c.googleResourceName, c.googleSourceMailbox]
    );
  }
  await db.query(`UPDATE email_campaigns SET recipient_build_summary = $2 WHERE id = $1`, [campaignId, JSON.stringify(summary)]);
  return candidates.length;
}

async function listRecipients(campaignId) {
  const { rows } = await db.query(
    `SELECT * FROM email_campaign_recipients WHERE campaign_id = $1 ORDER BY status, email`,
    [campaignId]
  );
  return rows;
}

/**
 * Returns the full pre-send breakdown the business asked to see: the
 * persisted status buckets (unchanged shape) PLUS the raw per-source and
 * duplicate counts captured at build time (recipient_build_summary) —
 * "CRM contact count / Google contact count / Duplicate count / Excluded
 * count / Final unique eligible recipient count" in one call.
 */
async function getRecipientCounts(campaignId) {
  const { rows } = await db.query(
    `SELECT
       c.recipient_build_summary,
       COUNT(r.id) FILTER (WHERE r.status = 'queued' AND r.excluded_manually = FALSE) AS will_send,
       COUNT(r.id) FILTER (WHERE r.status = 'queued' AND r.excluded_manually = TRUE) AS manually_excluded,
       COUNT(r.id) FILTER (WHERE r.status = 'skipped') AS skipped,
       COUNT(r.id) FILTER (WHERE r.status = 'processing') AS processing,
       COUNT(r.id) FILTER (WHERE r.status = 'sent') AS sent,
       COUNT(r.id) FILTER (WHERE r.status = 'delivered') AS delivered,
       COUNT(r.id) FILTER (WHERE r.status = 'failed') AS failed,
       COUNT(r.id) FILTER (WHERE r.status = 'bounced') AS bounced,
       COUNT(r.id) FILTER (WHERE r.status = 'unsubscribed') AS unsubscribed,
       COUNT(r.id) AS total
     FROM email_campaigns c
     LEFT JOIN email_campaign_recipients r ON r.campaign_id = c.id
     WHERE c.id = $1
     GROUP BY c.id, c.recipient_build_summary`,
    [campaignId]
  );
  const r = rows[0] || {};
  const counts = Object.fromEntries(
    Object.entries(r).filter(([k]) => k !== 'recipient_build_summary').map(([k, v]) => [k, parseInt(v, 10) || 0])
  );
  const summary = r.recipient_build_summary || {};
  counts.crm_count = summary.crmRawCount ?? 0;
  counts.google_count = summary.googleRawCount ?? 0;
  counts.duplicate_count = summary.duplicateCount ?? 0;
  counts.excluded_count = counts.skipped + counts.manually_excluded;
  counts.final_count = counts.will_send;
  counts.google_mailbox_status = summary.googleMailboxStatus || [];
  return counts;
}

async function setManualExclusion(campaignId, recipientId, excluded, excludedBy) {
  const { rows } = await db.query(
    `UPDATE email_campaign_recipients
       SET excluded_manually = $3, excluded_by = CASE WHEN $3 THEN $4 ELSE NULL END,
           excluded_at = CASE WHEN $3 THEN NOW() ELSE NULL END
       WHERE id = $2 AND campaign_id = $1 RETURNING *`,
    [campaignId, recipientId, !!excluded, excludedBy]
  );
  return rows[0] || null;
}

module.exports = {
  normalizeEmail,
  resolveCandidates,
  buildRecipientSnapshot,
  listRecipients,
  getRecipientCounts,
  setManualExclusion,
  getSuppressionMap,
};
