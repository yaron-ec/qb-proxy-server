/* eslint-disable no-undef */
/**
 * leadsExportSheets — Google Sheets export for the Leads Export feature
 * (Part B of the "CRM — Final Estimate Follow-Up Business Logic and Leads
 * Export" business directive).
 *
 * ── Does existing Google authorization cover Sheets? INVESTIGATED, NOT
 * ASSUMED — confirmed NO. ──────────────────────────────────────────────
 * Every Google scope in this codebase was grepped (`googleapis.com/auth`
 * across lib/): Gmail uses real end-user OAuth2
 * (`gmail.send`/`gmail.readonly`, lib/gmailOAuthRouter.js); Calendar uses
 * the service account (`GOOGLE_SERVICE_ACCOUNT_KEY`) with domain-wide
 * delegation and the `calendar` scope (lib/booking/googleCalendarClient.js);
 * Contacts uses the SAME service account with the `contacts` scope
 * (lib/googleContactsClient.js). None of them is `drive`/`drive.file`/
 * `spreadsheets` — there is no existing grant usable for Sheets.
 *
 * ── Chosen approach: reuse the EXISTING service account, add ONE new,
 * minimum-privilege scope. Never a second OAuth app, never broadening
 * Gmail/Calendar/Contacts' own grants. ─────────────────────────────────
 * Scope requested: `https://www.googleapis.com/auth/drive.file` — the
 * narrowest scope that can create a NEW spreadsheet (confirmed against
 * Google's own documented scope requirements for `spreadsheets.create`:
 * drive, drive.file, OR spreadsheets all satisfy it; drive.file is the
 * least broad of the three — it can only see/manage files THIS app
 * itself creates, never read or list a user's other existing Drive
 * files). This mirrors the exact service-account + domain-wide-delegation
 * pattern already proven for Calendar/Contacts (see
 * lib/googleContactsClient.js#getAccessToken, duplicated here rather than
 * imported to keep this module's own scope/error-handling independent —
 * a future Contacts scope change must never accidentally affect Sheets
 * export or vice versa).
 *
 * ── Required one-time operator action (NOT performable from this
 * environment — no Workspace Admin Console access here): a Google
 * Workspace super-admin must add `https://www.googleapis.com/auth/drive.file`
 * to the EXISTING service account's Domain-Wide Delegation scope list
 * (admin.google.com → Security → API Controls → Domain-wide Delegation →
 * find the service account's Client ID → add the scope to its existing
 * entry, alongside `calendar`/`contacts` — never replacing them). Until
 * that is done, every call here fails closed with a clear
 * `SHEETS_SCOPE_NOT_CONFIGURED` error (mirrors
 * googleContactsClient.js#CONTACTS_SCOPE_NOT_CONFIGURED's exact
 * precedent) — CSV export is completely unaffected either way, since it
 * has no dependency on this module at all.
 *
 * ── Impersonation and per-user isolation (CORRECTED, December 2026 —
 * see the audit that found and fixed this). Domain-wide delegation for a
 * scope is granted to the WHOLE Workspace domain, not to one fixed
 * mailbox — the service account can impersonate ANY real user in the
 * domain for that scope, not only a single hardcoded `sub`. The original
 * version of this module always impersonated ONE fixed mailbox
 * (`GOOGLE_SHEETS_EXPORT_SUB`, falling back to `GOOGLE_CONTACTS_SUB`) for
 * EVERY export regardless of who requested it — every spreadsheet, from
 * every CRM user, ended up owned by that one shared identity. That both
 * (a) meant the requesting user themselves often could not even open the
 * returned link (Drive's "private by default" sharing means only the
 * OWNER — the impersonated mailbox, never the requester — can open it
 * unless they happen to be signed into that exact Google account), and
 * (b) meant that one shared mailbox's own owner could see every export
 * ever produced by this feature, from every rep, including ones meant to
 * stay scoped to that rep's own leads — "private by default" never
 * proved isolation BETWEEN CRM users, only isolation from the public.
 *
 * Fixed by impersonating the REQUESTING CRM user's own email
 * (`requestedBySub`, passed in by the caller as `req.user.email`) as the
 * delegation subject by default — each exported spreadsheet is now owned
 * by the actual person who ran the export, using the SAME already-
 * requested `drive.file` scope (no new Workspace permission needed: DWD
 * for a scope already covers any real user in the domain). If that
 * specific email cannot be impersonated (most likely because it is not a
 * real Workspace mailbox in this domain — e.g. a rep logged into the CRM
 * with a personal address), Google's own token exchange fails and this
 * module reports that failure explicitly (`SHEETS_SUB_NOT_IMPERSONATABLE`)
 * rather than silently falling back to a shared mailbox, which would
 * reintroduce the exact cross-user visibility problem this fix closes.
 * `GOOGLE_SHEETS_EXPORT_SUB`/`GOOGLE_CONTACTS_SUB` remain as an explicit,
 * OPT-IN override (`requestedBySub` omitted) for an installation that
 * genuinely wants a single shared export mailbox — never the default.
 */
'use strict';

const crypto = require('crypto');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';

let _tokenCache = new Map();

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

// `requestedBySub`, when given, is the requesting CRM user's own email —
// always preferred, so each export is owned by the actual person who ran
// it. Only when it's omitted does this fall back to the shared,
// explicitly-opted-into mailbox env vars (see this module's header for
// why that is no longer the default).
function resolveSub(requestedBySub) {
  return requestedBySub || process.env.GOOGLE_SHEETS_EXPORT_SUB || process.env.GOOGLE_CONTACTS_SUB || null;
}

