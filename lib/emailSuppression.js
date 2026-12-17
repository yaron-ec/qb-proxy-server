/* eslint-disable no-undef */
/**
 * emailSuppression.js — the ONE universal, cross-feature hard-bounce
 * suppression gate.
 *
 * Checked directly inside lib/emailService.js#send() (the single canonical
 * Gmail-send path every email in this codebase already goes through), so
 * marketing campaigns, estimate follow-ups, appointment/phone/task
 * reminders, the Sold welcome email, and any future feature are ALL
 * protected automatically — no per-feature wiring, and no way for a new
 * send path to accidentally bypass it.
 *
 * Deliberately separate from email_campaign_suppressions (campaign
 * unsubscribe preference) and estimate_followup_suppressions (estimate
 * follow-up unsubscribe preference) — those are per-feature PREFERENCES; a
 * hard bounce recorded here means the address is permanently undeliverable
 * and nothing should ever be sent to it, for any reason. See
 * db/migrations/2026-99-email-hard-bounce-suppression.sql for the schema
 * and the full incident history.
 *
 * A TEMPORARY delivery problem (mailbox congestion, a greylisting delay,
 * "Gmail will retry") must NEVER be passed to recordHardBounce — only a
 * genuine permanent SMTP failure (5xx "address not found" / domain does
 * not exist / mailbox does not exist) qualifies. Callers are responsible
 * for that classification (see classifyBounceReason below for the one
 * shared heuristic used by the backfill script and any future
 * bounce-webhook integration).
 */
'use strict';

const db = require('../db/client');

function normalizeEmail(email) {
  return (email || '').trim().toLowerCase();
}

/**
 * Domains that are structurally never deliverable — a known, synthetic
 * CRM-import placeholder, never a real customer address. `hubspot.local`
 * is the one confirmed in production (147 leads carrying a
 * `noemail_<digits>@hubspot.local` placeholder from an old Base44/HubSpot
 * import that needed a non-null value for a required email column — `.local`
 * is an RFC 6762 reserved TLD with no public DNS resolution, so any send
 * attempt is GUARANTEED to bounce, not merely likely to). This check runs
 * BEFORE any send is attempted — it does not wait for a real bounce the
 * way recordHardBounce does, because waiting would mean re-discovering the
 * same guaranteed failure on every single tick (confirmed live: the
 * reminder engine was observed re-sending, and re-bouncing, to the same
 * @hubspot.local address every reminder window for the same appointment).
 * Kept as a short, explicit, extensible list — never a broad heuristic
 * that could reject a real customer's own domain.
 */
const KNOWN_INVALID_DOMAINS = new Set(['hubspot.local']);

function emailDomain(email) {
  const norm = normalizeEmail(email);
  const at = norm.lastIndexOf('@');
  return at === -1 ? '' : norm.slice(at + 1);
}

/** Pure check — true for an address on a KNOWN_INVALID_DOMAINS domain. */
function isKnownInvalidDomain(email) {
  return KNOWN_INVALID_DOMAINS.has(emailDomain(email));
}

/**
 * Pure classifier: given a raw bounce message/snippet, decide whether it
 * describes a genuine PERMANENT failure (hard bounce — suppress) or a
 * TEMPORARY one (never suppress). Shared by the backfill script and any
 * future automated bounce-handling so the two can never silently diverge
 * on what counts as "invalid."
 *
 * Permanent (hard bounce): "address not found", "domain ... couldn't be
 * found" / "domain does not exist", "no such user", "mailbox does not
 * exist", "user unknown", a bare 550/551/553 SMTP code.
 * Temporary (never suppress): "will retry", "temporary problem",
 * "inbox is full" / "inbox full" (552 — a real, but non-permanent,
 * condition: the mailbox exists and could accept mail again later),
 * "greylist", a bare 4xx SMTP code.
 */
