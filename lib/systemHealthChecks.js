/* eslint-disable no-undef */
'use strict';

/**
 * systemHealthChecks — per-integration health evidence for System Health
 * (CRM STABILITY PHASE, System Health audit).
 *
 * Every check function below answers two questions, never one conflated
 * into the other:
 *   1. credential_present — is there ANY evidence this integration has
 *      been configured at all (an env var, a database-stored credential, a
 *      service-account key)? This is always computed, cheap, and never
 *      makes an external network call.
 *   2. live_check — when explicitly requested (verify: true), a genuine
 *      read-only call proving the credential actually works right now.
 *      Never requested implicitly — GET /api/v1/system/info without
 *      ?verify=1 only ever returns credential_present, exactly like the
 *      existing GET /qb/health vs ?verify=1 convention in server.js.
 *
 * "An env var exists" is NEVER reported as "Connected" — only a successful
 * live_check (or, for an OAuth/DB-backed integration, a real stored
 * credential row) earns CONFIGURED, and only a successful live_check earns
 * CONNECTED/DEGRADED/DISCONNECTED. See deriveState() for the exact state
 * machine, applied identically across every integration.
 *
 * Every live check here is a plain, already-used-elsewhere-in-this-
 * codebase, side-effect-free GET: QuickBooks CompanyInfo, Gmail profile,
 * Google Calendar event listing, Google People "me", SignNow user info,
 * Handoff estimates?limit=1, Twilio Account fetch. NONE of them create an
 * invoice, send an email/SMS, send a contract, or modify a contact —
 * exactly the System Health audit's explicit safety requirement.
 *
 * MODULE_FLAG_ENFORCED — updated by the CRM PRODUCTION final reliability
 * audit. The original System Health audit found company_settings
 * .enabled_modules.{gmail,sms,website_intake} had ZERO code consumers.
 * `gmail` and `website_intake` are now fixed: routes/gmail.js and
 * routes/leadEmails.js (the Gmail admin mailbox-read/diagnostic UI and the
 * lead-scoped email-history read) gate on `gmail`; routes/websiteLeads.js's
 * POST/DELETE-test routes gate on `website_intake` (GET status stays
 * reachable, mirroring routes/metaWebhook.js's own GET-bypass). `sms`
 * remains, by DELIBERATE DESIGN, never gated: its one consumer
 * (lib/reminderAlerts.js's Twilio critical-alert channel to STAFF) exists
 * specifically to be independent of everything else, including a
 * company_settings/DB read that might itself be struggling during the
 * exact outage the alert is about — see that file's own header and
 * test/moduleGateCoverage.test.js's structural guard against adding one.
 *
 * IMPORTANT caveat for `gmail`: gating only covers the admin read-only
 * surface. Gmail remains this CRM's SOLE email-sending transport
 * (routes/emails.js, the reminder worker) — disabling the `gmail` module
 * does NOT stop reminders/alerts from sending, by deliberate choice (that
 * would be "stop all customer/staff email," a product decision requiring
 * explicit sign-off, not a side-effect of closing this structural gap). A
 * System Health "Gmail: DISABLED" reading means "the admin mailbox-read UI
 * is off," not "no email is being sent."
 */

const { query } = require('../db/client');
const companyConfig = require('./companyConfig');

const MODULE_FLAG_ENFORCED = Object.freeze({
  quickbooks: true,
  gmail: true,            // now gates routes/gmail.js + routes/leadEmails.js (admin read UI only — see header)
  google_calendar: true,
  google_contacts: true,
  signnow: true,
  handoff: true,
  handoff_estimates_sync: false, // no company_settings toggle of its own — rides on the `quickbooks` module; see checkHandoffEstimatesSync header
  meta: true,
  sms: false,             // deliberate, permanent exception — see header
  website_intake: true,   // now gates routes/websiteLeads.js's POST/DELETE-test routes
  database_backup: false, // not a company_settings-gated integration — always checked, see checkDatabaseBackup header
});

function nowIso() { return new Date().toISOString(); }

function liveCheck(ok, degraded, message, detail) {
  return { ok: !!ok, degraded: !!degraded, message, checked_at: nowIso(), detail: detail || null };
}

function notConfigured() {
  return { credential_present: false, credential_source: 'none', missing_env: [], supports_live_check: true, live_check: null };
}

// November 2026: a genuine, longer-horizon Intuit monthly API-call quota
// exhaustion was previously reported identically to an ordinary short-term
// 429 ("likely transient") — misleading, since no client-side retry/backoff
// can resolve a monthly quota; it only clears on Intuit's own billing-cycle
// reset or an API-plan upgrade. Returns null when `detail` isn't this
// specific, classified reason (lib/qbTokenManager.js#classifyIntuitFailureReason),
// so every other case falls through to the existing generic message unchanged.
function quotaExhaustedMessage(detail) {
  if (!detail || detail.reason !== 'quota_exhausted') return null;
  return `QuickBooks API monthly call quota exhausted${detail.throttlePlanName ? ` (${detail.throttlePlanName})` : ''} — this will NOT resolve automatically; it clears only when Intuit's monthly quota resets or the app's API plan is upgraded. Contact Intuit Developer Support if this persists.`;
}

