/* eslint-disable no-undef */
'use strict';

/**
 * rbacCampaignManager.test.js — unit coverage for
 * lib/rbac.js#requireCampaignManager (Email Campaigns feature, December
 * 2026). Mirrors test/rbacPlatformAdmin.test.js's exact structure since
 * both middlewares share the identical underlying
 * company_settings.protected_admin_emails check — kept as two
 * independently-named gates (see requireCampaignManager's own comment for
 * why), so this file proves the campaign-manager gate on its own terms
 * rather than assuming the platform-admin tests cover it.
 */
process.env.RAILWAY_JWT_SECRET = process.env.RAILWAY_JWT_SECRET || 'test-only-jwt-secret-at-least-32-chars-long';

const test = require('node:test');
const assert = require('node:assert');

function mockReqRes(user) {
  const res = {
    statusCode: null, body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  const req = { user };
  return { req, res };
}

function loadRbacWithProtectedEmails(emails) {
  const nrPath = require.resolve('../lib/notificationRecipients');
  delete require.cache[nrPath];
  require.cache[nrPath] = {
    id: nrPath, filename: nrPath, loaded: true,
    exports: { getProtectedAdminEmails: async () => new Set(emails.map((e) => e.toLowerCase())) },
  };
  delete require.cache[require.resolve('../lib/rbac')];
  return require('../lib/rbac');
}

function run(fn) {
  return new Promise((resolve) => { fn(); setImmediate(() => setImmediate(resolve)); });
}

test('requireCampaignManager: 401 when not authenticated at all', async () => {
  const rbac = loadRbacWithProtectedEmails(['yaron@ecconstructiongroup.com']);
  const { req, res } = mockReqRes(null);
  let nextCalled = false;
  await run(() => rbac.requireCampaignManager(req, res, () => { nextCalled = true; }));
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.statusCode, 401);
});

test('requireCampaignManager: 403 for a non-admin role even if email is in the protected list', async () => {
  const rbac = loadRbacWithProtectedEmails(['michelle@ecconstructiongroup.com']);
  const { req, res } = mockReqRes({ sub: 'u1', email: 'michelle@ecconstructiongroup.com', role: 'manager' });
  let nextCalled = false;
  await run(() => rbac.requireCampaignManager(req, res, () => { nextCalled = true; }));
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.statusCode, 403);
});

test('requireCampaignManager: 403 for an admin whose email is NOT one of the two configured campaign managers', async () => {
  const rbac = loadRbacWithProtectedEmails(['yaron@ecconstructiongroup.com', 'michelle@ecconstructiongroup.com']);
  const { req, res } = mockReqRes({ sub: 'u1', email: 'some.other.admin@ecconstructiongroup.com', role: 'admin' });
  let nextCalled = false;
  await run(() => rbac.requireCampaignManager(req, res, () => { nextCalled = true; }));
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.statusCode, 403, 'only Michelle and Yaron may manage/approve/send bulk email campaigns');
});

test('requireCampaignManager: passes for Yaron (admin, case-insensitive email match)', async () => {
  const rbac = loadRbacWithProtectedEmails(['yaron@ecconstructiongroup.com', 'michelle@ecconstructiongroup.com']);
  const { req, res } = mockReqRes({ sub: 'u1', email: 'Yaron@EcConstructionGroup.com', role: 'admin' });
  let nextCalled = false;
  await run(() => rbac.requireCampaignManager(req, res, () => { nextCalled = true; }));
  assert.strictEqual(nextCalled, true);
  assert.strictEqual(res.statusCode, null);
});

test('requireCampaignManager: passes for Michelle (admin, "approval from either one of us is sufficient")', async () => {
  const rbac = loadRbacWithProtectedEmails(['yaron@ecconstructiongroup.com', 'michelle@ecconstructiongroup.com']);
  const { req, res } = mockReqRes({ sub: 'u1', email: 'michelle@ecconstructiongroup.com', role: 'admin' });
  let nextCalled = false;
  await run(() => rbac.requireCampaignManager(req, res, () => { nextCalled = true; }));
  assert.strictEqual(nextCalled, true);
  assert.strictEqual(res.statusCode, null);
});

test('requireCampaignManager: a fresh/empty protected_admin_emails installation is inert for every admin', async () => {
  const rbac = loadRbacWithProtectedEmails([]);
  const { req, res } = mockReqRes({ sub: 'u1', email: 'owner@example.com', role: 'admin' });
  let nextCalled = false;
  await run(() => rbac.requireCampaignManager(req, res, () => { nextCalled = true; }));
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.statusCode, 403);
});

test('requireCampaignManager: a lookup failure returns 500, never silently grants access to send bulk email', async () => {
  const nrPath = require.resolve('../lib/notificationRecipients');
  delete require.cache[nrPath];
  require.cache[nrPath] = {
    id: nrPath, filename: nrPath, loaded: true,
    exports: { getProtectedAdminEmails: async () => { throw new Error('db unreachable'); } },
  };
  delete require.cache[require.resolve('../lib/rbac')];
  const rbac = require('../lib/rbac');
  const { req, res } = mockReqRes({ sub: 'u1', email: 'yaron@ecconstructiongroup.com', role: 'admin' });
  let nextCalled = false;
  await run(() => rbac.requireCampaignManager(req, res, () => { nextCalled = true; }));
  assert.strictEqual(nextCalled, false);
  assert.strictEqual(res.statusCode, 500);
});
