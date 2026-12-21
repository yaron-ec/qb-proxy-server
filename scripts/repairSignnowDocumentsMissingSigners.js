#!/usr/bin/env node
/* eslint-disable no-undef */
/**
 * repairSignnowDocumentsMissingSigners — one-time, re-runnable catch-up for
 * any SignNow document stuck with an empty `signers` column (production
 * example: Bruce Nelson's Notice of Completion, created 2026-12-18 before
 * this template's role mapping was ever saved on 2026-12-20 — see
 * lib/signnowRoleMapping.js#resolveSignersForDocument's own header for the
 * full root-cause writeup).
 *
 * This is the DATA-REPAIR half of the fix. The CODE half
 * (routes/signnow.js POST /documents/:docId/send) now also self-heals the
 * exact same way the moment a human clicks "Send for Signature" on a
 * still-broken document — this script exists so an already-known-broken
 * document can be fixed proactively, WITHOUT requiring anyone to send it
 * first, and so its `deal_id` (needed for the Deal Documents/Activity tab
 * to find and display it at all) gets backfilled too.
 *
 * NEVER calls SignNow's invite endpoint — this script can resolve and
 * persist a document's recipients and deal association, but it can never
 * send anything to anyone. Sending remains a separate, explicit human
 * action through the normal CRM "Send for Signature" button.
 *
 * READ-ONLY BY DEFAULT.
 *   node scripts/repairSignnowDocumentsMissingSigners.js [--json]
 *   node scripts/repairSignnowDocumentsMissingSigners.js --apply --confirm-host=<db host> [--json]
 *
 * For every signnow_documents row NOT in a terminal status
 * (completed/voided/error) whose `signers` column is empty/null:
 *   - Re-fetches the document's LIVE roles from SignNow (read-only GET).
 *   - Resolves signers via the template's CURRENT role mapping (the exact
 *     same lib/signnowRoleMapping.js#resolveSignersForDocument logic
 *     /prepare and /send's self-heal both use).
 *   - RESOLVABLE: reports what signers WOULD be written; with --apply,
 *     writes `signers` (and `deal_id`, ONLY when currently null AND the
 *     lead has exactly one deal — never guessed across multiple projects
 *     for the same customer) and logs one `activities` audit note.
 *   - STILL_UNCONFIGURED / NO_EMAIL / NO_LIVE_ROLES: reported, never
 *     corrected — these need a human to finish configuring the template's
 *     role mapping or add an email to the lead first.
 * Idempotent: a document already resolved (non-empty signers) on a later
 * run is simply not touched again.
 */
'use strict';

const db = require('../db/client');
const signnowClient = require('../lib/signnowClient');
const roleMapping = require('../lib/signnowRoleMapping');

const asJson = process.argv.includes('--json');
const apply = process.argv.includes('--apply');
const confirmHostArg = process.argv.find((a) => a.startsWith('--confirm-host='));
const confirmHost = confirmHostArg ? confirmHostArg.split('=')[1] : null;

