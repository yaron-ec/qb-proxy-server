#!/usr/bin/env node
/* eslint-disable no-undef */
/**
 * importEmailHardBounces — one-time (re-runnable, idempotent) import of
 * the REAL hard-bounce evidence from the December 14, 2026 holiday email
 * campaign ("Happy Holidays from Our Family to Yours | EC Construction
 * Group") into the new universal suppression table (lib/emailSuppression.js,
 * db/migrations/2026-99-email-hard-bounce-suppression.sql).
 *
 * Data source: scripts/data/holidayCampaignHardBounces2026-12-14.json — 124
 * distinct, real email addresses, each with its own actual Gmail "Delivery
 * Status Notification (Failure)" bounce text, gathered directly from the
 * sending mailbox (yaron@ecconstructiongroup.com)'s own Sent + bounce
 * threads for this exact campaign — not assumed, not guessed. Every entry
 * was independently re-classified against lib/emailSuppression.js's own
 * classifyBounceReason() before being written here, and only entries it
 * classifies as `permanent: true` are ever recorded — this script is NOT
 * a blind import of the raw list; it is a second, independent check on
 * top of the original, already-conservative filtering done when the data
 * file was built (which already excluded every "Delivery Status
 * Notification (Delay)"/temporary-mailbox-congestion bounce and every
 * synthetic noemail_xxx@hubspot.local placeholder address — those are a
 * separate, pre-existing CRM-import artifact, never a real customer
 * email). This script's SECOND phase now also proactively sweeps and
 * suppresses every CRM lead currently carrying a @hubspot.local address
 * directly (reusing lib/emailSuppression.js#ensureKnownInvalidDomainRecorded
 * — the exact same function the live emailService.js#send() gate already
 * calls the first time such an address is ever encountered), so every one
 * of these addresses is visibly flagged on its lead's profile immediately
 * rather than only the next time a send happens to be attempted against it.
 *
 * READ-ONLY BY DEFAULT.
 *
 *   node scripts/importEmailHardBounces.js [--json]
 *   node scripts/importEmailHardBounces.js --apply --confirm-host=<db host> [--json]
 *
 * --apply, per address:
 *   - upserts the one active email_hard_bounces row (idempotent: a second
 *     run reports "already suppressed" for everything the first run did,
 *     never a duplicate row, never a double-cancel)
 *   - flags every CRM lead whose email matches (leads.email_invalid=true)
 *     and writes an activity note on each
 *   - cancels any still-queued email_campaign_recipients row for that
 *     address, across every campaign
 *   - stops any still-active/paused estimate-followup sequence for that
 *     address (cancelling its pending steps)
 *
 * Never sends anything. Never touches an address NOT in this list. Never
 * touches a lead's phone, name, address, or any other field. Never
 * suppresses the 7 separate temporary "inbox full"/"Gmail will retry"
 * bounces found in the same campaign (per the explicit requirement: do
 * not permanently suppress addresses due to temporary delivery failures)
 * — those were already excluded when the data file was built, and this
 * script never reads a second data source that could reintroduce them.
 *
 * --apply requires --confirm-host=<DATABASE_URL host> (CLAUDE.md: confirm
 * before any destructive script against production). This script can
 * only be run by an operator with real DATABASE_URL access.
 */
'use strict';

const path = require('path');
const db = require('../db/client');
const emailSuppression = require('../lib/emailSuppression');

const DATA_FILE = path.join(__dirname, 'data', 'holidayCampaignHardBounces2026-12-14.json');
const SOURCE = 'holiday_campaign_2026-12-14';

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const flagVal = (name) => { const f = flag(name); return f && f.includes('=') ? f.split('=').slice(1).join('=') : null; };

/**
 * The actual import/backfill logic, extracted so it can be called both by
 * this file's own CLI (`main()` below, unchanged behavior) AND by a
 * worker-secret-gated HTTP route (routes/cronJobs.js's
 * `POST /email-suppression-backfill`) — this is the ONE place the logic
 * lives; the HTTP route never re-implements it. Never reads argv, never
 * writes to stdout/stderr, never calls process.exit — a pure function of
 * `{ apply }` returning the same `report` shape the CLI prints.
 */
