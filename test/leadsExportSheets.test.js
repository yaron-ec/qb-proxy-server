/* eslint-disable no-undef */
'use strict';

/**
 * leadsExportSheets.test.js — pure unit coverage (no real Google call) for
 * lib/leadsExportSheets.js: the not-configured error paths (no sub, no
 * service account key, invalid JSON, missing fields, and Google's own
 * "domain-wide delegation not granted" 403 response) and the happy-path
 * spreadsheet-creation flow against a faked `fetch`.
 */
const test = require('node:test');
const assert = require('node:assert');

function freshModule() {
  delete require.cache[require.resolve('../lib/leadsExportSheets')];
  return require('../lib/leadsExportSheets');
}

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) { prev[k] = process.env[k]; process.env[k] = vars[k]; }
  try { return fn(); } finally {
    for (const k of Object.keys(vars)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
  }
}

test('getAccessToken: throws SHEETS_SUB_NOT_CONFIGURED when no impersonation mailbox is set', async () => {
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: '', GOOGLE_CONTACTS_SUB: '' }, async () => {
    const m = freshModule();
    await assert.rejects(() => m.getAccessToken(), (e) => { assert.strictEqual(e.code, 'SHEETS_SUB_NOT_CONFIGURED'); return true; });
  });
});

test('getAccessToken: falls back to GOOGLE_CONTACTS_SUB when GOOGLE_SHEETS_EXPORT_SUB is unset and no requestedBySub is given', () => {
  withEnv({ GOOGLE_SHEETS_EXPORT_SUB: '', GOOGLE_CONTACTS_SUB: 'sub@example.com' }, () => {
    const m = freshModule();
    assert.strictEqual(m.resolveSub(), 'sub@example.com');
  });
});

test('resolveSub: prefers the requesting user\'s own email over BOTH shared fallback env vars — the per-user-ownership fix', () => {
  withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'shared1@example.com', GOOGLE_CONTACTS_SUB: 'shared2@example.com' }, () => {
    const m = freshModule();
    assert.strictEqual(m.resolveSub('rep@ecconstructiongroup.com'), 'rep@ecconstructiongroup.com');
  });
});

test('resolveSub: still falls back to the shared mailboxes when no requesting user email is given (explicit opt-in only)', () => {
  withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'shared1@example.com', GOOGLE_CONTACTS_SUB: 'shared2@example.com' }, () => {
    const m = freshModule();
    assert.strictEqual(m.resolveSub(undefined), 'shared1@example.com');
    assert.strictEqual(m.resolveSub(null), 'shared1@example.com');
    assert.strictEqual(m.resolveSub(''), 'shared1@example.com');
  });
});

test('createLeadsExportSheet: the JWT assertion\'s "sub" claim is the REQUESTING user\'s own email, not a shared fallback mailbox — proves each export is actually owned per-user', async () => {
  const fakeKey = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: generateTestKey() });
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'shared-mailbox@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: fakeKey }, async () => {
    const m = freshModule();
    let seenAssertionSub = null;
    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).includes('oauth2.googleapis.com')) {
        const body = new URLSearchParams(opts.body);
        const assertion = body.get('assertion');
        const claimPart = assertion.split('.')[1];
        const claim = JSON.parse(Buffer.from(claimPart, 'base64url').toString('utf8'));
        seenAssertionSub = claim.sub;
        return { ok: true, json: async () => ({ access_token: 'fake-token', expires_in: 3600 }) };
      }
      if (String(url) === 'https://sheets.googleapis.com/v4/spreadsheets') {
        return { ok: true, json: async () => ({ spreadsheetId: 'SPREADSHEET123', sheets: [{ properties: { sheetId: 0 } }] }) };
      }
      if (String(url).includes('/values/Leads!A1')) return { ok: true, json: async () => ({}) };
      if (String(url).includes(':batchUpdate')) return { ok: true, json: async () => ({}) };
      throw new Error('unexpected fetch call: ' + url);
    };
    try {
      await m.createLeadsExportSheet([['First Name'], ['Jane']], 'Leads Export 2026-12-03', 'rep@ecconstructiongroup.com');
      assert.strictEqual(seenAssertionSub, 'rep@ecconstructiongroup.com', 'the spreadsheet must be created under the REQUESTING user\'s own identity, never the shared fallback mailbox');
    } finally { global.fetch = originalFetch; }
  });
});