// ── QuickBooks ───────────────────────────────────────────────────────────
async function checkQuickBooks({ verify }) {
  const tokenStore = require('./qbTokenStore');
  // Same single resolver server.js and every QB-calling module uses (see
  // lib/qbEnvironment.js) — hostname and credential-key can never diverge.
  const { environment: QB_ENVIRONMENT, misconfigured: environmentMisconfigured } = require('./qbEnvironment').resolveQbEnvironment();
  const QB_API_BASE = require('./qbEnvironment').resolveQbApiBase(QB_ENVIRONMENT);

  let tokens = null;
  try { tokens = await tokenStore.loadPersistedTokens(QB_ENVIRONMENT); } catch (e) { /* treat as absent */ }
  if (!tokens) return notConfigured();

  let credentialStatus = null;
  try { credentialStatus = await tokenStore.credentialStatus(QB_ENVIRONMENT); } catch (e) { /* best-effort */ }

  // Sanitized shared rate-limit breaker visibility (lib/qbRateLimitBreaker.js,
  // October 2026 "sustained 429" incident, round 2) — state/counts/timestamps
  // only, never a request body, customer id, or financial amount. Surfaced
  // regardless of `verify` (cheap, read-only) so an admin can see cooldown
  // state even on the ordinary (non-live-check) System Health load.
  let circuitBreaker = null;
  try { circuitBreaker = await require('./qbRateLimitBreaker').getState(); } catch (e) { /* best-effort */ }

  let live_check = null;
  if (verify) {
    const breakerCoolingDown = require('./qbRateLimitBreaker').isCoolingDown(circuitBreaker);
    if (breakerCoolingDown) {
      // We already know Intuit is being rate-limited — report DEGRADED
      // directly instead of spending this admin-triggered live call (which
      // qbApiRequest's own breaker gate would just skip anyway, less
      // informatively). This never masks a genuinely revoked credential —
      // a revoked credential is recorded via credentialStatus/markRevoked,
      // completely independent of this breaker, and will still show
      // 'revoked' here and DISCONNECTED once the cooldown ends and a real
      // verify runs.
      live_check = liveCheck(false, true,
        quotaExhaustedMessage(circuitBreaker.last_failure_detail)
          || `QuickBooks API rate-limited — circuit breaker open until ${circuitBreaker.cooldown_until}; skipping this live verification to avoid adding load.`,
        { credentialStatus, circuit_breaker: circuitBreaker });
    } else {
      const qbTokenManager = require('./qbTokenManager');
      try {
        const result = await qbTokenManager.verifyConnection(QB_ENVIRONMENT, QB_API_BASE);
        if (result.reconnectRequired) {
          live_check = liveCheck(false, false, 'Reconnect required — the refresh token has expired or been revoked. An admin must re-authorize via Settings → Integrations.', { credentialStatus });
        } else if (result.ok) {
          live_check = liveCheck(true, false, 'Verified via a read-only CompanyInfo call.', { credentialStatus });
        } else {
          // This verify call itself just went through qbApiRequest, which
          // (on a 429/5xx) already classified and persisted the failure to
          // the SAME shared breaker state read above — re-read it fresh
          // rather than re-deriving the classification a second way.
          let freshDetail = null;
          try { freshDetail = (await require('./qbRateLimitBreaker').getState())?.last_failure_detail; } catch (e2) { /* best-effort */ }
          live_check = liveCheck(false, true,
            quotaExhaustedMessage(freshDetail) || `QuickBooks API returned HTTP ${result.status} — likely transient.`,
            { credentialStatus });
        }
      } catch (e) {
        live_check = liveCheck(false, true, e.message, { credentialStatus });
      }
    }
  }
  // Locally-measured API usage/quota visibility (November 2026 "API quota
  // management" audit) — cheap, read-only, surfaced regardless of
  // `verify`. See lib/qbApiUsageTracker.js's own header for the full
  // "locally measured, never Intuit-confirmed" caveat this field's own
  // `measurement_note` repeats for anyone reading just this JSON.
  let apiUsage = null;
  try { apiUsage = await require('./qbApiUsageTracker').getUsageSnapshot(); } catch (e) { /* best-effort */ }
  let customerCache = null;
  try { customerCache = await require('./qbCustomerCache').getCacheStats(); } catch (e) { /* best-effort */ }
  // November 2026 "QB API consumption root-cause investigation" follow-up:
  // the per-entity/per-subsystem breakdown (WHICH call shape is driving
  // usage), the real gap the single aggregate apiUsage number above could
  // never answer on its own.
  let apiUsageBreakdown = null;
  try { apiUsageBreakdown = await require('./qbApiUsageTracker').getUsageBreakdown(); } catch (e) { /* best-effort */ }

  return {
    credential_present: true, credential_source: 'database', missing_env: [], supports_live_check: true,
    live_check, circuit_breaker: circuitBreaker, environment_misconfigured: environmentMisconfigured,
    api_usage: apiUsage, api_usage_breakdown: apiUsageBreakdown, customer_cache: customerCache,
  };
}

// ── Gmail ────────────────────────────────────────────────────────────────
async function checkGmail({ verify }) {
  const gmailCredentialStore = require('./gmailCredentialStore');
  const ENVIRONMENT = process.env.QB_ENVIRONMENT || process.env.NODE_ENV || 'production';
  let cred = null;
  try { cred = await gmailCredentialStore.loadGmailCredential(ENVIRONMENT); } catch (e) { /* treat as absent */ }
  if (!cred || !cred.refresh_token) return notConfigured();

  let live_check = null;
  if (verify) {
    const gmailSender = require('./gmailSender');
    try {
      const token = await gmailSender.refreshAccessToken();
      const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`Gmail profile check failed HTTP ${res.status}`);
      const profile = await res.json();
      live_check = liveCheck(true, false, 'Verified via a read-only profile call.', { emailAddress: profile.emailAddress });
    } catch (e) {
      const disconnected = e instanceof gmailSender.GmailCredentialsError;
      live_check = liveCheck(false, !disconnected, disconnected ? 'Reconnect required — ' + e.message : e.message, null);
    }
  }
  return { credential_present: true, credential_source: 'database', missing_env: [], supports_live_check: true, live_check };
}

// ── Google Calendar ──────────────────────────────────────────────────────
async function checkGoogleCalendar({ verify }) {
  const required = ['GOOGLE_SERVICE_ACCOUNT_KEY'];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length > 0) return { credential_present: false, credential_source: 'none', missing_env: missing, supports_live_check: true, live_check: null };

  let live_check = null;
  if (verify) {
    const calendarClient = require('./booking/googleCalendarClient');
    const calendarId = process.env.GOOGLE_CALENDAR_ID || 'primary';
    try {
      const now = new Date();
      const in1Min = new Date(now.getTime() + 60000);
      // listEvents acting as the service account itself (no DWD impersonation)
      // is the SAME code path already used for availability reads elsewhere
      // in this codebase — a tiny, genuinely read-only window, never a write.
      await calendarClient.listEvents(calendarId, now.toISOString(), in1Min.toISOString());
      live_check = liveCheck(true, false, `Verified via a read-only event listing on calendar "${calendarId}".`, { calendarId });
    } catch (e) {
      live_check = liveCheck(false, !!e.isQuota, e.isQuota ? 'Google Calendar quota exceeded — likely transient.' : e.message, { calendarId });
    }
  }
  return { credential_present: true, credential_source: 'service_account', missing_env: [], supports_live_check: true, live_check };
}

// Read-only, credential-independent evidence of whether Contacts sync is
// actually COMPLETING end-to-end — distinct from "the credential works"
// (live_check above). A nonzero dead_count means bounded retry already gave
// up on at least one lead (see lib/googleContactsOutbox.js); that is real
// signal regardless of whether GOOGLE_CONTACTS_SUB is set for a live check.
async function googleContactsSyncEvidence() {
  try {
    const { rows } = await query(
      `SELECT COUNT(*) FILTER (WHERE status IN ('pending', 'failed')) AS pending,
              COUNT(*) FILTER (WHERE status = 'dead') AS dead,
              MAX(updated_at) FILTER (WHERE status = 'synced') AS last_synced_at
       FROM google_contacts_outbox`
    );
    return {
      pending_count: Number(rows[0]?.pending || 0),
      dead_count: Number(rows[0]?.dead || 0),
      last_synced_at: rows[0]?.last_synced_at || null,
    };
  } catch (e) {
    return null;
  }
}

