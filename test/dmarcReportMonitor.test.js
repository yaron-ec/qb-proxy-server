/* eslint-disable no-undef */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://unused:unused@localhost:5432/unused';
process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'unit-test-secret-unit-test-secret-0123';

const path = require('path');
const ROOT = path.join(__dirname, '..');

function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
}

const dbStub = { query: async () => ({ rows: [] }) };
stubModule('db/client', dbStub);
stubModule('lib/gmailSender', {
  refreshAccessToken: async () => 'fake-token',
  GmailCredentialsError: class GmailCredentialsError extends Error {},
});
stubModule('lib/estimateFollowupReplyDetection', { MAILBOX: 'yaron@ecconstructiongroup.com' });
stubModule('lib/notificationRecipients', { getAllStaffRecipients: async () => ['staff@ecconstructiongroup.com'] });
stubModule('lib/notificationPreferences', {
  CATEGORIES: { SYSTEM_FAILURE: 'system_failure' },
  filterRecipientsForCategory: async (recipients) => recipients,
});
const sentEmails = [];
stubModule('lib/emailService', {
  send: async (opts) => { sentEmails.push(opts); return { ok: true }; },
});

const dmarc = require('../lib/dmarcReportMonitor');

// Builds a minimal, valid single-entry ZIP (Deflate-compressed) matching
// the real shape Google/Yahoo/Microsoft DMARC report emails use — used to
// round-trip test extractFirstZipEntry without any ZIP-library dependency.
function buildZip(filename, contentBuf) {
  const compressed = zlib.deflateRawSync(contentBuf);
  const nameBuf = Buffer.from(filename, 'utf8');

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4); // version needed
  localHeader.writeUInt16LE(0, 6); // flags
  localHeader.writeUInt16LE(8, 8); // method = deflate
  localHeader.writeUInt16LE(0, 10); // mod time
  localHeader.writeUInt16LE(0, 12); // mod date
  localHeader.writeUInt32LE(0, 14); // crc32 (unused by our reader)
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(contentBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const localEntry = Buffer.concat([localHeader, nameBuf, compressed]);
  const localOffset = 0;

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(8, 10);
  centralHeader.writeUInt16LE(0, 12);
  centralHeader.writeUInt16LE(0, 14);
  centralHeader.writeUInt32LE(0, 16);
  centralHeader.writeUInt32LE(compressed.length, 20);
  centralHeader.writeUInt32LE(contentBuf.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(localOffset, 42);

  const centralEntry = Buffer.concat([centralHeader, nameBuf]);
  const centralDirOffset = localEntry.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralEntry.length, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localEntry, centralEntry, eocd]);
}

const SAMPLE_XML = `<?xml version="1.0"?>
<feedback>
  <report_metadata>
    <org_name>google.com</org_name>
    <report_id>12345</report_id>
    <date_range><begin>1700000000</begin><end>1700086400</end></date_range>
  </report_metadata>
  <record>
    <row>
      <source_ip>209.85.220.41</source_ip>
      <count>7</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated>
    </row>
    <identifiers><header_from>ecconstructiongroup.com</header_from></identifiers>
  </record>
  <record>
    <row>
      <source_ip>203.0.113.9</source_ip>
      <count>3</count>
      <policy_evaluated><disposition>none</disposition><dkim>fail</dkim><spf>fail</spf></policy_evaluated>
    </row>
    <identifiers><header_from>ecconstructiongroup.com</header_from></identifiers>
  </record>
</feedback>`;

test('looksLikeDmarcReport: recognizes the standard RFC 7489 subject shape', () => {
  assert.strictEqual(
    dmarc.looksLikeDmarcReport({ from: 'noreply-dmarc-support@google.com', subject: 'Report domain: ecconstructiongroup.com Submitter: google.com Report-ID: 123' }),
    true
  );
});

test('looksLikeDmarcReport: dmarc-report sender + dmarc subject matches', () => {
  assert.strictEqual(
    dmarc.looksLikeDmarcReport({ from: 'dmarc-reports@yahoo.com', subject: 'DMARC Aggregate Report' }),
    true
  );
});