test('getAccessToken: throws SHEETS_SCOPE_NOT_CONFIGURED when GOOGLE_SERVICE_ACCOUNT_KEY is unset', async () => {
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: '' }, async () => {
    const m = freshModule();
    await assert.rejects(() => m.getAccessToken(), (e) => { assert.strictEqual(e.code, 'SHEETS_SCOPE_NOT_CONFIGURED'); return true; });
  });
});

test('getAccessToken: throws SHEETS_SCOPE_NOT_CONFIGURED on invalid JSON key', async () => {
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: 'not json' }, async () => {
    const m = freshModule();
    await assert.rejects(() => m.getAccessToken(), (e) => { assert.strictEqual(e.code, 'SHEETS_SCOPE_NOT_CONFIGURED'); return true; });
  });
});

test('getAccessToken: throws SHEETS_SCOPE_NOT_CONFIGURED when the key JSON is missing client_email/private_key', async () => {
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: JSON.stringify({ foo: 'bar' }) }, async () => {
    const m = freshModule();
    await assert.rejects(() => m.getAccessToken(), (e) => { assert.strictEqual(e.code, 'SHEETS_SCOPE_NOT_CONFIGURED'); return true; });
  });
});

test('getAccessToken: a 403 unauthorized_client response from Google is reported as SHEETS_SCOPE_NOT_CONFIGURED with an actionable message naming drive.file', async () => {
  const fakeKey = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: generateTestKey() });
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: fakeKey }, async () => {
    const m = freshModule();
    const originalFetch = global.fetch;
    global.fetch = async () => ({ ok: false, status: 403, text: async () => 'unauthorized_client: Client is unauthorized' });
    try {
      await assert.rejects(() => m.getAccessToken(), (e) => {
        assert.strictEqual(e.code, 'SHEETS_SCOPE_NOT_CONFIGURED');
        assert.match(e.message, /drive\.file/);
        return true;
      });
    } finally { global.fetch = originalFetch; }
  });
});

test('createLeadsExportSheet: happy path creates a spreadsheet, writes rows, sets a filter, and returns a real-looking url', async () => {
  const fakeKey = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: generateTestKey() });
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: fakeKey }, async () => {
    const m = freshModule();
    const calls = [];
    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
      calls.push({ url, opts });
      if (String(url).includes('oauth2.googleapis.com')) {
        return { ok: true, json: async () => ({ access_token: 'fake-token', expires_in: 3600 }) };
      }
      if (String(url) === 'https://sheets.googleapis.com/v4/spreadsheets') {
        return { ok: true, json: async () => ({ spreadsheetId: 'SPREADSHEET123', sheets: [{ properties: { sheetId: 0 } }] }) };
      }
      if (String(url).includes('/values/Leads!A1')) {
        return { ok: true, json: async () => ({}) };
      }
      if (String(url).includes(':batchUpdate')) {
        return { ok: true, json: async () => ({}) };
      }
      throw new Error('unexpected fetch call: ' + url);
    };
    try {
      const result = await m.createLeadsExportSheet([['First Name', 'Last Name'], ['Jane', 'Doe']], 'Leads Export 2026-12-03');
      assert.strictEqual(result.spreadsheetId, 'SPREADSHEET123');
      assert.strictEqual(result.url, 'https://docs.google.com/spreadsheets/d/SPREADSHEET123/edit');
      assert.ok(calls.some(c => String(c.url) === 'https://sheets.googleapis.com/v4/spreadsheets'), 'must call the spreadsheet-create endpoint');
      assert.ok(calls.some(c => String(c.url).includes('/values/Leads!A1')), 'must write the row data');
    } finally { global.fetch = originalFetch; }
  });
});

