/* eslint-disable no-undef */
'use strict';

/**
 * seedHolidayCampaignDraft.test.js — pure unit coverage for
 * lib/seedHolidayCampaignDraft.js#ensureHolidayCampaignSeeded, stubbing
 * lib/emailCampaignTemplates and lib/emailCampaignEngine directly (the
 * only two modules this function calls) rather than the DB underneath
 * them — the real atomic create/update behavior of those two modules is
 * already covered by their own test suites.
 */
const test = require('node:test');
const assert = require('node:assert');

function stub(modPath, exportsObj) {
  const p = require.resolve(modPath);
  const prev = require.cache[p];
  delete require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exportsObj };
  return () => { if (prev) require.cache[p] = prev; else delete require.cache[p]; };
}

function freshModule() {
  delete require.cache[require.resolve('../lib/seedHolidayCampaignDraft')];
  return require('../lib/seedHolidayCampaignDraft');
}

test('creates the template and a brand-new draft campaign when neither exists yet', async () => {
  const createdTemplates = [];
  const createdCampaigns = [];
  const restoreTemplates = stub('../lib/emailCampaignTemplates', {
    listTemplates: async () => [],
    createTemplate: async (fields) => {
      createdTemplates.push(fields);
      return { id: 'tpl-1', ...fields };
    },
    updateTemplate: async () => { throw new Error('must not update when nothing exists yet'); },
  });
  const restoreEngine = stub('../lib/emailCampaignEngine', {
    listCampaigns: async () => [],
    createCampaign: async (fields) => {
      createdCampaigns.push(fields);
      return { id: 'camp-1', status: 'draft', ...fields };
    },
    updateCampaign: async () => { throw new Error('must not update when nothing exists yet'); },
    getCampaign: async () => { throw new Error('must not fetch when nothing exists yet'); },
  });
  try {
    const { ensureHolidayCampaignSeeded, CAMPAIGN_NAME } = freshModule();
    const logs = [];
    const result = await ensureHolidayCampaignSeeded({ log: (m) => logs.push(m) });

    assert.strictEqual(createdTemplates.length, 1);
    assert.strictEqual(createdCampaigns.length, 1);
    assert.strictEqual(createdCampaigns[0].name, CAMPAIGN_NAME);
    assert.strictEqual(createdCampaigns[0].sourceTemplateId, 'tpl-1');
    assert.deepStrictEqual(createdCampaigns[0].recipientFilter, { mode: 'filter', scope: 'sold_customers' });
    assert.strictEqual(result.created, true);
    assert.strictEqual(result.campaign.id, 'camp-1');
    assert.ok(logs.some((l) => /Created reusable template/.test(l)));
    assert.ok(logs.some((l) => /Created DRAFT campaign/.test(l)));
    assert.ok(logs.some((l) => /Nothing was sent, approved, or scheduled/.test(l)));
  } finally {
    restoreTemplates();
    restoreEngine();
  }
});

test('is idempotent: refreshes an existing draft campaign in place rather than creating a duplicate (content actually drifted)', async () => {
  let updateTemplateCalls = 0;
  let updateCampaignCalls = 0;
  let createTemplateCalls = 0;
  let createCampaignCalls = 0;
  const restoreTemplates = stub('../lib/emailCampaignTemplates', {
    // No subject/body_html/etc on the stub row at all -> always counts as
    // "content differs" from the real holidayContent, so the refresh path
    // is exercised deterministically regardless of the real copy's text.
    listTemplates: async () => [{ id: 'tpl-existing', name: '2026 Christmas, Hanukkah & New Year Greeting' }],
    createTemplate: async () => { createTemplateCalls++; return { id: 'should-not-happen' }; },
    updateTemplate: async () => { updateTemplateCalls++; },
  });
  const restoreEngine = stub('../lib/emailCampaignEngine', {
    listCampaigns: async () => [{ id: 'camp-existing', name: '2026 Christmas, Hanukkah & New Year Greeting', status: 'draft' }],
    createCampaign: async () => { createCampaignCalls++; return { id: 'should-not-happen' }; },
    updateCampaign: async () => { updateCampaignCalls++; },
    getCampaign: async () => ({ id: 'camp-existing', status: 'draft' }),
  });
  try {
    const { ensureHolidayCampaignSeeded } = freshModule();
    const result = await ensureHolidayCampaignSeeded({ log: () => {} });

    assert.strictEqual(createTemplateCalls, 0, 'must not create a second template');
    assert.strictEqual(createCampaignCalls, 0, 'must not create a second campaign');
    assert.strictEqual(updateTemplateCalls, 1);
    assert.strictEqual(updateCampaignCalls, 1);
    assert.strictEqual(result.created, false);
    assert.strictEqual(result.campaign.id, 'camp-existing');
  } finally {
    restoreTemplates();
    restoreEngine();
  }
});