async function runBackfill({ apply } = {}) {
  const entries = require(DATA_FILE);

  const report = {
    generated_at: new Date().toISOString(),
    mode: apply ? 'apply' : 'report-only',
    source: SOURCE,
    total_in_file: entries.length,
    permanent: 0,
    not_permanent_skipped: 0,
    records: [],
  };

  for (const entry of entries) {
    const classified = emailSuppression.classifyBounceReason(entry.bounce_detail);
    if (!classified.permanent) {
      report.not_permanent_skipped++;
      report.records.push({ email: entry.email, skipped: true, reason: 'not_classified_as_permanent' });
      continue;
    }
    report.permanent++;

    const { rows: leadRows } = await db.query(
      `SELECT id, first_name, last_name FROM leads WHERE lower(email) = lower($1)`,
      [entry.email]
    );

    const record = {
      email: entry.email,
      reason: classified.reason,
      matched_leads: leadRows.map((l) => ({ id: l.id, name: `${l.first_name || ''} ${l.last_name || ''}`.trim() })),
    };

    if (apply) {
      const existing = await emailSuppression.getSuppressionRecord(entry.email);
      if (existing) {
        record.already_suppressed = true;
      } else {
        await emailSuppression.recordHardBounce({
          email: entry.email,
          reason: classified.reason,
          bounceDetail: entry.bounce_detail,
          source: SOURCE,
          leadId: leadRows[0] ? leadRows[0].id : null,
        });
        record.suppressed = true;
      }
    }

    report.records.push(record);
  }

  // ── Phase 2: sweep every CRM lead currently carrying a known-invalid
  // (synthetic placeholder) domain — @hubspot.local, confirmed in
  // production evidence. Reuses the exact same function the live
  // emailService.js#send() gate already calls the first time such an
  // address is ever encountered, so this is not a second classification
  // mechanism — it is the same one, run proactively rather than lazily.
  const domainSweep = { total_found: 0, already_suppressed: 0, newly_suppressed: 0, records: [] };
  const { rows: domainLeads } = await db.query(
    `SELECT id, first_name, last_name, email FROM leads WHERE lower(email) LIKE '%@hubspot.local' ORDER BY email`
  );
  domainSweep.total_found = domainLeads.length;
  for (const lead of domainLeads) {
    const existing = await emailSuppression.getSuppressionRecord(lead.email);
    const rec = { email: lead.email, lead_id: lead.id, lead_name: `${lead.first_name || ''} ${lead.last_name || ''}`.trim() };
    if (existing) {
      domainSweep.already_suppressed++;
      rec.already_suppressed = true;
    } else {
      domainSweep.newly_suppressed++;
      rec.would_suppress = true;
      if (apply) {
        await emailSuppression.ensureKnownInvalidDomainRecorded(lead.email);
        rec.suppressed = true;
      }
    }
    domainSweep.records.push(rec);
  }
  report.domain_sweep = domainSweep;
  return report;
}

function printReport(report, { json, host } = {}) {
  if (json) {
    console.log(JSON.stringify({ database_host: host, ...report }, null, 2));
    return;
  }
  console.log(`Mode: ${report.mode} (host: ${host})`);
  console.log(`Source file: ${report.total_in_file} addresses — ${report.permanent} confirmed permanent, ${report.not_permanent_skipped} re-classified as NOT permanent (skipped)`);
  const withLeads = report.records.filter((r) => r.matched_leads && r.matched_leads.length);
  console.log(`Addresses matching a CRM lead: ${withLeads.length}`);
  for (const r of report.records) {
    if (r.skipped) { console.log(`  SKIP  ${r.email} — ${r.reason}`); continue; }
    const leadPart = r.matched_leads.length ? r.matched_leads.map((l) => l.name || l.id).join(', ') : '(no matching lead)';
    const statusPart = report.mode === 'apply' ? (r.already_suppressed ? 'already suppressed' : 'suppressed') : 'would suppress';
    console.log(`  ${statusPart.padEnd(18)} ${r.email}  [${r.reason}]  ${leadPart}`);
  }
  const domainSweep = report.domain_sweep;
  console.log(`\n@hubspot.local domain sweep: ${domainSweep.total_found} lead(s) found — ${domainSweep.already_suppressed} already suppressed, ${domainSweep.newly_suppressed} ${report.mode === 'apply' ? 'newly suppressed' : 'would newly suppress'}`);
  for (const r of domainSweep.records) {
    const statusPart = r.already_suppressed ? 'already suppressed' : (report.mode === 'apply' ? 'suppressed' : 'would suppress');
    console.log(`  ${statusPart.padEnd(18)} ${r.email}  ${r.lead_name || r.lead_id}`);
  }
  if (report.mode !== 'apply') {
    console.log('\nReport-only — nothing was changed. Re-run with --apply --confirm-host=' + host + ' to apply.');
  }
}

async function main() {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL not set'); process.exit(1); }
  const host = (() => { try { return new URL(process.env.DATABASE_URL).hostname; } catch (_) { return '?'; } })();
  const apply = !!flag('apply');
  if (apply && flagVal('confirm-host') !== host) {
    console.error(`--apply requires --confirm-host=${host} (the DATABASE_URL host). Nothing changed.`);
    process.exit(2);
  }
  const report = await runBackfill({ apply });
  printReport(report, { json: !!flag('json'), host });
}

module.exports = { runBackfill };

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
