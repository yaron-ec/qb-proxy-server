/* eslint-disable no-undef */
/**
 * /api/v1/signnow — Native Railway SignNow routes for Lead Detail.
 *
 *   GET    /api/v1/signnow/by-external/:externalRef          — list documents for a lead
 *   POST   /api/v1/signnow/by-external/:externalRef/upload   — upload a PDF for signing
 *   POST   /api/v1/signnow/by-external/:externalRef/prepare   — prepare a document from template
 *   GET    /api/v1/signnow/documents/:docId/status           — check signing status
 *   GET    /api/v1/signnow/documents/:docId/pdf             — download signed PDF
 *   DELETE /api/v1/signnow/documents/:docId                 — delete a document record
 *   GET    /api/v1/signnow/templates                         — list available templates
 *
 * Calls SignNow API directly via signnowClient.js (SIGNNOW_CLIENT_ID/SECRET).
 * Stores document metadata in the signnow_documents Postgres table.
 *
 * Auth: Railway JWT (requireAuth). Admin/manager/office read+write; sales_rep own leads only.
 */
'use strict';

const express = require('express');
const { requireAuth, requireRole } = require('../lib/rbac');
const { query } = require('../db/client');
const { resolveLeadByIdentifier } = require('../lib/leadResolver');
const signnowClient = require('../lib/signnowClient');
const fieldMapping = require('../lib/signnowFieldMapping');
const roleMapping = require('../lib/signnowRoleMapping');
const companyConfig = require('../lib/companyConfig');
const { requireModuleEnabled } = require('../lib/moduleGate');

const router = express.Router();
router.use(requireAuth);

const requireAdminManager = requireRole('admin', 'manager');

// PRODUCTIZATION PHASE 2: every route except /status is gated on
// enabled_modules.signnow — /status stays reachable so the admin settings
// panel can always show this installation's actual state (including
// "disabled"), rather than a 404 that looks like a broken page.
router.use((req, res, next) => (req.path === '/status' ? next() : requireModuleEnabled('signnow')(req, res, next)));

