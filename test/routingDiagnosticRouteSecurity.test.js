/* eslint-disable no-undef */
'use strict';

/**
 * routingDiagnosticRouteSecurity.test.js — source-level proof that
 * server.js mounts the /routing diagnostic router (routes/routingDiagnostic.js)
 * behind requireProxySecretOrRole('admin'), not the unrestricted
 * requireProxySecret it used before the December 2026 safety-review fix,
 * and not the ('admin', 'manager') variant that same fix originally used
 * (narrowed to admin-only once the ownership policy made manager's access
 * scoped, not unrestricted — this router's own searches/dumps have no
 * ownership scoping of any kind, by design).
 *
 * December 2026 finding: requireProxySecret accepts EITHER the
 * server-to-server X-Proxy-Secret header OR any valid Railway JWT, with no
 * role check on the JWT path — the exact same gap qbRouteAuth.js was built
 * to close for the legacy QB proxy routes. Every route in
 * routes/routingDiagnostic.js (GET /lead-search, GET /daily-diagnostic,
 * POST /backfill-geocodes, POST /reconcile-addresses, GET /reconcile-status)
 * is a debugging/ops tool, never a routine sales_rep-facing feature, so any
 * authenticated role being able to reach it (e.g. GET /routing/lead-search?name=...
 * to bulk-dump any lead by substring match) was a real, unintended
 * exposure — confirmed via code read, independent of this test.
 *
 * server.js has top-level side effects (process.exit on missing
 * ENCRYPTION_KEY, app.listen, cron registration) and is not a requirable
 * module, so — same convention as test/qbLegacyWriteRouteSecurity.test.js —
 * this asserts against the actual shipped source text. The real BEHAVIOR of
 * the role gate itself is already covered by test/qbRouteAuth.test.js
 * (same shared lib/qbRouteAuth.js#requireProxySecretOrRole implementation).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('/routing diagnostic mount uses requireProxySecretOrRole(\'admin\'), never the unrestricted requireProxySecret and never a broader role list', () => {
  const re = /app\.use\('\/routing',\s*(.+?),\s*require\('\.\/routes\/routingDiagnostic'\)\)/;
  const m = SOURCE.match(re);
  assert.ok(m, 'expected to find the /routing diagnostic mount in server.js');
  assert.match(m[1], /^requireProxySecretOrRole\('admin'\)$/, 'must be admin-only — this router has no per-lead ownership scoping of its own, so any broader role would bypass the manager-scoped ownership policy');
});

test('/api/v1/routing (the real, sales-rep-facing Daily Map feature) is NOT behind requireProxySecretOrRole — it stays reachable by every authenticated role, scoped internally instead', () => {
  const re = /app\.use\('\/api\/v1\/routing',\s*require\('\.\/routes\/routing'\)\)/;
  assert.ok(SOURCE.match(re), 'the real routing feature\'s own mount must stay a plain, unrestricted requireAuth-only router — scoping is enforced inside routes/routing.js#daily-schedule itself via resolveOwnerScope, never by locking out sales_rep at the mount level');
});
