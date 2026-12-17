/* eslint-disable no-undef */
/**
 * QuickBooks Proxy Server
 * 
 * Deploys to: AWS Lambda + API Gateway, Google Cloud Run, or any VPS (Node.js)
 * Purpose: All QB API calls go through here so only this server's static IP
 *          needs to be whitelisted with Intuit Production.
 * 
 * ENVIRONMENT VARIABLES (set on the server, NOT in Base44):
 *   QB_CLIENT_ID         - from Intuit Developer Portal (Production app)
 *   QB_CLIENT_SECRET     - from Intuit Developer Portal (Production app)
 *   QB_REDIRECT_URI      - OAuth redirect URI (must match Intuit app config)
 *   QB_ENVIRONMENT       - "sandbox" or "production"
 *   PROXY_SECRET         - shared secret; Base44 must send this in X-Proxy-Secret header
 *   PORT                 - (optional) defaults to 3000
 */

// NOTE: This file is a standalone Node.js server — not a browser or Deno module.
// Run with: node server.js  (requires Node.js 18+)
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const multer = require('multer');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

// QB estimate sync (replaces Base44 scheduled syncEstimatesFromQBDirect)
const qbMatch = require('./lib/qbMatch');
const rda = require('./lib/railwayDataAccess'); // Railway Postgres CRUD (replaces b44)
// December 2026 "Fully Automatic Estimate and Change Order Follow-Up"
// business directive — the content-fingerprint revision detector (pure,
// no DB/network, safe at top-level require). The engine's revision-event
// recorder (lib/estimateFollowupEngine.js) is required lazily inside
// runQbEstimateSyncInner instead, to avoid widening this file's already-
// large top-level require surface with that module's own larger
// dependency chain (db/client, email service, activation-cutoff, etc.)
// for a narrowly-scoped feature.
const estimateRevisionDetection = require('./lib/estimateRevisionDetection');
const tokenStore = require('./lib/qbTokenStore'); // credential lifecycle metadata for /health
const saleDb = require('./db/client'); // Railway Postgres pool (for sale-scoped invoice ownership)
const saleMap = require('./lib/qbInvoiceSaleMap'); // qb_invoice_sale_map + qb_invoices_cache helpers
const { syncAllMappedCustomers } = require('./lib/qbInboundSync'); // QB inbound reconciliation (invoices/payments/allocations)
const qbEnvironment = require('./lib/qbEnvironment'); // single validated source of truth for QB_ENVIRONMENT (hostname + credential key)
const { buildCommit } = require('./lib/buildInfo'); // deployed-commit identity, shared with routes/systemInfo.js
const estimateSentDetection = require('./lib/estimateSentDetection'); // classifies QB EmailStatus/DeliveryInfo for the estimate follow-up sequence's auto-enrollment path

// qb_sync_jobs and integration_credentials used to be created here via raw
// DDL at startup (CRM STABILITY PHASE completion pass, Section D: removed).
// Both tables — including every column, index and trigger these blocks
// built by hand — have been covered by real migrations since
// db/migrations/2026-34-qb-sync-jobs.sql and
// db/migrations/2026-07-integration-credentials.sql respectively, and the
// Dockerfile's `node db/migrate.js && node server.js` chain guarantees
// those migrations have already run by the time this file executes. These
// blocks were therefore pure redundant runtime DDL (the exact class of risk
// CLAUDE.md's "No DDL at runtime" rule exists to prevent) — removing them
// changes no runtime behavior in the normal deploy path.
const handoffClient = require('./lib/handoffClient'); // Official Handoff API GraphQL client

const app = express();

// ── CORS ──────────────────────────────────────────────────────────────────
// PRODUCTIZATION FOUNDATION: CORS_ALLOWED_ORIGINS (comma-separated) lets each
// installation lock this API to its own frontend domain(s) instead of
// reflecting any origin. Unset (EC's current state — no such env var exists
// today) preserves the exact historical behavior (`origin: true`, a leftover
// from the retired Base44 app, which could be requested from any origin) so
// this change cannot alter EC's live behavior by itself; it only takes
// effect once an installation's Railway environment explicitly sets it. See
// docs/SECURITY_MODEL.md.
const CORS_ALLOWED_ORIGINS = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin: CORS_ALLOWED_ORIGINS.length
    ? (origin, cb) => cb(null, !origin || CORS_ALLOWED_ORIGINS.includes(origin))
    : true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-Proxy-Secret', 'Authorization'],
  credentials: false,
}));

app.use(express.json());

// ── Config ──────────────────────────────────────────────────────────────────

const QB_CLIENT_ID     = process.env.QB_CLIENT_ID;
const QB_CLIENT_SECRET = process.env.QB_CLIENT_SECRET;
const QB_REDIRECT_URI  = process.env.QB_REDIRECT_URI;
// Resolved once via lib/qbEnvironment.js — the ONE place QB_ENVIRONMENT is
// read for hostname selection, shared with the credential-key resolution in
// lib/qbInboundSync.js / lib/qbSyncTrigger.js / lib/qbEstimateInvoice.js, so
// the two can never disagree. `qbEnvMisconfigured` is surfaced via
// buildHealthPayload()/System Health rather than only a startup log line.
const { environment: QB_ENVIRONMENT, misconfigured: QB_ENV_MISCONFIGURED } = qbEnvironment.resolveQbEnvironment();
const PROXY_SECRET     = process.env.PROXY_SECRET;
const ENCRYPTION_KEY   = process.env.ENCRYPTION_KEY;

if (!ENCRYPTION_KEY) {
  console.error('[proxy] FATAL: ENCRYPTION_KEY not set in environment. Exiting.');
  process.exit(1);
}

const PROXY_SERVICE_NAME = process.env.RAILWAY_SERVICE_NAME || process.env.RAILWAY_ENVIRONMENT_NAME || 'QB Proxy (Unknown Service)';

const QB_TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const QB_AUTH_URL  = 'https://appcenter.intuit.com/connect/oauth2';
const QB_SCOPES    = 'com.intuit.quickbooks.accounting openid profile email';

const QB_API_BASE = qbEnvironment.resolveQbApiBase(QB_ENVIRONMENT);

// ── Durable Token Storage (PostgreSQL via integrationCredentialStore) ────────
//
// PRODUCTION: QuickBooks OAuth tokens are stored in PostgreSQL
// (integration_credentials table, AES-256-CBC encrypted with ENCRYPTION_KEY).
// This survives Railway redeployments — the ephemeral filesystem does NOT.
//
// The filesystem (.qb-tokens.encrypted) is ONLY a one-time migration source:
// if it exists on startup AND no PostgreSQL credential exists, the tokens are
// migrated to PostgreSQL and the filesystem file is deleted. After migration,
// the filesystem is never used again.
//
// Refresh: lib/qbTokenManager.js (single-flight per process + Postgres
// advisory lock across processes; re-reads the credential under the lock).

let storedTokens = null;
let tokenStorageMethod = 'postgres';
let _tokensLoaded = false;

// Load tokens from PostgreSQL on startup. Called once; subsequent calls are no-ops.
async function loadTokensFromStore() {
  if (_tokensLoaded) return storedTokens;
  _tokensLoaded = true;
  try {
    storedTokens = await tokenStore.loadPersistedTokens(QB_ENVIRONMENT);
    if (storedTokens) {
      console.log('[proxy] Tokens loaded from PostgreSQL (durable storage) — realm_id:', storedTokens.realm_id);
    } else {
      console.log('[proxy] No tokens found in PostgreSQL — QB not connected');
    }
  } catch (e) {
    console.error('[proxy] Failed to load tokens from PostgreSQL:', e.message);
  }
  return storedTokens;
}

// Delete tokens from PostgreSQL (disconnect).
async function deleteTokensFromStore() {
  const realmId = storedTokens?.realm_id;
  await tokenStore.deletePersistedTokens(QB_ENVIRONMENT, realmId);
  console.log('[proxy] Tokens deleted from PostgreSQL');
}