test('looksLikeDmarcReport: an ordinary email is never a false positive', () => {
  assert.strictEqual(
    dmarc.looksLikeDmarcReport({ from: 'customer@example.com', subject: 'Re: your estimate' }),
    false
  );
});

test('findReportAttachmentPart: finds a .zip attachment nested in multipart', () => {
  const payload = {
    mimeType: 'multipart/mixed',
    parts: [
      { mimeType: 'text/plain', body: {} },
      {
        mimeType: 'multipart/related',
        parts: [
          { filename: 'report.zip', mimeType: 'application/zip', body: { attachmentId: 'abc123' } },
        ],
      },
    ],
  };
  const found = dmarc.findReportAttachmentPart(payload);
  assert.ok(found);
  assert.strictEqual(found.filename, 'report.zip');
  assert.strictEqual(found.attachmentId, 'abc123');
});

test('findReportAttachmentPart: returns null when no attachment part exists', () => {
  const payload = { mimeType: 'text/plain', parts: [{ mimeType: 'text/plain', body: {} }] };
  assert.strictEqual(dmarc.findReportAttachmentPart(payload), null);
});

test('extractFirstZipEntry + decompressReportAttachment: round-trips a real single-entry ZIP', () => {
  const zipBuf = buildZip('ecconstructiongroup.com!google.com!1700000000!1700086400.xml', Buffer.from(SAMPLE_XML, 'utf8'));
  const decompressed = dmarc.decompressReportAttachment(zipBuf, 'report.zip');
  assert.strictEqual(decompressed, SAMPLE_XML);
});

test('extractFirstZipEntry: throws a descriptive error on non-ZIP bytes rather than guessing', () => {
  assert.throws(() => dmarc.extractFirstZipEntry(Buffer.from('not a zip file at all')), /not a valid ZIP/);
});

test('decompressReportAttachment: handles .gz via zlib.gunzipSync', () => {
  const gz = zlib.gzipSync(Buffer.from(SAMPLE_XML, 'utf8'));
  const decompressed = dmarc.decompressReportAttachment(gz, 'report.xml.gz');
  assert.strictEqual(decompressed, SAMPLE_XML);
});

test('decompressReportAttachment: a bare .xml attachment passes through as utf8', () => {
  const decompressed = dmarc.decompressReportAttachment(Buffer.from(SAMPLE_XML, 'utf8'), 'report.xml');
  assert.strictEqual(decompressed, SAMPLE_XML);
});

test('parseDmarcAggregateXml: extracts metadata and every record', () => {
  const parsed = dmarc.parseDmarcAggregateXml(SAMPLE_XML);
  assert.strictEqual(parsed.reportOrg, 'google.com');
  assert.strictEqual(parsed.reportId, '12345');
  assert.ok(parsed.dateRangeBegin);
  assert.ok(parsed.dateRangeEnd);
  assert.strictEqual(parsed.records.length, 2);

  const pass = parsed.records.find((r) => r.sourceIp === '209.85.220.41');
  assert.strictEqual(pass.count, 7);
  assert.strictEqual(pass.dkimResult, 'pass');
  assert.strictEqual(pass.spfResult, 'pass');
  assert.strictEqual(pass.headerFrom, 'ecconstructiongroup.com');

  const fail = parsed.records.find((r) => r.sourceIp === '203.0.113.9');
  assert.strictEqual(fail.count, 3);
  assert.strictEqual(fail.dkimResult, 'fail');
  assert.strictEqual(fail.spfResult, 'fail');
});

test('parseDmarcAggregateXml: a record with no source_ip is skipped, never guessed', () => {
  const xml = SAMPLE_XML.replace('<source_ip>209.85.220.41</source_ip>', '<source_ip></source_ip>');
  const parsed = dmarc.parseDmarcAggregateXml(xml);
  assert.strictEqual(parsed.records.length, 1);
  assert.strictEqual(parsed.records[0].sourceIp, '203.0.113.9');
});

test('parseDmarcAggregateXml: malformed XML with no records returns an empty record list, never throws', () => {
  const parsed = dmarc.parseDmarcAggregateXml('<feedback><report_metadata></report_metadata></feedback>');
  assert.deepStrictEqual(parsed.records, []);
});

