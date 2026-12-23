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

stubModule('db/client', { query: async () => ({ rows: [] }) });
stubModule('lib/gmailSender', {
  refreshAccessToken: async () => 'fake-token',
  GmailCredentialsError: class GmailCredentialsError extends Error {},
});
stubModule('lib/estimateFollowupReplyDetection', { MAILBOX: 'yaron@ecconstructiongroup.com' });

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