// One-time migration: if .qb-tokens.encrypted exists AND no PostgreSQL
// credential exists, migrate the filesystem tokens to PostgreSQL then delete
// the filesystem file. If PostgreSQL tokens already exist, just delete the
// stale filesystem file. Runs once on startup, before loadTokensFromStore.
async function migrateFilesystemTokensIfNeeded() {
  const TOKEN_FILE = path.join(__dirname, '.qb-tokens.encrypted');
  if (!fs.existsSync(TOKEN_FILE)) return false;

  try {
    // Already have PostgreSQL tokens? Just remove the stale filesystem file.
    const pgTokens = await tokenStore.loadPersistedTokens(QB_ENVIRONMENT);
    if (pgTokens) {
      console.log('[proxy] PostgreSQL tokens already exist — removing stale .qb-tokens.encrypted');
      fs.unlinkSync(TOKEN_FILE);
      return false;
    }

    // Migrate filesystem tokens to PostgreSQL.
    const encrypted = fs.readFileSync(TOKEN_FILE, 'utf8');
    const key = crypto.scryptSync(ENCRYPTION_KEY, 'salt', 32);
    const [ivHex, encryptedData] = encrypted.split(':');
    const iv = Buffer.from(ivHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
    let decrypted = decipher.update(encryptedData, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    const fsTokens = JSON.parse(decrypted);

    await tokenStore.savePersistedTokens(QB_ENVIRONMENT, fsTokens);
    fs.unlinkSync(TOKEN_FILE);
    console.log('[proxy] Migrated filesystem tokens to PostgreSQL — removed .qb-tokens.encrypted');
    return true;
  } catch (e) {
    console.error('[proxy] Filesystem token migration failed (non-blocking):', e.message);
    return false;
  }
}

// ── Auth middleware ──────────────────────────────────────────────────────────

// Accept EITHER X-Proxy-Secret (server-to-server: qbInternal.js) OR a valid
// Railway JWT Bearer token (browser-to-server). The browser must NEVER contain
// the proxy secret — it authenticates with its Railway JWT instead. Server-side
// callers (qbInternal, cron, handoff worker) continue to use X-Proxy-Secret.
//
// JWT verification uses a LAZY require (inside the function) instead of a static
// module-level variable. This guarantees authService is always loaded when a
// browser request arrives — CommonJS caches modules after the first successful
// load, so the lazy require has zero per-request overhead. The previous static
// `let _verifyAccessToken = null` pattern could silently leave the JWT verifier
// null if the require at module-init time failed, causing ALL browser JWT
// Bearer tokens to be rejected with an authentication required error.
function requireProxySecret(req, res, next) {
  // Path 1: X-Proxy-Secret (server-to-server)
  const secret = req.headers['x-proxy-secret'];
  if (PROXY_SECRET && secret === PROXY_SECRET) {
    return next();
  }

  // Path 2: Railway JWT Bearer token (browser-to-server)
  const header = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (m) {
    try {
      // Lazy require — always gets the cached authService module, never null.
      const { verifyAccessToken } = require('./lib/authService');
      req.user = verifyAccessToken(m[1].trim());
      return next();
    } catch (e) {
      // Token invalid or expired — fall through to 401.
      // The frontend apiCall() will detect the 401, refresh the JWT, and retry.
    }
  }

  return res.status(401).json({ error: 'Unauthorized — authentication required' });
}

// ── Token helpers ────────────────────────────────────────────────────────────

// One refresh implementation for the whole backend (server.js routes/crons,
// lib/qbInboundSync.js, lib/qbSyncTrigger.js): lib/qbTokenManager.js. The
// persisted credential is the source of truth; storedTokens below is only the
// last value this process saw (auth callback / disconnect bookkeeping).
const qbTokens = require('./lib/qbTokenManager');
const estimatePdfSync = require('./lib/estimatePdfSync');
const brandedEstimatePdf = require('./lib/brandedEstimatePdf');
const { ReconnectRequiredError } = qbTokens;

// Admin/manager-restricted variant of requireProxySecret (see
// lib/qbRouteAuth.js header) and a generic advisory-lock helper — both
// added during the October 2026 QuickBooks reliability audit.
const { requireProxySecretOrRole } = require('./lib/qbRouteAuth');
const { withAdvisoryLock, tryWithAdvisoryLock } = require('./lib/advisoryLock');

// Idempotency/concurrency for the legacy QB proxy write routes below
// (POST /customers, /estimates, /invoices, /invoices/:id/void,
// /qb/sync-lead) — a session-scoped Postgres advisory lock keyed per
// operation, serializing a double-click/retry/concurrent-request race for
// the SAME customer/estimate/invoice. See lib/advisoryLock.js's header for
// the full list of namespaces already in use; 1004 is reserved for this.
const QB_LEGACY_WRITE_LOCK_NAMESPACE = 1004;
function withQbWriteLock(key, fn) {
  return withAdvisoryLock(saleDb.pool, QB_LEGACY_WRITE_LOCK_NAMESPACE, key, fn);
}

// Cross-process/replica-safe cron re-entrancy (namespace 1005, shared with
// lib/qbInboundSync.js's own 'qb-inbound-reconcile' key under the same
// namespace — see that module's header for why a plain in-process boolean
// was never enough). This key is for the Estimate Sync cron specifically.
const QB_SYNC_LOCK_NAMESPACE = 1005;
const QB_ESTIMATE_SYNC_LOCK_KEY = 'qb-estimate-sync';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getValidTokens() {
  const tokens = await qbTokens.getValidTokens(QB_ENVIRONMENT);
  storedTokens = tokens;
  _tokensLoaded = true;
  return tokens;
}

// Every authenticated QuickBooks call goes through lib/qbTokenManager's
// qbApiRequest: valid token (auto-refreshed), one canonical refresh + a single
// retry on 401, last_used_at recorded on success.
async function qbFetch(path, options = {}) {
  const { res, text, json, realmId, intuitTid } = await qbTokens.qbApiRequest(QB_ENVIRONMENT,
    (t) => `${QB_API_BASE}/${t.realm_id}${path}`,
    { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  if (!res.ok) {
    const detail = json?.Fault?.Error?.[0]?.Detail || json?.Fault?.Error?.[0]?.Message || text.slice(0, 300);
    // Record the error in the credential lifecycle (sanitized, no secrets).
    // intuit_tid (Intuit's own correlation id, never a secret) is appended
    // when present — this is the one diagnostic Intuit Developer Support
    // asks for on a rate-limit case, and this codebase never captured it
    // anywhere before the October 2026 sustained-429 investigation.
    try { await tokenStore.markError(QB_ENVIRONMENT, realmId, `QB ${res.status}${intuitTid ? ' intuit_tid=' + intuitTid : ''}`); } catch (e) { /* best-effort */ }
    // circuitOpen flags a synthetic, no-network-call skip from the shared
    // rate-limit breaker (lib/qbRateLimitBreaker.js) rather than a real
    // Intuit response — callers that loop over many customers/estimates
    // (fetchQbCustomer below, runQbEstimatePdfSync) use this to stop early
    // instead of grinding through dozens more already-doomed, breaker-
    // blocked calls.
    throw Object.assign(new Error(`QB ${res.status}: ${detail}`), { status: res.status, qbError: json, circuitOpen: res.status === 'circuit_open', intuitTid: intuitTid || null });
  }
  return json;
}

async function qbQuery(query) {
  return qbFetch(`/query?query=${encodeURIComponent(query)}&minorversion=65`);
}

// Shared error handler — converts ReconnectRequiredError into a standard response
function handleQBError(e, res) {
  if (e.reconnectRequired) {
    console.error(`[proxy] Reconnect required: ${e.message}`);
    return res.status(401).json({
      error: 'QUICKBOOKS_RECONNECT_REQUIRED',
      message: e.message,
      reconnectRequired: true,
    });
  }
  return res.status(e.status || 500).json({ error: e.message, qbError: e.qbError });
}

// ── Health & Diagnostics ───────────────────────────────────────────────────

async function buildHealthPayload({ verify = false } = {}) {
  // Read the PERSISTED credential — the source of truth every refresh path
  // writes — never this process's in-memory copy (which another path could
  // have rotated underneath it, making tokenExpired report a stale value).
  let tokens = null;
  let credentialLastUsedAt = null;
  let credentialLastErrorAt = null;
  try {
    tokens = await tokenStore.loadPersistedTokens(QB_ENVIRONMENT);
    credentialLastUsedAt = tokens?.last_used_at || null;
    credentialLastErrorAt = tokens?.last_error_at || null;
  } catch (e) { /* best-effort — health must never fail on metadata read */ }
  let credentialStatus = null;
  try { credentialStatus = await tokenStore.credentialStatus(QB_ENVIRONMENT); } catch (e) { /* best-effort */ }
  // Optional proof of real authenticated API access (read-only companyinfo via
  // the canonical path). Only on an authenticated ?verify=1 request.
  const apiVerification = verify && tokens ? await qbTokens.verifyConnection(QB_ENVIRONMENT, QB_API_BASE) : null;
  if (apiVerification) {
    // A verification may have refreshed (ok) or found the grant revoked — re-read.
    try { tokens = await tokenStore.loadPersistedTokens(QB_ENVIRONMENT); } catch (e) { /* keep prior */ }
    try { credentialStatus = await tokenStore.credentialStatus(QB_ENVIRONMENT); } catch (e) { /* keep prior */ }
  }

  const tokenExpired = qbTokens.accessTokenExpired(tokens);
  const refreshExpired = qbTokens.refreshTokenExpired(tokens);
  const reconnectRequired = !tokens || refreshExpired || !!apiVerification?.reconnectRequired;
  const connected = !!(tokens && !refreshExpired) && !apiVerification?.reconnectRequired;
  const lastRefreshedAt = tokens?.last_refresh_at || null;
  const lastErrorAfterRefresh = !!(credentialLastErrorAt
    && (!lastRefreshedAt || new Date(credentialLastErrorAt) > new Date(lastRefreshedAt)));

  return {
    status: 'ok',
    service_name: PROXY_SERVICE_NAME,
    // Deployed-commit identity — not a secret (already public in this repo's
    // own history); exposed unauthenticated specifically so CI's
    // verify-production job can confirm a push's exact commit went live
    // without needing an admin JWT or any new privileged credential. See
    // CLAUDE.md's "PR #59 frontend silent-non-deploy incident" section.
    build_commit: buildCommit(),
    environment: QB_ENVIRONMENT,
    // true only when QB_ENVIRONMENT was unset/unrecognized and this process
    // fell back to 'sandbox' rather than guessing 'production' — see
    // lib/qbEnvironment.js. Never true today with QB_ENVIRONMENT=production
    // correctly set; surfaced so a future misconfiguration is visible here
    // (and in System Health) instead of only in a startup log line.
    environmentMisconfigured: QB_ENV_MISCONFIGURED,
    connected,
    realmId: tokens?.realm_id || null,
    tokenExpiresAt: tokens?.expires_at || null,
    // tokenExpired describes ONLY the short-lived (1h) access token. It is
    // refreshed automatically on the next QuickBooks call, so true here is
    // normal between calls and is NOT a disconnect. The connection is healthy
    // while connected=true and reconnectRequired=false; accessToken spells it out.
    tokenExpired,
    accessToken: !tokens ? 'none'
      : refreshExpired ? 'refresh_expired'
      : tokenExpired ? 'expired_refreshes_on_next_use' : 'valid',
    refreshExpiresAt: tokens?.refresh_expires_at || null,
    reconnectRequired,
    lastRefreshedAt,
    lastErrorAfterLastRefresh: lastErrorAfterRefresh,
    connectedAt: tokens?.connected_at || null,
    storageMethod: 'postgres',
    credential_last_used_at: credentialLastUsedAt,
    credential_last_error_at: credentialLastErrorAt,
    // 'connected' | 'revoked' (admin must reconnect via OAuth) | 'not_connected'
    credentialStatus,
    // Last SUCCESSFUL authenticated QuickBooks API call (real access, not just a
    // stored token): the estimate/inbound sync crons refresh it every 15 min.
    lastSuccessfulApiCallAt: credentialLastUsedAt,
    ...(apiVerification ? { apiVerification } : {}),
  };
}

// ?verify=1 performs a live read-only companyinfo call — only for an
// authenticated caller (proxy secret or a valid CRM JWT), never anonymously.
function isAuthenticatedRequest(req) {
  if (PROXY_SECRET && req.headers['x-proxy-secret'] === PROXY_SECRET) return true;
  const m = /^Bearer\s+(.+)$/i.exec(req.headers['authorization'] || '');
  if (!m) return false;
  try { require('./lib/authService').verifyAccessToken(m[1].trim()); return true; } catch (e) { return false; }
}

// General health (no auth required)
app.get('/health', async (req, res) => {
  res.json(await buildHealthPayload());
});

// QB-specific health endpoint (matches requirement: GET /qb/health)
app.get('/qb/health', async (req, res) => {
  res.json(await buildHealthPayload({ verify: req.query.verify === '1' && isAuthenticatedRequest(req) }));
});

// ── Email delivery diagnostic (admin-only, JWT-protected) ────────────────────
// Returns recent email_send_claims + attempts so we can verify CRM admin
// notification emails were actually queued and sent to Michelle and Yaron.
// ── Auth routes ──────────────────────────────────────────────────────────────

// GET /auth/connect — returns the Intuit OAuth URL (delegates to shared handler)
// Admin-only: connecting QuickBooks is an administrative action with real
// credential consequences (October 2026 QuickBooks reliability audit —
// previously any authenticated user's JWT could reach this). Read-only
// status (/auth/status) is left open to any authenticated caller below.
app.get('/auth/connect', requireProxySecretOrRole('admin'), handleAuthConnect);

// POST /auth/callback — exchange code for tokens (delegates to shared handler)
app.post('/auth/callback', requireProxySecretOrRole('admin'), handleAuthCallback);

// GET /auth/status — connection status (delegates to shared handler)
app.get('/auth/status', requireProxySecret, handleAuthStatus);

// ── Shared QB auth handlers (canonical — used by both /auth/* and /qb/* aliases) ──
// The CRM frontend (QuickBooksSyncTab) calls POST /qb/auth-* aliases. The
// canonical routes are GET /auth/* (used by server-side callers). Both
// delegate to these shared handlers so there is NO duplicated business logic.

async function handleAuthConnect(req, res) {
  if (!QB_CLIENT_ID) return res.status(500).json({ error: 'QB_CLIENT_ID not configured on proxy' });
  // ALWAYS use QB_REDIRECT_URI from the env — this is the URL registered with
  // Intuit. The frontend's redirect_uri is ignored to prevent mismatch with
  // the Intuit app configuration. If QB_REDIRECT_URI is not set, fall back to
  // the request body (for backward compatibility during setup).
  const redirectUri = QB_REDIRECT_URI || req.body?.redirect_uri || req.query?.redirect_uri;
  if (!redirectUri) return res.status(500).json({ error: 'QB_REDIRECT_URI not configured on proxy. Set it in the Railway environment to match the Intuit app redirect URI.' });
  const params = new URLSearchParams({
    client_id: QB_CLIENT_ID,
    response_type: 'code',
    scope: QB_SCOPES,
    redirect_uri: redirectUri,
    state: 'qb_oauth',
  });
  console.log('[proxy] auth-connect — using redirect_uri:', redirectUri);
  res.json({ auth_url: `${QB_AUTH_URL}?${params}`, environment: QB_ENVIRONMENT, redirect_uri: redirectUri });
}

async function handleAuthCallback(req, res) {
  const { code, realmId } = req.body || {};
  if (!code || !realmId) return res.status(400).json({ error: 'Missing code or realmId' });
  // ALWAYS use QB_REDIRECT_URI from the env — must match the redirect_uri
  // used in auth-connect. The frontend's redirect_uri is ignored.
  const redirectUri = QB_REDIRECT_URI || req.body?.redirect_uri;
  if (!redirectUri) return res.status(500).json({ error: 'QB_REDIRECT_URI not configured. Set it in the Railway environment.' });
  console.log('[proxy] auth-callback — using redirect_uri:', redirectUri);
  try {
    const creds = Buffer.from(`${QB_CLIENT_ID}:${QB_CLIENT_SECRET}`).toString('base64');
    const tokenRes = await fetch(QB_TOKEN_URL, {
      method: 'POST',
      headers: { Authorization: `Basic ${creds}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }).toString(),
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok) return res.status(400).json({ error: tokenData.error_description || 'Token exchange failed' });
    storedTokens = {
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token,
      realm_id: realmId,
      environment: QB_ENVIRONMENT,
      expires_at: new Date(Date.now() + (tokenData.expires_in || 3600) * 1000).toISOString(),
      refresh_expires_at: new Date(Date.now() + (tokenData.x_refresh_token_expires_in || 8726400) * 1000).toISOString(),
      connected_at: new Date().toISOString(),
    };
    // Persist to PostgreSQL (durable — survives redeployments), under the
    // refresh lock so an in-flight refresh can never overwrite this new grant.
    await qbTokens.saveAuthorizedTokens(QB_ENVIRONMENT, storedTokens);
    _tokensLoaded = true; // mark as loaded so getValidTokens doesn't re-load
    tokenStorageMethod = 'postgres';
    console.log('[proxy] OAuth complete — realm_id:', realmId, 'env:', QB_ENVIRONMENT, 'storage: postgres');
    res.json({ success: true, realm_id: realmId, environment: QB_ENVIRONMENT, storage_method: 'postgres' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

async function handleAuthDisconnect(req, res) {
  storedTokens = null;
  _tokensLoaded = true; // prevent auto-reload after disconnect
  try {
    await deleteTokensFromStore();
  } catch (e) {
    console.error('[proxy] Disconnect: failed to delete from PostgreSQL:', e.message);
  }
  res.json({ success: true });
}

async function handleAuthStatus(req, res) {
  const health = await buildHealthPayload();
  res.json({
    connected: health.connected,
    reconnectRequired: health.reconnectRequired,
    realm_id: health.realmId,
    environment: health.environment,
    connected_at: health.connectedAt,
    refresh_expires_at: health.refreshExpiresAt,
    token_expires_at: health.tokenExpiresAt,
  });
}

// Classifies a CompanyInfo-retrieval failure into one of a small, typed set
// the frontend can render distinctly (October 2026 "blank Company Name"
// incident — the prior version threw on any failure and the frontend's own
// `.catch(() => ({}))` discarded the reason entirely, so a 429, a circuit-
// breaker skip, and a genuinely revoked credential all rendered as the
// identical blank field, which read as "disconnected" even though the
// company identity had already been independently verified correct).
function classifyCompanyInfoFailure(e) {
  if (e && e.reconnectRequired) return 'reconnect_required';
  if (e && (e.circuitOpen || e.status === 'circuit_open')) return 'circuit_open';
  if (e && e.status === 401) return 'reconnect_required';
  if (e && e.status === 429) return 'rate_limited';
  if (e && typeof e.status === 'number' && e.status >= 500) return 'network_failure';
  if (e && typeof e.status === 'number') return 'unavailable';
  return 'network_failure'; // no .status at all — a raw fetch/network exception
}

const COMPANY_INFO_FAILURE_MESSAGES = {
  circuit_open: 'QuickBooks is being rate-limited by Intuit; CompanyInfo lookup is temporarily paused to avoid making it worse.',
  rate_limited: 'QuickBooks API returned HTTP 429 (rate-limited) — temporary, not a disconnection.',
  reconnect_required: 'QuickBooks requires re-authorization — the refresh token has expired or been revoked.',
  network_failure: 'Could not reach QuickBooks — a transient network or server error, not a disconnection.',
  unavailable: 'CompanyInfo is temporarily unavailable.',
};

async function handleGetCompany(req, res) {
  // Peek (never consume) the shared rate-limit breaker's state before
  // spending a real Intuit call — a manual Integrations-page load must
  // never compete with a scheduled sync job for the one shared half-open
  // trial slot just to display a company name (see
  // lib/qbRateLimitBreaker.js#isCoolingDown's header).
  let circuitBreaker = null;
  try { circuitBreaker = await require('./lib/qbRateLimitBreaker').getState(); } catch (e) { /* best-effort */ }
  if (require('./lib/qbRateLimitBreaker').isCoolingDown(circuitBreaker)) {
    return res.json({
      company: null,
      available: false,
      reason: 'circuit_open',
      message: COMPANY_INFO_FAILURE_MESSAGES.circuit_open,
      retry_at: circuitBreaker.cooldown_until,
    });
  }

  try {
    const tokens = await getValidTokens();
    const data = await qbFetch(`/companyinfo/${tokens.realm_id}?minorversion=65`);
    res.json({ company: data.CompanyInfo, available: true, reason: 'verified' });
  } catch (e) {
    const reason = classifyCompanyInfoFailure(e);
    res.json({
      company: null,
      available: false,
      reason,
      message: COMPANY_INFO_FAILURE_MESSAGES[reason] || COMPANY_INFO_FAILURE_MESSAGES.unavailable,
      retry_at: null,
    });
  }
}

// ── /qb/* aliases for the CRM frontend (QuickBooksSyncTab) ───────────────────
// POST aliases that delegate to the shared handlers above. The frontend calls
// these via railwayRequest (JWT auth). No duplicated business logic.

app.post('/qb/auth-status', requireProxySecret, handleAuthStatus);
app.post('/qb/get-company', requireProxySecret, handleGetCompany);
// Read-only synchronization-status evidence (October 2026 reliability pass)
// — replaces the Integrations page's previous hardcoded "Last Sync: Never" /
// zero-count placeholders with real sync_cursors + table-count data. No
// secrets, no financial amounts — same read-only-status precedent as
// /qb/auth-status above.
app.post('/qb/sync-status', requireProxySecret, async (req, res) => {
  try {
    res.json(await require('./lib/qbSyncStatus').getQbSyncStatus());
  } catch (e) {
    console.error('[qb-sync-status] failed:', e.message);
    res.status(500).json({ error: 'sync_status_unavailable' });
  }
});
// Admin-only — see the matching /auth/connect comment above.
app.post('/qb/auth-connect', requireProxySecretOrRole('admin'), handleAuthConnect);
app.post('/qb/auth-callback', requireProxySecretOrRole('admin'), handleAuthCallback);
app.post('/qb/auth-disconnect', requireProxySecretOrRole('admin'), handleAuthDisconnect);

// POST /auth/disconnect (delegates to shared handler)
app.post('/auth/disconnect', requireProxySecretOrRole('admin'), handleAuthDisconnect);

// ── Company Info ─────────────────────────────────────────────────────────────

app.get('/company', requireProxySecret, async (req, res) => {
  try {
    const tokens = await getValidTokens();
    const data = await qbFetch(`/companyinfo/${tokens.realm_id}?minorversion=65`);
    res.json({ company: data.CompanyInfo });
  } catch (e) {
    return handleQBError(e, res);
  }
});

// ── Customers ─────────────────────────────────────────────────────────────────

// GET /customers?since=ISO_DATE   — paginated fetch of all customers (optional incremental)
app.get('/customers', requireProxySecret, async (req, res) => {
  try {
    const { since } = req.query;
    const whereClause = since ? ` WHERE MetaData.LastUpdatedTime > '${since}'` : '';
    const all = [];
    let pos = 1;
    while (true) {
      const qr = await qbQuery(`SELECT * FROM Customer${whereClause} STARTPOSITION ${pos} MAXRESULTS 1000`);
      const batch = qr?.QueryResponse?.Customer || [];
      all.push(...batch);
      if (batch.length < 1000) break;
      pos += 1000;
    }
    res.json({ customers: all, total: all.length, environment: QB_ENVIRONMENT });
  } catch (e) {
    return handleQBError(e, res);
  }
});

// GET /customers/:id — fetch a single customer by QB ID
app.get('/customers/:id', requireProxySecret, async (req, res) => {
  try {
    const data = await qbFetch(`/customer/${req.params.id}?minorversion=65`);
    res.json({ customer: data.Customer });
  } catch (e) {
    return handleQBError(e, res);
  }
});

// POST /customers — create or update a customer
// Admin/manager only (October 2026 audit) — real QuickBooks writes.
// Idempotency: when the payload has a DisplayName, the create is locked
// and re-checked under that lock (same find-by-DisplayName logic as
// /customers/search) so a double-click/retry/concurrent request returns
// the ALREADY-created customer instead of creating a duplicate. A payload
// with no DisplayName (not a realistic QB Customer shape) falls through to
// a plain forward — there is no natural key to dedupe on in that case.
app.post('/customers', requireProxySecretOrRole('admin', 'manager'), async (req, res) => {
  try {
    const displayName = req.body && req.body.DisplayName;
    const data = displayName
      ? await withQbWriteLock(`customer:${displayName}`, () => createOrReuseCustomer(displayName, req.body))
      : await qbFetch('/customer?minorversion=65', { method: 'POST', body: JSON.stringify(req.body) });
    res.json(data);
  } catch (e) {
    return handleQBError(e, res);
  }
});

async function createOrReuseCustomer(displayName, payload) {
  const qr = await qbQuery(`SELECT * FROM Customer WHERE DisplayName = '${displayName.replace(/'/g, "\\'")}' MAXRESULTS 1`);
  const existing = qr?.QueryResponse?.Customer?.[0];
  if (existing) {
    console.warn(`[proxy] POST /customers: DisplayName "${displayName}" already exists in QuickBooks (Id ${existing.Id}) — returning the existing customer instead of creating a duplicate`);
    return { Customer: existing };
  }
  return qbFetch('/customer?minorversion=65', { method: 'POST', body: JSON.stringify(payload) });
}

// GET /customers/search?displayName=X&email=Y
app.get('/customers/search', requireProxySecret, async (req, res) => {
  try {
    const { displayName, email } = req.query;
    let customer = null;

    if (email) {
      const qr = await qbQuery(`SELECT * FROM Customer WHERE PrimaryEmailAddr = '${email.replace(/'/g, "\\'")}' MAXRESULTS 1`);
      customer = qr?.QueryResponse?.Customer?.[0] || null;
    }
    if (!customer && displayName) {
      const qr = await qbQuery(`SELECT * FROM Customer WHERE DisplayName = '${displayName.replace(/'/g, "\\'")}' MAXRESULTS 1`);
      customer = qr?.QueryResponse?.Customer?.[0] || null;
    }
    if (!customer && displayName) {
      const qr = await qbQuery(`SELECT * FROM Customer WHERE DisplayName LIKE '${displayName.replace(/'/g, "\\'")}' MAXRESULTS 5`);
      const candidates = qr?.QueryResponse?.Customer || [];
      const nameLower = displayName.toLowerCase();
      customer = candidates.find(c => (c.DisplayName || '').toLowerCase() === nameLower) || candidates[0] || null;
    }

    res.json({ customer });
  } catch (e) {
    return handleQBError(e, res);
  }
});

// ── Estimates ─────────────────────────────────────────────────────────────────

// GET /estimates?since=ISO_DATE&customerId=X   — paginated
// NOTE: QB's Estimate query WITHOUT a status filter only returns "Pending" estimates.
// To get ALL estimates (including Accepted, Closed, Converted), we query each status separately.
app.get('/estimates', requireProxySecret, async (req, res) => {
  try {
    const { since, customerId } = req.query;

    if (customerId || since) {
      let whereClause = customerId
        ? ` WHERE CustomerRef = '${customerId}'`
        : ` WHERE MetaData.LastUpdatedTime > '${since}'`;
      const all = [];
      let pos = 1;
      while (true) {
        const qr = await qbQuery(`SELECT * FROM Estimate${whereClause} STARTPOSITION ${pos} MAXRESULTS 1000`);
        const batch = qr?.QueryResponse?.Estimate || [];
        all.push(...batch);
        if (batch.length < 1000) break;
        pos += 1000;
      }
      return res.json({ estimates: all, total: all.length, environment: QB_ENVIRONMENT });
    }

    const allStatuses = ['Pending', 'Accepted', 'Closed'];
    const all = [];
    const seenIds = new Set();
    for (const status of allStatuses) {
      let pos = 1;
      while (true) {
        const qr = await qbQuery(`SELECT * FROM Estimate WHERE TxnStatus = '${status}' STARTPOSITION ${pos} MAXRESULTS 1000`);
        const batch = qr?.QueryResponse?.Estimate || [];
        for (const est of batch) {
          if (!seenIds.has(est.Id)) { seenIds.add(est.Id); all.push(est); }
        }
        if (batch.length < 1000) break;
        pos += 1000;
      }
    }
    res.json({ estimates: all, total: all.length, environment: QB_ENVIRONMENT });
  } catch (e) {
    return handleQBError(e, res);
  }
});

// GET /estimates/by-customer/:customerId — fetch ALL estimates for a specific customer (all statuses)
// This is the reliable way to find estimates that may have been converted to invoices.
app.get('/estimates/by-customer/:customerId', requireProxySecret, async (req, res) => {
  try {
    const customerId = req.params.customerId;
    if (!customerId) return res.status(400).json({ error: 'customerId required' });
    const all = [];
    let pos = 1;
    while (true) {
      const qr = await qbQuery(`SELECT * FROM Estimate WHERE CustomerRef = '${customerId}' STARTPOSITION ${pos} MAXRESULTS 1000`);
      const batch = qr?.QueryResponse?.Estimate || [];
      all.push(...batch);
      if (batch.length < 1000) break;
      pos += 1000;
    }
    res.json({ estimates: all, total: all.length, environment: QB_ENVIRONMENT });
  } catch (e) {
    return handleQBError(e, res);
  }
});

// GET /estimates/:id — fetch a single estimate with full details
app.get('/estimates/:id', requireProxySecret, async (req, res) => {
  const id = req.params.id;
  if (!id || id === 'by-customer') return res.status(400).json({ error: 'estimateId required' });
  try {
    const data = await qbFetch(`/estimate/${id}?minorversion=65`);
    res.json({ estimate: data.Estimate });
  } catch (e) {
    return handleQBError(e, res);
  }
});

// POST /estimates — create estimate
// Admin/manager only (October 2026 audit) — real QuickBooks writes.
// Idempotency: when the payload has both CustomerRef and DocNumber, the
// create is locked and re-checked under that lock (a direct QB query for
// the same customer+DocNumber pair) so a double-click/retry/concurrent
// request returns the ALREADY-created estimate instead of a duplicate. A
// payload missing either field falls through to a plain forward — there
// is no natural key to dedupe on in that case.
app.post('/estimates', requireProxySecretOrRole('admin', 'manager'), async (req, res) => {
  try {
    const customerId = req.body && req.body.CustomerRef && req.body.CustomerRef.value;
    const docNumber = req.body && req.body.DocNumber;
    const data = (customerId && docNumber)
      ? await withQbWriteLock(`estimate:${customerId}:${docNumber}`, () => createOrReuseEstimate(customerId, docNumber, req.body))
      : await qbFetch('/estimate?minorversion=65', { method: 'POST', body: JSON.stringify(req.body) });
    res.json(data);
  } catch (e) {
    return handleQBError(e, res);
  }
});

async function createOrReuseEstimate(customerId, docNumber, payload) {
  const qr = await qbQuery(`SELECT * FROM Estimate WHERE CustomerRef = '${customerId}' AND DocNumber = '${String(docNumber).replace(/'/g, "\\'")}' MAXRESULTS 1`);
  const existing = qr?.QueryResponse?.Estimate?.[0];
  if (existing) {
    console.warn(`[proxy] POST /estimates: DocNumber "${docNumber}" for customer ${customerId} already exists in QuickBooks (Id ${existing.Id}) — returning the existing estimate instead of creating a duplicate`);
    return { Estimate: existing };
  }
  return qbFetch('/estimate?minorversion=65', { method: 'POST', body: JSON.stringify(payload) });
}

// GET /estimates/:id/pdf
app.get('/estimates/:id/pdf', requireProxySecret, async (req, res) => {
  try {
    const { res: pdfRes } = await qbTokens.qbApiRequest(QB_ENVIRONMENT,
      (t) => `${QB_API_BASE}/${t.realm_id}/estimate/${req.params.id}/pdf?minorversion=65`,
      { headers: { Accept: 'application/pdf' }, raw: true });
    if (!pdfRes.ok) return res.status(pdfRes.status).json({ error: `PDF fetch failed: ${pdfRes.status}` });
    const buffer = await pdfRes.arrayBuffer();
    res.setHeader('Content-Type', 'application/pdf');
    res.send(Buffer.from(buffer));
  } catch (e) {
    return handleQBError(e, res);
  }
});

// ── Invoices ──────────────────────────────────────────────────────────────────

// GET /invoices?since=ISO_DATE&customerId=X
app.get('/invoices', requireProxySecret, async (req, res) => {
  try {
    const { since, customerId } = req.query;
    let whereClause = '';
    if (customerId) {
      whereClause = ` WHERE CustomerRef = '${customerId}'`;
    } else if (since) {
      whereClause = ` WHERE MetaData.LastUpdatedTime > '${since}'`;
    }

    const all = [];
    let pos = 1;
    while (true) {
      const qr = await qbQuery(`SELECT * FROM Invoice${whereClause} STARTPOSITION ${pos} MAXRESULTS 1000`);
      const batch = qr?.QueryResponse?.Invoice || [];
      all.push(...batch);
      if (batch.length < 1000) break;
      pos += 1000;
    }
    res.json({ invoices: all, total: all.length, environment: QB_ENVIRONMENT });
  } catch (e) {
    return handleQBError(e, res);
  }
});

// POST /invoices — create invoice OR void invoice
// If body contains { operation: 'void', Id, SyncToken }, voids the invoice instead.
// This serves as a fallback for deployments where /invoices/:id/void is not yet available.
//
// SALE-SCOPED OWNERSHIP: when the caller supplies crm_sale_id (a side-channel
// field stripped before forwarding to QB), a successful creation persists:
//   - qb_invoice_sale_map (crm_sale_id → qb_invoice_id, ON CONFLICT DO NOTHING)
//   - qb_invoices_cache  (authoritative QB financials)
// crm_sale_id is the ONLY ownership boundary. Amount NEVER determines ownership.
// An existing qb_invoice_id mapping is never reassigned. Persistence failure
// does NOT alter the QB response (the invoice is already created in QuickBooks).
// Admin/manager only (October 2026 audit) — real QuickBooks writes
// (invoice creation AND voiding, via the body.operation==='void' fallback
// below). Idempotency: the void fallback is locked + re-checked against
// qb_invoices_cache.voided (never issues a second QB void call for an
// invoice already recorded voided); creation is locked + re-checked
// against QuickBooks directly when CustomerRef+DocNumber are both present,
// same pattern as POST /estimates above.
app.post('/invoices', requireProxySecretOrRole('admin', 'manager'), async (req, res) => {
  try {
    if (req.body.operation === 'void' && req.body.Id && req.body.SyncToken !== undefined) {
      const invoiceId = String(req.body.Id);
      const result = await withQbWriteLock(`invoice-void:${invoiceId}`, async () => {
        if (await saleMap.isVoided(saleDb, invoiceId)) {
          console.warn(`[proxy] POST /invoices (void fallback): invoice ${invoiceId} already voided — skipping a duplicate QB void call`);
          return { success: true, already_voided: true };
        }
        console.log(`[proxy] Voiding invoice ${invoiceId} via POST /invoices fallback`);
        const data = await qbFetch('/invoice?operation=void&minorversion=65', {
          method: 'POST',
          body: JSON.stringify({ Id: req.body.Id, SyncToken: req.body.SyncToken }),
        });
        try { await saleMap.markVoided(saleDb, invoiceId); }
        catch (e) { console.warn('[proxy] voided-flag update failed (fallback):', e.message); }
        return { success: true, invoice: data.Invoice || data };
      });
      return res.json(result);
    }
    // Strip CRM side-channel fields before forwarding the payload to QuickBooks.
    const { crm_sale_id, crm_lead_id, mapping_method, ...qbPayload } = req.body;
    const createCustomerId = qbPayload.CustomerRef && qbPayload.CustomerRef.value;
    const createDocNumber = qbPayload.DocNumber;
    const data = (createCustomerId && createDocNumber)
      ? await withQbWriteLock(`invoice:${createCustomerId}:${createDocNumber}`, () => createOrReuseInvoice(createCustomerId, createDocNumber, qbPayload))
      : await qbFetch('/invoice?minorversion=65', { method: 'POST', body: JSON.stringify(qbPayload) });
    const inv = data?.Invoice;
    if (inv) {
      // Refresh the cache from authoritative QB data for every created invoice.
      try { await saleMap.upsertInvoiceCacheFromQb(saleDb, inv); }
      catch (e) { console.warn('[proxy] invoice cache upsert failed:', e.message); }
      // Persist sale→invoice ownership ONLY when a Sale is specified.
      if (crm_sale_id) {
        try {
          await saleMap.upsertMapping(saleDb, {
            qb_invoice_id: String(inv.Id),
            qb_doc_number: inv.DocNumber || null,
            crm_sale_id,
            crm_lead_id: crm_lead_id || '',
            qb_customer_id: String((inv.CustomerRef && inv.CustomerRef.value) || (qbPayload.CustomerRef && qbPayload.CustomerRef.value) || ''),
            mapping_method: mapping_method || 'crm_created',
          });
        } catch (e) {
          console.error('[proxy] sale-map persist failed (invoice already created in QB):', e.message);
          return res.json({ ...data, _saleMapPersistError: e.message });
        }
      }
    }
    res.json(data);
  } catch (e) {
    return handleQBError(e, res);
  }
});

async function createOrReuseInvoice(customerId, docNumber, payload) {
  const qr = await qbQuery(`SELECT * FROM Invoice WHERE CustomerRef = '${customerId}' AND DocNumber = '${String(docNumber).replace(/'/g, "\\'")}' MAXRESULTS 1`);
  const existing = qr?.QueryResponse?.Invoice?.[0];
  if (existing) {
    console.warn(`[proxy] POST /invoices: DocNumber "${docNumber}" for customer ${customerId} already exists in QuickBooks (Id ${existing.Id}) — returning the existing invoice instead of creating a duplicate`);
    return { Invoice: existing };
  }
  return qbFetch('/invoice?minorversion=65', { method: 'POST', body: JSON.stringify(payload) });
}

app.get('/invoices/:id', requireProxySecret, async (req, res) => {
  try {
    const data = await qbFetch(`/invoice/${req.params.id}?minorversion=65`);
    const inv = data?.Invoice;
    // Refresh the cache from authoritative QB data on every single-invoice fetch.
    if (inv) {
      try { await saleMap.upsertInvoiceCacheFromQb(saleDb, inv); }
      catch (e) { console.warn('[proxy] invoice cache refresh failed:', e.message); }
    }
    res.json({ invoice: inv });
  } catch (e) {
    return handleQBError(e, res);
  }
});

// POST /invoices/:id/void — void an invoice in QuickBooks
// QB void requires fetching current SyncToken, then POST with operation=void
// Admin/manager only (October 2026 audit). Idempotency: locked + re-checked
// against qb_invoices_cache.voided — a retried/duplicated void request for
// an already-voided invoice never issues a second QB void call (which
// would otherwise fail on a stale SyncToken anyway, but this avoids
// relying on that as the only guard).
app.post('/invoices/:id/void', requireProxySecretOrRole('admin', 'manager'), async (req, res) => {
  try {
    const invoiceId = String(req.params.id);
    const result = await withQbWriteLock(`invoice-void:${invoiceId}`, async () => {
      if (await saleMap.isVoided(saleDb, invoiceId)) {
        console.warn(`[proxy] POST /invoices/:id/void: invoice ${invoiceId} already voided — skipping a duplicate QB void call`);
        return { status: 200, body: { success: true, already_voided: true } };
      }
      // First fetch the invoice to get SyncToken
      const current = await qbFetch(`/invoice/${invoiceId}?minorversion=65`);
      const inv = current?.Invoice;
      if (!inv) return { status: 404, body: { error: 'Invoice not found in QuickBooks' } };
      // QB void: POST to /invoice with operation=void query param
      const data = await qbFetch(`/invoice?operation=void&minorversion=65`, {
        method: 'POST',
        body: JSON.stringify({ Id: inv.Id, SyncToken: inv.SyncToken }),
      });
      try { await saleMap.markVoided(saleDb, String(inv.Id)); }
      catch (e) { console.warn('[proxy] voided-flag update failed:', e.message); }
      return { status: 200, body: { success: true, invoice: data.Invoice } };
    });
    res.status(result.status).json(result.body);
  } catch (e) {
    return handleQBError(e, res);
  }
});

app.get('/invoices/:id/pdf', requireProxySecret, async (req, res) => {
  try {
    const { res: pdfRes } = await qbTokens.qbApiRequest(QB_ENVIRONMENT,
      (t) => `${QB_API_BASE}/${t.realm_id}/invoice/${req.params.id}/pdf?minorversion=65`,
      { headers: { Accept: 'application/pdf' }, raw: true });
    if (!pdfRes.ok) return res.status(pdfRes.status).json({ error: `PDF fetch failed: ${pdfRes.status}` });
    const buffer = await pdfRes.arrayBuffer();
    res.setHeader('Content-Type', 'application/pdf');
    res.send(Buffer.from(buffer));
  } catch (e) {
    return handleQBError(e, res);
  }
});

// ── File Upload to Cloudflare R2 / S3-compatible storage ──────────────────────
//
// Required env vars (set in Railway):
//   R2_ACCOUNT_ID        — Cloudflare Account ID (for R2 endpoint)
//   R2_ACCESS_KEY_ID     — R2 API token Access Key ID
//   R2_SECRET_ACCESS_KEY — R2 API token Secret Access Key
//   R2_BUCKET_NAME       — R2 bucket name
//   R2_PUBLIC_URL        — Public base URL for served files, e.g. https://files.ecconstructiongroup.com
//                          (or Cloudflare R2 public URL like https://pub-xxxx.r2.dev)
//
// Alternatively, use plain S3:
//   S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_BUCKET_NAME, S3_PUBLIC_URL

const R2_ACCOUNT_ID        = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID     = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET_NAME       = process.env.R2_BUCKET_NAME;
const R2_PUBLIC_URL        = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');

// S3 fallback config
const S3_REGION            = process.env.S3_REGION || 'us-east-1';
const S3_ACCESS_KEY_ID     = process.env.S3_ACCESS_KEY_ID;
const S3_SECRET_ACCESS_KEY = process.env.S3_SECRET_ACCESS_KEY;
const S3_BUCKET_NAME       = process.env.S3_BUCKET_NAME;
const S3_PUBLIC_URL        = (process.env.S3_PUBLIC_URL || '').replace(/\/$/, '');

// Build S3 client (R2 is S3-compatible — just uses a different endpoint)
let s3Client = null;
let activeBucket = null;
let activePublicUrl = null;

if (R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET_NAME) {
  s3Client = new S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
  });
  activeBucket = R2_BUCKET_NAME;
  activePublicUrl = R2_PUBLIC_URL;
  console.log('[upload] Cloudflare R2 configured — bucket:', R2_BUCKET_NAME);
} else if (S3_ACCESS_KEY_ID && S3_SECRET_ACCESS_KEY && S3_BUCKET_NAME) {
  s3Client = new S3Client({
    region: S3_REGION,
    credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY },
  });
  activeBucket = S3_BUCKET_NAME;
  activePublicUrl = S3_PUBLIC_URL || `https://${S3_BUCKET_NAME}.s3.${S3_REGION}.amazonaws.com`;
  console.log('[upload] AWS S3 configured — bucket:', S3_BUCKET_NAME);
} else {
  console.warn('[upload] No R2/S3 credentials configured — file uploads will be disabled');
}

// multer: memory storage (we stream directly to R2/S3, no temp disk needed)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB max
  fileFilter: (req, file, cb) => {
    const allowed = [
      'image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp',
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`File type not allowed: ${file.mimetype}`));
    }
  },
});