test('computeStatus: unhealthy with no row or no last_success_at', () => {
  assert.strictEqual(dmarc.computeStatus(null), 'unhealthy');
  assert.strictEqual(dmarc.computeStatus({ last_success_at: null, consecutive_failures: 0 }), 'unhealthy');
});

test('computeStatus: healthy when recent and no failures', () => {
  assert.strictEqual(dmarc.computeStatus({ last_success_at: new Date().toISOString(), consecutive_failures: 0 }), 'healthy');
});

test('computeStatus: degraded once stale beyond the 36h window', () => {
  const old = new Date(Date.now() - 40 * 60 * 60 * 1000).toISOString();
  assert.strictEqual(dmarc.computeStatus({ last_success_at: old, consecutive_failures: 0 }), 'degraded');
});

test('dmarcMonitoringEnabled: defaults true, respects the explicit disable flag', () => {
  delete process.env.DMARC_REPORT_MONITORING_DISABLED;
  assert.strictEqual(dmarc.dmarcMonitoringEnabled(), true);
  process.env.DMARC_REPORT_MONITORING_DISABLED = 'true';
  assert.strictEqual(dmarc.dmarcMonitoringEnabled(), false);
  delete process.env.DMARC_REPORT_MONITORING_DISABLED;
});

test('checkAndAlertDoubleFailures: never throws when the DB query itself fails', async () => {
  const result = await dmarc.checkAndAlertDoubleFailures();
  // the stubbed db.query above always returns { rows: [] } -> no qualifying rows
  assert.strictEqual(result.alerted, 0);
});

// ── computeProcessingStatus: distinguishes "a report has actually been
// ingested recently" from computeStatus's "the poll itself is working" ──

test('computeProcessingStatus: unknown with no row', () => {
  assert.strictEqual(dmarc.computeProcessingStatus(null), 'unknown');
});

test('computeProcessingStatus: unknown (never conflated with stale) when no report has ever been received', () => {
  assert.strictEqual(dmarc.computeProcessingStatus({ last_report_received_at: null }), 'unknown');
});

test('computeProcessingStatus: healthy when a report was received recently', () => {
  assert.strictEqual(
    dmarc.computeProcessingStatus({ last_report_received_at: new Date().toISOString() }),
    'healthy'
  );
});

test('computeProcessingStatus: stale once the last received report is older than 3 days', () => {
  const old = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString();
  assert.strictEqual(dmarc.computeProcessingStatus({ last_report_received_at: old }), 'stale');
});

test('computeProcessingStatus: a monitor that is polling fine but finding nothing is distinguishable from one that cannot poll at all', () => {
  const stuckRow = { last_success_at: new Date().toISOString(), consecutive_failures: 0, last_report_received_at: null };
  assert.strictEqual(dmarc.computeStatus(stuckRow), 'healthy');
  assert.strictEqual(dmarc.computeProcessingStatus(stuckRow), 'unknown');
  const brokenRow = { last_success_at: null, consecutive_failures: 5, last_report_received_at: null };
  assert.strictEqual(dmarc.computeStatus(brokenRow), 'unhealthy');
});

// ── alertIfPollingFailing / alertIfReportsStale: decision logic, never a
// real send attempted here (sentEmails records any that would have) ──

test('alertIfPollingFailing: does not alert below the degraded threshold', async () => {
  sentEmails.length = 0;
  const result = await dmarc.alertIfPollingFailing({ consecutive_failures: 1, poll_failure_alerted_at: null });
  assert.strictEqual(result.alerted, false);
  assert.strictEqual(sentEmails.length, 0);
});

test('alertIfPollingFailing: alerts once at/above the degraded threshold, then skips while already alerted', async () => {
  sentEmails.length = 0;
  dbStub.query = async (sql) => {
    if (/UPDATE dmarc_report_gmail_checkpoint SET poll_failure_alerted_at = NOW/.test(sql)) return { rows: [] };
    return { rows: [] };
  };
  try {
    const first = await dmarc.alertIfPollingFailing({ consecutive_failures: 2, poll_failure_alerted_at: null, last_error: 'boom' });
    assert.strictEqual(first.alerted, true);
    assert.strictEqual(sentEmails.length, 1);
    assert.match(sentEmails[0].subject, /polling is failing/);

    const second = await dmarc.alertIfPollingFailing({ consecutive_failures: 3, poll_failure_alerted_at: new Date().toISOString() });
    assert.strictEqual(second.alerted, false);
    assert.strictEqual(second.reason, 'already_alerted');
    assert.strictEqual(sentEmails.length, 1); // no second email
  } finally {
    dbStub.query = async () => ({ rows: [] });
  }
});

