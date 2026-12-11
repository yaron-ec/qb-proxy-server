/* eslint-disable no-undef */
/**
 * brandedEstimatePdf — generates the CRM's OWN branded EC Construction
 * Group estimate PDF from the QuickBooks Estimate's real data, replacing
 * the raw QuickBooks-generated PDF that lib/estimatePdfSync.js previously
 * fetched and stored verbatim (December 2026 — "the document is still the
 * standard QuickBooks-generated estimate PDF" follow-up request).
 *
 * Design, explicitly per the request's own constraints:
 *   - QuickBooks remains the ONE accounting data source. This module makes
 *     exactly one additional, read-only QuickBooks call per estimate
 *     (GET /estimate/:id — a plain JSON read, cheaper than the PDF-render
 *     endpoint it replaces) through the SAME canonical, circuit-breaker-
 *     protected qbApiRequest path every other QuickBooks call in this
 *     codebase already uses. It never writes to QuickBooks, never changes
 *     a QuickBooks template, credential, or synchronization write path —
 *     server.js's runQbEstimateSyncInner, lib/qbSyncTrigger.js, and
 *     lib/leadEstimateSync.js are completely untouched by this feature.
 *   - Every financial/contractual figure on the rendered PDF comes
 *     directly from that one QuickBooks Estimate object — line items,
 *     quantities, prices, discounts, tax, total, customer/project address,
 *     and the customer-facing memo (terms/notes). Nothing is invented: a
 *     field QuickBooks doesn't carry for this estimate (e.g. no
 *     CustomerMemo) is simply omitted, never fabricated or guessed.
 *   - Only the BRANDING (logo, navy/gold palette, company name, CSLB
 *     license number, contact info/website) comes from this installation's
 *     own configuration (lib/companyConfig.js / the official logo asset) —
 *     never per-estimate data.
 *
 * Output is a Buffer (the finished PDF bytes), stored by
 * lib/estimatePdfSync.js at the exact same R2 key/pdf_status lifecycle the
 * raw-QB-PDF flow already used — View/Download/Retry, authorization, and
 * the "stuck Saving PDF…" reliability fixes from the prior pass are all
 * unaffected; only what gets rendered into that one stored file changed.
 */
'use strict';

const PDFDocument = require('pdfkit');
const crmUrl = require('./crmUrl');

const NAVY = '#0B2D5C';
const GOLD = '#C9A227';
const INK = '#1A1A1A';
const MUTED = '#5B6472';
const LIGHT_ROW = '#F4F6F9';
const PAGE_MARGIN = 50;

// Bump this whenever the branded template's visual output changes
// materially — server.js's backfill filter re-processes any 'ready' row
// whose stored pdf_rendering_version is below this, so an existing,
// already-branded PDF is regenerated under the new look exactly once, and
// a row already at the current version is never touched again.
const BRANDED_PDF_VERSION = 1;

/**
 * Fetches the full QuickBooks Estimate object (plain JSON, never the
 * pre-rendered PDF) through the canonical qbApiRequest path. `qbApiRequest`
 * is injected exactly like lib/estimatePdfSync.js's own PDF-fetch call, so
 * this module has no QuickBooks-connection dependency of its own.
 *
 * Returns one of:
 *   { ok: true, estimate: <raw QB Estimate object> }
 *   { ok: false, reason: '...' }
 *   { ok: false, skipped: true, reason: 'circuit_open' }  — never a real failure
 *
 * CONFIRMED PRODUCTION BUG, found and fixed via live Railway logs during
 * the December 2026 "regenerate all existing estimate PDFs" backfill (the
 * first time this call path ever ran against real traffic at volume — the
 * narrow pre-backfill needsPdf filter meant it had been silently
 * unexercised since this module first shipped): `qbApiRequest` (a non-raw,
 * JSON call) ALREADY reads and parses the response body itself before
 * returning (lib/qbTokenManager.js's own `const text = await res.text()` /
 * `json = JSON.parse(text)`, returned as `result.text`/`result.json`) —
 * calling `res.json()`/`res.text()` again on that SAME, already-consumed
 * Response object threw `TypeError: Body is unusable: Body has already
 * been read` on every single real call, 100% failure, zero successes,
 * confirmed against 204 real estimates in one tick. Fixed by reading the
 * already-parsed `result.json`/`result.text` fields instead of re-reading
 * `res` — falling back to reading `res` directly only when a caller
 * (every existing unit test's hand-rolled fake `qbApiRequest`) doesn't
 * provide those pre-parsed fields at all, so no existing test needed to
 * change shape for this fix.
 */
