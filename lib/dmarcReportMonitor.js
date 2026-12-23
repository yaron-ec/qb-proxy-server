/* eslint-disable no-undef */
/**
 * dmarcReportMonitor — company-wide email-authentication evidence via
 * DMARC aggregate reports.
 *
 * _dmarc.ecconstructiongroup.com already publishes
 * "v=DMARC1; p=none; rua=mailto:yaron@ecconstructiongroup.com" (confirmed
 * live via DNS, December 2026). That `rua=` tag means every major
 * receiving mail provider (Gmail, Yahoo, Microsoft, etc.) ALREADY emails a
 * daily/periodic XML aggregate report to that one mailbox, summarizing —
 * for EVERY message anywhere on the internet that claimed to be
 * "From: ...@ecconstructiongroup.com", regardless of which account or
 * system actually sent it — whether SPF/DKIM passed and which source IP
 * sent it. This is genuine, free, zero-setup, truly company-wide
 * deliverability/spoofing evidence (it covers Google Workspace sending
 * from any staff mailbox, this CRM's own Gmail-API sends, and any
 * third-party service that ever sends mail claiming our domain) that was
 * arriving unread before this module existed.
 *
 * Mirrors lib/emailBounceDetection.js's already-production-proven
 * checkpointed users.history.list pattern (same gmail.readonly scope,
 * already granted — no new OAuth scope needed) with the same
 * deliberately-no-labelId-filter scan (report emails are not guaranteed
 * to stay in INBOX any more than bounce notifications were).
 *
 * Decompression is dependency-free: Node's built-in zlib handles the
 * common Google-sender .zip (a single Deflate-compressed entry, read via
 * a minimal End-Of-Central-Directory-based ZIP reader below) and the
 * .xml.gz shape some other providers use (zlib.gunzipSync). A report
 * whose attachment cannot be decompressed/parsed is recorded in
 * dmarc_report_unparsed for manual review — never silently dropped, never
 * guessed.
 *
 * This module NEVER sends anything and NEVER modifies DNS or any SPF/
 * DKIM/DMARC configuration — it only reads already-arriving reports and
 * surfaces them. A genuine authentication-failure pattern (a source IP
 * failing BOTH SPF and DKIM for our domain, repeatedly) is reported to
 * staff and in System Health for a human to investigate — never
 * auto-remediated, since "add this IP to SPF" or "tighten the DMARC
 * policy" are real, consequential DNS decisions this codebase has no
 * authority to make on its own.
 */
'use strict';

const zlib = require('zlib');
const db = require('../db/client');
const gmail = require('./gmailSender');
const { MAILBOX } = require('./estimateFollowupReplyDetection');

const STALE_AFTER_MS = 36 * 60 * 60 * 1000; // reports arrive roughly daily per sender; 36h gives slack
const DEGRADED_AFTER_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const FAILURE_THRESHOLD_DEGRADED = 2;
const FAILURE_THRESHOLD_UNHEALTHY = 5;
const MAX_HISTORY_PAGES = 5; // bounded, mirrors emailBounceDetection.js's own convention

// A genuine double-authentication-failure (both SPF and DKIM failed for
// our domain) from the SAME source IP, seen this many times or more
// across all ingested records, triggers one staff alert per IP per day —
// never per-record (a single transient failure is not alert-worthy; a
// sustained pattern is).
const DOUBLE_FAIL_ALERT_THRESHOLD = 5;

function dmarcMonitoringEnabled() {
  return process.env.DMARC_REPORT_MONITORING_DISABLED !== 'true';
}

function headerValue(payload, name) {
  const headers = (payload && payload.headers) || [];
  const found = headers.find((h) => h.name && h.name.toLowerCase() === name.toLowerCase());
  return found ? found.value : '';
}

function looksLikeDmarcReport({ from, subject }) {
  const s = String(subject || '').toLowerCase();
  const f = String(from || '').toLowerCase();
  if (s.includes('report domain:') && s.includes('ecconstructiongroup.com')) return true;
  if (f.includes('dmarc') && (s.includes('dmarc') || s.includes('report domain'))) return true;
  return false;
}