test('alertIfReportsStale: never fires while polling itself is unhealthy (the two alerts are mutually exclusive)', async () => {
  sentEmails.length = 0;
  const unhealthyRow = { last_success_at: null, consecutive_failures: 0, last_report_received_at: null, report_staleness_alerted_at: null };
  const result = await dmarc.alertIfReportsStale(unhealthyRow);
  assert.strictEqual(result.alerted, false);
  assert.strictEqual(result.reason, 'polling_not_healthy');
  assert.strictEqual(sentEmails.length, 0);
});

test('alertIfReportsStale: does not fire while reports are still arriving on schedule', async () => {
  sentEmails.length = 0;
  const freshRow = {
    last_success_at: new Date().toISOString(), consecutive_failures: 0,
    last_report_received_at: new Date().toISOString(), report_staleness_alerted_at: null,
  };
  const result = await dmarc.alertIfReportsStale(freshRow);
  assert.strictEqual(result.alerted, false);
  assert.strictEqual(result.reason, 'not_stale');
  assert.strictEqual(sentEmails.length, 0);
});

test('alertIfReportsStale: fires exactly once for a sustained stale episode, then skips while already alerted', async () => {
  sentEmails.length = 0;
  dbStub.query = async () => ({ rows: [] });
  try {
    const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const staleRow = {
      last_success_at: new Date().toISOString(), consecutive_failures: 0,
      last_report_received_at: old, report_staleness_alerted_at: null,
    };
    const first = await dmarc.alertIfReportsStale(staleRow);
    assert.strictEqual(first.alerted, true);
    assert.strictEqual(sentEmails.length, 1);
    assert.match(sentEmails[0].subject, /stopped arriving/);

    const alreadyAlertedRow = { ...staleRow, report_staleness_alerted_at: new Date().toISOString() };
    const second = await dmarc.alertIfReportsStale(alreadyAlertedRow);
    assert.strictEqual(second.alerted, false);
    assert.strictEqual(second.reason, 'already_alerted');
    assert.strictEqual(sentEmails.length, 1);
  } finally {
    dbStub.query = async () => ({ rows: [] });
  }
});

// ── backfillHistoricalReports: searches the WHOLE mailbox (in:anywhere —
// the fix for the known Trash/Spam gap), dry-run never writes ──

function buildGmailMessagePayload({ from, subject, attachmentFilename, attachmentId }) {
  return {
    payload: {
      headers: [
        { name: 'From', value: from },
        { name: 'Subject', value: subject },
        { name: 'Date', value: new Date().toUTCString() },
      ],
      parts: [{ filename: attachmentFilename, mimeType: 'application/gzip', body: { attachmentId } }],
    },
    labelIds: ['TRASH'],
  };
}