async function main() {
  if (apply) {
    const realHost = (() => {
      try { return new URL(process.env.DATABASE_URL).host; } catch { return null; }
    })();
    if (!confirmHost || !realHost || confirmHost !== realHost) {
      console.error(`[repairSignnowDocumentsMissingSigners] --apply requires --confirm-host=<the real DATABASE_URL host> (got "${confirmHost}", expected "${realHost}"). Refusing to write.`);
      process.exit(1);
    }
  }

  const { rows: candidates } = await db.query(
    `SELECT sd.*, l.first_name, l.last_name, l.email AS lead_email
     FROM signnow_documents sd
     JOIN leads l ON l.id = sd.lead_id
     WHERE sd.status NOT IN ('completed', 'voided', 'error')
       AND (sd.signers IS NULL OR sd.signers::text = '[]')
     ORDER BY sd.created_at ASC`
  );

  const results = [];

  for (const doc of candidates) {
    const entry = {
      document_id: doc.document_id,
      document_name: doc.document_name,
      lead_name: `${doc.first_name || ''} ${doc.last_name || ''}`.trim(),
      lead_email: doc.lead_email,
      status: doc.status,
      deal_id: doc.deal_id,
    };

    let live;
    try {
      live = await signnowClient.getDocumentFields(doc.document_id);
    } catch (e) {
      entry.outcome = 'FETCH_FAILED';
      entry.detail = e.message;
      results.push(entry);
      continue;
    }

    const resolution = await roleMapping.resolveSignersForDocument({
      liveRoles: live.roles,
      templateId: doc.template_id,
      lead: { first_name: doc.first_name, last_name: doc.last_name, email: doc.lead_email },
      getUserInfo: signnowClient.getUserInfo,
    });

    if (resolution.signers.length === 0) {
      entry.outcome =
        resolution.roleMappingStatus === 'no_live_roles' ? 'NO_LIVE_ROLES' :
        resolution.roleMappingStatus === 'unconfigured' ? 'STILL_UNCONFIGURED' :
        'NO_EMAIL_OR_OTHER_ERROR';
      entry.unmapped_roles = resolution.unmappedRoles;
      entry.errors = resolution.errors;
      results.push(entry);
      continue;
    }

    entry.outcome = 'RESOLVABLE';
    entry.would_write_signers = resolution.signers;

    let dealIdToSet = doc.deal_id;
    if (!dealIdToSet) {
      const dealsRes = await db.query('SELECT id, name FROM deals WHERE lead_id = $1', [doc.lead_id]);
      if (dealsRes.rows.length === 1) {
        dealIdToSet = dealsRes.rows[0].id;
        entry.would_backfill_deal_id = { id: dealIdToSet, name: dealsRes.rows[0].name };
      } else if (dealsRes.rows.length > 1) {
        entry.deal_id_ambiguous = `${dealsRes.rows.length} deals exist for this lead — deal_id left untouched, needs manual review`;
      }
    }

    if (apply) {
      await db.query(
        `UPDATE signnow_documents SET signers = $1, deal_id = COALESCE(deal_id, $2), updated_at = NOW() WHERE id = $3`,
        [JSON.stringify(resolution.signers), dealIdToSet || null, doc.id]
      );
      try {
        await db.query(
          `INSERT INTO activities (lead_id, type, content, author, source, created_at)
           VALUES ($1, 'note', $2, 'system:repairSignnowDocumentsMissingSigners', 'manual', NOW())`,
          [doc.lead_id, `🔧 SignNow document "${doc.document_name}" repaired — recipient recovered via template role mapping (was missing). No invite was sent by this repair.`]
        );
      } catch { /* non-fatal */ }
      entry.applied = true;
    }

    results.push(entry);
  }

  const summary = {
    total_candidates: candidates.length,
    resolvable: results.filter((r) => r.outcome === 'RESOLVABLE').length,
    still_unconfigured: results.filter((r) => r.outcome === 'STILL_UNCONFIGURED').length,
    no_live_roles: results.filter((r) => r.outcome === 'NO_LIVE_ROLES').length,
    other: results.filter((r) => !['RESOLVABLE', 'STILL_UNCONFIGURED', 'NO_LIVE_ROLES'].includes(r.outcome)).length,
    applied: apply,
  };

  if (asJson) {
    console.log(JSON.stringify({ summary, results }, null, 2));
  } else {
    console.log(`[repairSignnowDocumentsMissingSigners] ${apply ? 'APPLY' : 'REPORT'} mode`);
    console.log(JSON.stringify(summary, null, 2));
    for (const r of results) {
      console.log(`\n- ${r.lead_name} — "${r.document_name}" (${r.document_id})`);
      console.log(`  outcome: ${r.outcome}${r.applied ? ' [APPLIED]' : ''}`);
      if (r.would_write_signers) console.log(`  signers: ${JSON.stringify(r.would_write_signers)}`);
      if (r.would_backfill_deal_id) console.log(`  deal_id backfill: ${JSON.stringify(r.would_backfill_deal_id)}`);
      if (r.deal_id_ambiguous) console.log(`  deal_id: ${r.deal_id_ambiguous}`);
      if (r.unmapped_roles?.length) console.log(`  unmapped roles: ${r.unmapped_roles.join(', ')}`);
      if (r.errors?.length) console.log(`  errors: ${r.errors.join('; ')}`);
      if (r.detail) console.log(`  detail: ${r.detail}`);
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('[repairSignnowDocumentsMissingSigners] fatal:', e);
    process.exit(1);
  });