// ── GET /status — SignNow connection status ──────────────────────────────────
// Logic lives in lib/signnowClient.js#checkConnection() (extracted during the
// System Health audit so GET /api/v1/system/info reuses the exact same
// check instead of a second, divergent implementation).
router.get('/status', async (req, res) => {
  try {
    res.json(await signnowClient.checkConnection());
  } catch (e) {
    console.error('[signnow] status error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /connect — validate and store SignNow credentials (admin/manager only)
//
// API KEY mode: If SIGNNOW_API_KEY is set in the environment, this route just
// verifies the API Key works (no username/password needed). The request body
// is ignored — the API Key is in the environment, not the request.
//
// PASSWORD GRANT mode: Verifies credentials by attempting an OAuth2 token
// exchange BEFORE storing. Invalid credentials return 401 (real auth error).
// Password is NEVER returned in any response, log, or activity.
router.post('/connect', requireAdminManager, async (req, res) => {
  try {
    const authMethod = signnowClient.getAuthMethod();

    // API Key mode — verify the key, no username/password needed
    if (authMethod === 'api_key') {
      try {
        const userData = await signnowClient.verifyApiKey();
        return res.json({
          success: true,
          auth_method: 'api_key',
          name: userData.full_name || userData.first_name || 'API Key',
          email: userData.email || null,
        });
      } catch (e) {
        const status = e.status || 401;
        return res.status(status).json({
          success: false,
          auth_method: 'api_key',
          error: e.code === 'SIGNNOW_AUTH_FAILED' ? 'auth_failed' : 'error',
          message: e.message,
          signnow_error_code: e.signnowErrorCode || null,
        });
      }
    }

    // Password grant mode — verify and store user credentials
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ success: false, error: 'username and password required' });
    }

    // Verify credentials by attempting a token exchange (does NOT store)
    try {
      await signnowClient.verifyCredentials(username, password);
    } catch (e) {
      if (e.code === 'SIGNNOW_NOT_CONFIGURED') {
        return res.status(501).json({ success: false, error: 'signnow_not_configured', message: e.message });
      }
      const status = e.status || 401;
      return res.status(status).json({
        success: false,
        auth_method: 'password_grant',
        error: e.code === 'SIGNNOW_NOT_APP_OWNER' ? 'not_app_owner' : 'auth_failed',
        message: e.message,
        signnow_error_code: e.signnowErrorCode || null,
      });
    }

    // Store credentials securely in the encrypted credential store
    const credentialStore = require('../lib/integrationCredentialStore');
    const SIGNNOW_ENV = process.env.SIGNNOW_ENVIRONMENT || 'production';
    await credentialStore.saveCredential({
      provider: 'signnow',
      credentialType: 'password',
      environment: SIGNNOW_ENV,
      accountIdentifier: username,
      displayName: username,
      status: 'connected',
      payload: { username, password },
    });

    signnowClient.clearTokenCache();

    res.json({ success: true, auth_method: 'password_grant', name: username, email: username.includes('@') ? username : null });
  } catch (e) {
    console.error('[signnow] connect error:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── POST /disconnect — clear stored SignNow credentials (admin/manager only)
router.post('/disconnect', requireAdminManager, async (req, res) => {
  try {
    const credentialStore = require('../lib/integrationCredentialStore');
    const SIGNNOW_ENV = process.env.SIGNNOW_ENVIRONMENT || 'production';
    await credentialStore.deleteCredentials({
      provider: 'signnow',
      credentialType: 'password',
      environment: SIGNNOW_ENV,
    });

    // Clear the token cache
    signnowClient.clearTokenCache();

    res.json({ success: true });
  } catch (e) {
    console.error('[signnow] disconnect error:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// ── GET /templates — list available SignNow templates ───────────────────────
router.get('/templates', async (req, res) => {
  try {
    const [templates, userInfo] = await Promise.all([
      signnowClient.listTemplates(),
      signnowClient.getUserInfo().catch(() => null),
    ]);
    res.json({ templates, account_email: userInfo?.email || null });
  } catch (e) {
    if (e.code === 'SIGNNOW_NOT_CONFIGURED') {
      return res.status(501).json({ error: 'signnow_not_configured', message: e.message });
    }
    console.error('[signnow] list templates error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /crm-sources — list CRM fields available for template mapping ──────
router.get('/crm-sources', requireAdminManager, async (req, res) => {
  res.json({ sources: fieldMapping.listCrmSources() });
});

// ── GET /field-mappings/:templateId — current mapping config for a template,
//    PLUS (best-effort) the document's live field names, read from the most
//    recently prepared document that used this template — so the admin UI
//    can show real field names to map against without guessing. If no
//    document has been prepared from this template yet, live_fields is empty
//    and the admin can still save mappings once field names are known (e.g.
//    from the SignNow template editor itself).
router.get('/field-mappings/:templateId', requireAdminManager, async (req, res) => {
  try {
    const { templateId } = req.params;
    const mappings = await fieldMapping.getMappingsForTemplate(templateId);

    // A SignNow template IS a document (GET /document/{id} works on a
    // template's own id directly — confirmed via scripts/
    // auditSignnowRolesAndRecipients.js's --template-fields diagnostic),
    // so this reads the template's OWN current fields FIRST — no need to
    // prepare a throwaway document just to see what a brand-new or
    // recently-edited template's fields are named. Only falls back to the
    // most-recently-prepared document when the direct read fails (e.g. a
    // template whose own document-read is for some reason blocked) —
    // never the other way around, since the template's own live state is
    // always the more current, more authoritative source.
    let liveFields = [];
    let liveFieldsError = null;
    try {
      const live = await signnowClient.getDocumentFields(templateId);
      liveFields = live.fields;
    } catch (directErr) {
      try {
        const recent = await query(
          `SELECT document_id FROM signnow_documents WHERE template_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [templateId]
        );
        if (recent.rows[0]?.document_id) {
          const live = await signnowClient.getDocumentFields(recent.rows[0].document_id);
          liveFields = live.fields;
        } else {
          liveFieldsError = directErr.code === 'SIGNNOW_NOT_CONFIGURED' ? 'signnow_not_configured' : directErr.message;
        }
      } catch (e) {
        liveFieldsError = e.code === 'SIGNNOW_NOT_CONFIGURED' ? 'signnow_not_configured' : e.message;
      }
    }

    res.json({ template_id: templateId, mappings, live_fields: liveFields, live_fields_error: liveFieldsError });
  } catch (e) {
    console.error('[signnow] get field-mappings error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /field-mappings/:templateId — replace a template's mapping config ──
// Body: { mappings: [{ signnow_field_name, field_label, crm_source, required }] }
router.put('/field-mappings/:templateId', requireAdminManager, async (req, res) => {
  try {
    const { templateId } = req.params;
    const { mappings } = req.body || {};
    const saved = await fieldMapping.setMappingsForTemplate(templateId, mappings);
    res.json({ template_id: templateId, mappings: saved });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── GET /role-mappings/:templateId — current ROLE mapping config for a
//    template, PLUS this template's real live roles (so the admin UI can
//    show actual role names to map against, never guessed field IDs) and a
//    pre-fill SUGGESTION for any role that doesn't have a saved mapping yet
//    — never auto-applied, purely a starting point for the admin's own
//    one-time review (see lib/signnowRoleMapping.js's header for why this
//    must never be fully automatic). Live roles are read from the
//    TEMPLATE itself (listTemplates(), already fetched for the template
//    picker) when available, falling back to the most recently prepared
//    document's own live roles — role NAMES are stable between a template
//    and its copies even though their IDs differ.
router.get('/role-mappings/:templateId', requireAdminManager, async (req, res) => {
  try {
    const { templateId } = req.params;
    const mappings = await roleMapping.getRoleMappingsForTemplate(templateId);

    let liveRoles = [];
    let liveRolesError = null;
    try {
      const templates = await signnowClient.listTemplates();
      const match = templates.find((t) => t.id === templateId);
      if (match) {
        liveRoles = match.roles;
      } else {
        const recent = await query(
          `SELECT document_id FROM signnow_documents WHERE template_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [templateId]
        );
        if (recent.rows[0]?.document_id) {
          const live = await signnowClient.getDocumentFields(recent.rows[0].document_id);
          liveRoles = live.roles;
        }
      }
    } catch (e) {
      liveRolesError = e.code === 'SIGNNOW_NOT_CONFIGURED' ? 'signnow_not_configured' : e.message;
    }

    const signerCfg = await roleMapping.getCompanySignerConfig();
    const suggestions = roleMapping.suggestRoleMappings(liveRoles, signerCfg.name);
    const fullyConfigured = roleMapping.isFullyConfigured(liveRoles, mappings);

    res.json({
      template_id: templateId,
      mappings,
      live_roles: liveRoles,
      live_roles_error: liveRolesError,
      suggestions,
      fully_configured: fullyConfigured,
      company_signer_configured: !!signerCfg.email,
    });
  } catch (e) {
    console.error('[signnow] get role-mappings error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /role-mappings/:templateId — replace a template's ROLE mapping config
// Body: { mappings: [{ signnow_role_name, display_label, crm_role, signing_order }] }
router.put('/role-mappings/:templateId', requireAdminManager, async (req, res) => {
  try {
    const { templateId } = req.params;
    const { mappings } = req.body || {};
    const saved = await roleMapping.setRoleMappingsForTemplate(templateId, mappings);
    res.json({ template_id: templateId, mappings: saved });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── GET/PUT /company-signer — the real, stable person who signs as this
//    installation's authorized company representative on a SignNow
//    document (never "whoever is logged in"). See
//    lib/signnowRoleMapping.js#getCompanySignerConfig/setCompanySignerConfig.
router.get('/company-signer', requireAdminManager, async (req, res) => {
  try {
    const cfg = await roleMapping.getCompanySignerConfig();
    res.json(cfg);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.put('/company-signer', requireAdminManager, async (req, res) => {
  try {
    const { name, email } = req.body || {};
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    const cfg = await roleMapping.setCompanySignerConfig({ name, email }, req.user.email);
    res.json(cfg);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /by-external/:externalRef — list documents for a lead ──────────────
router.get('/by-external/:externalRef', async (req, res) => {
  try {
    const { externalRef } = req.params;
    const lead = await resolveLeadByIdentifier(externalRef);
    if (!lead) return res.status(404).json({ error: 'not_found' });

    const docs = await query(
      `SELECT * FROM signnow_documents WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [lead.id]
    );

    res.json({
      documents: docs.rows.map(d => ({
        id: d.id,
        document_id: d.document_id,
        document_name: d.document_name,
        template_id: d.template_id,
        deal_id: d.deal_id,
        status: d.status,
        signers: d.signers || [],
        signing_url: d.signing_url,
        pdf_url: d.pdf_url,
        created_by: d.created_by,
        error_message: d.error_message,
        unverified_fields: d.unverified_fields || null,
        identity_verified_at: d.identity_verified_at,
        created_at: d.created_at,
        updated_at: d.updated_at,
      })),
    });
  } catch (e) {
    console.error('[signnow] list error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /by-external/:externalRef/upload — upload a PDF for signing ─────────
// Accepts multipart/form-data with a "file" field (PDF) and optional "signers" JSON.
router.post('/by-external/:externalRef/upload', requireAdminManager, async (req, res) => {
  try {
    const { externalRef } = req.params;
    const lead = await resolveLeadByIdentifier(externalRef);
    if (!lead) return res.status(404).json({ error: 'not_found' });

    const { file_url, document_name, signers, send_invite } = req.body || {};
    if (!file_url) return res.status(400).json({ error: 'file_url required (upload the PDF first via /api/v1/lead-attachments)' });

    // Recipient pre-flight validation — same fix as /prepare's: never
    // silently create/store a document with zero recipients when the
    // caller didn't explicitly supply its own signer list.
    const hasExplicitSigners = Array.isArray(signers) && signers.length > 0;
    if (!hasExplicitSigners && !lead.email) {
      return res.status(422).json({
        error: 'missing_customer_email',
        message: 'Cannot prepare this document: the customer has no email on file. Add an email to this lead before preparing it for signature.',
      });
    }

    // Fetch the PDF from the file URL
    const pdfRes = await fetch(file_url);
    if (!pdfRes.ok) return res.status(400).json({ error: 'Failed to fetch PDF from file_url' });
    const pdfBuffer = Buffer.from(await pdfRes.arrayBuffer());

    // Upload to SignNow
    const doc = await signnowClient.uploadDocument(pdfBuffer, document_name || `Contract - ${lead.first_name} ${lead.last_name}`);

    // Send field invite ONLY when explicitly requested (POST /document/{docId}/invite)
    // — never implied by upload itself. Defaults to false: never auto-send.
    // Uses the exact same `hasExplicitSigners` check above — `signers ||
    // fallback` would never fall through for an accidentally-empty-but-
    // truthy array (`[] || X` is always `[]` in JS), which is the exact
    // class of bug that left a real production document with zero
    // recipients (see lib/signnowRoleMapping.js's header).
    let inviteSent = false;
    const signerList = hasExplicitSigners ? signers : (lead.email ? [{ email: lead.email, name: `${lead.first_name} ${lead.last_name}`, role: 'Signer 1' }] : []);
    if (send_invite === true && signerList.length > 0 && doc.id) {
      try {
        const userInfo = await signnowClient.getUserInfo().catch(() => null);
        const fromEmail = userInfo?.email || '';
        if (!fromEmail) {
          console.warn('[signnow] Could not determine SignNow account email for invite sender');
        } else {
          await signnowClient.sendInvite(doc.id, signerList, fromEmail);
          inviteSent = true;
        }
      } catch (inviteErr) {
        console.warn('[signnow] send invite failed:', inviteErr.message);
      }
    }

    // Store in Postgres (signing_url is null — field invite sends email, not a direct link)
    const ins = await query(
      `INSERT INTO signnow_documents (lead_id, document_id, document_name, status, signers, signing_url, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [lead.id, doc.id, document_name || doc.name, inviteSent ? 'sent' : 'pending',
       JSON.stringify(signerList), null, req.user.email]
    );

    res.status(201).json({
      document: {
        id: ins.rows[0].id,
        document_id: doc.id,
        document_name: ins.rows[0].document_name,
        status: ins.rows[0].status,
        signers: ins.rows[0].signers,
        signing_url: null,
        created_at: ins.rows[0].created_at,
      },
    });
  } catch (e) {
    if (e.code === 'SIGNNOW_NOT_CONFIGURED') {
      return res.status(501).json({ error: 'signnow_not_configured', message: e.message });
    }
    console.error('[signnow] upload error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /by-external/:externalRef/prepare — create contract from template ────
// Creates a NEW COPY of the SignNow template (original is never modified).
// Auto-names: "[Customer Name] - [Template Name]"
// Idempotency: rejects if a pending/sent document from the same template exists.
router.post('/by-external/:externalRef/prepare', requireAdminManager, async (req, res) => {
  try {
    const { externalRef } = req.params;
    const { template_id, template_name, document_name, signers, send_invite, deal_id, field_overrides } = req.body || {};

    const lead = await resolveLeadByIdentifier(externalRef);
    if (!lead) return res.status(404).json({ error: 'not_found' });

    if (!template_id) return res.status(400).json({ error: 'template_id required' });

    // Optional Deal context (e.g. for a contract/project-amount field) — only
    // ever the CALLER'S OWN lead's deal, never an arbitrary deal_id, so this
    // can never pull another customer's project amount into this contract.
    let deal = null;
    if (deal_id) {
      const dealRes = await query('SELECT * FROM deals WHERE id = $1 AND lead_id = $2', [deal_id, lead.id]);
      deal = dealRes.rows[0] || null;
    }
    // Company identity (name/address/phone/license), the same installation-
    // wide source of truth the branded estimate PDF already reads — never a
    // hardcoded literal. Cheap, cached read (lib/companyConfig.js#CACHE_MS).
    const company = await companyConfig.getCompanyConfig();

    // CRM STABILITY PHASE (Section A2/A4): pre-flight validation against this
    // template's configured field mappings, BEFORE any SignNow API call —
    // "the CRM must identify exactly what is missing BEFORE creating a
    // malformed contract." A template with no mappings configured yet has
    // nothing to validate (this is purely additive; existing templates keep
    // working exactly as before until an admin configures mappings for them).
    // `field_overrides` is the one small, explicit escape hatch for a value
    // that is NOT already in the CRM at all (e.g. the Notice of Completion
    // workflow's rep-entered "project completion date") — see
    // lib/signnowFieldMapping.js's CRM_SOURCES.completion_date; every other
    // key a caller might put in this object is simply never read by any
    // allowlisted source, so this can never become an arbitrary-field
    // injection point.
    const mappings = await fieldMapping.getMappingsForTemplate(template_id);
    const { missing, resolved } = fieldMapping.resolveMappingValues(mappings, { lead, deal, company, overrides: field_overrides });
    if (missing.length > 0) {
      return res.status(422).json({
        error: 'missing_required_fields',
        message: `Cannot prepare ${template_name || 'contract'}: ${missing.map((m) => `${m.field_label} is missing`).join('. ')}.`,
        missing,
      });
    }

    // RECIPIENT pre-flight validation (closes the "document created with
    // zero recipients" gap found via a live production audit — Bruce
    // Nelson's Notice of Completion has a document with NO invite ever
    // sent and an empty signers column, because the frontend never passed
    // `signers` and nothing validated that `lead.email` was present
    // before this route happily inserted an empty array and returned
    // 201). Only checked when the caller isn't supplying an explicit
    // signers override (which always remains fully the caller's own
    // responsibility, exactly as before).
    if (!(Array.isArray(signers) && signers.length > 0) && !lead.email) {
      return res.status(422).json({
        error: 'missing_customer_email',
        message: 'Cannot prepare this document: the customer has no email on file. Add an email to this lead before preparing it for signature.',
      });
    }

    // Idempotency: check for existing non-terminal document from this
    // template — now DEAL-SCOPED when the caller supplies a deal_id (the
    // Notice of Completion workflow, one per project), so a second
    // project's document is never rejected as a "duplicate" of the
    // first project's. When no deal_id is supplied (every other,
    // lead-level template — HIC, Waiver, Addendum), this is byte-for-byte
    // the original, lead+template-scoped check — see db/migrations/
    // 2026-104-signnow-documents-deal-id.sql's header for the full
    // root-cause writeup.
    const existing = await query(
      `SELECT * FROM signnow_documents
       WHERE lead_id = $1 AND template_id = $2
       AND status NOT IN ('completed', 'voided', 'error')
       AND ($3::uuid IS NULL OR deal_id = $3)
       ORDER BY created_at DESC LIMIT 1`,
      [lead.id, template_id, deal?.id || null]
    );
    if (existing.rows[0]) {
      return res.status(409).json({
        error: 'duplicate',
        message: 'A pending contract from this template already exists for this lead.',
        document: existing.rows[0],
      });
    }

    // Auto-name: [Customer Name] - [Template Name]
    const customerName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim() || 'Customer';
    const templateName = template_name || 'Contract';
    const finalDocName = document_name || `${customerName} - ${templateName}`;

    // Create a signable document from the template (POST /template/{template_id}/copy)
    // The original template is NEVER modified — only copied.
    let docId = null;
    let inviteSent = false;
    let prefilledCount = 0;
    let prefillWarning = null;
    let identityRisks = [];
    let signerList = [];
    let roleMappingStatus = 'not_applicable'; // 'fully_configured' | 'unconfigured' | 'not_applicable' (explicit signers override)
    let unmappedRoles = [];
    let roleResolutionErrors = [];
    try {
      const docResult = await signnowClient.createDocumentFromTemplate(template_id, finalDocName);
      docId = docResult.id;

      // Read the COPY's own fields/roles ONCE here — SignNow assigns a copy
      // its own field/role IDs, distinct from the template's, so this must
      // never reuse the template's own listTemplates() roles for anything
      // beyond the admin-configuration UI's display purposes. Used below
      // for BOTH text-field prefill (existing behavior) AND role-aware
      // recipient resolution (the actual fix for this investigation).
      let live = { fields: [], roles: [] };
      try {
        live = await signnowClient.getDocumentFields(docId);
      } catch (liveErr) {
        console.warn('[signnow] prepare: could not read live fields/roles (non-fatal):', liveErr.message);
      }

      // CRM STABILITY PHASE (Section A4/A5): populate the copy's TEXT fields
      // from CRM data via the configured mapping, BEFORE any invite is sent
      // (this runs regardless of send_invite — populating fields is never
      // the same action as sending, and never implies it). This is entirely
      // best-effort: a prefill failure never blocks document creation or
      // /prepare's success — the user can still fill the document manually
      // exactly as before this feature existed.
      if (resolved.length > 0 && live.fields.length > 0) {
        try {
          const liveByName = new Map(live.fields.map((f) => [f.name, f]));
          const toPrefill = resolved
            .filter((r) => r.value && liveByName.has(r.signnow_field_name))
            .map((r) => {
              const liveField = liveByName.get(r.signnow_field_name);
              // A SignNow "Date"-labeled text field (e.g. the NOC template's
              // "Date and Time 1") validates its prefilled value against a
              // US MM/DD/YYYY pattern — a plain ISO YYYY-MM-DD value 400s
              // (see signnowClient.js#prefillTexts's header). Reformat only
              // when the resolved value actually looks like an ISO date;
              // an already-correctly-formatted or free-text value passes
              // through unchanged.
              let value = r.value;
              if (liveField.dateLabel) {
                const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
                if (iso) value = `${iso[2]}/${iso[3]}/${iso[1]}`;
              }
              return { field_name: r.signnow_field_name, prefilled_text: value };
            });
          if (toPrefill.length > 0) {
            const prefillResult = await signnowClient.prefillTexts(docId, toPrefill);
            prefilledCount = prefillResult.appliedCount;
            if (prefillResult.rejectedFields?.length > 0) {
              prefillWarning = `SignNow rejected ${prefillResult.rejectedFields.length} field(s), the rest were applied: ${prefillResult.rejectedFields.join(', ')}`;
            }
          }
        } catch (prefillErr) {
          console.warn('[signnow] prepare: prefill-texts failed (non-fatal):', prefillErr.message);
          prefillWarning = prefillErr.message;
        }
      }

      // ROLE-AWARE RECIPIENT RESOLUTION — the actual fix for "recipient
      // information and signing-field assignments are not being reliably
      // populated" (see lib/signnowRoleMapping.js's own header for the full
      // root-cause writeup). An explicit `signers` override from the
      // caller always wins, exactly as before. Otherwise: only when EVERY
      // one of this document's real roles has an admin-saved mapping do we
      // auto-build a (possibly multi-recipient) signer list; a template
      // that isn't fully configured yet falls back to the historical
      // single-customer-role behavior, and the response tells the admin
      // exactly which role(s) still need a one-time review in Settings.
      if (Array.isArray(signers) && signers.length > 0) {
        signerList = signers;
        roleMappingStatus = 'not_applicable';
      } else if (live.roles.length > 0) {
        // Shared with the /send self-heal path below — see
        // lib/signnowRoleMapping.js#resolveSignersForDocument's own header
        // for why this orchestration lives there rather than being
        // duplicated inline here and in the repair path.
        const resolution = await roleMapping.resolveSignersForDocument({
          liveRoles: live.roles,
          templateId: template_id,
          lead,
          getUserInfo: signnowClient.getUserInfo,
        });
        roleMappingStatus = resolution.roleMappingStatus === 'fully_configured' ? 'fully_configured' : 'unconfigured';
        if (resolution.roleMappingStatus === 'fully_configured') {
          signerList = resolution.signers;
          roleResolutionErrors = resolution.errors;
        } else {
          unmappedRoles = resolution.unmappedRoles;
          // Historical fallback: a single, customer-only invite — never
          // worse than this route's pre-existing behavior for a template
          // nobody has configured yet.
          signerList = lead.email ? [{ email: lead.email, name: customerName, role: live.roles[0]?.name || 'Signer 1', order: 1 }] : [];
        }
      } else {
        // No live roles could be read at all (e.g. the live-fields fetch
        // itself failed above) — same historical single-signer fallback.
        signerList = lead.email ? [{ email: lead.email, name: customerName, role: 'Signer 1', order: 1 }] : [];
      }

      // IDENTITY-SAFETY CHECK (November 2026 production incident — see
      // lib/signnowFieldMapping.js#findIdentityRisks's header): re-fetch the
      // document's LIVE fields (now reflecting whatever prefill just wrote,
      // or didn't) and compare against this template's own mapping config.
      // Any field with no mapping yet non-blank content, or a mapped field
      // whose live value doesn't match the CRM-resolved value, is a risk
      // that a prior customer's data (or any other stale/incorrect content)
      // could reach this document's signer. Best-effort: a failure here
      // never blocks document creation — it simply means risks can't be
      // confirmed clean, and the send guard below treats "unknown" the same
      // as this route always has treated an explicit risk (see below).
      try {
        const postFill = await signnowClient.getDocumentFields(docId);
        identityRisks = fieldMapping.findIdentityRisks(mappings, resolved, postFill.fields);
      } catch (riskErr) {
        console.warn('[signnow] prepare: identity-safety check failed (non-fatal):', riskErr.message);
      }

      // Send field invite ONLY when explicitly requested AND no identity
      // risk was found — never implied by creation, and never sent while a
      // field might still carry another customer's data. Defaults to
      // false regardless: preparing a contract must never auto-send it
      // (see POST /documents/:docId/send, the explicit, separate action).
      const shouldSend = send_invite === true && identityRisks.length === 0;
      if (shouldSend && signerList.length > 0 && docId) {
        const userInfo = await signnowClient.getUserInfo().catch(() => null);
        const fromEmail = userInfo?.email || '';
        if (fromEmail) {
          await signnowClient.sendInvite(docId, signerList, fromEmail);
          inviteSent = true;
        }
      }
    } catch (e) {
      if (e.code === 'SIGNNOW_NOT_CONFIGURED') {
        return res.status(501).json({ error: 'signnow_not_configured', message: e.message });
      }
      console.error('[signnow] prepare: create from template failed:', e.message);
      return res.status(500).json({ error: e.message });
    }

    // A document with an open identity risk is never stored as 'sent'
    // (inviteSent is already forced false above when risks exist) and is
    // flagged 'needs_review' instead of the usual 'pending' so the Lead
    // Detail UI and GET /by-external/:externalRef surface it immediately,
    // without the admin having to open SignNow itself to notice.
    const initialStatus = identityRisks.length > 0 ? 'needs_review' : (inviteSent ? 'sent' : 'pending');

    // Store in Postgres. Uses the SAME signerList that /prepare just
    // resolved (role-aware, multi-recipient when fully configured) and
    // actually used for the invite above — fixing the historical bug
    // where this column could independently end up `[]` (via
    // `signers || fallback`, which never falls through for an
    // accidentally-empty-but-truthy array) even when a real recipient was
    // computed. See lib/signnowRoleMapping.js's header for the full
    // root-cause writeup.
    const ins = await query(
      `INSERT INTO signnow_documents (lead_id, deal_id, document_id, template_id, document_name, status, signers, created_by, unverified_fields)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [lead.id, deal?.id || null, docId, template_id, finalDocName,
       initialStatus,
       JSON.stringify(signerList),
       req.user.email,
       identityRisks.length > 0 ? JSON.stringify(identityRisks) : null]
    );

    // Activity log — record the contract creation
    try {
      const riskNote = identityRisks.length > 0
        ? ` ⚠️ NEEDS REVIEW: ${identityRisks.length} field(s) may still contain another record's data — open in SignNow and verify before sending.`
        : '';
      await query(
        `INSERT INTO activities (lead_id, type, content, author, source, created_at)
         VALUES ($1, 'note', $2, $3, 'manual', NOW())`,
        [lead.id,
         `📄 SignNow contract created from template "${templateName}" — ${inviteSent ? 'sent to ' + (lead.email || 'signer') : 'pending (not sent)'}. Document: ${finalDocName}${riskNote}`,
         req.user.email]
      );
    } catch (actErr) {
      console.warn('[signnow] activity log failed:', actErr.message);
    }

    res.status(201).json({
      document: {
        id: ins.rows[0].id,
        document_id: docId,
        template_id,
        deal_id: ins.rows[0].deal_id,
        document_name: ins.rows[0].document_name,
        status: ins.rows[0].status,
        signers: ins.rows[0].signers,
        created_at: ins.rows[0].created_at,
      },
      prefilled_fields: prefilledCount,
      prefill_warning: prefillWarning,
      identity_risks: identityRisks,
      send_blocked_by_identity_risk: send_invite === true && identityRisks.length > 0,
      // Role-mapping diagnostics (the actual fix for "recipient information
      // and signing-field assignments are not being reliably populated"):
      // 'fully_configured' means every real role on this document had a
      // saved mapping and signerList above was built automatically from
      // CRM data; 'unconfigured' means at least one role still needs a
      // one-time admin review (see unmapped_roles) and only a
      // customer-only fallback invite was built; 'not_applicable' means
      // the caller supplied its own explicit signers.
      role_mapping_status: roleMappingStatus,
      unmapped_roles: unmappedRoles,
      role_resolution_errors: roleResolutionErrors,
    });
  } catch (e) {
    console.error('[signnow] prepare error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /documents/:docId/send — send a PREPARED (pending) document ───────
// The explicit, separate "final review + send" action. prepare/upload create
// a document WITHOUT sending when send_invite is false — this is the only
// way a pending document actually gets emailed to the signer. Never implied
// by creation: automation eliminates duplicate data entry, not the user's
// final control over when a contract actually goes out.
router.post('/documents/:docId/send', requireAdminManager, async (req, res) => {
  try {
    const { docId } = req.params;
    const dbRes = await query('SELECT * FROM signnow_documents WHERE document_id = $1', [docId]);
    const doc = dbRes.rows[0];
    if (!doc) return res.status(404).json({ error: 'not_found' });
    // IDENTITY-SAFETY GUARD (November 2026 incident — see
    // lib/signnowFieldMapping.js#findIdentityRisks's header): checked BEFORE
    // the generic status check below, because a 'needs_review' document's
    // status is itself non-'pending' — without this ordering it would be
    // (mis)reported as the generic "already_sent" 409 instead of the
    // specific, actionable error naming exactly which fields are unsafe.
    // Never send a document that still has an open identity risk (a field
    // with no mapping yet non-blank content, or a mismatched mapped field)
    // — that content may belong to a different customer. The admin must
    // open the document in SignNow (GET /documents/:docId/open-link), fix
    // it there, then call POST /documents/:docId/reverify to unblock.
    if (doc.unverified_fields && Array.isArray(doc.unverified_fields) && doc.unverified_fields.length > 0) {
      return res.status(422).json({
        error: 'unverified_fields_present',
        message: `This document has ${doc.unverified_fields.length} field(s) that may still contain another record's data. Open it in SignNow, verify/fix the fields, then re-verify before sending.`,
        unverified_fields: doc.unverified_fields,
      });
    }
    if (doc.status !== 'pending') {
      return res.status(409).json({ error: 'already_sent', message: `This document is already "${doc.status}" — it can only be sent while pending.` });
    }

    let signerList = Array.isArray(doc.signers) && doc.signers.length > 0 ? doc.signers : null;
    let selfHealed = false;
    if (!signerList) {
      // SELF-HEAL (production incident — Bruce Nelson's Notice of
      // Completion, created 2026-12-18 before this template's role mapping
      // was ever saved on 2026-12-20): a document whose `signers` column
      // was left empty at /prepare time has no way to recover short of
      // deleting and recreating it — unacceptable for a document the
      // customer may have already been told about. Rather than require
      // that, make ONE best-effort attempt to resolve signers from this
      // document's LIVE roles using the template's role mapping — the
      // exact same resolution /prepare already uses for a brand-new
      // document (lib/signnowRoleMapping.js#resolveSignersForDocument) —
      // and persist the result before proceeding. This never changes WHAT
      // gets sent versus a document /prepare built correctly from the
      // start; it only recovers data that should have been there
      // originally. Never silently retried forever: if this also fails
      // (role mapping still unconfigured, or the lead still has no email),
      // the existing, unchanged 400 below still applies.
      try {
        const leadRes = await query('SELECT * FROM leads WHERE id = $1', [doc.lead_id]);
        const lead = leadRes.rows[0];
        const live = await signnowClient.getDocumentFields(docId);
        const resolution = await roleMapping.resolveSignersForDocument({
          liveRoles: live.roles,
          templateId: doc.template_id,
          lead,
          getUserInfo: signnowClient.getUserInfo,
        });
        if (resolution.signers.length > 0) {
          signerList = resolution.signers;
          selfHealed = true;
          // Backfill deal_id too, but ONLY when unambiguous — never guess
          // which of a customer's several projects an orphaned document
          // belongs to. An already-set deal_id is never overwritten.
          let dealIdToSet = doc.deal_id || null;
          if (!dealIdToSet) {
            const dealsRes = await query('SELECT id FROM deals WHERE lead_id = $1', [doc.lead_id]);
            if (dealsRes.rows.length === 1) dealIdToSet = dealsRes.rows[0].id;
          }
          await query(
            `UPDATE signnow_documents SET signers = $1, deal_id = COALESCE(deal_id, $2), updated_at = NOW() WHERE document_id = $3`,
            [JSON.stringify(signerList), dealIdToSet, docId]
          );
        }
      } catch (healErr) {
        console.warn('[signnow] send: self-heal signer resolution failed (non-fatal):', healErr.message);
      }
    }
    if (!signerList) {
      return res.status(400).json({
        error: 'no_signers',
        message: "This document has no signer on file, and it could not be automatically resolved from the template's role mapping. Open Settings → SignNow and confirm every role on this template is mapped, or add signers manually.",
      });
    }

    const userInfo = await signnowClient.getUserInfo().catch(() => null);
    const fromEmail = userInfo?.email || '';
    if (!fromEmail) return res.status(502).json({ error: 'Could not determine the SignNow account email to send from.' });

    await signnowClient.sendInvite(docId, signerList, fromEmail);

    const upd = await query(
      `UPDATE signnow_documents SET status = 'sent', updated_at = NOW() WHERE document_id = $1 RETURNING *`,
      [docId]
    );

    try {
      const healNote = selfHealed ? ' (recipient was automatically recovered from the template\'s role mapping before sending — this document had no signer on file)' : '';
      await query(
        `INSERT INTO activities (lead_id, type, content, author, source, created_at)
         VALUES ($1, 'note', $2, $3, 'manual', NOW())`,
        [doc.lead_id, `📤 SignNow contract "${doc.document_name}" sent for signature.${healNote}`, req.user.email]
      );
    } catch (actErr) {
      console.warn('[signnow] send activity log failed:', actErr.message);
    }

    res.json({
      success: true,
      self_healed: selfHealed,
      document: {
        id: upd.rows[0].id,
        document_id: docId,
        document_name: upd.rows[0].document_name,
        status: upd.rows[0].status,
        signers: upd.rows[0].signers,
      },
    });
  } catch (e) {
    if (e.code === 'SIGNNOW_NOT_CONFIGURED') {
      return res.status(501).json({ error: 'signnow_not_configured', message: e.message });
    }
    console.error('[signnow] send error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── POST /documents/:docId/reverify — re-check a document's fields for the
//    "another customer's data" identity risk (November 2026 incident) ──────
// The ONLY way to clear `unverified_fields` once /prepare has flagged a
// document — re-fetches the document's LIVE fields from SignNow right now
// (never cached) and re-runs the exact same check. Lets an admin who has
// fixed the stale content directly in SignNow's editor (via the
// GET /documents/:docId/open-link route) unblock sending without needing a
// brand-new document. If a template_id mapping no longer exists this just
// reports every non-blank field as a risk, same as a template with zero
// configured mappings always has.
router.post('/documents/:docId/reverify', requireAdminManager, async (req, res) => {
  try {
    const { docId } = req.params;
    const dbRes = await query('SELECT * FROM signnow_documents WHERE document_id = $1', [docId]);
    const doc = dbRes.rows[0];
    if (!doc) return res.status(404).json({ error: 'not_found' });

    const mappings = doc.template_id ? await fieldMapping.getMappingsForTemplate(doc.template_id) : [];
    const lead = await query('SELECT * FROM leads WHERE id = $1', [doc.lead_id]).then((r) => r.rows[0] || null);
    const { resolved } = fieldMapping.resolveMappingValues(mappings, { lead, deal: null });

    const live = await signnowClient.getDocumentFields(docId);
    const identityRisks = fieldMapping.findIdentityRisks(mappings, resolved, live.fields);

    const clearedToPending = identityRisks.length === 0 && doc.status === 'needs_review';
    const upd = await query(
      `UPDATE signnow_documents
       SET unverified_fields = $1,
           identity_verified_at = NOW(),
           identity_verified_by = $2,
           status = CASE WHEN $3 THEN 'pending' ELSE status END,
           updated_at = NOW()
       WHERE document_id = $4 RETURNING *`,
      [identityRisks.length > 0 ? JSON.stringify(identityRisks) : null, req.user.email, clearedToPending, docId]
    );

    if (clearedToPending) {
      try {
        await query(
          `INSERT INTO activities (lead_id, type, content, author, source, created_at)
           VALUES ($1, 'note', $2, $3, 'manual', NOW())`,
          [doc.lead_id, `✅ SignNow document "${doc.document_name}" re-verified — no other-customer data found. Ready to send.`, req.user.email]
        );
      } catch (actErr) {
        console.warn('[signnow] reverify activity log failed:', actErr.message);
      }
    }

    res.json({
      document: {
        id: upd.rows[0].id,
        document_id: docId,
        status: upd.rows[0].status,
        unverified_fields: upd.rows[0].unverified_fields,
        identity_verified_at: upd.rows[0].identity_verified_at,
        identity_verified_by: upd.rows[0].identity_verified_by,
      },
    });
  } catch (e) {
    if (e.code === 'SIGNNOW_NOT_CONFIGURED') {
      return res.status(501).json({ error: 'signnow_not_configured', message: e.message });
    }
    console.error('[signnow] reverify error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /documents/:docId/status — check signing status ─────────────────────
router.get('/documents/:docId/status', async (req, res) => {
  try {
    const { docId } = req.params;

    // First check our DB
    const dbRes = await query('SELECT * FROM signnow_documents WHERE document_id = $1', [docId]);
    if (!dbRes.rows[0]) return res.status(404).json({ error: 'not_found' });

    // Try to get live status from SignNow
    let liveStatus = null;
    let snStatus = null;
    let snSigners = null;
    try {
      liveStatus = await signnowClient.getDocumentStatus(docId);
      // SignNow's GET /document/{id} has no top-level 'status' field.
      // Derive status from field_invites array:
      //   - all fulfilled → 'completed'
      //   - any signatures → 'signed'
      //   - invites exist → 'sent'
      //   - otherwise → 'pending'
      const invites = liveStatus.field_invites || [];
      const allFulfilled = invites.length > 0 && invites.every(i => i.status === 'fulfilled');
      const anySigned = (liveStatus.signatures || []).length > 0;
      snStatus = allFulfilled ? 'completed' : anySigned ? 'signed' : invites.length > 0 ? 'sent' : 'pending';
      snSigners = invites.map(i => ({ email: i.email, role: i.role, status: i.status }));
      await query(
        'UPDATE signnow_documents SET status = $1, signers = $2, updated_at = NOW() WHERE document_id = $3',
        [snStatus, JSON.stringify(snSigners), docId]
      );
    } catch (e) {
      if (e.code === 'SIGNNOW_NOT_CONFIGURED') {
        // Return DB status only
      } else {
        console.warn('[signnow] live status check failed:', e.message);
      }
    }

    res.json({
      document: {
        id: dbRes.rows[0].id,
        document_id: docId,
        document_name: dbRes.rows[0].document_name,
        status: snStatus || dbRes.rows[0].status,
        signers: snSigners || dbRes.rows[0].signers,
        signing_url: dbRes.rows[0].signing_url,
        pdf_url: dbRes.rows[0].pdf_url,
        created_at: dbRes.rows[0].created_at,
        updated_at: dbRes.rows[0].updated_at,
      },
    });
  } catch (e) {
    console.error('[signnow] status error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /documents/:docId/open-link — a VERIFIED, account-correct link to
//    open this document in SignNow ───────────────────────────────────────────
// Production defect fixed here: the frontend used to hand-construct
// `https://app.signnow.com/document/{docId}` directly and link straight to
// it — a hardcoded PRODUCTION web-app host. SignNow runs two entirely
// separate environments (api.signnow.com/app.signnow.com for production,
// api-eval.signnow.com/app-eval.signnow.com for sandbox/eval); a document
// created under Eval credentials genuinely does not exist at
// app.signnow.com and 404s there even though it is completely valid. This
// route never hands back a link without first proving (via a real,
// authenticated call against THIS account's actual API base) that the
// document still exists and is visible to these credentials — any failure
// is reported as a clear, specific error instead of becoming another dead
// link the user clicks into.
router.get('/documents/:docId/open-link', async (req, res) => {
  try {
    const { docId } = req.params;
    const dbRes = await query('SELECT * FROM signnow_documents WHERE document_id = $1', [docId]);
    if (!dbRes.rows[0]) return res.status(404).json({ error: 'not_found', message: 'No record of this document in the CRM.' });

    let liveDoc;
    try {
      liveDoc = await signnowClient.getDocumentStatus(docId);
    } catch (e) {
      if (e.code === 'SIGNNOW_NOT_CONFIGURED') {
        return res.status(501).json({ error: 'signnow_not_configured', message: e.message });
      }
      if (e.code === 'SIGNNOW_DOCUMENT_NOT_FOUND') {
        return res.status(404).json({
          error: 'signnow_document_not_found',
          message: 'This document could not be found in SignNow. It may have been deleted directly in SignNow, created under different credentials than are now configured, or the stored document ID is invalid.',
        });
      }
      console.error('[signnow] open-link: live lookup failed:', e.message);
      return res.status(502).json({ error: 'signnow_lookup_failed', message: 'Could not verify this document with SignNow right now. Please try again.' });
    }

    // Pre-send editor link (POST /v2/documents/{id}/embedded-editor) only
    // works when the document has NOT been sent for signing or signed —
    // check the SAME live signal getDocumentStatus's own status derivation
    // uses, not just our locally-cached status column (which can drift).
    const invites = liveDoc.field_invites || [];
    const notYetSent = invites.length === 0 && (liveDoc.signatures || []).length === 0;

    if (notYetSent) {
      try {
        const url = await signnowClient.getEmbeddedEditorLink(docId);
        return res.json({ url, mode: 'editor' });
      } catch (e) {
        console.warn('[signnow] open-link: embedded-editor failed, falling back to web link:', e.message);
        // Fall through to the plain, environment-corrected web link below —
        // still strictly better than the old hardcoded-host behavior, and
        // the document's existence was already proven above.
      }
    }

    const webBase = await signnowClient.getWebAppBase();
    res.json({ url: `${webBase}/document/${docId}`, mode: 'view' });
  } catch (e) {
    console.error('[signnow] open-link error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /documents/:docId/pdf — download signed PDF ─────────────────────────
router.get('/documents/:docId/pdf', async (req, res) => {
  try {
    const { docId } = req.params;
    const dbRes = await query('SELECT * FROM signnow_documents WHERE document_id = $1', [docId]);
    if (!dbRes.rows[0]) return res.status(404).json({ error: 'not_found' });

    const pdfBuffer = await signnowClient.downloadSignedPdf(docId);
    res.setHeader('Content-Type', 'application/pdf');
    res.send(pdfBuffer);
  } catch (e) {
    if (e.code === 'SIGNNOW_NOT_CONFIGURED') {
      return res.status(501).json({ error: 'signnow_not_configured', message: e.message });
    }
    console.error('[signnow] download error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /documents/:docId — delete a document record ────────────────────
router.delete('/documents/:docId', requireAdminManager, async (req, res) => {
  try {
    const { docId } = req.params;
    await query('DELETE FROM signnow_documents WHERE document_id = $1', [docId]);
    res.json({ success: true, document_id: docId });
  } catch (e) {
    console.error('[signnow] delete error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;