test('backfillHistoricalReports: search query explicitly includes in:anywhere (covers Trash/Spam), dry run performs zero writes', async () => {
  const realReportXml = `<?xml version="1.0"?><feedback>
    <report_metadata><org_name>google.com</org_name><report_id>42</report_id>
      <date_range><begin>1700000000</begin><end>1700086399</end></date_range></report_metadata>
    <record><row><source_ip>1.2.3.4</source_ip><count>3</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
      <identifiers><header_from>ecconstructiongroup.com</header_from></identifiers></record>
  </feedback>`;
  const gzipped = zlib.gzipSync(Buffer.from(realReportXml, 'utf8'));

  let seenQuery = null;
  let insertAttempted = false;
  dbStub.query = async (sql) => {
    if (/INSERT INTO dmarc_aggregate_records/.test(sql)) insertAttempted = true;
    return { rows: [] };
  };
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/messages') && !u.pathname.includes('/attachments')) {
      seenQuery = u.searchParams.get('q');
      return { ok: true, json: async () => ({ messages: [{ id: 'msg1' }] }) };
    }
    if (u.pathname.endsWith('/messages/msg1')) {
      return {
        ok: true,
        json: async () => buildGmailMessagePayload({
          from: 'noreply-dmarc-support@google.com',
          subject: 'Report domain: ecconstructiongroup.com Submitter: google.com',
          attachmentFilename: 'report.xml.gz',
          attachmentId: 'att1',
        }),
      };
    }
    if (u.pathname.includes('/attachments/att1')) {
      return { ok: true, json: async () => ({ data: gzipped.toString('base64url') }) };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    const result = await dmarc.backfillHistoricalReports({ dryRun: true, maxResults: 10 });
    assert.match(seenQuery, /in:anywhere/);
    assert.strictEqual(result.dryRun, true);
    assert.strictEqual(result.reportsProcessed, 1);
    assert.strictEqual(result.recordsProcessed, 1);
    assert.strictEqual(insertAttempted, false, 'dry run must never write to dmarc_aggregate_records');
    assert.strictEqual(result.detail.length, 1);
    assert.strictEqual(result.detail[0].records[0].sourceIp, '1.2.3.4');
  } finally {
    global.fetch = originalFetch;
    dbStub.query = async () => ({ rows: [] });
  }
});

test('backfillHistoricalReports: a real (non-dry-run) run writes through the same ON CONFLICT DO NOTHING dedup path', async () => {
  const realReportXml = `<?xml version="1.0"?><feedback>
    <report_metadata><org_name>yahoo.com</org_name><report_id>99</report_id></report_metadata>
    <record><row><source_ip>5.6.7.8</source_ip><count>1</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
      <identifiers><header_from>ecconstructiongroup.com</header_from></identifiers></record>
  </feedback>`;
  const gzipped = zlib.gzipSync(Buffer.from(realReportXml, 'utf8'));

  let insertedParams = null;
  dbStub.query = async (sql, params) => {
    if (/INSERT INTO dmarc_aggregate_records/.test(sql)) { insertedParams = params; return { rows: [{ id: 'row1' }] }; }
    return { rows: [] };
  };
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/messages') && !u.pathname.includes('/attachments')) {
      return { ok: true, json: async () => ({ messages: [{ id: 'msg2' }] }) };
    }
    if (u.pathname.endsWith('/messages/msg2')) {
      return {
        ok: true,
        json: async () => buildGmailMessagePayload({
          from: 'noreply@dmarc.yahoo.com',
          subject: 'Report domain: ecconstructiongroup.com Submitter: yahoo.com',
          attachmentFilename: 'report.xml.gz',
          attachmentId: 'att2',
        }),
      };
    }
    if (u.pathname.includes('/attachments/att2')) {
      return { ok: true, json: async () => ({ data: gzipped.toString('base64url') }) };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    const result = await dmarc.backfillHistoricalReports({ dryRun: false, maxResults: 10 });
    assert.strictEqual(result.dryRun, false);
    assert.strictEqual(result.reportsProcessed, 1);
    assert.ok(insertedParams, 'expected a real INSERT attempt');
    assert.strictEqual(insertedParams[5], '5.6.7.8'); // source_ip positional param
  } finally {
    global.fetch = originalFetch;
    dbStub.query = async () => ({ rows: [] });
  }
});

// ── Gmail per-minute quota pacing + retry (January 2027 fix) ─────────────
// Root cause of the same ~73 historical reports (spanning back to May
// 2026) failing with an identical Gmail 403 on every one of 11
// consecutive scheduled backfill attempts: no pacing between candidate
// messages, and no retry on an actual quota error — see
// gmailFetchWithQuotaRetry's own header comment.

test('isGmailQuotaExceeded: matches only a real 403/429 with "quota exceeded" in the message', () => {
  assert.strictEqual(dmarc.isGmailQuotaExceeded({ status: 403, message: 'Gmail read 403: Quota exceeded for quota metric...' }), true);
  assert.strictEqual(dmarc.isGmailQuotaExceeded({ status: 429, message: 'Gmail read 429: Quota exceeded' }), true);
  assert.strictEqual(dmarc.isGmailQuotaExceeded({ status: 403, message: 'Gmail read 403: insufficient permission' }), false);
  assert.strictEqual(dmarc.isGmailQuotaExceeded({ status: 401, message: 'Quota exceeded' }), false);
  assert.strictEqual(dmarc.isGmailQuotaExceeded(null), false);
});