test('createLeadsExportSheet: auto-resizes every column and widens/wraps the Closing Reason column specifically, found by header text', async () => {
  const fakeKey = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: generateTestKey() });
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: fakeKey }, async () => {
    const m = freshModule();
    let batchUpdateBody = null;
    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).includes('oauth2.googleapis.com')) return { ok: true, json: async () => ({ access_token: 'fake-token', expires_in: 3600 }) };
      if (String(url) === 'https://sheets.googleapis.com/v4/spreadsheets') return { ok: true, json: async () => ({ spreadsheetId: 'SS1', sheets: [{ properties: { sheetId: 7 } }] }) };
      if (String(url).includes('/values/Leads!A1')) return { ok: true, json: async () => ({}) };
      if (String(url).includes(':batchUpdate')) { batchUpdateBody = JSON.parse(opts.body); return { ok: true, json: async () => ({}) }; }
      throw new Error('unexpected: ' + url);
    };
    try {
      const header = ['First Name', 'Last Name', 'Closing Reason'];
      await m.createLeadsExportSheet([header, ['Jane', 'Doe', 'Went with a competitor.']], 'title');
      assert.ok(batchUpdateBody, 'batchUpdate must be called');
      const reqs = batchUpdateBody.requests;
      assert.ok(reqs.some(r => r.setBasicFilter), 'must still set a basic filter');
      assert.ok(reqs.some(r => r.autoResizeDimensions
        && r.autoResizeDimensions.dimensions.dimension === 'COLUMNS'
        && r.autoResizeDimensions.dimensions.endIndex === header.length),
        'must auto-resize every column');
      const widen = reqs.find(r => r.updateDimensionProperties);
      assert.ok(widen, 'must widen a specific column');
      assert.strictEqual(widen.updateDimensionProperties.range.startIndex, 2, 'must target the Closing Reason column found by header text (index 2), not a hardcoded index');
      assert.strictEqual(widen.updateDimensionProperties.properties.pixelSize, 420);
      const wrap = reqs.find(r => r.repeatCell);
      assert.ok(wrap, 'must apply text wrapping');
      assert.strictEqual(wrap.repeatCell.range.startColumnIndex, 2);
      assert.strictEqual(wrap.repeatCell.cell.userEnteredFormat.wrapStrategy, 'WRAP');
    } finally { global.fetch = originalFetch; }
  });
});

test('createLeadsExportSheet: a header with no "Closing Reason" column never targets a wrong column — widen/wrap requests are simply omitted', async () => {
  const fakeKey = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: generateTestKey() });
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: fakeKey }, async () => {
    const m = freshModule();
    let batchUpdateBody = null;
    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).includes('oauth2.googleapis.com')) return { ok: true, json: async () => ({ access_token: 'fake-token', expires_in: 3600 }) };
      if (String(url) === 'https://sheets.googleapis.com/v4/spreadsheets') return { ok: true, json: async () => ({ spreadsheetId: 'SS2', sheets: [{ properties: { sheetId: 0 } }] }) };
      if (String(url).includes('/values/Leads!A1')) return { ok: true, json: async () => ({}) };
      if (String(url).includes(':batchUpdate')) { batchUpdateBody = JSON.parse(opts.body); return { ok: true, json: async () => ({}) }; }
      throw new Error('unexpected: ' + url);
    };
    try {
      await m.createLeadsExportSheet([['First Name', 'Last Name'], ['Jane', 'Doe']], 'title');
      assert.ok(!batchUpdateBody.requests.some(r => r.updateDimensionProperties || r.repeatCell));
    } finally { global.fetch = originalFetch; }
  });
});