// ── Google Contacts ──────────────────────────────────────────────────────
// November 2026 investigation: an operator confirmed (independently, off
// this card — contacts visibly appearing on her phone) that sync IS
// working, yet this card read "Configured" with a message implying nothing
// could be confirmed at all. `sync_evidence` was already queried and
// returned, but `sub_configured` (below) was missing, so neither the
// backend nor the frontend could explain WHY no live check ran, or that the
// evidence already on the card is real, historical proof of success —
// readers had to already know this file's own header comment to connect
// the dots. Added `sub_configured` (whether GOOGLE_CONTACTS_SUB is set at
// all, in every return branch) so the frontend can render an accurate,
// specific explanation instead of leaving the operator to guess. This never
// changes `state` — CONFIGURED only ever becomes CONNECTED via a REAL live
// check (below), never inferred from historical sync evidence alone, same
// principle as the Handoff Estimates fix: evidence of past success is
// context, never a substitute for an actual, current verification.
async function checkGoogleContacts({ verify }) {
  const sync_evidence = await googleContactsSyncEvidence();
  const required = ['GOOGLE_SERVICE_ACCOUNT_KEY'];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length > 0) return { credential_present: false, credential_source: 'none', missing_env: missing, supports_live_check: true, live_check: null, sync_evidence, sub_configured: false };

  // The People API has no "service account acting as itself" path — a real
  // live check REQUIRES domain-wide-delegation impersonation of a real
  // mailbox. That mailbox is installation-specific and must never be
  // guessed/hardcoded (see lib/googleContactsOutbox.js's own EC-specific
  // fallback — explicitly NOT reused here). Without GOOGLE_CONTACTS_SUB set,
  // this integration is CONFIGURED (credential present) but not live-checked
  // — an honest "cannot verify" rather than a guessed check. sync_evidence
  // (above) still distinguishes "configured" from "actually syncing" even
  // without a live connectivity check.
  const sub = process.env.GOOGLE_CONTACTS_SUB;
  if (!sub) {
    return { credential_present: true, credential_source: 'service_account', missing_env: [], supports_live_check: false, live_check: null, sync_evidence, sub_configured: false };
  }

  let live_check = null;
  if (verify) {
    const contactsClient = require('./googleContactsClient');
    try {
      const token = await contactsClient.getAccessToken(sub);
      // November 2026 production incident: this previously called
      // `people.get(resourceName='people/me')` — a DIFFERENT People API RPC
      // method from anything the real, already-proven-working sync path
      // (lib/googleContactsClient.js's createOrUpdateContact/findContact/
      // getContact) ever calls. That call returned HTTP 403 even with a
      // valid token for the SAME scope, SAME service account, and SAME
      // impersonated identity the real sync path already uses successfully
      // in production (confirmed: a token-exchange failure — a genuinely
      // missing scope/DWD grant/wrong impersonated account — throws a
      // DIFFERENT, distinct error from getAccessToken() itself, e.g.
      // CONTACTS_SCOPE_NOT_CONFIGURED; this 403 only ever happened on the
      // subsequent people/me fetch, after a token was already obtained).
      // `people.get('people/me')` reads the impersonated user's OWN profile
      // card — a narrower, differently-authorized surface than
      // `people.searchContacts`/`createContact`/`updateContact`, which
      // operate on that user's Contacts list and are exactly what the real
      // feature depends on. Fixed by reusing the SAME RPC method
      // (searchContacts) and the SAME readMask shape
      // lib/googleContactsClient.js#findContact already uses for every real
      // sync, with a query guaranteed never to match a real contact — this
      // verifies the identical auth/scope/endpoint class the feature
      // actually needs, touches zero real contact data, and correctly
      // surfaces a genuine failure (unlike findContact() itself, which
      // intentionally swallows a non-ok response as "not found" for its own
      // create-or-update use case — wrong behavior for a health check,
      // which must not silently report success on a real failure).
      const probeQuery = encodeURIComponent('health-check-probe-does-not-exist@invalid.example');
      const res = await fetch(
        `https://people.googleapis.com/v1/people:searchContacts?query=${probeQuery}&readMask=names,emailAddresses,phoneNumbers`,
        { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }
      );
      if (!res.ok) throw new Error(`Google Contacts check failed HTTP ${res.status}`);
      live_check = liveCheck(true, false, `Verified via a read-only contacts search call impersonating ${sub} (the same People API method the real sync uses).`, { impersonating: sub });
    } catch (e) {
      live_check = liveCheck(false, false, e.message, { impersonating: sub });
    }
  }
  return { credential_present: true, credential_source: 'service_account', missing_env: [], supports_live_check: true, live_check, sync_evidence, sub_configured: true };
}

// ── Google Sheets Export (Leads Export feature) ─────────────────────────────
// December 2026 production incident: a real admin (yaron@) clicked "Export
// to Sheets" and got SHEETS_SCOPE_NOT_CONFIGURED — confirmed, by reading
// lib/leadsExportSheets.js's own code, to require a DOMAIN-WIDE DELEGATION
// scope (`drive.file`) on the SAME service account Calendar/Contacts
// already use, but DIFFERENT from either of their scopes (`calendar`/
// `contacts`) — so a Workspace admin must explicitly add this one, on top
// of (never replacing) what's already granted. There was previously no way
// for an admin to find out, from inside the CRM, WHICH existing
// Domain-Wide Delegation entry to edit — only a generic error string in the
// Leads Export modal. This check closes that gap: it surfaces the service
// account's own `client_email`/`client_id` (both already present, non-secret
// identifiers inside the already-configured GOOGLE_SERVICE_ACCOUNT_KEY —
// never the private_key) so the admin can match it to the exact entry in
// admin.google.com → Security → Access and data control → API controls →
// Domain-wide delegation, and the exact scope string to add.
async function checkGoogleSheetsExport({ verify }) {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  const required_scope = 'https://www.googleapis.com/auth/drive.file';
  if (!raw) {
    return { credential_present: false, credential_source: 'none', missing_env: ['GOOGLE_SERVICE_ACCOUNT_KEY'], supports_live_check: true, live_check: null, service_account: null, required_scope };
  }

  let service_account = null;
  try {
    const sa = JSON.parse(raw);
    service_account = { client_email: sa.client_email || null, client_id: sa.client_id || null };
  } catch (_e) {
    service_account = null;
  }

  // A live check needs a real mailbox to impersonate. Real exports
  // impersonate the REQUESTING CRM USER's own email (see
  // lib/leadsExportSheets.js#resolveSub) — never this probe address — so
  // this only ever verifies the DOMAIN-WIDE grant itself (does ANY
  // impersonation + the drive.file scope work at all), not any one
  // specific user's own eligibility.
  const sub = process.env.GOOGLE_SHEETS_EXPORT_SUB || process.env.GOOGLE_CONTACTS_SUB || null;
  let live_check = null;
  if (verify) {
    if (!sub) {
      live_check = liveCheck(false, true, 'No GOOGLE_SHEETS_EXPORT_SUB/GOOGLE_CONTACTS_SUB configured to impersonate for a live probe — this does not mean exports are broken, only that this specific check has no mailbox to test with. A real export impersonates the requesting CRM user directly.', { impersonating: null });
    } else {
      try {
        const sheetsClient = require('./leadsExportSheets');
        const token = await sheetsClient.getAccessToken(sub);
        // December 2026: getAccessToken alone only proves the Domain-Wide
        // Delegation SCOPE is granted — it never calls the Sheets API
        // itself, so a real production export failed with a DIFFERENT,
        // SEPARATE blocker (the Sheets API not yet enabled on the Google
        // Cloud project) that this check could not see until this probe
        // was added. probeSheetsApiReachable creates/deletes nothing — a
        // GET against a nonexistent spreadsheet id, classified purely by
        // Google's own response.
        const probe = await sheetsClient.probeSheetsApiReachable(token);
        if (probe.ok) {
          live_check = liveCheck(true, false, `Verified — the service account can obtain a drive.file-scoped token impersonating ${sub}, AND the Sheets API itself is reachable (confirmed via a read-only probe call). A real export impersonates the requesting CRM user, not this fixed probe address, so this confirms the DOMAIN-WIDE grant and the Google Cloud project's API enablement both work, not every individual user's eligibility.`, { impersonating: sub });
        } else {
          live_check = liveCheck(false, false, probe.error.message, { impersonating: sub, code: probe.error.code || null, consoleUrl: probe.error.consoleUrl || null, service: probe.error.service || null });
        }
      } catch (e) {
        live_check = liveCheck(false, false, e.message, { impersonating: sub, code: e.code || null, consoleUrl: e.consoleUrl || null, service: e.service || null });
      }
    }
  }

  return { credential_present: true, credential_source: 'service_account', missing_env: [], supports_live_check: true, live_check, service_account, required_scope };
}