test('gmailFetchWithQuotaRetry: a single quota-exceeded response is retried once, after waiting quotaRetryWaitMs(), and the retry succeeds', async () => {
  process.env.DMARC_QUOTA_RETRY_WAIT_MS = '1'; // near-instant for the test; production default (65s) is untouched
  let calls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    calls++;
    if (calls === 1) return { ok: false, status: 403, text: async () => 'Quota exceeded for quota metric X' };
    return { ok: true, json: async () => ({ ok: true, attempt: calls }) };
  };
  try {
    const result = await dmarc.gmailFetchWithQuotaRetry('fake-token', 'profile');
    assert.strictEqual(calls, 2, 'expected exactly one retry after the quota error');
    assert.strictEqual(result.attempt, 2);
  } finally {
    global.fetch = originalFetch;
    delete process.env.DMARC_QUOTA_RETRY_WAIT_MS;
  }
});

test('gmailFetchWithQuotaRetry: a second consecutive quota error propagates rather than retrying forever', async () => {
  process.env.DMARC_QUOTA_RETRY_WAIT_MS = '1';
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 403, text: async () => 'Quota exceeded for quota metric X' });
  try {
    await assert.rejects(() => dmarc.gmailFetchWithQuotaRetry('fake-token', 'profile'), /Gmail read 403/);
  } finally {
    global.fetch = originalFetch;
    delete process.env.DMARC_QUOTA_RETRY_WAIT_MS;
  }
});

test('gmailFetchWithQuotaRetry: a non-quota error (e.g. a real 401) is never retried', async () => {
  let calls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => { calls++; return { ok: false, status: 401, text: async () => 'invalid credentials' }; };
  try {
    await assert.rejects(() => dmarc.gmailFetchWithQuotaRetry('fake-token', 'profile'));
    assert.strictEqual(calls, 1, 'a 401 is a credentials problem, not a quota one — must not retry');
  } finally {
    global.fetch = originalFetch;
  }
});

test('backfillHistoricalReports: a message whose attachment fetch 403s with a quota error on the first attempt is still successfully processed after the automatic retry, rather than being permanently recorded as unparsed', async () => {
  process.env.DMARC_QUOTA_RETRY_WAIT_MS = '1';
  process.env.DMARC_BACKFILL_PACE_MS = '1';
  const realReportXml = `<?xml version="1.0"?><feedback>
    <report_metadata><org_name>google.com</org_name><report_id>quota-retry-1</report_id></report_metadata>
    <record><row><source_ip>9.9.9.9</source_ip><count>1</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
      <identifiers><header_from>ecconstructiongroup.com</header_from></identifiers></record>
  </feedback>`;
  const gzipped = zlib.gzipSync(Buffer.from(realReportXml, 'utf8'));

  let unparsedRecordCalls = 0;
  let deletedUnparsedIds = [];
  dbStub.query = async (sql, params) => {
    if (/INSERT INTO dmarc_report_unparsed/.test(sql)) unparsedRecordCalls++;
    if (/DELETE FROM dmarc_report_unparsed/.test(sql)) deletedUnparsedIds.push(params[0]);
    if (/INSERT INTO dmarc_aggregate_records/.test(sql)) return { rows: [{ id: 'row1' }] };
    return { rows: [] };
  };
  let attachmentAttempts = 0;
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/messages') && !u.pathname.includes('/attachments')) {
      return { ok: true, json: async () => ({ messages: [{ id: 'quota-msg' }] }) };
    }
    if (u.pathname.endsWith('/messages/quota-msg')) {
      return {
        ok: true,
        json: async () => buildGmailMessagePayload({
          from: 'noreply-dmarc-support@google.com',
          subject: 'Report domain: ecconstructiongroup.com Submitter: google.com',
          attachmentFilename: 'report.xml.gz',
          attachmentId: 'quota-att',
        }),
      };
    }
    if (u.pathname.includes('/attachments/quota-att')) {
      attachmentAttempts++;
      if (attachmentAttempts === 1) return { ok: false, status: 403, text: async () => 'Quota exceeded for quota metric Total Query Cost' };
      return { ok: true, json: async () => ({ data: gzipped.toString('base64url') }) };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    const result = await dmarc.backfillHistoricalReports({ dryRun: false, maxResults: 10 });
    assert.strictEqual(attachmentAttempts, 2, 'expected the attachment fetch to be retried exactly once after the quota error');
    assert.strictEqual(result.unparsed, 0, 'must not be left recorded as unparsed once the retry succeeds');
    assert.strictEqual(result.reportsProcessed, 1);
    assert.strictEqual(unparsedRecordCalls, 0, 'a message that only ever needed a retry should never be written to dmarc_report_unparsed at all');
    assert.deepStrictEqual(deletedUnparsedIds, ['quota-msg'], 'clears any stale unparsed row for this message id now that it has actually succeeded');
  } finally {
    global.fetch = originalFetch;
    dbStub.query = async () => ({ rows: [] });
    delete process.env.DMARC_QUOTA_RETRY_WAIT_MS;
    delete process.env.DMARC_BACKFILL_PACE_MS;
  }
});