function classifyBounceReason(rawMessage) {
  const msg = String(rawMessage || '').toLowerCase();
  if (!msg) return { permanent: false, reason: null };

  const temporarySignals = [
    'will retry', 'temporary problem', 'temporarily', 'inbox is full',
    'inbox full', 'greylist', 'getting too much mail',
  ];
  if (temporarySignals.some((s) => msg.includes(s))) {
    return { permanent: false, reason: 'temporary_delivery_issue' };
  }
  // A bare 4xx SMTP status code (not preceded by 5) is also always temporary.
  const smtpCode = msg.match(/\b([245])\d{2}\b/);
  if (smtpCode && smtpCode[1] === '4') {
    return { permanent: false, reason: 'temporary_delivery_issue' };
  }

  const permanentSignals = [
    ['address not found', 'address_not_found'],
    ["domain", 'domain_not_found'],
    ['no such user', 'no_such_user'],
    ['mailbox does not exist', 'mailbox_does_not_exist'],
    ['user unknown', 'user_unknown'],
    ['unable to receive mail', 'address_not_found'],
  ];
  for (const [signal, reason] of permanentSignals) {
    if (msg.includes(signal)) return { permanent: true, reason };
  }
  if (smtpCode && smtpCode[1] === '5') {
    return { permanent: true, reason: 'permanent_smtp_failure' };
  }
  return { permanent: false, reason: null };
}

/**
 * Returns the active suppression row for this email, or null if the
 * address is not currently suppressed (never been recorded, or was
 * recorded and later resolved by an administrator).
 */
async function getSuppressionRecord(email) {
  const norm = normalizeEmail(email);
  if (!norm) return null;
  const { rows } = await db.query(
    `SELECT * FROM email_hard_bounces WHERE lower(email) = $1 AND status = 'active'`,
    [norm]
  );
  return rows[0] || null;
}

/**
 * Boolean check for the emailService.send() gate. A known-invalid-domain
 * address is blocked INSTANTLY (no DB round-trip on the hot path) — and,
 * best-effort and non-blocking, this also opportunistically records it as
 * a hard bounce the FIRST time it's ever encountered (via
 * ensureKnownInvalidDomainRecorded below), so it gets the exact same
 * lead-banner/cancelled-campaign-sends/stopped-sequences treatment as a
 * real bounce — never a silently-blocked-but-invisible address. A
 * recording failure here never changes the suppression decision itself,
 * which is already `true` from the domain check alone.
 */
async function isSuppressed(email) {
  if (isKnownInvalidDomain(email)) {
    ensureKnownInvalidDomainRecorded(email).catch((e) => {
      console.warn('[emailSuppression] ensureKnownInvalidDomainRecorded failed (non-fatal):', e.message);
    });
    return true;
  }
  const row = await getSuppressionRecord(email);
  return !!row;
}

/**
 * Best-effort: if this known-invalid-domain address isn't already an
 * active suppression record, record it now (reason:
 * 'synthetic_placeholder_domain') so it shows up identically to a real
 * hard bounce on the lead's profile and in the admin list. Idempotent —
 * safe to call on every send attempt.
 */
async function ensureKnownInvalidDomainRecorded(email) {
  const existing = await getSuppressionRecord(email);
  if (existing) return existing;
  return recordHardBounce({
    email,
    reason: 'synthetic_placeholder_domain',
    bounceDetail: `Domain "${emailDomain(email)}" is a known synthetic CRM-import placeholder, never a real deliverable domain.`,
    source: 'known_invalid_domain',
  });
}

/**
 * Records a confirmed hard bounce and propagates the block everywhere:
 *   - upserts the one, universal email_hard_bounces row (active)
 *   - flags every matching lead (by normalized email) with email_invalid
 *     + writes an activity note on each, for the "clear warning on the
 *     lead profile" requirement
 *   - cancels any still-queued email-campaign-recipient rows for this
 *     address, across EVERY campaign (not just the one that triggered
 *     detection) — "cancel any pending or scheduled emails"
 *   - stops any still-active/paused estimate-followup sequence for this
 *     address (cancels its pending steps) — same requirement
 *
 * Idempotent: re-detecting an already-active bounce updates detail/source
 * in place rather than creating a duplicate row or re-cancelling rows that
 * are already terminal.
 */
