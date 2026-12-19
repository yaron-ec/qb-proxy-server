#!/usr/bin/env node
/* eslint-disable no-undef */
/**
 * auditSignnowRolesAndRecipients — READ-ONLY diagnostic built to investigate
 * the "recipient/signing-field assignment not reliably populated" report
 * (production example: Bruce Nelson's pending Notice of Completion).
 *
 * Calls only GET-shaped SignNow operations (listTemplates, getDocumentFields
 * / getDocumentStatus) — never creates, prefills, sends, voids, or deletes
 * anything, and never calls POST /document/{id}/invite. Safe to run against
 * a live production account at any time.
 *
 * Reports, for every SignNow template in the account:
 *   - its defined roles (name, signing_order) — this is the data the
 *     invite-sending code MUST match exactly for SignNow to bind a
 *     recipient to that role's signature/initial fields.
 *
 * And, for one target document (by document_id, or by lead name + optional
 * document-name substring):
 *   - the document's own live roles (name, signing_order) — SignNow assigns
 *     a copy its own role IDs, but role NAMES carry over from the template.
 *   - the document's live field_invites (the actual recipients SignNow has
 *     on file right now: email, role STRING, status) — this is what proves
 *     or disproves whether the role string this codebase sent actually
 *     matched a real role on the document.
 *   - the CRM's own signnow_documents.signers column for the same document
 *     (what the CRM *thinks* it sent), for side-by-side comparison against
 *     what SignNow actually has.
 *
 *   node scripts/auditSignnowRolesAndRecipients.js --lead="Bruce Nelson" [--doc-name=Notice] [--json]
 *   node scripts/auditSignnowRolesAndRecipients.js --document-id=<signnow doc id> [--json]
 *   node scripts/auditSignnowRolesAndRecipients.js --templates-only [--json]
 *   node scripts/auditSignnowRolesAndRecipients.js --template-fields=<signnow template id> [--json]
 *
 * --template-fields is the newest mode: a SignNow template IS a document
 * (confirmed via signnowClient.js — GET /document/{id} is the same call
 * getDocumentFields already uses for a real, copied document), so this
 * calls getDocumentFields(templateId) DIRECTLY on the TEMPLATE's own id —
 * no copy is ever created. Reports the template's own live roles AND
 * fields (name/type/id/current-value, straight from live.raw so a stale
 * value left over from a prior "make template from document" workflow is
 * visible before any customer is ever affected), plus this installation's
 * currently-saved signnow_template_config (so a stale noc_id pointing at
 * the wrong/old template is caught, not assumed).
 */
'use strict';

const db = require('../db/client');
const signnowClient = require('../lib/signnowClient');

function arg(name) {
  const m = process.argv.find((a) => a.startsWith(`--${name}=`));
  return m ? m.slice(name.length + 3) : null;
}
const asJson = process.argv.includes('--json');
const templatesOnly = process.argv.includes('--templates-only');

/**
 * auditTemplateFields — read a TEMPLATE's own current live fields/roles
 * directly (never a copy). Includes raw per-field data (not just the
 * name/type/id/value shape getDocumentFields() normalizes) so role
 * attribution (whichever raw key SignNow actually uses for it — this
 * account's exact shape is unknowable without a live read, so this
 * reports the raw object rather than guessing a key name) and any
 * leftover non-blank value is visible to a human reviewing the report,
 * not silently dropped by a field-shape assumption made before ever
 * seeing real data.
 */
