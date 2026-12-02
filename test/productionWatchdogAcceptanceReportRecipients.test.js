/* eslint-disable no-undef */
'use strict';

/**
 * productionWatchdogAcceptanceReportRecipients.test.js — December 2026
 * self-monitoring fix.
 *
 * Confirmed gap: productionWatchdog.js's QB acceptance-report sendFn
 * (passed to lib/qbAcceptanceReportScheduler.js#processDueReports)
 * previously did `if (recipients.length === 0) return;` when
 * notificationRecipients.getAllStaffRecipients() narrowed by
 * notificationPreferences.filterRecipientsForCategory(..., SYSTEM_FAILURE)
 * resolved to an empty list — a silent `return` with no log line at all.
 * Because processDueReports only distinguishes "sendFn threw" (retried
 * next tick) from "sendFn resolved" (marks that report window's _sent_at
 * permanently), a silent return was indistinguishable from a genuine
 * successful send: the 24h/72h/7d window would be marked sent forever even
 * though no email was ever attempted, and — unlike the generic monitoring
 * alert (which always has the Railway-log console.error as a fallback
 * trace) — there is no other record of the report's content at all.
 *
 * Fix: this now logs a console.warn AND throws, so processDueReports
 * correctly treats it as `send_failed` and retries on a later tick once
 * recipients are actually configured, rather than silently closing the
 * window out.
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

const dbPath = require.resolve('../db/client');
delete require.cache[dbPath];
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { ensureSchema: async () => {}, query: async () => ({ rows: [] }) },
};

function freshWatchdog() {
  delete require.cache[require.resolve('../productionWatchdog')];
  return require('../productionWatchdog');
}

function baseStubs({ recipients }) {
  const restores = [];
  restores.push(stub('../lib/monitoring/healthProbes', {
    probeService: async (service) => ({ serviceId: service.id, healthy: true, checkType: 'ok', error: null }),
  }));
  restores.push(stub('../lib/monitoring/crashLoopDetector', {
    recordFailure: async (serviceId) => ({ incident: { id: 'inc-1', failure_count: 1 }, isNew: true, isCrashLoop: false }),
    recordSuccess: async () => ({ resolved: false, incident: null }),
    markAlertSent: async () => {},
    shouldAlert: () => true,
  }));
  restores.push(stub('../lib/monitoring/knownGoodBaseline', { verifyAndPromote: async () => {}, getBaseline: async () => null }));
  restores.push(stub('../lib/monitoring/alertDispatcher', { dispatchMonitoringAlert: async () => ({}) }));
  restores.push(stub('../lib/monitoring/recoveryPolicy', { evaluateRecovery: () => ({ action: 'none', reason: 'n/a' }), isEscalationError: () => false }));
  restores.push(stub('../lib/monitoring/railwayApiClient', { checkCapabilities: async () => ({ canRestart: false, reason: 'read-only token' }) }));
  restores.push(stub('../lib/qbRecoveryVerification', {
    markRecoveryPending: async () => {},
    clearOnFailure: async () => {},
    maybeNotifyVerifiedRecovery: async () => ({ notified: false }),
  }));
  // Capture the sendFn processDueReports is given, so this test can invoke
  // it directly without needing a real qb_acceptance_report_schedule row.
  let capturedSendFn = null;
  restores.push(stub('../lib/qbAcceptanceReportScheduler', {
    startSchedule: async () => 'schedule-1',
    supersedeActiveSchedule: async () => {},
    processDueReports: async (sendFn) => { capturedSendFn = sendFn; return { processed: false, reason: 'no_active_schedule' }; },
    renderReportEmailHtml: () => '<html></html>',
  }));
  restores.push(stub('../lib/notificationRecipients', { getAllStaffRecipients: async () => recipients }));
  restores.push(stub('../lib/notificationPreferences', {
    CATEGORIES: { SYSTEM_FAILURE: 'system_failure' },
    filterRecipientsForCategory: async (staff) => (recipients.length ? staff : []),
  }));
  restores.push(stub('../lib/emailService', { send: async () => ({ ok: true }) }));
  return { restores, getSendFn: () => capturedSendFn };
}

test('acceptance-report sendFn: zero recipients -> throws (never silently returns) AND logs a warning naming the reason', async () => {
  const { restores, getSendFn } = baseStubs({ recipients: [] });
  const warnCalls = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnCalls.push(args.join(' ')); };
  try {
    const { runWatchdog } = freshWatchdog();
    await runWatchdog();
    const sendFn = getSendFn();
    assert.ok(sendFn, 'processDueReports must have been called for quickbooks-integration');
    await assert.rejects(
      () => sendFn({ windowKey: 'report_24h', hoursSinceRecovery: 24, recoveryVerifiedAt: '2026-12-01T00:00:00Z', report: {} }),
      /no_system_failure_recipients_configured/,
      'zero recipients must reject so processDueReports treats this as send_failed and retries later, never marking the window permanently sent'
    );
    const warned = warnCalls.some((w) => w.includes('acceptance report NOT SENT') && w.includes('zero recipients'));
    assert.ok(warned, `expected a console.warn naming the zero-recipients reason; got: ${JSON.stringify(warnCalls)}`);
  } finally {
    console.warn = originalWarn;
    restores.forEach((r) => r());
    delete require.cache[require.resolve('../productionWatchdog')];
  }
});

test('acceptance-report sendFn: real recipients configured -> proceeds to call emailService.send, never throws', async () => {
  const sendCalls = [];
  const { restores, getSendFn } = baseStubs({ recipients: ['yaron@ecconstructiongroup.com'] });
  // Override emailService.send for this test to observe the call.
  restores.push(stub('../lib/emailService', { send: async (args) => { sendCalls.push(args); return { ok: true }; } }));
  try {
    const { runWatchdog } = freshWatchdog();
    await runWatchdog();
    const sendFn = getSendFn();
    await sendFn({ windowKey: 'report_24h', hoursSinceRecovery: 24, recoveryVerifiedAt: '2026-12-01T00:00:00Z', report: {} });
    assert.strictEqual(sendCalls.length, 1, 'with a real recipient configured, emailService.send must actually be called');
    assert.deepStrictEqual(sendCalls[0].to, ['yaron@ecconstructiongroup.com']);
  } finally {
    restores.forEach((r) => r());
    delete require.cache[require.resolve('../productionWatchdog')];
  }
});
