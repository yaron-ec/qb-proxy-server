#!/usr/bin/env node
/* eslint-disable no-undef */
/**
 * auditFollowUpAppointmentDrift — manual CLI entry point. The actual
 * find/classify/apply logic lives in lib/followUpAppointmentDriftRepair.js
 * (shared with server.js's own boot-time auto-repair call — see that
 * file's header for why this also runs automatically on deploy now).
 * This wrapper remains fully usable standalone by an operator with a
 * direct database credential, and re-exports the same named functions
 * this file always has, for any caller that requires it directly.
 *
 *   node scripts/auditFollowUpAppointmentDrift.js [--json] [--since=YYYY-MM-DD]
 *   node scripts/auditFollowUpAppointmentDrift.js --apply --confirm-host=<db host> [--json]
 *
 * See lib/followUpAppointmentDriftRepair.js for the full CONFIRMED_STALE
 * vs AMBIGUOUS design rationale.
 */
'use strict';

const { pool } = require('../db/client');
const { findCandidateLeads, getLineage, classify, applyFix, runRepair } = require('../lib/followUpAppointmentDriftRepair');

const args = process.argv.slice(2);
const flag = (name) => args.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
const flagVal = (name) => { const f = flag(name); return f && f.includes('=') ? f.split('=').slice(1).join('=') : null; };

async function main() {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL not set'); process.exit(1); }
  const host = (() => { try { return new URL(process.env.DATABASE_URL).hostname; } catch (_) { return '?'; } })();
  const apply = !!flag('apply');
  const since = flagVal('since');
  if (apply && flagVal('confirm-host') !== host) {
    console.error(`--apply requires --confirm-host=${host} (the DATABASE_URL host). Nothing changed.`);
    process.exit(2);
  }

  const result = await runRepair({ apply, since, log: () => {} });
  const report = {
    database_host: host, generated_at: new Date().toISOString(), since: since || null,
    mode: apply ? 'apply' : 'report-only',
    candidates: result.candidates, records: result.records,
  };

  if (flag('json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[audit-followup-drift] db host=${host} mode=${report.mode} since=${since || 'all'}`);
    console.log(`[audit-followup-drift] candidates: ${result.candidates} (confirmed-stale: ${result.confirmed}, ambiguous-needs-review: ${result.ambiguous})`);
    if (apply) {
      console.log(`[audit-followup-drift] follow-ups repaired: ${result.applied}`);
      for (const r of result.records.filter(r => r.verdict === 'AMBIGUOUS')) {
        console.log(`  AMBIGUOUS (needs human review, not touched): lead ${r.lead_id} "${r.name}"`);
      }
    } else {
      console.log('[audit-followup-drift] report only — nothing changed. Re-run with --apply --confirm-host=' + host + ' to fix CONFIRMED_STALE cases only.');
    }
  }
  await pool.end();
}

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}

module.exports = { findCandidateLeads, getLineage, classify, applyFix };