async function recordHardBounce({ email, reason, bounceDetail, source, leadId }) {
  const norm = normalizeEmail(email);
  if (!norm) throw new Error('recordHardBounce: email is required');

  const { rows } = await db.query(
    `INSERT INTO email_hard_bounces (email, status, reason, bounce_detail, source, lead_id)
     VALUES ($1, 'active', $2, $3, $4, $5)
     ON CONFLICT (lower(email)) DO UPDATE SET
       status = 'active', reason = EXCLUDED.reason, bounce_detail = EXCLUDED.bounce_detail,
       source = EXCLUDED.source, lead_id = COALESCE(EXCLUDED.lead_id, email_hard_bounces.lead_id),
       detected_at = NOW(), resolved_at = NULL, resolved_by = NULL, resolved_note = NULL,
       updated_at = NOW()
     RETURNING *`,
    [norm, reason || 'hard_bounce', (bounceDetail || '').slice(0, 1000) || null, source || null, leadId || null]
  );
  const record = rows[0];

  // Flag every matching lead (a bounced address may appear on more than one record).
  const { rows: leadRows } = await db.query(
    `UPDATE leads SET email_invalid = true, email_invalid_reason = $2, email_invalid_detail = $3, email_invalid_at = NOW()
     WHERE lower(email) = $1 RETURNING id`,
    [norm, reason || 'hard_bounce', (bounceDetail || '').slice(0, 500) || null]
  );
  for (const lr of leadRows) {
    try {
      await db.query(
        `INSERT INTO activities (lead_id, type, content, author, source, created_at)
         VALUES ($1, 'note', $2, 'system', 'manual', NOW())`,
        [lr.id, `Email marked Invalid / Hard Bounce — automated emails to this address are suppressed until an administrator corrects and validates it. (${reason || 'hard_bounce'})`]
      );
    } catch (e) {
      console.warn('[emailSuppression] activity log failed (non-fatal):', e.message);
    }
  }

  // Cancel any still-queued campaign sends to this address, across every campaign.
  await db.query(
    `UPDATE email_campaign_recipients SET status = 'bounced', skip_reason = 'hard_bounce', updated_at = NOW()
     WHERE lower(email) = $1 AND status IN ('queued', 'processing')`,
    [norm]
  );

  // Stop any live estimate-followup sequence for this address.
  const { rows: seqRows } = await db.query(
    `SELECT id FROM estimate_followup_sequences WHERE lower(recipient_email) = $1 AND status IN ('active', 'paused')`,
    [norm]
  );
  if (seqRows.length) {
    const estimateFollowupEngine = require('./estimateFollowupEngine');
    for (const seq of seqRows) {
      await estimateFollowupEngine.stopSequence({ sequenceId: seq.id, reason: 'email_invalid_hard_bounce', stoppedBy: 'system:email_suppression' });
    }
  }

  return record;
}

/**
 * Administrator action: clears an active suppression (the address was
 * corrected and the administrator has validated it). Does NOT send
 * anything or re-enroll anything automatically — it only lifts the block,
 * so future, genuinely new sends can go through again.
 */
async function resolveSuppression({ email, resolvedBy, note }) {
  const norm = normalizeEmail(email);
  if (!norm) throw new Error('resolveSuppression: email is required');
  if (!resolvedBy) throw new Error('resolveSuppression: resolvedBy is required');

  const { rows } = await db.query(
    `UPDATE email_hard_bounces SET status = 'resolved', resolved_at = NOW(), resolved_by = $2, resolved_note = $3, updated_at = NOW()
     WHERE lower(email) = $1 AND status = 'active' RETURNING *`,
    [norm, resolvedBy, (note || '').slice(0, 1000) || null]
  );
  if (!rows.length) return null; // not currently suppressed — safe no-op

  const { rows: leadRows } = await db.query(
    `UPDATE leads SET email_invalid = false, email_invalid_reason = NULL, email_invalid_detail = NULL
     WHERE lower(email) = $1 AND email_invalid = true RETURNING id`,
    [norm]
  );
  for (const lr of leadRows) {
    try {
      await db.query(
        `INSERT INTO activities (lead_id, type, content, author, source, created_at)
         VALUES ($1, 'note', $2, 'system', 'manual', NOW())`,
        [lr.id, `Email delivery resumed by ${resolvedBy} — address corrected and validated.${note ? ' Note: ' + note.slice(0, 300) : ''}`]
      );
    } catch (e) {
      console.warn('[emailSuppression] activity log failed (non-fatal):', e.message);
    }
  }

  return rows[0];
}

async function listSuppressions({ status = 'active', limit = 500 } = {}) {
  const { rows } = await db.query(
    `SELECT b.*, l.first_name, l.last_name, l.id AS matched_lead_id
     FROM email_hard_bounces b
     LEFT JOIN leads l ON lower(l.email) = lower(b.email)
     WHERE b.status = $1
     ORDER BY b.detected_at DESC
     LIMIT $2`,
    [status, limit]
  );
  return rows;
}

module.exports = {
  normalizeEmail,
  classifyBounceReason,
  emailDomain,
  isKnownInvalidDomain,
  KNOWN_INVALID_DOMAINS,
  getSuppressionRecord,
  isSuppressed,
  ensureKnownInvalidDomainRecorded,
  recordHardBounce,
  resolveSuppression,
  listSuppressions,
};