// POST /api/files/upload
// Accepts: multipart/form-data with field "file"
// Returns: { success, url, key, fileName, contentType, size }
app.post('/api/files/upload', requireProxySecret, upload.single('file'), async (req, res) => {
  if (!s3Client) {
    return res.status(503).json({ success: false, error: 'File storage not configured on server. Set R2_* or S3_* environment variables.' });
  }

  if (!req.file) {
    return res.status(400).json({ success: false, error: 'No file provided. Use multipart/form-data with field name "file".' });
  }

  try {
    const file = req.file;
    // Build a unique key: uploads/<year>/<month>/<timestamp>-<sanitized-filename>
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const ts = now.getTime();
    const sanitized = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    const key = `uploads/${year}/${month}/${ts}-${sanitized}`;

    const command = new PutObjectCommand({
      Bucket: activeBucket,
      Key: key,
      Body: file.buffer,
      ContentType: file.mimetype,
      ContentDisposition: `inline; filename="${sanitized}"`,
    });

    await s3Client.send(command);

    const url = activePublicUrl ? `${activePublicUrl}/${key}` : `https://${activeBucket}/${key}`;

    console.log(`[upload] Uploaded: ${key} (${file.size} bytes)`);

    res.json({
      success: true,
      url,
      key,
      fileName: file.originalname,
      contentType: file.mimetype,
      size: file.size,
    });
  } catch (err) {
    console.error('[upload] Upload failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/files/status — check if file uploads are configured
app.get('/api/files/status', requireProxySecret, (req, res) => {
  res.json({
    configured: !!s3Client,
    provider: R2_ACCOUNT_ID ? 'cloudflare_r2' : S3_ACCESS_KEY_ID ? 'aws_s3' : 'none',
    bucket: activeBucket || null,
    publicUrl: activePublicUrl || null,
  });
});

// POST /api/files/signed-url — short-lived presigned GET URL for one private R2 object
// Body: { key: "uploads/...", disposition: "inline" | "attachment" }
// Returns: { success, url, expiresIn: 600 }
app.post('/api/files/signed-url', requireProxySecret, async (req, res) => {
  const { key, disposition } = req.body || {};
  if (!key || typeof key !== 'string' || !key.startsWith('uploads/')) {
    return res.status(400).json({ success: false, error: 'Invalid key (must start with uploads/).' });
  }
  if (!s3Client) {
    return res.status(503).json({ success: false, error: 'File storage not configured on server.' });
  }
  try {
    const isAttachment = disposition === 'attachment';
    const fileName = key.split('/').pop() || 'file';
    const command = new GetObjectCommand({
      Bucket: activeBucket,
      Key: key,
      ResponseContentDisposition: isAttachment
        ? `attachment; filename="${fileName}"`
        : 'inline',
    });
    const url = await getSignedUrl(s3Client, command, { expiresIn: 600 });
    res.json({ success: true, url, expiresIn: 600 });
  } catch (err) {
    console.error('[signed-url] Failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/files/delete — delete one R2 object by key
// Body: { key: "uploads/..." }
// Returns: { success, key }
app.delete('/api/files/delete', requireProxySecret, async (req, res) => {
  const { key } = req.body || {};
  if (!key || typeof key !== 'string' || !key.startsWith('uploads/')) {
    return res.status(400).json({ success: false, error: 'Invalid key (must start with uploads/).' });
  }
  if (!s3Client) {
    return res.status(503).json({ success: false, error: 'File storage not configured on server.' });
  }
  try {
    await s3Client.send(new DeleteObjectCommand({ Bucket: activeBucket, Key: key }));
    console.log(`[delete] Deleted R2 object: ${key}`);
    res.json({ success: true, key });
  } catch (err) {
    console.error('[delete] R2 delete failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── /qb/* alias routes ────────────────────────────────────────────────────────
// The canonical shared handlers (handleAuthConnect, handleAuthCallback, etc.)
// are mounted above. These duplicate inline implementations were removed to
// prevent route shadowing and ensure the QB_REDIRECT_URI fix is always used.

// QB lead-level operations — these require business logic that lives in CRM context.
// The proxy handles raw QB API calls; orchestration (matching leads, syncing fields) 
// requires the caller to pass data and the proxy to execute QB API calls.

app.post('/qb/lead-status', requireProxySecret, async (req, res) => {
  // Returns QB customer + invoice data for a lead given qb_customer_id or name/email
  const { qb_customer_id, name, email } = req.body;
  try {
    let customer = null;
    if (qb_customer_id) {
      const data = await qbFetch(`/customer/${qb_customer_id}?minorversion=65`);
      customer = data.Customer;
    } else if (email || name) {
      const q = email
        ? `SELECT * FROM Customer WHERE PrimaryEmailAddr = '${(email||'').replace(/'/g,"\\'")}' MAXRESULTS 1`
        : `SELECT * FROM Customer WHERE DisplayName LIKE '${(name||'').replace(/'/g,"\\'")}' MAXRESULTS 1`;
      const qr = await qbQuery(q);
      customer = qr?.QueryResponse?.Customer?.[0] || null;
    }
    if (!customer) return res.json({ found: false });
    const invoiceQr = await qbQuery(`SELECT * FROM Invoice WHERE CustomerRef = '${customer.Id}' MAXRESULTS 100`);
    const invoices = invoiceQr?.QueryResponse?.Invoice || [];
    res.json({ found: true, customer, invoices });
  } catch (e) { return handleQBError(e, res); }
});

// Admin/manager only (October 2026 audit) — creates real QuickBooks
// customers. Idempotency: the find-or-create below previously had NO lock
// at all — two near-simultaneous calls for the same lead could both see
// "no existing customer" and both create one with the same DisplayName.
// Now locked under the SAME key namespace POST /customers above uses
// (`customer:<DisplayName>`), so the two routes can't race each other
// either.
app.post('/qb/sync-lead', requireProxySecretOrRole('admin', 'manager'), async (req, res) => {
  // Creates or updates a QB customer from lead data. Despite its name/this
  // endpoint's former comment, it has NEVER created an invoice or estimate —
  // it only ever reads req.body.lead and does customer find-or-create.
  // crm-frontend's InvoiceCreationFlow.jsx and QuickBooksSyncTab.jsx both
  // call this same endpoint with action: 'sync_invoice'/'sync_estimate' and
  // a dealId/projectId/estimateId, expecting invoice/estimate creation — that
  // action was silently ignored here, so every "Create Invoice in
  // QuickBooks" click fell through to this generic customer-sync logic and
  // returned a misleading {success:true}, which crm-frontend then reported
  // as "Unexpected response from QuickBooks" (InvoiceCreationFlow.jsx) or a
  // confusing "lead required in body" (QuickBooksSyncTab.jsx, which sends
  // {action, leadId} instead of {lead}). No QB Invoice Line/ItemRef
  // construction exists anywhere in this codebase (only the inbound
  // read/cache direction — lib/qbInboundSync.js — was ever built), so
  // fabricating one here would risk writing an incorrect financial document
  // structure to a real QuickBooks account the first time this is enabled.
  // Fail loudly and honestly instead of silently no-op'ing as success.
  if (req.body.action === 'sync_invoice' || req.body.action === 'sync_estimate') {
    const what = req.body.action === 'sync_invoice' ? 'invoice' : 'estimate';
    return res.status(501).json({
      error: `QuickBooks ${what} creation from the CRM is not yet implemented on the backend. Please create this ${what} directly in QuickBooks.`,
      code: 'not_implemented',
    });
  }
  const { lead } = req.body;
  if (!lead) return res.status(400).json({ error: 'lead required in body' });
  try {
    const displayName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim();
    const customer = lead.qb_customer_id
      ? (await qbFetch(`/customer/${lead.qb_customer_id}?minorversion=65`)).Customer
      : await withQbWriteLock(`customer:${displayName}`, () => findOrCreateCustomerForLead(displayName, lead));
    res.json({ success: true, customer_id: customer.Id, customer });
  } catch (e) { return handleQBError(e, res); }
});

async function findOrCreateCustomerForLead(displayName, lead) {
  const qr = await qbQuery(`SELECT * FROM Customer WHERE DisplayName = '${displayName.replace(/'/g,"\\'")}' MAXRESULTS 1`);
  const existing = qr?.QueryResponse?.Customer?.[0];
  if (existing) return existing;
  const payload = { DisplayName: displayName };
  if (lead.email) payload.PrimaryEmailAddr = { Address: lead.email };
  if (lead.phone) payload.PrimaryPhone = { FreeFormNumber: lead.phone };
  if (lead.property_address) payload.BillAddr = { Line1: lead.property_address, City: lead.city || '' };
  const created = await qbFetch('/customer?minorversion=65', { method: 'POST', body: JSON.stringify(payload) });
  return created.Customer;
}

app.post('/qb/clear-stale', requireProxySecret, (req, res) => {
  // Stale QB data clearing is a CRM-side operation (updating Lead entity fields).
  // This endpoint acknowledges the request — actual field clearing done by caller.
  res.json({ success: true, message: 'Stale QB fields should be cleared on the CRM entity directly.' });
});

app.post('/qb/diagnose-customer', requireProxySecret, async (req, res) => {
  const { name, email, qb_customer_id } = req.body;
  try {
    const results = {};
    if (qb_customer_id) {
      const data = await qbFetch(`/customer/${qb_customer_id}?minorversion=65`).catch(e => ({ error: e.message }));
      results.by_id = data;
    }
    if (email) {
      const qr = await qbQuery(`SELECT * FROM Customer WHERE PrimaryEmailAddr = '${(email||'').replace(/'/g,"\\'")}' MAXRESULTS 5`);
      results.by_email = qr?.QueryResponse?.Customer || [];
    }
    if (name) {
      const qr = await qbQuery(`SELECT * FROM Customer WHERE DisplayName LIKE '${(name||'').replace(/'/g,"\\'")}' MAXRESULTS 5`);
      results.by_name = qr?.QueryResponse?.Customer || [];
    }
    res.json({ success: true, results });
  } catch (e) { return handleQBError(e, res); }
});

app.post('/qb/report-match-failures', requireProxySecret, (req, res) => {
  // Match failure reporting is a CRM-side logging operation.
  res.json({ success: true, message: 'Match failure logged. Review CRM QBSyncLog entity for details.' });
});

app.post('/qb/resync-all', requireProxySecret, async (req, res) => {
  // Returns all QB customers + estimates for full CRM re-sync. Caller does the matching.
  try {
    const customersQr = await qbQuery('SELECT * FROM Customer MAXRESULTS 1000');
    const customers = customersQr?.QueryResponse?.Customer || [];
    res.json({ success: true, customers, total: customers.length });
  } catch (e) { return handleQBError(e, res); }
});

app.post('/qb/import-estimates', requireProxySecret, async (req, res) => {
  try {
    const { since, customer_id } = req.body;
    let whereClause = since ? ` WHERE MetaData.LastUpdatedTime > '${since}'` : '';
    if (customer_id) whereClause = ` WHERE CustomerRef = '${customer_id}'`;
    const all = [];
    let pos = 1;
    while (true) {
      const qr = await qbQuery(`SELECT * FROM Estimate${whereClause} STARTPOSITION ${pos} MAXRESULTS 1000`);
      const batch = qr?.QueryResponse?.Estimate || [];
      all.push(...batch);
      if (batch.length < 1000) break;
      pos += 1000;
    }
    res.json({ success: true, estimates: all, total: all.length });
  } catch (e) { return handleQBError(e, res); }
});

app.post('/qb/sync-lead-estimates', requireProxySecret, async (req, res) => {
  const { qb_customer_id, lead_name } = req.body;
  if (!qb_customer_id && !lead_name) return res.status(400).json({ error: 'qb_customer_id or lead_name required' });
  try {
    let customerId = qb_customer_id;
    if (!customerId && lead_name) {
      const qr = await qbQuery(`SELECT * FROM Customer WHERE DisplayName LIKE '${lead_name.replace(/'/g,"\\'")}' MAXRESULTS 1`);
      customerId = qr?.QueryResponse?.Customer?.[0]?.Id;
    }
    if (!customerId) return res.json({ success: false, error: 'Customer not found in QB' });
    const qr = await qbQuery(`SELECT * FROM Estimate WHERE CustomerRef = '${customerId}' MAXRESULTS 100`);
    const estimates = qr?.QueryResponse?.Estimate || [];
    res.json({ success: true, estimates, total: estimates.length, customer_id: customerId });
  } catch (e) { return handleQBError(e, res); }
});

app.post('/qb/diagnose-lead-estimates', requireProxySecret, async (req, res) => {
  const { qb_customer_id, lead_name, lead_email } = req.body;
  try {
    const results = {};
    if (qb_customer_id) {
      const qr = await qbQuery(`SELECT * FROM Estimate WHERE CustomerRef = '${qb_customer_id}' MAXRESULTS 100`);
      results.by_customer_id = qr?.QueryResponse?.Estimate || [];
    }
    if (lead_name) {
      const cqr = await qbQuery(`SELECT * FROM Customer WHERE DisplayName LIKE '${lead_name.replace(/'/g,"\\'")}' MAXRESULTS 5`);
      results.customer_name_matches = cqr?.QueryResponse?.Customer || [];
    }
    res.json({ success: true, results });
  } catch (e) { return handleQBError(e, res); }
});

// Manual "Save PDF"/"Retry PDF" trigger from HandoffEstimatesPanel.jsx —
// MUST use the exact same fetch-and-persist logic as the automatic
// 15-minute cron (lib/estimatePdfSync.js), not a one-off base64-return-only
// path. The previous version here fetched the PDF and returned it as
// base64 in the response but never wrote pdf_status/pdf_url at all — so a
// card seeded pdf_status='pending' at estimate-creation time stayed
// 'pending' forever regardless of how many times this was called
// (December 2026 "stuck Saving PDF..." root cause, confirmed in
// production). `estimate_id` here is the handoff_estimates ROW id (the
// frontend's est.id), never the raw QuickBooks estimate id.
app.post('/qb/fetch-estimate-pdf', requireProxySecret, async (req, res) => {
  const { estimate_id } = req.body;
  if (!estimate_id) return res.status(400).json({ error: 'estimate_id required' });
  try {
    const estimateRow = await rda.get('HandoffEstimate', estimate_id);
    if (!estimateRow) return res.status(404).json({ ok: false, error: 'estimate_not_found' });
    const outcome = await estimatePdfSync.fetchAndStoreEstimatePdf({
      estimateRow,
      qbApiRequest: qbTokens.qbApiRequest,
      qbApiBase: QB_API_BASE,
      qbEnvironment: QB_ENVIRONMENT,
    });
    if (outcome.skipped) {
      return res.status(503).json({ ok: false, error: 'QuickBooks is temporarily rate-limited — this will retry automatically shortly.', reason: outcome.reason });
    }
    if (!outcome.ok) {
      return res.status(502).json({ ok: false, error: outcome.reason, pdf_status: outcome.pdf_status });
    }
    res.json({ success: true, ok: true, pdf_status: outcome.pdf_status, pdf_url: outcome.pdf_url });
  } catch (e) { return handleQBError(e, res); }
});

// ── /calendar/* routes ────────────────────────────────────────────────────────
// Phase 1 Booking API lives in routes/bookings.js (mounted at /api/v1 below).
// Google Calendar projection (Phase 2) will add internal calendar outbox routes.

// ── /contacts/* routes ────────────────────────────────────────────────────────

app.post('/contacts/sync-lead', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs GOOGLE_SERVICE_ACCOUNT_JSON' });
});

// ── /reminders/* routes ───────────────────────────────────────────────────────
// Legacy stub (501). Reminders run in the reminder worker (lib/reminderEngine.js,
// lib/phoneCallReminders.js) from Railway Postgres — no Base44.

app.post('/reminders/send-lead', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs Gmail OAuth tokens and lead data access' });
});

// ── Reminder system (Railway-owned) ─────────────────────────────────────────
// Atomic per-reminder claims live in Railway Postgres; Base44 is used only to
// read CRM leads and to write the post-success REMINDER_SENT Activity.
// Phase 2: REMINDER_DRY_RUN=true forces dry-run (no emails, no claim writes).
app.use('/reminders', require('./lib/reminderRouter'));

// Public, unauthenticated customer-action pages (confirm / reschedule / contact).
// Token-gated by HMAC-signed expiring tokens — no proxy secret, no login.
app.use('/r', require('./lib/actionRouter'));

// ── Lead ingestion (CRM → Railway Postgres) ────────────────────────────────
// Protected by a DEDICATED secret (X-Ingest-Secret / REMINDER_INGEST_SECRET),
// separate from the proxy's X-Proxy-Secret. Creates/updates rows in the
// reminder_leads table only — no Base44, no Gmail, no reminder claims.
app.use('/api/reminders', require('./lib/leadIngestRouter'));

// ── Phase 1: Railway Email Service + permanent auth (public /api/v1 + internal) ──
// Public, JWT-authenticated API surface (no PROXY_SECRET, no Gmail tokens in browser).
app.use('/api/v1/auth', require('./routes/auth'));
app.use('/api/v1', require('./routes/emails'));
app.use('/api/v1', require('./routes/sms').router);
// publicRouter MUST mount before router: router.use(requireAuth) applies
// unconditionally to every path under this same /api/v1 prefix (not scoped
// to router's own defined routes), so if router were mounted first it
// would 401 the public unsubscribe link before Express ever tried the
// next middleware layer. publicRouter only defines one exact, literal path
// (no :id-style param that could collide with router's own routes), so
// mounting it first changes nothing else.
app.use('/api/v1', require('./routes/emailCampaigns').publicRouter);
app.use('/api/v1', require('./routes/emailCampaigns').router);
app.use('/api/v1', require('./routes/reminderDiagnostics'));
app.use('/api/v1', require('./routes/emailHardBounces'));
app.use('/api/v1', require('./routes/reminderEngineStatus'));
app.use('/api/v1', require('./routes/estimateFollowups'));
app.use('/api/v1', require('./routes/soldWelcomeEmail'));
app.use('/api/v1', require('./routes/bookings'));
app.use('/api/v1/gmail', require('./routes/gmail'));
// Admin-authenticated bridge to reconnect Gmail from Settings (no PROXY_SECRET/Railway access needed)
app.use('/api/v1/admin/gmail-oauth', require('./routes/adminGmailOAuth'));
// Railway-native lead merge (must mount BEFORE leads router so /merge doesn't
// get caught by leads /:id route)
app.use('/api/v1/leads', require('./routes/mergeLeads'));
// Leads Export (CSV + Google Sheets) — must mount BEFORE leads router so
// /export doesn't get caught by leads' own /:id route.
app.use('/api/v1', require('./routes/leadsExport'));
// R1A: Railway CRM Lead + Owner API (read-only foundation; writes arrive in R1B)
app.use('/api/v1/leads', require('./routes/leads'));
// Lead-scoped Gmail correspondence (never a raw whole-mailbox search — see
// routes/gmail.js's own header for the admin-only distinction)
app.use('/api/v1/leads', require('./routes/leadEmails'));
app.use('/api/v1/settings', require('./routes/settings'));
app.use('/api/v1/tasks', require('./routes/tasks'));
app.use('/api/v1/invoices', require('./routes/invoices'));
app.use('/api/v1/activities', require('./routes/activities'));
app.use('/api/v1/deal-expenses', require('./routes/dealExpenses'));
app.use('/api/v1/deal-expense-payments', require('./routes/dealExpensePayments'));
app.use('/api/v1/deal-commissions', require('./routes/dealCommissions'));
app.use('/api/v1/deal-loan-payments', require('./routes/dealLoanPayments'));
app.use('/api/v1/properties', require('./routes/properties'));
app.use('/api/v1/lead-attachments', require('./routes/leadAttachments'));
app.use('/api/v1/handoff-estimates', require('./routes/handoffEstimates'));
app.use('/api/v1/sync-cursors', require('./routes/syncCursors'));
app.use('/api/v1/company-settings', require('./routes/companySettings'));
app.use('/api/v1/system', require('./routes/systemInfo'));
app.use('/api/v1/marketing', require('./routes/marketingReport'));
app.use('/api/v1/qb-executive-metrics', require('./routes/qbExecutiveMetrics'));
app.use('/api/v1/financial-backfill', require('./routes/financialBackfill'));
app.use('/api/v1/qb-invoice-mapping', require('./routes/qbInvoiceMapping'));
app.use('/api/v1/cron', require('./routes/cronJobs'));
// Admin-only System Health (admin JWT or the verification workflow's GitHub OIDC identity)
app.use('/api/v1/system', require('./routes/systemHealth'));

  // Native Railway adapters for Lead Detail page (no Base44):
  //   lead-qb         — QuickBooks lead status (reads Postgres + calls QB proxy)
  //   signnow         — SignNow documents (calls SignNow API directly)
  //   lead-submissions — Submission history (reads from Postgres)
  app.use('/api/v1/lead-qb', require('./routes/leadQB'));
app.use('/api/v1/qb-inbound', require('./routes/qbInboundSync'));
  app.use('/api/v1/signnow', require('./routes/signnow'));
app.use('/api/v1/signnow/webhook', require('./routes/signnowWebhook'));
  app.use('/api/v1/lead-submissions', require('./routes/leadSubmissions'));

// PUBLIC Railway endpoints for the Lead Capture form (no JWT, rate-limited).
// Narrow surface: availability + atomic lead/appointment create only.
app.use('/api/public/capture', require('./routes/publicCapture'));

// ── External webhook receivers (public, verified by signature/secret) ──────
// These replace the Base44 webhook functions. No JWT, no PROXY_SECRET.
// Each receiver verifies its own signature/secret and is idempotent.
app.use('/api/v1/qb-webhook', require('./routes/qbWebhook'));
app.use('/api/v1/meta-webhook', require('./routes/metaWebhook'));
// Public website (Netlify) lead delivery — shared-secret auth, fails closed.
app.use('/api/v1/website-leads', require('./routes/websiteLeads').defaultRouter());
app.use('/api/v1/signnow-webhook', require('./routes/signnowWebhook'));
app.use('/api/v1/sms-webhook', require('./routes/sms').webhookRouter);
app.use('/api/v1/owners', require('./routes/owners'));
// Railway-native user management (admin-only: list, update role/status, delete)
app.use('/api/v1/users', require('./routes/users'));
// Company Management — platform-admin-only multi-company provisioning/onboarding
// control plane (PRODUCTIZATION — see routes/platformCompanies.js header).
app.use('/api/v1/platform/companies', require('./routes/platformCompanies'));
// Centrally managed release / staged rollout / rollback across every
// provisioned company (PRODUCTIZATION — see routes/platformReleases.js
// header). Same platform-admin-only gate.
app.use('/api/v1/platform/releases', require('./routes/platformReleases'));
// Daily Appointment Routing — traffic-aware Google Routes API + geocoding + departure times
app.use('/api/v1/routing', require('./routes/routing'));
// Diagnostic endpoint (X-Proxy-Secret, OR admin/manager JWT) for verifying
// the geocoding pipeline. December 2026 safety-review finding: this was
// requireProxySecret, which also accepts ANY valid Railway JWT with no
// role check (same gap QB's own legacy proxy routes had — see
// lib/qbRouteAuth.js's header) — meaning any authenticated role, including
// sales_rep, could call GET /routing/lead-search?name=... and bulk-dump
// any lead's name/address/phone/geocode data by substring match, bypassing
// resolveOwnerScope entirely. Fixed with the SAME requireProxySecretOrRole
// pattern already proven for the QB proxy routes: the X-Proxy-Secret path
// is unchanged (unconditional, for the trusted server-to-server/ops case);
// the JWT path now requires admin or manager, since every route here is a
// diagnostic/ops tool, never a routine sales_rep-facing feature.
// December 2026 ownership-policy correction: narrowed from ('admin',
// 'manager') to admin-only. This router's lead-search/daily-diagnostic/
// reconcile routes return or act on EVERY lead system-wide with no
// ownership scoping of any kind (by design — it's a debugging/ops tool,
// not a lead-browsing feature) — correct for an admin, but inconsistent
// with the explicit policy that a manager is now restricted to only their
// own assigned leads everywhere else.
app.use('/routing', requireProxySecretOrRole('admin'), require('./routes/routingDiagnostic'));
// Stage 2: Railway CRM Deal CRUD (mounted before dealFinancials so /:id/financials still resolves)
app.use('/api/v1/deals', require('./routes/deals')); // CRUD (mounted first: /:id matches one segment only)
// Sale-scoped QuickBooks invoice ownership (read-only financials + mapping contract)
app.use('/api/v1/deals', require('./routes/dealFinancials'));
// Admin-only, read-only itemized Master Project invoice reconciliation (November 2026)
app.use('/api/v1/deals', require('./routes/masterProjectInvoiceReconciliation'));
// Deal Activity — chronological project-history timeline (derived, read-only)
app.use('/api/v1/deals', require('./routes/dealTimeline'));
// Real QB Estimate/Invoice creation from a Deal (CRM STABILITY PHASE completion pass)
app.use('/api/v1/deals', require('./routes/dealQbSync'));
app.use('/api/v1/qb', require('./routes/qbInvoicing'));
app.use('/api/v1/sale-invoices', require('./routes/saleInvoices'));
// Generic per-user notification category preferences (admin-managed)
app.use('/api/v1/notification-preferences', require('./routes/notificationPreferences'));
// Internal single-send primitive (X-Proxy-Secret guarded) — the one server-side
// entry point to EmailService. The reminder/notification paths will be migrated
// to call this in a later phase; until then production sending is unchanged.
app.post('/internal/email/send', requireProxySecret, async (req, res) => {
  try {
    const { to, cc, replyTo, subject, htmlBody, attachments, idempotencyKey, fromName, fromAddress, role } = req.body || {};
    if (!to || !subject || !htmlBody || !idempotencyKey) {
      return res.status(400).json({ error: 'to, subject, htmlBody, idempotencyKey required' });
    }
    const result = await require('./lib/emailService').send({ to, cc, replyTo, subject, htmlBody, attachments, idempotencyKey, fromName, fromAddress, role });
    res.json(result);
  } catch (e) {
    res.status(/credentials/i.test(e.message) ? 503 : 500).json({ error: e.message });
  }
});

// ── Gmail OAuth one-time connection flow (Phase 1A) ──────────────────────────
// Internal routes for authorizing Gmail sending through Railway. Protected by
// X-Proxy-Secret or a short-lived setup_token. No email is sent here.
app.use('/internal/gmail/oauth', require('./lib/gmailOAuthRouter'));

// ── /gmail/* routes ───────────────────────────────────────────────────────────

app.post('/gmail/check-connection', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN_*' });
});

app.post('/gmail/fetch-emails', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs Gmail OAuth tokens' });
});

app.post('/gmail/send-email', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs Gmail OAuth tokens' });
});

app.post('/gmail/send-email-via-account', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs per-owner Gmail OAuth tokens' });
});

app.post('/gmail/sync-emails', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs Gmail OAuth tokens' });
});

// ── /signnow/* routes ─────────────────────────────────────────────────────────
// Requires: SIGNNOW_CLIENT_ID, SIGNNOW_CLIENT_SECRET, SIGNNOW_USERNAME, SIGNNOW_PASSWORD

// GET /signnow/deep-diagnostic — exhaustive SignNow API key validation.
// Tests the API key against BOTH SignNow environments with the correct headers,
// returns full response bodies, and checks for whitespace/formatting issues.
// NEVER exposes the API key itself — only length, whitespace, and first/last chars.
app.get('/signnow/deep-diagnostic', requireProxySecret, async (req, res) => {
  try {
    const signnowClient = require('./lib/signnowClient');
    const apiKey = process.env.SIGNNOW_API_KEY;
    const clientId = process.env.SIGNNOW_CLIENT_ID;
    const clientSecret = process.env.SIGNNOW_CLIENT_SECRET;

    const result = {
      api_key_configured: !!apiKey,
      api_key_length: apiKey ? apiKey.length : 0,
      api_key_has_leading_whitespace: apiKey ? apiKey !== apiKey.trimStart() : false,
      api_key_has_trailing_whitespace: apiKey ? apiKey !== apiKey.trimEnd() : false,
      api_key_first_4_chars: apiKey ? apiKey.slice(0, 4) : null,
      api_key_last_4_chars: apiKey ? apiKey.slice(-4) : null,
      client_id_configured: !!clientId,
      client_secret_configured: !!clientSecret,
      environment: process.env.SIGNNOW_ENVIRONMENT || 'production',
      tests: {},
    };

    if (!apiKey) {
      return res.json({ ...result, error: 'SIGNNOW_API_KEY not configured' });
    }

    const headers = signnowClient.authHeaders
      ? signnowClient.authHeaders(apiKey)
      : { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' };

    // Test 1: GET /user on production base
    try {
      const test1 = await fetch('https://api.signnow.com/user', {
        headers,
        signal: AbortSignal.timeout(10000),
      });
      const body1 = await test1.text().catch(() => '');
      result.tests.production_user = {
        url: 'https://api.signnow.com/user',
        method: 'GET',
        http_status: test1.status,
        ok: test1.ok,
        response_body: body1.substring(0, 500),
        response_headers: {
          'content-type': test1.headers.get('content-type'),
        },
      };
    } catch (e) {
      result.tests.production_user = { error: e.message };
    }

    // Test 2: GET /user on sandbox/eval base
    try {
      const test2 = await fetch('https://api-eval.signnow.com/user', {
        headers,
        signal: AbortSignal.timeout(10000),
      });
      const body2 = await test2.text().catch(() => '');
      result.tests.sandbox_user = {
        url: 'https://api-eval.signnow.com/user',
        method: 'GET',
        http_status: test2.status,
        ok: test2.ok,
        response_body: body2.substring(0, 500),
      };
    } catch (e) {
      result.tests.sandbox_user = { error: e.message };
    }

    // Test 3: GET /user/documents on production base (different endpoint)
    try {
      const test3 = await fetch('https://api.signnow.com/user/documents', {
        headers,
        signal: AbortSignal.timeout(10000),
      });
      const body3 = await test3.text().catch(() => '');
      result.tests.production_documents = {
        url: 'https://api.signnow.com/user/documents',
        method: 'GET',
        http_status: test3.status,
        ok: test3.ok,
        response_body: body3.substring(0, 500),
      };
    } catch (e) {
      result.tests.production_documents = { error: e.message };
    }

    // Test 4: Try with trimmed key (in case whitespace is the issue)
    if (result.api_key_has_leading_whitespace || result.api_key_has_trailing_whitespace) {
      const trimmedKey = apiKey.trim();
      const trimmedHeaders = signnowClient.authHeaders
        ? signnowClient.authHeaders(trimmedKey)
        : { Authorization: `Bearer ${trimmedKey}`, 'Content-Type': 'application/json', Accept: 'application/json' };
      try {
        const test4 = await fetch('https://api.signnow.com/user', {
          headers: trimmedHeaders,
          signal: AbortSignal.timeout(10000),
        });
        const body4 = await test4.text().catch(() => '');
        result.tests.trimmed_key_production_user = {
          url: 'https://api.signnow.com/user',
          method: 'GET',
          http_status: test4.status,
          ok: test4.ok,
          response_body: body4.substring(0, 500),
          note: 'API key was trimmed before sending',
        };
      } catch (e) {
        result.tests.trimmed_key_production_user = { error: e.message };
      }
    }

    // Test 5: Call verifyApiKey() directly (the actual function used by /status)
    try {
      const userData = await signnowClient.verifyApiKey();
      result.tests.verifyApiKey = {
        ok: true,
        user_email: userData.email || null,
        user_name: userData.full_name || userData.first_name || null,
      };
    } catch (e) {
      result.tests.verifyApiKey = {
        ok: false,
        error: e.message,
        code: e.code,
        status: e.status,
        signnow_error_code: e.signnowErrorCode || null,
        api_base: e.apiBase || null,
      };
    }

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /signnow/templates-diag — list SignNow templates (X-Proxy-Secret protected, no JWT).
// Calls signnowClient.listTemplates() and returns all templates + account info.
// Also returns ALL documents so we can see which ones are templates vs regular docs.
app.get('/signnow/templates-diag', requireProxySecret, async (req, res) => {
  try {
    const signnowClient = require('./lib/signnowClient');
    const token = await signnowClient.getAccessToken();
    const apiBase = await signnowClient.getEffectiveApiBase();

    // Get user info
    let userInfo = null;
    try { userInfo = await signnowClient.getUserInfo(); } catch (e) { /* non-fatal */ }

    // Get ALL documents (not just templates) so we can see what's in the account
    const docsRes = await fetch(`${apiBase}/user/documents`, {
      headers: signnowClient.authHeaders(token),
      signal: AbortSignal.timeout(30000),
    });
    let allDocs = [];
    if (docsRes.ok) {
      const docsData = await docsRes.json();
      allDocs = Array.isArray(docsData) ? docsData : (docsData.documents || []);
    }

    // Filter for templates (template === true)
    const templates = allDocs
      .filter(d => d.template === true)
      .map(d => ({
        id: d.id,
        name: d.document_name || d.name || 'Untitled',
        page_count: d.page_count,
        template: d.template,
        roles: (d.roles || []).map(r => ({ name: r.name, signing_order: r.signing_order })),
        created: d.created,
        owner: d.owner,
      }));

    // Also show non-template documents (so we can see what's available)
    const nonTemplates = allDocs
      .filter(d => d.template !== true)
      .map(d => ({
        id: d.id,
        name: d.document_name || d.name || 'Untitled',
        page_count: d.page_count,
        template: d.template,
        owner: d.owner,
      }));

    res.json({
      account_email: userInfo?.email || null,
      account_name: userInfo?.full_name || userInfo?.first_name || null,
      api_base: apiBase,
      total_documents: allDocs.length,
      template_count: templates.length,
      templates,
      non_template_documents: nonTemplates.slice(0, 20), // first 20 for visibility
      non_template_count: nonTemplates.length,
    });
  } catch (e) {
    res.status(500).json({ error: e.message, code: e.code || null });
  }
});

// GET /signnow/template-search — exhaustive template discovery.
// Probes ALL possible SignNow endpoints that might list templates, returns
// full response bodies (truncated per field for safety), and shows which
// endpoints exist vs 404. This finds templates that /user/documents misses.
app.get('/signnow/template-search', requireProxySecret, async (req, res) => {
  try {
    const signnowClient = require('./lib/signnowClient');
    const token = await signnowClient.getAccessToken();
    const apiBase = await signnowClient.getEffectiveApiBase();
    const headers = signnowClient.authHeaders(token);

    const results = {
      api_base: apiBase,
      token_type: process.env.SIGNNOW_API_KEY ? 'api_key' : 'password_grant',
      endpoints: {},
    };

    // 1. GET /user — full user profile (workspace/team info)
    try {
      const r = await fetch(`${apiBase}/user`, { headers, signal: AbortSignal.timeout(15000) });
      const body = await r.text().catch(() => '');
      results.endpoints.user = {
        status: r.status,
        ok: r.ok,
        body: body.substring(0, 2000),
      };
    } catch (e) { results.endpoints.user = { error: e.message }; }

    // 2. GET /user/documents — all documents (check EVERY field for template indicators)
    try {
      const r = await fetch(`${apiBase}/user/documents`, { headers, signal: AbortSignal.timeout(30000) });
      const body = await r.text().catch(() => '');
      let docs = [];
      try { const parsed = JSON.parse(body); docs = Array.isArray(parsed) ? parsed : (parsed.documents || []); } catch {}
      // Show ALL fields of each document (not just filtered) so we can see
      // what template-related fields exist: template, entity_type, is_template, etc.
      results.endpoints.user_documents = {
        status: r.status,
        ok: r.ok,
        total: docs.length,
        documents: docs.map(d => ({
          id: d.id,
          name: d.document_name || d.name,
          template: d.template,
          entity_type: d.entity_type,
          is_template: d.is_template,
          origin_document_id: d.origin_document_id,
          parent_id: d.parent_id,
          owner: d.owner,
          page_count: d.page_count,
          roles: d.roles,
          // Include ALL top-level keys so we can see what fields exist
          all_keys: Object.keys(d),
        })),
      };
    } catch (e) { results.endpoints.user_documents = { error: e.message }; }

    // 3. GET /user/templates — dedicated templates endpoint (might exist)
    try {
      const r = await fetch(`${apiBase}/user/templates`, { headers, signal: AbortSignal.timeout(15000) });
      const body = await r.text().catch(() => '');
      results.endpoints.user_templates = {
        status: r.status,
        ok: r.ok,
        body: body.substring(0, 3000),
      };
    } catch (e) { results.endpoints.user_templates = { error: e.message }; }

    // 4. GET /v2/templates — v2 templates list endpoint (might exist)
    try {
      const r = await fetch(`${apiBase}/v2/templates`, { headers, signal: AbortSignal.timeout(15000) });
      const body = await r.text().catch(() => '');
      results.endpoints.v2_templates = {
        status: r.status,
        ok: r.ok,
        body: body.substring(0, 3000),
      };
    } catch (e) { results.endpoints.v2_templates = { error: e.message }; }

    // 5. GET /folder — list folders (templates folder)
    try {
      const r = await fetch(`${apiBase}/folder`, { headers, signal: AbortSignal.timeout(15000) });
      const body = await r.text().catch(() => '');
      results.endpoints.folder = {
        status: r.status,
        ok: r.ok,
        body: body.substring(0, 3000),
      };
    } catch (e) { results.endpoints.folder = { error: e.message }; }

    // 6. GET /user/documents?template=true — query param filter (might work)
    try {
      const r = await fetch(`${apiBase}/user/documents?template=true`, { headers, signal: AbortSignal.timeout(15000) });
      const body = await r.text().catch(() => '');
      let docs = [];
      try { const parsed = JSON.parse(body); docs = Array.isArray(parsed) ? parsed : (parsed.documents || []); } catch {}
      results.endpoints.user_documents_template_filter = {
        status: r.status,
        ok: r.ok,
        total: docs.length,
        names: docs.map(d => d.document_name || d.name || 'Untitled').slice(0, 20),
      };
    } catch (e) { results.endpoints.user_documents_template_filter = { error: e.message }; }

    // 7. GET /user/documentgroup-templates — DGT endpoint (might list DGTs)
    try {
      const r = await fetch(`${apiBase}/user/documentgroup-templates`, { headers, signal: AbortSignal.timeout(15000) });
      const body = await r.text().catch(() => '');
      results.endpoints.user_dgt = {
        status: r.status,
        ok: r.ok,
        body: body.substring(0, 3000),
      };
    } catch (e) { results.endpoints.user_dgt = { error: e.message }; }

    res.json(results);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /signnow/folder-templates — diagnostic: fetch templates via the corrected
// folder-based approach (GET /folder → GET /folder/{templates_folder_id}).
// Returns the raw Templates folder contents so we can verify the 5 templates
// are correctly retrieved before trusting the production listTemplates() path.
app.get('/signnow/folder-templates', requireProxySecret, async (req, res) => {
  try {
    const signnowClient = require('./lib/signnowClient');
    const token = await signnowClient.getAccessToken();
    const apiBase = await signnowClient.getEffectiveApiBase();
    const headers = signnowClient.authHeaders(token);

    // Step 1: Get all folders
    const folderRes = await fetch(`${apiBase}/folder`, { headers, signal: AbortSignal.timeout(15000) });
    const folderData = await folderRes.json();
    const allFolders = folderData.folders || [];
    const templateFolders = allFolders.filter(f => parseInt(f.template_count || '0') > 0);

    // Step 2: For each template folder, get its full contents
    const folderDetails = [];
    for (const folder of templateFolders) {
      const contentsRes = await fetch(`${apiBase}/folder/${folder.id}?limit=100&offset=0`, { headers, signal: AbortSignal.timeout(30000) });
      const contentsData = await contentsRes.ok ? await contentsRes.json() : { error: `HTTP ${contentsRes.status}` };
      folderDetails.push({
        folder_id: folder.id,
        folder_name: folder.name,
        template_count: folder.template_count,
        shared: folder.shared,
        team_name: folder.team_name || null,
        documents: (contentsData.documents || []).map(d => ({
          id: d.id,
          name: d.document_name || d.name,
          template: d.template,
          page_count: d.page_count,
          roles: (d.roles || []).map(r => ({ name: r.name, signing_order: r.signing_order })),
          owner: d.owner,
          origin_document_id: d.origin_document_id,
          created: d.created,
        })),
        total_documents_returned: (contentsData.documents || []).length,
      });
    }

    // Step 3: Also call the corrected listTemplates() for the production-shaped result
    const productionTemplates = await signnowClient.listTemplates();

    res.json({
      account_email: 'yaron@ecconstructiongroup.com',
      api_base: apiBase,
      template_folders_found: templateFolders.length,
      folder_details: folderDetails,
      production_listTemplates_result: productionTemplates,
      production_template_count: productionTemplates.length,
    });
  } catch (e) {
    res.status(500).json({ error: e.message, code: e.code || null });
  }
});

app.post('/signnow/list-templates', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs SIGNNOW_CLIENT_ID, SIGNNOW_CLIENT_SECRET' });
});

app.post('/signnow/prepare', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs SignNow credentials' });
});

app.post('/signnow/upload', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs SignNow credentials' });
});

app.post('/signnow/check-status', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs SignNow credentials' });
});

// GET /signnow/diagnostic — check SignNow configuration WITHOUT JWT.
// Protected by X-Proxy-Secret only. Returns whether SIGNNOW_CLIENT_ID/SECRET
// are set in the Railway environment, whether the API base URL is reachable,
// and whether any credentials are stored in the database. NEVER returns
// passwords, tokens, or client secrets.
app.get('/signnow/diagnostic', requireProxySecret, async (req, res) => {
  try {
    const clientId = process.env.SIGNNOW_CLIENT_ID;
    const clientSecret = process.env.SIGNNOW_CLIENT_SECRET;
    const signnowEnv = process.env.SIGNNOW_ENVIRONMENT || 'production';

    // Derive the effective API base URL. In API Key mode, this triggers a
    // probe of both SignNow environments and returns the one that accepts
    // the key — so the diagnostic shows the ACTUAL URL being used.
    const signnowClient = require('./lib/signnowClient');
    let effectiveApiBase = signnowClient.getApiBase();
    if (process.env.SIGNNOW_API_KEY) {
      try { effectiveApiBase = await signnowClient.getEffectiveApiBase(); } catch (e) { /* keep static */ }
    }

    const result = {
      client_id_configured: !!clientId,
      client_secret_configured: !!clientSecret,
      api_base: effectiveApiBase,
      api_base_env_var: process.env.SIGNNOW_API_BASE || null,
      environment: signnowEnv,
      env_username_configured: !!(process.env.SIGNNOW_USERNAME && process.env.SIGNNOW_PASSWORD),
      api_key_configured: !!process.env.SIGNNOW_API_KEY,
      basic_auth_token_configured: !!process.env.SIGNNOW_BASIC_AUTH_TOKEN,
      environment_mismatch_warning:
        process.env.SIGNNOW_API_KEY && signnowEnv === 'production' && !process.env.SIGNNOW_API_BASE
          ? 'API Key is set but SIGNNOW_ENVIRONMENT=production (default). If the API Key is from a Development/Sandbox application, set SIGNNOW_ENVIRONMENT=sandbox to use https://api-eval.signnow.com.'
          : null,
    };

    // Check if credentials are stored in the database
    try {
      const credentialStore = require('./lib/integrationCredentialStore');
      const cred = await credentialStore.loadActiveCredential({
        provider: 'signnow',
        credentialType: 'password',
        environment: signnowEnv,
      });
      result.db_credential_exists = !!cred;
      result.db_credential_username = cred?.payload?.username || null;
      result.db_credential_status = cred?.status || null;
    } catch (e) {
      result.db_credential_error = e.message;
    }

    // SECURITY: API Key format metadata (length, first/last chars, whitespace, probe results)
    // was REMOVED — it exposed credential-adjacent information. Only boolean "configured"
    // flags remain. The auto-detection of the correct API base URL is handled internally
    // by signnowClient.getEffectiveApiBase() and surfaced as `api_base` above.

    // API Key mode takes priority — if SIGNNOW_API_KEY is set, test it directly
    // against /user (the same endpoint verifyApiKey uses). This is the actual
    // authentication method used by all API calls, so the diagnostic must reflect
    // it. Only fall back to the OAuth2 token test if API Key is not set.
    if (process.env.SIGNNOW_API_KEY) {
      try {
        const signnowClient = require('./lib/signnowClient');
        const testRes = await fetch(`${effectiveApiBase}/user`, {
          headers: signnowClient.authHeaders ? signnowClient.authHeaders(process.env.SIGNNOW_API_KEY) : {
            Authorization: `Bearer ${process.env.SIGNNOW_API_KEY}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(10000),
        });
        result.api_reachable = true;
        result.api_http_status = testRes.status;
        if (testRes.ok) {
          result.api_key_valid = true;
        } else {
          const testBody = await testRes.text().catch(() => '');
          try {
            const parsed = JSON.parse(testBody);
            result.api_error_code = parsed.error || (parsed.errors && parsed.errors[0] && parsed.errors[0].code) || null;
            result.api_error_description = (parsed.error_description || (parsed.errors && parsed.errors[0] && parsed.errors[0].message) || '').substring(0, 200);
          } catch { result.api_raw_response = testBody.substring(0, 200); }
        }
      } catch (e) {
        result.api_reachable = false;
        result.api_error = e.message;
      }
    } else if (clientId && clientSecret) {
      try {
        const creds = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
        const testRes = await fetch(`${effectiveApiBase}/oauth2/token`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${creds}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ grant_type: 'password', username: '', password: '', scope: '*' }).toString(),
          signal: AbortSignal.timeout(10000),
        });
        result.api_reachable = true;
        result.api_http_status = testRes.status;
        // We expect a 4xx (missing credentials) — that means the API is reachable
        // and the client_id/secret are being accepted at the HTTP level.
        const testBody = await testRes.text().catch(() => '');
        try {
          const parsed = JSON.parse(testBody);
          result.api_error_code = parsed.error || (parsed.errors && parsed.errors[0] && parsed.errors[0].code) || null;
          result.api_error_description = (parsed.error_description || (parsed.errors && parsed.errors[0] && parsed.errors[0].message) || '').substring(0, 200);
        } catch { result.api_raw_response = testBody.substring(0, 200); }
      } catch (e) {
        result.api_reachable = false;
        result.api_error = e.message;
      }
    } else {
      result.api_reachable = false;
      result.api_error = 'SIGNNOW_API_KEY or SIGNNOW_CLIENT_ID/SECRET not configured';
    }

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /routing/diagnostic — check Google Maps configuration WITHOUT JWT.
// Protected by X-Proxy-Secret only. Tests actual Geocoding API and Routes API
// calls to verify the GOOGLE_MAPS_API_KEY works end-to-end in production.
app.get('/routing/diagnostic', requireProxySecret, async (req, res) => {
  try {
    const gmaps = require('./lib/googleMapsClient');
    const result = {
      api_key_configured: !!process.env.GOOGLE_MAPS_API_KEY,
      service_account_configured: !!process.env.GOOGLE_SERVICE_ACCOUNT_KEY,
      is_configured: gmaps.isConfigured(),
    };

    // Test 1: Geocoding API — geocode a known address (Woodland Hills base)
    try {
      const geo = await gmaps.geocodeAddress('23622 Calabasas Rd, Woodland Hills, CA 91367');
      result.geocoding = {
        works: !!geo,
        lat: geo?.lat || null,
        lng: geo?.lng || null,
        formatted_address: geo?.formattedAddress || null,
      };
    } catch (e) {
      result.geocoding = { works: false, error: e.message };
    }

    // Test 2: Routes API — traffic-aware route from Woodland Hills to Corona
    try {
      const route = await gmaps.computeRoute(
        '23622 Calabasas Rd, Woodland Hills, CA 91367',
        '14572 Fountain Brook Ln, Corona, CA 92881',
        null
      );
      result.routing = {
        works: !!route,
        duration_seconds: route?.durationSeconds || null,
        distance_meters: route?.distanceMeters || null,
      };
    } catch (e) {
      result.routing = { works: false, error: e.message };
    }

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/signnow/download-pdf', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — needs SignNow credentials' });
});

// ── /leads/* routes ───────────────────────────────────────────────────────────
// Legacy stub (501). Lead capture is /api/public/capture (Railway Postgres) — no Base44.

app.post('/leads/submit-capture', requireProxySecret, (req, res) => {
  res.status(501).json({ success: false, error: 'Railway endpoint not implemented yet — lead capture is handled by /api/public/capture' });
});

// ── /handoff/* routes ─────────────────────────────────────────────────────────

// ── /handoff/* sync + auth routes (migrated from Base44) ─────────────────────
// Implemented in routes/handoffSync.js: sync-estimates-for-lead, sync-all,
// auth/status, auth/login, auth/verify, auth/store-token, auth/disconnect.
require('./routes/handoffSync')(app, requireProxySecret, rda, handoffClient);

// POST /handoff/import-estimate
// Called by the Handoff RPA worker. Writes directly to the Railway
// handoff_estimates table via railwayDataAccess (no Base44).
app.post('/handoff/import-estimate', requireProxySecret, async (req, res) => {
  if (!rda.isConfigured()) {
    return res.status(503).json({ success: false, error: 'DATABASE_URL not configured on Railway' });
  }

  const { source, estimateId, estimateNumber, exportData } = req.body;

  if (!estimateId && !exportData) {
    return res.status(400).json({ success: false, error: 'estimateId or exportData required' });
  }

  let parsed = {};
  try {
    parsed = exportData ? JSON.parse(exportData) : req.body;
  } catch {
    parsed = req.body;
  }

  // Normalise fields from Handoff RPA payload
  const customerName = parsed.customerName || parsed.customer_name || parsed.client_name || parsed.name || '';
  const customerPhone = parsed.phone || parsed.customerPhone || parsed.client_phone || '';
  const customerEmail = parsed.email || parsed.customerEmail || parsed.client_email || '';
  const estimateAmount = parseFloat(parsed.amount || parsed.total || parsed.estimateAmount || 0) || 0;
  const estimateStatus = parsed.status || parsed.txnStatus || 'Pending';
  const estimateDate = parsed.date || parsed.txnDate || new Date().toISOString().slice(0, 10);
  const handoffEstimateId = String(estimateId || parsed.id || '');
  const handoffEstimateNumber = String(estimateNumber || parsed.number || parsed.estimateNumber || handoffEstimateId);

  if (!customerName) {
    return res.status(400).json({ success: false, error: 'customerName is required in estimate payload' });
  }

  try {
    const payload = {
      handoff_estimate_id: handoffEstimateId,
      handoff_estimate_number: handoffEstimateNumber,
      customer_name: customerName,
      customer_phone: customerPhone,
      customer_email: customerEmail,
      estimate_amount: estimateAmount,
      estimate_status: estimateStatus,
      estimate_date: estimateDate,
      source: 'Handoff',
      sync_source: 'Handoff',
      match_status: 'unmatched',
      last_synced_at: new Date().toISOString(),
      raw_payload: JSON.stringify(parsed).slice(0, 2000),
    };

    // Check if this estimate already exists by handoff_estimate_id
    const existing = await rda.filter('HandoffEstimate', { handoff_estimate_id: handoffEstimateId });
    const existingRecord = (existing && existing[0]) || null;

    if (existingRecord) {
      await rda.update('HandoffEstimate', existingRecord.id, payload);
      console.log(`[handoff] Updated estimate ${handoffEstimateId} (${customerName})`);
      return res.json({ success: true, updated: true, id: existingRecord.id });
    } else {
      const created = await rda.create('HandoffEstimate', Object.assign({}, payload, { pdf_status: 'pending', pdf_retry_count: 0 }));
      console.log(`[handoff] Imported estimate ${handoffEstimateId} (${customerName}) → id ${created.id}`);
      return res.json({ success: true, imported: true, id: created.id });
    }
  } catch (e) {
    console.error('[handoff] import-estimate error:', e.message);
    return res.status(500).json({ success: false, error: e.message });
  }
});

// ── QB Estimate Sync (replaces Base44 scheduled syncEstimatesFromQBDirect) ────
// Fully ported from base44/functions/syncEstimatesFromQBDirect/entry.ts (sync mode).
// QB fetch uses internal qbQuery (static IP, managed tokens). CRM reads/writes use
// the Base44 REST API via ./lib/base44.js (service-role key, no Base44 credits).
// Matching engine is the verbatim port in ./lib/qbMatch.js.
// Run manually: POST /sync/qb-estimates | POST /sync/qb-estimate-pdfs (X-Proxy-Secret)
// — an Admin recovery tool, not required for normal operation.
// Auto-run: every 15 min, unconditional — the sole scheduled Estimate sync in
// production, exactly like the QB Inbound Reconciliation cron just below it.
// QB_SYNC_CRON_ENABLED previously gated this off by default, deferring to
// "the Base44 scheduler" as the real source of truth — Base44 is now fully
// retired, so that fallback no longer exists; leaving this off meant NO
// automatic Estimate sync ran at all except the webhook (also fixed — see
// lib/qbSyncTrigger.js) and the manual Re-sync button.

const SANDBOX = process.env.QB_SANDBOX === 'true';

function toDateStr(v) {
  if (!v) return undefined;
  try { return new Date(isNaN(Number(v)) ? v : Number(v)).toISOString().split('T')[0]; } catch { return undefined; }
}

// Fetch ALL QB estimates — same query as proxy GET /estimates?since=1970-01-01
// (WHERE MetaData.LastUpdatedTime > '1970-01-01...', paginated).
async function fetchAllQbEstimates() {
  const all = [];
  let pos = 1;
  const whereClause = ` WHERE MetaData.LastUpdatedTime > '1970-01-01T00:00:00Z'`;
  while (true) {
    const qr = await qbQuery(`SELECT * FROM Estimate${whereClause} STARTPOSITION ${pos} MAXRESULTS 1000`);
    const batch = qr?.QueryResponse?.Estimate || [];
    all.push(...batch);
    if (batch.length < 1000) break;
    pos += 1000;
  }
  return all;
}

async function fetchQbCustomer(customerId, cache) {
  if (cache[customerId] !== undefined) return cache[customerId];
  try {
    // Durable, cross-tick cache (lib/qbCustomerCache.js, default 24h TTL) —
    // this `cache` param is only an in-process, per-tick memo; before this
    // fix, EVERY tick re-fetched every customer from Intuit regardless,
    // since this function recreates `cache` fresh on every
    // runQbEstimateSyncInner() invocation. See that module's header for the
    // November 2026 quota-exhaustion audit finding this closes.
    const result = await require('./lib/qbCustomerCache').getOrFetchCustomer(customerId, async () => {
      const data = await qbFetch(`/customer/${customerId}?minorversion=65`);
      return data.Customer || null;
    });
    cache[customerId] = result || null;
  } catch (e) {
    // A breaker-open skip is not an ordinary per-customer failure — let it
    // propagate so the caller's loop (runQbEstimateSyncInner) stops early
    // instead of caching this as "null" and moving on to hammer the next
    // customer too, which would also be a doomed, breaker-blocked call.
    if (e.circuitOpen) throw e;
    console.warn(`[qb-sync] Failed to fetch customer ${customerId}:`, e.message);
    cache[customerId] = null;
  }
  return cache[customerId];
}

// A human-confirmed match (UnmatchedEstimatesPanel.jsx's "Save & Link") is
// authoritative. Pulled out as a one-line, independently-testable guard —
// see test/qbEstimateSyncManualMatch.test.js.
function isManuallyMatched(existing) {
  return !!existing && existing.match_method === 'manual';
}

// Re-entrancy guard (see runQbEstimateSync's QB_SYNC_LOCK_NAMESPACE advisory
// lock below). Without this, a run that happens to take longer than the
// 15-minute cron interval (or overlaps with a manually-triggered
// /sync/qb-estimates job, or a second Railway replica/process) could race a
// second concurrent run: both see the same QB estimate as "not yet in
// handoff_estimates" and both INSERT, creating a duplicate.

// Full estimate sync — replicate syncEstimatesFromQBDirect sync mode exactly.
async function runQbEstimateSync() {
  if (!rda.isConfigured()) throw new Error('DATABASE_URL not configured on Railway');
  // Cross-process/replica-safe (see QB_SYNC_LOCK_NAMESPACE's comment above)
  // — replaces the plain in-process `_estimateSyncRunning` boolean, which
  // never protected against two Railway replicas/processes racing the
  // same database.
  const lockResult = await tryWithAdvisoryLock(saleDb.pool, QB_SYNC_LOCK_NAMESPACE, QB_ESTIMATE_SYNC_LOCK_KEY, runQbEstimateSyncInner);
  if (lockResult.skipped) {
    console.log('[qb-sync] runQbEstimateSync already in progress (this or another process) — skipping overlapping run');
    return { ok: true, skipped: true, reason: 'already_in_progress' };
  }
  return lockResult.result;
}

async function runQbEstimateSyncInner() {
  const stats = { found: 0, fetched: 0, imported: 0, updated: 0, matched: 0, unmatched: 0, skipped: 0, unchanged: 0, manual_preserved: 0, failed: 0, stopped_early: false, errors: [] };

  // November 2026 CRM acceptance review finding: when the shared circuit
  // breaker (lib/qbRateLimitBreaker.js) is ALREADY open before this tick's
  // very first QuickBooks call, fetchAllQbEstimates() throws a circuitOpen
  // error — previously uncaught here, so it propagated straight out of this
  // function and skipped the cursor-save block below entirely. That meant
  // `sync_cursors.quickbooks_estimates.last_attempted_at` never advanced
  // during a sustained breaker-open outage, which in turn made
  // lib/monitoring/healthProbes.js#checkQbSyncScheduler falsely report "the
  // scheduler may not be executing" — a SECOND, misleading alarm for the
  // exact same already-correctly-reported quota/rate-limit condition
  // checkQbHealth already surfaces. The per-item loop below already handles
  // a breaker that opens MID-loop the same way; this covers it being open
  // from the very first call.
  let qbEstimates = [];
  try {
    qbEstimates = await fetchAllQbEstimates();
  } catch (e) {
    if (!e.circuitOpen) throw e;
    console.warn('[qb-sync] circuit breaker OPEN before fetching estimates — recording a stopped-early attempt instead of skipping the cursor save');
    stats.stopped_early = true;
  }
  stats.found = qbEstimates.length;
  stats.fetched = qbEstimates.length;
  console.log(`[qb-sync] Estimates fetched: ${stats.found}`);

  // Only `leads` is bulk-preloaded — the matching engine (qbMatch.js) is a
  // pure in-memory fuzzy matcher (phone/email/name heuristics) that genuinely
  // needs the full candidate set to run its priority chain against; it isn't
  // a single indexed lookup. 50000 is comfortably above any realistic lead
  // count for a single-company installation (see CLAUDE.md's "Multi-company
  // direction" — one deployment per company, never shared-DB multi-tenancy),
  // but still a hard cap, so a growth warning is logged well before it could
  // ever start silently dropping older leads from matching again.
  const leads = await rda.list('Lead', '-created_date', 50000, 0);
  if (leads.length > 40000) {
    console.warn(`[qb-sync] leads table has grown to ${leads.length} rows — approaching the 50000 in-memory matching cap. Raise it or move qbMatch to indexed per-estimate queries before it silently starts excluding older leads.`);
  }
  console.log(`[qb-sync] Loaded ${leads.length} leads`);

  const customerCache = {};

  // October 2026 production incident, round 2: this loop (one QB customer
  // fetch per estimate needing a NEW customerId, via fetchQbCustomer's own
  // per-customerId cache) had ZERO pacing at all — unlike
  // lib/qbInboundSync.js's 200ms inter-customer pacing — and ran on the
  // IDENTICAL 15-minute schedule as that reconciliation cron, compounding
  // the exact same sustained-429 condition. A light pace between estimates
  // (never after the last one) reduces how often the shared circuit
  // breaker's retry budget needs to be spent; the breaker itself (checked
  // via fetchQbCustomer rethrowing a circuitOpen error) is what actually
  // stops the loop once a sustained limit is detected.
  const ESTIMATE_SYNC_PACING_MS = 150;
  for (let idx = 0; idx < qbEstimates.length; idx++) {
    const qbEst = qbEstimates[idx];
    try {
      const qbId = qbEst.Id;
      const qbNumber = qbEst.DocNumber;
      const totalAmt = qbEst.TotalAmt || 0;
      const status = qbEst.TxnStatus || qbEst.EmailStatus || 'Draft';
      const qbAppUrl = `${SANDBOX ? 'https://sandbox.qbo.intuit.com' : 'https://app.qbo.intuit.com'}/app/estimate?txnId=${qbId}`;

      const customerId = qbEst.CustomerRef?.value;
      const customerRefName = qbEst.CustomerRef?.name || '(Unknown)';

      const fullCustomer = (await fetchQbCustomer(customerId, customerCache)) || {};
      const qbCustomer = {
        ...fullCustomer,
        DisplayName: fullCustomer.DisplayName || customerRefName,
        name: customerRefName,
      };

      // Dedup via a direct, indexed per-estimate query (idx_handoff_estimates_qb_id)
      // instead of an in-memory bulk-loaded list — correct at ANY table size,
      // never dependent on a row-count cap. A pre-existing duplicate (more
      // than one row for the same qb_estimate_id, from before this fix) is
      // surfaced via a warning and the most recently created row is used,
      // rather than silently picking one — fixing the duplicate itself is a
      // separate, deliberate remediation decision, not a side effect of this
      // sync tick.
      const existingRows = await rda.filter('HandoffEstimate', { qb_estimate_id: qbId });
      if (existingRows.length > 1) {
        console.warn(`[qb-sync] ${existingRows.length} handoff_estimates rows already share qb_estimate_id=${qbId} — pre-existing duplicate, not created by this tick. Using the most recent.`);
      }
      const existing = existingRows.length
        ? existingRows.slice().sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0]
        : null;

      // December 2026 "Fully Automatic Estimate and Change Order Follow-Up"
      // business directive — the new, approved automatic-enrollment trigger
      // is a qualifying NEW or SUBSTANTIVELY REVISED proposal, detected via
      // a content fingerprint (amount + line items + customer memo), never
      // raw QuickBooks sync/modification timestamps alone. Zero new
      // QuickBooks API calls — every field this needs is already present on
      // `qbEst` from the `SELECT * FROM Estimate` this sync already issues.
      const revisionEvidence = estimateRevisionDetection.extractRevisionEvidence(qbEst);

      // December 2026 "4 estimates missing a content-revision baseline"
      // production finding: the dedup logic above only ever updates the
      // single most-recently-created row for a given qb_estimate_id — any
      // OTHER pre-existing duplicate row for that same id (see the warning
      // above; CLAUDE.md's own "15 duplicate qb_estimate_id" finding) is
      // never otherwise touched by this loop, so a duplicate that predates
      // the content-fingerprint feature stayed permanently stuck at
      // proposal_fingerprint NULL even after every non-duplicate row's own
      // baseline resolved itself within one 15-minute sync cycle. Every
      // row sharing this qb_estimate_id describes the exact same live
      // QuickBooks estimate fetched this tick, so the SAME fingerprint is
      // objectively correct for all of them — this establishes ONLY that
      // baseline on any sibling still missing one, never touching
      // lead_id/match_status/estimate_status/amount (those stay exactly as
      // the primary row's own sync, or a human, already set them). Never
      // deletes, merges, or reassigns a duplicate — per CLAUDE.md's own
      // "document the issue, do not clean up" guidance for this dataset.
      for (const dup of existingRows) {
        if (dup.id !== existing.id && dup.proposal_fingerprint == null) {
          await rda.update('HandoffEstimate', dup.id, {
            proposal_fingerprint: revisionEvidence.fingerprint,
            proposal_fingerprint_computed_at: new Date().toISOString(),
          }).catch((e) => console.warn(`[qb-sync] duplicate-row baseline backfill failed for ${dup.id}:`, e.message));
        }
      }

      const sharedBase = {
        qb_estimate_id: qbId,
        qb_estimate_number: qbNumber,
        customer_name: customerRefName,
        customer_email: fullCustomer.PrimaryEmailAddr?.Address || '',
        customer_phone: fullCustomer.PrimaryPhone?.FreeFormNumber || '',
        estimate_amount: totalAmt,
        estimate_status: status,
        estimate_date: qbEst.TxnDate,
        last_synced_at: new Date().toISOString(),
        sync_source: 'QuickBooks',
        qb_app_url: qbAppUrl,
        // Retained for the (now-superseded, never-deleted) EmailStatus-based
        // scan — lib/estimateFollowupEngine.js#runAutoEnrollmentScan — and
        // for display. Never used to derive/overwrite estimate_status above
        // — see lib/estimateSentDetection.js's header for the pre-existing,
        // deliberately-untouched EmailStatus/TxnStatus conflation this
        // module does NOT fix.
        qb_email_status: qbEst.EmailStatus || null,
        qb_email_delivery_time: qbEst.DeliveryInfo?.DeliveryTime || null,
        // The NEW trigger's own raw evidence — qb_sync_token/
        // qb_last_updated_time are corroborating/diagnostic only, never the
        // sole signal; proposal_fingerprint is the actual, reliable
        // substantive-revision signal (lib/estimateRevisionDetection.js).
        qb_sync_token: revisionEvidence.qbSyncToken,
        qb_last_updated_time: revisionEvidence.qbLastUpdatedTime,
        proposal_fingerprint: revisionEvidence.fingerprint,
        proposal_fingerprint_computed_at: new Date().toISOString(),
      };

      // A genuine content-fingerprint change ALWAYS forces this row to be
      // written, regardless of what QuickBooks' own LastUpdatedTime says —
      // the explicit requirement is to never rely on a raw timestamp alone
      // to decide "is this new/changed." A row with no existing counterpart
      // is, by definition, newer.
      const qbUpdatedAt = qbEst.MetaData?.LastUpdatedTime;
      const fingerprintChanged = !existing || existing.proposal_fingerprint !== revisionEvidence.fingerprint;
      const isNewer = fingerprintChanged || !existing?.last_synced_at || !qbUpdatedAt || new Date(qbUpdatedAt) > new Date(existing.last_synced_at);
      // Fires the new, approved automatic-enrollment trigger (lib/
      // estimateFollowupEngine.js#recordRevisionIfQualifying) for a
      // qualifying new/revised proposal, once the final lead_id and
      // handoff_estimates row id for THIS estimate are known. Internally a
      // complete no-op when the fingerprint is unchanged, when there is no
      // leadId yet (unmatched), or on its own write failure — the sync loop
      // itself must never fail or be slowed by this.
      const recordRevision = async (leadId, handoffEstimateId) => {
        try {
          await require('./lib/estimateFollowupEngine').recordRevisionIfQualifying({
            leadId,
            handoffEstimateId,
            qbEstimateId: qbId,
            qbEstimateNumber: qbNumber,
            isNewRow: !existing,
            previousFingerprint: existing ? existing.proposal_fingerprint : null,
            newFingerprint: revisionEvidence.fingerprint,
            previousAmount: existing ? existing.estimate_amount : null,
            newAmount: totalAmt,
            qbSyncToken: revisionEvidence.qbSyncToken,
          });
        } catch (e) {
          console.warn(`[qb-sync] recordRevisionIfQualifying failed for estimate ${qbId} (non-blocking):`, e.message);
        }
      };

      // A human already confirmed this estimate's lead via
      // UnmatchedEstimatesPanel.jsx ("Save & Link") — never let automatic
      // re-matching on a later QB-side update (Handoff changing the amount/
      // status) silently move it to a different lead or relabel it back to
      // 'qb_direct'. Only the non-matching business fields (amount/status/
      // date/etc.) are refreshed; lead_id/match_status/match_method are left
      // exactly as the human set them. A manually-matched lead's estimate
      // can still qualify for automatic follow-up on a genuine revision —
      // the human-confirmed LEAD doesn't change, only whether THIS content
      // is new/changed.
      if (isManuallyMatched(existing)) {
        if (!isNewer) {
          stats.unchanged++;
        } else {
          await rda.update('HandoffEstimate', existing.id, { ...sharedBase });
          stats.manual_preserved++;
        }
        await recordRevision(existing.lead_id, existing.id);
        continue;
      }

      const matchedLead = qbMatch.findMatchingLead(qbCustomer, leads);

      if (matchedLead) {
        stats.matched++;
        const matchedFields = { ...sharedBase, lead_id: matchedLead.id, match_status: 'matched', match_method: 'qb_direct' };
        let handoffEstimateIdForRevision = existing ? existing.id : null;

        if (existing) {
          if (!isNewer) {
            stats.unchanged++;
          } else {
            const pdfReset = existing.pdf_status === 'failed' ? { pdf_status: 'pending', pdf_retry_count: 0 } : {};
            await rda.update('HandoffEstimate', existing.id, { ...matchedFields, ...pdfReset });
            stats.updated++;
          }
        } else {
          const createdRow = await rda.create('HandoffEstimate', { ...matchedFields, pdf_status: 'pending', pdf_retry_count: 0, source: 'QB Direct Sync' });
          handoffEstimateIdForRevision = createdRow ? createdRow.id : null;
          stats.imported++;
          leads.push(matchedLead);
          const amtStr = totalAmt > 0 ? ` — $${Number(totalAmt).toLocaleString('en-US', { minimumFractionDigits: 0 })}` : '';
          // activities has no 'timestamp' column (only created_at, which
          // already defaults to NOW()) — this silently failed on every QB
          // estimate sync, same root cause as lib/crmRepository.js's
          // REMINDER_SENT activity bug fixed in the DB/schema writer audit.
          await rda.create('Activity', {
            lead_id: matchedLead.id,
            type: 'note',
            content: `📋 QB estimate #${qbNumber}${amtStr} synced automatically. Status: ${status}.`,
            author: 'QB Direct Sync',
            source: 'manual',
          }).catch(() => {});
          if (matchedLead.handoff_estimate_status === 'awaiting_qb') {
            await rda.update('Lead', matchedLead.id, { handoff_estimate_status: 'synced' })
              .catch((e) => console.warn('[qb-sync] failed to flip handoff_estimate_status for lead ' + matchedLead.id + ':', e.message));
          }
        }

        // November 2026 P0 outage follow-up: this block previously also
        // backfilled an "appointment_date" field here — `leads` has NO such
        // column (that concept lives on `appointments`, or on
        // `reminder_leads` as a
        // projection lib/reminderProjection.js#syncLeadToReminders
        // maintains independently; see CLAUDE.md's "Appointment vs
        // Follow-Up" rule — this ad-hoc write must never compete with that
        // projection). Every attempt failed with "column \"appointment_date\"
        // of relation \"leads\" does not exist" and was silently swallowed
        // by the .catch(() => {}) below, for every matched/newly-imported
        // QB estimate, always. Removed — follow_up_date (a real leads
        // column) is unaffected and unchanged.
        const leadUpdate = {};
        if (qbEst.TxnDate && !matchedLead.follow_up_date) leadUpdate.follow_up_date = toDateStr(qbEst.TxnDate);
        if (Object.keys(leadUpdate).length > 0) {
          await rda.update('Lead', matchedLead.id, leadUpdate).catch(() => {});
        }

        await recordRevision(matchedLead.id, handoffEstimateIdForRevision);

      } else {
        stats.unmatched++;
        let handoffEstimateIdForRevision = existing ? existing.id : null;
        if (existing) {
          if (!isNewer) {
            stats.unchanged++;
          } else {
            await rda.update('HandoffEstimate', existing.id, { ...sharedBase, match_status: 'unmatched', match_method: 'none' });
            stats.updated++;
          }
        } else {
          const createdRow = await rda.create('HandoffEstimate', { ...sharedBase, match_status: 'unmatched', match_method: 'none', pdf_status: 'pending', pdf_retry_count: 0, source: 'QB Direct Sync - Unmatched' });
          handoffEstimateIdForRevision = createdRow ? createdRow.id : null;
          stats.imported++;
        }
        // No matched lead yet — recordRevision no-ops on a null leadId
        // (existing.lead_id, for an already-unmatched row, is always null).
        await recordRevision(existing ? existing.lead_id : null, handoffEstimateIdForRevision);
      }

    } catch (e) {
      if (e.circuitOpen) {
        // The shared rate-limit breaker (lib/qbRateLimitBreaker.js) has
        // opened — every remaining estimate needing a new customer fetch
        // would also be a synthetic, no-network skip. Stop the tick here;
        // the next tick (or the breaker's own half-open trial) resumes.
        console.warn(`[qb-sync] circuit breaker OPEN — stopping estimate sync early at ${idx + 1}/${qbEstimates.length}`);
        stats.stopped_early = true;
        break;
      }
      console.error(`[qb-sync] Error on estimate ${qbEst.DocNumber}:`, e.message);
      stats.errors.push(`${qbEst.DocNumber}: ${e.message}`);
    }
    if (idx < qbEstimates.length - 1) await sleep(ESTIMATE_SYNC_PACING_MS);
  }

  // Save cursor (mirrors saveCursor('quickbooks_estimates', ...)). stats.failed
  // was previously declared but never actually incremented anywhere in this
  // loop (every per-item failure only ever pushed to stats.errors) — fixed
  // here so the persisted summary's failure count is real, not permanently 0.
  stats.failed = stats.errors.length;
  try {
    const { classifySyncOutcome, isSuccessfulOutcome } = require('./lib/syncOutcome');
    const succeeded = stats.imported + stats.updated + stats.skipped + stats.unchanged + stats.manual_preserved;
    const outcome = classifySyncOutcome({ attempted: stats.fetched, succeeded, failed: stats.failed, stoppedEarly: stats.stopped_early });
    const nowIso = new Date().toISOString();
    const rows = await rda.filter('SyncCursor', { integration: 'quickbooks_estimates' });
    const summary = {
      fetched: stats.fetched, imported: stats.imported, updated: stats.updated, skipped: stats.skipped,
      unchanged: stats.unchanged, manual_preserved: stats.manual_preserved, failed: stats.failed,
      stopped_early: stats.stopped_early, outcome,
      last_error: stats.errors.length ? stats.errors[stats.errors.length - 1] : null,
    };
    // last_successful_sync_at only advances on a clean, uninterrupted run —
    // a partial/blocked/all-failed tick still records last_attempted_at so
    // the Integrations page can show "last attempt" separately from "last
    // success" instead of conflating the two (October 2026 reliability pass).
    const fields = { last_attempted_at: nowIso, last_sync_summary: summary };
    if (isSuccessfulOutcome(outcome)) fields.last_successful_sync_at = nowIso;
    if (rows[0]) await rda.update('SyncCursor', rows[0].id, fields);
    else await rda.create('SyncCursor', { integration: 'quickbooks_estimates', ...fields });
  } catch (e) {
    console.warn('[qb-sync] cursor save failed:', e.message);
  }

  console.log(`[qb-sync] done — fetched ${stats.fetched} matched ${stats.matched} imported ${stats.imported} updated ${stats.updated} unchanged ${stats.unchanged} unmatched ${stats.unmatched} errors ${stats.errors.length}`);
  return { ok: true, stats };
}

// Async job wrapper — runs runQbEstimateSync in the background, updates job
// status in PostgreSQL. The /sync/qb-estimates endpoint creates a job record,
// starts this function (non-awaited), and returns 202 immediately. The frontend
// polls /sync/qb-estimates/status/:jobId for progress.
// Idempotency: runQbEstimateSync uses qb_estimate_id to prevent duplicate
// HandoffEstimate records. Activity notes are only created for NEW estimates
// (existing check prevents duplicates on retry).
async function runQbEstimateSyncJob(jobId, forceFull) {
  try {
    await saleDb.query('UPDATE qb_sync_jobs SET status = $1, started_at = NOW() WHERE id = $2', ['running', jobId]);
    const result = await runQbEstimateSync(forceFull);
    await saleDb.query('UPDATE qb_sync_jobs SET status = $1, progress = $2, completed_at = NOW() WHERE id = $3',
      ['completed', JSON.stringify(result.stats || {}), jobId]);
    return result;
  } catch (e) {
    await saleDb.query('UPDATE qb_sync_jobs SET status = $1, error = $2, completed_at = NOW() WHERE id = $3',
      ['failed', e.message, jobId]);
    throw e;
  }
}

// Fetches every non-ready estimate's PDF from QuickBooks and persists it to
// this installation's R2/S3 document storage via lib/estimatePdfSync.js —
// replacing the old "proxy link" design (December 2026 "stuck Saving
// PDF..." investigation: that design never actually stored the PDF
// anywhere, re-fetched from QuickBooks on every single view through an
// unauthenticated-by-lead route, and is why a card could show
// "Saving PDF…" forever once a tick stopped early for any reason). Runs
// automatically on the same 15-minute QB Estimate Sync cron tick as
// runQbEstimateSync, and can also be triggered on demand via
// POST /sync/qb-estimate-pdfs — this is also the idempotent backfill for
// existing estimates: it re-scans every non-ready row (capped at 5 retry
// attempts) on every single tick, so nothing needs a separate one-off
// migration script.
async function runQbEstimatePdfSync() {
  if (!rda.isConfigured()) throw new Error('DATABASE_URL not configured on Railway');

  const all = await rda.list('HandoffEstimate', '-created_date', 500, 0);
  // December 2026 fix: a row can be stuck at pdf_status='ready' with no
  // pdf_storage_key — the OLD, pre-R2-storage code path set pdf_status
  // to 'ready' without ever actually persisting the PDF (see
  // db/migrations/2026-94-handoff-estimates-pdf-storage-key.sql's own
  // header). This filter previously excluded any 'ready' row outright,
  // so those legacy rows were never retried and stayed permanently
  // broken (a green "ready" badge whose View PDF 409s pdf_not_ready
  // forever). Re-including them here is what actually self-heals them —
  // genuinely-ready rows have pdf_storage_key set and are correctly
  // excluded, so this adds no repeat work once a row is really fixed.
  //
  // Second December 2026 follow-up ("regenerate all existing estimate
  // PDFs using the new branded template... automatically... using the
  // existing rate-limited process"): a row that is genuinely 'ready' with
  // a real pdf_storage_key but was stored by the OLD, pre-branding code
  // path (raw QuickBooks PDF verbatim) has no pdf_rendering_version at
  // all — also re-included here, so the SAME paced/circuit-breaker-
  // protected/retry-capped loop that already handles the storage-key gap
  // above also performs the one-time branded-template backfill, with no
  // separate script and no manual "Retry PDF" click required. A row
  // already rendered at the current BRANDED_PDF_VERSION is excluded, so
  // this never re-processes an estimate twice for the same template
  // version, and never loops once every eligible row has been upgraded.
  const needsPdf = all.filter(e => e.qb_estimate_id && (
    e.pdf_status !== 'ready' ||
    !e.pdf_storage_key ||
    (e.pdf_rendering_version || 0) < brandedEstimatePdf.BRANDED_PDF_VERSION
  ) && (e.pdf_retry_count || 0) < 5);
  const backfillCount = needsPdf.filter(e => e.pdf_status === 'ready' && e.pdf_storage_key && (e.pdf_rendering_version || 0) < brandedEstimatePdf.BRANDED_PDF_VERSION).length;
  console.log(`[qb-pdf] ${needsPdf.length} estimates need PDF fetch (${backfillCount} are branded-template backfill of already-ready rows)`);

  const results = { success: 0, failed: 0, skipped: 0, stopped_early: false };
  // Same pacing rationale as runQbEstimateSyncInner above — never hammer
  // QuickBooks' API in a tight loop on the same 15-minute schedule.
  const PDF_SYNC_PACING_MS = 150;

  for (let idx = 0; idx < needsPdf.length; idx++) {
    const estimate = needsPdf[idx];
    const qbNumber = estimate.qb_estimate_number;
    const outcome = await estimatePdfSync.fetchAndStoreEstimatePdf({
      estimateRow: estimate,
      qbApiRequest: qbTokens.qbApiRequest,
      qbApiBase: QB_API_BASE,
      qbEnvironment: QB_ENVIRONMENT,
    });
    if (outcome.skipped && outcome.reason === 'circuit_open') {
      console.warn(`[qb-pdf] circuit breaker OPEN — stopping PDF sync early at ${idx + 1}/${needsPdf.length}`);
      results.stopped_early = true;
      results.skipped++;
      break;
    }
    if (outcome.ok) {
      results.success++;
    } else {
      console.warn(`[qb-pdf] PDF fetch failed for ${qbNumber}: ${outcome.reason}`);
      results.failed++;
    }
    if (idx < needsPdf.length - 1) await sleep(PDF_SYNC_PACING_MS);
  }

  console.log(`[qb-pdf] done — success ${results.success} failed ${results.failed}`);
  return { ok: true, results, processed: needsPdf.length };
}

// Manual triggers (guarded by X-Proxy-Secret, same as all /qb/* routes)
// POST /sync/qb-estimates — async job pattern (prevents frontend timeout).
// Creates a job record, starts the sync in the background (non-awaited), and
// returns 202 immediately with the job_id. The frontend polls
// GET /sync/qb-estimates/status/:jobId for progress.
// Idempotency: runQbEstimateSync uses qb_estimate_id to prevent duplicate
// HandoffEstimate records. Retry is safe — already-imported estimates are
// found as "existing" and updated (not duplicated).
app.post('/sync/qb-estimates', requireProxySecret, async (req, res) => {
  try {
    const { force_full, triggered_by } = req.body || {};
    // Create a job record in PostgreSQL
    const { rows } = await saleDb.query(
      `INSERT INTO qb_sync_jobs (job_type, status, triggered_by, force_full) VALUES ('estimate_sync', 'pending', $1, $2) RETURNING id`,
      [triggered_by || 'manual', force_full || false]
    );
    const jobId = rows[0].id;
    // Start the sync in the background (non-awaited — does not block the response)
    runQbEstimateSyncJob(jobId, force_full).catch(e => {
      console.error('[qb-sync] background job error:', e.message);
    });
    // Return immediately with 202 Accepted
    return res.status(202).json({ ok: true, job_id: jobId, status: 'pending', message: 'Sync started in background.' });
  } catch (e) {
    if (e.reconnectRequired) return handleQBError(e, res);
    console.error('[qb-sync] job creation error:', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /sync/qb-estimates/status/:jobId — poll async sync job status
app.get('/sync/qb-estimates/status/:jobId', requireProxySecret, async (req, res) => {
  try {
    const { jobId } = req.params;
    const { rows } = await saleDb.query('SELECT * FROM qb_sync_jobs WHERE id = $1', [jobId]);
    if (!rows[0]) return res.status(404).json({ ok: false, error: 'Job not found' });
    return res.json({ ok: true, job: rows[0] });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/sync/qb-estimate-pdfs', requireProxySecret, async (req, res) => {
  try {
    const result = await runQbEstimatePdfSync();
    return res.json(result);
  } catch (e) {
    if (e.reconnectRequired) return handleQBError(e, res);
    console.error('[qb-pdf] fatal:', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`[proxy] QuickBooks Proxy running on port ${PORT}`);
  console.log(`[proxy] Environment: ${QB_ENVIRONMENT}`);
  console.log(`[proxy] API Base: ${QB_API_BASE}`);

  // December 2026: one-time, safe boot log of the Google service account's
  // own non-secret identity fields (client_email/client_id — NEVER
  // private_key) — mirrors the pre-existing QB realm_id log line above.
  // Exists so a Workspace admin can be told the EXACT Domain-Wide
  // Delegation Client ID to edit (for the Sheets-export drive.file scope
  // fix) without needing GCP/Railway console access of their own; the SAME
  // identity is also now surfaced in System Health (see
  // lib/systemHealthChecks.js#checkGoogleSheetsExport).
  if (process.env.GOOGLE_SERVICE_ACCOUNT_KEY) {
    try {
      const sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_KEY);
      console.log(`[proxy] Google service account (Calendar/Contacts/Sheets DWD): client_email=${sa.client_email || 'unknown'} client_id=${sa.client_id || 'unknown'}`);
    } catch (_e) {
      console.log('[proxy] Google service account configured but GOOGLE_SERVICE_ACCOUNT_KEY is not valid JSON');
    }
  }

  // Load QB tokens from PostgreSQL on startup (with one-time filesystem migration).
  // This is async and non-blocking — the server is already listening. The first
  // QB API request will await loadTokensFromStore() if tokens aren't loaded yet.
  try {
    await migrateFilesystemTokensIfNeeded();
    await loadTokensFromStore();
  } catch (e) {
    console.error('[proxy] Startup token load failed:', e.message);
  }

  // December 2026: one-time, idempotent boot seed of the approved holiday
  // campaign (template + draft campaign row) — see
  // lib/seedHolidayCampaignDraft.js for the shared logic and why this runs
  // here rather than only via its manual CLI script: no production
  // database credential is available outside this deploy pipeline to run
  // that script by hand. Safe to run on every boot — it only creates the
  // template/campaign once and refreshes their content in place while
  // still draft/scheduled; it never sends, approves, or schedules
  // anything, and a failure here never blocks the server from starting.
  try {
    await require('./lib/seedHolidayCampaignDraft').ensureHolidayCampaignSeeded();
  } catch (e) {
    console.error('[proxy] Holiday campaign seed failed (non-blocking):', e.message);
  }

  // December 2026: one-time, idempotent boot repair for leads whose
  // Meeting Follow-Up went stale relative to a rescheduled Appointment
  // before the live reverse-sync fix existed (Saleem Sheriff's own lead
  // still showed the mismatch warning weeks after that fix shipped,
  // because scripts/auditFollowUpAppointmentDrift.js was built and tested
  // but never actually run against production — see
  // lib/followUpAppointmentDriftRepair.js for why this runs here). Only
  // ever touches CONFIRMED_STALE records (objective reschedule-history
  // evidence); AMBIGUOUS ones are only logged for human review, never
  // guessed at. Safe to run on every boot — an already-repaired lead
  // simply stops matching the candidate query.
  try {
    await require('./lib/followUpAppointmentDriftRepair').runRepair({
      apply: true,
      log: (msg) => console.log(`[proxy] ${msg}`),
    });
  } catch (e) {
    console.error('[proxy] Follow-up/appointment drift repair failed (non-blocking):', e.message);
  }

  // ── QB Estimate Sync Cron ─────────────────────────────────────────────────
  // On by default (every 15 min: estimates sync + PDF fetch) — the sole
  // scheduled Estimate sync in production, same as the unconditional QB
  // Inbound Reconciliation cron just below it. Set QB_SYNC_CRON_ENABLED=false
  // to explicitly opt out (e.g. a sandbox/staging environment that shouldn't
  // write estimates); any other value (including unset) leaves it running.
  let cronLib = null;
  try { cronLib = require('node-cron'); } catch (e) {
    console.warn('[proxy] node-cron not installed — QB sync cron disabled (npm install will add it)');
  }
  if (cronLib) {
    if (!require('./lib/qbSyncCronConfig').isEstimateSyncCronEnabled()) {
      console.log('[proxy] QB sync cron explicitly disabled (QB_SYNC_CRON_ENABLED=false)');
    } else {
      cronLib.schedule('*/15 * * * *', async () => {
        const t = new Date().toISOString();
        if (!(await require('./lib/companyConfig').isModuleEnabled('quickbooks'))) {
          console.log(`[qb-cron] tick ${t} — skipped, quickbooks module disabled for this installation`);
          return;
        }
        console.log(`[qb-cron] tick ${t}`);
        try {
          const r = await runQbEstimateSync();
          console.log(`[qb-cron] sync ok — matched ${r.stats?.matched} imported ${r.stats?.imported} updated ${r.stats?.updated}`);
        } catch (e) {
          console.error('[qb-cron] sync failed:', e.message);
        }
        try {
          await runQbEstimatePdfSync();
        } catch (e) {
          console.error('[qb-cron] pdf sync failed:', e.message);
        }
      });
      console.log('[proxy] QB sync cron scheduled every 15 minutes');
    }
  }

  // ── QB Inbound Reconciliation: incremental (frequent) + full (daily) ─────
  // November 2026 "QB API consumption root-cause investigation": official
  // Intuit Developer Portal data confirmed the PER-CUSTOMER, non-incremental
  // full-refetch loop this cron used to call on every tick was 80%+ of ALL
  // QuickBooks API consumption. Two independent crons now exist:
  //   1. INCREMENTAL (frequent, cheap) — lib/qbInboundSync.js
  //      #syncInvoicesPaymentsIncremental, a company-wide Change-Data-Capture
  //      call covering every mapped customer's changes in 1-2 requests,
  //      instead of 2 requests PER customer. This is the one that runs on
  //      QB_INBOUND_RECONCILE_INTERVAL_MINUTES (default lowered back to 15 —
  //      see lib/qbSyncCronConfig.js's header for why that's now safe) and
  //      writes its own 'quickbooks_inbound_reconcile' cursor internally, so
  //      this tick only logs the result, same as before.
  //   2. FULL (once/day safety net) — the ORIGINAL, unchanged per-customer
  //      lib/qbInboundSync.js#syncAllMappedCustomers, now run far less often
  //      (QB_FULL_RECONCILE_INTERVAL_HOURS, default 24) since the frequent
  //      path no longer needs its expensive shape. Catches anything CDC's
  //      narrower scope could miss (a genuine hard delete, cursor-bridging
  //      drift) — never removed, per the explicit instruction not to
  //      blindly drop full reconciliation's own completeness guarantee.
  //      Writes a SEPARATE 'quickbooks_full_reconcile' cursor so the two
  //      cadences are monitored independently.
  const qbSyncCronConfig = require('./lib/qbSyncCronConfig');
  const incrementalReconcileCron = qbSyncCronConfig.inboundReconcileCronExpression();
  const fullReconcileCron = qbSyncCronConfig.fullReconcileCronExpression();
  if (cronLib) {
    cronLib.schedule(incrementalReconcileCron, async () => {
      const t = new Date().toISOString();
      console.log('[qb-inbound-cron] tick ' + t);
      try {
        const workerSecret = process.env.WORKER_SECRET;
        const port = process.env.PORT || 3000;
        const response = await fetch('http://localhost:' + port + '/api/v1/cron/qb-inbound-reconcile-incremental', {
          method: 'POST',
          headers: { 'x-worker-secret': workerSecret, 'Content-Type': 'application/json' },
          // A company-wide CDC call (1-2 requests) is far cheaper and
          // faster than the old per-customer loop ever was — 60s is
          // comfortably generous even under a bounded-retry 429/5xx
          // backoff, and still well under the tick spacing.
          signal: AbortSignal.timeout(60000),
        });
        const result = await response.json();
        if (result && result.skipped) {
          console.log('[qb-inbound-cron] skipped — ' + result.reason);
        } else if (result && result.error) {
          console.error('[qb-inbound-cron] incremental sync failed: ' + result.error + (result.circuit_open ? ' (circuit breaker open)' : ''));
        } else {
          // lib/qbInboundSync.js#syncInvoicesPaymentsIncremental already
          // persists its own 'quickbooks_inbound_reconcile' cursor
          // internally (it must — the CDC watermark IS the cursor, tightly
          // coupled to what was actually processed) — this tick only logs.
          console.log('[qb-inbound-cron] incremental reconcile ok — mode=' + (result?.mode || '?') +
            ' invoices_upserted=' + (result?.invoices_upserted ?? '?') + ' payments_upserted=' + (result?.payments_upserted ?? '?') +
            (result?.invoices_deleted || result?.payments_deleted ? ' deleted(inv/pay)=' + (result?.invoices_deleted ?? 0) + '/' + (result?.payments_deleted ?? 0) : ''));
        }
      } catch (e) {
        console.error('[qb-inbound-cron] incremental reconcile failed: ' + e.message);
      }
    });
    console.log(`[proxy] QB incremental (CDC-based) inbound reconciliation cron scheduled (${incrementalReconcileCron}, ~${qbSyncCronConfig.getInboundReconcileIntervalMinutes()} minutes)`);

    cronLib.schedule(fullReconcileCron, async () => {
      const t = new Date().toISOString();
      console.log('[qb-full-reconcile-cron] tick ' + t);
      try {
        const workerSecret = process.env.WORKER_SECRET;
        const port = process.env.PORT || 3000;
        const response = await fetch('http://localhost:' + port + '/api/v1/cron/qb-inbound-reconcile', {
          method: 'POST',
          headers: { 'x-worker-secret': workerSecret, 'Content-Type': 'application/json' },
          // Unchanged from the prior per-customer-loop timeout rationale —
          // this is the SAME full sync, just on a daily cadence now.
          signal: AbortSignal.timeout(280000),
        });
        const result = await response.json();
        if (result && result.skipped) {
          console.log('[qb-full-reconcile-cron] skipped — ' + result.reason);
        } else {
          console.log('[qb-full-reconcile-cron] reconcile ok — total=' + (result?.total ?? '?') + ' synced=' + (result?.synced ?? '?') + ' failed=' + (result?.failed ?? 0));
          if (result?.failed > 0 && result?.failureSummary) {
            console.warn('[qb-full-reconcile-cron] failure breakdown: ' + JSON.stringify(result.failureSummary));
          }
          try {
            const { classifySyncOutcome, isSuccessfulOutcome } = require('./lib/syncOutcome');
            const total = result?.total ?? 0, synced = result?.synced ?? 0, failed = result?.failed ?? 0;
            const outcome = classifySyncOutcome({ attempted: total, succeeded: synced, failed, stoppedEarly: !!result?.stopped_early });
            const nowIso = new Date().toISOString();
            const summary = { total, synced, failed, stopped_early: !!result?.stopped_early, outcome, failureSummary: result?.failureSummary || null };
            const fields = { last_attempted_at: nowIso, last_sync_summary: summary };
            if (isSuccessfulOutcome(outcome)) fields.last_successful_sync_at = nowIso;
            const rows = await rda.filter('SyncCursor', { integration: 'quickbooks_full_reconcile' });
            if (rows[0]) await rda.update('SyncCursor', rows[0].id, fields);
            else await rda.create('SyncCursor', { integration: 'quickbooks_full_reconcile', ...fields });
          } catch (cursorErr) {
            console.warn('[qb-full-reconcile-cron] cursor save failed: ' + cursorErr.message);
          }
        }
      } catch (e) {
        console.error('[qb-full-reconcile-cron] reconcile failed: ' + e.message);
      }
    });
    console.log(`[proxy] QB full per-customer reconciliation safety-net cron scheduled (${fullReconcileCron}, ~${qbSyncCronConfig.getFullReconcileIntervalHours()} hours)`);
  }

  // ── QB Proactive Connection Health Check Cron (October 2026 audit) ───────
  // Closes a real gap: detection of a revoked/expired QuickBooks grant was
  // previously purely REACTIVE (the 15-min sync crons' real calls failing,
  // or an admin manually clicking "Run Live Checks"). This adds a
  // standalone scheduled probe — WITHOUT inventing any new refresh,
  // credential, or notification mechanism: it only calls the existing
  // qbTokenManager.verifyConnection() (a read-only companyinfo GET through
  // the canonical path), which already triggers the existing
  // refresh/revocation-detection/admin-alert logic exactly as it always
  // does. See lib/qbProactiveHealthCheck.js's header for the full design
  // and test/qbTokenManagerReconnectAlert.test.js for proof the alert
  // path this relies on actually fires.
  //
  // OFF by default — explicit opt-in (QB_PROACTIVE_HEALTH_CHECK_ENABLED=true)
  // required, per this feature's own review requirement ("any monitoring
  // action that could rotate production credentials or have unexpected
  // side effects must be reviewed before enabling it"): this calls a
  // code path that CAN trigger a real token refresh (the same one the
  // existing sync crons already trigger routinely), just on an additional
  // schedule, so an operator should confirm that schedule before it runs
  // unattended in production — mirroring this codebase's established
  // safe-by-default precedent (REMINDER_DRY_RUN, the SMS activation gates).
  if (cronLib && process.env.QB_PROACTIVE_HEALTH_CHECK_ENABLED === 'true') {
    const { runProactiveHealthCheck } = require('./lib/qbProactiveHealthCheck');
    cronLib.schedule('0 * * * *', async () => {
      const t = new Date().toISOString();
      try {
        if (!(await require('./lib/companyConfig').isModuleEnabled('quickbooks'))) {
          console.log(`[qb-health-cron] tick ${t} — skipped, quickbooks module disabled for this installation`);
          return;
        }
        const outcome = await runProactiveHealthCheck({
          environment: QB_ENVIRONMENT, apiBase: QB_API_BASE, tokenStore, qbTokenManager: qbTokens,
        });
        if (!outcome.ran) {
          console.log(`[qb-health-cron] tick ${t} — skipped (${outcome.reason})`);
        } else if (outcome.result.reconnectRequired) {
          console.error(`[qb-health-cron] tick ${t} — RECONNECTION REQUIRED: ${outcome.result.error || 'unknown reason'}`);
        } else if (!outcome.result.ok) {
          console.warn(`[qb-health-cron] tick ${t} — transient failure (not revoked): ${outcome.result.error || outcome.result.status}`);
        } else {
          console.log(`[qb-health-cron] tick ${t} — OK`);
        }
      } catch (e) {
        console.error(`[qb-health-cron] tick ${t} — failed (non-fatal): ${e.message}`);
      }
    });
    console.log('[proxy] QB proactive connection health check cron scheduled hourly (QB_PROACTIVE_HEALTH_CHECK_ENABLED=true)');
  } else if (cronLib) {
    console.log('[proxy] QB proactive connection health check cron NOT scheduled — set QB_PROACTIVE_HEALTH_CHECK_ENABLED=true to enable (off by default, review first)');
  }

  // ── Email Campaigns send cron (December 2026) ───────────────────────────
  // Runs every minute — qb-proxy-server is an always-on process (unlike
  // reminderWorker.js, a one-shot Railway Cron job invoked every ~15
  // minutes), so a short interval here is cheap and keeps a confirmed
  // "Send Now" campaign draining promptly rather than waiting up to 15
  // minutes between batches. The confirm-to-send HTTP action also kicks
  // off one immediate drain itself (lib/emailCampaignEngine.js#confirmCampaign)
  // for responsiveness; this tick is what (a) promotes a 'scheduled'
  // campaign once its time arrives, (b) continues draining a large
  // campaign across many ticks, and (c) resumes one left mid-flight by a
  // server restart — the cross-process advisory lock (namespace 1006)
  // means an overlapping tick (or another replica) simply skips rather
  // than racing the same campaign.
  if (cronLib) {
    cronLib.schedule('* * * * *', async () => {
      try {
        const result = await require('./lib/emailCampaignEngine').processQueuedCampaigns();
        if (!result.skipped && (result.promoted || (result.drained && result.drained.length))) {
          console.log(`[email-campaign-cron] tick — promoted=${result.promoted} drained=${JSON.stringify(result.drained)}`);
        }
      } catch (e) {
        console.error('[email-campaign-cron] tick failed (non-fatal):', e.message);
      }
    });
    console.log('[proxy] Email Campaigns send cron scheduled every minute');
  }

  // ── Automated daily database backup (December 2026) ──────────────────────
  // Railway's native Postgres backup requires a Pro-plan upgrade; this is
  // the requested alternative built entirely on infrastructure already in
  // place (the pg driver + the existing R2 bucket). See
  // lib/databaseBackup.js's own header for the full design (data-only dump,
  // AES-256-GCM encryption, 30-day retention, restore-ordering strategy).
  // Scheduled at an off-peak, non-round-minute time to avoid any coincidence
  // with another cron's own :00/:15/:30/:45 ticks.
  if (cronLib) {
    cronLib.schedule('37 3 * * *', async () => {
      try {
        await require('./lib/databaseBackup').createBackup({ log: (msg) => console.log(msg) });
      } catch (e) {
        console.error('[db-backup] daily cron tick failed (non-fatal):', e.message);
      }
    });
    console.log('[proxy] Database backup cron scheduled daily at 03:37 UTC');
  }

  // One-time, idempotent boot check: if NO backup has ever succeeded (e.g.
  // this feature was just deployed), create the first one immediately
  // rather than waiting up to 24 hours for the next cron tick. Safe to run
  // on every boot — once a real success is recorded, this becomes a no-op.
  try {
    const databaseBackup = require('./lib/databaseBackup');
    const status = await databaseBackup.getBackupStatus();
    if (status.configured && !status.last_success_at) {
      console.log('[proxy] No successful database backup on record — creating the first one now.');
      databaseBackup.createBackup({ log: (msg) => console.log(msg) }).catch((e) => {
        console.error('[proxy] Initial database backup failed (non-blocking):', e.message);
      });
    }
  } catch (e) {
    console.error('[proxy] Initial database backup check failed (non-blocking):', e.message);
  }
});