test('skips the write entirely when a draft campaign/template already match the current content (no-op boot)', async () => {
  const holidayContent = require('../lib/emailCampaignHolidayContent');
  let updateTemplateCalls = 0;
  let updateCampaignCalls = 0;
  const matchingTemplateRow = {
    id: 'tpl-existing', name: holidayContent.name,
    subject: holidayContent.subject, body_html: holidayContent.bodyHtml,
    body_text: holidayContent.bodyText, preheader: holidayContent.preheader,
  };
  const matchingCampaignRow = {
    id: 'camp-existing', name: '2026 Christmas, Hanukkah & New Year Greeting', status: 'draft',
    subject: holidayContent.subject, body_html: holidayContent.bodyHtml,
    body_text: holidayContent.bodyText, preheader: holidayContent.preheader,
  };
  const restoreTemplates = stub('../lib/emailCampaignTemplates', {
    listTemplates: async () => [matchingTemplateRow],
    createTemplate: async () => { throw new Error('must not create'); },
    updateTemplate: async () => { updateTemplateCalls++; },
  });
  const restoreEngine = stub('../lib/emailCampaignEngine', {
    listCampaigns: async () => [matchingCampaignRow],
    createCampaign: async () => { throw new Error('must not create a competing campaign'); },
    updateCampaign: async () => { updateCampaignCalls++; },
    getCampaign: async () => { throw new Error('must not fetch — no update was made'); },
  });
  try {
    const { ensureHolidayCampaignSeeded } = freshModule();
    const logs = [];
    const result = await ensureHolidayCampaignSeeded({ log: (m) => logs.push(m) });

    assert.strictEqual(updateTemplateCalls, 0, 'identical content must never trigger a write');
    assert.strictEqual(updateCampaignCalls, 0, 'identical content must never trigger a write');
    assert.strictEqual(result.campaign.status, 'draft');
    assert.ok(logs.some((l) => /already matches the current approved content — no change made/.test(l)));
  } finally {
    restoreTemplates();
    restoreEngine();
  }
});

test('PRODUCTION INCIDENT REGRESSION: never touches a SCHEDULED campaign, even if content has drifted', async () => {
  // This is the exact incident: a campaign the user approved and scheduled
  // for Dec 10 9am Pacific must never be silently reverted to draft by a
  // routine deploy's boot-time seed, regardless of whether the template
  // content changed in the meantime.
  let updateCampaignCalls = 0;
  const restoreTemplates = stub('../lib/emailCampaignTemplates', {
    listTemplates: async () => [{ id: 'tpl-existing', name: '2026 Christmas, Hanukkah & New Year Greeting' }],
    createTemplate: async () => { throw new Error('must not create'); },
    updateTemplate: async () => {},
  });
  const restoreEngine = stub('../lib/emailCampaignEngine', {
    listCampaigns: async () => [{
      id: 'camp-scheduled', name: '2026 Christmas, Hanukkah & New Year Greeting', status: 'scheduled',
      approved_by: 'yaron@ecconstructiongroup.com', scheduled_at: '2026-12-10T17:00:00.000Z',
    }],
    createCampaign: async () => { throw new Error('must not create a competing campaign'); },
    updateCampaign: async () => { updateCampaignCalls++; },
    getCampaign: async () => { throw new Error('must not fetch — a scheduled campaign is never touched'); },
  });
  try {
    const { ensureHolidayCampaignSeeded } = freshModule();
    const logs = [];
    const result = await ensureHolidayCampaignSeeded({ log: (m) => logs.push(m) });

    assert.strictEqual(updateCampaignCalls, 0, 'a scheduled campaign must NEVER be reverted to draft by the boot-time seed');
    assert.strictEqual(result.campaign.status, 'scheduled');
    assert.strictEqual(result.campaign.approved_by, 'yaron@ecconstructiongroup.com');
    assert.strictEqual(result.campaign.scheduled_at, '2026-12-10T17:00:00.000Z');
    assert.ok(logs.some((l) => /COMPLETELY UNTOUCHED/.test(l)));
    assert.ok(logs.some((l) => /reflects a human's own prior action, untouched by this run/.test(l)));
  } finally {
    restoreTemplates();
    restoreEngine();
  }
});

test('never touches a campaign that already progressed past draft (sending/completed/cancelled)', async () => {
  for (const status of ['sending', 'completed', 'cancelled']) {
    let updateCampaignCalls = 0;
    const restoreTemplates = stub('../lib/emailCampaignTemplates', {
      listTemplates: async () => [{ id: 'tpl-existing', name: '2026 Christmas, Hanukkah & New Year Greeting' }],
      createTemplate: async () => { throw new Error('must not create'); },
      updateTemplate: async () => {},
    });
    const restoreEngine = stub('../lib/emailCampaignEngine', {
      listCampaigns: async () => [{ id: 'camp-existing', name: '2026 Christmas, Hanukkah & New Year Greeting', status }],
      createCampaign: async () => { throw new Error('must not create a competing campaign'); },
      updateCampaign: async () => { updateCampaignCalls++; },
      getCampaign: async () => { throw new Error('must not fetch'); },
    });
    try {
      const { ensureHolidayCampaignSeeded } = freshModule();
      const logs = [];
      const result = await ensureHolidayCampaignSeeded({ log: (m) => logs.push(m) });

      assert.strictEqual(updateCampaignCalls, 0, `a ${status} campaign must never be modified`);
      assert.strictEqual(result.campaign.status, status);
      assert.ok(logs.some((l) => /COMPLETELY UNTOUCHED/.test(l)));
    } finally {
      restoreTemplates();
      restoreEngine();
    }
  }
});

test('defaults the log function to console.log when none is supplied', async () => {
  const restoreTemplates = stub('../lib/emailCampaignTemplates', {
    listTemplates: async () => [{ id: 'tpl-existing', name: '2026 Christmas, Hanukkah & New Year Greeting' }],
    createTemplate: async () => { throw new Error('unused'); },
    updateTemplate: async () => {},
  });
  const restoreEngine = stub('../lib/emailCampaignEngine', {
    listCampaigns: async () => [{ id: 'camp-existing', name: '2026 Christmas, Hanukkah & New Year Greeting', status: 'draft' }],
    createCampaign: async () => { throw new Error('unused'); },
    updateCampaign: async () => {},
    getCampaign: async () => ({ id: 'camp-existing', status: 'draft' }),
  });
  try {
    const { ensureHolidayCampaignSeeded } = freshModule();
    // Must not throw with no `log` option passed at all.
    await ensureHolidayCampaignSeeded();
  } finally {
    restoreTemplates();
    restoreEngine();
  }
});