// ── SignNow ──────────────────────────────────────────────────────────────
async function checkSignNow({ verify }) {
  const signnowClient = require('./signnowClient');
  const authMethod = signnowClient.getAuthMethod();
  if (authMethod === 'none') return notConfigured();

  let live_check = null;
  if (verify) {
    try {
      const status = await signnowClient.checkConnection();
      if (status.connected) {
        live_check = liveCheck(true, false, 'Verified via a read-only user-info call.', { environment: status.environment || null, email: status.email || null });
      } else {
        live_check = liveCheck(false, false, status.message || 'SignNow reported not connected.', { error: status.error || null });
      }
    } catch (e) {
      live_check = liveCheck(false, true, e.message, null);
    }
  }
  return { credential_present: true, credential_source: authMethod === 'api_key' ? 'env' : 'database', missing_env: [], supports_live_check: true, live_check };
}

// ── Handoff ──────────────────────────────────────────────────────────────
async function checkHandoff({ verify }) {
  const handoffClient = require('./handoffClient');
  let apiKey = null;
  try { apiKey = await handoffClient.getApiKey(); } catch (e) { return notConfigured(); }

  let live_check = null;
  if (verify) {
    try {
      const result = await handoffClient.checkAuth(apiKey);
      if (result.connected && !result.warning) {
        live_check = liveCheck(true, false, 'Verified via a read-only estimates?limit=1 call.', null);
      } else if (result.connected && result.warning) {
        live_check = liveCheck(true, true, result.warning, null);
      } else {
        live_check = liveCheck(false, false, result.reason === 'invalid_key' ? 'The stored Handoff API key was rejected.' : 'Handoff reported not connected.', { reason: result.reason || null });
      }
    } catch (e) {
      live_check = liveCheck(false, true, e.message, null);
    }
  }
  return { credential_present: true, credential_source: 'database_or_env', missing_env: [], supports_live_check: true, live_check };
}

