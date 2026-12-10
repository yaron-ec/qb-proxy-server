/* eslint-disable no-undef */
'use strict';

/**
 * serverHolidaySeedWiring.test.js — source-level proof (server.js has
 * top-level side effects and is not directly requirable — same
 * constraint as test/qbLegacyWriteRouteSecurity.test.js) that the
 * holiday-campaign seed runs once at boot, after token load, wrapped in
 * try/catch so a failure there can never block the server from starting.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('server.js calls ensureHolidayCampaignSeeded once at boot, non-blocking', () => {
  const idx = SOURCE.indexOf('ensureHolidayCampaignSeeded');
  assert.ok(idx > -1, 'expected server.js to call the shared holiday-campaign seed function on boot');

  const block = SOURCE.slice(Math.max(0, idx - 300), idx + 200);
  assert.ok(/try\s*{[\s\S]*ensureHolidayCampaignSeeded/.test(block), 'the call must be inside a try block');
  assert.ok(/catch \(e\) {\s*console\.error\('\[proxy\] Holiday campaign seed failed \(non-blocking\)/.test(SOURCE), 'a failure must be caught and logged, never thrown');

  // Must run after the QB token load, same boot-time ordering convention
  // every other one-time startup step in this file already follows.
  const tokenLoadIdx = SOURCE.indexOf('Startup token load failed');
  assert.ok(tokenLoadIdx > -1 && tokenLoadIdx < idx, 'the seed must run after the QB token-load step');
});

test('the seed call never calls db.pool.end() — it must never close the live server pool', () => {
  const idx = SOURCE.indexOf('ensureHolidayCampaignSeeded');
  const block = SOURCE.slice(idx, idx + 300);
  assert.ok(!/pool\.end/.test(block));
});