async function fetchFullQbEstimate({ qbEstimateId, qbApiRequest, qbApiBase, qbEnvironment }) {
  if (!qbEstimateId) return { ok: false, reason: 'no_qb_estimate_id' };
  let result;
  try {
    result = await qbApiRequest(qbEnvironment, (t) => `${qbApiBase}/${t.realm_id}/estimate/${qbEstimateId}?minorversion=65`);
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  const res = result.res;
  if (res.status === 'circuit_open') return { ok: false, skipped: true, reason: 'circuit_open' };
  if (!res.ok) {
    const errText = result.text !== undefined ? result.text : await res.text().catch(() => '');
    return { ok: false, reason: `qb_estimate_fetch_failed_${res.status}: ${String(errText).slice(0, 150)}` };
  }
  let body = result.json;
  if (body === undefined) {
    try { body = await res.json(); } catch (e) { return { ok: false, reason: 'invalid_json_response: ' + e.message }; }
  }
  const estimate = (body && body.Estimate) || body;
  if (!estimate || !estimate.Id) return { ok: false, reason: 'estimate_not_found_in_response' };
  return { ok: true, estimate };
}

/**
 * Fetches QuickBooks' own pre-rendered PDF for an estimate — the exact
 * raw-PDF call this module's branded rendering replaced as the estimate's
 * PRIMARY document, kept here solely so the ORIGINAL can still be archived
 * separately (never overwritten by a later branded regeneration) per the
 * explicit "retain the original PDFs separately" requirement. Never writes
 * to QuickBooks; a plain, read-only GET through the same canonical,
 * circuit-breaker-protected qbApiRequest path every other QB call uses.
 *
 * Returns one of:
 *   { ok: true, buffer: <Buffer> }
 *   { ok: false, reason: '...' }
 *   { ok: false, skipped: true, reason: 'circuit_open' }  — never a real failure
 */
async function fetchOriginalQbPdfBuffer({ qbEstimateId, qbApiRequest, qbApiBase, qbEnvironment }) {
  if (!qbEstimateId) return { ok: false, reason: 'no_qb_estimate_id' };
  let pdfRes;
  try {
    const result = await qbApiRequest(qbEnvironment,
      (t) => `${qbApiBase}/${t.realm_id}/estimate/${qbEstimateId}/pdf?minorversion=65`,
      { headers: { Accept: 'application/pdf' }, raw: true });
    pdfRes = result.res;
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  if (pdfRes.status === 'circuit_open') return { ok: false, skipped: true, reason: 'circuit_open' };
  if (!pdfRes.ok) {
    const errText = await pdfRes.text().catch(() => '');
    return { ok: false, reason: `qb_original_pdf_fetch_failed_${pdfRes.status}: ${String(errText).slice(0, 150)}` };
  }
  const buffer = Buffer.from(await pdfRes.arrayBuffer());
  if (!buffer || buffer.length === 0) return { ok: false, reason: 'empty_original_pdf_response' };
  return { ok: true, buffer };
}

function originalStorageKeyFor(qbEstimateId) {
  return `estimates/${qbEstimateId}/original.pdf`;
}

function fmtMoney(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Signed dollar amount for the totals block ("-$500.00", never "$-500.00"). */
function fmtSignedDollars(n) {
  const v = Number(n) || 0;
  return v < 0 ? `-$${fmtMoney(Math.abs(v))}` : `$${fmtMoney(v)}`;
}

function fmtAddr(addr) {
  if (!addr) return null;
  const lines = [addr.Line1, addr.Line2, addr.Line3].filter(Boolean);
  const cityStateZip = [addr.City, [addr.CountrySubDivisionCode, addr.PostalCode].filter(Boolean).join(' ')]
    .filter(Boolean).join(', ');
  if (cityStateZip) lines.push(cityStateZip);
  return lines.length ? lines : null;
}

function fmtDate(d) {
  if (!d) return null;
  // QuickBooks TxnDate is a plain YYYY-MM-DD business date — never run
  // through a timezone conversion (CLAUDE.md's own DATE-vs-timestamp rule).
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d));
  if (!m) return String(d);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

/**
 * Pure function: normalizes a raw QuickBooks Estimate object into the
 * shape renderBrandedEstimatePdf() draws from. Every field is read
 * directly off the real QB object — never derived from amount/customer
 * heuristics, never backfilled with a placeholder. A field QuickBooks
 * doesn't have for this estimate is simply absent from the returned shape
 * (the renderer omits it), per the explicit "never invent missing
 * information" requirement.
 */
function extractEstimateDetail(qbEstimate) {
  const e = qbEstimate || {};
  const lines = Array.isArray(e.Line) ? e.Line : [];

  const items = [];
  let subtotal = null;
  let discountTotal = 0;
  for (const line of lines) {
    const amount = Number(line.Amount) || 0;
    if (line.DetailType === 'SalesItemLineDetail') {
      const d = line.SalesItemLineDetail || {};
      items.push({
        description: line.Description || d.ItemRef?.name || '',
        qty: d.Qty != null ? Number(d.Qty) : null,
        unitPrice: d.UnitPrice != null ? Number(d.UnitPrice) : null,
        amount,
      });
    } else if (line.DetailType === 'DescriptionOnly' && line.Description) {
      // A pure narrative line (common for a "scope of work" paragraph
      // Handoff pushes as its own line) — shown as its own row, no
      // qty/price/amount columns since QuickBooks carries none for it.
      items.push({ description: line.Description, qty: null, unitPrice: null, amount: null, narrative: true });
    } else if (line.DetailType === 'SubTotalLineDetail') {
      subtotal = amount;
    } else if (line.DetailType === 'DiscountLineDetail') {
      discountTotal += amount;
    }
  }
  // Fall back to summing item lines when QuickBooks didn't include an
  // explicit SubTotalLineDetail line (not every estimate has one) —
  // arithmetic on the SAME real line amounts, never a guessed figure.
  if (subtotal == null) {
    subtotal = items.reduce((sum, it) => sum + (it.amount || 0), 0);
  }

  const taxTotal = e.TxnTaxDetail?.TotalTax != null ? Number(e.TxnTaxDetail.TotalTax) : null;
  const total = e.TotalAmt != null ? Number(e.TotalAmt) : null;

  const billAddr = fmtAddr(e.BillAddr);
  const shipAddr = fmtAddr(e.ShipAddr);
  const sameAddr = billAddr && shipAddr && billAddr.join('|') === shipAddr.join('|');

  return {
    qbEstimateId: e.Id || null,
    estimateNumber: e.DocNumber || null,
    estimateDate: e.TxnDate || null,
    customerName: e.CustomerRef?.name || null,
    billAddr,
    projectAddr: sameAddr ? null : shipAddr,
    items,
    subtotal,
    discountTotal: discountTotal || null,
    taxTotal,
    total,
    // Customer-facing memo only (PrivateNote is internal and must never
    // appear on a document the customer receives).
    memo: e.CustomerMemo?.value || null,
    currency: e.CurrencyRef?.value || 'USD',
  };
}

const LOGO_FETCH_TIMEOUT_MS = 5000;

/**
 * Best-effort logo fetch — a failure here degrades to a text-only header,
 * never blocks PDF generation. Bounded with an explicit timeout so a
 * slow/unreachable host (a blocked sandbox, a network hiccup) can never
 * stall PDF generation indefinitely — it degrades exactly like any other
 * fetch failure.
 */
async function fetchLogoBuffer() {
  try {
    const url = `${crmUrl.getCrmBaseUrl()}/email-logo.png`;
    const res = await fetch(url, { signal: AbortSignal.timeout(LOGO_FETCH_TIMEOUT_MS) });
    if (!res.ok) return null;
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch (e) {
    console.warn('[brandedEstimatePdf] logo fetch failed (non-fatal, rendering text-only header):', e.message);
    return null;
  }
}

function drawHeader(doc, { companyName, licenseNumber, phone, email, website }, logoBuffer) {
  const top = PAGE_MARGIN;
  let textLeft = PAGE_MARGIN;
  if (logoBuffer) {
    try {
      doc.image(logoBuffer, PAGE_MARGIN, top, { height: 46 });
      textLeft = PAGE_MARGIN + 150;
    } catch (e) {
      console.warn('[brandedEstimatePdf] logo image embed failed (non-fatal):', e.message);
    }
  }
  doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(16).text(companyName || 'EC Construction Group', textLeft, top, { width: 300 });
  doc.fillColor(MUTED).font('Helvetica').fontSize(9);
  const contactLines = [];
  if (licenseNumber) contactLines.push(`California CSLB #${licenseNumber}`);
  if (phone) contactLines.push(phone);
  if (email) contactLines.push(email);
  if (website) contactLines.push(website);
  doc.text(contactLines.join('  •  '), textLeft, top + 22, { width: 350 });

  doc.font('Helvetica-Bold').fontSize(22).fillColor(NAVY)
    .text('ESTIMATE', 0, top, { align: 'right', width: doc.page.width - PAGE_MARGIN * 2 + PAGE_MARGIN });

  doc.moveTo(PAGE_MARGIN, top + 58).lineTo(doc.page.width - PAGE_MARGIN, top + 58).lineWidth(2).strokeColor(GOLD).stroke();
  return top + 72;
}

function drawMeta(doc, y, detail) {
  const colWidth = (doc.page.width - PAGE_MARGIN * 2) / 2;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text('Customer', PAGE_MARGIN, y);
  doc.font('Helvetica').fontSize(10).fillColor(INK);
  let cy = y + 14;
  if (detail.customerName) { doc.text(detail.customerName, PAGE_MARGIN, cy); cy += 13; }
  if (detail.billAddr) { for (const l of detail.billAddr) { doc.text(l, PAGE_MARGIN, cy); cy += 13; } }

  let ry = y;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text('Estimate #', PAGE_MARGIN + colWidth, ry);
  doc.font('Helvetica').fontSize(10).text(detail.estimateNumber || '—', PAGE_MARGIN + colWidth + 90, ry);
  ry += 15;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text('Date', PAGE_MARGIN + colWidth, ry);
  doc.font('Helvetica').fontSize(10).text(fmtDate(detail.estimateDate) || '—', PAGE_MARGIN + colWidth + 90, ry);
  ry += 15;

  if (detail.projectAddr) {
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text('Project Address', PAGE_MARGIN + colWidth, ry);
    ry += 14;
    doc.font('Helvetica').fontSize(10);
    for (const l of detail.projectAddr) { doc.text(l, PAGE_MARGIN + colWidth, ry); ry += 13; }
  }

  return Math.max(cy, ry) + 16;
}

function drawLineItemsTable(doc, y, items) {
  const left = PAGE_MARGIN;
  const width = doc.page.width - PAGE_MARGIN * 2;
  const colQty = width - 260;
  const colPrice = width - 170;
  const colAmount = width - 80;

  doc.rect(left, y, width, 22).fill(NAVY);
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(9);
  doc.text('Description', left + 8, y + 6);
  doc.text('Qty', left + colQty, y + 6, { width: 60, align: 'right' });
  doc.text('Rate', left + colPrice, y + 6, { width: 70, align: 'right' });
  doc.text('Amount', left + colAmount, y + 6, { width: 72, align: 'right' });
  let cursorY = y + 22;

  doc.font('Helvetica').fontSize(9.5);
  items.forEach((item, idx) => {
    const descWidth = item.narrative ? width - 16 : colQty - 16;
    const descHeight = doc.heightOfString(item.description || '', { width: descWidth });
    const rowHeight = Math.max(20, descHeight + 8);

    if (cursorY + rowHeight > doc.page.height - PAGE_MARGIN - 40) {
      doc.addPage();
      cursorY = PAGE_MARGIN;
    }
    if (idx % 2 === 1) doc.rect(left, cursorY, width, rowHeight).fill(LIGHT_ROW);

    doc.fillColor(INK);
    doc.text(item.description || '', left + 8, cursorY + 5, { width: descWidth });
    if (!item.narrative) {
      doc.text(item.qty != null ? String(item.qty) : '', left + colQty, cursorY + 5, { width: 60, align: 'right' });
      doc.text(item.unitPrice != null ? fmtMoney(item.unitPrice) : '', left + colPrice, cursorY + 5, { width: 70, align: 'right' });
      doc.text(item.amount != null ? fmtMoney(item.amount) : '', left + colAmount, cursorY + 5, { width: 72, align: 'right' });
    }
    cursorY += rowHeight;
  });

  doc.moveTo(left, cursorY).lineTo(left + width, cursorY).lineWidth(0.5).strokeColor('#D0D5DD').stroke();
  return cursorY + 10;
}

function drawTotals(doc, y, detail) {
  const width = doc.page.width - PAGE_MARGIN * 2;
  const labelX = PAGE_MARGIN + width - 220;
  const valueX = PAGE_MARGIN + width - 90;
  let cursorY = y;

  const row = (label, value, opts = {}) => {
    doc.font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(opts.bold ? 11 : 10).fillColor(opts.bold ? NAVY : INK);
    doc.text(label, labelX, cursorY, { width: 120 });
    doc.text(fmtSignedDollars(value), valueX, cursorY, { width: 90, align: 'right' });
    cursorY += opts.bold ? 20 : 16;
  };

  if (detail.subtotal != null) row('Subtotal', detail.subtotal);
  if (detail.discountTotal) row('Discount', detail.discountTotal);
  if (detail.taxTotal != null && detail.taxTotal !== 0) row('Tax', detail.taxTotal);
  doc.moveTo(labelX, cursorY).lineTo(valueX + 90, cursorY).lineWidth(1).strokeColor(GOLD).stroke();
  cursorY += 8;
  if (detail.total != null) row('Total', detail.total, { bold: true });

  return cursorY + 16;
}

function drawTerms(doc, y, detail) {
  if (!detail.memo) return y;
  const width = doc.page.width - PAGE_MARGIN * 2;
  if (y + 60 > doc.page.height - PAGE_MARGIN - 40) { doc.addPage(); y = PAGE_MARGIN; }
  doc.font('Helvetica-Bold').fontSize(10).fillColor(NAVY).text('Notes & Terms', PAGE_MARGIN, y);
  doc.font('Helvetica').fontSize(9).fillColor(INK).text(detail.memo, PAGE_MARGIN, y + 14, { width });
  return y + 14 + doc.heightOfString(detail.memo, { width }) + 16;
}

function drawFooter(doc, branding) {
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(range.start + i);
    const lineY = doc.page.height - PAGE_MARGIN + 6;
    doc.moveTo(PAGE_MARGIN, lineY).lineTo(doc.page.width - PAGE_MARGIN, lineY).lineWidth(1).strokeColor(GOLD).stroke();
    // PDFKit auto-adds a NEW page the instant any .text() call's target y
    // falls within/below the page's bottom margin band — true even for an
    // explicit (x, y) call, and even when that y is still on-page. Writing
    // a footer there at all requires temporarily zeroing the margin so the
    // page-break check never fires; restored immediately after. Without
    // this, the footer silently lands on a phantom, otherwise-blank extra
    // page instead of the page it was meant for (reproduced and confirmed
    // during this feature's own build, before shipping).
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(8).fillColor(MUTED);
    const left = [branding.companyName, branding.website].filter(Boolean).join('  •  ');
    doc.text(left, PAGE_MARGIN, lineY + 6, { width: 300, lineBreak: false });
    doc.text(`Page ${i + 1} of ${range.count}`, doc.page.width - PAGE_MARGIN - 150, lineY + 6, { width: 150, align: 'right', lineBreak: false });
    doc.page.margins.bottom = savedBottom;
  }
}

/**
 * Renders the branded PDF and resolves with its bytes as a Buffer.
 * `branding` = { companyName, licenseNumber, phone, email, website }.
 */
function renderBrandedEstimatePdf(detail, branding, logoBuffer) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'LETTER', margin: PAGE_MARGIN, bufferPages: true });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      let y = drawHeader(doc, branding, logoBuffer);
      y = drawMeta(doc, y, detail);
      y = drawLineItemsTable(doc, y, detail.items);
      y = drawTotals(doc, y, detail);
      drawTerms(doc, y, detail);
      drawFooter(doc, branding);

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

module.exports = {
  fetchFullQbEstimate,
  extractEstimateDetail,
  fetchLogoBuffer,
  renderBrandedEstimatePdf,
  fetchOriginalQbPdfBuffer,
  originalStorageKeyFor,
  BRANDED_PDF_VERSION,
  // Pure formatting helpers — exported for direct unit coverage.
  fmtMoney,
  fmtSignedDollars,
  fmtAddr,
  fmtDate,
};