// ── Handoff Estimates via QuickBooks (SEPARATE from the Direct Handoff API
//    check above) ────────────────────────────────────────────────────────
// Production architecture (confirmed, October 2026 Handoff investigation):
// Handoff sends its estimates into QuickBooks directly — this installation
// has no Handoff API key and is not pursuing a direct Handoff API
// connection (checkHandoff above correctly reports NOT_CONFIGURED for
// that). The actual, actively-used pipeline is Handoff → QuickBooks → CRM:
// the QB Estimate Sync cron (server.js, every 15 min, runQbEstimateSync)
// plus the per-lead sync-estimates button (routes/leadQB.js) and the QB
// webhook receiver's own full rescan (routes/qbWebhook.js) match QB
// Estimates to CRM leads (lib/qbMatch.js) and persist them into
// handoff_estimates with sync_source = 'QuickBooks'. Reporting that
// pipeline under the SAME "Handoff" card as the unused direct-API
// credential conflated two unrelated things — this check reports the real
// pipeline's own evidence instead.
//
// November 2026 investigation (production report: card showed "Degraded",
// last-sync timestamp frozen ~7 weeks in the past, while Railway env vars
// showed QB_SYNC_CRON_ENABLED=false): the PREVIOUS version of this check
// only ever looked at the scheduled cron's own sync_cursors row, and (worse)
// its `cursor?.last_successful_sync_at || counts?.last_synced_at` fallback
// would have silently preferred a FRESHER webhook/manual timestamp over a
// stale cron one had the cursor row been absent — which, per the explicit
// requirement this fix was built against, must never happen: a disabled
// scheduled sync has to stay visible even when other sync activity looks
// recent, not get quietly averaged away into "healthy". Fixed by reporting
// THREE separate pieces of evidence instead of collapsing them into one
// timestamp:
//   1. scheduled_sync — the cron's own cursor (last_successful_sync_at,
//      last_attempted_at) PLUS whether QB_SYNC_CRON_ENABLED actually allows
//      it to run at all (lib/qbSyncCronConfig.js — the SAME flag server.js
//      itself checks, so the two can never disagree about this).
//   2. webhook_sync — when the QB webhook receiver last actually triggered
//      a rescan, read from the SAME app_settings debounce row
//      lib/qbWebhookDebounce.js already maintains (routes/qbWebhook.js
//      claims it only when a relevant notification arrives and the
//      breaker/debounce guards let the trigger through) — a precise,
//      directly-attributable signal, unlike handoff_estimates.source (set
//      only at row CREATION, never updated on a later touch by a different
//      sync path, so it can't reliably say who touched a row most recently).
//   3. recency — unchanged: live COUNT(*)/match/unmatch totals and the
//      table-wide MAX(last_synced_at), covering ALL sync paths together.
// The overall ok/degraded verdict NEVER reports healthy while the scheduled
// cron is disabled, regardless of how recent webhook/manual activity is —
// recent webhook activity is surfaced as additional context in the message,
// never as a substitute for "the scheduled sync is working".
async function checkHandoffEstimatesSync() {
  const cronEnabled = require('./qbSyncCronConfig').isEstimateSyncCronEnabled();

  let cursor = null;
  try {
    const { rows } = await query(
      `SELECT last_successful_sync_at, last_attempted_at, last_sync_summary FROM sync_cursors WHERE integration = 'quickbooks_estimates'`
    );
    cursor = rows[0] || null;
  } catch (e) { /* best-effort — table may not exist yet on an older install */ }

  let counts = null;
  try {
    const { rows } = await query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE match_status = 'matched')::int AS matched,
              COUNT(*) FILTER (WHERE match_status = 'unmatched')::int AS unmatched,
              MAX(last_synced_at) AS last_synced_at
       FROM handoff_estimates WHERE sync_source = 'QuickBooks'`
    );
    counts = rows[0] || null;
  } catch (e) { /* best-effort */ }

  // lib/qbWebhookDebounce.js claims this exact app_settings row every time
  // routes/qbWebhook.js actually triggers a webhook-driven estimate rescan
  // (not merely every webhook POST received — only ones that pass the
  // breaker/debounce guards and contained a relevant notification). Reading
  // it the same way lib/qbRateLimitBreaker.js#getState already does for its
  // own app_settings-backed state.
  let webhookLastTriggeredAt = null;
  try {
    const { rows } = await query(`SELECT value FROM app_settings WHERE key = 'qb_webhook_debounce'`);
    webhookLastTriggeredAt = rows[0] ? rows[0].value : null;
  } catch (e) { /* best-effort — table may not exist yet, or no webhook has ever fired */ }

  const hasAnyData = !!(cursor || (counts && counts.total > 0) || webhookLastTriggeredAt);
  if (!hasAnyData) {
    return { credential_present: false, credential_source: 'none', missing_env: [], supports_live_check: false, live_check: null };
  }

  // The cron runs every 15 minutes — an hour with no successful run (or no
  // webhook trigger) is a real staleness signal, not a false positive from
  // normal jitter. Same window used for both signals for consistency.
  const RECENT_WINDOW_MS = 60 * 60 * 1000;
  const isRecent = (ts) => !!ts && Number.isFinite(new Date(ts).getTime()) && (Date.now() - new Date(ts).getTime()) < RECENT_WINDOW_MS;

  const scheduledLastSuccess = cursor?.last_successful_sync_at || null;
  const scheduledLastAttempt = cursor?.last_attempted_at || null;
  const scheduledRecentSuccess = isRecent(scheduledLastSuccess);
  const webhookRecentlyActive = isRecent(webhookLastTriggeredAt);

  let ok, degraded, message;
  if (!cronEnabled) {
    // The scheduled full-rescan is explicitly turned off via
    // QB_SYNC_CRON_ENABLED=false — this is ALWAYS surfaced distinctly and
    // is NEVER reported as healthy, no matter how recent webhook/manual
    // activity is. Recent webhook activity is informative context only.
    ok = false;
    degraded = true;
    message = webhookRecentlyActive
      ? `Scheduled estimate sync is disabled (QB_SYNC_CRON_ENABLED=false). The webhook last triggered a sync ${webhookLastTriggeredAt} — estimates may still be updating via webhook or manual sync, but the scheduled full rescan is NOT running.`
      : `Scheduled estimate sync is disabled (QB_SYNC_CRON_ENABLED=false), and no recent webhook-triggered sync activity was found either.`;
  } else if (scheduledRecentSuccess) {
    ok = true;
    degraded = false;
    message = `Last automatic QuickBooks estimate sync completed ${scheduledLastSuccess}.`;
  } else if (scheduledLastSuccess) {
    ok = false;
    degraded = true;
    message = `Scheduled sync is enabled, but the last successful run was ${scheduledLastSuccess} — over an hour ago; the 15-minute cron may not be running.`;
  } else {
    ok = false;
    degraded = true;
    message = 'Scheduled sync is enabled, but no successful automatic sync has completed yet.';
  }

  return {
    credential_present: true,
    credential_source: 'database',
    missing_env: [],
    supports_live_check: false,
    live_check: liveCheck(ok, degraded, message, { last_sync_summary: cursor?.last_sync_summary || null }),
    scheduled_sync: {
      enabled: cronEnabled,
      last_successful_sync_at: scheduledLastSuccess,
      last_attempted_at: scheduledLastAttempt,
    },
    webhook_sync: {
      last_triggered_at: webhookLastTriggeredAt,
      recently_active: webhookRecentlyActive,
    },
    recency: {
      total_estimates: counts?.total || 0,
      matched: counts?.matched || 0,
      unmatched: counts?.unmatched || 0,
      last_synced_at: counts?.last_synced_at || null,
    },
  };
}

// ── Twilio (sms) ─────────────────────────────────────────────────────────
// NOTE: this does not correspond to any customer-facing SMS feature or
// inbound webhook — it is lib/reminderAlerts.js's internal critical-alert
// channel to STAFF, unconditional on the `sms` module flag (see
// MODULE_FLAG_ENFORCED above and companyConfigContract.js's own note).
async function checkTwilio({ verify }) {
  const required = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM'];
  const missing = required.filter((k) => !process.env[k]);

  // Inbound-webhook evidence — the real signal for "does an inbound reply
  // actually reach this CRM," completely independent of outbound-send
  // credential presence (October 2026 incident: outbound worked perfectly
  // while every inbound reply/status callback silently 401'd — see
  // lib/smsClient.js#webhookBaseUrl's header). Always computed (even if
  // outbound credentials are missing) since this is DB-only, no outbound
  // call. Mirrors checkWebsiteIntake's established "recency + rejection"
  // pattern for an inbound-webhook-only integration.
  let recency = null, delivery_failures = null, outbound_delivery = null;
  try {
    const smsService = require('./smsService');
    const inboundHealth = await smsService.getInboundWebhookHealth();
    recency = inboundHealth.recency;
    delivery_failures = inboundHealth.delivery_failures;
  } catch (e) { /* best-effort — never fail the whole check on this */ }

  // Outbound delivery evidence (November 2026, same outbound-SMS-visibility
  // pass as lib/smsOutboundNotify.js) — attempts/delivered/failed counts,
  // recent error codes, and the last time any status callback actually
  // updated a row (proof the status-callback pipeline itself is alive).
  // Always computed, independent of outbound-send credential presence —
  // DB-only, same convention as `recency`/`delivery_failures` above.
  try {
    const smsService = require('./smsService');
    outbound_delivery = await smsService.getOutboundDeliveryEvidence();
  } catch (e) { /* best-effort — never fail the whole check on this */ }

  // The exact webhook URLs Twilio Console must be configured with, and
  // which env var they were actually computed from — directly comparable,
  // character for character, against the Messaging Service's "Incoming
  // Messages" webhook URL in Twilio Console, without needing Railway log
  // or Twilio Console access to self-diagnose a mismatch.
  const smsClient = require('./smsClient');
  const base = smsClient.webhookBaseUrl();
  const webhook_config = {
    base_url_source: smsClient.webhookBaseUrlSource(),
    inbound_webhook_url: base ? `${base}/api/v1/sms-webhook/inbound` : null,
    status_webhook_url: base ? `${base}/api/v1/sms-webhook/status` : null,
  };

  // Reply-notification gate state — October 2026 report: an inbound reply
  // was received and matched correctly, but the rep/Yaron EMAIL notification
  // never arrived. lib/smsReplyNotify.js's notifyAssignedRep/
  // notifyUnmatchedForReview both silently no-op whenever
  // SMS_REPLY_NOTIFICATIONS_ENABLED !== 'true' (by design — safe-by-default,
  // same precedent as REMINDER_DRY_RUN). Not a bug if the switch is simply
  // off; this surfaces that fact without needing Railway env var access.
  // There is no separate "notification worker" process for this — it fires
  // synchronously, awaited, inside the same qb-proxy-server inbound-webhook
  // request handler (routes/sms.js); if inbound messages are being received
  // and matched (recency above is non-null), that code path is already
  // running.
  //
  // November 2026 — the prior SMS-to-Yaron forward
  // (forwardToYaronBestEffort/SMS_REPLY_FORWARD_TO) has been RETIRED per a
  // revised notification-design decision: inbound replies notify
  // exclusively by email now, never a second outbound Twilio SMS. This
  // block intentionally no longer reports a forward-destination field.
  const smsReplyNotify = require('./smsReplyNotify');
  const smsOutboundNotify = require('./smsOutboundNotify');
  const notification_config = {
    reply_notifications_enabled: smsReplyNotify.replyNotificationsEnabled(),
    sms_sent_notifications_enabled: smsOutboundNotify.sentNotificationsEnabled(),
    sms_delivery_failure_notifications_enabled: smsOutboundNotify.deliveryFailureNotificationsEnabled(),
  };

  if (missing.length > 0) {
    return { credential_present: false, credential_source: 'none', missing_env: missing, supports_live_check: true, live_check: null, recency, delivery_failures, outbound_delivery, webhook_config, notification_config };
  }

  let live_check = null;
  if (verify) {
    try {
      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;
      const basic = Buffer.from(`${sid}:${token}`).toString('base64');
      // GET /Accounts/{sid}.json is Twilio's own read-only account-fetch
      // endpoint — never sends an SMS, never touches a message resource.
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}.json`, {
        headers: { Authorization: `Basic ${basic}`, Accept: 'application/json' },
      });
      if (res.status === 401) { live_check = liveCheck(false, false, 'Twilio rejected the stored Account SID/Auth Token.', null); }
      else if (!res.ok) { live_check = liveCheck(false, true, `Twilio account check failed HTTP ${res.status}.`, null); }
      else {
        const data = await res.json();
        live_check = liveCheck(data.status === 'active', data.status !== 'active', `Verified via a read-only account fetch (status: ${data.status}).`, { status: data.status });
      }
    } catch (e) {
      live_check = liveCheck(false, true, e.message, null);
    }
  }
  return { credential_present: true, credential_source: 'env', missing_env: [], supports_live_check: true, live_check, recency, delivery_failures, outbound_delivery, webhook_config, notification_config };
}

