/* eslint-disable no-undef */
'use strict';

/**
 * serverDriftRepairWiring.test.js — source-level proof (server.js has
 * top-level side effects and is not directly requirable) that the
 * follow-up/appointment drift repair runs once at boot, after the token
 * load, with apply:true, wrapped in try/catch so a failure there can
 * never block the server from starting — and that it never closes the
 * live server pool.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('server.js calls followUpAppointmentDriftRepair.runRepair({ apply: true }) once at boot, non-blocking', () => {
  const idx = SOURCE.indexOf("require('./lib/followUpAppointmentDriftRepair').runRepair(");
  assert.ok(idx > -1, 'expected server.js to call the shared drift-repair function on boot');

  const block = SOURCE.slice(Math.max(0, idx - 300), idx + 300);
  assert.ok(/try\s*{[\s\S]*followUpAppointmentDriftRepair/.test(block), 'the call must be inside a try block');
  assert.ok(/apply:\s*true/.test(block), 'the boot call must actually apply confirmed fixes, not just report');
  assert.ok(/catch \(e\) {\s*console\.error\('\[proxy\] Follow-up\/appointment drift repair failed \(non-blocking\)/.test(SOURCE), 'a failure must be caught and logged, never thrown');

  const tokenLoadIdx = SOURCE.indexOf('Startup token load failed');
  assert.ok(tokenLoadIdx > -1 && tokenLoadIdx < idx, 'the repair must run after the QB token-load step');
});

test('the drift-repair call never calls pool.end() — it must never close the live server pool', () => {
  const idx = SOURCE.indexOf("require('./lib/followUpAppointmentDriftRepair').runRepair(");
  const block = SOURCE.slice(idx, idx + 300);
  assert.ok(!/pool\.end/.test(block));
});