async function gmailFetch(token, path, { query: q } = {}) {
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
  if (q) for (const [k, v] of Object.entries(q)) {
    if (Array.isArray(v)) { for (const item of v) url.searchParams.append(k, item); }
    else url.searchParams.set(k, v);
  }
  const res = await fetch(url.toString(), { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (!res.ok) {
    let detail = '';
    try { detail = await res.text(); } catch { /* best-effort */ }
    if (res.status === 401) throw new gmail.GmailCredentialsError(`Gmail read 401: ${String(detail).slice(0, 200)}`);
    const err = new Error(`Gmail read ${res.status}: ${String(detail).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  try { return await res.json(); } catch { return {}; }
}

/**
 * Walks a message's MIME part tree for the first attachment part whose
 * filename ends .zip/.gz/.xml — returns {filename, attachmentId, mimeType}
 * or null if no such part exists.
 */
function findReportAttachmentPart(payload) {
  const stack = [payload];
  while (stack.length) {
    const part = stack.pop();
    if (!part) continue;
    const filename = part.filename || '';
    if (filename && /\.(zip|gz|xml)$/i.test(filename) && part.body && part.body.attachmentId) {
      return { filename, attachmentId: part.body.attachmentId, mimeType: part.mimeType };
    }
    if (Array.isArray(part.parts)) for (const p of part.parts) stack.push(p);
  }
  return null;
}

/**
 * Minimal, dependency-free single/multi-entry ZIP reader using the End Of
 * Central Directory record (more robust than reading only local file
 * headers, which can omit sizes when a data descriptor is used instead).
 * Returns the DECOMPRESSED bytes of the FIRST entry found (a DMARC report
 * ZIP always contains exactly one XML file) — throws a descriptive error
 * on anything that doesn't look like a well-formed single/multi-entry
 * ZIP with a Stored (0) or Deflated (8) first entry, rather than ever
 * guessing at malformed input.
 */
function extractFirstZipEntry(buf) {
  // Find End Of Central Directory signature (0x06054b50), scanning from
  // the end — the EOCD comment field is variable-length so this is the
  // standard, correct way to locate it.
  const EOCD_SIG = 0x06054b50;
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocdOffset = i; break; }
  }
  if (eocdOffset === -1) throw new Error('not a valid ZIP (no End Of Central Directory record found)');

  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  const CENTRAL_SIG = 0x02014b50;
  if (buf.readUInt32LE(centralDirOffset) !== CENTRAL_SIG) {
    throw new Error('not a valid ZIP (central directory signature mismatch)');
  }

  const compressionMethod = buf.readUInt16LE(centralDirOffset + 10);
  const compressedSize = buf.readUInt32LE(centralDirOffset + 20);
  const fileNameLen = buf.readUInt16LE(centralDirOffset + 28);
  const localHeaderOffset = buf.readUInt32LE(centralDirOffset + 42);

  const LOCAL_SIG = 0x04034b50;
  if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_SIG) {
    throw new Error('not a valid ZIP (local file header signature mismatch)');
  }
  const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
  const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
  const compressedData = buf.subarray(dataStart, dataStart + compressedSize);

  if (compressionMethod === 0) return compressedData; // stored, no compression
  if (compressionMethod === 8) return zlib.inflateRawSync(compressedData); // deflate
  throw new Error(`unsupported ZIP compression method ${compressionMethod}`);
}

function decompressReportAttachment(buf, filename) {
  if (/\.zip$/i.test(filename)) return extractFirstZipEntry(buf).toString('utf8');
  if (/\.gz$/i.test(filename)) return zlib.gunzipSync(buf).toString('utf8');
  return buf.toString('utf8'); // bare .xml
}

function extractTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i'));
  return m ? m[1].trim() : null;
}

function parseEpochSeconds(s) {
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return new Date(n * 1000).toISOString();
}

/**
 * Pure: parses a DMARC aggregate XML document (RFC 7489 §7.2 schema) into
 * {reportOrg, reportId, dateRangeBegin, dateRangeEnd, records: [...]}.
 * Uses targeted regexes over the well-known, narrow DMARC schema rather
 * than a general XML parser (no XML-parsing dependency is available in
 * this backend) — safe for this specific, standardized document shape.
 * Never throws on a record it can't fully parse — skips that one
 * <record> block and continues, since one malformed block should never
 * discard an otherwise-valid report.
 */
function parseDmarcAggregateXml(xml) {
  const metaBlock = (xml.match(/<report_metadata>([\s\S]*?)<\/report_metadata>/i) || [])[1] || '';
  const reportOrg = extractTag(metaBlock, 'org_name');
  const reportId = extractTag(metaBlock, 'report_id');
  const dateRangeBlock = (metaBlock.match(/<date_range>([\s\S]*?)<\/date_range>/i) || [])[1] || '';
  const dateRangeBegin = parseEpochSeconds(extractTag(dateRangeBlock, 'begin'));
  const dateRangeEnd = parseEpochSeconds(extractTag(dateRangeBlock, 'end'));

  const records = [];
  const recordBlocks = xml.match(/<record>[\s\S]*?<\/record>/gi) || [];
  for (const block of recordBlocks) {
    try {
      const rowBlock = (block.match(/<row>([\s\S]*?)<\/row>/i) || [])[1] || '';
      const sourceIp = extractTag(rowBlock, 'source_ip');
      const count = Number(extractTag(rowBlock, 'count')) || 0;
      const policyBlock = (rowBlock.match(/<policy_evaluated>([\s\S]*?)<\/policy_evaluated>/i) || [])[1] || '';
      const disposition = extractTag(policyBlock, 'disposition');
      const dkimResult = extractTag(policyBlock, 'dkim');
      const spfResult = extractTag(policyBlock, 'spf');
      const idBlock = (block.match(/<identifiers>([\s\S]*?)<\/identifiers>/i) || [])[1] || '';
      const headerFrom = extractTag(idBlock, 'header_from');
      if (!sourceIp) continue; // no usable row — skip, never guess
      records.push({ sourceIp, count, disposition, dkimResult, spfResult, headerFrom });
    } catch { /* skip this one malformed record block, keep the rest */ }
  }
  return { reportOrg, reportId, dateRangeBegin, dateRangeEnd, records };
}

async function getCheckpointRow() {
  const { rows } = await db.query(`SELECT * FROM dmarc_report_gmail_checkpoint WHERE mailbox = $1`, [MAILBOX]);
  return rows[0] || null;
}

async function ensureCheckpointRow() {
  const existing = await getCheckpointRow();
  if (existing) return existing;
  await db.query(
    `INSERT INTO dmarc_report_gmail_checkpoint (mailbox, status) VALUES ($1, 'unhealthy') ON CONFLICT (mailbox) DO NOTHING`,
    [MAILBOX]
  );
  return getCheckpointRow();
}

function computeStatus(row) {
  if (!row || !row.last_success_at) return 'unhealthy';
  const ageMs = Date.now() - new Date(row.last_success_at).getTime();
  const failures = row.consecutive_failures || 0;
  if (ageMs > DEGRADED_AFTER_MS || failures >= FAILURE_THRESHOLD_UNHEALTHY) return 'unhealthy';
  if (ageMs > STALE_AFTER_MS || failures >= FAILURE_THRESHOLD_DEGRADED) return 'degraded';
  return 'healthy';
}

async function recordFailure(errMsg) {
  try {
    await db.query(
      `UPDATE dmarc_report_gmail_checkpoint
         SET consecutive_failures = consecutive_failures + 1,
             status = CASE WHEN consecutive_failures + 1 >= $2 THEN 'unhealthy'
                           WHEN consecutive_failures + 1 >= $3 THEN 'degraded'
                           ELSE status END,
             last_checked_at = NOW(), last_error = $4
       WHERE mailbox = $1`,
      [MAILBOX, FAILURE_THRESHOLD_UNHEALTHY, FAILURE_THRESHOLD_DEGRADED, String(errMsg).slice(0, 500)]
    );
  } catch (e) { console.warn('[dmarc-report-monitor] failed to record poll failure:', e.message); }
}

async function recordUnparsed({ messageId, subject, reason, receivedAt }) {
  try {
    const receivedIso = receivedAt && !Number.isNaN(new Date(receivedAt).getTime()) ? new Date(receivedAt).toISOString() : null;
    await db.query(
      `INSERT INTO dmarc_report_unparsed (gmail_message_id, subject, reason, received_at)
       VALUES ($1,$2,$3,$4) ON CONFLICT (gmail_message_id) DO NOTHING`,
      [messageId, subject || null, (reason || '').slice(0, 500), receivedIso]
    );
  } catch (e) { console.warn('[dmarc-report-monitor] failed to record unparsed report:', e.message); }
}

async function bootstrapHistoryId(token) {
  const profile = await gmailFetch(token, 'profile');
  return profile.historyId;
}

/**
 * Checks for a sustained double-authentication-failure pattern (SPF fail
 * AND DKIM fail, same source IP, >= DOUBLE_FAIL_ALERT_THRESHOLD total
 * message count across all ingested records) and alerts staff at most
 * once per IP per calendar day. Never auto-remediates — purely
 * informational, since adding an IP to SPF or tightening DMARC policy
 * are real DNS decisions only a human should make.
 */
async function checkAndAlertDoubleFailures() {
  try {
    const { rows } = await db.query(
      `SELECT source_ip, SUM(message_count)::int AS total_count, MAX(header_from) AS header_from
         FROM dmarc_aggregate_records
        WHERE dkim_result = 'fail' AND spf_result = 'fail'
          AND received_at > NOW() - INTERVAL '30 days'
        GROUP BY source_ip
       HAVING SUM(message_count) >= $1
        ORDER BY total_count DESC`,
      [DOUBLE_FAIL_ALERT_THRESHOLD]
    );
    if (!rows.length) return { alerted: 0 };

    const notificationPreferences = require('./notificationPreferences');
    const notificationRecipients = require('./notificationRecipients');
    const emailService = require('./emailService');

    const staff = await notificationRecipients.getAllStaffRecipients();
    const recipients = await notificationPreferences.filterRecipientsForCategory(
      staff,
      notificationPreferences.CATEGORIES.SYSTEM_FAILURE
    );
    if (!recipients.length) return { alerted: 0, reason: 'no_recipients' };

    let alerted = 0;
    const dayKey = new Date().toISOString().slice(0, 10);
    for (const row of rows) {
      const subject = `[EC CRM] DMARC: repeated authentication failure from ${row.source_ip}`;
      const htmlBody = `
        <p><strong>DMARC aggregate reports show a sustained email-authentication failure</strong>
        for messages claiming to be from <code>${row.header_from || 'ecconstructiongroup.com'}</code>.</p>
        <table>
          <tr><td style="padding:2px 8px;font-weight:bold;">Source IP</td><td style="padding:2px 8px;">${row.source_ip}</td></tr>
          <tr><td style="padding:2px 8px;font-weight:bold;">Messages (last 30 days)</td><td style="padding:2px 8px;">${row.total_count}</td></tr>
          <tr><td style="padding:2px 8px;font-weight:bold;">SPF</td><td style="padding:2px 8px;">fail</td></tr>
          <tr><td style="padding:2px 8px;font-weight:bold;">DKIM</td><td style="padding:2px 8px;">fail</td></tr>
        </table>
        <p>This means mail from this IP claiming our domain fails BOTH checks — it is either a
        legitimate sending service that still needs to be added to our SPF record, or a genuine
        spoofing attempt. This requires a human decision (no DNS record was changed
        automatically) — review in System Health's DMARC Monitoring card.</p>
      `;
      try {
        await emailService.send({
          to: recipients,
          subject,
          htmlBody,
          idempotencyKey: `dmarc-double-fail:${row.source_ip}:${dayKey}`,
        });
        alerted++;
      } catch (e) {
        console.warn('[dmarc-report-monitor] alert send failed (non-fatal):', e.message);
      }
    }
    return { alerted };
  } catch (e) {
    console.warn('[dmarc-report-monitor] checkAndAlertDoubleFailures failed (non-fatal):', e.message);
    return { alerted: 0, error: e.message };
  }
}

async function processCandidateMessage(token, messageId, results) {
  const msg = await gmailFetch(token, `messages/${messageId}`, { query: { format: 'full' } });
  const payload = msg.payload || {};
  const from = headerValue(payload, 'From');
  const subject = headerValue(payload, 'Subject') || '(no subject)';
  const dateHeader = headerValue(payload, 'Date');

  if (!looksLikeDmarcReport({ from, subject })) {
    results.ignoredNotAReport++;
    return;
  }

  const attachmentPart = findReportAttachmentPart(payload);
  if (!attachmentPart) {
    await recordUnparsed({ messageId, subject, reason: 'no_attachment_found', receivedAt: dateHeader });
    results.unparsed++;
    return;
  }

  let xml;
  try {
    const attachment = await gmailFetch(token, `messages/${messageId}/attachments/${attachmentPart.attachmentId}`);
    const buf = Buffer.from(attachment.data || '', 'base64url');
    xml = decompressReportAttachment(buf, attachmentPart.filename);
  } catch (e) {
    await recordUnparsed({ messageId, subject, reason: `decompress_failed: ${e.message}`, receivedAt: dateHeader });
    results.unparsed++;
    return;
  }

  let parsed;
  try {
    parsed = parseDmarcAggregateXml(xml);
  } catch (e) {
    await recordUnparsed({ messageId, subject, reason: `xml_parse_failed: ${e.message}`, receivedAt: dateHeader });
    results.unparsed++;
    return;
  }

  if (!parsed.records.length) {
    await recordUnparsed({ messageId, subject, reason: 'no_records_parsed', receivedAt: dateHeader });
    results.unparsed++;
    return;
  }

  for (const rec of parsed.records) {
    try {
      await db.query(
        `INSERT INTO dmarc_aggregate_records
           (gmail_message_id, report_org, report_id, date_range_begin, date_range_end,
            source_ip, message_count, disposition, dkim_result, spf_result, header_from)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (report_id, source_ip, header_from, dkim_result, spf_result) DO NOTHING`,
        [messageId, parsed.reportOrg, parsed.reportId, parsed.dateRangeBegin, parsed.dateRangeEnd,
          rec.sourceIp, rec.count, rec.disposition, rec.dkimResult, rec.spfResult, rec.headerFrom]
      );
      results.recordsProcessed++;
    } catch (e) {
      console.warn('[dmarc-report-monitor] record insert failed (best-effort):', e.message);
    }
  }
  results.reportsProcessed++;
}

/** Per-tick entry point (reminderWorker.js). Never throws. */
async function pollForDmarcReports({ triggeredBy = 'cron' } = {}) {
  if (!dmarcMonitoringEnabled()) {
    return { ok: true, skipped: true, reason: 'disabled', triggeredBy };
  }
  const checkpoint = await ensureCheckpointRow();
  try {
    const token = await gmail.refreshAccessToken();

    if (!checkpoint.history_id) {
      const historyId = await bootstrapHistoryId(token);
      await db.query(
        `UPDATE dmarc_report_gmail_checkpoint SET history_id=$2, status='healthy', consecutive_failures=0, last_checked_at=NOW(), last_success_at=NOW(), last_error=NULL WHERE mailbox=$1`,
        [MAILBOX, historyId]
      );
      return { ok: true, bootstrapped: true, historyId, triggeredBy };
    }

    const messageIds = new Set();
    let pageToken;
    let pages = 0;
    let newHistoryId = checkpoint.history_id;
    let historyGone = false;
    do {
      let page;
      try {
        page = await gmailFetch(token, 'history', {
          query: { startHistoryId: newHistoryId, historyTypes: 'messageAdded', ...(pageToken ? { pageToken } : {}) },
        });
      } catch (e) {
        if (e.status === 404) { historyGone = true; break; }
        throw e;
      }
      for (const h of (page.history || [])) {
        for (const added of (h.messagesAdded || [])) {
          if (added.message && added.message.id) messageIds.add(added.message.id);
        }
      }
      if (page.historyId) newHistoryId = page.historyId;
      pageToken = page.nextPageToken;
      pages++;
    } while (pageToken && pages < MAX_HISTORY_PAGES);

    if (historyGone) {
      const freshHistoryId = await bootstrapHistoryId(token);
      await db.query(
        `UPDATE dmarc_report_gmail_checkpoint SET history_id=$2, status='degraded', consecutive_failures=0, last_checked_at=NOW(), last_success_at=NOW(), last_error=$3 WHERE mailbox=$1`,
        [MAILBOX, freshHistoryId, 'history_checkpoint_expired_resynced']
      );
      return { ok: true, resynced: true, historyId: freshHistoryId, triggeredBy };
    }

    const results = { messagesSeen: messageIds.size, reportsProcessed: 0, recordsProcessed: 0, unparsed: 0, ignoredNotAReport: 0 };
    for (const id of messageIds) {
      try {
        await processCandidateMessage(token, id, results);
      } catch (perMsgErr) {
        console.warn('[dmarc-report-monitor] per-message processing failed (best-effort):', perMsgErr.message);
      }
    }

    await db.query(
      `UPDATE dmarc_report_gmail_checkpoint SET history_id=$2, status='healthy', consecutive_failures=0,
         last_checked_at=NOW(), last_success_at=NOW(), last_error=NULL,
         reports_processed_total = reports_processed_total + $3,
         records_processed_total = records_processed_total + $4,
         reports_unparsed_total = reports_unparsed_total + $5
       WHERE mailbox=$1`,
      [MAILBOX, newHistoryId, results.reportsProcessed, results.recordsProcessed, results.unparsed]
    );

    const alertResult = await checkAndAlertDoubleFailures();
    return { ok: true, ...results, ...alertResult, historyId: newHistoryId, triggeredBy };
  } catch (e) {
    await recordFailure(e.message);
    return { ok: false, error: e.message, triggeredBy };
  }
}

/** Read-only status + summary evidence for System Health / an admin panel. */
async function getDmarcMonitorStatus() {
  const row = await getCheckpointRow();
  let summary = null;
  try {
    const { rows } = await db.query(
      `SELECT
         COUNT(*)::int AS total_records,
         COALESCE(SUM(message_count),0)::int AS total_messages,
         COALESCE(SUM(message_count) FILTER (WHERE dkim_result = 'pass' OR spf_result = 'pass'),0)::int AS aligned_pass_messages,
         COALESCE(SUM(message_count) FILTER (WHERE dkim_result = 'fail' AND spf_result = 'fail'),0)::int AS double_fail_messages,
         COUNT(DISTINCT source_ip) FILTER (WHERE dkim_result = 'fail' AND spf_result = 'fail') AS double_fail_source_ips
       FROM dmarc_aggregate_records
      WHERE received_at > NOW() - INTERVAL '30 days'`
    );
    summary = rows[0];
  } catch { /* best-effort */ }

  let unresolvedUnparsed = null;
  try {
    const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM dmarc_report_unparsed WHERE NOT reviewed`);
    unresolvedUnparsed = rows[0].n;
  } catch { /* best-effort */ }

  return {
    enabled: dmarcMonitoringEnabled(),
    mailbox: MAILBOX,
    checkpoint: row ? {
      status: computeStatus(row),
      consecutive_failures: row.consecutive_failures,
      last_checked_at: row.last_checked_at,
      last_success_at: row.last_success_at,
      last_error: row.last_error,
      reports_processed_total: Number(row.reports_processed_total),
      records_processed_total: Number(row.records_processed_total),
      reports_unparsed_total: Number(row.reports_unparsed_total),
    } : null,
    last_30_days: summary,
    unresolved_unparsed: unresolvedUnparsed,
  };
}

module.exports = {
  dmarcMonitoringEnabled,
  looksLikeDmarcReport,
  findReportAttachmentPart,
  extractFirstZipEntry,
  decompressReportAttachment,
  parseDmarcAggregateXml,
  computeStatus,
  pollForDmarcReports,
  getDmarcMonitorStatus,
  checkAndAlertDoubleFailures,
};