// ── Meta / Facebook Lead Ads ─────────────────────────────────────────────
// Inbound-webhook-only — no stored page/user access token exists anywhere
// in this codebase to make ANY outbound Graph API call with, so there is no
// safe live check to perform. Recency of the last Meta-sourced lead
// actually received is a genuine, read-only (DB-only) evidence signal
// instead of a fabricated API call.
async function checkMeta({ verify }) {
  const missing = process.env.META_APP_SECRET ? [] : ['META_APP_SECRET'];
  if (missing.length > 0) return { credential_present: false, credential_source: 'none', missing_env: missing, supports_live_check: false, live_check: null };

  let detail = null;
  try {
    const { rows } = await query(`SELECT MAX(created_at) AS last_at, COUNT(*)::int AS total FROM leads WHERE source = 'Instagram / Facebook'`);
    detail = { last_lead_received_at: rows[0]?.last_at || null, total_leads_received: rows[0]?.total || 0 };
  } catch (e) { /* best-effort, never fail the whole check on this */ }

  return { credential_present: true, credential_source: 'webhook_secret', missing_env: [], supports_live_check: false, live_check: null, recency: detail };
}

// ── Website Lead Intake ──────────────────────────────────────────────────
// Inbound-webhook-only, same reasoning as Meta above: no outbound call is
// possible or meaningful — the real evidence is whether the webhook has
// actually received anything recently.
const WEBSITE_INTAKE_E2E_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

async function checkWebsiteIntake({ verify }) {
  const missing = process.env.WEBSITE_LEAD_WEBHOOK_SECRET ? [] : ['WEBSITE_LEAD_WEBHOOK_SECRET'];
  if (missing.length > 0) return { credential_present: false, credential_source: 'none', missing_env: missing, supports_live_check: false, live_check: null };

  let detail = null;
  try {
    const { rows } = await query(`SELECT MAX(received_at) AS last_at, COUNT(*)::int AS total FROM website_lead_receipts WHERE is_test = FALSE`);
    detail = { last_lead_received_at: rows[0]?.last_at || null, total_leads_received: rows[0]?.total || 0 };
  } catch (e) { /* best-effort */ }

  // Rejected delivery attempts (missing/mismatched secret, module disabled) —
  // see db/migrations/2026-58-website-lead-intake-rejections.sql. A real
  // signal distinguishing "nothing has ever tried to deliver" from "the
  // website has been trying and getting rejected" (e.g. a secret rotated on
  // one side but not the other) — otherwise invisible, since a rejection
  // never reaches website_lead_receipts.
  let delivery_failures = null;
  try {
    const { rows } = await query(
      `SELECT COUNT(*) FILTER (WHERE received_at > NOW() - INTERVAL '24 hours')::int AS recent_24h,
              COUNT(*)::int AS total, MAX(received_at) AS last_at
       FROM website_lead_intake_rejections`
    );
    delivery_failures = { recent_24h: rows[0]?.recent_24h || 0, total: rows[0]?.total || 0, last_rejected_at: rows[0]?.last_at || null };
  } catch (e) { /* best-effort */ }

  // "configuration" (secret set) vs "connectivity" (N/A — no outbound call
  // exists for an inbound webhook) vs "end-to-end functionality" (has the
  // FULL pipeline — webhook auth, dedup, lead creation — actually succeeded
  // recently?), kept as three explicitly distinct answers rather than
  // conflating "secret is set" with "it's working." Never auto-triggers a
  // synthetic delivery to find out — the existing admin-only
  // POST /api/v1/website-leads (is_test) + DELETE /test/:externalRef
  // mechanism is the deliberate, on-demand way to prove this, and running it
  // automatically on every health-check click (same `verify=1` click an
  // admin might press repeatedly) risks generating synthetic traffic/rows
  // nobody asked for — exactly what this audit was told never to do.
  const hasRecentReceipt = !!(detail && detail.total_leads_received > 0 && detail.last_lead_received_at
    && (Date.now() - new Date(detail.last_lead_received_at).getTime()) < WEBSITE_INTAKE_E2E_WINDOW_MS);
  const end_to_end = {
    verified: hasRecentReceipt,
    message: !detail || detail.total_leads_received === 0
      ? 'No website lead has ever been received — end-to-end delivery has not been proven yet.'
      : hasRecentReceipt
        ? `A real delivery completed the full pipeline (auth, dedup, lead creation) as recently as ${detail.last_lead_received_at}.`
        : `The most recent delivery was more than ${Math.round(WEBSITE_INTAKE_E2E_WINDOW_MS / 86400000)} days ago (${detail.last_lead_received_at}) — recent end-to-end success is unconfirmed.`,
    manual_check: 'An admin can run a genuine, safe end-to-end proof on demand: POST a test-flagged payload to /api/v1/website-leads, then DELETE /api/v1/website-leads/test/:externalRef to confirm clean creation and removal (no alert, no Google Contacts sync, no real customer record). Not run automatically by this health check.',
  };

  return { credential_present: true, credential_source: 'webhook_secret', missing_env: [], supports_live_check: false, live_check: null, recency: detail, end_to_end, delivery_failures };
}

// ── Database Backup (December 2026) ──────────────────────────────────────
// Not a third-party integration — surfaced on this same page because the
// requirement was specifically "visibility of the last successful backup
// in CRM System Health." credential_present here means "both the
// encryption key and R2 storage are configured," never "a backup has
// succeeded" — that distinction is carried by live_check/last_success_at,
// matching this file's own "env var existing is never Connected" rule.
const BACKUP_STALE_WINDOW_MS = 36 * 60 * 60 * 1000; // cron runs daily; 36h gives slack before flagging stale