test('createLeadsExportSheet: a failure writing data throws with the real status/body, never silently succeeds, and cleans up the orphaned spreadsheet', async () => {
  const fakeKey = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: generateTestKey() });
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: fakeKey }, async () => {
    const m = freshModule();
    const originalFetch = global.fetch;
    let deleteCalled = null;
    global.fetch = async (url, opts) => {
      if (String(url).includes('oauth2.googleapis.com')) return { ok: true, json: async () => ({ access_token: 'fake-token', expires_in: 3600 }) };
      if (String(url) === 'https://sheets.googleapis.com/v4/spreadsheets') return { ok: true, json: async () => ({ spreadsheetId: 'X', sheets: [{ properties: { sheetId: 0 } }] }) };
      if (String(url).includes('/values/Leads!A1')) return { ok: false, status: 500, text: async () => 'internal error' };
      if (String(url).includes('drive/v3/files/X') && opts && opts.method === 'DELETE') { deleteCalled = url; return { ok: true }; }
      throw new Error('unexpected: ' + url);
    };
    try {
      await assert.rejects(() => m.createLeadsExportSheet([['h'], ['v']], 'title'), /Failed to write spreadsheet data: 500/);
      assert.ok(deleteCalled, 'must attempt to clean up the orphaned spreadsheet via the Drive API');
    } finally { global.fetch = originalFetch; }
  });
});

test('createLeadsExportSheet: a disabled Sheets API at the CREATE step is reported as SHEETS_API_NOT_ENABLED with the real console link, never a generic failure', async () => {
  const fakeKey = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: generateTestKey() });
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: fakeKey }, async () => {
    const m = freshModule();
    const originalFetch = global.fetch;
    const body = JSON.stringify({ error: { code: 403, message: 'Google Sheets API has not been used in project 16651702368 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368 then retry.', status: 'PERMISSION_DENIED' } });
    global.fetch = async (url) => {
      if (String(url).includes('oauth2.googleapis.com')) return { ok: true, json: async () => ({ access_token: 'fake-token', expires_in: 3600 }) };
      if (String(url) === 'https://sheets.googleapis.com/v4/spreadsheets') return { ok: false, status: 403, text: async () => body };
      throw new Error('unexpected: ' + url);
    };
    try {
      await assert.rejects(() => m.createLeadsExportSheet([['h'], ['v']], 'title'), (e) => {
        assert.strictEqual(e.code, 'SHEETS_API_NOT_ENABLED');
        assert.strictEqual(e.status, 503);
        assert.strictEqual(e.consoleUrl, 'https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368');
        assert.strictEqual(e.service, 'sheets.googleapis.com');
        assert.match(e.message, /sheets\.googleapis\.com.*not enabled/s);
        assert.match(e.message, /console\.developers\.google\.com/);
        return true;
      });
    } finally { global.fetch = originalFetch; }
  });
});

test('createLeadsExportSheet: a disabled Sheets API at the WRITE step cleans up the orphan AND reports SHEETS_API_NOT_ENABLED', async () => {
  const fakeKey = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: generateTestKey() });
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: fakeKey }, async () => {
    const m = freshModule();
    const originalFetch = global.fetch;
    const body = JSON.stringify({ error: { message: 'Google Sheets API has not been used in project 16651702368 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368 then retry.' } });
    let deleteCalled = false;
    global.fetch = async (url, opts) => {
      if (String(url).includes('oauth2.googleapis.com')) return { ok: true, json: async () => ({ access_token: 'fake-token', expires_in: 3600 }) };
      if (String(url) === 'https://sheets.googleapis.com/v4/spreadsheets') return { ok: true, json: async () => ({ spreadsheetId: 'ORPHAN1', sheets: [{ properties: { sheetId: 0 } }] }) };
      if (String(url).includes('/values/Leads!A1')) return { ok: false, status: 403, text: async () => body };
      if (String(url).includes('drive/v3/files/ORPHAN1') && opts && opts.method === 'DELETE') { deleteCalled = true; return { ok: true }; }
      throw new Error('unexpected: ' + url);
    };
    try {
      await assert.rejects(() => m.createLeadsExportSheet([['h'], ['v']], 'title'), (e) => {
        assert.strictEqual(e.code, 'SHEETS_API_NOT_ENABLED');
        assert.match(e.message, /automatically deleted/);
        assert.strictEqual(e.orphanedSpreadsheetId, undefined, 'cleanup succeeded, so no orphan id should be reported');
        return true;
      });
      assert.ok(deleteCalled, 'must attempt Drive-API cleanup of the orphaned spreadsheet');
    } finally { global.fetch = originalFetch; }
  });
});

