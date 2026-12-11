/* eslint-disable no-undef */
'use strict';

/**
 * brandedEstimatePdf.test.js — pure unit coverage for
 * lib/brandedEstimatePdf.js, the module that fetches a QuickBooks
 * Estimate's real JSON and renders this installation's own branded PDF
 * from it (December 2026 — "I want our CRM to generate its own
 * professionally branded EC Construction Group estimate PDF").
 *
 * Covers: the QB fetch wrapper's success/circuit-open/failure/malformed-
 * response branches; the pure extraction logic's full line-item/discount/
 * tax/address/memo handling and its "never invent missing information"
 * guarantee; the formatting helpers; and a real, end-to-end PDF render
 * (no mocking of pdfkit itself) proving the output is a valid, non-empty,
 * single- or multi-page PDF with no stray blank pages (the exact
 * "phantom extra page" bug found and fixed while building this feature).
 */
const test = require('node:test');
const assert = require('node:assert');
const {
  fetchFullQbEstimate,
  extractEstimateDetail,
  renderBrandedEstimatePdf,
  fetchOriginalQbPdfBuffer,
  originalStorageKeyFor,
  buildPdfFilename,
  BRANDED_PDF_VERSION,
  fmtMoney,
  fmtSignedDollars,
  fmtAddr,
  fmtDate,
} = require('../lib/brandedEstimatePdf');

function fakeRes({ ok = true, status = 200, json, text = 'err' } = {}) {
  return { ok, status, json: async () => json, text: async () => text };
}

// ── fetchFullQbEstimate ────────────────────────────────────────────────────