// ── Email hard-bounce suppression + automatic bounce detection ──────────
async function checkEmailSuppression({ verify } = {}) {
  let activeCount = null;
  let domainCount = null;
  try {
    const emailSuppression = require('./emailSuppression');
    const active = await emailSuppression.listSuppressions({ status: 'active', limit: 1 });
    // listSuppressions is LIMIT-bounded for display; a real count needs its
    // own query rather than relying on the length of a capped page.
    const db = require('../db/client');
    const { rows } = await db.query(`SELECT COUNT(*)::int AS n FROM email_hard_bounces WHERE status = 'active'`);
    activeCount = rows[0].n;
    void active;
  } catch (e) { /* best-effort — never fail the whole health check over this */ }

  let bounceDetection = null;
  try {
    bounceDetection = await require('./emailBounceDetection').getBounceDetectionStatus();
  } catch (e) { bounceDetection = { error: e.message }; }

  const checkpointStatus = bounceDetection && bounceDetection.checkpoint ? bounceDetection.checkpoint.status : null;
  let ok, degraded, message;
  if (!bounceDetection || !bounceDetection.enabled) {
    ok = false; degraded = true;
    message = 'Automatic Gmail bounce detection is disabled (EMAIL_BOUNCE_DETECTION_DISABLED=true).';
  } else if (!bounceDetection.checkpoint) {
    ok = false; degraded = true;
    message = 'Automatic Gmail bounce detection has not run yet.';
  } else if (checkpointStatus === 'healthy') {
    ok = true; degraded = false;
    message = `Bounce detection healthy. ${activeCount == null ? '' : activeCount + ' address(es) currently suppressed.'} ${bounceDetection.checkpoint.bounces_processed_total} bounce(s) auto-processed since inception.`;
  } else {
    ok = false; degraded = true;
    message = `Bounce detection checkpoint is ${checkpointStatus}${bounceDetection.checkpoint.last_error ? ` — ${bounceDetection.checkpoint.last_error}` : ''}.`;
  }

  // Matches every other check's established convention (enforced by
  // test/integration/systemInfo.int.test.js's generic, all-integrations
  // assertion): live_check is populated ONLY when ?verify=1 was explicitly
  // requested — even for a cheap, DB-only check like this one. The
  // underlying data (active_suppressions/bounce_detection) is still
  // always returned and always drives this card's own bespoke display,
  // regardless of verify.
  return {
    credential_present: true,
    credential_source: 'database',
    missing_env: [],
    supports_live_check: false,
    live_check: verify ? liveCheck(ok, degraded, message) : null,
    active_suppressions: activeCount,
    bounce_detection: bounceDetection,
  };
}

// ── Company-wide DMARC aggregate-report monitoring (December 2026) ──────
// _dmarc.ecconstructiongroup.com already publishes a DMARC record with
// rua=mailto:yaron@ecconstructiongroup.com — this reads the (already
// arriving) aggregate reports that record generates, giving real,
// company-wide (every sender, not just this CRM) email-authentication
// evidence. See lib/dmarcReportMonitor.js's own header for the full
// rationale; this check only surfaces its status, never changes DNS.
async function checkDmarcMonitoring({ verify } = {}) {
  let status;
  try {
    status = await require('./dmarcReportMonitor').getDmarcMonitorStatus();
  } catch (e) {
    status = { error: e.message };
  }

  const checkpointStatus = status && status.checkpoint ? status.checkpoint.status : null;
  let ok, degraded, message;
  if (!status || !status.enabled) {
    ok = false; degraded = true;
    message = 'DMARC aggregate-report monitoring is disabled (DMARC_REPORT_MONITORING_DISABLED=true).';
  } else if (!status.checkpoint) {
    ok = false; degraded = true;
    message = 'DMARC aggregate-report monitoring has not run yet.';
  } else if (checkpointStatus === 'healthy') {
    ok = true; degraded = false;
    const doubleFails = status.last_30_days ? status.last_30_days.double_fail_source_ips : 0;
    message = `DMARC monitoring healthy. ${status.checkpoint.reports_processed_total} report(s) processed since inception.` +
      (doubleFails ? ` ${doubleFails} source IP(s) with a sustained double-authentication-failure pattern in the last 30 days — review in System Health.` : ' No sustained authentication-failure pattern detected in the last 30 days.');
  } else {
    ok = false; degraded = true;
    message = `DMARC monitoring checkpoint is ${checkpointStatus}${status.checkpoint.last_error ? ` — ${status.checkpoint.last_error}` : ''}.`;
  }

  return {
    credential_present: true,
    credential_source: 'database',
    missing_env: [],
    supports_live_check: false,
    live_check: verify ? liveCheck(ok, degraded, message) : null,
    dmarc_info: {
      checkpoint: status && status.checkpoint ? status.checkpoint : null,
      last_30_days: status ? status.last_30_days : null,
      unresolved_unparsed: status ? status.unresolved_unparsed : null,
    },
  };
}

async function checkDatabaseBackup() {
  let status;
  try {
    status = await require('./databaseBackup').getBackupStatus();
  } catch (e) {
    return { credential_present: false, credential_source: 'none', missing_env: [], supports_live_check: false, live_check: null };
  }

  if (!status.configured) {
    return {
      credential_present: false,
      credential_source: 'none',
      missing_env: ['BACKUP_ENCRYPTION_KEY', 'R2_ACCOUNT_ID/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY/R2_BUCKET_NAME'],
      supports_live_check: false,
      live_check: null,
    };
  }

  const lastSuccess = status.last_success_at;
  const isRecent = !!lastSuccess && (Date.now() - new Date(lastSuccess).getTime()) < BACKUP_STALE_WINDOW_MS;

  let ok, degraded, message;
  if (!lastSuccess) {
    ok = false; degraded = true;
    message = 'Backup is configured, but no successful backup has completed yet.';
  } else if (isRecent) {
    ok = true; degraded = false;
    message = `Last successful backup completed ${lastSuccess} (${status.last_table_count} tables, ${status.last_row_count} rows).`;
  } else {
    ok = false; degraded = true;
    message = `Last successful backup was ${lastSuccess} — over ${Math.round(BACKUP_STALE_WINDOW_MS / 3600000)}h ago; the daily cron may not be running.${status.last_error ? ` Most recent error: ${status.last_error}` : ''}`;
  }

  return {
    credential_present: true,
    credential_source: 'env+r2',
    missing_env: [],
    supports_live_check: false,
    live_check: liveCheck(ok, degraded, message),
    retention_days: status.retention_days,
    last_success_at: status.last_success_at,
    last_attempt_at: status.last_attempt_at,
    last_error: status.last_error,
    last_r2_key: status.last_r2_key,
    last_size_bytes: status.last_size_bytes,
    last_table_count: status.last_table_count,
    last_row_count: status.last_row_count,
  };
}

