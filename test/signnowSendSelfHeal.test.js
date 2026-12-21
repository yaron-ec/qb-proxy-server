/* eslint-disable no-undef */
'use strict';

/**
 * signnowSendSelfHeal.test.js — HTTP-level coverage for the production
 * incident fix in routes/signnow.js POST /documents/:docId/send: a
 * document whose `signers` column was left empty (the real Bruce Nelson
 * Notice of Completion shape — created before this template's role
 * mapping was ever saved) now self-heals via
 * lib/signnowRoleMapping.js#resolveSignersForDocument BEFORE returning the
 * old "no_signers" 400, using the document's own LIVE roles and the
 * template's role mapping — the real (unstubbed) resolution logic, with
 * only its DB/SignNow dependencies stubbed.
 *
 * Same stubModule/real-Express-server-via-fetch convention as
 * test/reminderDiagnosticsRoute.test.js and test/qbWebhookFailClosed.test.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function stubModule(relPath, exportsObj) {
  const p = require.resolve(path.join(ROOT, relPath));
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

const activeServers = [];

const DOC_ID = 'doc-123';
const LEAD_ID = 'lead-bruce';
const DEAL_ID = 'deal-railing';
const TEMPLATE_ID = 'template-noc';

async function startServer({ queryImpl, signnowClientOverrides = {} } = {}) {
  const unstubs = [
    stubModule('lib/rbac', {
      requireAuth: (req, res, next) => { req.user = { role: 'admin', email: 'admin@example.com' }; next(); },
      requireRole: () => (req, res, next) => next(),
    }),
    stubModule('lib/moduleGate', { requireModuleEnabled: () => (req, res, next) => next() }),
    stubModule('db/client', { query: queryImpl, pool: { connect: async () => ({ query: queryImpl, release: () => {} }) } }),
    stubModule('lib/signnowClient', {
      getDocumentFields: signnowClientOverrides.getDocumentFields || (async () => ({ fields: [], roles: [] })),
      getUserInfo: signnowClientOverrides.getUserInfo || (async () => ({ email: 'yaron@ecconstructiongroup.com', full_name: 'Yaron Drilevich' })),
      sendInvite: signnowClientOverrides.sendInvite || (async () => ({})),
      prefillTexts: async () => ({ ok: true, appliedCount: 0, rejectedFields: [] }),
      createDocumentFromTemplate: async () => ({ id: DOC_ID }),
    }),
  ];
  // lib/signnowRoleMapping is deliberately NOT stubbed — this test exercises
  // the real resolution logic against the stubbed db/client above.
  delete require.cache[require.resolve(path.join(ROOT, 'lib/signnowRoleMapping'))];
  delete require.cache[require.resolve(path.join(ROOT, 'routes/signnow'))];

  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/signnow', require(path.join(ROOT, 'routes/signnow')));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  activeServers.push(server);
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/v1/signnow`,
    cleanup: () => { unstubs.forEach((u) => u()); },
  };
}

test.after(() => {
  for (const s of activeServers) s.close();
});

test('POST /documents/:docId/send self-heals the Bruce Nelson shape: empty signers, role mapping fully configured, lead has an email, deal_id null with exactly one deal -> resolves, backfills deal_id, sends, reports self_healed:true', async () => {
  const updates = [];
  const queryImpl = async (sql, params) => {
    if (sql.includes('FROM signnow_documents WHERE document_id')) {
      return { rows: [{
        id: 'row-1', document_id: DOC_ID, template_id: TEMPLATE_ID, lead_id: LEAD_ID, deal_id: null,
        document_name: 'Bruce Nelson - EC Construction Group - Notice Of Completion',
        status: 'pending', signers: [], unverified_fields: null,
      }] };
    }
    if (sql.includes('FROM leads WHERE id')) {
      return { rows: [{ id: LEAD_ID, first_name: 'Bruce', last_name: 'Nelson', email: 'bnelson22@socal.rr.com' }] };
    }
    if (sql.includes('FROM signnow_template_role_mappings')) {
      return { rows: [
        { signnow_role_name: 'Company', display_label: 'Company', crm_role: 'company_no_signature' },
        { signnow_role_name: 'Customer', display_label: 'Customer', crm_role: 'customer' },
      ] };
    }
    if (sql.includes('FROM deals WHERE lead_id')) {
      return { rows: [{ id: DEAL_ID }] };
    }
    if (sql.startsWith('UPDATE signnow_documents SET signers')) {
      updates.push({ sql, params });
      return { rows: [] };
    }
    if (sql.startsWith(`UPDATE signnow_documents SET status = 'sent'`)) {
      return { rows: [{ id: 'row-1', document_id: DOC_ID, document_name: 'Bruce Nelson - EC Construction Group - Notice Of Completion', status: 'sent', signers: [{ email: 'bnelson22@socal.rr.com', name: 'Bruce Nelson', role: 'Customer', order: 1 }] }] };
    }
    if (sql.includes('INSERT INTO activities')) return { rows: [] };
    throw new Error(`unexpected query in test: ${sql}`);
  };

  let sentSigners = null;
  const { baseUrl, cleanup } = await startServer({
    queryImpl,
    signnowClientOverrides: {
      getDocumentFields: async () => ({ fields: [], roles: [{ name: 'Company', signing_order: '1' }, { name: 'Customer', signing_order: '1' }] }),
      sendInvite: async (docId, signers) => { sentSigners = signers; return {}; },
    },
  });

  try {
    const res = await fetch(`${baseUrl}/documents/${DOC_ID}/send`, { method: 'POST' });
    const body = await res.json();

    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.self_healed, true, 'route must report that it self-healed');
    assert.strictEqual(sentSigners.length, 1);
    assert.strictEqual(sentSigners[0].email, 'bnelson22@socal.rr.com');
    assert.strictEqual(sentSigners[0].role, 'Customer');

    // The signers+deal_id backfill UPDATE actually ran, with the resolved
    // signer and the single unambiguous deal.
    assert.strictEqual(updates.length, 1);
    const [signersJson, dealIdParam, docIdParam] = updates[0].params;
    assert.strictEqual(docIdParam, DOC_ID);
    assert.strictEqual(dealIdParam, DEAL_ID);
    const persisted = JSON.parse(signersJson);
    assert.strictEqual(persisted[0].email, 'bnelson22@socal.rr.com');
  } finally {
    cleanup();
  }
});

test('POST /documents/:docId/send: role mapping still unconfigured -> self-heal cannot resolve anything, the original clear 400 still applies, nothing is persisted, nothing is sent', async () => {
  let sendInviteCalled = false;
  const queryImpl = async (sql) => {
    if (sql.includes('FROM signnow_documents WHERE document_id')) {
      return { rows: [{
        id: 'row-1', document_id: DOC_ID, template_id: TEMPLATE_ID, lead_id: LEAD_ID, deal_id: null,
        document_name: 'Some Other Contract', status: 'pending', signers: [], unverified_fields: null,
      }] };
    }
    if (sql.includes('FROM leads WHERE id')) {
      return { rows: [{ id: LEAD_ID, first_name: 'Some', last_name: 'Customer', email: 'customer@example.com' }] };
    }
    if (sql.includes('FROM signnow_template_role_mappings')) {
      // Only ONE of the two real roles has a saved mapping -> unconfigured.
      return { rows: [{ signnow_role_name: 'Customer', display_label: 'Customer', crm_role: 'customer' }] };
    }
    throw new Error(`unexpected query in test: ${sql}`);
  };

  const { baseUrl, cleanup } = await startServer({
    queryImpl,
    signnowClientOverrides: {
      getDocumentFields: async () => ({ fields: [], roles: [{ name: 'Company', signing_order: '1' }, { name: 'Customer', signing_order: '1' }] }),
      sendInvite: async () => { sendInviteCalled = true; return {}; },
    },
  });

  try {
    const res = await fetch(`${baseUrl}/documents/${DOC_ID}/send`, { method: 'POST' });
    const body = await res.json();

    assert.strictEqual(res.status, 400);
    assert.strictEqual(body.error, 'no_signers');
    assert.match(body.message, /could not be automatically resolved/);
    assert.strictEqual(sendInviteCalled, false, 'must never send when self-heal cannot resolve a recipient');
  } finally {
    cleanup();
  }
});

test('POST /documents/:docId/send: document already has real signers -> never attempts self-heal, never re-resolves', async () => {
  let roleMappingQueried = false;
  const queryImpl = async (sql) => {
    if (sql.includes('FROM signnow_documents WHERE document_id')) {
      return { rows: [{
        id: 'row-1', document_id: DOC_ID, template_id: TEMPLATE_ID, lead_id: LEAD_ID, deal_id: DEAL_ID,
        document_name: 'Already Fine', status: 'pending',
        signers: [{ email: 'already@example.com', name: 'Already Fine', role: 'Customer', order: 1 }],
        unverified_fields: null,
      }] };
    }
    if (sql.includes('FROM signnow_template_role_mappings')) { roleMappingQueried = true; return { rows: [] }; }
    if (sql.startsWith(`UPDATE signnow_documents SET status = 'sent'`)) {
      return { rows: [{ id: 'row-1', document_id: DOC_ID, document_name: 'Already Fine', status: 'sent', signers: [{ email: 'already@example.com' }] }] };
    }
    if (sql.includes('INSERT INTO activities')) return { rows: [] };
    throw new Error(`unexpected query in test: ${sql}`);
  };

  let sentSigners = null;
  const { baseUrl, cleanup } = await startServer({
    queryImpl,
    signnowClientOverrides: { sendInvite: async (docId, signers) => { sentSigners = signers; return {}; } },
  });

  try {
    const res = await fetch(`${baseUrl}/documents/${DOC_ID}/send`, { method: 'POST' });
    const body = await res.json();
    assert.strictEqual(res.status, 200, JSON.stringify(body));
    assert.strictEqual(body.self_healed, false);
    assert.strictEqual(roleMappingQueried, false, 'must never query role mappings when signers already exist');
    assert.strictEqual(sentSigners[0].email, 'already@example.com');
  } finally {
    cleanup();
  }
});
