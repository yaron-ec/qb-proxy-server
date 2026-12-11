/* eslint-disable no-undef */
'use strict';

/**
 * r2ClientFilename.test.js — pure unit coverage for the December 2026
 * "professional filename" fix to lib/r2Client.js#getSignedDownloadUrl.
 *
 * Previously EVERY estimate's signed download URL derived its presented
 * filename from the storage key's own last path segment
 * ("estimates/<id>/estimate.pdf" -> the generic literal "estimate.pdf"
 * for every single estimate, regardless of which customer or estimate
 * number it actually was). getSignedDownloadUrl now accepts an optional
 * override filename (e.g. "EC-Construction-Group-Deena-Novak-
 * HNDF-EST-10441.pdf", built by lib/brandedEstimatePdf.js#buildPdfFilename)
 * and falls back to the pre-existing key-derived behavior when none is
 * given, so every OTHER existing caller is unaffected.
 *
 * Stubs the AWS SDK presigner's getSignedUrl so no real network call or
 * real R2/S3 credential is needed — this only proves the exact
 * ResponseContentDisposition header r2Client builds, the one thing a
 * real signed-URL round trip can't be asserted against without live
 * credentials.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function stubModuleByName(moduleName, exportsObj) {
  const p = require.resolve(moduleName);
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

function freshR2Client(capturedCommands) {
  delete require.cache[require.resolve(path.join(ROOT, 'lib/r2Client'))];
  const unstubPresigner = stubModuleByName('@aws-sdk/s3-request-presigner', {
    getSignedUrl: async (client, command) => { capturedCommands.push(command); return 'https://signed.example.com/x?sig=abc'; },
  });
  const prevEnv = { ...process.env };
  process.env.R2_ACCOUNT_ID = 'test-account';
  process.env.R2_ACCESS_KEY_ID = 'test-key';
  process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
  process.env.R2_BUCKET_NAME = 'test-bucket';
  const mod = require(path.join(ROOT, 'lib/r2Client'));
  return {
    mod,
    cleanup: () => {
      unstubPresigner();
      process.env = prevEnv;
      delete require.cache[require.resolve(path.join(ROOT, 'lib/r2Client'))];
    },
  };
}

test('getSignedDownloadUrl: with an override filename, both inline and attachment dispositions present it', async () => {
  const captured = [];
  const { mod, cleanup } = freshR2Client(captured);
  try {
    await mod.getSignedDownloadUrl('estimates/qb-42/estimate.pdf', 'inline', 'EC-Construction-Group-Deena-Novak-HNDF-EST-10441.pdf');
    await mod.getSignedDownloadUrl('estimates/qb-42/estimate.pdf', 'attachment', 'EC-Construction-Group-Deena-Novak-HNDF-EST-10441.pdf');
    assert.strictEqual(captured.length, 2);
    assert.ok(captured[0].input.ResponseContentDisposition.includes('EC-Construction-Group-Deena-Novak-HNDF-EST-10441.pdf'));
    assert.ok(captured[0].input.ResponseContentDisposition.startsWith('inline'));
    assert.ok(captured[1].input.ResponseContentDisposition.includes('EC-Construction-Group-Deena-Novak-HNDF-EST-10441.pdf'));
    assert.ok(captured[1].input.ResponseContentDisposition.startsWith('attachment'));
  } finally { cleanup(); }
});

test('getSignedDownloadUrl: with no override, falls back to the key-derived filename (every other existing caller unaffected)', async () => {
  const captured = [];
  const { mod, cleanup } = freshR2Client(captured);
  try {
    await mod.getSignedDownloadUrl('uploads/2026/12/signnow-contract.pdf', 'attachment');
    assert.strictEqual(captured.length, 1);
    assert.ok(captured[0].input.ResponseContentDisposition.includes('signnow-contract.pdf'));
  } finally { cleanup(); }
});

test('getSignedDownloadUrl: an override filename is sanitized the same way an upload filename already is', async () => {
  const captured = [];
  const { mod, cleanup } = freshR2Client(captured);
  try {
    await mod.getSignedDownloadUrl('estimates/qb-42/estimate.pdf', 'attachment', 'EC Construction Group / Deena Novak.pdf');
    assert.ok(!/[\s/]/.test(captured[0].input.ResponseContentDisposition.match(/filename="([^"]+)"/)[1]));
  } finally { cleanup(); }
});