const CHECKS = {
  quickbooks: checkQuickBooks,
  database_backup: checkDatabaseBackup,
  email_suppression: checkEmailSuppression,
  dmarc_monitoring: checkDmarcMonitoring,
  gmail: checkGmail,
  google_calendar: checkGoogleCalendar,
  google_contacts: checkGoogleContacts,
  google_sheets_export: checkGoogleSheetsExport,
  signnow: checkSignNow,
  handoff: checkHandoff,
  handoff_estimates_sync: checkHandoffEstimatesSync,
  sms: checkTwilio,
  meta: checkMeta,
  website_intake: checkWebsiteIntake,
};

/**
 * deriveState — the ONE state machine applied identically to every
 * integration, so "Connected" always means the same evidence-backed thing
 * everywhere on the page (System Health audit requirement: never mark
 * Connected solely because an env var exists).
 *
 *   DISABLED       — module flag is enforced AND off (never for gmail/sms/
 *                    website_intake — see MODULE_FLAG_ENFORCED).
 *   NOT_CONFIGURED — no credential/env evidence at all.
 *   CONFIGURED     — credential/env present; no live check was requested or
 *                    none is possible for this integration.
 *   CONNECTED      — a live check was requested AND succeeded cleanly.
 *   DEGRADED       — a live check was requested AND either succeeded with a
 *                    caveat (a non-fatal warning — e.g. checkHandoff's
 *                    `liveCheck(true, true, ...)`) OR failed for a reason
 *                    every check already flags `degraded: true` for
 *                    specifically BECAUSE it's transient (QuickBooks 429/5xx,
 *                    a Google Calendar quota error, a bare network/timeout
 *                    exception in the call itself, etc. — every one of these
 *                    is `liveCheck(false, true, ...)`, ok:false AND
 *                    degraded:true at once).
 *   DISCONNECTED   — a live check was requested AND failed outright, for a
 *                    reason that is NOT flagged transient (revoked/invalid
 *                    credentials, reconnect required, an explicit rejection).
 *
 * October 2026 production finding: this function never actually reached its
 * own `DEGRADED` branch for ok:false — only Handoff's one ok:true-and-
 * degraded warning case could ever get there; every other integration's
 * `liveCheck(false, true, ...)` transient failure (QuickBooks rate-limited,
 * Gmail/Calendar quota or network blips, SignNow/Twilio/Handoff network
 * errors, even the top-level "health check itself failed" catch-all) fell
 * straight through the last two conditions to the DISCONNECTED fallback —
 * so System Health showed "Disconnected" right next to a message that
 * explicitly said "likely transient," exactly the QuickBooks 429 incident
 * this fixes. Fixed by checking `degraded` BEFORE requiring `ok`, so a
 * transient failure and a transient success land on the SAME state.
 */
function deriveState({ moduleEnabled, flagEnforced, result }) {
  if (flagEnforced && !moduleEnabled) return 'DISABLED';
  if (!result.credential_present) return 'NOT_CONFIGURED';
  if (!result.live_check) return 'CONFIGURED';
  if (result.live_check.ok && !result.live_check.degraded) return 'CONNECTED';
  if (result.live_check.degraded) return 'DEGRADED';
  return 'DISCONNECTED';
}

/**
 * getIntegrationHealth({ verify }) — the single entry point routes/systemInfo.js
 * calls. Runs all 9 checks in parallel (each is independent and read-only);
 * a single integration's check failing never breaks the others.
 */
async function getIntegrationHealth({ verify = false } = {}) {
  const cfg = await companyConfig.getCompanyConfig();
  const enabledModules = cfg.enabled_modules || {};
  const entries = await Promise.all(
    Object.entries(CHECKS).map(async ([mod, fn]) => {
      const flagEnforced = MODULE_FLAG_ENFORCED[mod];
      const moduleEnabled = enabledModules[mod] === true;
      let result;
      try {
        result = await fn({ verify });
      } catch (e) {
        result = { credential_present: false, credential_source: 'none', missing_env: [], supports_live_check: true, live_check: liveCheck(false, true, `Health check itself failed: ${e.message}`, null) };
      }
      const state = deriveState({ moduleEnabled, flagEnforced, result });
      return [mod, {
        module_enabled: moduleEnabled,
        flag_enforced: flagEnforced,
        state,
        credential_source: result.credential_source,
        missing_env: result.missing_env,
        supports_live_check: result.supports_live_check,
        live_check: result.live_check,
        recency: result.recency || null,
        // Present only for integrations with a genuine signal: Google
        // Contacts' outbox backlog (sync_evidence) and Website Intake's
        // explicit config/connectivity/end-to-end distinction (end_to_end,
        // delivery_failures).
        sync_evidence: result.sync_evidence || null,
        end_to_end: result.end_to_end || null,
        delivery_failures: result.delivery_failures || null,
        // Twilio only — the exact webhook URLs Twilio Console must be
        // configured with, and which env var they were computed from (see
        // lib/smsClient.js#webhookBaseUrl's header). URLs only, never a
        // secret value.
        webhook_config: result.webhook_config || null,
        // Twilio only — whether the reply-notification gates are on, never
        // the configured forward-to number itself (booleans only).
        notification_config: result.notification_config || null,
        // QuickBooks only — the shared rate-limit circuit breaker's state
        // (lib/qbRateLimitBreaker.js): closed/open/half_open, consecutive
        // failure count, opens_count, cooldown_until. State/counts/
        // timestamps only — never a request body, customer id, or amount.
        circuit_breaker: result.circuit_breaker || null,
        // Google Sheets Export only — the service account's own non-secret
        // identity (client_email/client_id — never private_key) and the
        // exact Domain-Wide Delegation scope it needs, so an admin can find
        // the right existing DWD entry to edit without any Railway/GCP
        // console access of their own.
        service_account: result.service_account || null,
        required_scope: result.required_scope || null,
        // Database Backup only — retention window + the last successful/
        // attempted backup's metadata (timestamps, R2 key, table/row/byte
        // counts, most recent error). Never a decrypted row or secret.
        backup_info: mod === 'database_backup' ? {
          retention_days: result.retention_days ?? null,
          last_success_at: result.last_success_at ?? null,
          last_attempt_at: result.last_attempt_at ?? null,
          last_error: result.last_error ?? null,
          last_r2_key: result.last_r2_key ?? null,
          last_size_bytes: result.last_size_bytes ?? null,
          last_table_count: result.last_table_count ?? null,
          last_row_count: result.last_row_count ?? null,
        } : null,
        // DMARC Monitoring only — checkpoint status + a 30-day
        // aligned-pass/double-fail summary. Never a secret, never a DNS
        // value — only evidence already visible in the mailbox's own
        // DMARC aggregate reports.
        dmarc_info: mod === 'dmarc_monitoring' ? result.dmarc_info : null,
      }];
    })
  );
  return Object.fromEntries(entries);
}

module.exports = {
  MODULE_FLAG_ENFORCED,
  deriveState,
  getIntegrationHealth,
  // Exported individually for focused unit tests.
  checkQuickBooks, checkGmail, checkGoogleCalendar, checkGoogleContacts, checkGoogleSheetsExport,
  checkSignNow, checkHandoff, checkHandoffEstimatesSync, checkTwilio, checkMeta, checkWebsiteIntake,
  checkDatabaseBackup, checkEmailSuppression, checkDmarcMonitoring,
  quotaExhaustedMessage,
};