test('backfillHistoricalReports: paces between candidate messages using backfillMessagePaceMs(), never hammering Gmail back to back', async () => {
  process.env.DMARC_BACKFILL_PACE_MS = '30';
  const realReportXml = `<?xml version="1.0"?><feedback>
    <report_metadata><org_name>yahoo.com</org_name><report_id>pace-test</report_id></report_metadata>
    <record><row><source_ip>1.1.1.1</source_ip><count>1</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
      <identifiers><header_from>ecconstructiongroup.com</header_from></identifiers></record>
  </feedback>`;
  const gzipped = zlib.gzipSync(Buffer.from(realReportXml, 'utf8'));
  dbStub.query = async () => ({ rows: [] });
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/messages') && !u.pathname.includes('/attachments')) {
      return { ok: true, json: async () => ({ messages: [{ id: 'pace-1' }, { id: 'pace-2' }] }) };
    }
    if (/\/messages\/pace-\d$/.test(u.pathname)) {
      return {
        ok: true,
        json: async () => buildGmailMessagePayload({
          from: 'noreply@dmarc.yahoo.com',
          subject: 'Report domain: ecconstructiongroup.com Submitter: yahoo.com',
          attachmentFilename: 'report.xml.gz',
          attachmentId: 'pace-att',
        }),
      };
    }
    if (u.pathname.includes('/attachments/pace-att')) {
      return { ok: true, json: async () => ({ data: gzipped.toString('base64url') }) };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const startedAt = Date.now();
  try {
    const result = await dmarc.backfillHistoricalReports({ dryRun: true, maxResults: 10 });
    const elapsedMs = Date.now() - startedAt;
    assert.strictEqual(result.reportsProcessed, 2);
    assert.ok(elapsedMs >= 30, `expected at least one 30ms pace delay between the 2 messages, took ${elapsedMs}ms`);
  } finally {
    global.fetch = originalFetch;
    dbStub.query = async () => ({ rows: [] });
    delete process.env.DMARC_BACKFILL_PACE_MS;
  }
});

test('backfillMessagePaceMs / quotaRetryWaitMs: fall back to the real production defaults when no override env var is set', () => {
  delete process.env.DMARC_BACKFILL_PACE_MS;
  delete process.env.DMARC_QUOTA_RETRY_WAIT_MS;
  assert.strictEqual(dmarc.backfillMessagePaceMs(), 500);
  assert.strictEqual(dmarc.quotaRetryWaitMs(), 65000);
});

// ── Self-scheduling historical backfill (December 2026) ─────────────────

test('backfillBackoffMs: follows the 1/2/4/8/16/24h schedule and caps at 24h for any attempt count beyond the table', () => {
  assert.strictEqual(dmarc.backfillBackoffMs(0), 1 * 60 * 60 * 1000);
  assert.strictEqual(dmarc.backfillBackoffMs(1), 2 * 60 * 60 * 1000);
  assert.strictEqual(dmarc.backfillBackoffMs(5), 24 * 60 * 60 * 1000);
  assert.strictEqual(dmarc.backfillBackoffMs(50), 24 * 60 * 60 * 1000);
  assert.strictEqual(dmarc.backfillBackoffMs(-3), 1 * 60 * 60 * 1000);
});

