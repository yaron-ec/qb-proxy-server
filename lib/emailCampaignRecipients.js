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
 */
'use strict';

const db = require('../db/client');
const { classifyRegionByZip } = require('./emailCampaignRegion');
const { isValidEmail } = require('./estimateFollowupEligibility');

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

/** Builds the base SQL + params selecting candidate leads for a filter — shared by preview and build. */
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
    // scope === 'all_leads' (or unset): no status restriction.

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
 * Applies the region filter (computed in JS, since it's not a stored
 * column) and returns the deduplicated, eligibility-classified candidate
 * list WITHOUT writing anything — used for the pre-send preview
 * ("display the complete recipient list and exact count before sending")
 * and for the actual build (buildRecipientSnapshot) which persists the
 * same result.
 */
async function resolveCandidates(filter) {
  const { sql, params } = buildCandidateQuery(filter);
  if (!sql) return [];
  const { rows } = await db.query(sql, params);

  const f = filter || {};
  const regionFilter = f.mode !== 'individual' && Array.isArray(f.regions) && f.regions.length ? new Set(f.regions) : null;

  const filtered = regionFilter
    ? rows.filter((r) => regionFilter.has(classifyRegionByZip(r.zip)))
    : rows;

  // Dedup by normalized email — a lead is the single row per unique email;
  // among duplicates, keep the most recently updated one as the "winner"
  // (sent to), the rest recorded as skipped/duplicate_email for transparency.
  const byEmail = new Map();
  for (const row of filtered) {
    const norm = normalizeEmail(row.email);
    if (!norm) continue; // handled separately below as invalid_email
    const existing = byEmail.get(norm);
    if (!existing || new Date(row.updated_at) > new Date(existing.updated_at)) {
      if (existing) existing.isDuplicateLoser = true;
      byEmail.set(norm, row);
    } else {
      row.isDuplicateLoser = true;
    }
  }

  const suppressed = await getSuppressionMap(filtered.map((r) => normalizeEmail(r.email)).filter(Boolean));

  const results = [];
  for (const row of filtered) {
    const normEmail = normalizeEmail(row.email);
    let status = 'queued';
    let skipReason = null;
    if (!isValidEmail(row.email)) {
      status = 'skipped'; skipReason = 'invalid_email';
    } else if (row.isDuplicateLoser) {
      status = 'skipped'; skipReason = 'duplicate_email';
    } else if (suppressed.has(normEmail)) {
      const reason = suppressed.get(normEmail);
      status = 'skipped';
      skipReason = reason === 'hard_bounce' ? 'hard_bounce' : (reason === 'unsubscribe' ? 'unsubscribed' : 'suppressed');
    }
    results.push({
      leadId: row.id,
      email: normEmail || String(row.email || ''),
      firstName: row.first_name || null,
      region: classifyRegionByZip(row.zip),
      status,
      skipReason,
    });
  }
  return results;
}

async function getSuppressionMap(emails) {
  const map = new Map();
  const unique = [...new Set(emails)];
  if (!unique.length) return map;
  const { rows } = await db.query(
    `SELECT lower(email) AS email, reason FROM email_campaign_suppressions WHERE lower(email) = ANY($1::text[])`,
    [unique]
  );
  for (const r of rows) map.set(r.email, r.reason);
  return map;
}

/**
 * Persists the candidate list into email_campaign_recipients, replacing
 * any existing rows for this campaign — only ever called while the
 * campaign is still a 'draft' (enforced by the caller/route, not here),
 * since rebuilding after approval/scheduling/sending would silently
 * invalidate an already-reviewed list.
 */
async function buildRecipientSnapshot(campaignId, filter) {
  const candidates = await resolveCandidates(filter);
  await db.query(`DELETE FROM email_campaign_recipients WHERE campaign_id = $1`, [campaignId]);
  for (const c of candidates) {
    await db.query(
      `INSERT INTO email_campaign_recipients (campaign_id, lead_id, email, first_name, status, skip_reason)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (campaign_id, lead_id) DO NOTHING`,
      [campaignId, c.leadId, c.email, c.firstName, c.status, c.skipReason]
    );
  }
  return candidates.length;
}

async function listRecipients(campaignId) {
  const { rows } = await db.query(
    `SELECT * FROM email_campaign_recipients WHERE campaign_id = $1 ORDER BY status, email`,
    [campaignId]
  );
  return rows;
}

async function getRecipientCounts(campaignId) {
  const { rows } = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'queued' AND excluded_manually = FALSE) AS will_send,
       COUNT(*) FILTER (WHERE status = 'queued' AND excluded_manually = TRUE) AS manually_excluded,
       COUNT(*) FILTER (WHERE status = 'skipped') AS skipped,
       COUNT(*) FILTER (WHERE status = 'processing') AS processing,
       COUNT(*) FILTER (WHERE status = 'sent') AS sent,
       COUNT(*) FILTER (WHERE status = 'delivered') AS delivered,
       COUNT(*) FILTER (WHERE status = 'failed') AS failed,
       COUNT(*) FILTER (WHERE status = 'bounced') AS bounced,
       COUNT(*) FILTER (WHERE status = 'unsubscribed') AS unsubscribed,
       COUNT(*) AS total
     FROM email_campaign_recipients WHERE campaign_id = $1`,
    [campaignId]
  );
  const r = rows[0] || {};
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, parseInt(v, 10) || 0]));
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