async function auditTemplateFields(templateId) {
  const out = { template_id: templateId };
  try {
    const live = await signnowClient.getDocumentFields(templateId);
    out.roles = live.roles;
    out.approver_roles = live.approverRoles;
    out.viewer_roles = live.viewerRoles;
    out.fields = live.fields; // normalized: name/type/id/value
    out.raw_fields = Array.isArray(live.raw?.fields) ? live.raw.fields : [];
    out.non_blank_field_values = live.fields.filter((f) => f.value != null && String(f.value).trim() !== '');
  } catch (e) {
    out.error = e.message;
    out.error_status = e.status || null;
  }
  try {
    const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = 'signnow_template_config'`);
    out.saved_signnow_template_config = rows[0]?.value || null;
  } catch (e) {
    out.saved_signnow_template_config_error = e.message;
  }
  return out;
}

async function auditTemplates() {
  const templates = await signnowClient.listTemplates();
  return templates.map((t) => ({
    id: t.id,
    name: t.name,
    roles: t.roles,
    role_count: (t.roles || []).length,
    folder_name: t.folder_name,
  }));
}

async function findTargetDocument({ leadName, docNameSubstring, documentId }) {
  if (documentId) {
    const { rows } = await db.query(
      `SELECT sd.*, l.first_name, l.last_name, l.email AS lead_email
       FROM signnow_documents sd JOIN leads l ON l.id = sd.lead_id
       WHERE sd.document_id = $1`,
      [documentId]
    );
    return rows[0] || null;
  }
  if (leadName) {
    const parts = leadName.trim().split(/\s+/);
    const first = parts[0] || '';
    const last = parts.slice(1).join(' ') || '';
    const { rows } = await db.query(
      `SELECT sd.*, l.first_name, l.last_name, l.email AS lead_email
       FROM signnow_documents sd JOIN leads l ON l.id = sd.lead_id
       WHERE l.first_name ILIKE $1 AND l.last_name ILIKE $2
       ${docNameSubstring ? 'AND sd.document_name ILIKE $3' : ''}
       ORDER BY sd.created_at DESC LIMIT 5`,
      docNameSubstring ? [`%${first}%`, `%${last}%`, `%${docNameSubstring}%`] : [`%${first}%`, `%${last}%`]
    );
    return rows[0] || null;
  }
  return null;
}

async function auditOneDocument(docRecord) {
  const report = {
    crm_record: {
      document_id: docRecord.document_id,
      document_name: docRecord.document_name,
      template_id: docRecord.template_id,
      db_status: docRecord.status,
      lead_name: `${docRecord.first_name || ''} ${docRecord.last_name || ''}`.trim(),
      lead_email: docRecord.lead_email,
      crm_signers_column: docRecord.signers,
    },
  };
  try {
    const live = await signnowClient.getDocumentFields(docRecord.document_id);
    report.live_roles = live.roles;
    report.live_fields = live.fields;
  } catch (e) {
    report.live_fields_error = e.message;
  }
  try {
    const status = await signnowClient.getDocumentStatus(docRecord.document_id);
    report.live_field_invites = (status.field_invites || []).map((i) => ({
      email: i.email,
      role: i.role,
      role_id: i.role_id,
      status: i.status,
    }));
    report.live_signatures_count = (status.signatures || []).length;
  } catch (e) {
    report.live_status_error = e.message;
  }

  // The diagnostic verdict: does every live field_invite's role string
  // actually match one of the document's own real role names? If not,
  // that invite was never correctly bound to this role's signature/
  // initial fields — exactly the reported defect.
  if (report.live_roles && report.live_field_invites) {
    const realRoleNames = new Set(report.live_roles.map((r) => r.name));
    report.role_match_analysis = report.live_field_invites.map((inv) => ({
      email: inv.email,
      sent_role: inv.role,
      matches_a_real_document_role: realRoleNames.has(inv.role),
    }));
    report.unassigned_real_roles = report.live_roles
      .map((r) => r.name)
      .filter((name) => !report.live_field_invites.some((inv) => inv.role === name));
  }

  return report;
}

/**
 * Reusable entry point for the worker-secret-gated HTTP route (and the CLI
 * below) — never ends the shared db pool itself, so it's safe to call
 * in-process from a long-lived server.
 */
async function runAudit({ leadName, docNameSubstring, documentId, templatesOnly: tOnly, templateFieldsId } = {}) {
  const out = { templates: await auditTemplates() };
  if (templateFieldsId) {
    out.template_fields = await auditTemplateFields(templateFieldsId);
    return out;
  }
  if (!tOnly) {
    const target = await findTargetDocument({ leadName, docNameSubstring, documentId });
    if (!target) {
      out.target_document = null;
      out.target_document_error = 'No matching signnow_documents row found for the given lead/document-id.';
    } else {
      out.target_document = await auditOneDocument(target);
    }
  }
  return out;
}

async function main() {
  const out = await runAudit({
    leadName: arg('lead'),
    docNameSubstring: arg('doc-name'),
    documentId: arg('document-id'),
    templateFieldsId: arg('template-fields'),
    templatesOnly,
  });

  if (asJson) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(`SignNow account has ${out.templates.length} template(s):`);
    for (const t of out.templates) {
      console.log(`  - "${t.name}" (${t.id}) — ${t.role_count} role(s): ${(t.roles || []).map((r) => r.name).join(', ') || '(none)'}`);
    }
    if (out.template_fields) {
      const tf = out.template_fields;
      console.log(`\nTemplate fields for ${tf.template_id}:`);
      if (tf.error) {
        console.log(`  ERROR: ${tf.error} (status ${tf.error_status})`);
      } else {
        console.log(`  Roles: ${(tf.roles || []).map((r) => r.name).join(', ') || '(none)'}`);
        console.log(`  Fields:`);
        for (const f of tf.fields || []) {
          console.log(`    - name="${f.name}" type="${f.type}" id="${f.id}" value=${JSON.stringify(f.value)}`);
        }
        if ((tf.non_blank_field_values || []).length > 0) {
          console.log(`  !! NON-BLANK values already present on the TEMPLATE itself (every future copy inherits these until cleared):`);
          for (const f of tf.non_blank_field_values) console.log(`    - "${f.name}": ${JSON.stringify(f.value)}`);
        }
      }
      console.log(`  Saved signnow_template_config: ${JSON.stringify(tf.saved_signnow_template_config)}`);
    }
    if (out.target_document) {
      const d = out.target_document;
      console.log(`\nTarget document: ${d.crm_record.lead_name} — "${d.crm_record.document_name}" (DB status: ${d.crm_record.db_status})`);
      console.log(`  CRM signers column: ${JSON.stringify(d.crm_record.crm_signers_column)}`);
      console.log(`  Live document roles: ${(d.live_roles || []).map((r) => r.name).join(', ') || '(none / fetch failed)'}`);
      console.log(`  Live field_invites (actual SignNow recipients right now):`);
      for (const inv of d.live_field_invites || []) {
        console.log(`    - ${inv.email} — role sent: "${inv.role}" — status: ${inv.status}`);
      }
      if (d.role_match_analysis) {
        for (const m of d.role_match_analysis) {
          console.log(`    -> ${m.email}: role "${m.sent_role}" matches a real document role? ${m.matches_a_real_document_role}`);
        }
      }
      if (d.unassigned_real_roles && d.unassigned_real_roles.length > 0) {
        console.log(`  Real document role(s) with NO recipient invited at all: ${d.unassigned_real_roles.join(', ')}`);
      }
    } else if (out.target_document_error) {
      console.log(`\n${out.target_document_error}`);
    }
  }

  await db.pool.end();
}

module.exports = { runAudit, auditTemplates, findTargetDocument, auditOneDocument, auditTemplateFields };

if (require.main === module) {
  main().catch((e) => {
    console.error('[auditSignnowRolesAndRecipients] fatal:', e.message);
    process.exit(1);
  });
}