test('fetchFullQbEstimate: success unwraps an {Estimate: {...}} envelope', async () => {
  const result = await fetchFullQbEstimate({
    qbEstimateId: '42',
    qbApiRequest: async () => ({ res: fakeRes({ json: { Estimate: { Id: '42', DocNumber: 'HNDF-EST-42' } } }) }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.estimate.Id, '42');
  assert.strictEqual(result.estimate.DocNumber, 'HNDF-EST-42');
});

test('fetchFullQbEstimate: success also accepts a bare Estimate object (no envelope)', async () => {
  const result = await fetchFullQbEstimate({
    qbEstimateId: '42',
    qbApiRequest: async () => ({ res: fakeRes({ json: { Id: '42' } }) }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.estimate.Id, '42');
});

test('fetchFullQbEstimate: circuit breaker open is a skip, never a failure', async () => {
  const result = await fetchFullQbEstimate({
    qbEstimateId: '42',
    qbApiRequest: async () => ({ res: { status: 'circuit_open' } }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.skipped, true);
  assert.strictEqual(result.reason, 'circuit_open');
});

test('fetchFullQbEstimate: a non-ok HTTP status is a real failure with a truncated reason', async () => {
  const result = await fetchFullQbEstimate({
    qbEstimateId: '42',
    qbApiRequest: async () => ({ res: fakeRes({ ok: false, status: 404, text: 'x'.repeat(500) }) }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, false);
  assert.ok(!result.skipped);
  assert.ok(result.reason.includes('qb_estimate_fetch_failed_404'));
  assert.ok(result.reason.length < 250, 'must truncate the raw error body');
});

test('fetchFullQbEstimate: malformed JSON response is a real failure, never a throw', async () => {
  const result = await fetchFullQbEstimate({
    qbEstimateId: '42',
    qbApiRequest: async () => ({ res: { ok: true, status: 200, json: async () => { throw new Error('bad json'); } } }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, false);
  assert.ok(result.reason.includes('invalid_json_response'));
});

test('fetchFullQbEstimate: THE CONFIRMED PRODUCTION BUG, reproduced and proven fixed — uses the already-parsed result.json/result.text, never re-reads an already-consumed Response body', async () => {
  // Reproduces qbTokenManager.js#qbApiRequest's REAL return shape for a
  // non-raw call: the Response's body has already been fully consumed by
  // qbApiRequest itself (res.json()/res.text() now throw exactly like a
  // real already-read fetch Response would), and the pre-parsed values are
  // handed back as result.json/result.text instead. Confirmed via live
  // Railway logs: before this fix, every real call failed this way.
  const alreadyConsumed = () => { throw new TypeError('Body is unusable: Body has already been read'); };
  const successResult = await fetchFullQbEstimate({
    qbEstimateId: '42',
    qbApiRequest: async () => ({
      res: { ok: true, status: 200, json: alreadyConsumed, text: alreadyConsumed },
      json: { Estimate: { Id: '42', DocNumber: 'HNDF-EST-42' } },
      text: '{"Estimate":{"Id":"42","DocNumber":"HNDF-EST-42"}}',
    }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(successResult.ok, true, 'must succeed using the pre-parsed result.json, never calling the already-consumed res.json()');
  assert.strictEqual(successResult.estimate.Id, '42');

  const failureResult = await fetchFullQbEstimate({
    qbEstimateId: '42',
    qbApiRequest: async () => ({
      res: { ok: false, status: 404, json: alreadyConsumed, text: alreadyConsumed },
      json: { Fault: 'not found' },
      text: 'not found',
    }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(failureResult.ok, false);
  assert.ok(failureResult.reason.includes('qb_estimate_fetch_failed_404'));
  assert.ok(failureResult.reason.includes('not found'), 'must use the pre-read result.text, never calling the already-consumed res.text()');
});

test('fetchFullQbEstimate: no qb_estimate_id -> immediate failure, no network call', async () => {
  let called = false;
  const result = await fetchFullQbEstimate({
    qbEstimateId: null,
    qbApiRequest: async () => { called = true; return { res: fakeRes({ json: {} }) }; },
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'no_qb_estimate_id');
  assert.strictEqual(called, false);
});

// ── fetchOriginalQbPdfBuffer — retains QuickBooks' own raw PDF separately ──

test('fetchOriginalQbPdfBuffer: success returns the real PDF bytes via a plain read-only GET', async () => {
  let calledUrl = null;
  const result = await fetchOriginalQbPdfBuffer({
    qbEstimateId: '42',
    qbApiRequest: async (env, buildUrl, opts) => {
      calledUrl = buildUrl({ realm_id: 'r1' });
      assert.strictEqual(opts.headers.Accept, 'application/pdf');
      assert.strictEqual(opts.raw, true);
      return {
        res: {
          ok: true, status: 200,
          arrayBuffer: async () => Buffer.from('%PDF-1.4 raw').buffer,
        },
      };
    },
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, true);
  assert.ok(Buffer.isBuffer(result.buffer));
  assert.ok(result.buffer.length > 0);
  assert.ok(calledUrl.includes('/estimate/42/pdf'));
});

test('fetchOriginalQbPdfBuffer: circuit breaker open is a skip, never a failure', async () => {
  const result = await fetchOriginalQbPdfBuffer({
    qbEstimateId: '42',
    qbApiRequest: async () => ({ res: { status: 'circuit_open' } }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.skipped, true);
  assert.strictEqual(result.reason, 'circuit_open');
});

test('fetchOriginalQbPdfBuffer: a non-ok HTTP status is a real failure with a truncated reason', async () => {
  const result = await fetchOriginalQbPdfBuffer({
    qbEstimateId: '42',
    qbApiRequest: async () => ({ res: { ok: false, status: 500, text: async () => 'x'.repeat(500) } }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, false);
  assert.ok(!result.skipped);
  assert.ok(result.reason.includes('qb_original_pdf_fetch_failed_500'));
  assert.ok(result.reason.length < 250);
});

test('fetchOriginalQbPdfBuffer: an empty PDF response is a real failure, never silently accepted', async () => {
  const result = await fetchOriginalQbPdfBuffer({
    qbEstimateId: '42',
    qbApiRequest: async () => ({ res: { ok: true, status: 200, arrayBuffer: async () => Buffer.alloc(0).buffer } }),
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'empty_original_pdf_response');
});

test('fetchOriginalQbPdfBuffer: no qb_estimate_id -> immediate failure, no network call', async () => {
  let called = false;
  const result = await fetchOriginalQbPdfBuffer({
    qbEstimateId: null,
    qbApiRequest: async () => { called = true; return { res: { ok: true, status: 200 } }; },
    qbApiBase: 'https://x', qbEnvironment: 'production',
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'no_qb_estimate_id');
  assert.strictEqual(called, false);
});

test('originalStorageKeyFor: deterministic and distinct from the branded PDF key for the same estimate', () => {
  assert.strictEqual(originalStorageKeyFor('qb-42'), originalStorageKeyFor('qb-42'));
  assert.strictEqual(originalStorageKeyFor('qb-42'), 'estimates/qb-42/original.pdf');
});

test('BRANDED_PDF_VERSION is a positive integer, the single source of truth for the backfill filter', () => {
  assert.strictEqual(typeof BRANDED_PDF_VERSION, 'number');
  assert.ok(Number.isInteger(BRANDED_PDF_VERSION) && BRANDED_PDF_VERSION >= 1);
});

// ── extractEstimateDetail ────────────────────────────────────────────────

test('extractEstimateDetail: full real-shaped estimate with items, narrative line, discount, and tax', () => {
  const qbEstimate = {
    Id: '434', DocNumber: 'HNDF-EST-10434', TxnDate: '2026-12-06',
    CustomerRef: { value: '99', name: 'Deena Novak' },
    BillAddr: { Line1: '123 Main St', City: 'Fresno', CountrySubDivisionCode: 'CA', PostalCode: '93701' },
    Line: [
      { DetailType: 'DescriptionOnly', Description: 'Full kitchen remodel scope summary.' },
      { DetailType: 'SalesItemLineDetail', Description: 'Cabinets', Amount: 8000, SalesItemLineDetail: { Qty: 1, UnitPrice: 8000 } },
      { DetailType: 'SalesItemLineDetail', Description: 'Labor', Amount: 1500, SalesItemLineDetail: { Qty: 10, UnitPrice: 150 } },
      { DetailType: 'SubTotalLineDetail', Amount: 9500 },
      { DetailType: 'DiscountLineDetail', Amount: -500 },
    ],
    TxnTaxDetail: { TotalTax: 300 },
    TotalAmt: 9300,
    CustomerMemo: { value: 'Valid for 30 days.' },
    PrivateNote: 'Internal only — never on the customer document.',
  };
  const d = extractEstimateDetail(qbEstimate);
  assert.strictEqual(d.estimateNumber, 'HNDF-EST-10434');
  assert.strictEqual(d.customerName, 'Deena Novak');
  assert.deepStrictEqual(d.billAddr, ['123 Main St', 'Fresno, CA 93701']);
  assert.strictEqual(d.projectAddr, null, 'no ShipAddr given — must not invent one');
  assert.strictEqual(d.items.length, 3, 'the narrative line plus the two real sales-item lines');
  assert.strictEqual(d.items[0].narrative, true);
  assert.strictEqual(d.items[1].amount, 8000);
  assert.strictEqual(d.subtotal, 9500);
  assert.strictEqual(d.discountTotal, -500);
  assert.strictEqual(d.taxTotal, 300);
  assert.strictEqual(d.total, 9300);
  assert.strictEqual(d.memo, 'Valid for 30 days.');
  assert.ok(!('privateNote' in d), 'PrivateNote must never surface on the customer-facing document');
});

test('extractEstimateDetail: missing SubTotalLineDetail falls back to summing real item amounts (never invented)', () => {
  const d = extractEstimateDetail({
    Id: '1',
    Line: [
      { DetailType: 'SalesItemLineDetail', Amount: 100, SalesItemLineDetail: {} },
      { DetailType: 'SalesItemLineDetail', Amount: 250, SalesItemLineDetail: {} },
    ],
  });
  assert.strictEqual(d.subtotal, 350);
});

test('extractEstimateDetail: identical Bill/Ship address collapses to one, a genuinely different ShipAddr is kept as the project address', () => {
  const same = extractEstimateDetail({
    Id: '1',
    BillAddr: { Line1: '1 St', City: 'Fresno', CountrySubDivisionCode: 'CA', PostalCode: '93701' },
    ShipAddr: { Line1: '1 St', City: 'Fresno', CountrySubDivisionCode: 'CA', PostalCode: '93701' },
  });
  assert.strictEqual(same.projectAddr, null);

  const different = extractEstimateDetail({
    Id: '1',
    BillAddr: { Line1: '1 St', City: 'Fresno', CountrySubDivisionCode: 'CA', PostalCode: '93701' },
    ShipAddr: { Line1: '2 Oak Ave', City: 'Clovis', CountrySubDivisionCode: 'CA', PostalCode: '93611' },
  });
  assert.deepStrictEqual(different.projectAddr, ['2 Oak Ave', 'Clovis, CA 93611']);
});

test('extractEstimateDetail: every field QuickBooks does not carry is simply absent, never fabricated', () => {
  const d = extractEstimateDetail({ Id: '1' });
  assert.strictEqual(d.estimateNumber, null);
  assert.strictEqual(d.customerName, null);
  assert.strictEqual(d.billAddr, null);
  assert.strictEqual(d.memo, null);
  assert.strictEqual(d.taxTotal, null);
  assert.strictEqual(d.total, null);
  assert.deepStrictEqual(d.items, []);
});

test('extractEstimateDetail: tolerates a null/undefined estimate without throwing', () => {
  assert.doesNotThrow(() => extractEstimateDetail(null));
  assert.doesNotThrow(() => extractEstimateDetail(undefined));
});

// December 2026 formatting fix: display the real customer name
// prominently, with the project name (when QuickBooks' own sub-customer
// naming convention carries one) shown separately beneath it, rather
// than one long, unparsed string that could overlap the opposite column.
test('extractEstimateDetail: splits a QuickBooks "Customer:Project" sub-customer name into customerName + projectName', () => {
  const d = extractEstimateDetail({ Id: '1', CustomerRef: { name: 'Deena Novak:Kitchen Remodel - Full Scope Renovation' } });
  assert.strictEqual(d.customerName, 'Deena Novak');
  assert.strictEqual(d.projectName, 'Kitchen Remodel - Full Scope Renovation');
});

test('extractEstimateDetail: a plain customer name with no colon has no invented project name', () => {
  const d = extractEstimateDetail({ Id: '1', CustomerRef: { name: 'Deena Novak' } });
  assert.strictEqual(d.customerName, 'Deena Novak');
  assert.strictEqual(d.projectName, null);
});

test('extractEstimateDetail: a colon with nothing meaningful on one side degrades gracefully, never throws', () => {
  assert.doesNotThrow(() => extractEstimateDetail({ Id: '1', CustomerRef: { name: 'Deena Novak:' } }));
  const d = extractEstimateDetail({ Id: '1', CustomerRef: { name: 'Deena Novak:' } });
  assert.strictEqual(d.customerName, 'Deena Novak');
  assert.strictEqual(d.projectName, null);
});

// ── buildPdfFilename — a professional download filename, replacing the
// generic "estimate.pdf" R2's own key-derived name previously gave every
// single estimate ────────────────────────────────────────────────────────

test('buildPdfFilename: matches the exact requested professional format', () => {
  assert.strictEqual(
    buildPdfFilename({ companyName: 'EC Construction Group', customerName: 'Deena Novak', estimateNumber: 'HNDF-EST-10441' }),
    'EC-Construction-Group-Deena-Novak-HNDF-EST-10441.pdf'
  );
});

test('buildPdfFilename: omits a segment that is genuinely missing, never invents one', () => {
  assert.strictEqual(buildPdfFilename({ customerName: null, estimateNumber: 'HNDF-EST-10441' }), 'EC-Construction-Group-HNDF-EST-10441.pdf');
  assert.strictEqual(buildPdfFilename({ customerName: 'Deena Novak', estimateNumber: null }), 'EC-Construction-Group-Deena-Novak.pdf');
  assert.strictEqual(buildPdfFilename({}), 'EC-Construction-Group.pdf');
});

test('buildPdfFilename: strips unsafe filesystem/URL characters and collapses whitespace', () => {
  const name = buildPdfFilename({ companyName: 'EC Construction Group', customerName: 'O\'Brien & Sons / LLC', estimateNumber: 'HNDF-EST-1' });
  assert.ok(!/[^a-zA-Z0-9.-]/.test(name), `expected only safe characters, got: ${name}`);
  assert.ok(name.endsWith('.pdf'));
});

// ── Formatting helpers ──────────────────────────────────────────────────

test('fmtMoney / fmtSignedDollars', () => {
  assert.strictEqual(fmtMoney(1234.5), '1,234.50');
  assert.strictEqual(fmtMoney(-5), '-5.00');
  assert.strictEqual(fmtSignedDollars(500), '$500.00');
  assert.strictEqual(fmtSignedDollars(-500), '-$500.00', 'never the malformed "$-500.00"');
  assert.strictEqual(fmtSignedDollars(0), '$0.00');
});

test('fmtAddr: builds readable lines, omits empty parts, returns null for no address', () => {
  assert.strictEqual(fmtAddr(null), null);
  assert.deepStrictEqual(
    fmtAddr({ Line1: '1 Main St', City: 'Fresno', CountrySubDivisionCode: 'CA', PostalCode: '93701' }),
    ['1 Main St', 'Fresno, CA 93701']
  );
  assert.deepStrictEqual(fmtAddr({ Line1: '1 Main St' }), ['1 Main St']);
});

test('fmtDate: formats a plain business date without any timezone conversion (CLAUDE.md DATE-vs-timestamp rule)', () => {
  assert.strictEqual(fmtDate('2026-12-06'), 'Dec 6, 2026');
  assert.strictEqual(fmtDate(null), null);
  assert.strictEqual(fmtDate('not-a-date'), 'not-a-date', 'an unparseable value is returned as-is, never invented');
});

// ── renderBrandedEstimatePdf — real render, no mocking ──────────────────

test('renderBrandedEstimatePdf: produces a valid, non-empty single-page PDF with no logo (graceful degrade)', async () => {
  const detail = extractEstimateDetail({
    Id: '1', DocNumber: 'EST-1', TxnDate: '2026-12-06',
    CustomerRef: { name: 'Test Customer' },
    Line: [{ DetailType: 'SalesItemLineDetail', Description: 'Work', Amount: 100, SalesItemLineDetail: { Qty: 1, UnitPrice: 100 } }],
    TotalAmt: 100,
  });
  const buf = await renderBrandedEstimatePdf(detail, { companyName: 'EC Construction Group', licenseNumber: '1132619' }, null);
  assert.ok(Buffer.isBuffer(buf));
  assert.ok(buf.length > 500, 'a real rendered PDF is never near-empty');
  assert.strictEqual(buf.subarray(0, 5).toString(), '%PDF-');
  const pageCount = (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  assert.strictEqual(pageCount, 1, 'a short estimate must render as exactly one page — never a stray blank extra page from the footer');
});

test('renderBrandedEstimatePdf: a long estimate spans multiple pages, each carrying its own footer, with no extra blank page', async () => {
  const lines = [];
  for (let i = 1; i <= 40; i++) {
    lines.push({ DetailType: 'SalesItemLineDetail', Description: `Line item ${i} with a reasonably long description of scope`, Amount: 100, SalesItemLineDetail: { Qty: 1, UnitPrice: 100 } });
  }
  const detail = extractEstimateDetail({ Id: '1', DocNumber: 'EST-2', Line: lines, TotalAmt: 4000 });
  const buf = await renderBrandedEstimatePdf(detail, { companyName: 'EC Construction Group' }, null);
  const pageCount = (buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  // Exact count, not merely ">= 2": this 40-item dataset is known (verified
  // empirically — it's deterministic for fixed content/margins/fonts) to
  // require precisely 2 pages of real content. The concrete bug this
  // guards against — PDFKit auto-adding a silent, otherwise-blank 3rd page
  // the moment the footer writes into the bottom margin band — would push
  // this count to 3; the fix (temporarily zeroing doc.page.margins.bottom
  // for the footer's own two .text() calls) is what keeps it at exactly 2.
  assert.strictEqual(pageCount, 2, 'must be exactly the pages the content needs — no phantom blank page from the footer');
});

test('renderBrandedEstimatePdf: a long customer name AND a long project name both render without throwing, with the enlarged logo (the exact overlap bug class fixed December 2026)', async () => {
  const detail = extractEstimateDetail({
    Id: '1', DocNumber: 'HNDF-EST-10441', TxnDate: '2026-12-06',
    CustomerRef: { name: 'Deena Novak and Family Trust:Complete Kitchen and Primary Bathroom Remodel - Full Scope Renovation Including Structural Work' },
    BillAddr: { Line1: '1234 Very Long Residential Street Name Boulevard', City: 'Sacramento', CountrySubDivisionCode: 'CA', PostalCode: '95814' },
    Line: [{ DetailType: 'SalesItemLineDetail', Description: 'Work', Amount: 9500, SalesItemLineDetail: { Qty: 1, UnitPrice: 9500 } }],
    TotalAmt: 9500,
  });
  assert.strictEqual(detail.customerName, 'Deena Novak and Family Trust');
  assert.ok(detail.projectName.length > 40, 'the long project name must survive extraction, not be truncated/dropped');

  // A real (fake, 1x1 PNG) logo buffer, proving the enlarged LOGO_HEIGHT
  // path renders without throwing — not just the no-logo degrade path the
  // existing "no logo" test already covers.
  const fakePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const buf = await renderBrandedEstimatePdf(detail, { companyName: 'EC Construction Group', licenseNumber: '1132619' }, fakePng);
  assert.ok(Buffer.isBuffer(buf));
  assert.ok(buf.length > 500);
  assert.strictEqual(buf.subarray(0, 5).toString(), '%PDF-');
});

test('renderBrandedEstimatePdf: never throws on an estimate with no line items at all', async () => {
  const detail = extractEstimateDetail({ Id: '1' });
  const buf = await renderBrandedEstimatePdf(detail, { companyName: 'EC Construction Group' }, null);
  assert.ok(Buffer.isBuffer(buf));
  assert.ok(buf.length > 200);
});