test('createLeadsExportSheet: when cleanup of the orphan ALSO fails, the error says so explicitly and names the orphaned spreadsheet id', async () => {
  const fakeKey = JSON.stringify({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: generateTestKey() });
  await withEnv({ GOOGLE_SHEETS_EXPORT_SUB: 'sub@example.com', GOOGLE_SERVICE_ACCOUNT_KEY: fakeKey }, async () => {
    const m = freshModule();
    const originalFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (String(url).includes('oauth2.googleapis.com')) return { ok: true, json: async () => ({ access_token: 'fake-token', expires_in: 3600 }) };
      if (String(url) === 'https://sheets.googleapis.com/v4/spreadsheets') return { ok: true, json: async () => ({ spreadsheetId: 'ORPHAN2', sheets: [{ properties: { sheetId: 0 } }] }) };
      if (String(url).includes('/values/Leads!A1')) return { ok: false, status: 500, text: async () => 'internal error' };
      if (String(url).includes('drive/v3/files/ORPHAN2') && opts && opts.method === 'DELETE') return { ok: false, status: 403, text: async () => 'insufficientFilePermissions' };
      throw new Error('unexpected: ' + url);
    };
    try {
      await assert.rejects(() => m.createLeadsExportSheet([['h'], ['v']], 'title'), (e) => {
        assert.strictEqual(e.orphanedSpreadsheetId, 'ORPHAN2');
        assert.match(e.message, /WARNING.*incomplete spreadsheet/s);
        assert.match(e.message, /ORPHAN2/);
        return true;
      });
    } finally { global.fetch = originalFetch; }
  });
});

test('probeSheetsApiReachable: a 404 for a nonexistent id means the API is enabled', async () => {
  const m = freshModule();
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 404, text: async () => 'Requested entity was not found.' });
  try {
    const result = await m.probeSheetsApiReachable('fake-token');
    assert.strictEqual(result.ok, true);
  } finally { global.fetch = originalFetch; }
});

test('probeSheetsApiReachable: a disabled-API 403 is classified, never confused with a real not-found', async () => {
  const m = freshModule();
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 403, text: async () => 'Google Sheets API has not been used in project 16651702368 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368 then retry.' });
  try {
    const result = await m.probeSheetsApiReachable('fake-token');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.error.code, 'SHEETS_API_NOT_ENABLED');
    assert.strictEqual(result.error.consoleUrl, 'https://console.developers.google.com/apis/api/sheets.googleapis.com/overview?project=16651702368');
  } finally { global.fetch = originalFetch; }
});

test('probeSheetsApiReachable: never creates or deletes anything — only ever calls GET', async () => {
  const m = freshModule();
  const originalFetch = global.fetch;
  let calledMethod = null;
  global.fetch = async (url, opts) => { calledMethod = (opts && opts.method) || 'GET'; return { ok: false, status: 404, text: async () => '' }; };
  try {
    await m.probeSheetsApiReachable('fake-token');
    assert.strictEqual(calledMethod, 'GET');
  } finally { global.fetch = originalFetch; }
});

// A real (but throwaway, test-only) RSA key is needed because
// crypto.createSign/.sign requires a structurally valid PEM private key —
// generated fresh per test run, never a fixed/committed key.
function generateTestKey() {
  const { generateKeyPairSync } = require('crypto');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  return privateKey;
}