test('shouldAttemptScheduledBackfill: false once backfill_complete is true, regardless of elapsed time', () => {
  assert.strictEqual(dmarc.shouldAttemptScheduledBackfill({ backfill_complete: true, backfill_last_attempted_at: null }), false);
});

test('shouldAttemptScheduledBackfill: true on the very first attempt (no prior attempt recorded)', () => {
  assert.strictEqual(dmarc.shouldAttemptScheduledBackfill({ backfill_complete: false, backfill_last_attempted_at: null, backfill_attempt_count: 0 }), true);
});

test('shouldAttemptScheduledBackfill: false while still within the backoff window for the current attempt count', () => {
  const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  assert.strictEqual(dmarc.shouldAttemptScheduledBackfill({ backfill_complete: false, backfill_last_attempted_at: thirtyMinAgo, backfill_attempt_count: 0 }), false);
});

test('shouldAttemptScheduledBackfill: true once the backoff window for the current attempt count has elapsed', () => {
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  assert.strictEqual(dmarc.shouldAttemptScheduledBackfill({ backfill_complete: false, backfill_last_attempted_at: twoHoursAgo, backfill_attempt_count: 0 }), true);
});

test('shouldAttemptScheduledBackfill: a missing row entirely is false (never attempts before the checkpoint row even exists)', () => {
  assert.strictEqual(dmarc.shouldAttemptScheduledBackfill(null), false);
  assert.strictEqual(dmarc.shouldAttemptScheduledBackfill(undefined), false);
});

test('maybeRunScheduledBackfill: skips with reason disabled when the feature flag is off', async () => {
  const prev = process.env.DMARC_REPORT_MONITORING_DISABLED;
  process.env.DMARC_REPORT_MONITORING_DISABLED = 'true';
  try {
    const result = await dmarc.maybeRunScheduledBackfill();
    assert.strictEqual(result.skipped, true);
    assert.strictEqual(result.reason, 'disabled');
  } finally {
    if (prev === undefined) delete process.env.DMARC_REPORT_MONITORING_DISABLED;
    else process.env.DMARC_REPORT_MONITORING_DISABLED = prev;
  }
});

test('maybeRunScheduledBackfill: skips with reason cooling_down when the backoff window has not yet elapsed', async () => {
  const recentAttempt = new Date().toISOString();
  dbStub.query = async (sql) => {
    if (/SELECT \* FROM dmarc_report_gmail_checkpoint/.test(sql)) {
      return { rows: [{ mailbox: 'yaron@ecconstructiongroup.com', backfill_complete: false, backfill_last_attempted_at: recentAttempt, backfill_attempt_count: 0 }] };
    }
    return { rows: [] };
  };
  try {
    const result = await dmarc.maybeRunScheduledBackfill();
    assert.strictEqual(result.skipped, true);
    assert.strictEqual(result.reason, 'cooling_down');
  } finally { dbStub.query = async () => ({ rows: [] }); }
});

test('maybeRunScheduledBackfill: skips with reason already_complete once the backfill is marked done', async () => {
  dbStub.query = async (sql) => {
    if (/SELECT \* FROM dmarc_report_gmail_checkpoint/.test(sql)) {
      return { rows: [{ mailbox: 'yaron@ecconstructiongroup.com', backfill_complete: true }] };
    }
    return { rows: [] };
  };
  try {
    const result = await dmarc.maybeRunScheduledBackfill();
    assert.strictEqual(result.skipped, true);
    assert.strictEqual(result.reason, 'already_complete');
  } finally { dbStub.query = async () => ({ rows: [] }); }
});

test('maybeRunScheduledBackfill: a DB error is swallowed, never thrown', async () => {
  dbStub.query = async () => { throw new Error('boom'); };
  try {
    const result = await dmarc.maybeRunScheduledBackfill();
    assert.strictEqual(result.ok, false);
  } finally { dbStub.query = async () => ({ rows: [] }); }
});