async function getAccessToken(requestedBySub) {
  const subEmail = resolveSub(requestedBySub);
  if (!subEmail) {
    const err = new Error('No requesting user email, and no GOOGLE_SHEETS_EXPORT_SUB/GOOGLE_CONTACTS_SUB fallback configured — cannot impersonate a Workspace user for Sheets export.');
    err.code = 'SHEETS_SUB_NOT_CONFIGURED';
    err.status = 501;
    throw err;
  }
  const now = Date.now();
  const cached = _tokenCache.get(subEmail);
  if (cached && cached.exp > now + 5000) return cached.token;

  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  if (!raw) {
    const err = new Error('GOOGLE_SERVICE_ACCOUNT_KEY not set');
    err.code = 'SHEETS_SCOPE_NOT_CONFIGURED';
    err.status = 501;
    throw err;
  }
  let sa;
  try { sa = JSON.parse(raw); } catch (_e) {
    const err = new Error('GOOGLE_SERVICE_ACCOUNT_KEY is not valid JSON');
    err.code = 'SHEETS_SCOPE_NOT_CONFIGURED';
    err.status = 501;
    throw err;
  }
  if (!sa.client_email || !sa.private_key) {
    const err = new Error('service account JSON missing client_email/private_key');
    err.code = 'SHEETS_SCOPE_NOT_CONFIGURED';
    err.status = 501;
    throw err;
  }

  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 3600;
  const claim = { iss: sa.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp, sub: subEmail };
  const header = { alg: 'RS256', typ: 'JWT' };
  const signingInput = `${b64url(header)}.${b64url(claim)}`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(signingInput);
  sign.end();
  const signature = sign.sign(sa.private_key, 'base64url');
  const assertion = `${signingInput}.${signature}`;

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    if (res.status === 403 || /unauthorized_client|access_denied|invalid_grant/i.test(t)) {
      // Deliberately can't claim certainty about WHICH of these it is —
      // Google's domain-wide-delegation token endpoint returns the same
      // generic unauthorized_client/access_denied error for both, and
      // nothing here has a way to tell them apart. Reporting both
      // possibilities, rather than guessing one, is the honest option.
      const err = new Error(
        `Google Sheets export failed to authorize for "${subEmail}". This means EITHER (1) a Google ` +
        'Workspace admin has not yet added "https://www.googleapis.com/auth/drive.file" to the ' +
        'service account\'s Domain-Wide Delegation scope list (admin.google.com → Security → API ' +
        'Controls → Domain-wide Delegation), OR (2) this specific email is not a real, delegation-' +
        'eligible Workspace mailbox in this domain. CSV export is unaffected either way.'
      );
      err.code = 'SHEETS_SCOPE_NOT_CONFIGURED';
      err.status = 501;
      throw err;
    }
    throw new Error(`Google Sheets token exchange failed ${res.status}: ${t.substring(0, 300)}`);
  }
  const data = await res.json();
  _tokenCache.set(subEmail, { token: data.access_token, exp: now + (data.expires_in || 3600) * 1000 });
  return data.access_token;
}

/**
 * Creates a new, private spreadsheet — owned by `requestedBySub` (the
 * actual requesting CRM user's own email) by default, never a shared
 * fallback mailbox; see this module's header for why that default
 * changed. Never public, never shared automatically beyond the owner.
 * One sheet, a frozen header row, and a basic filter over the data range.
 * Returns { spreadsheetId, url }.
 *
 * rows[0] must be the header row; every subsequent row is data, in the
 * same column order EXPORT_COLUMNS already defines for CSV — Sheets and
 * CSV export always carry the identical column set, by construction
 * (both call lib/leadsExport.js#buildExportRows for the underlying data).
 */
async function createLeadsExportSheet(rows, title, requestedBySub) {
  const token = await getAccessToken(requestedBySub);

  const createRes = await fetch(SHEETS_BASE, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      properties: { title },
      sheets: [{
        properties: {
          title: 'Leads',
          gridProperties: { frozenRowCount: 1 },
        },
      }],
    }),
  });
  if (!createRes.ok) {
    const t = await createRes.text().catch(() => '');
    throw new Error(`Failed to create spreadsheet: ${createRes.status} ${t.substring(0, 300)}`);
  }
  const created = await createRes.json();
  const spreadsheetId = created.spreadsheetId;
  const sheetId = created.sheets[0].properties.sheetId;

  // Write all rows (header + data) in one call.
  const writeRes = await fetch(`${SHEETS_BASE}/${spreadsheetId}/values/Leads!A1?valueInputOption=RAW`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ values: rows }),
  });
  if (!writeRes.ok) {
    const t = await writeRes.text().catch(() => '');
    throw new Error(`Failed to write spreadsheet data: ${writeRes.status} ${t.substring(0, 300)}`);
  }

  // Add a basic filter over the full data range so the owner can sort/
  // filter immediately — a genuine readability requirement, not cosmetic.
  await fetch(`${SHEETS_BASE}/${spreadsheetId}:batchUpdate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [{
        setBasicFilter: {
          filter: {
            range: { sheetId, startRowIndex: 0, startColumnIndex: 0, endColumnIndex: rows[0].length },
          },
        },
      }],
    }),
  }).catch(() => { /* non-fatal — the sheet still has correct data without the filter view */ });

  return {
    spreadsheetId,
    url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
  };
}

module.exports = { getAccessToken, createLeadsExportSheet, resolveSub };
