# CLAUDE.md — EC Construction Group CRM (qb-proxy-server)

This is the durable developer source of truth for this repository. It
reflects what was actually verified against executable code and manually
confirmed live production facts — not assumptions, not stale documentation.
When code and documentation disagree, trust code; when repository config and
manually-verified live facts disagree, trust the live facts recorded here.

## What this is

A full-stack CRM (originally a QuickBooks proxy, now the entire backend) for
EC Construction Group, running on Railway + PostgreSQL + Express, with a
standalone Vite/React frontend. **Base44 is permanently retired from the
production request path.** Do not reintroduce, restore, or design around any
Base44 dependency — see "Base44 prohibition" below.

## Canonical paths

**Backend:**
- `server.js` (repo root) — main Express app. Routes mounted via `app.use`;
  there is no `routes/index.js`. Contains, in addition to routing: the
  legacy QB-proxy passthrough surface, QB OAuth/token handling, and QB
  estimate-sync cron logic. It is a large file (~2,500 lines) mixing several
  concerns — read the relevant section rather than assuming a clean
  single-responsibility layout.
- `routes/` — one file per resource/feature, mounted from `server.js`.
- `lib/` — business logic and integration clients.
- `db/` — `client.js` (shared pool), `migrate.js` (migration runner),
  `schema.sql` (**partial legacy snapshot only — see below**),
  `migrations/*.sql` (the real schema history), `rollback/*.sql`.
- `scripts/` — Railway-native operational tools: `calendarOutboxWorker.js`
  (the `noble-illumination` worker), reconciliations/backfills, and local
  dry-runs. The one-off Base44→Railway migration/rollback/audit tooling (46
  scripts incl. `reconcileLeads.js`/`migrationHelpers.js`) and the
  `POST /api/v1/cron/system-wide-reconciliation` endpoint that shelled out to
  one of them were removed once proven unreferenced — the migration is
  complete and git history keeps them.
- There is **no top-level `src/`**: it held stale, divergent copies of
  `server.js`, `routes/routing.js`, `routes/signnow.js`,
  `lib/googleMapsClient.js` and four frontend files (never in any image or
  service) and was deleted; `test/intakeLockingAndCanonicalTree.test.js`
  keeps it (and any image/service/require pointing at it) from returning.
- Root `Dockerfile`, root `package.json` — the `qb-proxy-server` API image.

**Frontend:**
- `crm-frontend/` — standalone Vite + React app. Zero `@base44/sdk`/
  `@base44/vite-plugin` dependency. Only one build mode exists:
  `vite build --mode exit` (loads `.env.exit`).
- `crm-frontend/src/` — `pages/`, `components/` (see "Frontend conventions"
  below for the three coexisting styling layers), `api/railway/*`, `lib/`.
- **`crm-frontend/Dockerfile` is the canonical frontend Dockerfile** (builds
  via `npm install && npm run build:exit`, serves via nginx). A second file,
  root `Dockerfile.frontend`, also exists in the repo and is not confirmed
  to be in active use — do not assume it is canonical; treat
  `crm-frontend/Dockerfile` as the one that matters unless told otherwise.
- `crm-frontend/package.json`, `crm-frontend/vite.config.js`.

## Production topology (manually verified — supersedes repository config)

Canonical Railway project: **`devoted-courtesy`**. Five verified production
services:

| Service | Role |
|---|---|
| `qb-proxy-server` | Backend API |
| `insightful-encouragement` | Frontend CRM SPA |
| `artistic-determination` | Reminder worker (`reminderWorker.js`) |
| `noble-illumination` | Calendar / Google Contacts outbox worker (`scripts/calendarOutboxWorker.js`) |
| Postgres | Database |

Production frontend: **`crm.ecconstructiongroup.com`**.

**KNOWN DISCREPANCY (documentation/config debt — do not "fix" by adding
infrastructure):** `railway.json` in this repo defines a 4th service,
`production-watchdog`, which does not appear in the manually-verified list
above. Do not create a `production-watchdog` service, and do not restore or
assume a service called `adaptable-cooperation` is live, based only on
`railway.json` or the file's own `_worker_isolation_notes` guesses — those
guesses have been shown to be wrong before (git history indicates
`noble-illumination` is the calendar worker, not `railway.json`'s own guess
of "likely production-watchdog"). If `railway.json` and this file disagree
about topology, this file wins; go correct `railway.json` and
`docs/PRODUCTION_ARCHITECTURE.md`, don't build around the stale version.

## Development rules

- **Never hardcode a new company-specific literal** (email domain, admin
  name, timezone, office address, brand color/name/phone) outside a
  designated company-identity configuration point. The codebase today has
  extensive existing instances of this (`ecconstructiongroup.com`,
  `America/Los_Angeles`, named individuals appear in 20+ files) — this is
  known, tracked technical debt from the multi-company readiness review;
  don't add to it, and prefer centralizing when you touch adjacent code.
- **Ownership/authorization**: three different implementations of "does
  this user own this record" exist today — `lib/authorization.js#canAccessLead`
  (used only by `routes/emails.js`), `routes/leads.js#resolveOwnerScope`
  (the real DB-level filter for lead CRUD), and `lib/dealModel.js#canAccessDeal`/
  `canWriteDeal` (used by `routes/deals.js`). When adding a new
  ownership-scoped route, reuse one of these (via `lib/recordAccess.js`'s
  `checkLeadScope`/`checkDealScope` consolidation below) rather than
  inventing a fourth.
  **CORRECTION (November 2026 — this bullet was previously stale and
  incorrectly claimed an active gap):** `tasks.js`, `activities.js`,
  `invoices.js`, all four deal sub-resource routers
  (`dealCommissions.js`, `dealExpenses.js`, `dealExpensePayments.js`,
  `dealLoanPayments.js`), `dealFinancials.js`, `leadAttachments.js`,
  `dealTimeline.js`, and `leadEmails.js` were previously documented as
  having "no ownership check at all" — found during a production audit to
  no longer be true. `lib/recordAccess.js`'s `checkLeadScope`/
  `checkDealScope` (a consolidation that delegates to the exact same
  `resolveOwnerScope`/`dealModel.canAccessDeal` logic named above, never a
  fourth model) is now called on every list/create/get/update/delete route
  in all of those files, confirmed via direct code read and grep — a
  sales_rep cannot read or write another owner's tasks, activities,
  invoices, commissions, expenses, loan payments, attachments, or deal
  financials via these routes today. This document had not been updated to
  reflect that fix; do not re-"fix" this gap again without first
  re-confirming it still exists.
- **QuickBooks token refresh**: `lib/qbTokenManager.js` is the ONE refresh
  implementation (server.js routes/crons, `lib/qbInboundSync.js`, and
  `lib/qbSyncTrigger.js` through it). The persisted credential is the source
  of truth (re-read each call); a refresh is single-flight per process and
  across processes (Postgres advisory lock, credential re-read under the
  lock so a token another holder just rotated is reused, never rotated
  twice), and always persists the rotated refresh token AND its expiry.
  Previously server.js (in-memory) and qbInboundSync (DB, unlocked) both
  refreshed on the same 15-minute cron minute; Intuit rotates refresh tokens,
  so server.js was left with a stale pair (`/health` showed tokenExpired=true
  from that stale copy; its next refresh risked invalid_grant → "revoked").
  `/health` now reads the persisted credential; `tokenExpired` refers only to
  the 1-hour access token, refreshed on the next QuickBooks call, and
  `accessToken` spells the state out (`valid` / `expired_refreshes_on_next_use`
  / `refresh_expired` / `none`). Never add a second refresh path.
- **QuickBooks API calls**: every authenticated QuickBooks request goes
  through `qbTokenManager.qbApiRequest` (server.js `qbFetch`, the PDF routes,
  `qbInboundSync.qbQuery`, `qbSyncTrigger`). It uses a valid (auto-refreshed)
  token and, on a 401, forces ONE canonical refresh and retries the request
  once — never a loop. Refresh: Intuit 429/5xx get a bounded retry (3
  attempts, backoff) and are recorded as transient, never as revoked; only
  `invalid_grant`/`token_revoked` (a non-5xx refusal) marks the credential
  revoked, emails `ALERT_RECIPIENTS` once a day, and makes `reconnectRequired`
  true (admins also see a CRM banner linking to `/integrations`). The refresh
  result is compare-and-swapped against the stored refresh token so it never
  overwrites a newer grant; the OAuth callback saves under the same advisory
  lock (`saveAuthorizedTokens`). `/qb/health?verify=1` (proxy secret or JWT
  only) proves real access with a read-only companyinfo call;
  `credentialStatus` and `lastSuccessfulApiCallAt` are always reported.
  Reconnect is OAuth re-consent only — never stored Intuit usernames or
  passwords, never browser automation. `test/qbTokenManager.test.js` fails on
  any raw `Bearer ${…access_token}` QuickBooks fetch outside the manager.
- **Completed follow-ups are never Overdue**: every overdue indicator (Leads
  list, Kanban, My Day, Follow-Ups widget) skips `follow_up_status =
  'completed'`.
- **Financial fields** (`lib/qbInvoiceSaleMap.js#computeSaleFinancials`):
  `balance` has always meant `PROJECT_TOTAL − PAID` ("how much is left to
  collect on the whole project"), not `INVOICED − PAID`, despite the name
  and despite some docs historically describing BALANCE as the latter. It
  is kept exactly as-is for backward compatibility (existing UI, e.g.
  `Deals.jsx`'s "Balance Due" column, already displays this exact value).
  Two additive fields now exist: `remaining` (an explicit, correctly-named
  alias of the same value — prefer this in new code) and `invoiced_unpaid`
  (the genuinely new `INVOICED − PAID` value, useful for a true
  AR/collections view). Never silently change what `balance`/`Deals.jsx`
  currently display without an explicit product decision to do so.
- **DATE-only business fields vs real timestamps**: `deals.sold_date` is
  anomalously typed `TIMESTAMPTZ` (every sibling business date —
  `work_start_date`, `close_date`, `deposit_paid_date`,
  `progress_payment_paid_date`, `final_payment_paid_date` — is a plain
  `DATE`), but it is written and read the same way: literal midnight UTC of
  the intended calendar day, with no meaningful time-of-day. A production
  check caught this rendering inconsistently — Deal Overview showed "Sold
  Date: Aug 23, 2026" while the new Deal Activity timeline showed "Deal
  Sold: Aug 22, 2026" for the identical value, because the timeline ran it
  through `lib/formatters.js#fmtDate`, which explicitly converts to
  `America/Los_Angeles` — correct for a real instant, but UTC midnight
  always rolls back to the previous Pacific calendar day for any date-only
  value. Fixed by having `lib/dealTimeline.js#buildDealTimeline` tag every
  event with `dateKind` (`'date'` — a literal `YYYY-MM-DD`, no timezone
  math at all, via `dateOnlyLiteral()` — or `'instant'` — a full ISO
  timestamp, correctly Pacific-converted at display time via the new
  `fmtBusinessDate()`/existing `fmtDate()` split in
  `crm-frontend/src/lib/formatters.js`). When adding a new date-bearing
  field anywhere in the CRM: if it is a calendar date a person picked (no
  real time-of-day), use `fmtBusinessDate`/`dateOnlyLiteral`, never
  `fmtDate`, regardless of the column's actual Postgres type.
  `AttachmentsPanel.jsx`'s QB `invoice_date` (a `DATE` column) had the same
  latent bug and was fixed the same way. Do NOT migrate `sold_date`'s
  column type to fix this — the value's semantics (a business date) are
  independent of its storage type, and a type migration is unnecessary
  schema risk for a presentation-layer bug.
- **`OverviewTab.jsx`'s "Contract Signed" field is mislabeled, not
  authoritative**: it displays `deal.deposit_paid_date` (falling back to a
  `lead.signed_contract_date` column that does not exist anywhere in the
  schema — a dead fallback) under the label "Contract Signed." This is NOT
  a genuine record of contract execution; it is the Deposit Paid Date
  wearing the wrong label, most likely a pre-SignNow-era proxy. The Deal
  Activity timeline's "Contract Signed" event is deliberately NOT wired to
  this field — doing so would duplicate the same date under two different
  labels (it already appears correctly as "Deposit Paid"), and would
  contradict a deal that has a genuine, different SignNow-verified signing
  date. The timeline only shows "Contract Signed" when a real
  `signnow_documents` row reached `signed`/`completed` for that lead;
  historical deals that predate SignNow (or were never sent through it)
  correctly show no Contract Signed event rather than a fabricated one.
  Fixing `OverviewTab.jsx`'s label/mapping is a separate, deliberate UI
  correctness decision that needs explicit product sign-off, not a
  silent side-effect of a date-timezone fix.
- **`routes/qbExecutiveMetrics.js`** aggregates revenue/paid/balance **per
  QB customer**, not per-deal, despite its header comment's original intent
  — a documented, known limitation (see the file's own header). A repeat
  customer's separate deals are conflated in this admin-only reporting
  view. Restructuring this to group by `crm_sale_id` is a real, deliberate
  change to a business-facing reporting endpoint — don't do it as a
  drive-by fix; it needs its own pass (deciding how to bucket unmapped
  invoices, and verifying the exact response shape the executive dashboard
  frontend depends on).
- **JSX in `crm-frontend/`**: this codebase has demonstrated at least one
  case (`crm-frontend/src/components/FollowUpScheduler.jsx`, fixed in this
  session) where a conditional-rendering edit left a JSX expression
  container unclosed and broke `npm run build:exit` entirely, undetected
  for many subsequent commits because nothing ran the actual production
  build. **Always run `cd crm-frontend && npm run build:exit` after editing
  any `.jsx` file**, not just a dev-server smoke check — Vite's dev server
  can be more forgiving about some malformed JSX than a full production
  build.
- **Backend/frontend response envelope contracts**: several backend routes
  return `{ deal: ... }` / `{ lead: ... }` / `{ expense: ... }` /
  `{ loanPayment: ... }` wrapper objects, not the bare record. Frontend
  consumers must unwrap (`res?.deal || res`) — this session found and fixed
  three call sites that had silently skipped the unwrap
  (`FinancialsTab.jsx`'s `updateDeal`, `ExpensesSection.jsx` and
  `LoanPaymentsSection.jsx`'s post-create activity logging). When adding a
  new call to any `railway*.update()`/`.create()` client function, check
  the actual backend route's `res.json(...)` shape rather than assuming a
  bare record.

## Database safety

- **`ENCRYPTION_KEY` rotation (added during the October 2026 Railway
  security-disclosure response)**: `lib/integrationCredentialStore.js`
  (the encrypted store behind every QuickBooks/Gmail/SignNow/Handoff OAuth
  credential) supports a second key version — `ENCRYPTION_KEY_V2` — without
  touching the original `ENCRYPTION_KEY`. `CURRENT_KEY_VERSION` (which
  version NEW writes use) is driven by `ACTIVE_ENCRYPTION_KEY_VERSION`
  (default `1` — unset means zero behavior change). **Never remove or
  change the original `ENCRYPTION_KEY` while any `integration_credentials`
  row's `key_version` is still `1`** — doing so makes that row permanently
  undecryptable. `scripts/rotateEncryptionKey.js` is the report-first
  (`--apply --confirm-host=<host>` to write) migration tool: it decrypts
  each row under its own stored `key_version`, re-encrypts under the
  target version, verifies the round-trip BEFORE writing, and is
  idempotent (a row already at the target version is skipped). See that
  script's own header for the full 7-step coordinated rotation procedure
  (add `ENCRYPTION_KEY_V2` → deploy → migrate rows → verify zero remain on
  the old version → only then flip `ACTIVE_ENCRYPTION_KEY_VERSION=2` →
  only then is the old `ENCRYPTION_KEY` safe to retire). Real-Postgres
  coverage: `test/integration/rotateEncryptionKey.int.test.js`; pure unit
  coverage: `test/encryptionKeyRotation.test.js`.
- Never run a destructive script (`DELETE`, `TRUNCATE`, bulk `UPDATE`)
  against production without confirming `DATABASE_URL` first — several
  scripts (e.g. `db/importLeads.js`) have no built-in environment guard.
- `company_settings` is an unscoped singleton — `DELETE FROM
  company_settings` deletes ALL rows (every route reads it via
  `ORDER BY created_at ASC LIMIT 1`, not by any tenant key).
- No table has DB-level uniqueness on lead email/phone — duplicate
  prevention is entirely application-level, and differs between the
  public-capture/booking path (bare last-10-digit phone matching) and the
  internal admin path (`routes/leads.js`, exact match against
  `+1XXXXXXXXXX`-normalized phone). The same customer captured through both
  paths may not be recognized as a duplicate by the admin path.
- **`db/schema.sql` is NOT a complete, canonical schema snapshot.** It only
  covers tables added through migration `2026-08`. Everything from
  `2026-09` onward (activities, deals, tasks, invoices, all `deal_*`
  financial tables, `app_settings`, `qb_invoice_sale_map`,
  `qb_invoices_cache`, and more) exists ONLY in `db/migrations/*.sql`. The
  authoritative source of truth for the full schema is
  `db/migrations/*.sql` + the `schema_migrations` table — see the header
  comment now added to the top of `db/schema.sql` for the full list of what
  it does and doesn't cover. Code paths calling `ensureSchema()` directly
  (rather than relying on `db/migrate.js` having run first) only get the
  partial subset in `schema.sql`.
- Migration filenames with duplicate date-prefixes exist (`2026-33-*` ×3,
  `2026-34-*` ×2) — apply order is alphabetical tie-break within the same
  prefix, not guaranteed intent. Check `schema_migrations` before assuming
  a specific migration has or hasn't run.
- **No DDL at runtime.** `db/schema.sql` is executed ONLY by `db/migrate.js`
  (deploy time, under its advisory lock), which records its checksum as
  `schema_migrations.__base_schema__`; runtime `ensureSchema()` is then a
  single SELECT. Never add `ALTER TABLE … ADD COLUMN IF NOT EXISTS` (or other
  DDL) to a request/worker path — it takes an AccessExclusiveLock even as a
  no-op. Use `db/client.js#ensureColumns` (catalog check first). Re-running
  schema.sql on every process start (the reminder worker is a fresh process
  every 15 min) caused a real intake deadlock: DDL held `reminder_leads` and
  wanted `owners` while a capture transaction held `owners` and wanted
  `reminder_leads` → "Submission failed".
- **Lead intake lock order**: every lead-creating transaction
  (`bookingService.createBooking`, admin `POST /api/v1/leads`) FIRST takes
  `leadResolution.lockLeadIdentity` (sorted, transaction-scoped advisory locks
  on normalized phone / email / external_ref / idempotency key), THEN lead
  rows, THEN the owner-schedule lock, THEN writes. This is what makes
  simultaneous same-person / same-delivery / same-key submissions resolve to
  one lead (duplicate detection alone cannot lock a row that doesn't exist
  yet). `createBooking` also retries a transaction a bounded 3 times on
  40P01/40001 as defense in depth — never a substitute for lock order.
  Real-Postgres proof: `test/integration/leadIntakeConcurrency.int.test.js`.
- Do not hold a DB transaction open across an external network/API call
  (Google, QuickBooks, SignNow, Gmail, Handoff). The existing booking/
  calendar-outbox code follows this correctly (network calls happen outside
  any held transaction) — match that pattern in new code.

## AI spending (owner decision 2026-12-20)

- The CRM has **no AI functionality**. All EC business systems share ONE AI
  budget ($40/month), enforced by the website's shared spend ledger
  (website repo `server/lib/ai-ledger.js`, `growth/spend-ledger.json`).
- Do not add any AI provider SDK, AI API call, AI key or AI dependency here
  without the owner's explicit approval AND booking that same shared budget.
  `test/aiBudgetGuard.test.js` fails CI otherwise.

## Deployment rules

- Push to `main` auto-deploys via Railway. **A CI workflow now exists**
  (`.github/workflows/ci.yml`) that runs the backend test suite and a real
  frontend production build (`npm run build:exit`, matching
  `crm-frontend/Dockerfile`'s own build step) on every push/PR to `main` —
  this is a pre-merge gate, not a replacement for Railway's own deploy
  pipeline, and it does not touch any live system (no DATABASE_URL, no real
  integration credentials).
- The backend Dockerfile chain (`node db/migrate.js && node server.js`)
  means a failing migration blocks the entire API from starting — treat
  every new migration as a startup-blocking risk and verify it doesn't
  error against the current schema shape before merging.
- Never restart `reminder-worker` (`artistic-determination`) or
  `calendar-outbox-worker` (`noble-illumination`) "just to verify
  something" — both are cron/loop-managed, and
  `lib/monitoring/recoveryPolicy.js` explicitly never auto-restarts them
  because a duplicate execution can cause double-sends/double-processing.

## Integration map

| Integration | Auth | Storage | Optional? |
|---|---|---|---|
| QuickBooks | OAuth2, refreshed only via `lib/qbTokenManager.js` (see token-refresh note above) | `integration_credentials` (Postgres, AES-256-CBC) | Env-var gated |
| Gmail | OAuth2, single hardcoded mailbox (`yaron@ecconstructiongroup.com`) | `integration_credentials` | Env-var gated, not genuinely multi-account today |
| Google Calendar/Contacts | Service account, domain-wide delegation | N/A (no per-user token) | Env-var gated |
| SignNow | API key (primary) or OAuth2 password grant (fallback) | `integration_credentials` | Env-var gated |
| Handoff | Static API key | `app_settings.handoff_api_key` or env var | Env-var gated |
| Website leads (ecconstructiongroup.com, Netlify) | Shared secret `x-webhook-secret` = `WEBSITE_LEAD_WEBHOOK_SECRET` (**fails closed** — 503 if unset) → `routes/websiteLeads.js` | `leads` (+ `sms_consent*` columns), `website_lead_receipts` (idempotency) | Env-var gated; website side needs `CRM_WEBHOOK_URL` + the same value as `WEBHOOK_SECRET` |
| Meta/Facebook Lead Ads | Webhook + `META_APP_SECRET` HMAC (**fails CLOSED (503) if unset** — fixed during the Oct 2026 Railway-incident security pass; previously failed open, silently accepting unsigned payloads. Regression coverage: `test/metaWebhookFailClosed.test.js`) | N/A | Env-var gated |
| Twilio SMS (two-way, customer-facing) | `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN` + `TWILIO_MESSAGING_SERVICE_SID` (A2P, preferred) or `TWILIO_FROM` (bare number) — the SAME env vars `lib/reminderAlerts.js`'s internal staff-alert SMS and `lib/systemHealthChecks.js#checkTwilio`'s health probe already used before this — **PLUS `TWILIO_WEBHOOK_BASE_URL`** (the `qb-proxy-server` backend's own public URL — never `CRM_PUBLIC_URL`, the frontend's URL; see the October 2026 inbound-webhook incident below) for inbound signature verification and the outbound status-callback URL | `sms_messages` (two-way log), `sms_opt_outs` (phone-level STOP/START registry), `sms_webhook_rejections` (rejected-webhook diagnostics) | Env-var gated (`sms` module in `enabled_modules` — pre-existing key, previously unused by any customer-facing route) |

## Automated appointment SMS (confirmation + 12h/2h reminders, two-way replies)

Built October 2026, NOT YET ACTIVATED in production — see the activation
gates below. Wording is the business owner's own exact given text (not
Claude-authored) — see `lib/smsTemplates.js`'s header for the one-time
approval record.

- **Templates**: `lib/smsTemplates.js` is the ONE place the three message
  bodies live (`bookingConfirmation`, `reminder12h`, `reminder2h`). Never
  duplicate wording at a call site.
- **Booking confirmation**: `lib/booking/bookingService.js#createBooking`
  fires it as a post-commit, fire-and-forget best-effort call (never inside
  the transaction — never holds a DB transaction across the Twilio network
  call) exactly once per genuine new booking (`idempotent: false &&
  appointment` — inherits createBooking's own idempotency_key mechanism, so
  a replayed booking request never double-sends). Covers every booking path
  uniformly (admin, public capture, Meta webhook) since they all funnel
  through this one function.
- **12h/2h reminders**: added to the EXISTING email reminder engine
  (`lib/reminderEngine.js`), reusing its proven Postgres claim/lease
  primitives — but under a DISTINCT claim-key namespace
  (`smsReminderKey`, `sms-reminder:...` vs email's `reminder:...`) so the
  two channels' outcomes are fully independent (an email failure never
  blocks the SMS and vice versa). Deliberately NOT a "catch-up" the way
  email's `isCatchUp` is: a short-notice booking that skips past a window's
  target time simply never gets that SMS (no stale "in 12 hours" message
  sent late) — only the booking confirmation above is unconditional. The
  30-minute window stays email/staff-only; SMS is 12h/2h, customer-only,
  per the given spec.
- **THREE ACTIVATION GATES, intentionally separate from each other**:
  1. `enabled_modules.sms` (`lib/moduleGate.js`) — the PRE-EXISTING flag
     that already gates the manual Lead Detail compose panel. May already
     be `true` in production.
  2. `SMS_AUTOMATED_REMINDERS_ENABLED` (env var, default unset/false) — a
     SEPARATE, NEW kill switch checked independently in `bookingService.js`
     AND `reminderEngine.js` — gates ONLY the booking-confirmation SMS and
     the 12h/2h reminder SMS sends.
  3. `SMS_REPLY_NOTIFICATIONS_ENABLED` (env var, default unset/false) — a
     THIRD, independent kill switch checked in `lib/smsReplyNotify.js` only
     — gates ONLY the inbound-reply EMAIL side effects (`notifyAssignedRep`/
     `notifyUnmatchedForReview`).
  Gates 2 and 3 were originally the SAME switch; split apart (October 2026,
  live-SMS end-to-end verification pass) because that coupling made it
  impossible to live-test an inbound reply's rep-notify behavior without
  simultaneously arming real confirmation/reminder sends for every live
  upcoming appointment — exactly the accidental blast-radius this gate
  philosophy exists to prevent. Each surface now has its own explicit
  opt-in; turning one on never turns the other on
  (`test/smsReplyNotify.test.js`'s "decoupled gate" test is the permanent
  regression guard against re-coupling them). This exists specifically so
  deploying this code can never itself start automated customer sends just
  because `sms` was already on for manual messaging — an operator must take
  a deliberate additional step per surface they want active. Mirrors
  `REMINDER_DRY_RUN`'s existing safe-by-default precedent. Gate 1 plus the
  relevant one of gate 2/3 must both be true for a given surface to send.
- **Two-way replies**: reuses the EXISTING inbound webhook
  (`routes/sms.js`, `lib/smsService.js#handleInboundMessage`) completely
  unchanged for matching/consent/opt-out/dedup. One EMAIL side effect fires
  on an ordinary (non-keyword), non-duplicate inbound reply, AWAITED before
  the TwiML response (not fire-and-forget — Twilio tolerates a few seconds
  of webhook latency, and awaiting is what makes "one notification per
  message, no duplicate on retry" an actual guarantee rather than a race):
  - `lib/smsReplyNotify.js#notifyAssignedRep` — emails the lead's REAL
    owner, resolved via the `owners` FK (`leads.owner_id` → `owners.email`/
    `display_name`), never the heuristic firstname@domain reconstruction
    used elsewhere for display-only purposes — a rep's name/email in this
    notification must never be guessed. No owner assigned → no-op, never
    invents a recipient.
  - Zero or ambiguous lead match → `notifyUnmatchedForReview` instead,
    routed through the EXISTING `notificationPreferences` `ACTIVITY`
    category (so Michelle's single-category policy correctly excludes her
    via the same mechanism as every other staff broadcast — no new
    category/migration needed). This is also how Yaron is notified of an
    unmatched/ambiguous reply when he is a configured staff recipient with
    that category enabled — by email, like every other staff member, never
    by a personal SMS copy.
  - **RETIRED (November 2026, revised notification-design decision):** a
    prior `forwardToYaronBestEffort` function forwarded every ordinary
    inbound reply as a SEPARATE outbound Twilio SMS to a
    `SMS_REPLY_FORWARD_TO`-configured destination, in addition to the email
    above. This has been REMOVED (both the function and its call site in
    `routes/sms.js`) — inbound-reply notifications now go exclusively
    through the EMAIL path above, the same mechanism every other
    lead-related CRM notification already uses. Yaron is notified like any
    other staff member: by email, as the lead's assigned owner
    (`notifyAssignedRep`) or via the staff `ACTIVITY` broadcast
    (`notifyUnmatchedForReview`) — never via a second paid outbound SMS to
    his personal phone. `SMS_REPLY_FORWARD_TO` must stay unset in
    production; nothing in this codebase reads it anymore, and a stray
    value left in the environment is provably never read (see
    `test/systemHealthChecks.test.js`'s "stray `SMS_REPLY_FORWARD_TO`"
    test).
- **Quiet hours — NOT bypassed, ever; a blocked reminder is DEFERRED and
  retried, never dropped and never sent stale (approved October 2026).**
  All three automated messages go through the SAME `smsService.sendSms`
  consent/opt-out/quiet-hours gate as the manual panel — no special-case
  bypass. For the 12h/2h reminders specifically, a `quiet_hours` rejection
  is RETRYABLE, not terminal (`lib/reminderEngine.js`'s SMS claim loop uses
  `markFailed` with a 15-minute backoff, reusing the SAME Postgres claim/
  lease primitives the email engine already proved — never a new
  mechanism): the loop re-checks quiet hours on every subsequent run, right
  up until the appointment itself starts. Eligibility for SMS is
  DELIBERATELY WIDER than email's narrow ~25-minute match window — "target
  time has passed AND the appointment hasn't started yet" — specifically
  so a quiet-hours retry has somewhere to land. The moment the appointment
  starts, any claim still stuck retrying is explicitly closed out
  (`markSkippedNoRecipient`, logged "no compliant sending window remained")
  — never retried past that point, never silently stuck forever.
  Non-stale wording: 12h's message is already absolute (date + time), so a
  deferred send needs no wording change. 2h's normal wording ("in 2 hours")
  would become misleading once sent late — a deferred 2h send uses a
  separate, absolute-time variant (`lib/smsTemplates.js#reminder2h`'s
  `deferred: true` path — "is today at {time}") instead, mirroring the
  email engine's own proven `isCatchUp` non-stale-wording pattern. Never
  sends a second reminder for the same window once one succeeds (the claim
  mechanism's own dedup, unchanged) and never retries once the appointment
  has started.
- **Known, accepted limitation inherited from the email engine's own claim
  design (not introduced by this work)**: the claim key is keyed by
  `appointment_date` only, not time. A same-day reschedule to a different
  time AFTER a reminder for that date already fired will not get a fresh
  reminder for the new time — the claim is already `'sent'` and is never
  re-claimed. A reschedule to a DIFFERENT DATE is unaffected (fresh claim
  key, fresh windows). This is a pre-existing characteristic of
  `lib/reminderEngine.js`'s claim design, shared identically by email.
- Cancellation / Closed Lost / terminal-lost: no new code needed — SMS
  windows are computed from the SAME `leads` array
  (`crmRepository.listEligibleLeads()`) the email engine already filters
  per the Terminal-lost transition rule above; a lead absent from that
  array gets neither channel.
- Regression coverage: `test/smsTemplates.test.js`,
  `test/bookingSmsConfirmation.test.js`, `test/reminderEngineSms.test.js`,
  `test/smsReplyNotify.test.js`,
  `test/reminderEngineQuietHoursDeferral.test.js` (quiet-hours retry-vs-
  terminal branching, source-level — the loop is entangled with a live
  Gmail token refresh and can't be driven standalone; the claim primitives
  it reuses are the same ones the pre-existing email reminder suite already
  exercises against real Postgres) (unit); real-Postgres:
  `test/integration/smsReplyNotifications.int.test.js`.

## CRM New Lead intake SMS consent (Philippines appointment-setting reps, October 2026)

A representative-reported consent checkbox in the CRM New Lead intake form
(`crm-frontend/src/pages/LeadCapture.jsx`, served at `/capture` — this is
the SAME component used both for the truly public website embed AND, via
`?returnToCRM=true` from the "New Lead" button in `LeadsModern.jsx`, as the
authenticated internal New Lead form the Philippines appointment-setting
team actually uses; "New Lead intake form" always means this one form, not
a separate internal-only component), feeding the SAME `leads.sms_consent`
gate the rest of the automated-SMS surface already checks — no second
consent flag, no parallel mechanism.

- **Checkbox**: "I confirmed with the customer that they agree to receive
  SMS appointment confirmations, reminders, and appointment-related
  messages from EC Construction Group." Unchecked by default. Rendered
  ONLY when an appointment is actually being booked in that same
  submission (inside the existing "Appointment / Site Visit" step, right
  below the time slot picker) — a representative's rep script
  (`crm-frontend/src/lib/smsConsentScript.js`, the ONE place this wording
  lives) is shown above it covering company identity, purpose, frequency,
  message/data-rates, and STOP/HELP, to be read to the customer before
  checking the box. Leaving it unchecked still saves the lead and
  appointment normally — it only withholds consent, same as before this
  feature existed.
- **Server-side mirror of "only with an appointment"**:
  `lib/captureValidation.js#validateCapturePayload`'s `sms_consent_confirmed`
  is forced `false` whenever `appointment_date`/`appointment_time` are
  absent from that submission — a checked box on a lead-only capture (no
  appointment this time) is explicitly ignored, never silently carried
  over to some future appointment. A Phone Call "appointment" (rewritten to
  the lead's Phone Call follow-up before this point — see "A Phone Call is
  never an appointment" below) never carries consent through either, so
  automated appointment SMS structurally can only ever apply to a genuine
  in-person appointment — this was ALREADY true architecturally before this
  feature (the booking-confirmation SMS only ever fires when
  `bookingService.createBooking()` returns a real `appointment` row, and a
  Phone Call never produces one), so no new "is this in-person" check was
  needed to satisfy that requirement.
- **Race-free persistence (the real design problem this feature solves)**:
  `lib/smsConsentIntake.js#applyAppointmentSmsConsent` is called from INSIDE
  `bookingService.createBooking()`'s open transaction, immediately before
  `COMMIT` — never from a post-commit step. The booking-confirmation SMS
  (`sendBookingConfirmationSmsBestEffort`) reads `sms_consent` off the
  SAME already-committed lead row `createBooking()` returns; writing
  consent any later (e.g. a follow-up `UPDATE` in `routes/publicCapture.js`
  after `createBooking()` resolves, which is where the post-commit
  "extra capture fields" update already lives) would race that read and
  lose almost every time, defeating the entire feature for a brand-new
  lead's first appointment. `routes/publicCapture.js` passes
  `sms_consent_confirmed` + `sms_consent_recorded_by` (the validated
  `owner_email`, resolved from `assigned_rep` the same way every other
  identity on this public, unauthenticated endpoint already is — see
  "Database safety" below for why no stronger identity exists on this
  specific route today) straight through as `createBooking()` input fields.
- **STOP opt-out is NEVER overridden, by intake OR by a later manual
  change**: `lib/smsConsentIntake.js`'s `isPhoneOptedOut` guard (checked
  against `sms_opt_outs`, the SAME phone-keyed, forever registry
  `lib/smsService.js#sendSms` already enforces) runs before EVERY grant of
  `sms_consent = true` — an opted-out number's consent request is declined,
  with an `activities` audit note explaining why, never silently granted
  and never silently dropped. Revoking consent is always allowed (it can
  only reduce what gets sent) and never needs the opt-out check.
- **Audit trail**: every consent grant/decline/revoke writes one
  `activities` row (visible in Lead Detail's existing activity feed, no new
  UI needed for this part) PLUS the structured columns
  `leads.sms_consent_at` / `sms_consent_source` / `sms_consent_disclosure_version`
  (all pre-existing, from `2026-43-website-lead-intake.sql`) and the one
  new column, `leads.sms_consent_recorded_by`
  (`2026-64-sms-consent-intake.sql`) — WHO reported or recorded it. Phone
  intake's `sms_consent_source` is the literal string
  `'phone call — Philippines intake representative'`.
- **Visible in Lead Detail + a later authorized change**:
  `routes/leads.js#serializeLead` was previously missing EVERY
  `sms_consent*` field entirely — found while building this feature.
  `crm-frontend/src/components/SmsPanel.jsx`'s existing "No SMS consent on
  file" banner (and the compose box's `no_consent` rejection) were both
  already correctly wired to `lead.sms_consent`, but since that field never
  actually reached the frontend, the banner showed REGARDLESS of the real
  stored value — a real, if narrow, display bug (sending was still
  correctly gated server-side by `lib/smsService.js#sendSms`'s own fresh DB
  read; only the Lead Detail DISPLAY was wrong). Fixed by adding
  `sms_consent` / `sms_consent_at` / `sms_consent_source` /
  `sms_consent_recorded_by` to the serializer. `SmsPanel.jsx` now also shows
  those details when consent is on file and offers an authorized
  grant/revoke action (`PUT /api/v1/leads/:id/sms-consent`, reusing the
  SAME `resolveOwnerScope` ownership authorization as every other lead
  write — never a separate permission model) that records
  `sms_consent_recorded_by` as the AUTHENTICATED caller's own email (a
  stronger identity signal than phone intake's self-reported
  `assigned_rep`, since this route requires a real Railway JWT) plus an
  optional free-text evidence note, going through the SAME opt-out guard on
  grant. A 409 `recipient_opted_out` is returned rather than silently
  succeeding or silently failing when the number has replied STOP.
- Regression coverage: `test/smsConsentIntake.test.js` (the opt-out guard
  and both call sites, fake queryFn, no DB), `test/captureValidation.unit.test.js`
  (the "only with an appointment in this submission" rule, including the
  Phone Call case); real-Postgres: `test/integration/smsAppointmentLifecycle.int.test.js`
  (proves the pre-commit ordering actually prevents the race against the
  real `createBooking()` path) and `test/integration/smsConsentIntake.int.test.js`
  (the real HTTP `POST /api/public/capture` path end to end, and the full
  `PUT /:id/sms-consent` grant/opt-out-refusal/revoke/visibility surface).

## SMS as a first-class activity in Lead Detail (October 2026)

Text Message is now a tab in the central activity composer
(`crm-frontend/src/components/ActivityComposer.jsx`): Note | Call | Email |
**Text Message** | Task | Meeting — matching the design and tab-switching
behavior of the other five, but rendering
`crm-frontend/src/components/SmsConversationPanel.jsx` instead of the
generic "fill a form, click Save" pattern (SMS has its own inline
compose/send, so the shared footer Save button is hidden for this tab
only). This REPLACED a separate left-sidebar `SmsPanel.jsx`, now deleted —
there is exactly one SMS UI in Lead Detail.

- **No backend change was needed for this.** Every requirement here (STOP
  opt-out, consent, quiet hours, delivery-status tracking, webhook dedup on
  `twilio_sid`, rep notification, the `SMS_AUTOMATED_REMINDERS_ENABLED` /
  `SMS_REPLY_NOTIFICATIONS_ENABLED` gates) already existed from the prior
  SMS work (see "Automated appointment SMS" above and "Twilio SMS
  messaging" below) — this pass is a frontend integration of
  already-correct, already-tested backend behavior into one consistent
  UI, not a new mechanism. (Note: at the time this pass was written, rep
  notification was accompanied by a now-retired SMS-to-Yaron forward — see
  "SMS reply-notification visibility..." below for its October 2026
  introduction and its November 2026 retirement.)
- **Timeline merge, not a second storage mechanism**:
  `crm-frontend/src/lib/smsActivityAdapter.js#smsMessageToActivity` reshapes
  a raw `sms_messages` row (from the EXISTING `GET /api/v1/leads/:id/sms`)
  into an activity-shaped object (`type: 'sms'`, id prefixed `sms-` so it
  can never collide with or be mistaken for a real `activities.id`) for
  display in the SAME chronological feed Notes/Calls/Emails/Tasks/Meetings
  already render through. `pages/LeadDetailModern.jsx` fetches this
  separately and merges it into the `activities` array by id — the EXACT
  same pattern already used for Gmail correspondence (a `Map`-keyed merge,
  not a naive concat) — and polls it every 15s so an inbound customer reply
  or a delivery-status transition on an already-sent message appears
  without a manual page refresh (this codebase has no push/websocket
  channel to the frontend; polling is the smallest change that satisfies
  that requirement without inventing new server infrastructure).
  `sms_messages` stays the ONE source of truth — nothing here ever writes a
  mirror row into `activities`. A **new "Text Messages" filter** was added
  to the existing activity-filter-tab row, consistent with the other
  filters. `ActivityCard` (in `LeadDetailModern.jsx`) renders the `sms`
  type with its own label/color, a Sent/Received badge, a delivery-status
  badge (queued/sent/delivered/failed/undelivered) for outbound messages,
  the error message/code when one failed, the detected STOP/START/HELP
  keyword when present, and the real sender/recipient identity via
  `smsAuthorLabel` (a rep's email for a manual send,
  `'system:booking_confirmation'` / `'system:reminder_12h'` /
  `'system:reminder_2h'` (+ `_deferred`) rendered as a friendly "Automated —
  ..." label, or "Customer" for an inbound reply) — **never editable or
  deletable** through the generic activity edit/delete affordance (it is a
  read-through of `sms_messages`, not a real `activities` row; `canEdit`
  explicitly excludes `activity.type === 'sms'`).
- **Consent status and the PR #40 control, now inside the Text Message
  tab**: `SmsConversationPanel.jsx` shows the same consent banner (on file —
  date/source/recorded-by — or missing, with an explanation) and the same
  authorized grant/revoke control (`PUT /api/v1/leads/:id/sms-consent`) that
  PR #40 built — moved here verbatim from the old sidebar panel, not
  rebuilt. The STOP opt-out guard on granting consent is unchanged.
- **The retry-status limitation that already existed is unchanged, not
  newly introduced**: `sms_messages` has no retry-count column — an
  outbound send gets one bounded immediate retry at send time (never
  persisted as a counter), and the 12h/2h reminder's quiet-hours retry
  happens at the `reminder_claims` table level, not per-message. What's
  shown here (status + error_message/error_code) is everything the schema
  actually records; "retry status" beyond that isn't a real, stored fact to
  surface.
- **Windows "Text" shortcut disambiguation** (`ContactActions.jsx`): the
  existing `href="sms:"` button opens the DEVICE's own native messaging app
  (iOS/Android Messages, or Windows' own "Text"/Phone Link handoff on
  desktop) — a message sent that way is never logged, never consent/opt-
  out-checked, and never appears anywhere in the CRM. Its tooltip now says
  so explicitly and points at the Text Message tab for the real,
  CRM-tracked alternative, so the two are never confused for the same
  feature.
- Regression coverage: `crm-frontend/src/lib/smsActivityAdapter.test.js`
  (the pure transform/author-label logic), `crm-frontend/src/pages/
  LeadDetailModern.smsActivity.test.jsx` (ActivityCard's sms rendering,
  including the never-editable guarantee),
  `crm-frontend/src/pages/LeadDetailModern.smsIntegration.test.jsx`
  (source-level horizontal audit — the merge/poll/filter-tab wiring and the
  sidebar panel's removal, matching this file's existing
  `invalidIdFix.test.jsx` convention for a page this large),
  `crm-frontend/src/components/ActivityComposer.sms.test.jsx` (the new tab
  end to end: compose/send, the consent banner/control, tab ordering),
  `crm-frontend/src/components/SmsConversationPanel.test.jsx` (the
  conversation view in isolation), `crm-frontend/src/components/
  ContactActions.test.jsx` (the disambiguating tooltip). No backend test
  changes — no backend code changed.

## SMS `sms_messages_status_check` production incident (October 2026, fixed)

A real manual SMS send from Lead Detail (test recipient: Michelle Roitman's
existing test lead, SMS consent already on file — NOT a consent/quiet-hours
issue) failed with:
```
new row for relation "sms_messages" violates check constraint
"sms_messages_status_check"
```
**Root cause**: `2026-63-sms-messaging.sql`'s original
`sms_messages_status_check` only allowed `('queued','sent','delivered',
'failed','undelivered','received')`. `lib/smsClient.js#sendMessage` returns
Twilio's own Message-create response `status` field verbatim
(`status: data.status || 'queued'`), and `lib/smsService.js#handleStatusCallback`
writes Twilio's StatusCallback `MessageStatus` verbatim too — the ONLY two
write paths for this column (every outbound send — manual compose, booking
confirmation, 12h/2h reminders — funnels through
`smsService.sendSms`; every delivery-status update funnels through
`handleStatusCallback`). This installation sends via
`TWILIO_MESSAGING_SERVICE_SID` (A2P — CLAUDE.md's own documented preferred
config), and Twilio's documented behavior for a Messaging-Service-originated
send is that the initial response status is `'accepted'` (Twilio hasn't
picked a Sender from the pool yet) rather than `'queued'` (the bare-From-number
initial state) — followed by a `'sending'` StatusCallback as the message
moves toward the carrier. Both are real, officially documented Twilio Message
statuses, reproduced directly against a migrated disposable Postgres
instance (both an `INSERT` with `status='accepted'` and an `UPDATE` to
`status='sending'` raised exactly the reported error) — this was never a
guess.

**Fix** (`db/migrations/2026-65-sms-messages-status-check-widen.sql`,
forward-only, additive, no data rewrite): widened the allow-list to the
complete, audited set of statuses this integration can legitimately receive
for plain, two-way, single-recipient SMS/MMS — `accepted, queued, sending,
sent, delivered, undelivered, failed, canceled, receiving, received`.
Deliberately excludes `'read'` (WhatsApp/channel read-receipts — structurally
impossible for plain SMS), `'partially_delivered'` (multi-recipient broadcast
only — this integration always sends to exactly one `To`), and `'scheduled'`
(Twilio's Schedule Send feature — `smsClient.js` never sets `SendAt`).
`lib/smsService.js#KNOWN_SMS_STATUSES` is the single source of truth mirrored
by the migration's CHECK list — `test/integration/sms.int.test.js`'s drift
guard queries the live `pg_constraint` definition and asserts it matches this
constant exactly, so the two can never silently diverge again.

**Defense in depth beyond the constraint** (`lib/smsService.js#normalizeSmsStatus`):
a FUTURE Twilio status this integration hasn't seen (a new value Twilio adds)
never hits the DB constraint again — `sendSms`'s INSERT falls back to
`'queued'` and logs a warning; `handleStatusCallback`'s UPDATE leaves the
row's existing status unchanged (no safe value to guess for an in-flight
message) while still recording the error fields, and logs a warning. Neither
path silently corrupts data; both are logged for investigation.

**Error handling fix** (`routes/sms.js`): both `/leads/:id/sms` routes'
catch-all blocks previously responded with `{ error: e.message }` for ANY
unexpected failure — for a Postgres driver error, `e.message` IS the literal
server-side message (this incident's own exact text). Never acceptable for a
customer-facing-adjacent CRM UI. Fixed via `logAndRespondUnexpectedError()`:
full detail (message, code, stack) goes to `console.error` only; the client
gets one generic, actionable message (`error: 'unexpected_error'`). This
exact raw-`e.message`-to-client pattern is known to still exist elsewhere in
this codebase (`routes/mergeLeads.js`, `routes/saleInvoices.js`,
`routes/companySettings.js`, `routes/invoices.js`, `routes/leadQB.js`, and
others) — tracked, pre-existing technical debt, NOT fixed here (this pass is
scoped to the SMS incident; a repo-wide error-handling pass is a separate,
deliberate change). Frontend: `crm-frontend/src/components/
SmsConversationPanel.jsx`'s `ERROR_LABELS` and `STATUS_BADGE` maps, and
`LeadDetailModern.jsx`'s `SMS_STATUS_LABEL` map, were both missing the new
statuses (and the new `unexpected_error` code) — updated so none of them
render as unstyled/raw text.

Regression coverage: `test/smsService.test.js` (pure unit —
`KNOWN_SMS_STATUSES`/`normalizeSmsStatus`, including the deliberate
exclusions); real-Postgres `test/integration/sms.int.test.js` — reproduces
the exact failure (`status='accepted'` on send, `status='sending'` on a
callback) against the real constraint BEFORE this migration is applied, and
proves both succeed after; also proves the defense-in-depth fallback for an
unrecognized status, the live-constraint-vs-code drift guard, and that
`/leads/:id/sms`'s two routes never leak a raw Postgres error (a malformed-id
DB error) to the response body.

## SMS inbound-webhook / status-callback production incident (October 2026, fixed)

A real controlled test (outbound SMS from the Text Message tab to Michelle
Roitman's test lead, `+13239611116`, successfully received) proved outbound
sending works — but her reply ("Hi") to the Twilio sender (`+18185930874`)
never appeared in the lead's conversation. Consent was already on file; this
was never a consent/quiet-hours issue.

**Root cause (confirmed via code audit, not guessed)**: `routes/sms.js`'s
webhook-signature-verification URL (and the outbound `statusCallbackUrl` it
supplies to Twilio on every send) was built from `CRM_PUBLIC_URL`. Every
OTHER call site of `CRM_PUBLIC_URL` in this codebase —
`lib/dataAccessRailway.js`, `lib/emailTemplates.js`, and conclusively
`lib/platformInfraProvisioning.js`'s own provisioning step, which sets
`CRM_PUBLIC_URL: frontendUrl` (never `backendUrl`) on the API service —
establishes it as the **FRONTEND's** own public URL
(`crm.ecconstructiongroup.com`), never the **backend**'s. Twilio signs its
webhook requests (and is given the status-callback URL) against the
BACKEND's real public URL — the only service actually running this Express
app — so verifying against `CRM_PUBLIC_URL` computed a URL that could never
match Twilio's real signature, unconditionally, for every single inbound
message and every delivery-status callback, regardless of how Twilio
Console was configured. Reproduced directly: a signature Twilio computes
against the real backend URL never verifies against the frontend's URL, and
does verify once computed against the correct one (see
`test/smsClient.test.js`'s "the incident, reproduced" test). Notably,
`lib/smsClient.js#verifyTwilioSignature`'s OWN prior header comment already
named a `TWILIO_WEBHOOK_BASE_URL` env var as the intended source — it was
simply never implemented; `routes/sms.js` read only `CRM_PUBLIC_URL`.

**Fix**: `webhookBaseUrl()`/`webhookBaseUrlSource()` moved into
`lib/smsClient.js` (the natural home given the above comment) and now read
the dedicated `TWILIO_WEBHOOK_BASE_URL` env var FIRST — this MUST be set to
the `qb-proxy-server` backend service's own public Railway domain (or custom
domain), never the frontend's. `CRM_PUBLIC_URL` remains only as a
last-resort fallback for graceful degradation (never worse than the
pre-fix bug) — never silently relied upon; see the System Health addition
below. **Operator action required**: set `TWILIO_WEBHOOK_BASE_URL` on the
`qb-proxy-server` Railway service, then confirm in Twilio Console that the
Messaging Service's "Incoming Messages" webhook URL (and, if a bare number
is used instead, the phone number's own messaging webhook) is set to
`<that backend URL>/api/v1/sms-webhook/inbound` — the exact, copy-pasteable
value now shown in System Health (see below). This same fix resolves BOTH
symptoms at once: inbound replies never processed, AND outbound
delivery-status callbacks (pending/sent → delivered) never arriving, since
both were broken by the identical URL mismatch.

**New observability, closing a real gap** (this codebase had ZERO queryable
evidence of a rejected webhook attempt before this — only a bare
`console.warn` line, requiring raw Railway log access to ever notice):
- `db/migrations/2026-66-sms-webhook-rejections.sql` — a new
  `sms_webhook_rejections` table (mirrors
  `2026-58-website-lead-intake-rejections.sql`'s established pattern for an
  inbound-webhook-only integration) recording every signature-verification
  failure on EITHER webhook route (`inbound` and `status`), with the EXACT
  URL our server expected Twilio to have signed against — directly
  comparable, character for character, to Twilio Console's configured
  webhook URL — plus the request's `Host` header, whether an
  `X-Twilio-Signature` header was present at all, and the best-effort
  `MessageSid`/`From` extracted from the still-parseable form body (Twilio's
  POST body parses fine even when the signature doesn't verify). Never the
  computed/expected signature value itself, never the auth token.
  `lib/smsService.js#recordWebhookRejection` is the write path, called from
  both `routes/sms.js` webhook handlers right before the 401 response;
  `lib/smsService.js#getInboundWebhookHealth` is the read path (inbound
  recency + rejection counts).
- `lib/systemHealthChecks.js#checkTwilio` now reports, independent of
  outbound-send credential presence (DB-only, mirrors
  `checkWebsiteIntake`'s established pattern): `recency` (last inbound SMS
  ever received + total), `delivery_failures` (rejected attempts in the
  last 24h / total / last rejected at), and a new `webhook_config` block —
  `base_url_source` (`TWILIO_WEBHOOK_BASE_URL` | `CRM_PUBLIC_URL_fallback` |
  `unset`) plus the exact `inbound_webhook_url`/`status_webhook_url` Twilio
  Console should be configured with. `crm-frontend/src/pages/SystemHealth.jsx`
  renders this: SMS-specific wording for recency/rejection (not the generic
  "lead" wording used by other inbound-webhook integrations), and a visible
  amber warning — "Set TWILIO_WEBHOOK_BASE_URL..." — whenever the fallback
  is in effect, so this specific misconfiguration can never again hide
  behind a "Connected"-looking card. URLs only, never a secret value.

**Not verifiable from this environment** (no Railway or Twilio Console
access here): whether `TWILIO_WEBHOOK_BASE_URL` has actually been set in
production yet, and whether Twilio Console's Messaging Service inbound
webhook URL is pointed at the backend's real domain. Checking System
Health's new `webhook_config`/`delivery_failures` card after this deploys —
and then having Michelle (or any test number) send one more real reply — is
the live verification step an operator must perform; do not treat inbound
SMS as fixed until that card confirms `TWILIO_WEBHOOK_BASE_URL` (not the
fallback) and a `0`/clean `delivery_failures` count after the env var is set.
`SMS_REPLY_NOTIFICATIONS_ENABLED`'s actual Railway runtime value is
similarly unverifiable from here — the rep-notification/Yaron-forward CODE
path is proven correct end-to-end once inbound processing itself succeeds
(see Regression coverage below), but whether that switch is actually set to
`'true'` in production is an operator fact, not a code fact.

Regression coverage: `test/smsClient.test.js` (the incident reproduced at
the signature-algorithm level: the real backend URL verifies, the frontend
URL never does; `webhookBaseUrl`/`webhookBaseUrlSource` precedence and
fallback-flagging); `test/systemHealthChecks.test.js` (`checkTwilio`'s new
`webhook_config`/`recency`/`delivery_failures` fields, including graceful
degradation on a DB failure); `crm-frontend/src/pages/SystemHealth.test.jsx`
(the warning banner renders only when falling back, never when
`TWILIO_WEBHOOK_BASE_URL` is correctly set); real-Postgres
`test/integration/sms.int.test.js` (a signature failure on either webhook
route is durably recorded with the exact expected URL and extracted
MessageSid/From; a correctly-signed request never writes a rejection row;
`getInboundWebhookHealth` reflects both). Found and fixed in the same pass:
`test/integration/smsReplyNotifications.int.test.js`'s own fake Twilio
client stub was missing the two relocated functions entirely, which made
`routes/sms.js`'s inbound handler throw before ever reaching
`handleInboundMessage` — silently swallowed as an empty-TwiML 200 — failing
2 of that file's 4 tests with no obvious connection to this change; fixed by
adding the two functions to that file's stub (the same stub shape
`test/integration/sms.int.test.js` already needed).

## SMS reply-notification visibility, out-of-order status callbacks, and a duplicate-notification race (October 2026, fixed)

**SUPERSEDED (November 2026) — read "SMS reply notifications: email-only, Yaron SMS forward retired" below first.** This section's `forwardToYaronBestEffort`/`SMS_REPLY_FORWARD_TO` design (Symptom 1 and bug #2 below) was removed entirely in a revised notification-design decision — inbound replies now notify exclusively by email. Kept here as the historical record of the out-of-order-callback fix and the `scripts/reconcileSmsMessageStatus.js` tool, both of which are unaffected and still current.

Following the previous incident's fix (inbound replies now actually reach
the backend), a real production report surfaced two further symptoms on the
SAME lead/thread, neither a consent/quiet-hours issue: (1) an inbound
customer reply ("What?") was correctly stored and displayed as Received in
the Text Message tab, but Yaron reported receiving no notification or SMS
copy on his personal phone; (2) an earlier outbound message ("test") stayed
displayed as Sent/Queued indefinitely, never progressing to Delivered.

**Symptom 1 — Yaron notification — root cause is configuration, not code.**
Per "Automated appointment SMS" above, an inbound reply's rep-notify and
Yaron-forward side effects are independently gated by
`SMS_REPLY_NOTIFICATIONS_ENABLED` (the rep's email via
`notifyAssignedRep`/`notifyUnmatchedForReview`) and, inside that same gate,
`SMS_REPLY_FORWARD_TO` (the mandatory-per-spec SMS copy to Yaron via
`forwardToYaronBestEffort`) — there is no third, in-app notification
mechanism anywhere in this codebase for an SMS reply. The code path itself
was already built and tested in the prior SMS work; the absence of a
notification means one or both env vars are not actually set to their
"on" values in the live Railway environment, which this environment has no
access to confirm or change. **New observability** (so an operator can
check this without raw Railway env var access):
`lib/systemHealthChecks.js#checkTwilio` now reports a `notification_config`
block — `reply_notifications_enabled` (mirrors
`smsReplyNotify.replyNotificationsEnabled()`) and `yaron_forward_configured`
(whether `SMS_REPLY_FORWARD_TO` is set) — never the destination number
itself. `crm-frontend/src/pages/SystemHealth.jsx` renders both as a plain
Enabled/Disabled-with-reason line on the SMS card. Until that card shows
both as Enabled, treat Yaron's notification as not yet armed in production,
not as broken code.

**Symptom 2 — stuck outbound status — most likely a casualty of the prior
incident, now has a catch-up tool.** A message sent before the
`TWILIO_WEBHOOK_BASE_URL` fix would have had its one and only status
callback attempt rejected for a bad signature (per the prior incident) —
and Twilio does not retry a rejected status callback indefinitely, so that
row is permanently stuck at whatever status it was inserted with unless
something reconciles it after the fact. **New tool**:
`scripts/reconcileSmsMessageStatus.js` (report-first,
`--apply --confirm-host=<host>` to write, mirrors the established
`auditTravelArtifacts.js`-style convention) finds every outbound
`sms_messages` row still in a non-terminal status
(`accepted`/`queued`/`sending`/`sent` — `sent` is NOT Twilio-terminal, it
can still become `delivered`/`undelivered`) older than a grace window
(default 10 minutes, `--minutes=N`), calls Twilio's real Message resource
(`lib/smsClient.js#getMessageStatus`, a new read-only GET — never sends
anything) for each one's `twilio_sid`, and with `--apply` writes the real
current status back via the SAME `normalizeSmsStatus`/known-status handling
`handleStatusCallback` already uses, so a status Twilio has introduced
since this code shipped still degrades safely rather than violating the
DB check constraint. **Not run against production from this environment**
(no `DATABASE_URL`/Twilio credential access here) — running this script
(report-only first, then `--apply` if it confirms the "test" message is
really stuck) against production is the remaining operator action for this
symptom; the code path that will fix it once run is built and tested.

**Two additional bugs found by code audit while investigating, both fixed
proactively because they bear directly on the acceptance criteria ("no
duplicate notifications", "status accurately reflects Twilio delivery")
even though neither was the literal reported symptom:**

1. **Out-of-order/duplicate status-callback regression**
   (`lib/smsService.js#handleStatusCallback`): Twilio does not guarantee
   callback delivery order, so a delayed earlier-stage callback (e.g. a
   slow `sending` arriving after a `delivered` already landed) could
   previously overwrite a message's status backward, making a genuinely
   delivered message appear to regress to an earlier state. Fixed with
   `OUTBOUND_STATUS_RANK` (accepted < queued < sending < sent <
   {delivered,undelivered,failed,canceled}, the four terminal
   outcomes sharing one rank, since none supersedes another): a callback
   whose status ranks lower than the row's current status is logged and
   ignored (`COALESCE` keeps the existing, more-advanced status); a
   forward transition or a different terminal outcome is still applied
   normally. `error_code`/`error_message` are still recorded from every
   callback regardless, since those are diagnostic, not a status
   regression.
2. **Duplicate-notification race in inbound message insertion**
   (`lib/smsService.js#handleInboundMessage`/`insertInboundMessage`): the
   prior implementation's existence check (a SELECT by `twilio_sid`) and
   insert (`INSERT ... ON CONFLICT (twilio_sid) DO NOTHING RETURNING *`)
   were separate steps; under genuine concurrent delivery of the same
   webhook (Twilio's own documented at-least-once retry behavior), both
   requests could see "no existing row," both attempt the insert, and the
   loser's `ON CONFLICT DO NOTHING RETURNING *` would correctly return no
   row — but the code at the time didn't handle that outcome, risking the
   loser treating it as a fresh message and double-firing
   `notifyAssignedRep`/`forwardToYaronBestEffort`. Fixed by re-querying the
   row by `twilio_sid` whenever the INSERT's `RETURNING` comes back empty,
   and reporting `duplicate: true` with the winning row in that case —
   `routes/sms.js`'s caller only fires the notification side effects when
   `duplicate` is false, so the race can no longer double-notify. The
   function was split into `handleInboundMessage` (existence check +
   delegate) and exported `insertInboundMessage` (the insert path alone)
   specifically so a test can plant a competing row directly and force the
   `ON CONFLICT` branch deterministically — a real `Promise.all` race
   proved too fast/reliable against local Postgres to trigger the specific
   internal window on demand, so that version is kept only as a secondary
   sanity check, not the primary regression proof.

Regression coverage: `test/smsService.test.js` (`OUTBOUND_STATUS_RANK`
shape/ordering, pure); `test/smsClient.test.js` (`getMessageStatus`
success/failure/config-missing, pure, confirms it only ever GETs); `test/
systemHealthChecks.test.js` (`notification_config`'s both-off/both-set/
partial shapes, never leaking the destination number);
`crm-frontend/src/pages/SystemHealth.test.jsx` (the new notification_config
card, including the never-shows-the-number assertion); real-Postgres
`test/integration/sms.int.test.js` (the out-of-order guard: a late
earlier-status callback ignored, a genuine forward transition applied, a
different terminal-status correction applied; the race fix: a row planted
directly, then `insertInboundMessage` called against the same
`twilio_sid`, proven to report `duplicate: true` with the pre-existing row
and never create a second one — verified to fail without the fix and pass
with it); `test/integration/reconcileSmsMessageStatus.int.test.js` (report
mode, `--apply` with correct/incorrect `--confirm-host`, the grace-window
and already-terminal exclusions, an unchanged-status report, a Twilio
`check_failed` row, and proof the script never calls a Twilio write
endpoint).

## SMS reply notifications: email-only, Yaron SMS forward retired (November 2026)

Revised notification-design decision, superseding the `forwardToYaronBestEffort`/
`SMS_REPLY_FORWARD_TO` mechanism introduced in "Automated appointment SMS"
and "SMS reply-notification visibility..." above. The business decided
inbound customer SMS replies should notify through the CRM's existing EMAIL
notification infrastructure only — never a second, paid outbound Twilio SMS
to Yaron's personal phone.

- **What changed**: `lib/smsReplyNotify.js#forwardToYaronBestEffort` (and
  its loop guard, its safety-note header, and its call site in
  `routes/sms.js`'s inbound webhook handler) has been REMOVED entirely —
  not merely left unconfigured. `notifyAssignedRep` (email to the lead's
  real assigned owner, via the `owners` FK) and `notifyUnmatchedForReview`
  (email to staff filtered through the EXISTING `notificationPreferences`
  `ACTIVITY` category) are UNCHANGED — they were already the correct,
  tested email path and needed no redesign.
- **How Yaron is notified now**: exactly like any other staff member — by
  email, as the lead's assigned owner (`notifyAssignedRep`) or via the
  staff `ACTIVITY` broadcast for an unmatched/ambiguous reply
  (`notifyUnmatchedForReview`, subject to his own notification preferences
  like every other staff recipient) — never via a personal-phone SMS copy.
- **Michelle's single-category policy is untouched by this change**: she
  was already correctly excluded from `notifyUnmatchedForReview`'s
  `ACTIVITY`-category broadcast (the SAME mechanism, unchanged — see
  "Michelle single-category policy" under "Important business invariants"
  below) and was never a target of the removed Yaron forward either. This
  retirement adds no new Michelle-specific logic because none was needed.
- **`SMS_REPLY_FORWARD_TO` must stay unset in production and is never
  read again** — `lib/systemHealthChecks.js#checkTwilio`'s
  `notification_config` block no longer has a `yaron_forward_configured`
  field at all (not merely `false`); a stray value left in the Railway
  environment is provably inert (see the "stray `SMS_REPLY_FORWARD_TO`"
  test in `test/systemHealthChecks.test.js`) — the feature cannot be
  silently revived by leaving old configuration in place. `SMS_REPLY_FORWARD_TO`
  was never enabled by this change and is not being enabled now.
  `SMS_REPLY_NOTIFICATIONS_ENABLED` is UNCHANGED and continues to gate the
  email path exactly as before — this flag was audited (not assumed) before
  this change and nothing about its meaning or call sites was altered.
- **No automated customer-facing SMS behavior was touched**: the booking
  confirmation and 12h/2h reminder SMS sends
  (`SMS_AUTOMATED_REMINDERS_ENABLED`), outbound manual-compose SMS, consent,
  opt-out, quiet hours, and the out-of-order status-callback guard / stuck-
  message reconciliation tool from the section above are all unmodified.
  `crm-frontend/src/pages/SystemHealth.jsx`'s SMS card now shows a single
  "Reply email notifications: Enabled/Disabled" line (the "Yaron SMS
  forward" line was removed, not merely hidden).
- Regression coverage: `test/smsReplyNotify.test.js` (the function and its
  export no longer exist; the remaining decoupled-gate test covers only the
  email path now); `test/systemHealthChecks.test.js` + `crm-frontend/src/
  pages/SystemHealth.test.jsx` (the retired field/line never reappears, a
  stray `SMS_REPLY_FORWARD_TO` is never read or rendered); real-Postgres
  `test/integration/smsReplyNotifications.int.test.js` (every inbound-reply
  scenario — unique match, redelivered webhook, ambiguous match, STOP
  keyword — proves email fires correctly and NO outbound SMS is ever sent
  as a reply notification).

## SMS reminder skip-reason persistence (`lib/reminderEngine.js#markSkippedNoRecipient`, November 2026)

**Operational-visibility gap, found during a production notification audit,
now fixed**: when `lib/reminderEngine.js`'s 12h/2h SMS claim loop skips a
reminder for a genuine, permanent reason (`no_consent`, `recipient_opted_out`,
`no_phone`, `twilio_not_configured` — whatever `lib/smsService.js`'s
`SmsError` already reported as `smsRes.reason`), `markSkippedNoRecipient`
unconditionally wrote `last_error_type = NULL` — the specific reason was
computed, logged once to the console, and then discarded. The two existing,
already-shipped read-only diagnostics (`routes/cronJobs.js`'s
`POST /diagnose-reminder-delivery` and `lib/leadDiagnostic.js`) both already
`SELECT`/return `reminder_claims.last_error_type` — they simply had nothing
useful to show for an SMS skip, only `NULL`.

**Fix**: `markSkippedNoRecipient(claimId, reason)` now takes an optional
`reason` and persists it verbatim into `last_error_type` (`last_error`
itself stays `NULL` either way — there's no human-readable message to add,
only the already-known code). The ONE call site this applies to is the SMS
loop's final, non-`quiet_hours` `else` branch —
`markSkippedNoRecipient(smsClaim.id, smsRes.reason)`. Every other call site
is **deliberately unchanged**, to keep this fix narrowly scoped to the exact
gap found:
- Email's own zero-recipient skip (`markSkippedNoRecipient(claim.id)`, no
  second argument) — unchanged, `last_error_type` stays `NULL` exactly as
  before.
- The SMS "feature not activated" branch (`SMS_AUTOMATED_REMINDERS_ENABLED`
  off, or `enabled_modules.sms` off) — no `SmsError`-based reason exists to
  report there, so it's left as `NULL`, same as before.
- The quiet-hours-exhausted ("no compliant sending window remained before
  the appointment") branch — a different, already-distinct log message;
  not changed by this pass.

No new DDL: `reminder_claims.last_error_type` is a plain `TEXT` column with
no `CHECK` constraint, added by the original `2026-08-reminder-worker-minimum.sql`
migration — safe to write any string to, no migration needed. No new
`sms_messages` row is ever created for a skip (that table only ever
records a message that actually reached Twilio) — the SMS conversation view
continues to show real messages only. Claim keys, the dedup/lease
primitives, quiet-hours retry handling, and reschedule/cancellation safety
are all completely untouched — this is purely a "persist a value already
in hand" change on the terminal-skip path.

Regression coverage: `test/reminderEngineSmsSkipReason.test.js` (new — direct,
DB-stubbed proof of the exact SQL/params for each of the four named reasons
plus the unchanged no-reason/email case, and a source-level proof that every
other call site, and the successful-send path, are untouched);
`test/reminderEngineQuietHoursDeferral.test.js` (pre-existing source-level
test updated to match the call site's new, correct signature — its intent,
"stays terminal, never retried," is unchanged).

## Appointment Notification Diagnostics — admin-only CRM panel (November 2026)

**Problem solved**: the only way to trace a specific appointment's actual
reminder-delivery outcome was `POST /api/v1/cron/diagnose-reminder-delivery`,
gated by `X-Worker-Secret` — not reachable from the CRM, and not something
the frontend should ever be given (exposing `WORKER_SECRET` to the browser
is never acceptable). This section adds the same underlying read-only
diagnostic directly into the CRM, authenticated with the admin's own
existing JWT, never the worker secret.

- **`lib/reminderDeliveryDiagnostics.js`** (new) is the shared, purely
  read-only (every query is a `SELECT`) logic module:
  - `getReminderDeliveryDiagnostics({ lead_id, name })` is the **exact**
    pre-existing query/response logic, extracted verbatim out of
    `routes/cronJobs.js`'s `POST /diagnose-reminder-delivery` handler — that
    route's external contract (request shape, response shape, the 400
    pre-check for a missing `lead_id`/`name`) is byte-for-byte unchanged;
    it now just calls this function instead of inlining the same queries.
  - `getAppointmentNotificationDiagnostics(leadId)` is new: resolves a real
    `leads.id` to the SAME reminder-identity formula
    `lib/reminderProjection.js#reminderIdFor` uses
    (`external_ref || id`) for `reminder_claims`/`reminder_leads` lookups,
    while querying `sms_messages` by the real `leads.id` directly (its own
    FK, independent of `external_ref`) — the two tables are keyed
    differently, and conflating them would silently return nothing for any
    lead with an `external_ref` (website/Meta-sourced leads).
  - `classifyClaimRow()`/`classifyConfirmationSms()` turn a
    `reminder_claims` row (plus, for SMS, the matching `sms_messages` row)
    into one of exactly: `sent`, `delivered` (SMS only — Gmail has no
    delivery tracking in this codebase, so email never claims more than
    `sent`), `failed`, `skipped` (with its `last_error_type` reason when
    recorded — see the SMS skip-reason persistence fix above; an older,
    pre-fix skip explains itself as "not recorded" rather than guessing),
    `pending_retry` (the existing `quiet_hours` retryable state), `not_yet_due`,
    or `no_record / not verified`. **A missing claim row is NEVER reported
    as "skipped"** — only as `not_yet_due` (its target time hasn't passed)
    or `no_record` (it has, but nothing was ever recorded) — exactly the
    distinction a human would otherwise have to work out by hand.
- **`routes/reminderDiagnostics.js`** (new) — `GET /api/v1/leads/:id/reminder-diagnostics`,
  gated by the CRM's own `requireAuth` + `requireAdmin` (identical
  convention to `routes/systemInfo.js` and every other admin-only route in
  this codebase) — never the cron route's `X-Worker-Secret`, and the
  frontend never calls that worker-secret route at all.
- **Frontend**: `crm-frontend/src/components/ReminderDeliveryDiagnosticsPanel.jsx`
  — a collapsible, on-demand ("Check" button, never auto-run on page load)
  panel rendered **admin-only** (`currentUser?.role === 'admin'`, matching
  the existing `AdminCalendarRepairButton` convention) in Lead Detail,
  directly below the existing `AppointmentReminderPanel` (desktop left
  column) and alongside the existing admin calendar-repair control (mobile
  integrations tab). Shows the appointment's resolved date/time, current
  SMS consent state, and all eight notification rows — the five email
  windows (48h/24h/12h/2h/30min) plus SMS confirmation/12h/2h — each with
  its classified outcome and, for a skip, its exact reason.
- **Purely read-only, end to end**: no write of any kind anywhere in this
  feature — confirmed by a source-level regression test asserting every
  SQL template literal in `lib/reminderDeliveryDiagnostics.js` is a
  `SELECT`. Cannot send a message, change consent, or modify any record.
- Regression coverage: `test/reminderDeliveryDiagnostics.test.js` (every
  classification branch, the read-only-SQL source guard, the
  `reminderIdFor`-consistent id-resolution source guard, the unchanged
  lead-not-found behavior); `test/reminderDiagnosticsRoute.test.js`
  (HTTP-level — delegates correctly, 401 without auth, 500 on a thrown
  error, the route's `requireAuth`+`requireAdmin` wiring, the pre-existing
  cron route's unchanged 400 pre-check and delegation, and that the
  frontend never references the worker-secret endpoint or `WORKER_SECRET`);
  `crm-frontend/src/components/ReminderDeliveryDiagnosticsPanel.test.jsx`
  (on-demand-only fetch, the full outcome-mix render, not-found and
  error states, never showing a send confirmation before data loads).

### Production incident: `reminder_diagnostics_failed` on every "Check" click with an appointment (November 2026, fixed)

**Production report**: clicking "Check" on the panel above returned
`reminder_diagnostics_failed` for a lead with a scheduled appointment.

**Root cause, reproduced directly against a real migrated Postgres schema
(not guessed)**: `getAppointmentNotificationDiagnostics`'s very first query
selected `leads.assigned_rep` — a column that **does not exist on `leads`
at all**. `assigned_rep` only exists on `reminder_leads`/`deals`; `leads`
ownership is exclusively via `owner_id` (a FK to `owners`), resolved
everywhere else in this codebase (`routes/leads.js#serializeLead`) via a
`LEFT JOIN owners`, never a direct column. This query failed with Postgres
error `column "assigned_rep" does not exist` on **every** call, for any
lead, not only ones with an appointment — the reported repro (a lead with a
scheduled appointment) was simply the first case tried. A second, latent
bug one query later would have surfaced immediately after fixing the
first: the appointment lookup selected `appointments.appointment_type`,
which likewise does not exist — `appointments` stores
`appointment_type_id` (a FK to `appointment_types`), resolved to a
human-readable name via a `LEFT JOIN`, the exact pattern
`lib/leadDiagnostic.js` already uses for the same table.

**Why PR #57's CI never caught this**: every existing test for this module
stubs `db/client.query` to return canned rows (see
`test/reminderDeliveryDiagnostics.test.js`'s `stub()` helper) — a stub can
never catch a column that doesn't exist in the real schema, and CI's
backend job runs with no `DATABASE_URL` at all (see
`.github/workflows/ci.yml`'s own header comment), so no test in that run
ever executed this function's SQL against a real database. This is a
structural gap, not specific to this feature: any new query in this
codebase is exactly as exposed unless it is also covered by a real-Postgres
`test/integration/*.int.test.js` file.

**Fix** (`lib/reminderDeliveryDiagnostics.js`): the leads lookup now does
`FROM leads l LEFT JOIN owners o ON o.id = l.owner_id`, selecting
`o.display_name AS owner_display_name, o.email AS owner_email`, with
`assigned_rep` derived as `owner_display_name || owner_email || null` —
byte-for-byte the same precedence `routes/leads.js#serializeLead` already
uses. The appointments lookup now does
`FROM appointments a LEFT JOIN appointment_types t ON t.id = a.appointment_type_id`,
selecting `t.name AS appointment_type`. Both were reproduced failing
against a real, disposable, fully-migrated Postgres instance before the
fix and proven passing after. **Frontend, separately**: the panel's catch
block only ever showed `e.message` — the generic error *code*
(`reminder_diagnostics_failed`) the client's shared `apiCall` parser
surfaces — discarding the backend's more specific `e.data.message` (the
actual Postgres error text, in this case). Fixed to prefer
`e.data?.message`, so a future failure of this kind is immediately
diagnosable from the admin UI itself rather than requiring a Railway log
lookup; this route is admin-only and purely read-only, so showing the
underlying error text carries no credential/PII exposure.

No reminder, SMS, or email was ever sent by this investigation or fix; no
consent, claim, or any other record was modified — the bug and its fix are
both entirely confined to two `SELECT` queries' column lists.

Regression coverage: `test/integration/reminderDiagnosticsAppointment.int.test.js`
(new — real-Postgres proof: a lead with a genuine scheduled appointment now
returns 200 with the correct assigned-rep display name and appointment type
name, reproduced failing against the pre-fix code and confirmed passing
after; a lead with no appointment is unaffected; auth 401/403 unaffected);
`test/reminderDeliveryDiagnostics.test.js` (new source-level guard asserting
both joins are present and a bare, nonexistent column is never selected
again); `crm-frontend/src/components/ReminderDeliveryDiagnosticsPanel.test.jsx`
(unchanged — the existing error-path test continues to pass with the more
specific message now shown).

## CRM email notification links: centralized, validated base URL (`lib/crmUrl.js`, November 2026, fixed)

**Production incident**: a New Lead notification email's "Open Lead in CRM"
button opened `http:///leads/774d31bd-1134-4319-8298-5810dbe196a5` on mobile
when clicked — scheme present, host EMPTY. Google's own redirect
interstitial correctly flagged it "invalid url".

**Root cause**: `lib/captureAlerts.js#sendNewLeadAlert` (the New Lead email —
every intake path funnels through it) built its lead link as
`` `${crmPublicUrl || ''}/leads/${lead.id}` `` with **no fallback of its
own**, and all three of its real callers —
`routes/websiteLeads.js`, `routes/publicCapture.js`, `routes/metaWebhook.js`
(×2 call sites) — passed `process.env.CRM_PUBLIC_URL || ''`. When
`CRM_PUBLIC_URL` was unset in production, the email shipped a bare
**relative** path (`/leads/<id>`, no scheme, no host) baked directly into
its HTML. There is no "current page" inside an email to resolve a relative
`href` against, so Gmail's own link-safety/redirect wrapper rendered
exactly the reported symptom. The identical missing-fallback pattern
existed in `routes/sms.js`'s inbound-SMS-reply notification path
(`lib/smsReplyNotify.js#notifyAssignedRep`), degrading more gracefully (it
omitted the link entirely rather than emit a broken one) but still shipping
a notification with no way to open the lead at all — found while auditing
every "any other email containing a link back to CRM" per the same
investigation. Every OTHER CRM-link call site in this codebase had already
independently reinvented the same
`process.env.CRM_PUBLIC_URL || 'https://crm.ecconstructiongroup.com'`
fallback — duplicated across 8+ files, each copy a chance to be missed
exactly like `captureAlerts.js` was. A ninth, previously-undiscovered copy
of the SAME missing-fallback bug was also found and fixed in the SAME pass,
unprompted: `routes/auth.js`'s employee-invite email built its
`/accept-invite?token=...` link from `process.env.CRM_PUBLIC_URL || ''`
too — same defect class, same fix.

**Fix**: `lib/crmUrl.js` is now the ONE validated source for every CRM-link
call site. `getCrmBaseUrl()` ALWAYS returns a valid absolute `http(s)` URL
with a real host — falling back to the known production CRM URL
(`https://crm.ecconstructiongroup.com`) whenever `CRM_PUBLIC_URL` is unset,
unparsable, missing a protocol/host, or points at a blocked host
(`localhost`/`127.0.0.1`/`0.0.0.0`/`::1`, any `*.railway.internal`, any
`base44.app`/`base44.com`) — logging a warning only for the invalid/blocked
cases, never for the simply-unset case (`CRM_PUBLIC_URL` is documented as
"Recommended," not "Required"). Deliberately does NOT block a
`*.up.railway.app` domain — `lib/platformInfraProvisioning.js` legitimately
sets a brand-new multi-company installation's real `frontend_url` to
exactly that shape before a custom domain is attached (see "Multi-company
direction" below), so that is a genuine working CRM origin, not a
misconfiguration. `buildLeadUrl(leadId)` builds on top of it and returns
`null` when `leadId` is missing — every caller must omit the link/button
entirely in that case rather than ever emit a bare `/leads/` or
`/leads/undefined`. `/leads/:id` was verified (not assumed) as the real
frontend route — `crm-frontend/src/App.jsx` routes it to
`LeadDetailModern`.

Every call site that used to read `process.env.CRM_PUBLIC_URL` directly now
delegates to this module: `lib/captureAlerts.js`, `lib/smsReplyNotify.js`,
`lib/dataAccessRailway.js`, `lib/emailTemplates.js`, `lib/reminderEmails.js`,
`lib/reminderPages.js`, `lib/actionRouter.js`, `lib/crmActivityNotifier.js`,
`routes/cronJobs.js`, `lib/phoneCallReminders.js`, `lib/qbTokenManager.js`
(the QuickBooks reconnect-required admin alert), and `routes/auth.js` (the
employee-invite email AND the Google OAuth `redirect` default). The three
broken New Lead call sites (`routes/websiteLeads.js`,
`routes/publicCapture.js`, `routes/metaWebhook.js`) and `routes/sms.js`'s
inbound-SMS-reply call site no longer pass a raw env-var string at all —
`sendNewLeadAlert`'s and `notifyAssignedRep`'s second `crmPublicUrl`
argument is now an accepted-but-ignored, documented-deprecated parameter
(kept only so no caller needed its call signature changed), and the link is
unconditionally built from `lib/crmUrl.js` inside the function itself.

**Deliberately NOT touched**: `crm-frontend/src/lib/crmEmailTemplates.js`'s
`manualStaffReminderHtml` (the browser-triggered "manual reminder" email,
`crm-frontend/src/lib/emailTransport.js`'s Railway-flow path) builds its
link from `window.location.origin` — this runs IN THE BROWSER, so the
origin is always correct by construction (whoever is viewing the CRM to
click "send manual reminder" is necessarily on the right host); there is no
env-var fallback to get wrong, and it needed no fix. `routes/platformCompanies.js#sendOwnerInvite`
(multi-company owner invites) intentionally uses each company's own
per-row `frontend_url` from `platform_companies`, never the global
`CRM_PUBLIC_URL` env var — a different, already-correct mechanism, not an
instance of this bug. `lib/smsClient.js#webhookBaseUrl` reads
`CRM_PUBLIC_URL` too, but only as a documented last-resort fallback for the
Twilio webhook/status-callback BACKEND URL (a different purpose entirely —
see "SMS inbound-webhook / status-callback production incident" above) —
not a lead link, not touched here.

**CORRECTION (November 2026 CRM stabilization closure — this bullet was
stale and incorrectly claimed an active defect):** this section originally
reported `lib/qbTokenManager.js#notifyReconnectRequired` destructuring a
nonexistent `ALERT_RECIPIENTS` export off `lib/captureAlerts.js`, silently
swallowed by its own try/catch, meaning the QuickBooks reconnect-required
admin alert had likely never sent in production. **Confirmed via direct
code read that this was fixed in a later pass of this same PR** (#46) —
`notifyReconnectRequired` now resolves recipients via
`notificationRecipients.getAllStaffRecipients()` narrowed by
`notificationPreferences.filterRecipientsForCategory(...,
CATEGORIES.SYSTEM_FAILURE)` (the same mechanism every other staff
broadcast in this codebase uses — no bespoke recipient list, no reliance
on the nonexistent `ALERT_RECIPIENTS` export), links to `/integrations`
specifically via `lib/crmUrl.js`, is deduplicated per credential per
recipient per day via its idempotency key, and is best-effort (never
throws back into the refresh/revocation path that triggered it). It fires
ONLY on a genuinely revoked/non-retriable refresh (`REVOKED_CODES`, a
non-429/non-5xx refusal) — never for quota exhaustion or an ordinary
transient 429/5xx, which are recorded via `tokenStore.markError` with no
email at all, so the three failure classes (quota exhaustion, temporary
service failure, genuinely revoked credential) are correctly distinguished
by construction. Regression coverage:
`test/qbTokenManagerReconnectAlert.test.js` (6 tests) exercises the REAL,
unstubbed implementation — recipients/link/content, idempotency-key
dedup, zero-recipients no-op, and failure-is-swallowed-never-propagates —
confirmed passing. This document had not been updated to reflect that fix;
do not re-"fix" this again without first re-confirming it still exists.

### Post-login redirect now preserves the intended lead (`lib/safeReturnTo.js`)

A related gap found while auditing requirement coverage for this incident:
a user who followed a New Lead or incoming-SMS email link while logged out
was always dropped on the dashboard after signing in — `crm-frontend/src/
App.jsx`'s `auth_required` branch discarded the original URL entirely
(`<Navigate to="/login" replace />`), and every success path in
`crm-frontend/src/pages/Login.jsx` (Google SSO, email/password, and the
already-authenticated redirect) always navigated to `/` unconditionally.

Fixed by threading a validated `returnTo` path through the whole flow:
`App.jsx` now preserves the original `location.pathname + location.search`
as `/login?returnTo=<path>`. `lib/safeReturnTo.js` (backend) and
`crm-frontend/src/lib/safeReturnTo.js` (frontend, duplicated — separate
packages, no shared module boundary) are the ONE validated gate a `returnTo`
value must pass before ever being used as a redirect target — it must be a
same-origin, app-internal path starting with exactly one `/` (never
`//host/...` or `/\host/...`, both browser-recognized protocol-relative
forms, and never an absolute URL or a disguised scheme like
`/javascript:...`) — an open-redirect vector is the one thing this can
never become, since a freshly-issued session's tokens travel with it.
For the email/password path, `Login.jsx` reads `returnTo` straight back off
`window.location.search` (same page, no navigation occurred). For Google
SSO, which does a full off-site round trip through Google, the value is
carried through `routes/auth.js`'s existing `state` parameter (the same
CSRF-nonce mechanism that already carried the frontend origin) —
`GET /google` accepts an optional `?returnTo=` query param, validates it,
and embeds it in `state`; `GET /google/callback` decodes and re-validates it
(defense in depth — `state` is attacker-visible/replayable, never trusted on
faith alone) and appends it to the final `#access=...&refresh=...` hash
redirect as `&returnTo=...`; `Login.jsx`'s existing hash-token handler reads
it back and navigates there instead of always `/`.

**Permissions are unaffected by design, not by new code**: preserving the
destination never bypasses lead ownership or role restrictions — once
signed in, `LeadDetailModern`'s data fetch still goes through the normal
authenticated API, which still enforces `routes/leads.js#resolveOwnerScope`
exactly as it does for any other navigation. A `returnTo` to a lead the
signed-in user isn't authorized to see still gets that user the same 403/
scoped-empty response the API would give for any other route to it — this
needed verification, not new code.

Regression coverage: `test/crmUrl.test.js` (`getCrmBaseUrl`/`buildLeadUrl`
validation matrix — unset, empty, valid http/https, unparsable, blocked
hosts including the exact `http://` bare-scheme shape, `*.up.railway.app`
NOT blocked, missing leadId, URL-encoding); `test/captureAlerts.test.js`
(NEW — this file had zero coverage before this incident; proves the New
Lead email's link is always valid absolute HTTPS regardless of
`CRM_PUBLIC_URL`, and that the deprecated `crmPublicUrl` argument is fully
ignored); `test/smsReplyNotify.test.js` (the incoming-SMS reply email's
link is always valid, never omitted); `test/safeReturnTo.test.js` +
`crm-frontend/src/lib/safeReturnTo.test.js` (the open-redirect-rejection
matrix on both sides). **Not verified live** (no Railway/Twilio/Google
OAuth credential access in this environment): the actual rendered HTML of a
real production email (Gmail-specific link mangling can only be confirmed
by receiving one), and a full Google-SSO round trip exercising the new
`returnTo` passthrough end to end — both require live production access an
operator must perform.

## Important business invariants

- **Appointments**: no-double-booking is enforced by
  `lib/booking/appointmentWriter.js#acquireOwnerLockAndCheckConflict`
  (per-owner `pg_advisory_xact_lock` + `busy_range` overlap check, in the
  same transaction as the write). Migration 2026-33 DROPPED the old
  `EXCLUDE USING gist` constraint, so there is no DB-level guard — every
  appointment write must go through `lib/booking/bookingService.js`, which
  calls it. Never insert into `appointments` anywhere else.
- **Appointment vs Follow-Up** (`lib/booking/appointmentView.js`,
  `lib/followUp.js`): the APPOINTMENT is the lead's active `appointments`
  row — the only source for Lead Detail → Appointment, Google Calendar,
  availability blocking and customer reminders. The FOLLOW-UP is
  `leads.follow_up_*` (+ notes/status), an internal next action that never
  creates/moves/cancels an appointment. Never mirror one into the other.
  This holds for EVERY follow-up type, including `'Meeting'`: a Meeting
  follow-up never books, blocks availability, gets a 1h buffer, creates an
  appointment-style Google Calendar main/travel event, becomes a routing stop
  or triggers a customer appointment reminder — never read `follow_up_*` as a
  fallback for `appointment_*` (guarded by
  `test/meetingFollowUpNotAppointment.test.js`,
  `crm-frontend/src/components/MeetingFollowUp.test.jsx` and
  `test/integration/meetingFollowUp.int.test.js`). It DOES get its own
  separate, non-blocking Google Calendar *reminder* event — see "Follow-up
  calendar visibility" below; that is a different, additive mechanism from
  the appointment's busy/blocking calendar sync and never affects
  availability, routing, or appointment reminders.
  **Dashboard "Today's Work" double-count** (production report, lead "Roger
  Dayan"): because a lead can legitimately carry both an active Appointment
  and an independent Follow-Up, `crm-frontend/src/components/
  FollowUpsWidget.jsx` buckets them as two separate entries — correct when
  they really are two actions, wrong when the Follow-Up is just the same
  appointment recorded a second time (e.g. entered via Follow-Up / Next
  Update instead of the Appointment editor, the same root pattern
  `scripts/auditAppointmentFollowUp.js` classifies as MIRROR/MIRROR_UNPROVEN
  on the backend). Fix: `FollowUpsWidget.jsx#isFollowUpMirrorOfAppointment` —
  a DISPLAY-only check (never reads/writes the database) that suppresses the
  Follow-Up entry ONLY when it is an exact mirror of the lead's own
  Appointment: same date, same time, `follow_up_type === 'Meeting'` (a real
  Appointment is never a Phone Call), and no `follow_up_notes`. ANY
  difference — a different date, a different time, or notes present — means
  both entries still render; this is deliberately narrower than the
  backend's own MIRROR match and never auto-merges on timestamp alone. A
  genuinely independent same-day or different-day pair (the "Jamey Corey"
  shape — an appointment on one day and an unrelated future follow-up on
  another) is unaffected and still shows both. This is presentation-only: it
  does not clear, delete or modify `follow_up_*`/`appointment_*` on any
  record — a provably-safe (migration/pre-separation provenance) DATA-level
  MIRROR is still only ever cleared by `scripts/auditAppointmentFollowUp.js
  --apply`, and an unproven one only by a human-confirmed
  `--promote=<lead_id>` (DIV_OTHER) or by direct review — never automatically
  from the dashboard. Regression coverage (both shapes):
  `crm-frontend/src/components/FollowUpsWidget.test.jsx`. Verified consistent
  with `/my-day` (`crm-frontend/src/pages/MobileDayView.jsx`): that page
  never lists a Follow-Up as its own row at all (it lists Appointments only,
  for driving/routing, plus a single aggregate overdue-follow-up count), so
  it has no equivalent duplicate-row risk to begin with — both surfaces
  render at most one obligation per real event. Known narrow limitation
  (documented in `FollowUpsWidget.jsx`, not fixed): this check treats any
  active appointment as kind `'Meeting'`, same as the backend does for every
  current row, but unlike the backend it has no per-row signal for the rare,
  shrinking legacy unbuffered ("Phone Call"-kind) appointment rows — a
  same-date/time/no-notes Meeting follow-up next to one of those could be
  suppressed here where the backend's own classifier would call it
  DIVERGENT; this is display-only and never hides anything from Lead Detail,
  which always shows both records.
  Writes: `PUT /api/v1/leads/:id/appointment` vs `PUT /api/v1/leads/:id/follow-up`.
  Real-Postgres coverage: `npm run test:integration` (needs a disposable,
  migrated `TEST_DATABASE_URL`). It runs the files one at a time because
  they share one database and one global calendar-outbox queue, which each
  file drains with its own fake Google client (a parallel file could process
  another file's job); the intake concurrency suite fires its submissions
  genuinely in parallel inside the file.
- **Appointment blocking rule** (canonical, do not change): an appointment
  blocks 1h before + its duration + 1h after (12:00–13:00 blocks 11:00–14:00);
  a new appointment is checked as its own actual window against that block,
  so touching a boundary is allowed (14:00 books, 13:59 does not). The
  availability grid and the write-path conflict check apply the same rule —
  `test/integration/appointmentBufferBoundary.int.test.js` compares them slot
  by slot. A Phone Call FOLLOW-UP keeps its reminder emails (owner, this
  installation's configured staff recipients narrowed by the REMINDER
  notification-preference category, and the customer — decided, keep) but
  never blocks, buffers or travels (`test/integration/phoneCallFollowUp.int.test.js`).
  **Michelle single-category policy (superseded the old "Michelle always
  copied" behavior this bullet used to describe):** EC's
  michelle@ecconstructiongroup.com is now restricted to exactly ONE
  CRM-generated email category — a genuinely new lead — across every
  notification pathway (`lib/notificationPreferences.js#CATEGORIES`,
  seeded by `db/migrations/2026-62-michelle-single-category-notifications.sql`).
  She remains in `company_settings.notification_recipients` (so she is still
  a NEW_LEAD recipient and still a valid "staff recipient" candidate
  everywhere that category applies), but every other category — appointment,
  follow_up, reminder, overdue, estimate, invoice_payment, contract_signed,
  sold, system_failure, status_change, lead_update, activity, deal — is
  explicitly disabled for her. This is notification-only DATA, never a
  permissions/role change. `lib/crmActivityNotifier.js#ACTION_CATEGORIES`
  maps every admin-activity action to a category;
  `lib/phoneCallReminders.js`, `lib/actionRouter.js` (reschedule-request
  recipient) and `routes/cronJobs.js`'s `/notify-crm-activity` were the
  staff-broadcast call sites that still used an unfiltered recipient
  resolver (`getPrimaryRecipient()`/`getRecipients()`) when this policy was
  added — now all narrowed via
  `notificationPreferences.filterRecipientsForCategory()`, same as every
  other staff broadcast (`test/notificationPreferenceCoverage.test.js`'s
  structural guard only catches `getAllStaffRecipients()` callers, not
  these two unfiltered-resolver shapes — review a new staff-facing email by
  hand for the same gap, not just by running that guard).
- **Google Calendar attendee membership is NEVER gated by an email
  notification preference (PERMANENT RULE, production incident fix)**:
  Michelle reported appointments previously visible on her Google Calendar
  — including ones expected that day — had disappeared. Root cause:
  `lib/booking/calendarOutbox.js`'s `enqueueCreate`/`enqueueUpdate` (real
  Appointments) and `lib/booking/followUpReminders.js`'s Meeting
  follow-up representation both computed the Google Calendar event's staff
  attendee list via `notificationPreferences.filterRecipientsForCategory(...,
  CATEGORIES.APPOINTMENT / CATEGORIES.FOLLOW_UP)` — the SAME mechanism that
  decides whether a staff member receives a CRM-generated EMAIL. This was
  dormant (every staff member had every category enabled) until the
  Michelle single-category policy above correctly disabled her
  `appointment`/`follow_up` EMAIL categories, at which point it ALSO
  silently dropped her from the Google Calendar invite's attendee list for
  every appointment/meeting-follow-up created or updated afterward —
  removing an attendee from an updated Google event removes the event from
  their calendar entirely, and a newly created event simply never reached
  her. Fixed by decoupling the two concerns completely: calendar attendee
  membership is now ALWAYS `lib/notificationRecipients.js#getAllStaffRecipients()`
  UNFILTERED, in both files — `notificationPreferences` governs EMAILS
  only (every genuine staff-broadcast email call site —
  `lib/crmActivityNotifier.js`, `lib/actionRouter.js`, `lib/reminderEngine.js`,
  `lib/reminderNotifications.js`, `routes/emails.js`,
  `lib/phoneCallReminders.js` — is untouched by this fix and still
  correctly filters). `test/notificationPreferenceCoverage.test.js`'s
  structural guard (every `getAllStaffRecipients()` caller must also call
  `filterRecipientsForCategory()` in the same file) now carries an explicit,
  documented exception for these two files — they build a calendar
  ATTENDEE list, never an email recipient list, so the guard's premise does
  not apply to them. A one-time, report-first/`--apply`-gated restoration
  tool, `scripts/auditCalendarAttendeeOmissions.js`, finds any active
  appointment whose most-recently-sent Google Calendar payload is missing a
  currently-configured staff recipient (generalized beyond Michelle — it
  checks every configured staff recipient, since the same bug could have
  silently affected anyone whose category was ever disabled while it
  existed) and, only with `--apply`, re-enqueues a corrective `update_main`
  through the exact same (now-fixed) canonical path, re-inviting the
  previously-omitted staff member to the existing event — never
  cancels/recreates/deletes anything, and never touches a
  completed/cancelled/no_show/rescheduled appointment. Real-Postgres
  coverage: `test/integration/calendarAttendeesIgnoreEmailPreferences.int.test.js`
  (proves the live create/update/meeting-follow-up paths are now immune —
  confirmed to fail against the pre-fix code before verifying the fix makes
  it pass) and `test/integration/auditCalendarAttendeeOmissions.int.test.js`
  (the restoration tool's report-only/`--apply`/idempotent-re-run behavior).

  **IMPORTANT LIMITATION of the DB-only audit mode (found when a production
  run reported `omission_count=0` while the incident was still visibly
  ongoing)**: the default mode of `scripts/auditCalendarAttendeeOmissions.js`
  only inspects `calendar_outbox.payload` — the request body WE most
  recently wrote to OUR OWN DATABASE. A clean result proves only that the
  last row we wrote for every active appointment lists every staff member;
  it does NOT prove that row was ever actually delivered to Google (the
  outbox row's own `status` could still be `'pending'`/`'failed'`/`'dead'` —
  the default mode never surfaces this), nor that Google's live event
  currently reflects it — our write and Google's resulting state can
  diverge. **`--verify-live`** (new) closes this gap: for every active
  appointment with a `google_event_id`, it calls the live Google Calendar
  API (`googleCalendarClient.getEvent` — the same function
  `reconcileSyncedAppointments` already uses) and compares Google's ACTUAL
  CURRENT attendees against every configured staff recipient, independent
  of what our database claims was sent — distinguishing three outcomes per
  appointment: `attendee_missing` (event exists, live attendees really are
  short a staff member), `event_missing` (the event no longer exists on
  Google at all — a different, more serious class of problem), and
  `check_failed` (the live API call itself failed — never conflated with a
  real omission, same "API failure is not proof of deletion" philosophy as
  `reconcileSyncedAppointments`). Read-only — calls only `getEvent` (a GET),
  never create/update/cancel — so it needs no `--confirm-host`. Separately,
  a genuine, documented, NOT-yet-addressed risk found while investigating
  this: `lib/booking/googleCalendarClient.js#updateEvent` (used for every
  `update_main`/`update_travel` outbox action, including this restoration
  tool's own `--apply` corrective update) never passes Google's
  `sendUpdates` parameter at all, unlike `createOrUpdateEvent`'s explicit
  `sendUpdates=all` support on first creation — a plausible, code-confirmed
  reason a corrective re-add of a previously-removed attendee might not
  properly (re)notify/resurface the event for them. Deliberately NOT fixed
  in the same pass: doing so for every routine `update_main` (not just a
  one-time correction) would also make the CUSTOMER — also an attendee on
  every main event — receive a notification email on every single ordinary
  appointment edit, a real customer-facing behavior change requiring its
  own explicit product decision, not a silent side effect of a staff-
  visibility bug fix. Real-Postgres coverage:
  `test/integration/auditCalendarAttendeeOmissionsLiveVerify.int.test.js`
  (all three outcomes, and proof it never calls a write method on the fake
  Google client) and a CLI-wiring test in
  `auditCalendarAttendeeOmissions.int.test.js` (confirms `--verify-live`
  degrades to `check_failed` per row rather than crashing when Google
  credentials are unavailable).

  **Historical forensics tool (production run showed `--verify-live`
  omission_count=0, but the incident was not considered resolved on that
  basis alone)**: a clean `--verify-live` result only covers CURRENTLY
  ACTIVE appointments — by design, since only an active appointment is
  something a corrective `--apply` could still fix. It says nothing about
  appointments that are now completed, cancelled, rescheduled/superseded,
  or that never got a `google_event_id` at all during the incident window,
  nor does it distinguish a legitimate terminal-lost cancellation from one
  needing review. `scripts/auditCalendarIncidentHistory.js` fills this
  gap — **pure read-only, no `--apply` flag exists in this script at all**
  (it issues no SQL besides `SELECT` and calls no Google API at all, so it
  cannot send an invitation, cancel, or update anything):
  `node scripts/auditCalendarIncidentHistory.js [--since=2026-10-16] [--until=2026-10-20] [--limit=500] [--json]`.
  Reports: (1) `coverage` — the TRUE total count of currently-active
  appointments (synced vs. never-synced), so a prior `--verify-live` run's
  own `--limit` can be checked against the real total rather than assumed
  sufficient; (2) every appointment created OR updated in the window,
  classified as `active` / `completed` / `no_show` / `rescheduled_superseded`
  / `cancelled_terminal_lost` (a cancellation whose lead's status is in
  `TERMINAL_LOST_STATUSES` AND has a matching "Lead marked `<status>`"
  activity note near the same time — note `bookingService.cancelAppointment`'s
  `actor` is always a human email either way, for the terminal-lost
  auto-cancel included — see `routes/leads.js`'s `cancelActiveAppointmentsForTerminalLost`
  call sites — so `actor` alone can never distinguish a legitimate
  automated cancellation from a manual one; the activity note is the one
  reliable signal) or `cancelled_needs_review` (cancelled without that
  signature — not necessarily a bug, just not explained by the terminal-
  lost automation, so a human should read its attached
  `appointment_events` trail); (3) `attendee_history` — for every window
  appointment that ever had a `google_event_id`, replays its FULL
  `calendar_outbox` `create_main`/`update_main` payload history in order
  and flags, per configured staff recipient, a genuine mid-flight
  attendee removal (present in an earlier payload, absent from a later
  one, before any cancellation) with the exact timestamp — explicitly
  never conflated with a full event cancellation, which is its own,
  separate classification above, not an "attendee removal"; (4)
  `without_google_event_id` — appointments that never synced to Google at
  all, a different gap class entirely. Real-Postgres coverage:
  `test/integration/auditCalendarIncidentHistory.int.test.js` (all five
  classification/analysis shapes against real Postgres fixtures) plus pure
  unit tests for the classification/analysis functions in
  `test/auditCalendarIncidentHistory.test.js`.

  **Unsynced-active breakdown (production run showed `total_active=879`,
  `total_active_synced=574`, `total_active_unsynced=305`)**: that single
  number cannot say whether the 305 are expected, historical debt, or an
  active ongoing failure — `scripts/auditUnsyncedActiveAppointments.js`
  (pure read-only, no `--apply`, only `SELECT`, never calls the Google
  Calendar API) classifies every currently-active appointment with no
  `google_event_id` into: `legacy_phone_call` (by design — a legacy
  unbuffered Phone Call row never gets a main event at all, per
  `enqueueCreate`/`enqueueUpdate`'s own early-return — not a sync gap of any
  kind); or, for a real Meeting/Site-Visit, `never_enqueued` (zero
  `calendar_outbox` create_main/update_main rows ever — most likely created
  while `google_calendar` was disabled, or predating the outbox system),
  `queued_not_yet_processed` (`calendar_sync_status` still `pending`/
  `processing` with outbox history — expected to be near-zero on anything
  more than a few minutes old), `retrying` / `failed` (a genuine, currently
  or permanently failing sync — ACTIONABLE), or `synced_anomaly`
  (`calendar_sync_status='synced'` with a still-NULL `google_event_id` —
  should be impossible; never folded into a normal bucket if found). Also
  reports an `created_at` age-bucket distribution of the unsynced set and
  `outbox_status_counts_global` (every `calendar_outbox` row by status,
  across the whole table) — the worker-processing visibility
  `auditCalendarIncidentHistory.js` does not surface at all.
  `node scripts/auditUnsyncedActiveAppointments.js [--limit=2000] [--json]`.
  Real-Postgres coverage: `test/integration/auditUnsyncedActiveAppointments.int.test.js`
  (every classification bucket, including the should-be-impossible
  `synced_anomaly` case) plus pure unit tests in
  `test/auditUnsyncedActiveAppointments.test.js`.
- **A Phone Call is never an appointment.** Only a real Appointment / Site
  Visit is an `appointments` row. `bookingService` refuses a Phone Call
  (`422 phone_call_is_follow_up`, incl. rescheduling a legacy unbuffered Phone
  Call row); `PUT /leads/:id/appointment` with `appointment_type: 'Phone Call'`
  and public capture's Phone Call appointment are saved as the lead's Phone Call
  FOLLOW-UP instead (a legacy Phone Call booking on the lead is cancelled; a
  Site Visit is untouched), and a missing `appointment_type` on a lead with a
  legacy Phone Call row is a 400, never a silent Site Visit. The Appointment
  editor offers no Phone Call kind.
- **Follow-up calendar visibility = one non-blocking reminder, for EVERY
  follow-up type (PERMANENT RULE)** (one canonical classification:
  `lib/booking/phoneCallModel.js#isActiveFollowUpReminder`,
  `CALENDAR_REMINDER_FOLLOWUP_TYPES = FOLLOW_UP_TYPES`). This was originally
  Phone-Call-only; it was generalized to cover Phone Call, Meeting, Text,
  Email and Other identically after a production report
  (lead "Jamey Corey") showed a Meeting follow-up with no Google Calendar
  presence, which was then-current, documented, intentional behavior — not a
  bug — until this rule superseded it. The lead's active, timed follow-up
  (any type) is the ONLY source; the calendar worker reconciles it
  (`lib/booking/followUpReminders.js`, state in
  `followup_calendar_reminders`, including its `followup_kind` column) to
  exactly one Google event per lead — deterministic id (per lead +
  generation), `transparency: transparent`, private
  `ec_kind=followup_reminder`, `ec_blocking=false`, `ec_followup_kind`
  reflecting the actual type (e.g. `meeting`, `phone_call`), summary/
  description reflecting the actual type (e.g. `Meeting: <name>`), owner as
  the only attendee, no travel. Reschedule / reassignment / note edits /
  **retype** all update the SAME event in place (retyping while still active
  — e.g. Phone Call → Email — never removes it, only relabels it); completed
  / cleared / deleted removes it (a past one is kept as history). This stays
  fully independent of the Appointment (which remains busy/blocking, synced
  separately by `lib/booking/calendarOutbox.js`) — neither path ever
  overwrites, clears, moves or completes the other. Availability ignores the
  reminder by the private marker (`isNonBlockingCrmGoogleEvent`), never by
  title or Google free/busy alone; external Google events keep blocking.
  Legacy Phone Call appointment rows never get a main/travel event
  (`enqueueCreate/enqueueUpdate`, worker backstop,
  `reconcileSyncedAppointments`), their old Google events are dropped from
  availability by `ec_appointment_id` (`dropLegacyPhoneCallWindows`), and
  active future ones are moved onto the lead's follow-up by
  `lib/booking/legacyPhoneCallConversion.js` (backed up in
  `legacy_phone_call_conversions`; different active follow-up / closed lead →
  `ambiguous`, untouched; undo: `scripts/revertLegacyPhoneCallConversion.js`,
  report-only unless `APPLY=1`). Live aggregate proof (no PII, now
  type-agnostic though its JSON field names keep their original
  `phone_call_*` spelling for API stability): admin-only
  `GET /api/v1/system/phone-calls` (+ `/phone-calls/ambiguous`, read-only
  provenance of ambiguous rows) — `routes/systemHealth.js`; auth = CRM admin
  JWT or the website repo's private `final-verify.yml` GitHub OIDC identity
  (`lib/systemHealthAuth.js`). Real-Postgres coverage:
  `test/integration/phoneCallCalendarReminder.int.test.js` (including case N,
  the Meeting-type proof, and case H, the retype-keeps-the-event proof).
- **Driving / Travel Time** exists only for an ACTIVE Site Visit —
  `lib/booking/appointmentKind.js#travelAllowed`, checked in
  `calendarOutbox.enqueueCreate/enqueueUpdate` AND again by the worker before
  it creates/updates a queued travel event (`skipped: travel_not_allowed` /
  `stale_slot`). A successful `cancel_travel` clears
  `google_travel_event_id`; the travel event never sets the appointment's sync
  status. Historical invalid travel events: `scripts/auditTravelArtifacts.js`
  (report-only by default; `--apply --confirm-host` only queues `cancel_travel`
  for provably invalid UPCOMING artifacts). Real-Postgres coverage:
  `test/integration/phoneCallNeverAppointment.int.test.js`,
  `test/integration/auditTravelArtifacts.int.test.js`.
- **`qb_invoice_sale_map`**: `crm_sale_id` is the ONLY ownership boundary
  for a QuickBooks invoice, and a mapping is NEVER reassigned once created
  (`ON CONFLICT DO NOTHING`). Never resolve invoice ownership by amount,
  customer, or date.
- **Terminal-lost transition (PERMANENT RULE, production bug fix,
  generalized after a second production bug)**: the moment a lead's status
  changes TO any value in `lib/leadStatus.js#TERMINAL_LOST_STATUSES` (the
  actual edge, never re-fired on a later edit that merely leaves it there,
  and never re-fired when moving BETWEEN two terminal-lost statuses —
  `lib/leadStatus.js#isEnteringTerminalLostStatus`), from EVERY write path
  that can set `leads.status` (`routes/leads.js`'s `PUT /:id` and
  `PUT /by-external/:externalRef` — the only two; verified no other route
  writes this column), two things happen atomically with the status write
  itself: (1) the lead's follow-up is force-cleared (same `normalizeFollowUp({})`
  semantics as `PUT /:id/follow-up`'s own clear, including the two fields —
  `follow_up_notes`/`follow_up_status` — that aren't even in
  `UPDATABLE_FIELDS`/`CRM_FIELDS`), overriding anything the SAME request body
  tried to set; (2) post-commit (cannot run inside that transaction —
  `bookingService.cancelAppointment` owns its own transaction, audit row and
  durable Google Calendar outbox enqueue), every appointment still
  `'scheduled'`/`'confirmed'` for that lead — regardless of whether its start
  time is in the past (CLAUDE.md's own appointment-status rule: never infer
  "completed" from a past start time, only the row's own status decides) —
  is cancelled through the canonical `bookingService.cancelAppointment`,
  never a second/raw cancellation path. A genuinely `'completed'`/`'no_show'`/
  `'cancelled'`/`'rescheduled'` appointment is NEVER touched — no version
  bump, no calendar call, preserved exactly as history. Clearing the
  follow-up + cancelling the appointment together empty `reminder_leads`'s
  projection (`lib/reminderProjection.js#syncLeadToReminders`'s own
  `hasDates` check), which is the SAME table BOTH `lib/reminderEngine.js`
  (appointment reminders) and `lib/phoneCallReminders.js` (phone-call
  reminders) read via `lib/crmRepository.js#listEligibleLeads` — so this one
  mechanism silences every reminder engine with no per-engine special-casing,
  and `lib/booking/followUpReminders.js`'s own desired-state reconciliation
  (already covers "follow-up cleared" as one of its four removal triggers)
  removes the non-blocking follow-up calendar event with no code change of
  its own. Defense-in-depth beyond the primary fix (for leads that were
  ALREADY terminal-lost before this shipped, or any future projection-sync
  bug): `lib/crmRepository.js#listEligibleLeadsPostgresProd` LEFT JOINs back
  to `leads` and excludes every `TERMINAL_LOST_STATUSES` value directly
  (fails OPEN — keeps the row — when the join can't resolve a lead, same
  "never silently drop a real notification" philosophy as
  `lib/notificationPreferences.js`);
  `lib/booking/calendarOutbox.js#reconcileSyncedAppointments`'s `isLostDnq`
  guard now imports `isTerminalLostStatus` from the same shared module
  (rather than hardcoding its own separate status list), so a missing
  Google event is never recreated for any terminal-lost lead; `routes/
  cronJobs.js`'s `/notify-status-change` and `/send-project-status-email`
  (unused by any in-repo caller today, but a documented automation entry
  point) both read the lead's CURRENT `leads.status` fresh and skip sending
  if `isTerminalLostStatus(lead.status)`, never trusting a caller-supplied
  `old_status`/`new_status` param instead. Reopening a terminal-lost lead
  (status changes AWAY from every value in the set) is deliberately a no-op
  here — it NEVER auto-restores the cancelled appointment or the cleared
  follow-up; only an explicit new reschedule/follow-up afterward resumes
  normal reminder projection.

  **Root-cause correction (production bug, lead "Rita Wilcher")**: this
  rule originally (first shipped version) matched ONLY the literal string
  `'Closed Lost'`. That literal is unreachable through any live, current UI
  status control — it is absent from
  `crm-frontend/src/lib/design-system.js#STATUS_STYLES` (that file's own
  header calls it "the one canonical source" for status values),
  `LeadDetailModern.jsx`'s `STATUSES` dropdown, and `KanbanBoard.jsx`'s
  `STATUS_COLUMNS`. The status a user actually sets when a lead is dead is
  `'Lost'` — so the original fix never fired for the overwhelmingly common
  real-world case, which is exactly what happened to lead Rita Wilcher: her
  appointment was cancelled before the scheduled meeting and her lead was
  marked `'Lost'`, but the CRM calendar still showed the meeting and its
  Driving/Travel Time blocks, and the appointment card still offered
  Done/Reschedule, because none of this rule's logic had run. Fixed by
  generalizing `lib/leadStatus.js` from a single literal to
  `TERMINAL_LOST_STATUSES = ['Lost', 'Closed Lost', 'DNQ', 'Cancelled']`
  (matching pre-existing precedent already present elsewhere in this
  codebase treating these as equivalent: `MobileDayView.jsx`'s
  `excluded`/`excludedForOverdue` arrays, `LeadBreakdown.jsx`'s
  `'closed-lost'` bucket listing both `'Lost'` and `'Closed Lost'`,
  `scripts/reconcileGoogleContactsLive.js`'s exclusion list). Deliberately
  excludes `'Sold'`/`'Won'` (positive outcomes — a post-sale appointment can
  be legitimate), `'Duplicate'` (owned by the separate lead-merge subsystem),
  and `'Archived'`/`'Closed'` (not confirmed reachable via any live UI
  control today — tracked as an open item, not guessed into the set). The
  deprecated `isEnteringClosedLost`/`CLOSED_LOST_STATUS` names are kept as
  backward-compatible aliases (now backed by the generalized set) so no
  caller silently keeps missing the common case.

  **Historical backfill**: leads that were already in a terminal-lost status
  before this rule existed (or before it was generalized beyond the single
  `'Closed Lost'` literal) may still carry a stale active appointment and/or
  a stale follow-up that no live write path will ever revisit on its own.
  `scripts/remediateTerminalLostLeadAppointments.js` is the report-first
  (`--apply --confirm-host=<host>` to write), idempotent, re-runnable
  catch-up: it finds every lead whose current status is in
  `TERMINAL_LOST_STATUSES` that still has an active appointment and/or a set
  follow-up (an unconditional bug per this rule — never an ambiguous judgment
  call the way `scripts/auditAppointmentFollowUp.js`'s DIV_OTHER class is),
  and remediates each one through the exact same mechanism as the live
  transition handler (force-clear the follow-up + `syncLeadToReminders` in
  one transaction, then cancel every still-active appointment through
  `bookingService.cancelAppointment`, then one audit note). It has been
  unit/integration-tested against a disposable local Postgres but has NOT
  been run against the real production database from this environment (no
  production `DATABASE_URL`/network access here) — running it (report-only
  first, then `--apply` if warranted) against production is an operator
  action, not something this environment can execute.

  Real-Postgres coverage: `test/integration/closedLostTransition.int.test.js`
  (all 8 original scenarios for the literal `'Closed Lost'`, including a
  genuine already-firing reminder proven silenced and a simulated Google API
  failure proven left in the retry-eligible `'failed'` state rather than
  falsely marked synced, PLUS 3 added scenarios proving the generalized fix
  fires for the real-world `'Lost'` status, for `'DNQ'`/`'Cancelled'`, and
  that moving BETWEEN two terminal-lost statuses is not a fresh re-entry);
  `test/integration/remediateTerminalLostLeadAppointments.int.test.js` (the
  backfill script's report-only/`--apply`/idempotent-re-run behavior,
  including proof that a `'Sold'` lead and an already-`'completed'`
  appointment are never touched).
- **Reminders**: default to dry-run (`REMINDER_DRY_RUN` must be explicitly
  `'false'` to send real customer-facing email); the HTTP trigger route
  force-overrides to dry-run regardless of query params as a second safety
  net — do not remove that override. Reminder worker is currently **active
  in production with real sending enabled** — do not treat it as inert.
- **Lead ownership/visibility**: admin/manager see everything; `office`
  sees everything read-only; `sales_rep` is scoped via `routes/leads.js`'s
  `resolveOwnerScope` (FK join to `owners`, resolved from the caller's JWT
  email) — a rep with no matching `owners` row fails closed.
- **Twilio SMS messaging (two-way, customer-facing)**: `lib/smsClient.js`
  (raw Twilio REST, no SDK dependency, mirrors the fetch-based style already
  established by `lib/reminderAlerts.js`'s internal-alert SMS and
  `lib/systemHealthChecks.js#checkTwilio`'s health probe — the only two
  Twilio call sites that existed before this) + `lib/smsService.js` (the ONE
  place that decides whether a message is allowed to go out, matches an
  inbound message to a lead, and persists the two-way log) +
  `routes/sms.js` (`POST`/`GET /api/v1/leads/:id/sms`, `POST
  /api/v1/sms-webhook/{inbound,status}`). Reuses existing conventions rather
  than inventing new ones:
  - **Ownership/visibility**: `routes/sms.js` reuses `routes/leads.js`'s
    `resolveOwnerScope` (now exported for this purpose) — SMS
    send/visibility follows the exact same admin/manager/office/sales_rep
    rules as the lead itself, never a separate SMS-specific permission
    model.
  - **Module gate**: both the authenticated and webhook routes are gated on
    `enabled_modules.sms` (`lib/moduleGate.js`) — a pre-existing key in
    `company_settings`'s defaults that no customer-facing route read before
    this; a disabled installation's SMS routes 404 `module_disabled`, same
    as `meta`/`website_intake`.
  - **Consent (this phase, transactional-only)**: every outbound message
    built here — a Lead Detail compose, a future appointment/follow-up SMS
    — is transactional/service messaging, gated on the SAME
    `leads.sms_consent` column migration `2026-43-website-lead-intake.sql`
    already added. No new marketing-consent column exists yet; a genuine
    marketing-SMS capability needs its own consent column + disclosure
    copy, a deliberate future product decision, not built here. A lead's
    phone number existing is never treated as consent — `sms_consent` must
    be exactly `true`.
  - **Opt-out (STOP/START/HELP)**: `sms_opt_outs` is keyed by PHONE NUMBER,
    never by lead — a STOP is honored for that number forever, independent
    of which lead (if any) it is ever matched to, and is checked
    unconditionally before consent on every outbound send (an opted-out
    number is never messaged regardless of consent). Keyword detection
    (`lib/smsService.js#detectKeyword`) matches Twilio's own documented
    keyword lists (STOP/STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT,
    START/YES/UNSTOP, HELP/INFO) on the WHOLE trimmed message only, never a
    substring — "please stop texting me" is an ordinary message, not a
    keyword. The webhook replies with TwiML identifying the company by name
    for STOP/START/HELP (never for an ordinary message — empty TwiML, no
    auto-reply) rather than firing a second outbound API call. This is one,
    independent layer — it never assumes Twilio's own Advanced Opt-Out
    (if enabled on the Messaging Service) is configured, and doesn't
    conflict with it either way.
  - **Phone matching**: inbound numbers are matched against `leads.phone`
    using `lib/captureValidation.js#normalizePhone` (bare last-10-digits) —
    the SAME tolerant comparison the public-capture/booking intake path
    already uses (see the phone-matching split documented under "Database
    safety" above: the admin path is exact `+1XXXXXXXXXX`, the
    capture-style path is bare-last-10). An inbound webhook is exactly the
    capture-style case (an external, unauthenticated number with no
    formatting guarantee), so that is the one reused here — never a third
    implementation. Zero or multiple matching leads is never resolved by
    guessing: zero → `lead_id` NULL; multiple → `lead_id` NULL,
    `ambiguous_match=true`, `candidate_lead_ids` populated for manual
    review — the message is still stored either way, never silently
    dropped.
  - **Quiet hours**: outbound sends are blocked outside 8:00–21:00 (the
    installation's configured timezone, `companyConfig.getTimezone()`,
    default `America/Los_Angeles`; window configurable via
    `SMS_QUIET_HOURS_START`/`SMS_QUIET_HOURS_END`). Applies to the outbound
    send path only — inbound keyword processing (STOP/START/HELP) always
    runs regardless of time.
  - **Idempotency/retries**: inbound messages are deduplicated on Twilio's
    `MessageSid` (`sms_messages.twilio_sid` UNIQUE) — a redelivered webhook
    never creates a second row or double-processes a keyword. Outbound
    sends get one bounded immediate retry on a transport failure (network/
    config error), never a retry loop; a genuine Twilio-side rejection
    (4xx) is recorded as `failed` and surfaced to the rep, not retried
    silently. Delivery status (`sent`/`delivered`/`failed`/`undelivered`)
    is updated via `POST /api/v1/sms-webhook/status` keyed on the same
    `twilio_sid` — a callback for an unrecognized sid is a no-op, never an
    error (an out-of-order/duplicate callback is not a problem).
  - **Webhook signature verification**: `lib/smsClient.js#verifyTwilioSignature`
    implements Twilio's documented `X-Twilio-Signature` algorithm
    (HMAC-SHA1 over the exact webhook URL + sorted POST params). Skips
    verification (returns true) when `TWILIO_AUTH_TOKEN` is unset, matching
    `routes/metaWebhook.js#verifyMetaSignature`'s existing "not configured →
    skip" convention.
  - **Updated October 2026 — a real live round-trip WAS performed**: a
    controlled outbound send to Michelle Roitman's test lead succeeded, but
    her reply never appeared — root-caused and fixed (see "SMS
    inbound-webhook / status-callback production incident" above:
    `routes/sms.js` was verifying Twilio's signature against `CRM_PUBLIC_URL`,
    this codebase's established name for the FRONTEND's URL, never the
    backend's). **Still not verifiable from this environment** (no Railway/
    Twilio Console access here): whether `TWILIO_WEBHOOK_BASE_URL` has
    actually been set on the `qb-proxy-server` service since this fix
    deployed, and whether Twilio Console's Messaging Service inbound webhook
    URL points at that same backend domain. System Health's `webhook_config`
    card (added in that same fix) is the one place to confirm both without
    needing either kind of access — do not treat inbound SMS/status
    callbacks as operational until it shows `TWILIO_WEBHOOK_BASE_URL` (not
    the `CRM_PUBLIC_URL_fallback`) and a clean `delivery_failures` count
    after a fresh test reply. Real-Postgres coverage (fake Twilio client, no
    live network call): `test/integration/sms.int.test.js`; pure unit
    coverage: `test/smsService.test.js`, `test/smsClient.test.js`.
- **Base44 is retired from the production path.** Known, now-fixed
  exceptions found and corrected in this session: `lib/reminderEmails.js`
  and `lib/reminderPages.js` previously hardcoded a live
  `media.base44.com` logo URL in customer-facing reminder emails and action
  pages (fixed to serve from `${CRM_PUBLIC_URL}/email-logo.png`, matching
  `lib/emailTemplates.js`'s existing pattern); `lib/actionRouter.js`'s CSP
  `img-src` was updated to match. `test/noBase44MediaDependency.test.js` is
  a permanent regression guard against this class of issue recurring. No
  known exception remains: the last Base44-calling code (the migration
  scripts, the `system-wide-reconciliation` endpoint, the stale `src/`
  tree and the frontend's `lib/app-params.js`, which parsed a Base44
  `access_token`/`app_id` from the URL into `base44_*` localStorage keys on
  every page load) was removed.

## Working subsystems — do not redesign without new evidence

These have been manually/independently verified working in production, or
were fixed and verified in this session. Treat prior architecture-review
findings about them as hardening opportunities for low-frequency edge
cases, not evidence they need rework:

- **SignNow's template creation/send workflow** — visually verified
  working. Known hardening items (a partial-failure duplicate-send edge
  case, declined-signature handling) should be fixed in place if pursued,
  not treated as reasons to redesign the workflow.
- **Google Calendar sync** — currently healthy.
- **Reminder worker** — active in production with real sending enabled.
  Its three engines (appointment/phone/task reminders) are not isolated
  from each other the way the calendar-outbox-worker now is — a known
  hardening opportunity, not a sign anything is currently broken.
- **Admin Override flow** — working.
- **Base44 retirement** — independently verified for the production
  request path.
- **`crm-frontend`'s production build** (`npm run build:exit`) — was
  broken (a JSX syntax error in `FollowUpScheduler.jsx` from a prior
  commit, unrelated to this session's other changes) and has been fixed
  and verified in this session. **Always re-run this exact command after
  any `.jsx` edit.**

## Handoff → QuickBooks → CRM estimate sync (production architecture, confirmed October 2026)

EC Construction Group does **not** have a Handoff API key and is **not**
pursuing a direct Handoff API connection — `lib/handoffClient.js`'s
`getApiKey()`/`checkHandoff()` correctly report Not Configured for that,
and this is expected, not a defect. The real, actively-used pipeline is
**Handoff → QuickBooks → CRM**: Handoff pushes its own estimates directly
into QuickBooks (visible in QB as `CustomerRef`/`DocNumber` values prefixed
`HNDF-PRJ-...`/`HNDF-EST-...`), and this CRM discovers and ingests them
independently:
- **`server.js`'s QB Estimate Sync cron** (`runQbEstimateSync`, every 15
  minutes, unconditional unless `QB_SYNC_CRON_ENABLED=false`) fetches every
  QB `Estimate`, matches each to a CRM lead via `lib/qbMatch.js`, and
  upserts into `handoff_estimates` with `sync_source = 'QuickBooks'`. A
  companion cron tick (`runQbEstimatePdfSync`) fetches each matched
  estimate's PDF (bounded retry, 5 attempts). Progress is recorded in
  `sync_cursors` (`integration = 'quickbooks_estimates'`).
- **`routes/leadQB.js`'s `POST /by-external/:externalRef/sync-estimates`**
  is the lead-scoped manual equivalent (admin/manager only) — same matching
  engine, same `handoff_estimates` target, includes sub-customer and
  full-QB-estimate-scan fallbacks. Verified (`test/estimateSyncRestoration.test.js`):
  has zero dependency on the Handoff API/`HANDOFF_API_KEY`.
- **`routes/handoffEstimates.js`** (`/api/v1/handoff-estimates`) is pure
  CRUD over the `handoff_estimates` table the above two populate — it has
  no sync logic of its own.
- **Existing admin UI already surfaces this pipeline's real state** without
  needing DB/log access: `EstimateSyncDiagnostics.jsx` (per-estimate
  Handoff→QB→CRM status, match method) and `UnmatchedEstimatesPanel.jsx`
  (manual lead-linking for anything the automatic matcher couldn't
  resolve), both on the Integrations page.

**Two confirmed defects found and fixed in this pass (October 2026 audit),
both in the matching/dedup logic above, neither related to the unused
direct Handoff API:**

1. **`lib/qbMatch.js#findMatchingLead` — ambiguous phone+name / email+name
   matches silently guessed `hits[0]`.** Priority 1 (phone + partial name)
   and Priority 2 (email + partial name) picked the first lead in
   `-created_date` order when more than one lead shared the same phone (or
   email) AND partially matched the same name fragment — e.g. two
   independently-created leads for the same household, or an unmerged
   duplicate — rather than declining to guess the way Priority 0 (the
   authoritative `qb_customer_id` mapping) already correctly does. A real
   QuickBooks estimate could silently attach to the wrong lead with no
   record anything was ambiguous. Fixed: an ambiguous Priority 1/2 result
   now falls through to the next, different-signal priority (it is a
   heuristic, not authoritative, so unlike Priority 0 it should keep trying
   other signals rather than failing the whole lookup closed). Regression
   coverage: `test/qbMatch.test.js`.
2. **`server.js#runQbEstimateSync` loaded its matching/dedup sets through a
   hard `rda.list(..., limit, 0)` cap** — 2000 leads, 1000 existing
   `handoff_estimates` rows, both ordered newest-first. Past either cap,
   the oldest rows silently drop out of memory for that run: a lead past
   the 2000 cutoff can never be matched against a new QB estimate, and a
   `handoff_estimates` row past the 1000 cutoff is no longer found by the
   `existingEstimates.find(qb_estimate_id)` de-dup check, so the next tick
   re-inserts it as a **duplicate row** instead of updating it — directly
   contradicting this function's own documented idempotency invariant.
   Current production row counts were not checked from this environment
   (no DB access), so whether this has already manifested is unconfirmed —
   but the caps were unconditional and scale only one direction. **Follow-up
   pass (same audit, second review before merge)**: the `leads` cap was kept
   (raised to 50000 — it feeds `qbMatch.js`'s in-memory fuzzy matching
   engine, which genuinely needs a candidate set, not a single lookup; 50000
   is far beyond any realistic row count for this one-company-per-deployment
   install), but the `existingEstimates` dedup was changed from a bulk
   `rda.list` preload to a direct, indexed per-estimate query
   (`rda.filter('HandoffEstimate', { qb_estimate_id })`, backed by the
   existing `idx_handoff_estimates_qb_id` index) — this removes the cap
   dependency for duplicate prevention entirely; it is correct regardless of
   how large `handoff_estimates` ever grows. A pre-existing duplicate (>1
   row already sharing a `qb_estimate_id`, from before this fix) is now
   surfaced via a warning log rather than silently resolved either way.
   Regression coverage (source-level, since exercising the live cron needs a
   real QB connection): `test/qbEstimateSyncCapacity.test.js`.
3. **`runQbEstimateSync` had no re-entrancy guard.** A run overlapping
   itself (slower than the 15-minute cron interval, or racing a manually
   triggered `POST /sync/qb-estimates` job) could have two concurrent passes
   both see the same QB estimate as "not yet in `handoff_estimates`" and
   both `INSERT` — a duplicate. Fixed with the same `_syncing`-style
   boolean guard already used in `lib/qbInboundSync.js`
   (`_estimateSyncRunning`); an overlapping call returns
   `{ skipped: true, reason: 'already_in_progress' }` instead of racing.
4. **The automatic matcher silently overwrote human-confirmed manual
   matches.** Every automatic re-match write (both the "matched" and
   "unmatched" branches) unconditionally overwrote `lead_id`/`match_status`/
   `match_method` on any existing row whenever QuickBooks'
   `MetaData.LastUpdatedTime` advanced — including a row a human had just
   corrected via `UnmatchedEstimatesPanel.jsx`'s "Save & Link"
   (`match_method: 'manual'`). The next time Handoff touched that estimate
   in QuickBooks (e.g. an amount or status change), the cron would silently
   revert the human's correction — potentially re-attaching the estimate to
   a *different* lead, or back to unmatched, with no trace. Fixed: a new
   `isManuallyMatched(existing)` guard (`server.js`) is checked FIRST, before
   `qbMatch.findMatchingLead` is even called — a manually-matched row only
   has its non-matching business fields (amount/status/date/etc.) refreshed;
   `lead_id`/`match_status`/`match_method` are left exactly as the human set
   them, for as long as that row stays manually matched. Regression
   coverage: `test/qbEstimateSyncManualMatch.test.js` (pure unit, the
   extracted guard function) + `test/qbEstimateSyncCapacity.test.js`
   (source-level proof it runs before automatic re-matching).

**System Health now distinguishes the two Handoff-adjacent things that were
previously conflated under one "Handoff" card**
(`lib/systemHealthChecks.js#checkHandoffEstimatesSync`,
`crm-frontend/src/pages/SystemHealth.jsx`): "Handoff (Direct API)" —
unchanged, correctly Not Configured — and new "Handoff Estimates (via
QuickBooks)", which reports the sync pipeline's own real evidence
(`sync_cursors.quickbooks_estimates.last_successful_sync_at`,
`handoff_estimates` matched/unmatched counts) completely independent of the
unused Handoff API credential. Flagged stale if the last successful cron
run was over an hour ago (the cron runs every 15 minutes). No new
`company_settings.enabled_modules` key was added — it rides on no toggle of
its own (`MODULE_FLAG_ENFORCED.handoff_estimates_sync = false`, same
precedent as `sms`), so it is never forced to DISABLED.

**`crm-frontend/src/components/HandoffEstimatesPanel.jsx` previously had a
SECOND, unrelated path back into the direct Handoff API (production
incident, found and fixed in a later pass)**: alongside the correct
"Sync from QuickBooks" button (`handleSync` → `syncQBEstimatesForLead` →
`routes/leadQB.js`'s `sync-estimates`, per the pipeline above), this
per-lead panel ALSO offered a second, visually near-identical "Sync from
Handoff" icon (`handleHandoffSync` → `POST /handoff/sync-estimates-for-lead`,
`routes/handoffSync.js` — the DIRECT Handoff REST integration). Clicking it
always failed with `EXTERNAL BLOCKER — OFFICIAL HANDOFF API KEY REQUIRED...`
(`routes/handoffSync.js#classifyHandoffError`'s `OFFICIAL_API_KEY_REQUIRED`
message), since this installation has no Handoff API key and, per this
section's own opening paragraph, is not pursuing one. That error rendering
in the SAME panel as an unrelated, correct "No estimates yet" empty state
(a lead whose QuickBooks-side match simply hadn't synced yet) read as one
combined failure, even though the two had nothing to do with each other —
the QB-based pipeline (cron + this panel's auto-sync + its remaining
"Sync from QuickBooks" button) was never affected; the direct-Handoff
button's own failure never touched the `handoff_estimates` table at all
(`handoffClient.getApiKey()` throws before any `rda.create`/`rda.update`
is ever reached), so no estimate data was ever at risk from this. Fixed by
removing the "Sync from Handoff" button and its handler entirely from this
panel — the backend route (`routes/handoffSync.js`) is untouched, since a
future installation that genuinely configures a direct Handoff connection
may still use it elsewhere; only this panel's dependency on it was removed.
Confirms requirement: `enabled_modules.handoff` must in fact be `true` in
this installation's production `company_settings` row for the reported
`EXTERNAL BLOCKER` message to have been reachable at all — if it were
`false`, `routes/handoffSync.js`'s own `gate()` (`requireModuleEnabled`)
would have 404'd with `module_disabled` first, never reaching
`classifyHandoffError`'s `OFFICIAL_API_KEY_REQUIRED` message. That module
flag's actual current value was not independently verified against
production from this environment (no Railway/DB access) — this is a
code-level deduction from the exact error text reported, not a live check.
Regression coverage: `crm-frontend/src/components/HandoffEstimatesPanel.test.jsx`
(no "Sync from Handoff" control renders; auto-sync and the diagnose/sync
buttons never call the direct Handoff API; the empty state never shows an
`EXTERNAL BLOCKER`/`HANDOFF_API_KEY` message); the QB-only dependency of
the sync-estimates write path itself was already covered by
`test/estimateSyncRestoration.test.js`'s "no dependency on Handoff
API/HANDOFF_API_KEY" test, unchanged by this fix.

## QuickBooks authorization, idempotency, and proactive monitoring (October 2026 reliability audit, Phase 2)

Follow-up pass to the reconnect-alert fix above, closing the remaining
gaps the same audit found in `server.js`'s legacy QB proxy write surface.
Nothing about `lib/qbTokenManager.js`'s refresh/rotation/locking logic
changed — this phase is authorization, duplicate-write prevention, and a
new proactive health probe layered on top of it.

- **Authorization — role-gating the legacy QB proxy write routes.**
  `server.js#requireProxySecret` accepts EITHER the server-to-server
  `X-Proxy-Secret` header OR any valid Railway JWT, with NO role check on
  the JWT path. Every legitimate caller on the proxy-secret path
  (`lib/qbInternal.js`, used by `routes/leadQB.js` and
  `routes/dealQbSync.js`) is already gated one layer up with
  `requireRole('admin','manager')` — but a browser could reach these
  routes DIRECTLY with ANY authenticated user's JWT (`sales_rep`, `office`,
  anyone), completely bypassing that upstream gate, since this middleware
  never checked `req.user.role`. Fixed with a new
  `lib/qbRouteAuth.js#requireProxySecretOrRole(...roles)` — a separate,
  independently `require()`-able and unit-testable module (not inlined in
  `server.js`, so it can be tested without eval-extracting a source
  fragment): the `X-Proxy-Secret` path is UNCHANGED (still unconditional —
  restricting it too would double-gate, and could break, the legitimate
  internal calls above); the JWT path now additionally requires
  `req.user.role` to be one of the roles the specific route allows.
  - **Admin-only** (an administrative action with real credential
    consequences): `GET /auth/connect`, `POST /auth/callback`,
    `POST /auth/disconnect`, and their `POST /qb/auth-connect` /
    `/qb/auth-callback` / `/qb/auth-disconnect` aliases.
    `GET /auth/status` / `POST /qb/auth-status` (read-only connection
    status) is deliberately left on the unrestricted `requireProxySecret`
    — reading status has no credential/financial consequence and is
    needed by `QBReconnectBanner.jsx` and others.
  - **Admin/manager** (preserves the existing manager-workflow precedent
    already established in `routes/dealQbSync.js` and `routes/leadQB.js`):
    `POST /customers`, `POST /estimates`, `POST /invoices` (both the
    create path and its `operation==='void'` fallback), `POST
    /invoices/:id/void`, `POST /qb/sync-lead`.
  - Every GET/read-only QB proxy route (`GET /customers`, `GET
    /estimates`, `GET /invoices`, `/qb/lead-status`, `/qb/diagnose-*`,
    `/qb/resync-all`, `/qb/import-estimates`, `/qb/sync-lead-estimates`,
    etc.) is UNCHANGED — confirmed via code audit to perform no QuickBooks
    writes at all, so there is no financial-mutation risk to restrict.
  - **Frontend**: `crm-frontend/src/pages/Integrations.jsx`'s
    Connect/Reconnect/Disconnect buttons (including the Sandbox banner's
    own Disconnect button) now render only for `currentUser?.role ===
    'admin'`; a non-admin sees an explanatory note instead. This is a UX
    courtesy only — the real enforcement is the server-side gate above; a
    bypassed/stale frontend would still get a 403.
  - Regression coverage: `test/qbRouteAuth.test.js` (the real middleware
    behavior — proxy-secret bypass, each role tier, 401 vs 403, invalid/
    expired JWT), `test/qbLegacyWriteRouteSecurity.test.js` (source-level
    proof every listed route in `server.js` is actually wired to the
    correct gate — same "source-level" convention this file already uses
    for `isManuallyMatched`/`runQbEstimateSync`, since `server.js` has
    top-level side effects and isn't a requirable module),
    `crm-frontend/src/pages/Integrations.qbAuth.test.jsx` (admin sees the
    control; manager and sales_rep do not).

- **Duplicate-write protection on the same legacy write routes.** None of
  `POST /customers`, `/estimates`, `/invoices`, `/qb/sync-lead` had any
  lock at all — a double-click, a network retry, or two near-simultaneous
  requests for the same customer/estimate/invoice could each see "doesn't
  exist yet" and both create one, producing a real duplicate QuickBooks
  record. (Verified via code audit that NOTHING in the live frontend or
  any internal caller actually calls the bare `POST /customers`,
  `/estimates`, or `/invoices` today — only `GET` — so this was a
  dormant/legacy risk, not an active-path defect; `/qb/sync-lead` IS
  actively called, via `lib/qbInternal.js` ← `routes/leadQB.js`, and had
  the same no-lock gap.) Fixed by extracting the SAME advisory-lock
  pattern `lib/qbEstimateInvoice.js#withDealLock` already uses into a
  shared, generic `lib/advisoryLock.js#withAdvisoryLock(pool, namespace,
  key, fn)` — the first place this pattern is shared rather than
  re-copied a fourth time (see that file's header for the full list of
  namespaces already in use: 1001 appointment booking, 1002 lead intake,
  1003 QB deal estimate/invoice, **1004 — new — these legacy QB proxy
  write routes**). `server.js#withQbWriteLock(key, fn)` wraps it with the
  1004 namespace and `saleDb.pool`:
  - `POST /customers` locks on `customer:<DisplayName>` and re-checks QB
    directly (the same find-by-DisplayName query `/customers/search`
    already uses) before creating — a duplicate DisplayName returns the
    EXISTING customer instead of creating a second one.
  - `POST /estimates` and the `POST /invoices` create path lock on
    `estimate:<CustomerRef>:<DocNumber>` / `invoice:<CustomerRef>:<DocNumber>`
    and re-check QB directly the same way — ONLY when the payload has both
    fields (a realistic QB Estimate/Invoice always does); a payload
    missing either falls through to a plain forward, since there is no
    natural key to dedupe on in that case.
  - `POST /invoices/:id/void` and the `POST /invoices`
    `operation==='void'` fallback both lock on `invoice-void:<Id>` and
    re-check the NEW `lib/qbInvoiceSaleMap.js#isVoided(db, qb_invoice_id)`
    helper (reads `qb_invoices_cache.voided`, the same column
    `markVoided` already sets) before calling QuickBooks' void operation
    — an invoice already recorded voided returns `{success:true,
    already_voided:true}` without a second QB API call.
  - `POST /qb/sync-lead`'s find-or-create now locks on the SAME
    `customer:<DisplayName>` key `POST /customers` uses — closing both its
    own internal race (it previously had zero locking) and a cross-route
    race between the two endpoints for the same DisplayName.
  - No existing financial data was changed or re-created by this fix — it
    only prevents a FUTURE duplicate on retry/concurrency; a pre-existing
    duplicate (from before this fix) is not detected or merged.
  - Regression coverage: `test/advisoryLock.test.js` (lock/unlock pairing,
    releases on throw, client always returned to the pool, independent
    keys don't cross-couple).

- **Proactive scheduled connection health check — the "detection is purely
  reactive" gap.** Previously the ONLY ways a revoked/expired QuickBooks
  grant was ever discovered were: the 15-minute QB sync crons' real API
  calls happening to fail, or an admin manually clicking "Run Live
  Checks"/hitting `?verify=1` — there was no standalone scheduled probe.
  `lib/qbProactiveHealthCheck.js` adds one WITHOUT inventing any new
  refresh, credential, or notification mechanism: it calls the existing
  `qbTokenManager.verifyConnection()` (a read-only companyinfo GET through
  the canonical `qbApiRequest` path) on an hourly cron tick
  (`server.js`, `0 * * * *`). If that live call (or the refresh it may
  trigger) discovers the grant is genuinely revoked,
  `lib/qbTokenManager.js#interpretRefresh` ALREADY calls
  `deps.notifyReconnectRequired` with its existing per-day, per-recipient
  idempotency key (the exact path fixed earlier in this document) — this
  adds NO second alert path and cannot itself cause alert spam beyond what
  that existing dedup already prevents.
  - **Avoids unnecessary Intuit API usage**: `shouldSkipProactiveCheck`
    skips the live call entirely when a real QuickBooks API call already
    succeeded more recently than 20 minutes ago (comfortably longer than
    the 15-minute sync crons' own interval — their ordinary traffic
    already proves the credential live, so this backs off rather than
    probing redundantly).
  - **OFF by default — explicit opt-in required**
    (`QB_PROACTIVE_HEALTH_CHECK_ENABLED=true`), mirroring this codebase's
    established safe-by-default precedent (`REMINDER_DRY_RUN`, the SMS
    automation's three activation gates): this calls a code path that CAN
    trigger a real token refresh (the same one the existing sync crons
    already trigger routinely), just on an additional schedule, so an
    operator should confirm that schedule before it runs unattended in
    production. **Not yet enabled in this pass** — enabling it is a
    deliberate follow-up operator action, not a side effect of this
    commit.
  - No new Railway service was created — this runs as a cron tick inside
    the existing `qb-proxy-server` process, the same way the two existing
    15-minute QB crons do.
  - Regression coverage: `test/qbProactiveHealthCheck.test.js` (the skip
    decision in isolation — never-connected, recently-verified, and due
    cases; `runProactiveHealthCheck`'s dependency-injected wiring, proving
    it never calls `verifyConnection` when skipping and correctly surfaces
    `reconnectRequired` when it doesn't); the cron's own wiring (env-var
    gate, correct require) is covered by
    `test/qbLegacyWriteRouteSecurity.test.js`'s source-level check.

## QuickBooks rate-limit (429) production incident, System Health misclassification (October 2026 reliability audit, Phase 3)

**Production report**: System Health showed QuickBooks's live-check message
as `"QuickBooks API returned HTTP 429 — likely transient"` while
simultaneously presenting the integration as **Disconnected**. Railway logs
showed `[qb-token] access token refreshed` (the refresh itself succeeded)
immediately followed by `[qb-inbound-cron] reconcile ok — total=100
synced=0 failed=100`, repeating every 15 minutes.

**Root cause #1 — `lib/qbTokenManager.js#qbApiRequest` had NO retry/backoff
for a 429 or 5xx on an actual QuickBooks DATA call, only for a 401.** The
QB Estimate Sync cron and the QB Inbound Reconciliation cron both fire on
the identical `*/15 * * * *` schedule in the same process; the inbound
reconciliation loop alone issues at least 2 sequential QB calls (Invoice
query + Payment query, more if paginated) per mapped customer with ZERO
pacing between them. At ~100 mapped customers that is 200+ rapid-sequential
calls — enough to exceed Intuit's rate limit on its own, and the OVERLAPPING
estimate-sync cron tick compounds it further. The token-refresh endpoint's
OWN 3-attempt backoff (`REFRESH_ATTEMPTS`/`REFRESH_BACKOFF_MS` in
`callIntuit`) is a completely separate HTTP endpoint (`/oauth2/v1/tokens/
bearer`) and never covered this — confirmed by `test/qbTokenManager.test.js`'s
own existing "transient Intuit 5xx/429" tests, which exercise only
`getValidTokens` (the refresh path, `intuitResponse`/`intuitCalls`), never
`qbApiRequest`'s data-call path (`apiResponse`/`apiCalls`) — that test gap is
exactly what let this ship. Once Intuit's limit was hit mid-run, every
subsequent call failed immediately with no retry, cascading into
"failed=100" for the whole tick.

**Fix**: `qbApiRequest` now bounded-retries a 429/5xx with backoff
(`DATA_CALL_RETRY_ATTEMPTS = 3`, `DATA_CALL_BACKOFF_MS = [500, 1500]` —
deliberately the SAME shape as the already-reviewed refresh-endpoint
backoff, for consistency) — honoring a `Retry-After` header when Intuit
sends one, capped at `DATA_CALL_MAX_RETRY_AFTER_MS = 5000` so a
misbehaving/huge value can never stall a cron tick. This is the ONE shared
path every QuickBooks data call goes through (`server.js` `qbFetch`, the PDF
routes, `qbInboundSync.qbQuery`, `qbSyncTrigger`, `qbEstimateInvoice`), so
the fix applies uniformly with no per-call-site duplication. The existing,
independently-tested 401-refresh-and-retry-once behavior is completely
unchanged — the two retry budgets (401 vs. 429/5xx) are tracked
independently and never consume each other's slot.
`lib/qbInboundSync.js#syncAllMappedCustomers` also now paces
`INTER_CUSTOMER_PACING_MS = 200` between customers (never after the last
one) — a small, additive mitigation that reduces how often the retry budget
even needs to be spent, not a replacement for the retry fix.
`server.js`'s qb-inbound-cron HTTP call timeout was raised from 100s to
280s (comfortably under the 15-minute tick spacing) to accommodate the new
worst-case duration (100 customers × up to 2 calls × up to ~2s backoff +
pacing, under a SUSTAINED rate-limit) — without this, the cron's own HTTP
call could itself time out before the (now more resilient) reconciliation
finished, losing visibility entirely.

**Root cause #2 — the per-customer failure reason was computed but never
reached the logs.** `syncCustomerFinancials`'s per-customer `error`/now
`error_status` (the attempted fix's new field — see below) WAS already
returned in `syncAllMappedCustomers`'s `results` array and even forwarded
in the cron route's HTTP response body — but `server.js`'s cron tick only
ever destructured and logged the aggregate `total`/`synced`/`failed`
counts, discarding `results` (and the body itself) immediately after each
tick. An operator seeing "failed=100" in Railway logs had NO way to learn
WHY without separately hitting System Health's `?verify=1` live-check path
— a completely different code path that happened to also reveal it this
time only because the SAME root rate-limit condition was still active when
checked. **Fix**: `lib/qbInboundSync.js#qbQuery` now attaches `.status` to
its thrown error (so a caller can classify a failure without parsing the
error-message text, which is still truncated to 200 chars and never
includes a token, customer PII, or a financial amount beyond what the
200-char truncation already bounded); `syncAllMappedCustomers` returns a
new `failureSummary` field — HTTP-status-keyed COUNTS only (e.g.
`{status_429: 97, status_500: 3}`), never a raw body — and `server.js`'s
cron tick now logs it (`console.warn`) whenever `failed > 0`.

**Root cause #3 — `lib/systemHealthChecks.js#deriveState` never actually
reached its own `DEGRADED` branch for a failed-but-transient live check.**
The function's OWN doc comment already described `DEGRADED` as covering "a
caveat (transient error...)", but the code's condition order
(`result.live_check.ok && result.live_check.degraded`) required `ok` to be
`true` — and a genuine transient FAILURE (what `liveCheck(false, true,
...)` means — `ok: false` because the call genuinely failed, `degraded:
true` specifically to flag that failure as non-fatal/transient) never
satisfies that. A grep across every `liveCheck(...)` call in this file
confirmed the scope of this: QuickBooks's 429/5xx case
(`checkQuickBooks`), a Google Calendar quota error, a bare network/timeout
exception caught in Gmail/SignNow/Handoff/Twilio's own catch blocks, and
even the top-level "health check itself failed" catch-all in
`getIntegrationHealth` ALL produce exactly this `ok:false, degraded:true`
shape — and every one of them fell through to the final `DISCONNECTED`
fallback, undetected, because the only existing direct test of
`deriveState()` tested exactly 3 combinations (`{true,false}`,
`{true,true}`, `{false,false}`) and never the 4th
(`{false,true}`) — the ACTUAL shape nearly every transient-failure call
site in this file produces. Fixed by checking `degraded` before requiring
`ok`: `if (result.live_check.degraded) return 'DEGRADED';` now runs before
the `DISCONNECTED` fallback, so a transient failure and a transient
"succeeded with a caveat" (Handoff's own `liveCheck(true, true, ...)`
warning case — the one pre-existing scenario that COULD already reach
`DEGRADED`) land on the same, correct state. This fix is NOT
QuickBooks-specific — it corrects System Health's reporting for every
integration's transient-failure case, not just the one that was reported.

**Verified (not claimed) production behavior vs. code-level conclusions**:
everything above is a code-level root-cause analysis and fix, verified by
reading the actual shipped source and by regression tests that reproduce
the exact reported shapes (`test/qbTokenManager.test.js`'s new
`qbApiRequest` data-call tests, `test/qbInboundSync.test.js`,
`test/systemHealthChecks.test.js`'s new end-to-end
`checkQuickBooks`-through-`deriveState` test). Whether the PRODUCTION
QuickBooks connection is currently rate-limited right now, whether this
fix actually resolves the live "failed=100" pattern once deployed, and
Intuit's actual effective rate limit for this specific app/realm are **not
verifiable from this environment** (no Railway/Intuit production access
here) — confirming the fix worked live (System Health showing
`CONNECTED`/`DEGRADED` instead of `DISCONNECTED` during a transient blip,
and the next few `qb-inbound-cron` log lines showing `synced` counts
recover) is the remaining operator verification step.

Regression coverage: `test/qbTokenManager.test.js` (qbApiRequest's new
429/5xx bounded retry, `Retry-After` honoring and capping, independent
401-vs-transient retry budgets); `test/qbInboundSync.test.js` (pacing
between customers, the sanitized `failureSummary`, the zero-failure and
single-customer edge cases); `test/systemHealthChecks.test.js` (the
missing `{ok:false, degraded:true}` -> `DEGRADED` case, and a full
`checkQuickBooks`-through-`deriveState` pipeline test reproducing the
exact reported incident shape end-to-end).

## QuickBooks sustained-429 circuit breaker + cross-process cron locking (October 2026 reliability audit, Phase 4)

**Production incident, round 2**: after the Phase 3 fix above shipped,
Railway logs continued to show `[qb-token] QuickBooks API 429 — transient,
retry 1/2 (1000ms)` / `retry 2/2 (1000ms)` repeating almost every second,
for extended periods. The per-call bounded retry (Phase 3) was working
exactly as designed — it just had nothing above it to stop a **sustained**
rate limit from being retried, call after call, for the full duration of a
tick.

**Root cause, confirmed by reading the actual loops, not guessed**: TWO
scheduled jobs register on the IDENTICAL `*/15 * * * *` cron string in the
same process (`server.js`'s QB Estimate Sync cron and QB Inbound
Reconciliation cron, registered one after another) — both fire concurrently
at every 15-minute boundary, stacking their QB call volume. Phase 3 only
paced `lib/qbInboundSync.js#syncAllMappedCustomers`'s loop (200ms between
customers); it never touched TWO OTHER unpaced loops that run on the exact
same schedule: `server.js#runQbEstimateSyncInner`'s `fetchQbCustomer` calls
(one QB customer fetch per estimate needing a not-yet-cached customer, zero
pacing) and `runQbEstimatePdfSync`'s per-estimate PDF fetch loop (also zero
pacing, up to 500 estimates per tick). Under a sustained limit, each
unpaced call still fails, retries twice at ~1s each (honoring `Retry-After`,
per Phase 3), then immediately moves to the next item — which 429s again —
producing exactly the reported "almost every second" log pattern, and
potentially helping to KEEP the rate-limit window from ever clearing by
never backing off at the tick level, only at the per-call level.

**Fix — four independent, coordinated pieces:**

1. **Shared, cross-process circuit breaker** (`lib/qbRateLimitBreaker.js`,
   NEW) — a classic closed/open/half-open state machine, state stored in
   the pre-existing `app_settings` key-value table (`key='qb_rate_limit_breaker'`)
   rather than in-process memory, so it is correct across multiple Railway
   replicas/processes, not merely within one Node process:
   - **CLOSED**: every call proceeds normally.
   - **OPEN**: `FAILURE_THRESHOLD` (5) consecutive TERMINAL failures (i.e.
     AFTER `qbApiRequest`'s own Phase 3 retry budget is already exhausted —
     an isolated blip that the retry already recovered from never counts)
     trips the breaker for a cooldown starting at `BASE_COOLDOWN_MS` (1
     minute), doubling on each repeated reopen, capped at `MAX_COOLDOWN_MS`
     (10 minutes), plus bounded jitter.
   - **HALF_OPEN**: once the cooldown elapses, exactly ONE caller (the
     first to win a conditional, atomic single-row UPDATE) is let through
     as a trial; success closes the breaker completely, failure reopens it
     with a longer cooldown. A trial that never reports back (a crash/hang)
     self-recovers after `HALF_OPEN_TIMEOUT_MS` (30s) rather than deadlocking
     every future call forever.
   - Wired into `lib/qbTokenManager.js#qbApiRequest` (the one canonical
     path every QuickBooks DATA call already goes through) as a gate
     checked BEFORE any network call or token lookup — while open, it
     returns a synthetic failure (`res.status = the string 'circuit_open'`,
     never a number, so it can never be mistaken for a real Intuit HTTP
     status in a log or `failureSummary`) with ZERO network traffic. This
     protects every caller uniformly: inbound reconciliation, estimate
     sync, PDF sync, the legacy proxy routes, `qbSyncTrigger`.
   - Deliberately NEVER applied to the OAuth token-refresh endpoint
     (`callIntuit`/`interpretRefresh` — a completely separate HTTP call) —
     the breaker is about data-call rate limiting, never about whether a
     token can be refreshed, per the explicit requirement that rate
     limiting must never be confused with a revoked/expired credential.
   - Fails OPEN on its own error (a transient `app_settings` read/write
     hiccup never blocks a real QuickBooks call) — see the try/catch around
     every `qbRateLimitBreaker` call in `qbTokenManager.js`.
2. **Early-exit instead of grinding through the rest of a doomed loop** —
   `lib/qbInboundSync.js#syncAllMappedCustomers`, `server.js#runQbEstimateSyncInner`,
   and `server.js#runQbEstimatePdfSync` all now stop iterating the moment a
   call reports the breaker is open (`circuitOpen`/`circuit_open` propagated
   through `qbQuery`/`qbFetch`/`fetchQbCustomer`'s thrown errors), setting
   `stopped_early: true` on the returned stats, rather than continuing
   through dozens more already-doomed, breaker-blocked items. A PDF-fetch
   skip specifically is NEVER recorded as a real failure (no `pdf_status:
   'failed'`, no burned retry attempt) — it is a no-op skip, not a genuine
   PDF-fetch error.
3. **Previously-unpaced loops now paced** — `runQbEstimateSyncInner`'s
   `fetchQbCustomer` loop and `runQbEstimatePdfSync`'s PDF loop each gained
   a light ~150ms pace between items (never after the last one), matching
   `qbInboundSync.js`'s existing 200ms convention — an additive mitigation
   that reduces how often the breaker's retry budget needs to be spent at
   all; the breaker itself is what actually stops a sustained condition.
4. **Cross-process/replica-safe cron re-entrancy** — `lib/advisoryLock.js`
   gained `tryWithAdvisoryLock` (namespace **1005** — see that file's own
   namespace registry), a non-blocking `pg_try_advisory_lock`-based variant
   of the existing `withAdvisoryLock`. This REPLACES the plain in-process
   JS booleans both scheduled QB sync jobs previously used
   (`lib/qbInboundSync.js`'s `_syncing`, `server.js`'s `_estimateSyncRunning`)
   — a session-level Postgres advisory lock is held per CONNECTION, so two
   different connections racing for the same key behave identically whether
   they come from the same process or two separate Railway
   replicas/processes, which a JS boolean never did. `qb-inbound-reconcile`
   and `qb-estimate-sync` use independent keys under the same namespace —
   they can still run concurrently with EACH OTHER (the shared breaker is
   what prevents them from jointly overwhelming Intuit, not this lock); each
   can simply no longer overlap with ANOTHER instance of itself.

**Full data-call-path audit (done as a precondition for merging the Phase 4
PR, not left to chance)**: every QuickBooks data call in this codebase was
confirmed to funnel through the one canonical `qbTokenManager.qbApiRequest`
— `server.js`'s `qbFetch`/`qbQuery`, `lib/qbInboundSync.js`'s `qbQuery`,
`lib/qbSyncTrigger.js`, `lib/qbEstimateInvoice.js`, and every PDF route —
which means the breaker gate protects ALL of them UNIVERSALLY, by
construction, regardless of which specific loop calls it: once open, every
call anywhere in the codebase becomes a free, zero-network-traffic
synthetic failure. This audit found a fifth unpaced, breaker-blind loop
that the first Phase 4 pass missed: `lib/qbSyncTrigger.js#runQbEstimateSyncAsync`
(the webhook-triggered, near-real-time sync — bounded to estimates updated
in the last 24h) had the SAME zero-pacing, no-circuit-detection customer-fetch
loop as the three already fixed, plus its OWN separate in-process `_syncing`
boolean. Fixed identically: paced (~150ms), stops early on a `circuitOpen`
skip, and its re-entrancy guard was upgraded to the same cross-process
`tryWithAdvisoryLock` (namespace 1005, key `qb-webhook-sync` — distinct from
`qb-inbound-reconcile`/`qb-estimate-sync`, so it can still run alongside
them). The remaining QB-calling loops in the codebase
(`routes/leadQB.js`'s manual, admin-triggered, single-lead-scoped
sync-estimates route — its sub-customer and full-QB-estimate-scan loops;
`lib/qbEstimateInvoice.js`'s per-deal estimate/invoice creation) are
single-call or naturally small-volume operations (the full-scan loop
specifically pre-filters by name/email before ever calling the API for a
candidate, "to avoid fetching customers for all 100+ estimates" per its own
comment) — none of them iterate over the WHOLE installation's customers/
estimates the way the four fixed loops do, and all of them are still
unconditionally covered by the same universal breaker gate regardless.
Conclusion: no QuickBooks data-call path in this codebase can generate
real outbound request volume once the breaker is open — the four
previously-unpaced bulk loops were a pacing/early-exit EFFICIENCY fix (fewer
retries spent reaching that point), not the only thing standing between a
sustained condition and continued hammering; the breaker itself is the
actual safety net, and it is structurally universal.
Regression coverage: `test/qbSyncTrigger.test.js` (the new pacing, the
`circuit_open`-stops-the-loop-early test, and the cross-process lock —
same fake-pool convention as `test/qbInboundSync.test.js`).

**System Health now surfaces the breaker's own state**
(`lib/systemHealthChecks.js#checkQuickBooks`): a new, always-present
`circuit_breaker` field (`state`/`consecutive_failures`/`opens_count`/
`cooldown_until` — never a request body, customer id, or amount) is
returned regardless of `verify` (a cheap, read-only `app_settings` SELECT).
When `verify=1` is requested WHILE the breaker is open and still cooling
down, `checkQuickBooks` reports `DEGRADED` directly
(`liveCheck(false, true, 'QuickBooks API rate-limited — circuit breaker
open until ...')`) WITHOUT calling `qbTokenManager.verifyConnection()` at
all — this avoids spending an admin's manual System Health check as yet
another doomed call, and avoids consuming the breaker's one precious
half-open trial slot on a page load rather than real production traffic.
Once the cooldown has elapsed, `checkQuickBooks` proceeds to the real
verify call as normal, which doubles as (and correctly reports the outcome
of) the breaker's own recovery trial. **This never masks a genuinely
revoked credential**: `qbTokenManager.verifyConnection`'s `reconnectRequired`
case reports `degraded: false` (not `true`), which still falls through to
`DISCONNECTED` under the Phase 3 `deriveState` fix — confirmed by a
dedicated test asserting a revoked credential is never reported as
`DEGRADED` even while the breaker is closed.

**Not verifiable from this environment** (no Railway/Intuit production
access here): whether this fix resolves the live "almost every second"
log pattern once deployed, and whether this installation's QB proxy server
actually runs more than one Railway replica (making the cross-process
locking fix load-bearing in production today, rather than purely
defense-in-depth for a future scale-out). Confirming System Health's new
`circuit_breaker` field transitions `closed` → `open` → `half_open` →
`closed` correctly during a real incident, and that the "almost every
second" log pattern stops recurring, is the remaining operator
verification step.

Regression coverage: `test/qbRateLimitBreaker.test.js` (pure unit — the
cooldown formula) + `test/integration/qbRateLimitBreaker.int.test.js`
(real-Postgres — the full closed/open/half-open state machine, concurrent
trial-slot exclusivity, doubled/capped cooldown growth, half-open
self-recovery); `test/qbTokenManager.test.js` (the breaker gating wired
into `qbApiRequest` — open skips the network call entirely, closed
proceeds and reports success, a terminal failure reports exactly once
(never per-attempt), an isolated retried blip never counts as a failure, a
breaker-check error fails open); `test/qbInboundSync.test.js` (stops early
on a mid-loop `circuit_open`, the cross-process lock skip);
`test/advisoryLock.test.js` (`tryWithAdvisoryLock`'s acquire/skip/release/
throw-still-releases behavior, independent keys never cross-coupling);
`test/qbEstimateSyncCapacity.test.js` (the re-entrancy guard assertion
updated from the old boolean to the new advisory lock);
`test/systemHealthChecks.test.js` (breaker-open-cooling-down skips the live
call and reports DEGRADED; an elapsed cooldown lets the trial call through;
a revoked credential is never masked; `circuit_breaker` is surfaced even
without `verify`; a breaker-read failure degrades gracefully).

## QuickBooks persistent 429 after Phase 4 + company-identity verification + sync-status honesty (October 2026 reliability audit, Phase 5)

**Context**: after Phase 4's circuit breaker shipped, production logs still
showed sustained 429s — `opens_count` climbing (3/4/5 with cooldowns
244816ms/480225ms/604608ms, matching `computeCooldownMs` exactly) and
`inbound sync stopped at customer 2/100` every single 15-minute tick. A
separate investigation also confirmed (read-only, via code trace — see
below) that the CRM is correctly authorized against **EC Construction
Group** specifically (the Intuit Developer *workspace* name, "EC Renewables
Inc.", is unrelated to which QuickBooks *company* a given OAuth
authorization connects to — that is entirely the operator's choice on
Intuit's own consent screen, taken verbatim as `realmId` with zero
independent validation by this codebase). This phase fixes the root cause
of the persistent 429s and the Integrations page's dishonest sync-status
display found during that same investigation.

**Confirmed root cause of the persistent 429s (not a hypothesis — reverse-
engineered directly from the breaker's own cooldown formula against the
reported log values, and confirmed by reading the scheduler code)**:
`MAX_COOLDOWN_MS` was 10 minutes — strictly **less** than the 15-minute
interval both the QB Estimate Sync and QB Inbound Reconciliation crons run
on. Once `opens_count` grew large enough to hit that cap, the cooldown had
**always already elapsed by the next cron tick**, so every single tick
spent its one half-open trial against the real Intuit API no matter how
long the underlying rate-limit condition had actually persisted — the
breaker was never malfunctioning; it was granting exactly one real trial
every 15 minutes, which is as often as the cron schedule allowed, giving
Intuit's own sustained limit no more than 15 minutes of real quiet before
being probed again. **Fix**: raised to 30 minutes (`lib/qbRateLimitBreaker.js`)
— two full cron intervals of real silence before the next trial. This is a
backoff-duration change, not a retry-count or frequency increase (the
per-call bounded retry and single-trial-per-cooldown mechanics are
unchanged). A secondary, smaller contributor found in the same trace:
`server.js#handleGetCompany` (the Integrations page's CompanyInfo lookup,
fired once per page load) had no breaker-awareness at all — a page load
during an elapsed cooldown could win and then burn the one shared recovery
trial on a company-name display instead of leaving it for the real sync
cron. Fixed by giving it the same pre-check short-circuit
`lib/systemHealthChecks.js#checkQuickBooks` already had, factored into a
shared, pure (state-reading, never state-mutating) `lib/qbRateLimitBreaker.js#isCoolingDown(state)`
helper — distinct from `checkAndMaybeAllow()`, which flips `open`→`half_open`
and consumes the trial the instant it's called. `checkQuickBooks` was
refactored to call the same shared helper (no behavior change, removes a
duplicated inline check).

**Company identity — verified, not assumed**: `server.js#handleAuthCallback`
takes `realmId` verbatim from the OAuth redirect/request body with zero
independent validation; the credential store's `pgLoadActive`
(`lib/integrationCredentialStore.js`) throws loudly — `'Multiple connected
credentials exist... refusing to pick an arbitrary record'` — if more than
one `status='connected'` row ever exists for the same
`{provider, credentialType, environment}`, so a stale/duplicate company
connection cannot be silently mis-selected; it would instead break every
QB call with that specific error, which is not what the 429 logs show,
confirming (not merely assuming) there is exactly one active credential row
today. `routes/leadQB.js`'s existing per-lead estimate sync and
`server.js`'s `GET /company` / `POST /qb/get-company` (which the
Integrations page already calls and displays — `company.CompanyName` — see
below) are both the one, pre-existing mechanism that proves company
identity against Intuit directly; no new mechanism was needed. A real
mismatch would most likely show as a 401/403 ("AuthenticationFailed"), not
a 429 — the two investigations are independent; nothing here suggests the
429s were ever company-identity-related.

**Environment-resolution split closed (`lib/qbEnvironment.js`, new)** —
found during the same trace, a separate (not the 429's cause, but a real
latent risk the user asked to be unified): `server.js` and
`lib/systemHealthChecks.js` resolved the API hostname from `QB_ENVIRONMENT`
(default `'sandbox'`) while `lib/qbInboundSync.js`, `lib/qbSyncTrigger.js`
and `lib/qbEstimateInvoice.js` separately resolved which **stored
credential** to load from a second, independent variable, `QB_SANDBOX`
(default `'production'` — the opposite default). The two only agreed in
this installation because `QB_ENVIRONMENT=production` is explicitly set and
`QB_SANDBOX` is unset. If `QB_ENVIRONMENT` were ever accidentally unset,
those three modules would still load the **production** credential (from
`QB_SANDBOX` defaulting false) while sending the request to the **sandbox**
hostname (from `QB_ENVIRONMENT` defaulting `'sandbox'`) — a production
access token presented to Intuit's sandbox API, which Intuit would reject
outright (401/403, not a silent cross-company sync). `lib/qbEnvironment.js`
is now the ONE place `QB_ENVIRONMENT` is read for both hostname (
`resolveQbApiBase`) and credential-namespace selection — `server.js`,
`lib/systemHealthChecks.js#checkQuickBooks`, `lib/qbInboundSync.js`,
`lib/qbSyncTrigger.js`, `lib/qbEstimateInvoice.js` and `routes/leadQB.js`'s
cosmetic QB-app deep-link builder all resolve through it now; `QB_SANDBOX`
is no longer read by any hostname- or credential-selection code path
anywhere. Fails safe (never defaults to `'production'`, the
higher-consequence environment, on a missing/invalid value — keeps the
historical `'sandbox'` fallback) and fails visibly (`misconfigured: true`,
logged once per process and surfaced via `buildHealthPayload()`'s new
`environmentMisconfigured` field and `checkQuickBooks`'s new
`environment_misconfigured` field) rather than silently guessing. No
Railway variable was added or changed — `QB_ENVIRONMENT=production` being
already correctly set means this is purely a structural hardening with zero
behavior change for this installation today.

**Integrations page sync-status honesty** — `crm-frontend/src/pages/Integrations.jsx`'s
"Last Sync: Never" / zero client/estimate/invoice counts were traced to
hardcoded `Promise.resolve([])` placeholders with an explicit "QBSyncJob/
QBSyncLog — no Railway API yet" comment — these entities were never
implemented on Railway, so that card always rendered empty regardless of
real sync health, which is exactly the symptom the user's manually-inspected
diagnostics reported. Fixed with real, queryable evidence instead of
inventing a job-log feature:
- **`sync_cursors` now has `last_attempted_at`** (`db/migrations/2026-67-sync-cursors-last-attempt.sql`,
  additive, backfilled from existing `last_successful_sync_at`) alongside
  the pre-existing `last_successful_sync_at` — the two are now tracked
  independently via `lib/syncOutcome.js#classifySyncOutcome({attempted,
  succeeded, failed, stoppedEarly}) -> 'no_work'|'success'|'partial'|
  'blocked'|'failed'` (`isSuccessfulOutcome(outcome)` gates whether
  `last_successful_sync_at` advances — only `'success'`/`'no_work'` do; a
  partial/blocked/all-failed tick still records `last_attempted_at` so
  "last attempt" is never conflated with "last success"). Both
  `server.js#runQbEstimateSync`'s existing `quickbooks_estimates` cursor
  save and a NEW `quickbooks_inbound_reconcile` cursor save (added to the
  `qb-inbound-cron` tick, which previously only ever `console.log`'d its
  result — there was no durable record inbound reconciliation ever ran at
  all) now use this classifier. Found and fixed in the same pass:
  `stats.failed` in `runQbEstimateSync` was declared but never actually
  incremented anywhere in the loop (every per-item failure only pushed to
  `stats.errors`) — now set from `stats.errors.length` before the cursor
  save, so the persisted failure count is real.
- **`lib/qbSyncStatus.js`** (new) is the read model: both cursors (last
  success, last attempt, outcome, sanitized last-error reason) plus real
  counts — `estimates_synced` (`handoff_estimates WHERE sync_source =
  'QuickBooks'`), `invoices_synced` (`qb_invoices_cache`), `customers_synced`
  (`DISTINCT leads.qb_customer_id`) — and the circuit breaker's own state.
  Every section independently reports `available: false` on its own query
  failure rather than a fabricated `0`. Exposed read-only via
  `POST /qb/sync-status` (`requireProxySecret`, same gate as
  `/qb/auth-status`).
- **Frontend**: `Integrations.jsx`'s fictional "Last Job" card (a 5-metric
  grid that could never populate) was replaced with two real cards — one
  per cursor — each showing an outcome badge (Succeeded/Partially succeeded/
  Blocked (rate-limited)/Failed/Nothing to sync), last successful run, last
  attempt, and the latest sanitized failure reason when present. The three
  top-level stat tiles (Clients/Estimates/Invoices Synced) now render
  "Unavailable" rather than `0` whenever the underlying count query failed,
  never presenting an unverified zero as fact. The now-fictional
  `failedLogs`/`recentLogs`/`MiniStat`/`ActionBadge` dead code (never
  populated by anything real) was removed rather than left half-wired.

**CompanyInfo error handling** (`server.js#handleGetCompany`, the October
2026 "blank Company Name" incident from the prior investigation) — this
route previously threw on ANY failure, and the frontend's own
`.catch(() => ({}))` discarded the reason entirely, so a 429, a
circuit-breaker skip, a genuinely revoked credential, and a bare network
error all rendered identically (blank fields), reading as "disconnected"
even though company identity may already be independently verified
correct. Fixed: `handleGetCompany` now ALWAYS responds `200` with a typed
`{ company, available, reason, message, retry_at }` shape —
`classifyCompanyInfoFailure(e)` maps `reconnectRequired`/`401` →
`'reconnect_required'`, a breaker skip → `'circuit_open'`, `429` →
`'rate_limited'`, `5xx` → `'network_failure'`, another 4xx →
`'unavailable'`, and a bare exception with no `.status` (a raw network/
fetch error) → `'network_failure'`. `QBDiagnosticsPanel.jsx` and
`Integrations.jsx` now render this distinctly (an amber "temporarily
unavailable" note and explanatory banner) instead of a blank "—" that
reads as disconnected.

**Financial data pipeline (Handoff → QuickBooks → CRM) — validated, not
modified**: no new direct Handoff integration was added (per explicit
instruction); the existing matching/dedup/idempotency logic in
`lib/qbMatch.js`, `server.js#runQbEstimateSync`'s manual-match guard, and
`lib/qbInboundSync.js`'s customer/invoice/payment reconciliation are
unchanged — only their environment-resolution call sites were touched (see
above), and the full pre-existing regression suite for this pipeline
(`test/qbMatch.test.js`, `test/qbEstimateSyncCapacity.test.js`,
`test/qbEstimateSyncManualMatch.test.js`, `test/qbInboundSync.test.js`,
`test/estimateSyncRestoration.test.js`) passes unchanged, confirming no
behavior change to customer/estimate/invoice/payment matching. No bulk
resynchronization was triggered from this environment (no live Intuit
access here at all — this was a pure code change + unit/source-level test
pass).

**Not verifiable from this environment** (no Railway/Intuit production
access here): whether the raised `MAX_COOLDOWN_MS` actually lets the live
429 condition clear (that depends on Intuit's own, unknown, actual
rate-limit window — this fix removes our own self-inflicted
every-15-minutes re-probing, which is the one thing code alone can fix; if
Intuit's real limit needs longer than 30 minutes of quiet, the breaker will
still reopen, just far less often than before), and whether the stored
`realm_id`'s Intuit-side company name is "EC Construction Group" (the
Integrations page's existing Company Name field, now also correctly
distinguishing a transient lookup failure from the real value per the fix
above, is the one place to confirm this live). Confirming both is the
remaining operator verification step.

Regression coverage: `test/qbRateLimitBreaker.test.js` (`MAX_COOLDOWN_MS`
now exceeds the 15-minute cron interval; `isCoolingDown`'s true/false
matrix); `test/qbEnvironment.test.js` (the resolver's valid/invalid/unset/
case-insensitive matrix, the fail-safe-not-production fallback, the
once-only misconfiguration warning); `test/qbEnvironmentConsistency.test.js`
(source-level proof every module now resolves through the shared module,
and that a contradictory `QB_SANDBOX` is provably ignored);
`test/syncOutcome.test.js` (the outcome classifier's full decision matrix);
`test/qbSyncStatus.test.js` (the read model — real data, and independent
`available:false` per failing section, never a fabricated 0);
`test/qbCompanyInfoFailureClassification.test.js` (the extracted
classifier's full branch matrix); `test/qbGetCompanyWiring.test.js` and
`test/qbSyncCursorPersistence.test.js` (source-level wiring proof, same
convention as `test/qbEstimateSyncManualMatch.test.js`, since `server.js`
has top-level side effects and isn't directly requirable);
`test/systemHealthChecks.test.js` (updated breaker stubs for the new shared
`isCoolingDown` call); `test/qbTokenManager.test.js` (updated for
`qbInboundSync.js`'s renamed `QB_ENVIRONMENT` variable);
`crm-frontend/src/pages/Integrations.qbAuth.test.jsx` (unchanged, still
passing) and `test/deadPagesAndMobileGrid.test.js` (updated — the fictional
5-column "Last Job" grid it guarded no longer exists; now guards the
general no-bare-wide-grid property).

## QuickBooks webhook reliability + intuit_tid capture (October 2026 reliability audit, Phase 6)

**Context**: PR #49 (Phase 5) deployed successfully, but production 429s had
not cleared even after 30+ minutes of real cron-only silence — `opens_count`
reached 114, and the math (reopen cadence × elapsed time since the breaker
was first deployed) showed the breaker had been open essentially
continuously for 32+ hours, spanning both the old 15-minute and new
30-minute cooldown regimes. A single isolated call still failing after that
long a silent window is not consistent with an ordinary short-term rate
limit — this pointed at either an account/app-level Intuit-side condition
(requiring Intuit Developer Support escalation) or an unaccounted-for
source of QuickBooks traffic our own analysis had missed. This phase closes
the latter: a real, previously-unaudited traffic source.

**Confirmed new finding: `routes/qbWebhook.js` was never accounted for in
Phases 3–5.** Every prior rate-limit investigation only analyzed the two
scheduled 15-minute crons. Reading the webhook receiver found it
unconditionally triggered a FULL `lib/qbSyncTrigger.js#runQbEstimateSyncAsync`
(24h estimate rescan) AND a FULL `lib/qbInboundSync.js#syncAllMappedCustomers`
(~100-customer reconciliation) on every relevant Intuit notification — not a
targeted sync of the single changed entity. Given this installation's
documented architecture (Handoff pushes estimates directly into this
QuickBooks company — see "Handoff → QuickBooks → CRM estimate sync" above),
each Handoff-side create/update is a plausible trigger for an extra,
unscheduled full reconciliation pass, completely independent of the cron
schedule. `lib/advisoryLock.js#tryWithAdvisoryLock` prevents two such runs
from literally overlapping, but does nothing to prevent back-to-back runs
once a prior one finishes — and each one is an uncoordinated extra consumer
of the shared circuit breaker's one precious half-open recovery trial: a
webhook-triggered trial failing re-opens the breaker exactly like a
cron-triggered one would, silently resetting the recovery clock at a moment
the two scheduled crons' own cooldown window might otherwise have been
genuinely quiet.

**Fixes (`routes/qbWebhook.js`, new `lib/qbWebhookDebounce.js`):**
- **Breaker-aware**: before triggering, the webhook handler now peeks (via
  `lib/qbRateLimitBreaker.js#isCoolingDown` — pure, never consumes the
  trial) the shared breaker's state; while cooling down, it skips the
  trigger entirely and logs why, leaving the scheduled cron as the recovery
  path. This can never lose the underlying change — a full reconciliation
  reflects QuickBooks' current state at query time, which by definition
  already includes any change Intuit has already notified us about, so the
  next cron tick (≤15 minutes later) picks it up regardless.
- **Bounded debounce** (`lib/qbWebhookDebounce.js`, new): at most one
  webhook-triggered full rescan may start per 60-second window, enforced via
  the SAME atomic-claim-in-`app_settings` pattern the circuit breaker
  already uses (`INSERT ... ON CONFLICT DO UPDATE ... WHERE <stale>
  RETURNING`), so it is correct across multiple Railway replicas, not just
  within one process. Fails OPEN on its own error (a debounce-mechanism bug
  must never silently suppress a real sync). A burst of many rapid webhook
  deliveries (e.g. Handoff batch-creating several estimates within
  seconds) now triggers exactly one rescan, not one per delivery.
- **Signature verification fail-closed in production** (the same insecure
  default `routes/metaWebhook.js#verifyMetaSignature` was already fixed
  for): `verifyIntuitSignature` previously returned `true` (skip
  verification) whenever `QB_WEBHOOK_VERIFIER_TOKEN` was unset, silently
  accepting ANY unauthenticated POST as a genuine Intuit event. Now: when
  `lib/qbEnvironment.js`'s resolved environment is `'production'`, a
  missing token fails CLOSED — `503 not_configured`, the same
  distinct-from-`401` convention `metaWebhook.js` already established — so
  an operator can tell "not configured" from "a real but invalid signature"
  from the status code alone. Outside production (sandbox/dev), the
  historical lenient accept-without-verification behavior is preserved, but
  now always logged, never silent. **Operator action required before this
  deploys to a working state**: `QB_WEBHOOK_VERIFIER_TOKEN` must already be
  set on the `qb-proxy-server` Railway service, or this change will start
  rejecting Intuit's real production webhook deliveries with 503 the moment
  it deploys. This environment has no way to verify whether that variable
  is currently set — confirming it, and only then deploying, is the
  required pre-deploy operator step for this specific change (same
  "verify before relying on it" pattern as `TWILIO_WEBHOOK_BASE_URL`'s own
  incident above).
- **`lib/qbInboundSync.js`/`lib/qbEstimateInvoice.js`/`lib/qbMatch.js`'s
  matching/dedup/idempotency logic is completely unchanged** — the breaker
  and debounce guards can only ever SUPPRESS a webhook-triggered trigger,
  never cause an extra one beyond what already existed, so they introduce
  no new duplicate-record risk; the existing idempotent upsert behavior
  (by `qb_estimate_id`/`qb_invoice_id`) remains the actual guarantee against
  duplicates, unchanged and already covered by
  `test/qbEstimateSyncManualMatch.test.js`/`test/qbEstimateSyncCapacity.test.js`/
  `test/qbInboundSync.test.js`.
- **The scheduled 15-minute reconciliation cron is untouched** and remains
  the always-running, authoritative recovery path regardless of this
  webhook's own behavior — nothing in this phase changes its schedule,
  logic, or the `sync_cursors` evidence Phase 5 already wired up for it.

**`intuit_tid` capture** (`lib/qbTokenManager.js#getIntuitTid`, new):
Intuit's own request-correlation id — the one diagnostic Intuit Developer
Support explicitly asks for on a rate-limit case — was never captured
anywhere in this codebase before now, so no past failed request's id was
recoverable from Railway logs. `getIntuitTid(res)` reads the `intuit_tid`
(or `intuit-tid`) response header and is wired into the ONE canonical
`qbApiRequest` path (`lib/qbTokenManager.js`) at both the per-attempt
transient-retry log line and the terminal (retries-exhausted,
reported-to-the-breaker) log line — since every QuickBooks data call in
this codebase already funnels through this one function (`server.js`'s
`qbFetch`, `lib/qbInboundSync.js`, `lib/qbSyncTrigger.js`,
`lib/qbEstimateInvoice.js`, `lib/systemHealthChecks.js`), this one change
point gives universal coverage with no per-call-site duplication needed.
The result object returned by `qbApiRequest` now also carries `intuitTid`
for any caller to log/use (`server.js#qbFetch` forwards it into both its
own thrown error and its `tokenStore.markError` call). Always safe to log
in full — it is a correlation UUID, never a credential or token.

**Draft Intuit Developer Support case** (no credentials/tokens included —
see the prior investigation's full draft; summary): app "EC CRM Sync"
(production), the verified production `realm_id` (visible in the CRM's
Integrations Diagnostics panel), a 32+ hour history of isolated calls
continuing to return 429 even after 30+ minutes of total silence under
that realm, representative timestamps, and the affected endpoints
(`Estimate`/`Invoice`/`Payment` queries, `CompanyInfo` reads). This
environment cannot file the case itself (no Intuit Developer account
access) — filing it, with the real `realm_id` filled in, is an operator
action.

**Not verifiable from this environment** (no Railway/Intuit production
access here): whether `QB_WEBHOOK_VERIFIER_TOKEN` is actually set in
production today (the pre-deploy blocker called out above), actual
real-world webhook delivery frequency/volume (the structural
amplification risk this phase fixes is code-confirmed; whether it was
actually the dominant contributor to the specific 32-hour incident is
not), and whether Intuit confirms an account-level condition once the
support case is filed. Confirming the webhook fix's effect requires
watching Railway logs for `[qb-webhook]` lines (debounced / cooling-down
skips vs. triggered rescans) after deploy — a code-level fix alone cannot
prove the live incident's exact cause.

Regression coverage: `test/qbWebhookDebounce.test.js` (the atomic
claim-if-stale semantics — first call succeeds, a rapid burst claims
exactly once, a call after the window elapses succeeds again, a DB failure
fails open and logs); `test/qbWebhookFailClosed.test.js` (HTTP-level, real
Express server, no live DB needed — the 503-in-production/lenient-outside-
production matrix, signature verification's full true/false matrix,
breaker-cooling-down skip, debounce-denies skip, a correctly-signed empty
payload never triggers a sync, the GET handshake unaffected);
`test/qbTokenManager.test.js` (new `getIntuitTid` unit tests plus
`qbApiRequest` tests proving the id is logged on both the retry and
terminal-failure log lines and attached to the returned result, and that a
response with no id never logs or attaches a bogus value).

## Handoff Estimates (via QuickBooks) health-reporting fix (November 2026)

**Production report**: System Health showed "Handoff Estimates (via
QuickBooks)" as Degraded, with "Last automatic sync: September 10, 2026" —
roughly seven weeks stale — while Railway startup logs confirmed the
separate QB Inbound Reconciliation cron (invoices/payments) was running
every 15 minutes, and Railway env vars showed `QB_SYNC_CRON_ENABLED=false`.

**Confirmed root cause (code-level; this environment has no production DB
or network access to independently confirm the live timestamps, only the
operator-supplied evidence above)**: `QB_SYNC_CRON_ENABLED=false` disables
the QB Estimate Sync cron (`server.js#runQbEstimateSync` +
`runQbEstimatePdfSync`) — the **only** writer of the `sync_cursors` row
(`integration = 'quickbooks_estimates'`) that
`lib/systemHealthChecks.js#checkHandoffEstimatesSync` reads for its
timestamp. The QB Inbound Reconciliation cron the Railway logs showed
running is a **completely separate, unconditionally-scheduled** job
(`lib/qbInboundSync.js#syncAllMappedCustomers`) that only syncs
Invoices/Payments for already-mapped customers — confirmed via grep, it
never references `Estimate` at all, and writes its own, different cursor
(`quickbooks_inbound_reconcile`). The two crons' independent gating is real
(by design, per the "QB Estimate Sync Cron" / "QB Inbound Reconciliation
Cron" header comments in `server.js`) — the Degraded status was not a false
positive: the scheduled estimate rescan genuinely had not run since
whatever its last successful tick was before the flag was set.

**A second, independent reporting-logic gap found during the same
investigation** (distinct from the real disabled-cron finding above): the
PREVIOUS implementation's `cursor?.last_successful_sync_at ||
counts?.last_synced_at` fallback would have silently preferred a FRESHER
webhook/manual-sync timestamp over a stale cron timestamp had the cursor
row been entirely absent — meaning a disabled scheduled sync could, in a
different data shape, have been invisibly masked by recent webhook/manual
activity and reported as healthy. This was fixed as a matter of principle
(the explicit requirement this fix was built against: "a disabled scheduled
sync must remain clearly visible, even if webhook activity is recent"), not
because the exact masking scenario was proven to have occurred in
production.

**Fix** (`lib/systemHealthChecks.js#checkHandoffEstimatesSync`,
`lib/qbSyncCronConfig.js` new): the check now reports three independent
pieces of evidence instead of collapsing them into one timestamp:
- `scheduled_sync` — the cron's own `last_successful_sync_at` AND
  `last_attempted_at` (the latter written on every tick regardless of
  outcome, so staleness there specifically proves the cron hasn't even
  attempted to run), PLUS `enabled` — whether
  `QB_SYNC_CRON_ENABLED` actually allows the cron to run at all, resolved
  via the new `lib/qbSyncCronConfig.js#isEstimateSyncCronEnabled()` — the
  SAME function `server.js`'s own cron-registration gate now calls (the
  inline `=== 'false'` check it used to duplicate was removed), so the two
  can never silently disagree about this flag — the same class of
  duplicated-env-var-logic bug this codebase already paid for once with the
  `QB_ENVIRONMENT`/`QB_SANDBOX` split (see `lib/qbEnvironment.js`'s header).
- `webhook_sync` — when the QB webhook receiver last actually triggered a
  rescan, read from the SAME `app_settings` debounce row
  `lib/qbWebhookDebounce.js` already maintains. This is a precise,
  directly-attributable signal, chosen deliberately over trying to infer
  "last webhook activity" from `handoff_estimates.source` — that column is
  set only at row CREATION (confirmed via code read: neither the cron's nor
  the webhook's `rda.update(...)` calls include `source`), so it cannot
  reliably say which sync path most recently touched an already-existing
  row.
- `recency` — unchanged in shape: live `COUNT(*)`/matched/unmatched totals
  and the table-wide `MAX(last_synced_at)`, covering all sync paths
  together (cron + webhook + manual).

The overall `ok`/`degraded` verdict **never** reports healthy while
`QB_SYNC_CRON_ENABLED=false`, regardless of how recent webhook/manual
activity is — recent webhook activity is surfaced as additional context in
the message text, never as a substitute for "the scheduled sync is
working." `crm-frontend/src/pages/SystemHealth.jsx`'s Handoff Estimates
card now renders both `scheduled_sync` (Enabled/Disabled, last success,
last attempt, a warning banner when disabled) and `webhook_sync`
(recently-active indicator, last-triggered timestamp) as separate detail
blocks, so an admin sees the disabled-cron state and any webhook activity
side by side rather than one collapsed figure.

**Restrictions honored**: `QB_SYNC_CRON_ENABLED` was NOT changed (still
`false` in this installation unless an operator changes it); no manual or
bulk synchronization was triggered; no OAuth/Railway variables/Intuit
console settings were touched; no financial records were modified.

**Not verifiable from this environment** (no Railway or production
database access here): the live current values of the `quickbooks_estimates`
and `qb_webhook_debounce` rows this fix reads, whether the webhook has
actually fired since being configured, and the live circuit-breaker state
(`qb_rate_limit_breaker`). Checking System Health's Handoff Estimates card
after this deploys — and, if deeper confirmation is needed, querying
`POST /qb/sync-status` directly — is the remaining operator verification
step.

Regression coverage: `test/qbSyncCronConfig.test.js` (the shared resolver's
full value matrix, plus a source-level proof `server.js`'s cron gate
actually calls it instead of re-checking the env var inline);
`test/systemHealthChecks.test.js` (`checkHandoffEstimatesSync`'s six
scenarios — missing sync data, a healthy recent cron run, a stale cursor
with the cron enabled, a disabled cron with no webhook activity, a disabled
cron WITH recent webhook activity proving it is never reported healthy, and
a total query failure degrading gracefully);
`crm-frontend/src/pages/SystemHealth.test.jsx` (the new `scheduled_sync`/
`webhook_sync` detail blocks, including the disabled-cron warning and the
recent-webhook-never-masks-disabled-cron case asserting the state badge
stays Degraded, never Connected).

## Google Contacts sync — architecture, and the "Configured vs Connected" health-reporting gap (November 2026)

**Production report**: System Health showed Google Contacts as
"Configured" (not "Connected"), credential source `service_account`, a
message saying a live connectivity check is unavailable and
install-specific impersonation/account setup is required, `0` pending/
retrying, and a last-sync timestamp of October 29, 2026 — while the
operator independently confirmed (on her own phone, outside the CRM) that
customer names ARE appearing in Google Contacts. This investigation traces
the real sync architecture and fixes the health card's messaging; **no
Google credential, sync behavior, or contact data was touched.**

**Sync architecture (code-level, confirmed by reading the source — no live
Google API call was made from this environment)**:
- Auth: a single service account (`GOOGLE_SERVICE_ACCOUNT_KEY`) using
  Google Workspace domain-wide delegation — the People API has no
  "service account acting as itself" path; every call must impersonate a
  real Workspace mailbox (`lib/googleContactsClient.js`).
- **Destination is PER-LEAD, not a single fixed mailbox**:
  `lib/googleContactsOutbox.js#processContactsOutbox` impersonates
  `lead.owner_email` (the lead's assigned rep's own Workspace mailbox) when
  set, falling back to `DEFAULT_SUB = process.env.GOOGLE_CONTACTS_SUB ||
  'yaron@ecconstructiongroup.com'` (a pre-existing, hardcoded company-
  specific fallback — the kind of literal "Development rules" above
  already tracks as known debt; not introduced by this pass, not changed
  here, since changing it has real behavior consequences for live contact
  sync and needs its own deliberate review). This is WHY a given customer's
  contact appears on a SPECIFIC rep's phone (their own Workspace account),
  with unowned leads landing in Yaron's.
- Enqueue → process pipeline: `lib/googleContactsOutbox.js#enqueueContactSync`
  inserts a `google_contacts_outbox` row (idempotent per lead — skips if one
  is already pending/processing) and flips the lead's own
  `google_contact_sync_status` to `'pending'`. The row is later claimed and
  processed by `scripts/calendarOutboxWorker.js` (the `noble-illumination`
  Railway worker, same process that handles Calendar sync), which calls
  `googleContactsClient.createOrUpdateContact()`. On success it records
  `google_contact_sync_status='synced'`, `google_contact_resource_name`,
  and — critically — `google_contact_synced_at` (set ONLY on a real sync
  success, migration `2026-38`); on failure it records
  `google_contact_sync_status='error'` + `google_contact_sync_error` and
  retries the outbox row with exponential backoff (30s→1800s cap, dead
  after 5 attempts).
- **Enqueue call sites — confirmed present and intact, no regression from
  the four gaps the "Open, known-limitation items" section below already
  documents as fixed**: `routes/leads.js` `POST /` (create), `PUT /:id`
  (edit — the most impactful of the four, since without it a lead only
  ever synced once, at creation), `PUT /by-external/:externalRef`
  (upsert), and `routes/metaWebhook.js` (both its with-appointment and
  lead-only branches) — verified via direct grep + line-range mapping
  against `routes/leads.js`'s own route table, not assumed from the prior
  session's notes alone.
- `lib/googleContactsClient.js#findContact`'s last-10-digits phone
  comparison (the de-duplication fix from the same prior pass) is also
  confirmed still in place.

**Evidence the CRM actually records, and what the reported numbers mean**:
`lib/systemHealthChecks.js#checkGoogleContacts`'s `sync_evidence` —
`pending_count` (`COUNT(*) WHERE status IN ('pending','failed')`),
`dead_count` (`COUNT(*) WHERE status = 'dead'`), and `last_synced_at`
(`MAX(updated_at) WHERE status = 'synced'`) over `google_contacts_outbox`
— is exactly what the reported "0 pending/retrying" and "last sync October
29" come from. This is REAL evidence of a genuine, successful Google API
write at that timestamp — not a cosmetic or fabricated number. One
important nuance (parallel to, but distinct from, the Handoff Estimates
investigation above): Google Contacts sync is EVENT-DRIVEN (a lead being
created/edited), not a fixed-interval cron, so a gap since the last sync
by itself does not imply breakage the way cron staleness does — it may
simply mean no lead needed syncing in that window. This investigation
does NOT apply the Estimates fix's "disabled cron" staleness logic here,
since there is no equivalent always-scheduled job whose absence would be
a comparable red flag — doing so would risk a false "stale" alarm on a
perfectly healthy, idle queue.

**Why the card says "Configured", not "Connected" — confirmed, not
guessed**: `checkGoogleContacts` requires `GOOGLE_CONTACTS_SUB` to be set
before it will even attempt a live People API self-lookup
(`GET /v1/people/me`, impersonating that mailbox) — deliberately, so the
health-check code path never has to guess or hardcode an installation-
specific mailbox to impersonate (explicitly NOT reusing the EC-specific
`YARON_EMAIL` fallback the real sync worker uses — a correct, deliberate
abstraction boundary, not a bug). The reported card text ("install-specific
impersonation/account setup is required") is the GENERIC message any
integration gets in this exact state (`crm-frontend/src/pages/
SystemHealth.jsx`'s shared `CONFIGURED && !supports_live_check` block) —
it is not Google-Contacts-specific wording. This, taken together with the
card's own message, confirms `GOOGLE_CONTACTS_SUB` is unset in this
installation; the real sync worker is unaffected by this (it has its own
fallback), so this is a HEALTH-REPORTING gap, not a sync gap — matching
the operator's own independent observation that sync works.

**Can a safe, read-only check report "Connected" here? Yes — and it
already exists; no code change was needed for that path**: setting
`GOOGLE_CONTACTS_SUB` to a real mailbox an operator is comfortable
impersonating for a read-only self-lookup (any real Workspace user with
Contacts access, e.g. `yaron@ecconstructiongroup.com`, the same mailbox
the real worker's fallback already impersonates for actual sync writes) is
all that's needed — `?verify=1` then performs exactly that safe, read-only
call and reports a genuine CONNECTED. This environment made no such
change (an operator/Railway-variable action, explicitly out of scope and
not requested). **Deliberately NOT done**: inferring "Connected" purely
from historical `sync_evidence` (a recent successful sync) without an
actual live call — this would conflate "has worked recently" with "is
verified right now," the same category error the Handoff Estimates fix
was built to avoid in the other direction (never let stale evidence imply
health; symmetrically, never let past success imply a current live
connection either). `state` computation is unchanged.

**Fix implemented**: `lib/systemHealthChecks.js#checkGoogleContacts` now
returns an explicit `sub_configured` boolean (whether `GOOGLE_CONTACTS_SUB`
is set) in every return branch — previously the response gave no direct
way to know WHY no live check could run, only a generic absence.
`crm-frontend/src/pages/SystemHealth.jsx`'s Google Contacts card now shows
a specific explanatory block when `state === 'CONFIGURED' &&
sub_configured === false`: naming the exact missing env var and what
setting it would enable, and then — distinctly — interpreting the
existing `sync_evidence` correctly: a recent successful sync is labeled
"real, historical proof the integration has been working, just not a
live, real-time guarantee" (never "Connected"); the absence of any
recorded sync is labeled as a genuine open question ("could mean no lead
has needed syncing yet, or that sync is failing") rather than silently
implying either outcome.

**Restrictions honored**: no Google Contacts created, modified, deleted,
or duplicated; no bulk sync triggered; no service account reconnected or
replaced; no production secrets or Google permissions changed; QuickBooks
and Meta integrations untouched.

**Not verifiable from this environment** (no Railway or production
database access here): the live current values of `google_contacts_outbox`
rows, whether `GOOGLE_CONTACTS_SUB` is set in production today (deduced
from the reported UI text, not independently queried), and whether the
four previously-documented auto-sync fixes (see "Open, known-limitation
items" below) have been confirmed working against live production data —
all of that remains exactly as previously documented: an open,
live-environment verification step for the operator.

Regression coverage: `test/systemHealthChecks.test.js` (`checkGoogleContacts`'s
new `sub_configured` field across all three branches — credential missing,
sub unset, sub set — plus a dedicated case proving real recent sync
evidence is reported alongside the no-live-check state without ever being
presented as if it were a live check); `crm-frontend/src/pages/
SystemHealth.test.jsx` (the new explanatory block's three states —
recent-evidence, no-evidence, and sub-configured-so-block-never-renders —
asserting "Connected" is never shown without `sub_configured: true`).

## Google Contacts live health check HTTP 403 production incident (November 2026, fixed)

**Production report**: immediately after `GOOGLE_CONTACTS_SUB` was set and
PR #52 deployed, running "Run Live Checks" flipped Google Contacts from
Configured to **Disconnected**, with the exact error `"Google Contacts
check failed HTTP 403"`. The operator independently confirmed real contact
sync was (and remained) unaffected — contacts kept appearing on reps'
phones.

**Root cause, confirmed by direct code comparison (not guessed, and not
independently verified against live Google API documentation — no network
access in this environment)**: the live check's error message template
(`` `Google Contacts check failed HTTP ${res.status}` ``) matches the
reported error EXACTLY, and that template appears in exactly one place in
this codebase — immediately after a successful `getAccessToken(sub)` call,
wrapping a `GET https://people.googleapis.com/v1/people/me?personFields=names`
fetch. This pinpoints the failure precisely: the OAuth token exchange
itself succeeded (a genuinely missing scope, missing domain-wide-delegation
grant, or wrong impersonated account would have thrown a DIFFERENT,
distinct error from `getAccessToken()` itself —
`lib/googleContactsClient.js`'s own `CONTACTS_SCOPE_NOT_CONFIGURED`/501
path, or a `Google contacts token exchange failed ...` message — neither
of which matches what was reported). The 403 happened strictly on the
SUBSEQUENT People API call, using a token that was already valid for the
`https://www.googleapis.com/auth/contacts` scope, the same service account,
and the same impersonated `GOOGLE_CONTACTS_SUB` identity.

Comparing that call against the real, already-proven-working sync path
(`lib/googleContactsClient.js#createOrUpdateContact`/`findContact`/
`getContact`) shows it calls a DIFFERENT People API RPC method than
anything the real feature has ever used: `people.get` on the special
`people/me` resource (fetches the impersonated user's OWN profile card) —
never exercised anywhere else in this codebase. The real sync path only
ever calls `people.createContact`, `people.updateContact`,
`people.get(<real resourceName>)` (never the literal `me` alias), and
`people.searchContacts` — all of which operate on that user's Contacts
LIST, a different (and, per this incident, differently-authorized) surface
than fetching the user's own profile via `people/me`. This is the most
likely explanation for the 403: `people.get('people/me')` requires
something beyond the plain `contacts` scope that domain-wide-delegation
impersonation does not automatically satisfy the same way a real end-user
OAuth consent flow would — **this is a hypothesis grounded in the code-level
elimination above, not an independently-verified fact about Google's API
behavior** (no live Google API/documentation access from this environment).

**Scope/identity/permissions comparison (task items 2, 4, 5)**: the live
check and the real sync path request the EXACT SAME OAuth scope
(`https://www.googleapis.com/auth/contacts`, the one literal constant
inside `getAccessToken`) and, for an unowned lead or whenever
`GOOGLE_CONTACTS_SUB` matches a given lead's resolved identity, the SAME
impersonated mailbox. There is no scope or credential divergence between
the two paths — the divergence is entirely which RPC METHOD each one calls
on that identical, already-authorized token. The live check therefore
demanded a capability (`people.get('people/me')`) the real, working feature
never needed — a defect in the health check's own implementation, not a
missing production permission. `GOOGLE_CONTACTS_SUB` itself is read
correctly (`process.env.GOOGLE_CONTACTS_SUB`, passed as the JWT `sub`
claim, the textbook-correct domain-wide-delegation pattern) — its value was
never printed or exposed by this investigation.

**Is the failure limited to System Health, or does it also affect real
sync? Limited to System Health**, based on code analysis: the real sync
functions never call the endpoint that failed. This investigation found no
code-level reason real sync would be affected. **Not independently
re-verified from this environment** (no DB/network access): whether a real
lead sync has actually succeeded using the newly-set `GOOGLE_CONTACTS_SUB`
value specifically (the `sync_evidence` evidence available predates today's
`GOOGLE_CONTACTS_SUB` change) — confirming this is the remaining operator
verification step, via System Health's existing `sync_evidence` card after
a natural lead create/edit, or a specific lead's own
`google_contact_sync_status`. No bulk sync was triggered to test this, per
explicit instruction.

**Fix** (`lib/systemHealthChecks.js#checkGoogleContacts`): replaced the
`people.get('people/me')` call with `people.searchContacts` — the EXACT
same RPC method, endpoint base, and `readMask` shape
`lib/googleContactsClient.js#findContact` already uses successfully for
every real lead sync — querying a deliberately non-matching probe string
(`health-check-probe-does-not-exist@invalid.example`) so the call touches
zero real contact data while still exercising the identical
auth/scope/endpoint class the real feature depends on. Deliberately does
**NOT** delegate to `findContact()` itself: that function intentionally
swallows a non-ok response as "not found" (correct for its own
create-or-update use case — a search failure there should fall through to
creating a new contact) but would be WRONG for a health check, which must
surface a real failure rather than silently reporting a false "Connected."
A new source-level test guards against this specific mistake being
reintroduced. No change to `lib/googleContactsClient.js` itself, no change
to the real sync path, no scope/credential/impersonation change — purely a
different, already-proven-safe read-only call inside the health check.

**No Google Workspace permission change is being requested or believed
necessary (task item 8)**: because the exact same scope, service account,
and impersonated identity already work for the real, production-proven
sync path, this investigation's conclusion is that no Workspace-side change
is required — the fix is code-only. If a future investigation finds the
NEW `searchContacts`-based check still fails even though real sync
continues to work, that would be new evidence this conclusion needs
revisiting, not confirmation that a Workspace change is needed now.

**Restrictions honored**: Google was not disconnected/reconnected; no
credential, domain-wide-delegation, or production variable was changed; no
contact was created, edited, deleted, or bulk-synced; QuickBooks, Meta, and
the website were not touched; the fix was not merged or deployed without
approval.

**Incidentally found, unrelated, pre-existing test failure** (not caused by
this change — reproduced identically with this fix's changes stashed out):
`test/phoneCallRemindersMichelleExclusion.test.js`'s "Michelle...Yaron...
no-owner fallback" test fails on `main` independent of this investigation.
Not fixed here — out of scope for a Google-Contacts-only investigation and
unrelated to any change in this pass.

Regression coverage: `test/systemHealthChecks.test.js` — the live-check
call now asserted to hit `people:searchContacts` and never the old
`people/me?` shape; the exact reported incident reproduced (a 403 from the
live call is still correctly surfaced as a failed, not falsely-Connected,
`live_check`, with `sub_configured`/`sync_evidence` still reported
alongside it); a source-level guard proving `checkGoogleContacts` never
delegates to `findContact()` (which would silently mask a real failure as
success).

## Reminder/follow-up DST (fall-back/spring-forward) 1-hour miscalculation (November 2026, fixed)

**Found while investigating `test/phoneCallRemindersMichelleExclusion.test.js`
intermittently failing in CI** (it was passing locally most of the day but
failed on a specific CI run) — root-caused, not guessed: the test computes a
follow-up time as "now + 1 hour" and asserts a reminder email is sent; it
failed only when that computed time landed in the roughly 2-hour window this
bug affected on 2026-11-01 (the US DST "fall back" day), and was reproduced
exactly by feeding the CI run's own timestamp into `pacificToUtcMs` directly.

**Root cause**: `lib/reminderTime.js#pacificToUtcMs` determined the
UTC/Pacific offset by probing a FIXED anchor — noon UTC of the appointment's
calendar date — and applied that single offset to every time of day on that
date. On an ordinary day this is harmless (the whole day shares one offset),
but on the day a DST transition actually happens, the date straddles TWO
offsets (the 2026 "fall back" day is PDT before ~2:00 AM Pacific and PST
from ~1:00 AM Pacific onward); the noon anchor is always well past the
transition, so it silently applied the WRONG, later offset to every
wall-clock time from local midnight up to the transition — a full 1-hour
miscalculation. This is shared code: both `lib/reminderEngine.js`
(customer-facing appointment email + 12h/2h SMS reminders, via
`getAppointmentMs`) and `lib/phoneCallReminders.js` (staff phone-call
reminders, via `getCallMs`) call this same function, so the bug applied to
both — not merely a test artifact. The same class of bug applies
symmetrically to the "spring forward" day (2026-03-08), confirmed by the
same direct comparison.

**Real-world impact is narrow but real**: a customer appointment, phone-call
follow-up, or booking confirmation whose Pacific wall-clock time falls
between roughly midnight and 2:00 AM on the one Sunday each November DST
ends (or a comparable narrow window each March DST begins) would have its
reminder due-time computed up to 1 hour late, which could delay a reminder
past its window or, depending on exact timing, cause the eligibility check
to miss it for that tick. Appointments literally scheduled in that
pre-dawn window are rare for this business, which is why this went
undetected until a date-sensitive CI run exposed it.

**Fix** (`lib/reminderTime.js#pacificToUtcMs`, `test/reminderTime.test.js`
new): replaced the fixed noon-UTC anchor with an offset probe near the
TARGET instant itself (an initial guess from treating the requested
wall-clock date/time as if it were already UTC, cross-checked against the
other offset found a few hours to either side), picking whichever candidate
round-trips back to the exact requested local date/time. A genuinely
AMBIGUOUS local time (the repeated hour on a "fall back" day) deterministic
resolves to the earlier (pre-transition) instant; a genuinely NONEXISTENT
local time (the skipped hour on a "spring forward" day — no correct answer
exists by construction) resolves to the later (post-transition) instant as
a best-effort fallback, never throws. Every non-transition date (the
overwhelming majority of the year) is byte-for-byte unchanged — verified
across ordinary summer/winter dates plus every hour of both 2026 US
transition dates.

**CORRECTION (November 2026 CRM stabilization closure): this fix IS
merged and deployed** — confirmed directly via `git log -- lib/
reminderTime.js` (PR #54) and reused, by reference, by the later approved
six-email/three-SMS schedule work below ("the DST fix from PR #54...
applies identically and automatically"). This section's own "Not yet
merged" line was never updated after that merge — a stale-documentation
instance this closure pass corrected. No reminder cadence, window, or env
var was changed by the fix itself — it is a pure due-time-calculation
correctness fix; `REMINDER_DRY_RUN`, `SMS_AUTOMATED_REMINDERS_ENABLED`,
and `SMS_REPLY_NOTIFICATIONS_ENABLED` were untouched by it.

Regression coverage: `test/reminderTime.test.js` (new — every hour of both
2026 DST transition dates, two ordinary non-transition dates as a
regression guard, and the exact CI-reported drift reproduced and proven
fixed); full existing backend suite re-run clean (0 failures, 1 pre-existing
unrelated todo) with this fix applied.

## Approved six-email / three-SMS customer appointment notification schedule (November 2026)

**Approved final schedule, per explicit product sign-off**: SIX customer
emails and THREE customer SMS messages per appointment when all windows are
applicable — immediate confirmation (both channels) + 48h/24h/12h/2h/30min
email, 12h/2h SMS (no SMS at 48h, 24h, or 30min). This section documents
what already existed vs. what was genuinely missing and has now been added,
all held behind new, off-by-default activation flags — merging/deploying
this work changes zero live production behavior until an operator
explicitly flips one of the new flags below.

**Already working, unchanged by this pass**:
- Customer EMAIL at 12h/2h/30min (`lib/reminderEngine.js#REMINDER_WINDOWS`,
  pre-existing) — fully live in production.
- Customer SMS confirmation-on-booking + 12h/2h
  (`lib/booking/bookingService.js#sendBookingConfirmationSmsBestEffort`,
  `lib/reminderEngine.js`'s `SMS_WINDOW_KEYS = {'12h','2h'}`) — built, gated
  behind `SMS_AUTOMATED_REMINDERS_ENABLED` (pre-existing, see "Automated
  appointment SMS" above), not yet activated in production.
- SMS consent/opt-out/quiet-hours/Twilio-compliance
  (`lib/smsService.js`/`lib/smsClient.js`) — untouched by this pass.
- Email-only staff notifications and the retired Yaron-SMS-forward
  (`lib/smsReplyNotify.js`, `routes/sms.js`) — untouched by this pass;
  re-confirmed via code read that no live code path reads
  `SMS_REPLY_FORWARD_TO` or calls the removed `forwardToYaronBestEffort`.

**Genuinely missing, now implemented**:
1. **Customer EMAIL confirmation-on-booking** (`lib/booking/bookingService.js
   #sendBookingConfirmationEmailBestEffort`, new) — there was previously NO
   email equivalent of the existing SMS booking confirmation; a customer
   only ever got an immediate confirmation by SMS, never by email, unless a
   short-notice booking happened to trigger the (unrelated,
   lead-created-within-24h-only) catch-up email mechanism. Mirrors
   `sendBookingConfirmationSmsBestEffort` exactly in shape: called from the
   SAME post-commit `.then()` block in `createBooking`, gated on the SAME
   `!result.idempotent && result.appointment` check (a replayed booking
   request's own idempotency_key mechanism prevents any double-send — no
   separate dedup logic needed), reuses the existing
   `lead.customer_reminders_disabled` email opt-out (no new consent
   concept — email never had a per-send consent column the way SMS does),
   and reuses the EXISTING, already-approved "confirmed" wording
   (`lib/reminderEmails.js#clientMeetingEmail`'s `isCatchUp: true` branch —
   no new template). Its own `idempotencyKey:
   booking-confirmation:<leadId>:<appointmentId>` is per-appointment, so a
   genuine reschedule (a real `appointments` row update, not a replay) is
   deliberately NOT re-confirmed by this mechanism — a reschedule
   notification is a separate, not-yet-requested concern.
2. **Customer EMAIL at 48h/24h** (`lib/reminderEngine.js#REMINDER_WINDOWS`,
   extended from 3 to 5 entries: `48h, 24h, 12h, 2h, 30min`, in that
   descending order so `determineCatchUpWindow`'s existing "earliest window
   whose target has passed" logic picks the most generous one first) — the
   two new windows reuse 100% of the existing Postgres claim/dedup
   (`reminder_claims`, `ON CONFLICT DO NOTHING`), catch-up, cancellation
   exclusion (`crmRepository.listEligibleLeads()`'s terminal-lost filter,
   the reminder projection's `appointment_date` clear-on-cancel), and
   narrow ~25-minute eligibility band (never a stale reminder for an
   already-passed window) — zero new code paths for any of those concerns,
   by construction of sharing the exact same array/loop every other window
   already uses. The DST fix from PR #54 (`lib/reminderTime.js
   #pacificToUtcMs`) applies identically and automatically, since
   `getAppointmentMs` is unchanged.

**Activation gates (both NEW, both default unset/false — mirrors this
codebase's `SMS_AUTOMATED_REMINDERS_ENABLED` precedent so merging/deploying
can never itself start a new kind of send)**:
- `EMAIL_BOOKING_CONFIRMATION_ENABLED` — gates ONLY the new immediate
  confirmation email.
- `EMAIL_EXTENDED_REMINDERS_ENABLED` — gates ONLY the new 48h/24h email
  windows (`lib/reminderEngine.js#activeReminderWindows`). The pre-existing
  12h/2h/30min windows are unconditional (unaffected by this flag's value
  either way — verified byte-for-byte identical with the flag on vs. off).
  SMS is unaffected by this flag in either state: `SMS_WINDOW_KEYS` never
  includes `48h`/`24h`, so SMS stays confirmation+12h+2h regardless.

**CUSTOMER-ONLY confirmed (November 2026, final adjustment before merge)**:
the two new 48h/24h windows are `notifyStaff: false` — no staff CC, per
explicit product decision. Every other window's staff notification is
UNCHANGED: 12h/2h/30min remain `notifyStaff: true` exactly as before, and
the pre-existing, universal catch-up override
(`sendWindowEmails`'s `const sendStaff = win.notifyStaff || isCatchUp` —
unmodified) still notifies staff for ANY catch-up send regardless of which
window it lands on, including a catch-up that happens to pick 48h/24h. This
is deliberate, not an oversight: catch-up is a separate, pre-existing,
window-agnostic mechanism (it already overrode every other window's
`notifyStaff` the same way, long before this feature existed), and
special-casing it for just these two windows would introduce a NEW,
inconsistent exception rather than "preserve existing staff notification
behavior for the other reminder windows."

**Confirmed idempotent and reschedule-safe**: both confirmation functions
(`sendBookingConfirmationSmsBestEffort`, `sendBookingConfirmationEmailBestEffort`)
have exactly ONE call site each, inside `createBooking`'s post-commit
`.then()` — verified via a source-level regression test
(`test/bookingConfirmationEmail.test.js`) that also confirms neither
function's name appears anywhere inside `rescheduleAppointment`'s or
`cancelAppointment`'s own function bodies. A reschedule therefore can
neither re-trigger NOR suppress the original confirmation: nothing about
either mechanism is reschedule-aware, by construction. Stale reminders
after a reschedule are prevented by the SAME pre-existing mechanism every
window already relied on, unchanged: `routes/leads.js`'s reschedule route
wires `rescheduleAppointment`'s `onWrite` hook to
`lib/reminderProjection.js#syncLeadToReminders`/`projectReminders` (see
`routes/leads.js` lines ~1002/1084), which updates `reminder_leads.
appointment_date/time` to the NEW appointment in the SAME transaction as
the reschedule; the live reminder engine (`crmRepository.listEligibleLeads()`)
only ever reads this CURRENT projected value, never the old appointment's
row, so no code path can compute a reminder against a stale time. The one
PRE-EXISTING, already-documented limitation (see "Known, accepted
limitation" under "Automated appointment SMS" above — a same-day reschedule
AFTER a window already fired for that date won't get a fresh reminder for
the new time, since the claim key is keyed by date only) applies
identically and was not introduced or changed by this work.

**Not yet merged — held for explicit approval**, per this engagement's
restriction that no reminder/SMS-system code ships without sign-off. No
Railway variable was changed; both new flags are currently unset anywhere,
so this entire schedule remains fully inert in production until an operator
explicitly sets one or both.

Regression coverage: `test/bookingConfirmationEmail.test.js` (new — the
activation gate, the `customer_reminders_disabled`/no-email short-circuits,
a real send's subject/recipient/idempotency-key shape); `test/
reminderEngineExtendedEmailWindows.test.js` (new — the activation gate, that
the pre-existing 12h/2h/30min windows are byte-for-byte unaffected by the
flag either way, that SMS never gains 48h/24h/30min regardless of the
email flag, catch-up window selection with the new windows present, the
never-a-stale-reminder guarantee, the cancellation-exclusion mechanism
proven to apply identically, and a direct DST-integration proof using the
exact PR #54-fixed instant); `test/finalTreeTests.js` (its pre-existing,
unrelated "NO 48h/24h window" snapshot assertions — which predated this
approval and were never a deliberate restriction, confirmed via git history
and the absence of any CLAUDE.md entry explaining such a restriction —
updated to match the new, approved 5-window reality); full existing backend
suite re-run clean (0 failures, 1 pre-existing unrelated todo) with every
change in this section applied.

## Outbound SMS visibility: Yaron sent/delivery-failure email alerts + System Health delivery evidence (November 2026)

**Context**: a production trace of lead Manuel Manalo's appointment (Nov 5,
2026) found his 12h and 2h automated SMS reminders both reached a terminal
`undelivered`/`failed` status with Twilio error 30006 ("Landline or
unreachable carrier" — a per-destination carrier rejection, confirmed
against Twilio's own documentation, not an account-level misconfiguration).
The Text Messages tab correctly showed both as Undelivered and the
Appointment Notification Diagnostics panel (see above) correctly surfaced
the error code — but nothing notified Yaron that an outbound SMS had even
been accepted for sending, or that one had subsequently failed delivery.
This was a genuine, confirmed gap, not a misconfiguration: no code path in
this codebase emailed staff on either event before this change.

**Fix — two new notification categories, reusing 100% of existing
infrastructure, no new mechanism of any kind**:

- `lib/notificationPreferences.js#CATEGORIES` gained `SMS_SENT` (`'sms_sent'`)
  and `SMS_DELIVERY_FAILURE` (`'sms_delivery_failure'`) — the SAME
  schema-free `notification_preferences` table every other category already
  uses (absence of a row means enabled; a disabling row is the only way to
  exclude a recipient).
- `db/migrations/2026-68-sms-outbound-notification-categories.sql`
  (additive, `ON CONFLICT (user_email, category) DO NOTHING`) seeds exactly
  two disabling rows for `michelle@ecconstructiongroup.com` — **this MUST
  be a new, separate migration, never an edit to
  `2026-62-michelle-single-category-notifications.sql`**: `db/migrate.js`
  never re-executes a migration filename that already has a
  `schema_migrations` row (confirmed via its own checksum/skip logic), so
  editing 2026-62 directly would silently never apply in any environment
  where it had already run, permanently re-enabling Michelle for both new
  categories. `test/michelleNotificationPolicySeed.test.js` was updated to
  scan EVERY `db/migrations/*.sql` file for Michelle's disabling rows
  (`readAllMichelleRows()`) rather than only 2026-62, so a future category
  added with no matching disabling row in ANY migration is still caught —
  it previously hardcoded the single 2026-62 filename and would otherwise
  have silently passed despite Michelle being incorrectly re-enabled for
  both new categories.
- **`lib/smsOutboundNotify.js`** (new) is the one place both notifications
  live: `notifySmsSent({ leadId, messageRow })` and
  `notifySmsDeliveryFailure({ messageRow })`, each independently gated by
  its OWN new, off-by-default env var —
  `SMS_SENT_NOTIFICATIONS_ENABLED` / `SMS_DELIVERY_FAILURE_NOTIFICATIONS_ENABLED`
  (`sentNotificationsEnabled()`/`deliveryFailureNotificationsEnabled()`) —
  mirroring this codebase's established "one flag per independent concern"
  doctrine (`SMS_AUTOMATED_REMINDERS_ENABLED`/`SMS_REPLY_NOTIFICATIONS_ENABLED`).
  **Neither env var is set anywhere today, so both notifications are INERT
  until an operator explicitly sets them to `'true'` on the `qb-proxy-server`
  Railway service** — merging/deploying this feature changes zero live
  behavior by itself. System Health's `notification_config` block (see
  below) reports each gate's live Enabled/Disabled state so this can be
  confirmed without Railway env-var access. Routed through
  `notificationPreferences.filterRecipientsForCategory(getAllStaffRecipients(),
  CATEGORIES.SMS_SENT / SMS_DELIVERY_FAILURE)` — the exact mechanism that
  automatically keeps Michelle excluded (via the migration above) and Yaron
  included, with zero person-specific logic in this new file. Each email
  includes the lead name, a `lib/crmUrl.js#buildLeadUrl` link, timestamp,
  `smsAuthorLabel(sentBy)` (a rep's email for a manual send, or a friendly
  "Automated — Booking Confirmation / 12h Reminder / 2h Reminder" label —
  reusing the exact same label convention `SmsConversationPanel.jsx`
  already renders), and the **initial send status only** — the email body
  explicitly says "accepted for sending," never "delivered," per the
  requirement that provider acceptance must never be described as
  successful delivery.
- **Wired into `lib/smsService.js`** at the two points that already decide
  these outcomes — no new call site logic, no new DB table:
  - `sendSms()` calls `notifySmsSent` once, after the real `sms_messages`
    row is inserted (never on a rejected send — opt-out/consent/quiet-hours
    rejections never reach this point, matching the existing "no row on
    rejection" behavior). A transport retry inside `sendSms` still only
    inserts one row and fires one notification.
  - `handleStatusCallback()` gained `TERMINAL_FAILURE_STATUSES = new
    Set(['failed', 'undelivered'])` and a transition guard
    (`wasAlreadyFailed`/`isNowFailed`) that fires `notifySmsDeliveryFailure`
    **only on a genuine not-failed → failed transition** — reusing the
    SAME pre-existing `OUTBOUND_STATUS_RANK` out-of-order-callback guard
    this function already had. A redelivered identical-status webhook, a
    different-terminal-status correction (e.g. `undelivered` → `failed`),
    and a non-terminal transition (`sent` → `delivered`) all correctly fire
    at most once or never — "at most one alert per delivery failure" is
    structural, not a counter. No automatic resend is ever triggered by
    either function.
  - Both call sites wrap the notification in try/catch and only
    `console.warn` on failure — a notification-email failure can never
    fail or roll back the underlying SMS send/status-update it's reporting
    on.
- **`getOutboundDeliveryEvidence()`** (new, `lib/smsService.js`) is a
  read-only aggregate over `sms_messages WHERE direction = 'outbound'` —
  total attempts, delivered count, failed/undelivered count, the top 5
  recent error codes (last 7 days) with counts, and the most recent
  `updated_at` — reporting `{ available: false }` on any query failure
  rather than fabricating zeros, matching this codebase's established
  "never present an unverified zero as fact" convention (see the Handoff
  Estimates sync-status fix above).
- **System Health**: `lib/systemHealthChecks.js#checkTwilio` now calls
  `getOutboundDeliveryEvidence()` (best-effort) and reports it as a new
  `outbound_delivery` field, plus two new `notification_config` booleans
  (`sms_sent_notifications_enabled`/`sms_delivery_failure_notifications_enabled`).
  `crm-frontend/src/pages/SystemHealth.jsx`'s existing Twilio card renders
  a new detail block (attempts/delivered/failed, recent error codes, last
  status update) or an "unavailable" message — **this reuses the existing
  Twilio card; no new monitoring dashboard was created**, per the explicit
  requirement.

**Explicitly preserved, unchanged by this work**: Yaron's existing
inclusion in every other notification category; Michelle's single-category
(`NEW_LEAD`-only) policy, now automatically extended to both new categories
via the migration rather than any code-level special case; the retired
Yaron-SMS-forward (`SMS_REPLY_FORWARD_TO` is still never read); SMS
consent/opt-out enforcement and quiet hours (`lib/smsService.js#sendSms`'s
check order is untouched); the automated 12h/2h reminder schedule and the
`SMS_AUTOMATED_REMINDERS_ENABLED`/`enabled_modules.sms` gates; all Twilio
credentials, A2P configuration, and the actual send/retry logic; QuickBooks
and Meta integrations (not touched by this change at all).

**Twilio error 30006 itself was NOT and will not be worked around** — per
explicit instruction, a landline/unreachable-carrier rejection is a
genuine, per-destination carrier limitation, not a bug; live SMS delivery
will be re-verified later against a customer with a confirmed mobile number
and valid consent.

Regression coverage: `test/smsOutboundNotify.test.js` (14 tests — pure
unit: `smsAuthorLabel`'s full mapping table, both functions' disabled-by-
default/decoupled-gate/category-filter/wording/idempotency-key-shape/
lead-not-found/never-throws behavior, plus 2 source-level guards against
`lib/smsService.js`); `test/integration/smsOutboundNotify.int.test.js` (7
tests, real Postgres — a successful send fires `notifySmsSent` exactly
once; a genuine sent→failed transition fires `notifySmsDeliveryFailure`
exactly once; a redelivered identical-status callback never fires twice; a
different-terminal-status correction never fires twice; a non-terminal
transition never fires the failure alert; Michelle is excluded from both
new categories via the real migration-seeded rows while an unrestricted
staff address is kept; `getOutboundDeliveryEvidence()` reports real counts
matching the rows the test itself created); `test/systemHealthChecks.test.js`
(+3 tests — real `outbound_delivery` evidence, graceful `null` degradation
on a failing lookup, both new `notification_config` gate states);
`crm-frontend/src/pages/SystemHealth.test.jsx` (+2 tests — full
`outbound_delivery` card rendering including both new notification lines,
and the "unavailable" render when the evidence query failed); full existing
backend suite re-run clean (1413 pass, 0 fail, 1 pre-existing unrelated
todo) and full frontend vitest suite re-run clean (426 pass) with every
change in this section applied.

## PR #59 frontend silent-non-deploy incident + production version verification (November 2026)

**Production report**: PR #59 (the outbound SMS notification feature above) merged clean, CI green, and the operator confirmed both its env vars set and a backend redeploy performed — yet System Health's frontend still never showed the new `notification_config`/`outbound_delivery` fields. Investigated as a dedicated CRM-wide architecture audit (production topology, deploy configuration, code duplication, database consistency) before any fix was proposed.

**Root cause, in two parts, confirmed in order (not guessed)**:

1. **The frontend (`insightful-encouragement`) has no deploy trigger committed anywhere in this repository.** Root `railway.json` defines exactly three services (`qb-proxy-server`, `reminder-worker`, `calendar-outbox-worker`) with `watchPaths`/`startCommand`; the frontend appears only in a free-text comment. Setting PR #59's two env vars and redeploying only restarts/rebuilds `qb-proxy-server` — a different Railway service — so neither that action nor PR #59's own merge was guaranteed to redeploy the frontend at all.
2. **`railway.json` itself almost certainly isn't live Railway configuration.** Railway's real config-as-code schema is per-service (`build.watchPatterns`, `build.dockerfilePath`, `deploy.startCommand` — confirmed against Railway's own docs/schema references), with no `projects`/`services` array and no top-level `watchPaths` anywhere. This repo's `railway.json` is shaped as `{"projects":{"<name>":{"services":[...]}}}`, which matches no field Railway's schema defines. The file's own `_worker_isolation_notes.action_required` text already says as much — it instructs an operator to manually copy its `watchPaths` into each service's Railway **dashboard** Settings tab, i.e. it was written as a human-readable deploy-intent reference from the start, not as something Railway parses. **Practical consequence**: no service's watch-path/auto-deploy behavior in this repo can be assumed correct from this file alone — including the three backend services previously treated as "confirmed committed." The only way to verify any service's real trigger config is the Railway dashboard itself (Settings → Source / Watch Paths per service) — not this file. **Do not edit `railway.json` to "fix" this** — it has no mechanical effect on Railway; the real fix is the dashboard's Watch Paths field for the affected service(s), an operator action this environment cannot perform or verify.

**What this environment could and could not do about it**: everything above is code-level/documentation analysis; whether `insightful-encouragement`'s dashboard Watch Paths/Auto Deploy/Root Directory are actually misconfigured, and whether migration `2026-68` and the two SMS env vars are live on the currently-deployed backend, both remain **unverified operator-only facts** — `GET /api/v1/system/info` (admin JWT; System Health's own DevTools Network tab is the easiest way to read it) is the one existing endpoint that answers all of them at once (`build_commit`, `schema.migrations_applied`/`last_migration_applied_at`, `integrations.twilio.notification_config.*`).

**What was built (code-only, no deploy-config change, nothing requiring Railway access)**:
- **Frontend build-hash surfaced on System Health** (`crm-frontend/src/pages/SystemHealth.jsx`): the backend's `build_commit`/schema fields were *already* rendered (pre-existing `routes/systemInfo.js` + System Health UI — corrects an earlier mistaken claim in this document's own prior drafting that they weren't) — but the frontend had no equivalent. Rather than add a new build-time env var/Dockerfile ARG (more deploy-config surface, the opposite of this fix's goal), the page now does a same-origin `fetch('/sw.js', {cache:'no-store'})` at runtime and reads the build hash `vite.config.js`'s existing `swBuildHashPlugin` already bakes into `CACHE_VERSION` — zero new build step. `/sw.js` is served `Cache-Control: no-cache` (`nginx.conf`), so this always reflects what's actually live. Shows "unavailable" (never blank, never a stale cached value) if the fetch fails or the build-hash placeholder was never replaced (a non-production build).
- **A genuine pass/fail production-verification CI job** (`.github/workflows/ci.yml#verify-production`), replacing the soft `::warning::`-only design this document previously proposed — explicitly per the requirement that a warning must never be represented as successful verification. Three states, never conflated: **SKIPPED** (gray — the `PRODUCTION_BACKEND_URL`/`PRODUCTION_FRONTEND_URL` repo Variables aren't configured yet; never shown as green) until an operator sets them; **FAILED** (red, real job failure — the live backend's `build_commit` or the live frontend's `/sw.js` hash didn't match this exact push within a 10-minute bounded poll); **PASSED** (green — both confirmed). The frontend check compares against the *exact build hash this CI run itself produced* (a new `build-hash` step output on the existing `frontend` job), not just a commit SHA — the strongest available signal, since the frontend has no git-SHA marker of its own. Runs only on `push` to `main` (post-merge; cannot block a merge that already happened, and Railway's own deploy timing is outside this repo's control either way) — never gates CI's own pass/fail on PRs.

**Operator actions still required, none performable from this environment**:
1. Railway dashboard: for `insightful-encouragement`, check whether a code-based config file is even detected (an indicator on the Settings tab); confirm Source branch (`main`), Root Directory, Dockerfile path (`crm-frontend/Dockerfile`), Watch Paths, and Auto Deploy. Repeat for the three backend services — their committed `watchPaths` are no longer a safe assumption either, per the finding above.
2. Once satisfied, set the two GitHub Actions repo Variables (`PRODUCTION_BACKEND_URL`, `PRODUCTION_FRONTEND_URL`) for `verify-production` to start running for real — it stays harmlessly skipped (never green) until then. No secret is needed for this job (see the November 2026 follow-up fix below — it reads the unauthenticated `GET /health`, never `/api/v1/system/info`).
3. Confirm PR #59's actual live state via `GET /api/v1/system/info` (or System Health's DevTools Network tab) per the fields listed above.

Regression coverage: `crm-frontend/src/pages/SystemHealth.test.jsx` (+3 tests — the frontend build hash rendering from a live `/sw.js` fetch, `unavailable` on fetch failure, `unavailable` when the build-hash placeholder was never replaced; distinct from and never conflated with the backend's own `build_commit`); full existing backend suite re-run clean (1413 pass, 0 fail, 1 pre-existing unrelated todo, unaffected — no backend code changed) and full frontend vitest suite re-run clean (429 pass) with every change in this section applied. The `verify-production` CI job itself has no unit test (it's a deploy-time shell script, not application code) — its correctness was manually verified in this pass by running its exact hash-extraction command against a real `npm run build:exit` output.

### Follow-up (November 2026): live Railway verification, and two bugs found in `verify-production` before it ever ran for real

A later session gained read-only Railway API access (an operator-connected Railway MCP connector) and used it to directly confirm several facts the section above had marked "operator-only, unverified from this environment" — superseding those specific claims, not the rest of this document's conclusions:

- **PR #59 was already live on both services** at the time of checking — `qb-proxy-server` and `insightful-encouragement` were both running commit `35971d88…` (PR #59's merge commit), confirmed via the Railway API's deployment history, not inferred.
- **Migration `2026-68` is applied** — confirmed from the live backend's own boot log: `[migrate] done — 0 applied, 66 skipped (66 total)`, and the repo has exactly 66 migration files with `2026-68-sms-outbound-notification-categories.sql` as the newest.
- **`railway.json` is confirmed inert**, not just suspected — the real, live Watch Paths configured in the Railway dashboard for `qb-proxy-server` and `insightful-encouragement` both exist and work correctly, but differ from what `railway.json` lists (e.g. the live `qb-proxy-server` config additionally watches `reminderWatchdog.js`/`productionWatchdog.js`, absent from the file; `insightful-encouragement` has a correctly-working `rootDirectory`/`Dockerfile`/Watch Paths setup despite `railway.json` having no frontend service block at all).
- **New finding: `artistic-determination` (reminder-worker) had no Watch Paths configured at all** — unlike the other three services, so it rebuilt/redeployed on *every* push to `main`, including a CLAUDE.md-only commit (directly observed). See "Reminder worker Watch Paths" below for the proposed fix (pending operator approval — not yet applied).
- **The two SMS outbound-notification flags' live boolean values remain genuinely unverified** — the Railway API returns configured variable *names* only, never values, for a connected integration (by design — the same boundary that protects every other secret). Their effective state must be confirmed via the live CRM System Health page or an authorized admin endpoint, never inferred from the variable existing.

**Two real bugs found in `verify-production` before it had ever been exercised against live traffic (fixed in this follow-up, still unmerged pending approval):**

1. **Wrong auth target — the job could never have passed.** It sent `X-Proxy-Secret` to `GET /api/v1/system/info`, but that route is mounted behind `requireAuth` (Bearer JWT only — `lib/rbac.js` has no proxy-secret branch) + `requireRole('admin')`. The header was silently ignored; every poll would 401. **Fix**: `build_commit` now lives on the pre-existing, unauthenticated `GET /health` (never calls QuickBooks, never requires a credential) via a new shared `lib/buildInfo.js` — the same module `routes/systemInfo.js` now uses too, so the two can never again compute the commit SHA two different ways. The `PRODUCTION_PROXY_SECRET` GitHub secret is no longer read by this job at all — it needs no credential.
2. **False failure on any push that doesn't touch a service's own watched paths.** Both checks assumed every push to `main` redeploys both services — but PR #60 (CLAUDE.md-only) was directly observed to skip deployment on *both*, confirmed via the Railway API. Had the gating repo Variables been set, `verify-production` would have polled for 10 minutes and reported FAILED on that exact healthy push. **Fix**: a new `scripts/ci/computeDeployRelevance.js` (pure, unit-tested — mirrors each service's real, live-confirmed Railway Watch Paths; must be updated by hand if a service's Watch Paths ever change in the dashboard, since no live Railway credential is wired into CI to read them automatically — deliberately, per the "no new privileged CI credentials" constraint) is run against the actual changed-file diff for the push (`git diff --name-only ${{ github.event.before }} ${{ github.sha }}`, full history checked out); a service whose watched paths weren't touched is reported **SKIPPED — no backend/frontend-relevant files changed this push**, never FAILED. An unresolvable diff (initial push, all-zero before-SHA, or an unresolvable commit even with full history) fails SAFE to "assume relevant, run the check" rather than silently skipping. Independent backend/frontend verification is preserved (the frontend check still runs via `always()` regardless of the backend step's own outcome).

Regression coverage: `test/computeDeployRelevance.test.js` (14 tests — the pure watch-path matcher, including the exact PR #60 shape reproduced: a CLAUDE.md-only change is irrelevant to both services); `test/healthBuildCommit.test.js` (3 tests — `GET /health` returns `build_commit` from the shared module, no duplicate implementation remains in `routes/systemInfo.js`); `test/ciVerifyProductionWiring.test.js` (9 tests — source-level guards: no `X-Proxy-Secret`/`PRODUCTION_PROXY_SECRET` anywhere in the job, polls `/health` not `/api/v1/system/info`, the change-detection step exists and gates both poll steps, the fail-safe-to-relevant behavior, independent verification preserved, zero `secrets.` references in the job, a FAILED result is still a real `exit 1`); full existing backend suite re-run clean (1439 pass, 0 fail, 1 pre-existing unrelated todo) and full frontend suite re-run clean (429 pass) with every change in this follow-up applied.

### Reminder worker Watch Paths — proposed, NOT YET APPLIED (pending operator approval)

`artistic-determination` (the reminder-worker service) was found, via the live Railway API, to have **no Watch Paths configured at all** — unlike the other three services, it rebuilds and redeploys on *every* push to `main`, including a CLAUDE.md-only commit (directly observed: it redeployed onto PR #60 while the other three correctly stayed put).

Every runtime dependency was traced two hops deep from `reminderWorker.js`'s own `require`s (`lib/reminderEngine.js`, `lib/phoneCallReminders.js`, `lib/taskReminderEngine.js`, inline `require('./productionWatchdog')`) through their own requires (`lib/reminderTime.js`, `lib/reminderEmails.js`, `lib/crmRepository.js`, `lib/reminderHealth.js`, `lib/reminderAlerts.js`, `lib/notificationRecipients.js`, `lib/notificationPreferences.js`, `lib/companyConfig.js`, `lib/gmailSender.js`, `lib/emailService.js`, `lib/smsService.js`, `lib/smsTemplates.js`, `lib/crmUrl.js`, `lib/railwayDataAccess.js`, `db/client.js`, and — via `productionWatchdog.js` — the entire `lib/monitoring/**` subtree). Every one of them lives under `lib/**` or `db/**`, or is one of the two root entrypoint files; confirmed zero dependency on `scripts/**`, `routes/**`, or `crm-frontend/**`.

**Proposed Watch Paths** (to be entered in the Railway dashboard — `artistic-determination` → Settings → Watch Paths — an operator action, not yet performed):
```
/reminderWorker.js
/productionWatchdog.js
/lib/**
/db/**
/package.json
/package-lock.json
```

**Safety**: `artistic-determination` is a one-shot Railway Cron job (confirmed via the live environment status: `isCronJob: true`, 0 persistent replicas) — a new deploy only takes effect on the *next scheduled tick*, it never interrupts an in-flight run. Duplicate-send protection comes from the Postgres claim/lease mechanism (`reminder_claims`), not deploy cadence — restricting Watch Paths only reduces unnecessary redeploys, it does not change reminder scheduling, reminder logic, the claim/lease mechanism, notification recipients, or touch the database in any way. Narrower-than-necessary coverage is the only residual risk, mitigated by using broad `lib/**`/`db/**` globs (not an exact file list) — any future reminder-relevant file placed under those directories is covered automatically, matching the convention already used by the other three services.

## CRM reliability closeout: status casing, reminder activity logging, watchdog/alerts, backup/SMS verification (November 2026)

Final focused reliability pass addressing the three confirmed issues (plus
two read-only verifications) the user required resolved before closing the
CRM reliability workstream. Scope deliberately narrow — no speculative
cleanup, QuickBooks/customer-data/permissions/unrelated workflows untouched.

- **1. Lead status casing** (`lib/booking/bookingService.js`): `createBooking`
  wrote `status = 'Appointment Scheduled'` (capital S) for a lead born with
  its first appointment — the dominant lead-creation path (public capture,
  Meta webhook, admin New Lead with an appointment all funnel through this
  one function). Every READER in this codebase compares against the
  lowercase `'Appointment scheduled'` instead
  (`crm-frontend/src/lib/design-system.js`'s `STATUS_STYLES`, Dashboard,
  Reports, Kanban, Settings, `LeadDetailModern.jsx`'s `STATUSES` dropdown,
  and `routes/cronJobs.js`'s mark-invalid-contacts exclusion
  `status NOT IN ('Sold', 'Appointment scheduled')`) — a capitalized lead
  was silently invisible to all of those and not excluded by that cron.
  Fixed the one write site to the lowercase literal. **Existing affected
  records**: `scripts/backfillAppointmentScheduledStatusCasing.js`
  (report-first, `--apply --confirm-host=<host>` to write, same convention
  as `scripts/remediateTerminalLostLeadAppointments.js`) finds every lead
  whose `status` is the exact wrong-cased literal and corrects ONLY that
  column (re-checking the old value in the `WHERE` clause so a lead already
  hand-corrected or moved on is never clobbered) — never touches
  `appointments`, `follow_up_*`, `meeting_stage`, or any status other than
  the exact literal the bug actually produced (a different casing variant,
  e.g. all-lowercase, is left alone — this is an exact-literal match, never
  a fuzzy/case-insensitive correction that could reclassify an unrelated,
  intentionally-different status). **Not yet run against production from
  this environment** (no production `DATABASE_URL` access here) — running
  it (report-only first, then `--apply` if it confirms affected leads)
  against production is the remaining operator action.
  Regression coverage: `test/bookingServiceLeadInit.test.js`,
  `test/integration/appointmentFollowUp.int.test.js` (both updated for the
  corrected casing); `test/integration/backfillAppointmentScheduledStatusCasing.int.test.js`
  (report-only/`--apply`/idempotent-re-run/wrong-`--confirm-host`/
  unrelated-status/different-casing-variant-never-touched, and proof the
  appointment row is completely untouched by `--apply`).

- **2. Reminder activity logging** (`lib/reminderEngine.js`): the
  REMINDER_SENT activity write (step 5 of `processReminders`, immediately
  after a successful send is marked `sent` in `reminder_claims`) used
  `require('./db/client')` — correct for a file in the repo root, but
  `lib/reminderEngine.js` lives one directory down, so this resolved
  against the nonexistent `lib/db/client.js`. Reproduced live in production
  logs exactly 3 times, once per real send tick:
  `"[engine] Activity write failed (non-blocking): Cannot find module
  './db/client'"`. The reminder email/SMS itself still sent correctly (this
  write is documented as best-effort, never the send gate) — only the
  CRM-visible "Reminder sent" activity row was silently lost every time.
  Fixed to `require('../db/client')` (the file's own top-level `db` import,
  line 29, was already correct — only this one inline, lazy `require` had
  the wrong relative path). Extracted into a named, exported
  `writeReminderSentActivity(leadId, reminderKey, customerSkippedNoEmail)`
  so a real-Postgres test can call it directly without driving the whole
  Gmail-entangled `processReminders()` loop end to end (the same reason
  `test/reminderEngineQuietHoursDeferral.test.js` stays source-level). This
  is a DIFFERENT, separate function from the pre-existing
  `crmRepository.writeReminderSentActivity({ leadId, reminderKey })` (used
  only by this same file's own orphaned `enqueueActivity`/
  `flushActivityQueue` retry queue, a different row shape with no
  `metadata` column) — left exactly as-is, out of scope for this fix; this
  class of bug (a wrong `require()` path) can only be caught by a real
  `require()` resolved against the real file tree, never a test that stubs
  `db/client` regardless of path, which is why it shipped undetected.
  Duplicate-send protections and reminder schedules are completely
  unchanged — no claim/lease/window logic was touched.
  Regression coverage: `test/integration/reminderEngineActivityWrite.int.test.js`
  (new — real-Postgres proof the require path resolves and inserts the
  correct row shape, including `customer_skipped_no_email` and the
  default `'appointment'` label when `reminderKey` is omitted; reproduced
  failing against the pre-fix `./db/client` path and confirmed passing
  after; proves the write never throws even when the insert itself fails,
  e.g. a nonexistent `lead_id` FK violation — matching this write's
  documented best-effort, never-the-send-gate behavior).

- **3. Production watchdog health checks + alert delivery**: a live scan
  (Railway logs, `artistic-determination`) confirmed `"total":11,
  "healthy":7,"unhealthy":4"` on every tick. Root-caused three structural
  bugs in the watchdog's OWN check logic (not in the monitored services,
  most of which are healthy per CLAUDE.md's own prior audits) that account
  for 3 of the 4:
  - `lib/monitoring/healthProbes.js#checkHandoffHealth` had NO
    module-aware gate at all — unlike every other optional-integration
    check in this file (`checkGmailIntegrationHealth`,
    `checkWebsiteIntakeSilence`/`checkWebsiteIntakeRejections`). Since this
    installation has no Handoff API key and is deliberately NOT pursuing a
    direct Handoff connection (see "Handoff → QuickBooks → CRM estimate
    sync" above), this check always reported unhealthy — a genuine,
    permanent false alarm for an intentionally-unconfigured integration,
    distinct from the real, working Handoff-via-QuickBooks pipeline. Fixed
    with the same `companyConfig.isModuleEnabled('handoff')` gate pattern.
  - `lib/monitoring/serviceInventory.js`'s `qb-proxy-server` entry (plain
    `/health` HTTP check) and `quickbooks-integration` entry
    (`checkQbHealth`'s `/qb/health` call) had no `directUrl` at all.
    `productionWatchdog.js` always runs from inside
    `artistic-determination` (`reminderWorker.js` requires it inline — see
    that file's own header; it is NOT a separate Railway service, despite
    `railway.json`'s stale claim otherwise), never from `qb-proxy-server`
    itself, and that container has no `QB_PROXY_URL`/`CRM_API_URL` env var
    set — so both checks' `service.directUrl || baseUrl` fell through to
    `http://localhost:<port>`, which only ever reaches the watchdog's OWN
    container (no Express server there at all), structurally guaranteed to
    fail regardless of `qb-proxy-server`'s real health. Fixed by giving
    both entries a `directUrl` resolved via Railway's private-network
    convention (`http://qb-proxy-server.railway.internal:3000`) — the same
    fix shape `crm-frontend`'s own pre-existing `directUrl` already uses
    for the identical class of problem — with `QB_PROXY_URL`/`CRM_API_URL`
    still taking precedence when an operator sets either.
  - The scan's own summary log previously reported ONLY aggregate counts
    (`"unhealthy":4`), with no way to tell WHICH 4 without a separate
    Postgres query against `monitoring_health_checks`. `productionWatchdog.js`'s
    summary now includes `unhealthyServices` — each unhealthy service's id,
    check type, and error reason — directly in the one scan log line, so
    the exact remaining unhealthy service(s) (if any) are visible in
    Railway logs on the next tick after this deploys, without extra
    tooling. (The `reminder-worker` heartbeat check was investigated and
    confirmed CORRECT, not a 4th bug — `lib/reminderEngine.js#processReminders`
    already calls `health.recordRunStart`/`recordRunSuccess`/
    `recordRunFailure`/`recordDryRun`/`recordRunSkipped` on every single
    invocation, dry-run included, so its heartbeat should already be
    fresh; the per-service breakdown above is what will confirm the true
    identity of any 4th unhealthy service post-deploy.)
  - A separate, independently-confirmed bug in the ALERT DELIVERY path
    itself: `lib/monitoring/alertDispatcher.js`'s `MONITOR_ALERT_EMAIL_TO`
    (critical-only) email channel called
    `emailService.sendEmail({ to, subject, body })` — a method that has
    NEVER existed on `lib/emailService.js`'s export (the real, only export
    is `send({ to, subject, htmlBody, idempotencyKey })`). Every call threw
    `"emailService.sendEmail is not a function"`, silently caught and
    logged as a non-fatal delivery failure — so even an operator who DID
    set `MONITOR_ALERT_EMAIL_TO` was never actually emailed. Fixed to call
    the real `send()` with the fields it actually requires.
  - **New, purely additive staff-broadcast email path**: every alert level
    (warning/critical/info — the existing `handleSuccess`'s recovery
    notification included) now also routes through
    `notificationRecipients.getAllStaffRecipients()` narrowed by
    `notificationPreferences.filterRecipientsForCategory(...,
    CATEGORIES.SYSTEM_FAILURE)` — the SAME mechanism every other
    CRM-generated staff email already uses, so Michelle's single-category
    policy automatically excludes her with zero person-specific logic
    added here. This closes the actual gap the user reported ("alerts
    reach no human channel," since `ALERT_SLACK_WEBHOOK_URL` is unset and
    the prior email path was both critical-only AND broken): now every
    alert level reaches staff by email, independent of Slack/the static
    `MONITOR_ALERT_EMAIL_TO` recipient, which are both preserved unchanged.
    **No Slack or paid service was introduced** (per explicit instruction)
    — this reuses only existing Railway-native Gmail sending.
    **Existing spam-prevention is unchanged and was already correct**:
    `handleFailure`'s `shouldAlert = isNew || isCrashLoop ||
    (incident.failure_count % 5 === 0)` already caps repeated alerts to the
    1st occurrence, a crash loop, and every 5th repeat thereafter.
    **Existing recovery notification is unchanged and was already
    correct**: `handleSuccess` already dispatches a `level: 'info'` alert
    ("Service recovered — incident resolved") when `crashLoop.recordSuccess()`
    reports `resolved: true` — this now also reaches staff by email via the
    same new path, closing the "verify recovery notifications" requirement.
  Regression coverage: `test/monitoringHealthProbes.test.js` (new
  `checkHandoffHealth` tests — module disabled -> healthy/skip, enabled +
  connected -> healthy, enabled + not connected -> genuine unhealthy, a
  companyConfig read failure -> unhealthy not silently healthy);
  `test/monitoringServiceInventoryDirectUrl.test.js` (new — both entries'
  `directUrl` is never bare localhost, uses the `railway.internal`
  convention, and `QB_PROXY_URL` still overrides it when set);
  `test/monitoringAlertDispatcher.test.js` (new — the real `emailService.send`
  is actually called with `htmlBody`/`idempotencyKey` for the critical
  static-recipient path; a warning-level alert and an info-level recovery
  alert both reach staff via the new path with Michelle correctly excluded;
  zero-recipients-after-filtering never attempts a send; a staff-email
  failure is non-fatal); `test/productionWatchdogSummary.test.js` (new —
  `runWatchdog()`'s summary includes `unhealthyServices` naming every
  unhealthy service's id and error reason).

- **4. Railway Postgres backup verification — NOT VERIFIABLE from this
  environment.** Railway's Postgres backup feature is Point-in-Time
  Recovery (PITR, via `pgBackRest`) plus separate volume backups, both
  managed exclusively through the dashboard's Backups tab or the
  authenticated `railway postgres` CLI (`railway postgres backups list`,
  `railway postgres pitr ...`) — confirmed via Railway's own documentation
  (`docs.railway.com/volumes/point-in-time-recovery`,
  `docs.railway.com/cli/postgres#manage-volume-backups`). Neither surface
  is exposed by any tool available in this environment: `describe-service`
  on the `Postgres` service returns its volume (`postgres-volume`, 5000MB,
  region `sfo`, state `live`) with no backup/PITR/retention/last-successful-
  backup field at all, and no `railway` CLI is installed in this sandbox to
  query it directly. **Separately observed, not yet explained**:
  `environment-status` reports `Postgres` with `"issues":{"warningCount":1,
  "criticalCount":0}` — no tool available here returns the warning's actual
  text, so whether it relates to backups, disk, or something else is
  unknown from this environment (current disk usage is trivial — ~0.3GB of
  the 5000MB volume — so it is unlikely to be a capacity warning).
  **Operator action required**: check the Postgres service's Backups tab in
  the Railway dashboard (or run `railway postgres backups list` /
  `railway postgres pitr` with an authenticated CLI against this project)
  to confirm whether automated backups/PITR are enabled, their frequency
  and retention, and the timestamp of the last successful backup; also
  worth checking what the one reported warning is. **No restore was
  attempted and no backup setting was changed**, per explicit instruction.

- **5. SMS notification settings — confirmed unchanged.** Re-checked via
  Railway's read-only variable-NAME listing (values never read, per
  instruction) that `SMS_SENT_NOTIFICATIONS_ENABLED` and
  `SMS_DELIVERY_FAILURE_NOTIFICATIONS_ENABLED` (see "Outbound SMS
  visibility" above) are both still present as configured variables on
  `qb-proxy-server` — unchanged from their state when that feature shipped.
  Their actual boolean values remain correctly unverifiable from this
  environment (Railway only returns variable values to a connected OAuth
  app as names, never plaintext) — confirming the live Enabled/Disabled
  state is, as always, via System Health's `notification_config` block.
  **Incidentally also confirmed present** (not evaluated further — outside
  this item's scope): `SMS_REPLY_FORWARD_TO` still appears as a configured
  variable NAME on `qb-proxy-server` — per CLAUDE.md's own "SMS reply
  notifications: email-only" section above, this variable is never read by
  any live code path regardless of its value (guarded by
  `test/systemHealthChecks.test.js`'s "stray `SMS_REPLY_FORWARD_TO`" test),
  so its continued presence as a variable name is inert and not a defect
  this pass needed to address.

**Testing performed**: full backend unit suite (`npm test`) — 1454 pass, 0
fail, 1 pre-existing unrelated todo; `npm run test:syntax` — clean; full
real-Postgres integration suite (`npm run test:integration`, local
disposable Postgres 16, all 66 migrations applied) — 361 pass, 6 fail. The
6 failures (`test/integration/qbEstimateInvoice.int.test.js`) were
confirmed, via `git stash` + a second from-scratch disposable database, to
be **pre-existing and unrelated to this pass** — they fail identically on
pristine `main` with zero of this pass's changes applied, and nothing in
this pass touches QuickBooks estimate/invoice code at all. No frontend
file was touched, so no frontend build/test was needed for this pass.

Regression coverage (consolidated): `test/bookingServiceLeadInit.test.js`,
`test/integration/appointmentFollowUp.int.test.js`,
`test/integration/backfillAppointmentScheduledStatusCasing.int.test.js`,
`test/integration/reminderEngineActivityWrite.int.test.js`,
`test/monitoringHealthProbes.test.js`,
`test/monitoringServiceInventoryDirectUrl.test.js`,
`test/monitoringAlertDispatcher.test.js`, `test/productionWatchdogSummary.test.js`.

## Watchdog follow-up fix: port, Handoff false alarm, website-intake severity, admin alert routing (November 2026)

**Context**: the reliability-closeout pass above shipped a `directUrl` fix
for `qb-proxy-server`/`quickbooks-integration` and a `checkHandoffHealth`
gate fix. The FIRST post-deploy watchdog scan proved both still wrong, live
— `qb-proxy-server`/`quickbooks-integration` were still unhealthy
("fetch failed") and `handoff-integration` was still unhealthy too. This
follow-up pass root-causes and corrects both, plus two further, explicitly
requested changes: website-intake severity and admin alert routing.

- **1-2. Wrong port, now fixed with a regression guard.** The prior fix
  built `directUrl: 'http://qb-proxy-server.railway.internal:3000'` from
  the pre-existing, never-actually-exercised `port: 3000` metadata field.
  qb-proxy-server's REAL listening port is **8080** — verified two
  independent ways against the live Railway service: its public
  `serviceDomain` config reports `targetPort: 8080`, and its own boot log
  literally prints `"[proxy] QuickBooks Proxy running on port 8080"`
  (`server.js` resolves its listen port via `process.env.PORT || 3000`, so
  Railway sets `PORT=8080` for this specific service; `3000` is only the
  in-code fallback for an environment with no `PORT` set at all). The
  first fix reached the right hostname on the wrong port — connection
  refused, hence "fetch failed" persisting after that deploy.
  `lib/monitoring/serviceInventory.js` now derives both the `directUrl`
  port and the `port` metadata field from ONE named constant
  (`QB_PROXY_SERVER_PORT = 8080`), so the two can never silently diverge
  again — the exact bug class that caused this. `QB_PROXY_URL`/
  `CRM_API_URL` still take precedence when an operator sets either.
  Regression coverage: `test/monitoringServiceInventoryDirectUrl.test.js`
  (4 new tests pinning the exact port, the metadata-field/URL single-
  source-of-truth invariant, and that an operator override is trusted
  as-is).

- **3. `handoff-integration` false alarm — wrong gate, root-caused and
  fixed.** The first fix gated `checkHandoffHealth` on
  `companyConfig.isModuleEnabled('handoff')` — but that flag is NOT a
  proxy for "is a direct Handoff connection configured." It is ALSO (and,
  for this installation, ACTUALLY) the gate for
  `routes/handoffEstimates.js`'s entire CRUD router — the real, actively-
  used **Handoff → QuickBooks → CRM** estimates pipeline
  (`EstimateSyncDiagnostics.jsx`/`UnmatchedEstimatesPanel.jsx`) — which is
  exactly why it is `true` in production (migration
  `2026-46-product-config.sql`'s own column default, written when that
  assumption was believed accurate): correctly so, for that unrelated,
  real feature, not because anyone configured a direct Handoff connection.
  Gating the watchdog check on it therefore either kept reporting
  unhealthy regardless (confirmed live: the first fix deployed and the
  next scan still showed `handoff-integration` unhealthy with
  "fetch failed") or would have required flipping that flag to `false`,
  which would have 404'd the real estimates router — neither acceptable.
  Fixed by checking the ACTUAL, already-authoritative signal instead:
  `lib/handoffClient.js#getApiKey()` — the SAME function
  `lib/systemHealthChecks.js#checkHandoff` already uses to correctly
  report System Health's separate "Handoff (Direct API)" card as Not
  Configured. It throws when no key exists in either
  `app_settings.handoff_api_key` or `HANDOFF_API_KEY`, completely
  independent of `enabled_modules.handoff`'s own value. No direct Handoff
  integration was enabled, configured, or built — per explicit
  instruction, this installation continues to have none, by design.
  `handoff-integration`'s `serviceInventory.js` entry was also given the
  same `qb-proxy-server.railway.internal:8080` `directUrl` as
  `quickbooks-integration` (reusing the one `QB_PROXY_SERVER_PORT`
  constant) — not exercised today (the check returns healthy before ever
  making an HTTP call, since no API key is configured), but set so a
  future operator who DOES configure a direct Handoff connection never
  hits the identical localhost-fallback bug this whole pass fixes. This
  has zero overlap with the QuickBooks estimate-sync pipeline's own health
  reporting (`checkHandoffEstimatesSync`/`checkQuickBooks` in
  `lib/systemHealthChecks.js`) — that pipeline isn't part of
  `productionWatchdog.js`'s 11-service scan at all, so a genuine QB
  estimate-sync failure is never masked by this change. Regression
  coverage: `test/monitoringHealthProbes.test.js` (4 rewritten tests,
  including a source-level guard that `checkHandoffHealth` never
  references `isModuleEnabled`/`companyConfig` again).

- **4. `website-intake` (silence) reclassified as a non-alerting metric;
  `website-intake-rejections` made ALWAYS critical on a genuine
  failure.** Absence of website leads and a genuinely broken delivery
  pipeline produce the exact same "silence" shape to
  `checkWebsiteIntakeSilence` alone — a quiet website (slow season, no ad
  spend, a holiday) is not a system failure. Previously, once the silence
  threshold elapsed, this check reported `healthy: false`, which fed
  `productionWatchdog.js`'s crash-loop/incident/alert pipeline and
  generated a `[EC CRM Monitor] WARNING — Website Lead Intake`
  SYSTEM_FAILURE email to staff over mere quiet traffic. Fixed:
  `checkWebsiteIntakeSilence` now ALWAYS reports `healthy: true` — it
  never opens an incident, never dispatches an alert, never sends a
  SYSTEM_FAILURE email over silence alone — while still computing and
  returning the real data (`silenceDetected`, `ageMs`, `lastReceivedAt`,
  etc.) in `details`, which is still recorded verbatim into
  `monitoring_health_checks` on every run (`recordHealthCheck` records
  unconditionally on `healthy`) — a real, queryable activity metric, just
  never an alert. A genuine failure of the check's OWN infrastructure
  (e.g. the query itself throwing) is still reported unhealthy, unchanged
  — that is a real operational problem, not "no leads."

  `checkWebsiteIntakeRejections` (a sustained burst of REJECTED
  deliveries — proof the website IS attempting delivery and the CRM is
  refusing every attempt, most likely a rotated/mismatched
  `WEBSITE_LEAD_WEBHOOK_SECRET`) is the genuine-failure signal and is
  UNCHANGED in its own detection logic — but
  `productionWatchdog.js#handleFailure`'s alert level
  (`isCrashLoop ? 'critical' : 'warning'`) made this check's own
  real-world escalation nearly impossible: `isCrashLoop` requires 3
  failures within a 10-minute window
  (`lib/monitoring/crashLoopDetector.js`), which this watchdog's own
  ~15-minute probe cadence can make practically unreachable even for a
  real, ongoing failure — leaving a genuine delivery failure stuck at
  `'warning'` indefinitely, contrary to the explicit requirement that "a
  genuine website-to-CRM delivery failure must still trigger a critical
  alert." Fixed with a new, narrowly-scoped `alwaysCritical: true` field
  on ONLY the `website-intake-rejections` `serviceInventory.js` entry;
  `productionWatchdog.js#handleFailure`'s level is now
  `(service.alwaysCritical || isCrashLoop) ? 'critical' : 'warning'` —
  every other service's alert level is completely unaffected (default
  behavior unchanged; a regression test proves this explicitly). This is
  the "appropriate non-customer-impacting health check" preserved per the
  explicit requirement — no fake lead was ever created to test or
  implement this.

  Regression coverage: `test/monitoringHealthProbes.test.js` (silence
  check: module-disabled, zero-ever, recent, stale, extreme/months-long
  staleness, and a real query-failure-is-still-unhealthy case — 6 tests,
  rewritten/added); `test/productionWatchdogAlertLevel.test.js` (new — a
  genuine rejection-burst failure always dispatches `level: 'critical'`
  even on the very first occurrence with `isCrashLoop: false`; a
  stale-silence result from the real `serviceInventory` entry never opens
  an incident or dispatches any alert; a regression guard proving every
  OTHER service keeps the original crash-loop-driven level; a source-level
  guard that `alwaysCritical` is set on exactly one entry).

- **5. Critical system-failure/recovery alerts now reach BOTH
  michelle@ecconstructiongroup.com and yaron@ecconstructiongroup.com, by
  email only — an explicit, approved, narrowly-scoped exception to
  Michelle's single-category policy.** Michelle's existing policy
  (`2026-62-michelle-single-category-notifications.sql`) disabled her
  `system_failure` category along with every other non-`new_lead`
  category. Per explicit product approval, this one category is now
  re-enabled for her (and Yaron, who already received it under the
  "absence of a row = enabled" default, but is now given an explicit row
  too, for the same reason this decision deserves to be durable and
  self-documenting rather than resting on an implicit default). Per this
  codebase's own migration convention (never edit an already-applied
  migration — `db/migrate.js` never re-executes a filename it has already
  recorded in `schema_migrations`), this is a NEW, additive migration
  (`db/migrations/2026-69-system-failure-notify-michelle-yaron.sql`) that
  flips the existing row via `ON CONFLICT (user_email, category) DO UPDATE
  SET enabled = true` — `DO NOTHING` would never have flipped Michelle's
  already-existing `false` row. No other category, for either address, is
  touched; Michelle's other 12 disabling rows from `2026-62` are
  unaffected (verified directly against a real, migrated disposable
  Postgres instance). This rides entirely on the EXISTING staff-broadcast
  path (`lib/monitoring/alertDispatcher.js`'s
  `notificationRecipients.getAllStaffRecipients()` narrowed by
  `notificationPreferences.filterRecipientsForCategory(...,
  CATEGORIES.SYSTEM_FAILURE)`, already wired for every alert level —
  warning/critical/info — since the reliability-closeout pass) — no new
  notification mechanism, no SMS of any kind, and the existing alert
  dedup (`crashLoopDetector.js#shouldAlert`'s new-incident/crash-loop/
  every-5th-failure anti-spam) is completely untouched.
  `test/michelleNotificationPolicySeed.test.js`'s existing structural
  guard (every non-`new_lead` category must have a disabling row for
  Michelle SOMEWHERE across all migrations) was updated to process
  migration files in the same sorted/chronological order
  `db/migrate.js` itself applies them in, and to carve out
  `system_failure` as the one documented, approved exception — every
  other category's guard is unchanged. Regression coverage (verified
  against a real, migrated disposable Postgres, not just a stub):
  `test/michelleNotificationPolicySeed.test.js` (the migration's own
  `DO UPDATE` shape, both addresses' rows);
  `test/integration/systemFailureNotifyMichelleYaron.int.test.js` (4
  tests — both administrators resolved by the real DB-backed filter,
  case-insensitivity, Michelle's other categories provably unaffected,
  and a full end-to-end proof that `dispatchMonitoringAlert`'s real
  staff-broadcast path emails both for a critical alert).

- **6. Watchdog target/expected-result audit, verified before
  deployment.** A new `test/productionWatchdogTargetAudit.test.js`
  checks the complete, real 11-service surface together (every other
  test file in this pass proves one check/entry at a time): every
  cross-container HTTP check (`healthSignal` of `http`, `qb_integration`,
  or `handoff_integration` — the three whose own check function resolves
  its target via `service.directUrl || baseUrl` in
  `lib/monitoring/healthProbes.js`) has an explicit, non-localhost
  `directUrl`; `probeService`'s dispatch switch has a case for every
  `healthSignal` any `SERVICES` entry actually declares (a typo'd/removed
  case would otherwise silently fall through to the generic HTTP default
  with no test ever catching it); the full 11-entry `healthSignal` roster
  matches a known-good snapshot (fails loudly if a future service is
  added/removed/retargeted without updating this audit); exactly one
  entry (`website-intake-rejections`) is marked `alwaysCritical`; and
  `qb-proxy-server`/`quickbooks-integration`/`handoff-integration` all
  resolve to the identical `qb-proxy-server.railway.internal:8080` target
  by default, since they are, correctly, the same backend process.

- **7. Unrelated functionality — confirmed untouched.** This pass only
  edited `lib/monitoring/serviceInventory.js`, `lib/monitoring/healthProbes.js`,
  `productionWatchdog.js`, their test files, and the one new notification-
  preferences migration + its tests. QuickBooks OAuth/token refresh/sync
  logic, financial records (`qb_invoice_sale_map`, `qb_invoices_cache`,
  deals), reminders (email/SMS engines, claim/lease mechanism), SMS
  delivery (`lib/smsService.js`, `lib/smsClient.js`, consent/opt-out/quiet
  hours), the website publishing/SEO workstream, and every other
  subsystem are completely unmodified — confirmed both by the diff itself
  and by the full regression suite below showing zero new failures
  outside this pass's own new/updated tests.

**Testing performed**: full backend unit suite (`npm test`) — 1471 pass, 0
fail, 1 pre-existing unrelated todo; `npm run test:syntax` — clean; full
real-Postgres integration suite (`npm run test:integration`, local
disposable Postgres 16, all 67 migrations applied, run twice against two
independent fresh databases) — 365 pass, 6 fail both times. The 6 failures
(`test/integration/qbEstimateInvoice.int.test.js`) are the SAME
pre-existing, already-documented failures from the reliability-closeout
pass above (confirmed identical test names/line numbers) — this pass
touches no QuickBooks estimate/invoice code at all. No frontend file was
touched, so no frontend build/test was needed.

**CORRECTION (November 2026 CRM stabilization closure): this PR (#62) IS
merged and deployed** — confirmed via `git log` (`main` contains the
`2026-69-system-failure-notify-michelle-yaron.sql` file) and via Railway's
own live boot log for `qb-proxy-server` recording the migration applied.
This section's "Not yet merged" line was never updated after that merge —
corrected in this closure pass, matching the same stale-documentation
pattern found and fixed for PR #54's DST section above.

Regression coverage (consolidated, this pass):
`test/monitoringServiceInventoryDirectUrl.test.js`,
`test/monitoringHealthProbes.test.js`, `test/productionWatchdogAlertLevel.test.js`,
`test/productionWatchdogTargetAudit.test.js`, `test/productionWatchdogSummary.test.js`
(unchanged, re-verified), `test/monitoringAlertDispatcher.test.js`
(unchanged, re-verified), `test/michelleNotificationPolicySeed.test.js`,
`test/integration/systemFailureNotifyMichelleYaron.int.test.js`.

## Automated 14-day estimate follow-up email sequence (November 2026, built — NOT activated)

**SUPERSEDED (November 2026, "REQUIRED CHANGE: Fully Automatic Estimate
Detection and Customer Reply Tracking") — read "Fully automatic estimate-
sent detection + Gmail reply tracking" below first.** The manual-only
enrollment and manual-only reply-stop design this section originally
described was explicitly rejected by the business owner and replaced with
full automation (QuickBooks EmailStatus-based auto-enrollment, Gmail
history.list-based auto-pause-on-reply). This section is kept as the
historical record of the base schema, templates, eligibility rules,
unsubscribe mechanism, and six-email cadence — all of which are UNCHANGED
and still exactly as described below; only enrollment and reply-handling
became automatic, documented in the section below.

Built per an explicit feature request: convert more QuickBooks estimates
into signed projects via 6 automated follow-up emails over 14 days,
without a direct Handoff integration and without changing QuickBooks sync
architecture. **Everything below is built, tested, and merged in DRY-RUN
mode only — no automated customer email has been sent by this feature, and
none will be until an operator explicitly flips `ESTIMATE_FOLLOWUP_DRY_RUN`
to `'false'`** (default unset/true — mirrors `REMINDER_DRY_RUN`'s own
safe-by-default precedent, independent of every other reminder/SMS
dry-run flag, per this codebase's "one flag per independent concern"
doctrine).

- **No automatic "estimate sent to customer" signal exists anywhere in the
  QB/Handoff data model** (confirmed by investigation, not assumed) — estimate
  creation, import, or an appointment are all unreliable proxies for actual
  customer delivery. There is therefore **no automatic enrollment of any
  kind**. The ONE way a sequence starts is an authorized user explicitly
  clicking "Confirm Estimate Sent" (or, admin/manager-only, "Manually
  Enroll") in the new Lead Detail panel — both call the same
  `lib/estimateFollowupEngine.js#enroll()`, which never backdates or
  invents the sent timestamp (defaults to the moment of the call; an
  earlier explicit `sentAt` is accepted only as a caller-supplied fact,
  never computed).
- **Schema** (`db/migrations/2026-70-estimate-followup-sequence.sql`):
  `estimate_followup_sequences` (one row per enrollment — lead, linked
  `handoff_estimates` row, status `active`/`paused`/`completed`/`stopped`,
  recipient email, sales rep owner, the confirmed-sent audit fields,
  enrollment method, unsubscribe token hash, pause/stop reason/by/at) with
  a **partial unique index on `(lead_id) WHERE status IN ('active',
  'paused')`** — the mechanism that makes a second enrollment attempt for
  a lead with a revised/additional estimate fail closed
  (`competing_sequence_already_active`) rather than ever running two
  competing sequences for the same customer/project;
  `estimate_followup_steps` (the 6 pre-computed steps per sequence, fixed
  `due_at` timestamps set once at enrollment, status
  `pending`/`processing`/`sent`/`skipped`/`failed`/`cancelled`, bounded
  `attempts`, a unique `idempotency_key`); `estimate_followup_templates`
  (versioned, `is_active` flag, seeded at version 1 with the business
  owner's own exact given wording for all 6 steps — same "one-time
  approval record" precedent as `lib/smsTemplates.js`); and
  `estimate_followup_suppressions` (a permanent, email-keyed unsubscribe
  registry, mirrors `sms_opt_outs`' "survives a later QB re-sync"
  guarantee — distinct from, and checked in addition to, the existing
  per-lead `customer_reminders_disabled` boolean).
- **Eligibility** (`lib/estimateFollowupEligibility.js`) is re-checked FRESH
  before every single send, never trusted from enrollment time: lead not in
  `TERMINAL_LOST_STATUSES` or `'Sold'` (a customer who already bought has no
  reason to keep receiving "should I keep your project on my radar?"
  follow-ups about an estimate they already accepted), valid email, not
  suppressed, `customer_reminders_disabled` false, and the linked estimate's
  `estimate_status` still exactly `'Pending'` (the only QuickBooks
  `Estimate.TxnStatus` value this codebase treats as "still outstanding" —
  `Accepted`/`Closed`/`Rejected`/anything else auto-stops the sequence the
  moment it's observed, same as the lead-status check).
- **Schedule** (`lib/estimateFollowupEngine.js#computeStepDueDates`):
  calendar days 1/3/5/8/11/14 after the verified sent instant, business-
  hours-clamped (9:00 AM–5:00 PM, this installation's configured timezone
  — default `America/Los_Angeles`), computed DST-safely via the SAME
  `lib/reminderTime.js#pacificToUtcMs` this codebase already fixed a real
  DST bug in (reused, not re-derived — verified against both the November
  2026 "fall back" and March 2026 "spring forward" transition dates in
  `test/estimateFollowupEngine.test.js`). **Never a catch-up flood**: if a
  worker outage leaves several steps simultaneously overdue, only the
  single latest one ever sends — every earlier overdue step is marked
  `skipped: superseded_by_later_step`, never retried. **At most one
  estimate-followup email per lead per calendar day**
  (`hasSentToLeadToday`), independent of (and on top of) the per-step
  due-date math.
- **Templates** (`lib/estimateFollowupTemplates.js`): the business owner's
  exact given wording for all 6 subjects/bodies, `{{first_name}}`/
  `{{sales_rep_name}}` tokens (both HTML-escaped), editable and versioned
  via `saveTemplateVersion` (never mutates an existing row — inserts the
  next version and flips the previous one's `is_active` off, same
  "additive, auditable history" pattern as every other versioned-content
  table in this codebase). Deliberately NOT wrapped in
  `lib/emailTemplates.js`'s branded shell — these six messages are written
  in first person as a personal note from the assigned rep. A small,
  unobtrusive CAN-SPAM compliance footer (real physical mailing address
  read from `company_settings` + a working unsubscribe link) is appended
  at RENDER time, never baked into `body_html` — editing the company's
  address in Company Settings never requires a new template version.
  **`buildComplianceFooterHtml` throws `ConfigurationError` (never invents
  an address) if no business address is configured** — the engine treats
  this as a blocking, tick-wide configuration prerequisite (see below),
  never a per-lead failure.
- **Personalization/sender**: first name, the lead's REAL assigned rep's
  display name (resolved via the `owners` FK, never a heuristic
  reconstruction), sent via the existing, already-authorized
  `lib/emailService.js` (idempotency/retry/audit-log infrastructure reused
  as-is, never duplicated — this module only tracks per-step SCHEDULING
  state, not send mechanics). Never includes estimate amounts, financing
  eligibility, private project details, attachments, fabricated
  testimonials, urgency, or discounts, per the exact given wording and the
  explicit requirement — the templates contain none of this, and nothing
  in the rendering pipeline adds any.
- **Stop/Pause**: fully automatic auto-stop (re-checked before every send,
  never only at enrollment) on the lead becoming
  Sold/Lost/DNQ/Cancelled, the estimate leaving `Pending`, or an
  unsubscribe. **Manual-only pause/stop for a customer reply** — this
  codebase's Gmail integration
  (`lib/gmailSender.js`) is outbound-send only, with no inbound-reply
  webhook or polling mechanism (unlike SMS's dedicated inbound webhook
  route) — there is genuinely no reliable signal to detect a reply. This
  is a documented limitation, not an oversight: the Lead Detail panel
  (`EstimateFollowUpPanel.jsx`) surfaces a permanent, visible banner
  ("No automatic reply detection: ... a rep must manually pause or stop
  the sequence — it will not stop itself") rather than silently claiming
  automatic reply handling, and provides the Pause/Stop controls as the
  actual mechanism a rep uses today. Revised/multiple estimates on the
  same lead are handled by the partial unique index above (a second
  enrollment attempt while one sequence is active/paused is rejected,
  never a competing sequence) — once the first sequence is stopped (e.g.
  the original estimate is superseded/closed), a brand-new sequence for a
  revised estimate can enroll normally.
- **Unsubscribe link**: a DETERMINISTIC token
  (`unsubscribeTokenForSequence` — HMAC-SHA256 of the sequence's own
  app-generated UUID, keyed by `RAILWAY_JWT_SECRET`/`PROXY_SECRET`), not a
  one-time random value — this is what lets the SAME working link be
  reconstructed on demand for every one of the 6 emails (steps 2-6 are
  rendered long after enrollment, when a one-time random token would no
  longer be available anywhere but its one-way hash). The sequence id is
  generated in application code (not the column's `gen_random_uuid()`
  default) specifically so the token can be computed before the row is
  inserted. The public, unauthenticated
  `GET /api/v1/estimate-followups/public/unsubscribe/:token` route
  (`routes/estimateFollowups.js`) hashes the incoming token and matches it
  against the stored `unsubscribe_token_hash`; a match inserts a permanent
  suppression row and stops the sequence, returning a small branded
  confirmation page (never JSON — this is a link clicked from inside an
  email).
- **CRM UI**: `crm-frontend/src/components/EstimateFollowUpPanel.jsx` in
  Lead Detail (visible to every role Lead Detail itself is visible to —
  ownership/authorization enforced server-side via the SAME
  `routes/leads.js#resolveOwnerScope` every other lead sub-resource
  reuses, never a new permission model) shows state (Not Eligible /
  Awaiting Sent Confirmation / Scheduled / Active / Paused / Completed /
  Stopped / Failed — the latter five derived client-side from the raw
  sequence status + step statuses for display, never stored as a separate
  enum), the linked estimate, rep + recipient, all 6 steps with due
  dates/statuses, pause/stop reasons, and Preview/Confirm-Sent/Manual-
  Enroll/Pause/Resume/Stop controls (Manual-Enroll admin/manager-only).
  `crm-frontend/src/pages/EstimateFollowUps.jsx` (new route
  `/estimate-followups`, linked from Settings — admin/manager-only, same
  "Integrations Hub"-style redirect card pattern) is the global
  oversight page: state counts + per-sequence table, the dry-run
  eligibility report, and the versioned template editor (editing itself
  is admin-only; manager can view).
- **Reliability/audit**: durable Postgres scheduling (fixed `due_at` per
  step, atomic `UPDATE ... WHERE status='pending' ... RETURNING` claim —
  proven safe under real concurrent workers in
  `test/integration/estimateFollowupSequence.int.test.js`'s race test, no
  advisory lock needed since row-level atomicity suffices), bounded retry
  (`MAX_STEP_ATTEMPTS = 5`, never an unbounded loop), and the existing
  `email_send_claims`/`email_send_logs` idempotency/audit infrastructure
  reused as-is for the actual send. **A missing business address
  (`ConfigurationError`) blocks the WHOLE tick, not just one lead** — the
  claimed step is released back to `pending` (never burned as a terminal
  failure; never stuck in `processing`), and
  `lib/estimateFollowupAlerts.js#notifyAutomationFailures` fires exactly
  once per tick via the EXISTING staff `SYSTEM_FAILURE` broadcast category
  (`lib/notificationPreferences.js`) — the same mechanism
  `lib/monitoring/alertDispatcher.js` already uses for watchdog alerts, so
  Michelle's single-category policy correctly excludes her with zero new
  person-specific logic. This alert also fires for a genuine per-step send
  failure (after `MAX_STEP_ATTEMPTS`); it never fires for an ordinary tick
  with nothing eligible — "no noise for ordinary non-eligible leads" per
  the explicit requirement.
- **Compliance**: CAN-SPAM unsubscribe + the permanent suppression table
  above (survives a later QB re-sync — it's keyed by email, never touched
  by the estimate-sync pipeline), accurate sender identity (the real
  assigned rep's name, EC's existing authorized Gmail sender), a real
  business address read from `company_settings` (never invented — see
  `ConfigurationError` above), and no deceptive/urgency content by
  construction of the given wording.
- **Wiring**: `server.js` mounts `routes/estimateFollowups.js` at
  `/api/v1`; `reminderWorker.js` calls
  `estimateFollowupEngine.processEstimateFollowups({ triggeredBy: 'cron'
  })` on the SAME cron tick as the existing appointment/phone/task
  reminder engines (own try/catch — a failure here never fails the other
  three passes); `routes/leads.js`'s terminal-lost-status transition
  (`PUT /:id` and `PUT /by-external/:externalRef`, the only two write
  paths) now also calls
  `estimateFollowupEngine.stopActiveSequencesForLead(leadId,
  'lead_status_<status>')` post-commit, best-effort, alongside the
  existing appointment-cancellation step — never a second/raw stop path.
- **Dry-run verification performed in this environment** (disposable,
  fully-migrated local Postgres — no production access): a seeded 4-lead
  dataset (one cleanly eligible, one disqualified by `Lost` status, one
  with no valid email, one already enrolled) run through
  `getDryRunEligibilityReport()` classified all four correctly
  (`eligible_awaiting_sent_confirmation`: 1, `not_eligible`: 2 with the
  exact right reasons, `already_enrolled`: 1) with zero emails sent; a
  separate run of `processEstimateFollowups()` with its default dry-run
  flag active against a due step reported `wouldSend: 1, sent: 0` and
  logged (never wrote or sent) the would-be send. **Existing leads are
  NOT automatically enrolled retroactively by this feature in any way** —
  there is no retroactive-enrollment code path at all; every lead starts
  `not_eligible`/`awaiting_sent_confirmation` until a human explicitly
  confirms.
- **NOT activated.** `ESTIMATE_FOLLOWUP_DRY_RUN` is unset anywhere in this
  codebase/environment — the feature is fully inert for real sending
  until an operator explicitly sets it to `'false'` AND has separately
  approved the final templates, sender identity, recipient eligibility
  rules, and this dry-run verification, per the explicit instruction this
  feature was built against. No QuickBooks credential, financial record,
  or estimate-sync behavior was touched by this work — confirmed by the
  diff itself (only `lib/companyConfig.js` gained two already-existing-
  but-unexposed address columns; every other change is new files plus the
  three additive wiring points listed above).

Regression coverage: `test/estimateFollowupEligibility.test.js` (27 tests
— the full eligibility matrix, both enrollment and fresh-before-send
checks, every disqualifying lead status, email validity, suppression,
competing sequence, estimate status); `test/estimateFollowupEngine.test.js`
(13 tests — business-hour clamping, the 6-step cadence, both documented
2026 DST transition dates reproduced exactly, the deterministic
unsubscribe token); `test/estimateFollowupTemplates.test.js` (10 tests —
token rendering/escaping, the `ConfigurationError`-never-invents-an-address
guarantee, `saveTemplateVersion`'s never-mutates-an-existing-row
transaction); `test/estimateFollowupAlerts.test.js` (6 tests — fires only
for a genuine failure/config-block, the SYSTEM_FAILURE category reuse,
never throws back to the caller); `test/integration/estimateFollowupSequence.int.test.js`
(17 tests, real Postgres — full lifecycle, catch-up collapsing, one-per-
day enforcement, both auto-stop paths, competing/revised-estimate
handling, pause/resume/stop, unsubscribe-by-token, concurrent-worker claim
safety, the config-blocked tick, role-scoped HTTP access, and the dry-run
report/engine paths); `crm-frontend/src/components/EstimateFollowUpPanel.test.jsx`
(11 tests) and `crm-frontend/src/pages/EstimateFollowUps.test.jsx` (10
tests) — the full frontend state machine, role gating (including the
fix ensuring the admin-only overview API is never called before the
caller's role is known), and the template editor's admin-only edit gate.
Full existing backend unit suite re-run clean (1527 pass, 0 fail, 1
pre-existing unrelated todo) and the full real-Postgres integration suite
re-run clean against this exact change (382 pass, 6 fail — the same
pre-existing, already-documented `qbEstimateInvoice.int.test.js` failures
from before this work, unrelated to anything this feature touches) with
every change in this section applied. Full frontend vitest suite re-run
clean (450 pass) and `npm run build:exit` confirmed clean after every
`.jsx` edit in this section.

### Activation checklist (operator action required — none of this has been done)

1. Review the final template wording in the new admin UI
   (`/estimate-followups` → Templates tab) against the originally-approved
   copy — it is seeded verbatim from the given wording, but this is the
   point to confirm or revise it.
2. Confirm the sender identity (`EmailService`'s existing Gmail sender,
   `yaron@ecconstructiongroup.com`) and that `company_settings`'s business
   address fields are populated in production — `GET /api/v1/estimate-followups/admin/dry-run-report`
   (or the Dry-Run Report tab) will show a `configuration_error` if not.
3. Review the dry-run eligibility report
   (`/estimate-followups` → Dry-Run Report tab) against REAL production
   data — confirm the set of leads it would consider eligible matches
   expectations, with zero emails sent (this tab never sends).
4. Only after explicit approval of 1-3: set
   `ESTIMATE_FOLLOWUP_DRY_RUN=false` on the `qb-proxy-server` Railway
   service (the same env var `reminderWorker.js` reads on every cron
   tick) to enable real sending.
5. Monitor the System Health / staff `SYSTEM_FAILURE` email channel for
   the first several ticks after activation — a config-blocked or
   per-step-failed tick alerts automatically via the existing mechanism
   described above.

## Fully automatic estimate-sent detection + Gmail reply tracking (November 2026, built — NOT activated)

Built per an explicit "REQUIRED CHANGE" request rejecting the manual-only
design the section above originally shipped: no sales rep action should be
required, in normal operation, to either start the six-email sequence or
stop it when a customer replies. **Everything below is additive and still
behind its own off-by-default gates — merging/deploying this changes ZERO
live behavior until an operator explicitly flips the new env vars named
below.** The base schema, six templates, eligibility rules, unsubscribe
mechanism, and `ESTIMATE_FOLLOWUP_DRY_RUN` send gate from the section above
are completely unchanged.

### 1. What QuickBooks actually exposes about estimate sending (investigated, not assumed)

`EmailStatus` and `DeliveryInfo.DeliveryTime` are standard, documented
fields on every QuickBooks Online `Estimate` (and every other
`SalesTransaction`-family entity) — confirmed ALREADY PRESENT in every
response this codebase's existing `SELECT * FROM Estimate` sync already
fetches (`server.js#runQbEstimateSync`, `lib/qbSyncTrigger.js`'s
webhook-triggered sync, `routes/leadQB.js`'s manual per-lead sync — all
three call sites verified and fixed, see "Where it's persisted" below).
**Zero new QuickBooks API calls, scopes, or credentials were needed.**
`EmailStatus` has exactly three documented values: `'NotSet'` (QuickBooks'
own Send feature never used), `'NeedToSend'` (queued, not yet sent), and
`'EmailSent'` (QuickBooks itself emailed the document and recorded that it
did — `DeliveryInfo.DeliveryTime` is then typically populated with the real
send instant). `lib/estimateSentDetection.js#classifyQbSentEvidence` is the
ONE classifier: `confirmed: true` ONLY when `EmailStatus === 'EmailSent'`
AND a usable timestamp exists (`DeliveryInfo.DeliveryTime`, falling back to
`MetaData.LastUpdatedTime` only when reading the live API shape directly —
never backdating further than what QuickBooks itself reports, never
falling back to "now"). **Estimate creation, import, or an appointment are
NEVER treated as proof of sending** — per the explicit requirement, this is
unchanged from the original design's own stated principle.

**CONFIRMED PRE-EXISTING DEFECT, found during this investigation, deliberately
NOT fixed** (out of scope — business-status logic unrelated to this
feature, changing it is a separate, deliberate decision):
`server.js#runQbEstimateSyncInner`'s existing `const status = qbEst.TxnStatus
|| qbEst.EmailStatus || 'Draft'` line folds `EmailStatus` into the
business-approval `estimate_status` column as a near-dead fallback (only
relevant when `TxnStatus` is entirely absent). This module reads
`EmailStatus`/`DeliveryInfo` directly off the raw QB object and persists
them into their OWN new, additive columns
(`handoff_estimates.qb_email_status` / `qb_email_delivery_time` —
`db/migrations/2026-71-estimate-followup-automation.sql`) — never derived
from or overwriting `estimate_status`.

**Where it's persisted** — all THREE estimate-sync write paths in this
codebase were updated identically (confirmed via a full audit of every
`handoff_estimates` write site, not just the primary cron):
`server.js#runQbEstimateSyncInner`'s `sharedBase` object,
`lib/qbSyncTrigger.js`'s webhook-triggered sync's own `sharedBase`, and
`routes/leadQB.js`'s manual per-lead `POST /by-external/:externalRef/sync-estimates`
route's raw INSERT/UPDATE statements. All three now carry
`qb_email_status`/`qb_email_delivery_time` verbatim off the same `qbEst`
object each path already fetches — zero new QB API calls anywhere.

**KNOWN, HONEST LIMITATION — the one deciding fact code alone cannot
determine from this environment**: whether Handoff's own push of an
estimate into QuickBooks ever triggers QuickBooks' own email-send mechanism
(the only thing that sets `EmailStatus` to `'EmailSent'`) is unverified
here (no production database access). Handoff most plausibly emails the
customer through ITS OWN system, entirely outside QuickBooks, in which case
`EmailStatus` would read `'NotSet'`/`'NeedToSend'` forever for every
Handoff-origin estimate and auto-enrollment — while real, correctly
implemented, and requiring no new credentials — may simply never fire for
this installation's actual estimate source. **New tool to resolve this
empirically rather than guessing**: `node scripts/auditQbEstimateEmailStatus.js
[--json] [--sample-limit=20]` — pure read-only (no `--apply` flag exists),
reports the real, observed distribution of `qb_email_status` across every
synced estimate (by status, cross-tabbed with `estimate_status` and
`sync_source`), a sample of any confirmed `EmailSent` rows, and an explicit
CONFIRMED/NO-EVIDENCE-YET verdict. **Not run against production from this
environment** (no production `DATABASE_URL` here) — running it after this
deploys is the concrete next operator step to resolve this uncertainty.

### 2. What Gmail permissions/APIs are already available (investigated, not assumed)

`lib/gmailOAuthRouter.js`'s `SCOPES` constant already grants BOTH
`gmail.send` AND `gmail.readonly` for the one sending mailbox
(`yaron@ecconstructiongroup.com`) — confirmed via direct code read, with
that file's own header comment citing a prior production verification that
`gmail.readonly` genuinely works for a real Gmail read (it was added for
`routes/leadEmails.js`'s existing per-lead correspondence feature). **No
OAuth scope change, reconnect, or new credential was needed** — the
explicit instruction to never modify OAuth scopes without identifying an
exact, justified need is satisfied by there being no gap to fill at all.

`lib/estimateFollowupReplyDetection.js` is the new Gmail inbound-reply
poller, using three capabilities this same grant already supports:
- `users.getProfile` — a cheap, one-time bootstrap of the mailbox's current
  `historyId`, used ONLY the very first time this ever runs (never scans
  historical mail — a reply that arrived before reply detection was first
  enabled was never actionable anyway).
- `users.history.list` — the incremental, checkpointed poll itself
  (`startHistoryId` = the last successfully-processed id,
  `historyTypes=messageAdded`, `labelId=INBOX`). The durable checkpoint
  (`estimate_followup_gmail_checkpoint`, one row per mailbox — migration
  2026-71) advances only after a page is fully processed, and survives a
  worker restart/outage (recorded `consecutive_failures`/`last_error`
  drive the health classification below).
- `users.messages.get` (`format=metadata`) — just enough headers
  (From/Subject/Date/Auto-Submitted/Precedence) to classify and correlate
  each new message; the response's own top-level `threadId` is used for
  correlation regardless of format.

**Thread correlation (preferred over address-only matching, per the
explicit requirement)**: `lib/gmailSender.js#sendEmail` now accepts an
optional `threadId` and always returns the Gmail-assigned `threadId` from
the send response (read back, NEVER forced via custom References/
In-Reply-To — Gmail's documented criteria for accepting an explicitly-set
`threadId` requires the Subject to also match, which the six templates'
deliberately distinct subjects would break). `lib/emailService.js#send`
passes `threadId` through and returns it; `lib/estimateFollowupEngine.js#processEstimateFollowups`
persists it onto `estimate_followup_steps.gmail_thread_id` (added in
migration 2026-71) on every successful send. An inbound message's own
`threadId` (correctly assigned by Gmail from the customer's own
In-Reply-To/References — their mail client sets those regardless of what
we send) is compared against every active/paused sequence's sent steps.
Only when no thread match exists does correlation fall back to a
From-address match against the sequence's own recorded `recipient_email` —
the same "prefer the strong signal, fall back to address, never guess on
ambiguity" shape this codebase already uses for SMS phone-matching. **Zero
matches = an ordinary, untracked inbound email (ignored, never logged).
More than one match is never guessed** — recorded in the new
`estimate_followup_ambiguous_replies` table (mirrors the existing SMS
ambiguous-match convention) for manual staff triage via the new admin UI
(see below).

**Bounce/autoresponder/self-loop filtering**
(`looksLikeAutomatedOrBounce`): a mailer-daemon/postmaster/no-reply/
do-not-reply/bounce From address, an RFC 3834 `Auto-Submitted` header that
isn't exactly `'no'`, a bulk/junk/list `Precedence` header, a common
automated-subject pattern (out-of-office, delivery failure, etc.), or a
message From our own sending address are all ignored before any
correlation is attempted — never pauses a sequence or notifies a rep over
a bounce or an auto-reply.

### 3. Fully automatic lifecycle — both halves implemented and tested

- **Auto-enrollment** (`lib/estimateFollowupEngine.js#runAutoEnrollmentScan`,
  called on every `reminderWorker.js` tick): scans every Pending,
  lead-linked `handoff_estimates` row for `qb_email_status = 'EmailSent'`,
  classifies it via `estimateSentDetection.js`, and enrolls via the SAME
  `enroll()` function every other enrollment path uses —
  `method: 'auto_qb_email_status'`, `sentAt` = QuickBooks' own verified
  delivery instant (never the scan's own run time). Re-checks eligibility
  itself (disqualifying lead status, invalid/suppressed email, a competing
  sequence already active) exactly like every other enrollment path — a
  disqualified lead is correctly skipped, never force-enrolled. The
  pre-existing `manualEnroll`/`confirmEstimateSent` actions remain as
  explicit, human-triggered escape hatches for exceptional cases, per the
  explicit requirement that manual controls may remain but must not be
  required.
- **Auto-pause-on-reply** (`lib/estimateFollowupReplyDetection.js#pollForReplies`,
  called on every tick BEFORE auto-enrollment/send, so a reply detected
  this exact tick can never be raced by a decision made earlier in the same
  tick): the moment a genuine new reply is correlated to a sequence, that
  sequence is paused (`paused_reason='customer_replied'`,
  `paused_by='system:gmail_reply_detected'`,
  `triggering_gmail_message_id` recorded for audit — new column, migration
  2026-71), the reply is recorded as an ordinary `'email'` activity row
  (idempotent on the EXISTING `activities.external_ref` unique index — a
  redelivered Gmail history entry never double-writes or double-notifies),
  and — gated by its own separate flag — the assigned rep (or staff, if
  unowned) is notified **by EMAIL ONLY**, with a direct
  `lib/crmUrl.js#buildLeadUrl` link
  (`lib/estimateFollowupReplyNotify.js`, mirrors `lib/smsReplyNotify.js`'s
  precedent exactly — resolves the REAL owner via the `owners` FK, never a
  heuristic). A paused sequence's steps are simply never picked up by
  `processEstimateFollowups`'s own `WHERE seq.status = 'active'` query —
  no separate "cancel queued jobs" step was needed, it falls out of the
  existing query shape by construction.
- Auto-stop on Sold/Lost/DNQ/Cancelled or the estimate leaving `Pending` is
  completely unchanged from the base design — re-checked fresh before
  every send, as before.

**No manual enrollment or manual reply monitoring is required for normal
operation.** The Lead Detail panel's manual Confirm/Enroll/Pause/Resume/Stop
controls all remain, exactly as before, as the explicit override for
exceptional cases.

### 4. Reliability and safety — the fail-closed reply-monitoring gate

`lib/estimateFollowupReplyDetection.js#isReplyMonitoringHealthy()` is the
literal, strict implementation of the explicit requirement: **"If the
reply-monitoring connection is unhealthy or its checkpoint is stale, fail
closed: hold outgoing follow-up emails until reply monitoring is
restored."** `healthy: true` requires ALL of: the feature explicitly
enabled (`ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED='true'` — absence is
itself "unhealthy," never merely "feature off," so a real send is only ever
possible when reply detection is actively running AND succeeding), a
checkpoint that has polled successfully recently (reminder-worker cron
cadence is ~30 minutes; stale beyond ~90 min or ≥2 consecutive failures =
`'degraded'`, beyond ~4h or ≥5 failures = `'unhealthy'`), and that poll's
own tri-state status reading EXACTLY `'healthy'` — `'degraded'` is
deliberately NOT good enough for the send gate (only for System Health
display), since the requirement treats "stale" the same as "unhealthy."

`lib/estimateFollowupEngine.js#processEstimateFollowups` checks this ONCE
per tick, BEFORE sending any real email for ANY sequence — not
per-affected-lead, the WHOLE tick holds (`summary.heldForMonitoring`,
distinct from `sent`/`wouldSend`/`failed`). A held step stays `'pending'` —
never consumed, never marked `'processing'` — so it is retried on the very
next tick once monitoring recovers; this is a HOLD, not a skip or failure,
and it is checked (and logged) identically whether `ESTIMATE_FOLLOWUP_DRY_RUN`
is on or off, so a dry-run report accurately reflects what the real gate
would do once live. Every other existing protection (no duplicate
sequences, no retrospective enrollment of old estimates, no catch-up
floods, lead ownership/permissions, six editable templates, accurate
sender identity, CAN-SPAM suppression, full activity logging, admin
monitoring/failure alerts) is completely unchanged.

### 5. New activation gates (both off by default, independent of each other and of `ESTIMATE_FOLLOWUP_DRY_RUN`)

- `ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED` — gates the Gmail poll itself
  (detection/pause/the fail-closed send gate). **This is the one that
  matters for safety**: until an operator sets this to `'true'` AND the
  checkpoint is genuinely healthy, `processEstimateFollowups` holds every
  due send, for every sequence, regardless of `ESTIMATE_FOLLOWUP_DRY_RUN`'s
  own value.
- `ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED` — gates ONLY the
  rep-notification email fired on a detected reply. A reply is always
  detected and the sequence always paused regardless of this flag; this
  flag only decides whether the notification email itself sends — mirrors
  the SMS subsystem's own `SMS_AUTOMATED_REMINDERS_ENABLED`/
  `SMS_REPLY_NOTIFICATIONS_ENABLED` split precedent exactly.

Neither flag is set anywhere in this environment — this entire automatic
pipeline is fully inert (held by the fail-closed gate) until an operator
explicitly sets `ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED=true`, in
addition to everything the base section's own activation checklist already
requires (dry-run review, template review, business address configured,
then `ESTIMATE_FOLLOWUP_DRY_RUN=false`).

### 6. New admin/CRM surfaces

- `GET /api/v1/leads/:id/estimate-followup` now returns a `replyMonitoring`
  block (`enabled`/`healthyForSending`/`status`/`lastSuccessAt`/etc., all
  camelCase) instead of the old static `replyDetectionLimitation` string —
  `EstimateFollowUpPanel.jsx`'s banner is now a live health indicator
  (green "Automatic reply detection is active" / amber "not yet enabled" /
  amber "enabled but <status>") rather than a permanent "no automatic
  detection" notice.
- `GET /api/v1/estimate-followups/admin/automation-status` (admin/manager) —
  the same reply-monitoring status, for the global oversight page's new
  "Automation Status" tab (`EstimateFollowUps.jsx`), alongside a table of
  unresolved ambiguous replies.
- `GET /api/v1/estimate-followups/admin/ambiguous-replies` +
  `POST .../ambiguous-replies/:id/resolve` (admin/manager) — read/triage
  surface over the new ambiguous-replies table; resolving is a manual,
  human-confirmed action (never automatic), matching every other
  "never guess on ambiguity" convention in this codebase.
- Both the per-lead and admin reply-monitoring responses are serialized
  through the ONE shared `routes/estimateFollowups.js#serializeReplyMonitoring`
  function, so the two can never drift into different field-casing
  conventions for the same underlying status — the exact class of bug this
  codebase already paid for once with `QB_ENVIRONMENT`/`QB_SANDBOX` (see
  `lib/qbEnvironment.js`'s header).

### Dry-run / test verification performed in this environment

A disposable, fully-migrated local Postgres instance (no production
access) was used to prove, end to end, with a faked Gmail HTTP transport
and a faked email-send transport: checkpoint bootstrap; thread-id
correlation pausing the correct sequence + writing the activity + firing
the rep-notification email; idempotency on a redelivered identical history
entry (no second activity, no second notification); bounce/autoresponder
messages correctly ignored; zero-match messages ignored (never logged);
multiple-match messages correctly recorded as ambiguous with neither
sequence guessed/paused; `runAutoEnrollmentScan` enrolling on real
`EmailSent` evidence, never enrolling without a usable timestamp or on
`NeedToSend`/`NotSet`, and never double-enrolling on a re-run; the
fail-closed gate holding every due step while monitoring is
disabled/unhealthy and sending normally once healthy; and the full new
HTTP surface (automation-status casing, ambiguous-replies list/resolve,
the per-lead `replyMonitoring` block). **No real customer email was sent
during this verification** — all transports were faked.

**Not verifiable from this environment** (no production
database/Gmail/Railway access here): whether `scripts/auditQbEstimateEmailStatus.js`
finds any real `EmailSent` evidence in this installation's actual
production data (the one deciding fact for whether auto-enrollment will
ever fire in practice — see "KNOWN, HONEST LIMITATION" above), and the full
live Gmail `history.list` round trip against a real inbound reply.
Confirming both is the remaining operator verification step, in that
order — running the audit script first tells you whether the feature can
possibly do anything before spending effort confirming the reply-detection
half.

Regression coverage: `test/estimateSentDetection.test.js` (10 tests — the
classifier's full decision matrix, pure); `test/estimateFollowupReplyDetection.test.js`
(16 tests — bounce/autoresponder/self-loop filtering, the tri-state
checkpoint status computation, the fail-closed gate's DB-stubbed branches,
pure); `test/estimateFollowupReplyNotify.test.js` (8 tests — the
decoupled-gate, real-owner-resolution, staff-broadcast-fallback, and
email-only source guard, pure); `test/emailService.behavior.test.js` (+2 —
`threadId` passthrough and omission); `test/integration/estimateFollowupAutomaticDetection.int.test.js`
(14 tests, real Postgres + faked Gmail/email transports — every scenario
in the "Dry-run / test verification" paragraph above, reproduced for real);
`test/integration/estimateFollowupSequence.int.test.js` (the base design's
own 17 tests, updated to seed a healthy reply-monitoring checkpoint so its
unrelated manual-lifecycle assertions keep exercising real sends under the
new fail-closed gate); `test/integration/auditQbEstimateEmailStatus.int.test.js`
(3 tests, real Postgres — the audit script's report shape and its
read-only guarantee). Full existing backend unit suite re-run clean (1561
pass, 0 fail, 1 pre-existing unrelated todo) and full frontend vitest suite
re-run clean (454 pass) with every change in this section applied. Full
real-Postgres integration suite re-run clean of NEW regressions (389 pass,
16 fail — 6 are the already-documented pre-existing `qbEstimateInvoice.int.test.js`
failures from before this work; the other 10 are the SMS-subsystem's own
pre-existing, purely time-of-day-dependent quiet-hours tests failing
because the suite happened to run before 8:00 AM Pacific — both failure
classes are unrelated to any file this section touches, confirmed via
their own stack traces).

### GO/NO-GO

**GO**, with the fail-closed gate as the safety mechanism: this work is
safe to merge and deploy as-is (inert by default, per the gates above), but
real automatic sending should not be activated until an operator has (1)
run `scripts/auditQbEstimateEmailStatus.js` against production to confirm
`EmailStatus` evidence actually exists for this installation's estimates,
and (2) separately verified a real Gmail reply round-trips correctly
through `isReplyMonitoringHealthy()` reporting `'healthy'` before setting
`ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED=true` in production — both
explicitly called out above as not verifiable from this environment.

## Automatic post-appointment QuickBooks estimate sync + follow-up enrollment (November 2026, built — reply detection still activation-gated)

Built per an explicit refinement request on top of the work above:
**"My requirement is full automation in normal operation, without sales
reps manually confirming estimates or monitoring replies."** This section
adds the piece that was still missing — nothing previously triggered a
fresh, targeted QuickBooks check for a specific lead right after their
appointment; the only automatic detection was the periodic 15-minute
company-wide cron and the EmailStatus-based global scan (`runAutoEnrollmentScan`,
documented above), neither of which is anchored to "this customer just had
their appointment."

- **"Safest existing signal" for appointment completion — investigated,
  not invented.** `appointments.status` already has a real `'completed'`
  value (`db/migrations/2026-08-crm-booking-core.sql`), but nothing sets it
  automatically — it is a manual "Done" click a rep may never make, and the
  explicit instruction was "determine the safest existing signal rather
  than inventing a completed status." The signal used instead: an
  appointment is eligible the moment its scheduled END TIME has passed AND
  its status is still one that represents a real, un-cancelled booking
  (`'scheduled'`, `'confirmed'`, or `'completed'` — never `'cancelled'`,
  `'rescheduled'`, or `'no_show'`), AND it is not a legacy, pre-"Phone Call
  is never an appointment" unbuffered row
  (`lib/booking/appointmentKind.js#isPhoneCallAppointment` — the same
  durable signal every other appointment-kind-aware feature in this
  codebase already uses). This deliberately does NOT require a human to
  mark anything "completed," which is exactly what full automation
  requires — CLAUDE.md's existing "never infer completed from a past start
  time" rule protects a DIFFERENT concern (the terminal-lost auto-cancel
  logic, where treating a scheduled appointment as already-handled could
  wrongly skip a real cancellation); for a read-only, idempotent, retried
  QuickBooks check, this is the safest available fact.
- **Reuses the existing lead-specific sync, never a new mechanism.**
  `routes/leadQB.js`'s `POST /by-external/:externalRef/sync-estimates`
  handler (the manual "Sync from QuickBooks" button) was extracted
  verbatim into `lib/leadEstimateSync.js#syncEstimatesForLead(lead, {
  allowFullScan })` — the route now just calls it (`allowFullScan: true`,
  unchanged behavior). The new automated job calls the SAME function with
  `allowFullScan: false`, skipping only the one genuinely expensive step
  (a full-company `/estimates` fetch + fuzzy match) — the independently-
  scheduled 15-minute `server.js#runQbEstimateSync` cron already performs
  that full scan on its own cadence and will catch anything this narrower,
  customer-scoped lookup misses, so repeating it on every one of a
  per-appointment job's up to 8 retries would be a redundant, unbounded
  source of QuickBooks traffic — exactly what the October–November 2026
  rate-limit reliability work (QB Phases 3-6 above) was built to prevent.
  Every QuickBooks call this still makes funnels through the same
  canonical `qbTokenManager.qbApiRequest` path (circuit-breaker protected,
  bounded 429/5xx retry) — no new credential, API shape, or rate-limit
  handling was introduced.
- **Durable, idempotent Postgres scheduling**
  (`db/migrations/2026-72-post-appointment-estimate-sync.sql`,
  `lib/postAppointmentEstimateSync.js`): one `post_appointment_estimate_syncs`
  row per eligible appointment (`UNIQUE(appointment_id)` — enqueueing is
  safe to run every tick, `ON CONFLICT DO NOTHING`), retried 3h after the
  appointment ends, then 24h/48h/72h, then once daily through day 7
  (`RETRY_OFFSET_HOURS = [3,24,48,72,96,120,144,168]`, the one place this
  schedule is defined). Claiming a due row for processing uses the same
  single-`UPDATE...WHERE status='pending'...RETURNING` pattern
  `lib/estimateFollowupEngine.js`'s own step claim already established — a
  second worker/replica racing the same row gets zero rows back and moves
  on; a row stuck in `'processing'` from a crash mid-attempt is reaped back
  to `'pending'` after 10 minutes on the next tick
  (`reapStuckProcessingRows`). Stops checking exactly on: a qualifying
  (delivery-confirmed) estimate found and enrolled (`'completed'`), the
  lead becoming ineligible (`'stopped'`), or the 7-day window elapsing with
  nothing found (`'expired'`) — an estimate found but not yet
  delivery-verified is explicitly NOT a stop condition; the row keeps
  retrying on the same schedule until it either confirms delivery or the
  window expires.
- **Real enrollment, not a second mechanism.** The moment a synced estimate
  carries QuickBooks' own confirmed-sent evidence
  (`lib/estimateSentDetection.js#classifyQbSentEvidence`, `EmailStatus='EmailSent'`
  — never estimate creation alone), the job calls the SAME
  `lib/estimateFollowupEngine.js#enroll()` every other enrollment path
  uses, with a new, distinct, attributable `enrollment_method` value —
  `'auto_post_appointment_sync'` (migration 2026-72 widens the existing
  CHECK constraint again, additively, never editing the already-reviewed
  2026-71 migration in place). `enroll()`'s own `competing_sequence_already_active`
  response (the lead was already enrolled by this same job on an earlier
  retry, or by the separate global `runAutoEnrollmentScan`) is treated as
  an already-enrolled SUCCESS, not an error — idempotent by construction,
  never a duplicate sequence. **Enrollment itself never sends anything** —
  `enroll()` only inserts the sequence/step rows; the actual customer
  email send remains gated exactly as before by `ESTIMATE_FOLLOWUP_DRY_RUN`
  (`processEstimateFollowups`) and the fail-closed reply-monitoring gate
  (`ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED`) — this feature introduces
  no new email-sending path and needs no email-sending gate of its own.
- **Reply detection, pause, and the fail-closed gate are completely
  unchanged** — `lib/estimateFollowupReplyDetection.js`/
  `lib/estimateFollowupReplyNotify.js` were not touched by this pass, per
  the explicit instruction to preserve them.
- **CRM visibility** (`routes/estimateFollowups.js`'s
  `GET /leads/:id/estimate-followup` now includes a `postAppointmentSyncs`
  array; `crm-frontend/src/components/EstimateFollowUpPanel.jsx`'s new
  `PostAppointmentSyncSection`): per tracked appointment — its date/time,
  the sync job's status/last result, next scheduled check, whether an
  estimate was found, its QuickBooks number/status and a direct link, and
  whether delivery was verified. **Admin monitoring for failed/overdue
  jobs**: `GET /api/v1/estimate-followups/admin/post-appointment-sync-status`
  (counts by status, rows overdue by more than 90 minutes past their
  scheduled check — a sign the reminder worker tick itself isn't running,
  not a normal scheduling gap — and rows with a recorded QuickBooks check
  error awaiting retry), rendered in `crm-frontend/src/pages/EstimateFollowUps.jsx`'s
  existing Automation Status tab alongside the pre-existing reply-monitoring
  health and ambiguous-reply triage sections.
- **Wiring**: `reminderWorker.js` calls
  `postAppointmentEstimateSync.processPostAppointmentEstimateSyncs({
  triggeredBy: 'cron' })` on the same tick as the other reminder/follow-up
  engines, BEFORE the global `runAutoEnrollmentScan` (so an estimate this
  exact tick just synced with confirmed delivery evidence is enrolled
  immediately, though the global scan would catch it either way on the
  next tick regardless).
- **No new activation gate for the sync/enrollment mechanics themselves** —
  a deliberate decision, not an oversight: the explicit instruction was to
  keep CUSTOMER-FACING EMAIL SENDING dry-run/disabled until authorized,
  which remains true (enrollment creates rows, never sends); the sync
  scheduler itself only performs read-only, circuit-breaker-protected
  QuickBooks lookups and local Postgres bookkeeping, and per the stated
  requirement ("full automation... without sales reps manually confirming
  estimates or monitoring replies") this runs unconditionally once
  deployed. **Operator awareness**: on first deploy, every appointment
  that ended within the lookback window (9 days) will be enqueued and its
  first QuickBooks check attempted on the very next reminder-worker tick —
  expected, intentional behavior, not a bug, but worth knowing before
  deploying to a production environment with many recent appointments.
- **Still unresolved, same as before this pass** (Section 3 of the request
  asked to "investigate whether delivery evidence is available" — this
  pass did not change that investigation's conclusion, only added the
  per-appointment trigger that will exercise it automatically once
  deployed): whether Handoff-originated estimates' QuickBooks `EmailStatus`
  ever actually becomes `'EmailSent'` in this installation remains unknown
  from this environment (no production database access) —
  `scripts/auditQbEstimateEmailStatus.js` (pre-existing, read-only, built in
  the prior pass) is the concrete next step to resolve this empirically;
  running it against production, now that real per-appointment sync
  traffic will be flowing once this deploys, is the most useful time to
  check it.

Regression coverage: `test/postAppointmentEstimateSync.test.js` (11 tests,
pure/DB-stubbed — the retry-offset table, `computeAdvance`'s next-offset/
expiry/window-guard branches, and `attemptSync`'s full outcome matrix:
lead-ineligible-stops-immediately, not-found, found-unverified,
EmailSent-confirmed-enrolls, competing-sequence-is-still-a-success,
mid-search-disqualification-stops, and a genuine QuickBooks/network error
propagating rather than being swallowed as "not found");
`test/integration/postAppointmentEstimateSync.int.test.js` (15 tests, real
Postgres, only the QuickBooks network call faked — 3h-after-end scheduling,
idempotent re-enqueue, every exclusion case (phone-call-kind, cancelled/
rescheduled/no-show, not-yet-occurred, but DOES include `'completed'`),
the full not-found/found-unverified/enrolled/ineligible/expired lifecycle
with REAL enrollment via `estimateFollowupEngine.enroll`, stuck-row
recovery, concurrent-tick claim safety, and both new HTTP surfaces);
`test/estimateSyncRestoration.test.js` (updated — its source-level checks
now read `lib/leadEstimateSync.js`, where the sync workflow body now
lives, instead of `routes/leadQB.js`, and gained an explicit assertion that
the full-scan fallback is gated behind `allowFullScan`). Full existing
backend unit suite re-run clean (1572 pass, 0 fail, 1 pre-existing
unrelated todo) and the full real-Postgres integration suite re-run clean
of NEW regressions (414 pass, 6 fail — the same pre-existing, already-
documented `qbEstimateInvoice.int.test.js` failures from before this work,
reproduced identically with this pass's changes reverted, confirming they
are unrelated) with every change in this section applied. Full frontend
build (`npm run build:exit`) re-run clean after every `.jsx` edit in this
section.

## Estimate follow-up reliability completion: estimate-level dedup, permanent reply-stop, activity logging (November 2026, built — still dry-run/reply-detection-gated)

Follow-up to the two sections above, closing the remaining gaps a live
production audit found (the "COMPLETE ESTIMATE FOLLOW-UP RELIABILITY
IMPLEMENTATION" pass). Nothing here changes any activation gate's default —
`ESTIMATE_FOLLOWUP_DRY_RUN` and `ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED`
remain exactly as documented above (both inert by default); this pass is
code-only.

- **Estimate-level enrollment dedup (closes the HNDF-EST-10260 cross-lead
  gap)**: the live audit found a real QuickBooks estimate
  (`qb_estimate_id=78`, `HNDF-EST-10260`) with two `handoff_estimates` rows
  — one from the original bulk import matched to one lead, one created
  independently by a later live sync pass matched to a DIFFERENT lead. The
  pre-existing `estimate_followup_sequences_one_live_per_lead` index
  (migration 2026-70) only prevents a second sequence for the SAME lead —
  it does nothing to stop two different leads from each enrolling a
  sequence for the same real estimate. Fixed in
  `db/migrations/2026-74-estimate-followup-estimate-level-dedup.sql`:
  `estimate_followup_sequences` gained a denormalized `qb_estimate_id`
  column (populated at `enroll()` time from the linked `handoff_estimates`
  row) plus a SECOND partial unique index,
  `estimate_followup_sequences_one_live_per_estimate`, scoped identically
  to the lead-level one (`WHERE status IN ('active','paused') AND
  qb_estimate_id IS NOT NULL` — a completed/stopped sequence never blocks a
  future, legitimate re-enrollment for a revised estimate). Two layers,
  matching the lead-level index's own precedent: an application-level
  pre-check (`lib/estimateFollowupEligibility.js#hasLiveSequenceForEstimate`,
  surfaced as a new `competing_sequence_for_same_estimate` reason, checked
  only once the estimate itself is otherwise Pending/valid) PLUS the actual
  concurrency-safe backstop, the DB constraint itself —
  `lib/estimateFollowupEngine.js#enroll()`'s catch block now branches on
  Postgres's own reported constraint name (`e.constraint`) to report the
  correct reason (lead-level vs. estimate-level) rather than guessing;
  `runAutoEnrollmentScan` treats either reason identically as "already
  enrolled," never an error. Does NOT delete, merge, or rewrite any
  historical `handoff_estimates` row — per explicit instruction, the
  duplicate estimate rows the audit found are left exactly as they are;
  this migration only prevents the FOLLOW-UP SEQUENCE layer from ever
  acting on two of them at once. Proven under genuine
  `Promise.allSettled` concurrency (two simultaneous `confirmEstimateSent`
  calls for the same `qb_estimate_id`, different leads: exactly one wins).
- **A genuine customer reply now PERMANENTLY STOPS the sequence, never
  merely pauses it** (`lib/estimateFollowupReplyDetection.js#processInboundMessage`):
  the prior design (see "Fully automatic estimate-sent detection..." above)
  set `status='paused'` on a detected reply — functionally already
  prevented further sends (the processing query only ever selects
  `status='active'`), but left the sequence in a RESUMABLE state, and the
  explicit requirement reads "immediately stops or permanently cancels...
  do not require a team member to stop the sequence manually." Changed to
  set `status='stopped'` (terminal — `stopped_reason='customer_replied'`,
  `stopped_by='system:gmail_reply_detected'`) and cancel any
  `pending`/`processing` step in the same two-query shape
  `stopSequence()` already uses (duplicated rather than imported, to avoid
  a circular require between this module and
  `lib/estimateFollowupEngine.js`, which already requires this one for the
  fail-closed send gate). The manual `pauseSequence`/`resumeSequence`
  controls are completely unchanged — a rep can still choose to pause a
  sequence for an unrelated reason (e.g. "customer asked me to hold off a
  week"); only the AUTOMATIC reply-triggered transition changed from pause
  to stop. Thread-id correlation (the preferred signal) was widened to
  match a sequence of ANY status, not just active/paused — so a
  redelivered copy of the SAME message that already triggered the stop
  still correlates for idempotency (`results.matched`), rather than
  falling through to "zero matches = untracked email" purely because the
  sequence is now terminal; the actual stop transition itself stays
  correctly scoped to `active`/`paused` (stopping an already-terminal
  sequence a second time is already a correctly-handled no-op).
- **Reply-vs-scheduled-send race closed at the DB level**
  (`lib/estimateFollowupEngine.js#processEstimateFollowups`): the per-step
  claim (`UPDATE estimate_followup_steps SET status='processing' ...`) is
  now gated, in the SAME atomic statement, on the owning sequence still
  being `status='active'` at that exact instant
  (`AND EXISTS (SELECT 1 FROM estimate_followup_sequences seq WHERE
  seq.id = st.sequence_id AND seq.status='active')`). Within a single
  tick this is already structurally impossible to violate —
  `reminderWorker.js` runs `pollForReplies()` strictly before
  `processEstimateFollowups()`, so a reply discovered this tick has
  already stopped its sequence before the send loop even starts — but the
  atomic claim is the real backstop for a cross-tick/cross-process
  overlap (a slow prior tick still finishing, or more than one worker
  instance), where a reply could be detected and stop the sequence in the
  window between this loop's own per-sequence eligibility check and the
  claim moments later. A single atomic statement leaves no check-then-act
  window of its own to race. Proven directly against the exact SQL
  condition (deterministic: stop the sequence, reset the step to
  `pending`, confirm the claim statement itself returns zero rows and
  never leaves the step stuck in `processing`) — genuine concurrent-tick
  atomicity for this same UPDATE *pattern* was already proven under real
  `Promise.all` concurrency by the pre-existing "two overlapping ticks
  never double-send" test; this is a strict narrowing (one added `AND`
  condition) of that same, already-proven-atomic statement.
- **Activity history, closing a real gap**: `enroll()`,
  `pauseSequence()`, `resumeSequence()`, and `stopSequence()` previously
  wrote NO activity-log row at all — a rep confirming an estimate sent,
  pausing, resuming, or stopping a sequence left zero trace in the lead's
  own activity feed, contrary to the explicit requirement
  ("confirmation method and activity history," "the lead's activity
  history records... the automatic stop, including timestamp and
  reason"). Fixed via a new, deliberately standalone leaf module,
  `lib/estimateFollowupActivityLog.js#logFollowupActivity` (no dependency
  on either `estimateFollowupEngine.js` or
  `estimateFollowupReplyDetection.js`, so neither needs to require the
  other back just to log a note — avoids a circular-require footgun given
  engine.js already requires replyDetection.js for the send gate). Writes
  an ordinary `activities` row, `type='note'`, `source='manual'` — this
  codebase's own established convention for an automated/system-authored
  note is `source='manual'` (there is no `'system'` value in
  `activities.source`'s CHECK constraint; see
  `routes/signnowWebhook.js`'s SignNow-auto-decline note for the exact
  same precedent, `author='SignNow (auto)'`), never throws (a logging
  failure must never roll back the real state transition it documents).
  A genuine customer reply now writes TWO activity rows: the raw inbound
  email (pre-existing, `type='email'`, the actual message) plus a
  dedicated "Estimate follow-up automatically stopped — customer replied
  ... No further automated follow-up emails will be sent" note — so the
  automatic stop is its own legible fact, not something a reader has to
  infer from the inbound email's metadata JSON.
- **CRM visibility additions** (`routes/estimateFollowups.js`,
  `crm-frontend/src/components/EstimateFollowUpPanel.jsx`): the per-lead
  `GET` response and panel now also surface `qbEstimateId` (the exact
  QuickBooks estimate id, satisfying "the system must record... exact
  QuickBooks estimate ID") and `salesRepName` (resolved via the same
  `owners` join the preview endpoint already used, rather than a bare
  owner UUID — "sending identity"); the step timeline shows BOTH the
  scheduled (`dueAt`) and actual (`sentAt`) time side by side (previously
  one OR the other), plus the attempt count when a step needed more than
  one try (retries). The Stopped block's `customer_replied` reason now
  renders the same friendly "customer replied" wording the old Paused
  block used, plus an explicit "no further automated emails will be sent"
  line; a new `competing_sequence_for_same_estimate` eligibility reason
  has a specific, human-readable label distinct from the lead-level one.
- **No new infrastructure, no direct Handoff integration, no change to
  QuickBooks sync**: confirmed by the diff itself — every change is
  confined to `db/migrations/2026-74-*.sql`,
  `lib/estimateFollowup{Engine,Eligibility,ReplyDetection,ReplyNotify,ActivityLog}.js`,
  `routes/estimateFollowups.js`, and
  `crm-frontend/src/components/EstimateFollowUpPanel.jsx`; nothing in
  `server.js`'s QB estimate-sync/inbound-reconciliation crons, `lib/qb*`,
  or the Handoff-adjacent health checks was touched. `QB_SYNC_CRON_ENABLED`
  remains `true` and unmodified by this pass.
- **Intuit webhook silence — re-confirmed, not re-investigated**: no new
  evidence was gathered in this pass beyond the November 2026 investigation
  already on record above (zero deliveries, successful or failed, since
  the Base64 signature fix deployed) — resolving it requires an operator
  checking the Intuit Developer Dashboard's Webhooks page
  (`https://developer.intuit.com/app/developer/myapps` → select the app →
  Webhooks), which this environment cannot do. The 15-minute cron remains
  the authoritative, unaffected backstop either way.

Regression coverage: `test/estimateFollowupEligibility.test.js` (+3 tests
— `hasLiveSequenceForEstimate`'s null-short-circuit and the new
cross-lead-rejection branch, pure); `test/integration/estimateFollowupEstimateLevelDedup.int.test.js`
(new, 5 tests, real Postgres — the exact HNDF-EST-10260 shape rejected,
the dedup lifting once the blocking sequence is stopped, genuine
concurrent-enrollment race safety, the atomic claim's SQL condition
proven directly, and an end-to-end proof a pre-stopped sequence is simply
never selected); `test/integration/estimateFollowupAutomaticDetection.int.test.js`
(updated — the reply-stop assertions now expect `status='stopped'`/
`stopped_*` fields plus the dedicated "automatically stopped" activity
note, not `paused`); `test/integration/estimateFollowupSequence.int.test.js`
(updated — enroll/pause/resume/stop activity-log assertions added to the
existing lifecycle tests); `crm-frontend/src/components/EstimateFollowUpPanel.test.jsx`
(+4 tests — the permanently-stopped-not-paused reply rendering, the
QuickBooks-estimate-id/sales-rep-name display including the no-rep
placeholder, and the new eligibility reason's label). Full existing
backend unit suite re-run clean (1592 pass, 0 fail, 1 pre-existing
unrelated todo) and full frontend vitest suite re-run clean (457 pass)
with every change in this section applied; `npm run build:exit` re-run
clean after every `.jsx` edit. Full real-Postgres integration suite
re-run clean of NEW regressions (422 pass, 7 fail — all 7 in
`smsConsentIntake.int.test.js`/`smsOutboundNotify.int.test.js`, confirmed
unrelated: the run executed at 11:31 PM Pacific, outside this
installation's 8:00 AM–9:00 PM SMS quiet-hours window, the same
pre-existing, time-of-day-dependent failure class this document already
describes elsewhere — neither file was touched by this pass).

## Estimate follow-up final activation pass: approved copy + Sold auto-stop (November 2026, still dry-run-gated)

Final content-approval and stop-rule-completion pass, immediately preceding
live activation. **Still fully inert for real customer sending** —
`ESTIMATE_FOLLOWUP_DRY_RUN` is untouched by this pass and remains unset
anywhere in production.

- **Final approved six-email copy** shipped as template version 2
  (`db/migrations/2026-75-estimate-followup-final-templates.sql`) — the
  business owner's own exact given wording, a direct transcription, not
  Claude-authored (same "one-time approval record" precedent as the
  original `2026-70` seed and `lib/smsTemplates.js`'s own header). Never
  mutates the v1 rows — flips `is_active` the same way
  `lib/estimateFollowupTemplates.js#saveTemplateVersion` already does for
  any future edit, just expressed as migration SQL since this content
  ships through the same deploy pipeline as everything else here. Day
  1/3/5/8/11/14 schedule, `{{first_name}}`/`{{sales_rep_name}}` tokens, and
  the render-time compliance footer are byte-for-byte unchanged.
- **Closes a real gap in the stop rules, found during this pass's own
  review, not reported by a user incident**: entering `'Sold'` never
  stopped a lead's live sequence *immediately* — only the pre-existing
  terminal-lost hook (`Lost`/`DNQ`/`Cancelled`/`Closed Lost`) called
  `lib/estimateFollowupEngine.js#stopActiveSequencesForLead` from
  `routes/leads.js`. A newly-sold lead's sequence would stay `'active'`
  indefinitely — no cancelled steps, no activity-log entry — even though
  the separate, pre-existing pre-send eligibility re-check
  (`checkEligibilityForSend`, called fresh immediately before every single
  send) would still correctly refuse to ever send again on the next tick.
  Fixed with `lib/estimateFollowupEligibility.js#isEnteringDisqualifyingStatus`
  — the identical edge-detection shape as
  `lib/leadStatus.js#isEnteringTerminalLostStatus`, but checked against
  `DISQUALIFYING_LEAD_STATUSES` (`'Sold'` + every `TERMINAL_LOST_STATUSES`
  value), the same set the eligibility checks already used as their single
  source of truth. Deliberately kept out of `leadStatus.js` itself —
  `'Sold'` must never cancel an appointment or affect Google Contacts
  exclusion (see that module's own header), only estimate-followup
  termination — so this is a separate, independent edge check, wired into
  **both** `routes/leads.js` write paths (`PUT /:id` and
  `PUT /by-external/:externalRef`) as its own trigger for
  `stopActiveSequencesForLead`, alongside — never replacing — the existing
  terminal-lost-only appointment-cancel block.
- **Re-confirmed, not re-built, during this pass**: enrollment still only
  ever requires verified-sent evidence (QuickBooks `EmailStatus=EmailSent`
  + a timestamp, or an explicit "Confirm Estimate Sent" human action) —
  never mere Handoff/QuickBooks import; a stopped sequence is terminal and
  never auto-resumes on reopen (`resumeSequence` only ever operates on
  `status='paused'`, never `'stopped'`); the CRM only ever shows `sent`
  (accurate — "handed to Gmail's send API") and never implies a delivery
  confirmation Gmail's API doesn't provide. None of these needed new code.
- Regression coverage: `test/estimateFollowupEligibility.test.js` (+8 —
  `isEnteringDisqualifyingStatus`'s full entry/no-op/between-statuses/
  reopen matrix); `test/integration/estimateFollowupStatusStopHttp.int.test.js`
  (new, 9 tests, real Postgres + real HTTP routes — Sold/DNQ via
  `PUT /:id`, Lost/Sold via `PUT /by-external/:externalRef`, no re-fire on
  a status-unchanged edit, cannot enroll an already-disqualified lead, an
  unrelated lead's own sequence is completely untouched, a lead with no
  active sequence is a safe no-op, and a stopped sequence is never
  auto-resumed on reopen). `test/integration/closedLostTransition.int.test.js`
  plus the full existing estimate-followup integration suite re-run
  serialized to confirm zero regression to the Lost/DNQ/Cancelled/Closed
  Lost appointment-cancellation path (56/56 pass). Full backend unit suite
  re-run clean (1600 pass, 0 fail, 1 pre-existing unrelated todo). Full
  real-Postgres integration suite re-run clean (438 pass, 0 fail).

## Controlled live-send test safety net: `ESTIMATE_FOLLOWUP_LIVE_SEND_ALLOWLIST` (November 2026)

Built specifically to satisfy an explicit pre-condition for running ONE
controlled, internal-only live-send test (one approved test lead/sequence)
without exposing any OTHER active sequence to a real send during the same
window — requested because, before this, `ESTIMATE_FOLLOWUP_DRY_RUN` was
the ONLY gate, global and all-or-nothing: flipping it to `'false'` to test
one sequence would, with equal force, let every other currently-active,
currently-due sequence send too.

- **`lib/estimateFollowupEngine.js#getLiveSendAllowlist()`/`isAllowedToLiveSend()`**:
  a pure, additive safety net layered strictly ON TOP of
  `ESTIMATE_FOLLOWUP_DRY_RUN`, never a replacement for it, and never a
  second enrollment/eligibility mechanism. `ESTIMATE_FOLLOWUP_LIVE_SEND_ALLOWLIST`
  unset/empty (the default — unset in production today) is a complete
  no-op: `getLiveSendAllowlist()` returns `null` and every due, eligible,
  active sequence sends exactly as it always has — confirmed both by a
  dedicated regression test and by the fact every pre-existing
  estimate-followup test file (none of which ever sets this new env var)
  continues to pass unmodified.
- When set — a comma-separated list of sequence UUIDs and/or recipient
  email addresses, case-insensitive — `processEstimateFollowups()` only
  allows an actual send (i.e. only while `ESTIMATE_FOLLOWUP_DRY_RUN` is
  also `'false'`) for a sequence whose own `id` OR `recipient_email`
  appears on the list. Every other active, due sequence is **held**, not
  stopped, not skipped, not mutated in any way (`summary.heldByAllowlist`)
  — its pending step(s) stay exactly `'pending'` at their existing
  `due_at`, so once the allowlist is removed (or the sequence is added to
  it), a normal tick picks it up and sends correctly, with no "superseded"
  catch-up collapsing artifact introduced by having been held. The check
  runs immediately after the per-send eligibility re-check and strictly
  BEFORE the catch-up-collapsing step (which marks earlier overdue steps
  `'skipped'`) — a held sequence is left completely untouched, not
  partially processed.
- Dry-run reporting (`dryRun: true`, including the admin dry-run
  eligibility report) is completely unaffected by this allowlist either
  way — it only ever gates a REAL send, confirmed by a dedicated test.
- **Operator procedure for one controlled live test**: set
  `ESTIMATE_FOLLOWUP_LIVE_SEND_ALLOWLIST` to the approved test sequence's
  id (and/or its recipient's email address, for defense in depth) on
  `artistic-determination`, confirm (via a read-only check) that this is
  in fact the only currently active+due sequence in production or that
  every other one is correctly excluded by this list, THEN and only then
  set `ESTIMATE_FOLLOWUP_DRY_RUN=false` for the test window, verify the
  one expected send, then restore `ESTIMATE_FOLLOWUP_DRY_RUN` to unset/
  `'true'` and remove the allowlist variable. Neither variable is set in
  production as of this change — both remain fully inert until an operator
  deliberately sets them for a specific, bounded test or activation.
- Regression coverage: `test/estimateFollowupEngine.test.js` (+7 pure unit
  tests — `getLiveSendAllowlist`'s unset/blank/parsed-list shapes,
  `isAllowedToLiveSend`'s null-allowlist/id-match/email-match/no-match
  matrix, all case-insensitive); `test/integration/estimateFollowupSequence.int.test.js`
  (+4 real-Postgres tests — unset is a complete no-op for two simultaneously
  due sequences, an id-based allowlist holds the non-listed sequence
  without mutating its backlog of overdue steps while the listed one sends
  normally, an email-based allowlist match with whitespace/case variance,
  and dry-run's `wouldSend` reporting is unaffected by an allowlist that
  would otherwise block every due sequence). Full backend unit suite
  re-run clean (1606 pass, 0 fail, 1 pre-existing unrelated todo); the full
  `estimateFollowupSequence.int.test.js` file (21/21), plus
  `estimateFollowupEstimateLevelDedup.int.test.js` (5/5) and
  `estimateFollowupStatusStopHttp.int.test.js` (9/9), re-run clean against
  a freshly migrated disposable local Postgres 16 instance with this change
  applied — confirming zero regression to the pre-existing lifecycle,
  dedup, and status-stop behavior this change sits on top of.

## Automated "Sold" customer welcome email (`lib/soldWelcomeEmail.js`, November 2026, built — automatic trigger off by default)

A completely separate, deliberately decoupled automation from the Estimate
Follow-Up sequence above (no shared code — see the module's own header for
why) — sends one branded "Welcome to the EC Construction Group Family!"
email the moment a lead's status enters `'Sold'`. Content is the business
owner's own exact approved wording (`lib/emailTemplates.js#soldWelcomeEmail`),
rendered through the existing `shell()` branded wrapper (real logo, navy/
gold, no placeholder branding) with a real plain-text alternative — a
genuine gap found and fixed here: `lib/gmailSender.js#buildMime`/`sendEmail`
and `lib/emailService.js#send` previously had no way to pass a real
plain-text body at all (always a generic placeholder); all three now accept
an optional `textBody`, defaulting to the old placeholder when omitted, so
every pre-existing caller is byte-for-byte unaffected.

- **Edge detection**: `lib/soldWelcomeEmail.js#isEnteringSoldStatus` — the
  same `isEnteringX(old, new)` shape as `lib/leadStatus.js#isEnteringTerminalLostStatus`
  and `lib/estimateFollowupEligibility.js#isEnteringDisqualifyingStatus`, but
  a THIRD, independent copy — `'Sold'` must never be added to
  `lib/leadStatus.js` itself (that module's own header explains why: a
  post-sale appointment must never be auto-cancelled). Wired into BOTH of
  `routes/leads.js`'s status-write paths (`PUT /:id` and
  `PUT /by-external/:externalRef`), computed alongside the existing
  `enteringTerminalLost`/`enteringEstimateFollowupStop` checks and fired
  post-commit, best-effort (try/catch, never blocks the response) —
  identical shape to those two existing hooks.
- **Idempotency ("send only once per actual sale")**: two layers. (1)
  `lib/emailService.js`'s own `email_send_claims` keyed by a PERMANENT,
  per-lead idempotency key `sold-welcome:<lead.id>` — once a real send
  succeeds for a lead, that key can never send again, ever, for the
  lead's entire lifetime, race-safe by construction. (2) this module's own
  `sold_welcome_emails` table (`UNIQUE(lead_id)`,
  `db/migrations/2026-76-sold-welcome-email.sql`) — an `INSERT ... ON
  CONFLICT (lead_id) DO UPDATE ... WHERE status IS DISTINCT FROM 'sent'`
  upsert, so a row already `'sent'` can never be overwritten, while a
  `'skipped_*'`/`'failed'` row (no real send ever happened) CAN be updated
  on a later attempt. **Deliberate interpretation of "reopened and returned
  to Sold"**: taken literally — a lead whose row already reached `'sent'`
  never sends again no matter how many more times it leaves and re-enters
  `'Sold'` (there is no separate "deal" entity transition counter in this
  schema to distinguish a second genuine sale); a lead that was only ever
  skipped (no email on file, etc.) DOES get a fresh real attempt on a later
  re-entry, since that may be the first genuine opportunity to welcome them.
- **Missing/invalid email (requirement, never a silent drop)**: records
  `'skipped_no_email'`/`'skipped_invalid_email'` (own locally-duplicated
  `EMAIL_RE`, deliberately not importing
  `lib/estimateFollowupEligibility.js#isValidEmail` — see the module's own
  decoupling rationale), logs an `activities` note (`source: 'manual'`,
  this codebase's established convention for an automated note — see
  `routes/signnowWebhook.js`'s SignNow-auto-decline precedent), and emails
  the lead's owner (or, with no owner/no owner email on file, broadcasts to
  staff via the existing `CATEGORIES.ACTIVITY` notification-preference
  category — Michelle's single-category policy excludes her automatically,
  zero new person-specific logic).
- **Success/failure audit (requirement #8)**: `sold_welcome_emails` records
  recipient/subject/body_html/idempotency_key/gmail_message_id/sent_at/
  error_message/attempts/triggered_by; a real send failure (after
  `emailService.send`'s own bounded retries) is recorded `'failed'` with
  the error, and a LATER call (the lead is edited/re-saved, or genuinely
  retried) attempts again — `owner_notified_at` is set only once the
  owner-notify email itself actually succeeds. The owner-notify step
  (`safeNotifyOwner`) is deliberately isolated so it can NEVER turn an
  already-successful welcome-email send into a reported failure, and can
  never throw back to the caller even if the owner lookup itself fails.
- **Retroactive sending (requirement — explicitly NOT done)**: the
  automatic trigger only ever fires on the live status-write edge; no
  backfill/bulk-enrollment script exists or was run for this feature —
  unlike the Estimate Follow-Up feature's own (separately gated, separately
  authorized) auto-enrollment scan, there is no equivalent "scan every
  historical Sold lead" mechanism here at all.
- **Admin CRM surface** (`routes/soldWelcomeEmail.js`, admin-only —
  `requireAuth`+`requireAdmin`, same convention as
  `routes/reminderDiagnostics.js`): `GET .../preview` (pure render, no DB
  write, no send — the EXACT branded HTML the lead would receive, real
  first name, never placeholder branding), `GET .../sold-welcome-email`
  (current audit record + whether the automatic trigger is enabled), `POST
  .../send` (manual trigger for ONE lead — bypasses the automatic-trigger
  feature gate since it's an explicit human action, but NOT the per-lead
  idempotency: a lead already `'sent'` is refused 409, never re-sent).
  `crm-frontend/src/components/SoldWelcomeEmailPanel.jsx` (admin-only, both
  desktop and mobile columns of `LeadDetailModern.jsx`) renders this —
  on-demand status/preview (never auto-fetched on page load), a confirm
  step before any real "Send Now".
- **Activation gate**: `SOLD_WELCOME_EMAIL_ENABLED` (default unset/false)
  gates ONLY the automatic Sold-status-change trigger
  (`handleLeadEnteringSold`) — mirrors this codebase's established
  `SMS_AUTOMATED_REMINDERS_ENABLED`/`ESTIMATE_FOLLOWUP_DRY_RUN` safe-by-
  default precedent. The admin-only manual send endpoint is NOT gated by
  this flag (an explicit, human-authorized action on one specific lead is
  not the automatic trigger this flag exists to hold back) — it is gated
  by `requireAdmin` and the per-lead idempotency check instead.
- Regression coverage: `test/soldWelcomeEmail.test.js` (DB-stubbed unit —
  edge detection, email validation, the feature gate, every
  sent/skipped/failed/already-sent/never-throws branch, and a source-level
  guard that both `routes/leads.js` write paths wire the hook);
  `test/integration/soldWelcomeEmail.int.test.js` (real Postgres — the
  actual `UNIQUE(lead_id)`/`ON CONFLICT` upsert SQL, a second call for the
  same lead never re-sending, a skipped-then-later-valid-email lead
  genuinely sending once an email is added, a failed-then-retried send
  succeeding, the no-owner-email staff-broadcast fallback with Michelle's
  real seeded exclusion, and the feature gate being a real no-op against
  the DB). Full existing backend unit suite re-run clean (1621 pass, 0
  fail, 1 pre-existing unrelated todo) and full frontend vitest suite
  re-run clean (457 pass) with every change in this section applied; `npm
  run build:exit` confirmed clean.

**Not yet enabled in production** — `SOLD_WELCOME_EMAIL_ENABLED` is unset
on `qb-proxy-server`; the automatic trigger is fully inert until an
operator explicitly sets it, per this feature's own activation sequence
(implement → preview → internal test send → one authorized one-time send →
only then enable the automatic trigger).

## QuickBooks SMS skip-visibility + sustained-429 alerting blind spot (November 2026 reliability audit, Phase 7)

Investigated two reported production incidents using real Railway production
logs before writing any code: John Dominguez's two automated SMS reminders
appearing only as generic notes, and a QuickBooks Degraded/stale-sync state
unresolved for 3+ days.

**SMS — confirmed root cause, not a delivery bug**: both reminders were
correctly, deliberately **skipped** (`[engine] ⊘ sms 12h skipped
(no_consent)` / `⊘ sms 2h skipped (no_consent)`) because `leads.sms_consent`
was not `true` for this lead — no Twilio call was ever made. The pipeline
itself worked correctly in the same log window for other leads. The real
gap: a permanently-skipped automated SMS reminder left zero trace on the
lead's own activity feed. Fixed:
`lib/reminderEngine.js#writeSmsSkippedActivity` writes a plain `note`
activity on every *permanent* skip (no_consent, opted-out, no phone,
reminders disabled, Twilio failure, quiet-hours-exhausted) — never on a
retryable quiet-hours deferral (confirmed in logs to fire 20+ times for one
appointment) or the feature-off branch.

**QuickBooks — confirmed root cause: genuine Intuit monthly quota
exhaustion, not a retry/backoff defect.** The real Intuit error body read
*"You have reached the monthly limit of 500K CorePlus API calls"* —
confirmed via `lib/qbTokenManager.js#classifyIntuitFailureReason`, now
persisted onto the shared breaker state (`lib/qbRateLimitBreaker.js`'s
`last_failure_detail`) so System Health/the watchdog report the true fact
("will NOT resolve automatically — contact Intuit Developer Support")
instead of implying a retry is imminent. The credential itself stayed valid
throughout (hourly refreshes succeeding) and the 15-minute scheduler never
stopped ticking — neither a revoked-token nor a scheduler-death problem.

**Why automatic alerting never caught a 3+ day outage**: `checkQbHealth`
(driving `productionWatchdog.js`'s alert pipeline) only ever checked OAuth
credential validity — structurally blind to the circuit breaker. Fixed:
it now also reads the breaker's **sustained**-open state (3+ consecutive
reopens with no success) into the SAME existing watchdog alert/dedup/
recovery-notification pipeline — no new alert mechanism. A separate,
DB-only watchdog entry (`quickbooks-sync-scheduler`, keyed on
`last_attempted_at`) catches the *different* failure class of the
scheduler itself dying, deliberately non-overlapping with the
breaker-based alert for the same incident.

**Mitigation**: the QB Inbound Reconciliation cron's default interval
widened 15→60 minutes (`QB_INBOUND_RECONCILE_INTERVAL_MINUTES`,
`lib/qbSyncCronConfig.js`) — addresses this cron's own share of the real
root cause (call volume vs. quota, not a bug); the near-real-time webhook
path is unaffected. See the next section for the fuller quota audit this
mitigation was a first step toward.

Regression coverage: `test/reminderEngineSmsSkipActivity.test.js` (6) +
`test/integration/reminderEngineSmsSkipActivity.int.test.js` (3);
`test/qbTokenManager.test.js` (+3, the exact quota-exhaustion body, ordinary
429 never misclassified, pure classifier matrix);
`test/systemHealthChecks.test.js` (+5); `test/monitoringHealthProbes.test.js`
(+11, `checkQbHealth`/`checkQbSyncScheduler`); `test/qbSyncCronConfig.test.js`
(+7); watchdog target-audit/summary tests updated for the resulting
13-service roster. Merged as PR #81 (commit `562afbb`); both `qb-proxy-server`
and `artistic-determination` redeployed successfully — the backend's own
boot log confirmed the new schedule live (`QB inbound reconciliation cron
scheduled (0 * * * *, ~60 minutes)`).

## QuickBooks API quota management and long-term scalability (November 2026 reliability audit, Phase 8)

Follow-up to Phase 7's 15→60 minute mitigation, per an explicit instruction
that a single interval change is "a reasonable immediate mitigation, not a
permanent scalability solution" — a full audit of every QuickBooks API
consumer, informed by current Intuit documentation and real production log
evidence, plus durable quota-aware monitoring.

**Full consumer audit (confirmed via direct code read, cross-checked
against real captured production logs, not estimated from memory)**:

| Consumer | Frequency | Real per-tick cost (pre-fix) | Dominant cost driver |
|---|---|---|---|
| QB Inbound Reconciliation cron (`lib/qbInboundSync.js#syncAllMappedCustomers`) | 60 min (widened from 15 in Phase 7) | ~104 mapped customers × 2 calls (Invoice + Payment query) | The actual financial data being synced — irreducible without incremental sync (see below) |
| QB Estimate Sync cron (`server.js#runQbEstimateSyncInner` + `runQbEstimatePdfSync`) | 15 min, unconditional (`QB_SYNC_CRON_ENABLED` defaults true since Base44's retirement — confirmed via real logs showing `[qb-cron]` ticking every 15 min in the SAME window as `[qb-inbound-cron]`, contradicting an earlier, now-stale investigation's snapshot of this flag) | 1 `fetchAllQbEstimates` call + **one full QB Customer fetch per estimate needing a NEW customer lookup, re-fetched from scratch on EVERY tick** (the in-process `customerCache` is a local variable recreated fresh on every single invocation — confirmed via direct code read) | **Pure enrichment data (customer display name/email/phone for lead-matching), re-fetched ~100 times every 15 minutes for no reason** — projects to ~290,000 calls/month alone, a previously-unaccounted-for second major contributor to the same quota exhaustion, comparable in size to the inbound-reconciliation cron's own share |
| QB webhook-triggered sync (`lib/qbSyncTrigger.js#runQbEstimateSyncAsyncInner`) | Event-driven, debounced to at most once per 60s (`lib/qbWebhookDebounce.js`) | Same per-estimate customer-fetch pattern as above, but **with no caching at all, not even within a single run** — the worst-case shape of the same bug | Same as above |
| PDF sync (`server.js#runQbEstimatePdfSync`) | Same 15-min tick | Only estimates with `pdf_status != 'ready'` — bursty, proportional to new-estimate volume only | Negligible at steady state |
| Manual/on-demand (`lib/leadEstimateSync.js`, `lib/postAppointmentEstimateSync.js`, `routes/leadQB.js`) | Per-lead, on-demand or 3h-168h after an appointment ends | Single-customer-scoped, never a full scan (`allowFullScan: false` for the automated path) | Negligible |
| Proactive health check (`lib/qbProactiveHealthCheck.js`) | Hourly if enabled | 1 companyinfo call | **Off by default** (`QB_PROACTIVE_HEALTH_CHECK_ENABLED`) — negligible either way |
| `lib/qbEstimateInvoice.js` (deal-scoped estimate/invoice creation) | Per-deal, on-demand | 1-2 calls | Negligible |

**Revised total monthly estimate, pre- vs. post-fix** (at the observed
~104 mapped customers): pre-Phase-7 ≈ 599,000 (inbound, 15-min) + ≈ 290,000
(estimate-sync customer fetches, 15-min) ≈ **~890,000/month — nearly double
the 500,000 quota**, explaining the sustained exhaustion with zero bug in
the retry/backoff/breaker logic (which was performing exactly as designed).
Post-Phase-7 (60-min inbound only) ≈ 150,000 + 290,000 ≈ 440,000/month —
still uncomfortably close to the ceiling. **Post-this-phase** (customer
cache added below) ≈ 150,000 (inbound, irreducible) + ~6,000 (estimate
sync, now cache-hit-dominated) + negligible other sources ≈ **~160,000/month
— comfortably under quota**, achieved without reducing estimate-sync
frequency, financial-data freshness, or webhook responsiveness at all.

**Official Intuit quota facts (researched via Intuit's own documentation
during this audit — this sandboxed environment has no direct network
access to developer.intuit.com itself, so these are drawn from search-engine-
indexed citations of Intuit's own page text, not a direct fetch; an operator
should independently confirm at `developer.intuit.com/app/developer/qbo/docs/learn/limits-and-throttles`
before relying on the exact figures)**:
- The 500,000/month CorePlus figure is Intuit's own documented App Partner
  Program included limit, scoped to the Developer **Workspace** (not
  per-realm/per-company) — calls beyond it are throttled (HTTP 429) until
  the following calendar month; this is a **calendar-month reset**, not a
  rolling 30-day window.
- CorePlus specifically covers **read** operations (list/get/query/report
  calls) — the exact category every consumer audited above falls into.
- Separate, independent request-rate throttles exist (500 requests/minute
  per realm, 10 concurrent requests/second per realm+app) — not raised by
  any tier upgrade, and not the limit this installation has hit (the
  incident's own error text explicitly named the monthly cap, not a
  per-minute throttle).
- **Intuit exposes a real API-usage chart, but only via the Developer
  Portal UI** (Workspace → the app → Production environment → API usage
  chart, categorized Core vs. CorePlus, visible only to that Workspace's
  Owners/Admins) — **there is no programmatic API this codebase, or any
  client, can poll to read Intuit's own confirmed usage.** This is why
  every usage figure this codebase can report is explicitly labeled
  "locally measured," never "Intuit-confirmed."
- A Change Data Capture (CDC) endpoint exists
  (`GET /v3/company/<realmId>/cdc?entities=<list>&changedSince=<dateTime>`)
  for incremental sync, limited to a 30-day lookback window, with deleted
  entities reported via a `Deleted` status. See "Incremental sync
  evaluation" below for why this was evaluated but NOT adopted in this
  pass.
- **Multi-company scaling implication** (relevant to this codebase's own
  documented "Multi-company direction"): since the quota is scoped to the
  Developer *Workspace*, not per-realm, a second company sharing the SAME
  Intuit Workspace/app registration would **share this one 500K/month
  budget** with the first, not each get their own 500K. Registering each
  company's QuickBooks connection under its own separate Intuit
  Workspace/app (not merely a separate Railway deployment, which is
  already this codebase's per-company isolation unit) is required to avoid
  this — not yet a concern with a single company today, but a real
  constraint to flag before onboarding a second one.

**Fixes implemented**:
1. **`lib/qbCustomerCache.js`** (new) — a durable, TTL-based (default 24h,
   `QB_CUSTOMER_CACHE_TTL_MS`) cache of QB Customer display name/email/
   phone, backed by a new `qb_customer_metadata_cache` table (migration
   `2026-80-qb-api-usage-tracking.sql`). This is **pure enrichment data**
   for CRM lead-matching display fields — never the authoritative
   financial data (invoices/payments/estimates), which remains fetched
   fresh on every single run, completely unaffected by this cache; a
   customer's contact details changing within the TTL window only means a
   lead-matching attempt briefly uses a slightly stale email/phone, never
   a financial-accuracy risk. Wired into BOTH previously-uncached call
   sites: `server.js#fetchQbCustomer` (replacing its always-empty,
   per-tick-recreated in-process cache) and `lib/qbSyncTrigger.js`'s
   webhook-triggered loop (which had no caching at all, not even within a
   single run). A cache read/write failure always degrades to "call
   Intuit for real" — this module can never hide a real customer behind a
   stale or broken cache.
2. **`lib/qbApiUsageTracker.js`** (new) — a durable, cross-process-safe
   monthly call counter (`qb_api_usage_monthly` table, same migration),
   incremented via `lib/qbTokenManager.js#qbApiRequest` for every REAL
   network attempt (including each per-call transient retry — every one
   consumes real quota) and correctly NOT incremented on a circuit-
   breaker-open synthetic skip (zero network traffic). Every value this
   module reports is explicitly labeled **"locally measured — not
   confirmed against Intuit's own usage figure"** per the Developer-Portal-
   only limitation above. Threshold alerts at 70%/85%/95% of the 500,000
   quota fire **at most once per threshold per calendar month**
   (dedup columns, claimed via an atomic conditional `UPDATE`, proven
   race-safe under genuine concurrent crossing in
   `test/integration/qbApiUsageTracker.int.test.js`), through the
   **existing** staff `SYSTEM_FAILURE` broadcast category
   (`lib/notificationPreferences.js`) — the same mechanism
   `lib/monitoring/alertDispatcher.js` and `lib/estimateFollowupAlerts.js`
   already use, so Michelle's single-category policy excludes her with
   zero new person-specific logic and no new notification mechanism is
   introduced.
3. **System Health** (`lib/systemHealthChecks.js#checkQuickBooks`,
   `crm-frontend/src/pages/SystemHealth.jsx`): now surfaces `api_usage`
   (locally-measured monthly calls/quota/percentage, with the measurement
   caveat repeated in the JSON itself) and `customer_cache` (total cached,
   fresh-within-24h count) on every load (cheap, read-only), regardless of
   `verify`. **A genuine display gap found during this audit and fixed in
   the same pass**: `circuit_breaker` had been returned by the backend
   since Phase 4/5 but the frontend `IntegrationCard` never actually
   rendered it for the `quickbooks` module key at all — an admin opening
   System Health had no visual way to see the breaker's state even though
   the data was already there. Fixed: the QuickBooks card now shows the
   breaker state (closed/half-open/open, color-coded), consecutive
   failures, reopen count, cooldown-until when not closed, and a distinct
   red callout when `last_failure_detail.reason === 'quota_exhausted'`
   explaining it will not resolve automatically before Intuit's next
   calendar-month reset.
4. **Incremental sync (QB Change Data Capture) — evaluated, deliberately
   NOT adopted in this pass**, per the explicit instruction not to blindly
   replace full reconciliation without guaranteeing missed-event recovery
   and data completeness. The CDC endpoint's 30-day lookback cap means it
   cannot itself serve as the ONLY sync mechanism (a worker outage longer
   than 30 days would permanently lose visibility into anything changed
   during the gap, with no fallback), and the inbound-reconciliation
   cron's own call volume — 2 calls per MAPPED customer, not per changed
   record — is already fairly efficient per customer; CDC would mainly
   help if the mapped-customer count grows into the high hundreds. The
   customer-metadata cache above addresses the actual, measured dominant
   cost (redundant enrichment re-fetches) with a much smaller, safer,
   more targeted change. Revisiting CDC (as an *additional* layer on top
   of, never a replacement for, the existing periodic full reconciliation
   fallback) is the recommended next step **only if** the mapped-customer
   count grows enough to make the irreducible 2-calls-per-customer
   inbound-reconciliation volume itself approach the quota again (see the
   growth ceiling below) — not needed today.
5. **Growth ceiling (answers "can this scale as customer count
   increases")**: at the current fixes (60-min inbound interval,
   customer-metadata cache absorbing the estimate-sync/webhook load),
   the inbound-reconciliation cron's own irreducible volume
   (2 calls/customer × 24 ticks/day × 30 days) is the dominant remaining
   cost and scales linearly with mapped-customer count: **500,000 ÷
   (2 × 24 × 30) ≈ 347 mapped customers** is roughly where this ONE cron
   alone would re-approach the full monthly quota, assuming every other
   consumer's now-small share stays small. Below that, headroom is
   comfortable; approaching it, widening the inbound interval further
   (already configurable via `QB_INBOUND_RECONCILE_INTERVAL_MINUTES`) or
   revisiting CDC-based incremental sync for that cron specifically are
   the two available levers, in that order of simplicity.
6. **Essential accounting operations are not touched or deprioritized by
   any of this** — the fixes are entirely about removing a provably
   redundant, non-financial data fetch (customer contact-info enrichment)
   and widening a non-near-real-time fallback cron's interval; the
   webhook-driven near-real-time path, every write path
   (`lib/qbEstimateInvoice.js`), and duplicate-prevention
   (`qb_invoice_sale_map`'s `ON CONFLICT DO NOTHING`,
   `isManuallyMatched`'s human-override guard) are completely unchanged.

Regression coverage: `test/qbApiUsageTracker.test.js` (11, pure, DB-stubbed
— month-key computation, fail-open behavior, threshold crossing/dedup/
lost-race handling, snapshot never-fabricates-a-zero); `test/qbCustomerCache.test.js`
(9, pure, DB-stubbed — fresh-hit/expired/miss/read-failure/write-failure/
not-found/TTL-override/stats branches); `test/integration/qbApiUsageTracker.int.test.js`
(5, real Postgres — genuinely concurrent increments never lose a count,
separate months accumulate independently, a threshold alert fires exactly
once under genuine concurrent crossing, all three thresholds fire
independently as the count climbs); `test/integration/qbCustomerCache.int.test.js`
(5, real Postgres — a real miss writes back correctly, a second call within
the TTL makes ZERO additional calls — the actual fix being proven, a call
after TTL expiry refreshes, concurrent lookups for the same uncached
customer never corrupt the final row, `getCacheStats` reports real counts);
`test/systemHealthChecks.test.js` (+2 — `api_usage`/`customer_cache`
surfaced when their trackers succeed, and both degrade to `null` gracefully
on a tracker failure without affecting the real credential check);
`crm-frontend/src/pages/SystemHealth.test.jsx` (+2 — the circuit-breaker/
quota-exhaustion callout, and a closed-breaker/low-usage healthy state
showing no alarming text); `npm run build:exit` re-run clean.

**Not verifiable from this environment** (no production database/Railway/
Intuit access here): the real current mapped-customer count going forward
as it may have changed since the 104 observed in the original incident
logs; whether Intuit's own usage chart (Developer Portal) corroborates the
locally-measured figures once this deploys; and whether the circuit
breaker has yet transitioned back to closed (Intuit's monthly quota
resetting at the start of the next calendar month, or an earlier reset if
Intuit's actual billing cycle differs from a literal calendar month) —
confirming all three is the remaining operator verification step.

## Master Project Financial Summary Dockerfile bug (November 2026, fixed)

**Production report (Lalani project)**: Actual Profit ($21,892.82, 52.1%)
was correct, but the Financial Summary's Contract Total ($33,000) and
Projected Profit ($12,861.82) were wrong for a consolidated Master Project
(parent + an approved addendum) — they showed the ROOT deal's own figures
only, while the separate Master Project Summary's Combined Contract Value
($40,934.00) displayed correctly.

**Root cause, confirmed by reading the actual Docker build config, not
guessed**: `lib/dealFinancialAggregation.js#computeMasterFinancials`
dynamically `import()`s `crm-frontend/src/lib/financialCalc.js` (a
self-contained ESM module, no React/browser dependency, no other imports
of its own) for its per-deal revenue/cost/profit math — but the root
`Dockerfile` never copied `crm-frontend/` into the `qb-proxy-server` image
at all. In the real production container this dynamic import threw
`ERR_MODULE_NOT_FOUND` every single time; `routes/deals.js`'s own
try/catch around this call silently caught it and left `master` as `null`.
`ProfitabilitySummary`'s Contract Total/Projected Profit depend ENTIRELY
on `master` with no fallback, so they silently degraded to the single
root deal's own `fin` values — while the separate, simple-arithmetic
`total_approved_contract` field (`original_contract_amount +
approved_addendums_amount`, no dynamic import involved) stayed correct,
producing exactly the reported "Combined Contract Value is right but
Contract Total is wrong" symptom. Actual Profit/Margin were unaffected
because they are NOT part of `computeMasterFinancials`'s broken path in
this specific failure mode — they are computed server-side elsewhere
(confirmed previously working in production, per the user's own
confirmation).

**Fix** (`Dockerfile`): adds
`COPY crm-frontend/package.json ./crm-frontend/package.json` and
`COPY crm-frontend/src/lib/financialCalc.js ./crm-frontend/src/lib/financialCalc.js`,
plus both paths to the Dockerfile's existing runtime file-verification
block (fails the build loudly if either is ever missing again, instead of
silently degrading at runtime). The `package.json` copy is deliberate
defense-in-depth: it declares `"type": "module"`, which lets Node's ESM
loader resolve `financialCalc.js` correctly without relying on the
newer, runtime-version-dependent "detect module syntax" auto-fallback
(default-on only since Node 20.19.0/22.7.0) that this Dockerfile's
unpinned `FROM node:20-alpine` could otherwise end up depending on by
accident.

**Deployment-level regression coverage, since no live Docker daemon is
available in this environment for a real build-based test**:
`test/dockerfileMasterFinancialsCopy.test.js` parses the REAL Dockerfile's
own `COPY` instructions, materializes a temp directory containing exactly
what `docker build .` would place at `/app`, and proves the dynamic import
succeeds (and is actually usable — a real `computeFinancials()` call
against the simulated image root, not merely "imports without throwing")
from THAT simulated root — reproduced FAILING first against a literal
snapshot of the pre-fix Dockerfile content (the exact
`ERR_MODULE_NOT_FOUND` the real container hit), then confirmed PASSING
against the current, fixed Dockerfile. This is the one test file in this
suite that can actually catch "a file the backend needs at runtime isn't
in the Docker image" — every other test runs against a full git checkout,
where this specific class of bug can never reproduce.

Not independently re-verified against live production data from this
environment (no production database access here) — the arithmetic itself
(`total_approved_contract − total_costs` for Projected Profit, `collected
− total_costs` for Actual Profit) was not changed by this fix, only
whether `computeMasterFinancials` can run at all in the real container;
confirming the Lalani project's Financial Summary now shows Contract Total
$40,934.00 / Projected Profit $20,795.82 (50.8%) on the live production
page, after this deploys, is the remaining operator verification step.

## Master Project "Collected" double-counting fix + QuickBooks recovery-verification + estimate-sync cursor bug (November 2026, CRM final acceptance)

**Production report, Ali & Mohemmed Lalani**: after the Dockerfile fix above
let `computeMasterFinancials` run at all for the first time, the Financial
Summary showed Collected $49,965.00 / Actual Profit $29,826.82 — both
wrong. Management confirmed the true combined collected amount is
$40,934.00 (exactly the combined contract value).

**Root cause #1 (confirmed, fixed) — the real double-counting bug**:
`lib/dealFinancialAggregation.js#computeMasterFinancials` summed each
deal's own `collected` independently. The root deal (Roof Replacement) has
its own direct, `qb_invoice_sale_map`-attributed invoices totaling
$42,031.00 — the direct-invoice-vs-waterfall precedence rule
(`routes/dealFinancials.js`) correctly makes this deal's own figure win.
The Bathroom Repair addendum has **no invoice of its own at all**, so it
fell back to `lib/customerPaymentWaterfall.js#computeWaterfallForDeal`,
which independently re-allocates the SAME customer-level pool of QB money
(`getCustomerTotalReceived`) — giving the addendum its own $7,934.00 share
with no knowledge that the root deal's direct figure already claimed
(and, in this case, exceeded) the entire pool. $42,031.00 + $7,934.00 =
$49,965.00 — the exact reported figure, confirming the hypothesis with no
guessing required.

**Fix** (`lib/dealFinancialAggregation.js`): the aggregation now computes
ONE group-wide allocation instead of naively summing independent per-deal
figures. Every deal with a real, nonzero direct invoice claim
(`saleScopedPaid > 0`) has that money set aside FIRST, authoritative and
never re-attributed (`directClaimedByCustomer`). Only the genuinely
UNCLAIMED remainder of that same QB customer's total received money
(`customerTotalReceived − directClaimed`) is then allocated — via the
exact same chronological, contract-capped `allocateWaterfall` sequence the
single-deal waterfall already uses — across the sibling deals that have no
direct claim of their own. A deal with no QuickBooks customer at all
(waterfall never applicable) is left completely untouched — its own
`fin.paymentsReceived` (manual-invoice/milestone data) carries no
double-counting risk. Per-deal `collected`/`outstanding` in `per_deal` are
corrected to match (so the discrepancy banner's per-deal breakdown sums
correctly), while `profit` (contract-based, planning-only) is untouched —
it never depended on `collected`. **Genuine overpayments remain visible,
never capped**: when a QB customer's real total exceeds what the direct
claims plus every fallback deal's own contract cap can absorb, the
leftover is added to the group total as `unattributed_customer_excess`
(never silently dropped, never attributed to a specific deal the waterfall
has no evidence for) — `collected` can still legitimately exceed the
combined contract value. This intentionally does NOT change what a single
deal's own Financials tab shows in isolation
(`routes/dealFinancials.js`/`financialCalc.js` untouched) — only this
consolidated Master Project aggregation.

**With this fix applied, Collected = $42,031.00 (root's real direct
invoice total; the addendum correctly draws $0 from the now-fully-consumed
pool) and Actual Profit = $42,031.00 − $20,138.18 = $21,892.82** — the
double-count is eliminated. This is **NOT** yet management's confirmed
$40,934.00 / $20,795.82 — a SEPARATE, genuine $1,097.00 discrepancy between
what `qb_invoices_cache` currently shows as invoiced+paid ($42,031.00) and
what management confirms was actually collected ($40,934.00, exactly the
combined contract value) remains. **This second discrepancy is explicitly
NOT fixed, capped, or assumed away here** — per the explicit business
rule ("never count the same transaction twice" is now satisfied; "do not
simply cap collected revenue at the contract value" forbids silently
forcing $42,031.00 down to $40,934.00 without evidence). The leading,
unverified hypothesis (requires live QuickBooks/production-DB access this
environment does not have, and QuickBooks is currently externally blocked
by quota exhaustion — see below): a duplicate or otherwise erroneous
$1,097.00 QB invoice/payment record among the 6 invoices mapped to the
root deal. Resolving this requires either (a) an operator inspecting the
real QuickBooks invoice list for this customer once access is restored, or
(b) a direct, read-only query of `qb_invoices_cache`/`qb_invoice_sale_map`
against the production database (neither available from this
environment). **No accounting record was modified, voided, or fabricated
to force this number.**

**Audit of every other financial view for the same pattern (item 5,
"prevent financial regressions across all projects")**: confirmed via
direct code read that `routes/qbExecutiveMetrics.js` (a different, already
-documented limitation — aggregates per QB customer, not per-deal, never
by summing `computeFinancials`/waterfall results) and
`scripts/auditFinancialRecords2026.js` (a per-deal diagnostic report, never
a combined total) do not share this bug class. No other code path in this
codebase sums multiple deals' own `collected`/`paymentsReceived` figures
together. `computeMasterFinancials` is the only place this fix was needed.

Regression coverage (`test/integration/dealMasterFinancialAggregation.int.test.js`,
+2 tests): the exact Lalani double-counting shape reproduced and proven
fixed (collected = $42,031.00, never $49,965.00), and a genuine-overpayment
scenario proving `unattributed_customer_excess` surfaces real money beyond
what any single fallback deal can absorb, never silently dropped or capped
at the combined contract value. All 5 pre-existing tests in this file
(every deal given its own direct invoice — the shape that never exercises
this bug) continue to pass unchanged.

**Root cause #2 (confirmed, fixed) — a second, independent QuickBooks sync
bug found during this same investigation**: `server.js#runQbEstimateSyncInner`
called `fetchAllQbEstimates()` with no try/catch around it. When the
shared circuit breaker (`lib/qbRateLimitBreaker.js`) is ALREADY open
before this tick's very first QuickBooks call (the live, ongoing quota-
exhaustion incident), that call throws a `circuitOpen` error that
propagated straight out of the function, skipping the cursor-save block
entirely — so `sync_cursors.quickbooks_estimates.last_attempted_at` never
advanced during the outage. This made
`lib/monitoring/healthProbes.js#checkQbSyncScheduler` falsely report "the
scheduler may not be executing" — a SECOND, misleading watchdog alarm for
the exact same already-correctly-reported quota-exhaustion condition
`checkQbHealth` reports — confirmed live via Railway logs showing both
`quickbooks-integration` (quota exhausted, correct) and
`quickbooks-sync-scheduler` (false "scheduler not executing" alarm)
simultaneously unhealthy. Fixed: the call is now wrapped in a try/catch
that treats a pre-loop `circuitOpen` failure as a stopped-early attempt
(same shape the per-item loop already used for a breaker that opens
mid-loop) and still reaches the cursor save. Regression coverage:
`test/qbSyncCursorPersistence.test.js` (+1 source-level test).

**Verified recovery notifications — the explicit requirement**: "Recovery
notifications must not be sent merely because authentication succeeded or
the circuit breaker closed. They must accurately reflect whether dependent
synchronization has also caught up." Audited `productionWatchdog.js`:
previously, the moment `checkQbHealth` reported healthy again (valid OAuth
+ breaker not sustained-open), `handleSuccess` immediately dispatched a
"Service recovered" info email — which says nothing about whether the QB
Estimate Sync / Inbound Reconciliation crons have actually completed a
real successful run since recovery. Fixed with a new module,
`lib/qbRecoveryVerification.js`: resolving a `quickbooks-integration`
incident now starts a durable, cross-process "pending verification"
marker (`app_settings`) instead of immediately notifying; every subsequent
healthy watchdog tick re-checks whether BOTH sync cursors
(`quickbooks_estimates`/`quickbooks_inbound_reconcile`) show a genuine
successful run timestamped at or after the breaker's own last-close
transition — only then does exactly ONE "verified recovery" email go out,
carrying the real evidence (both cursors' own success timestamps) rather
than a bare "it's fixed" claim. A fresh QB failure clears any stale pending
marker so a later, genuinely new recovery is never confused with an
earlier, never-completed one. Every other service's existing "Service
recovered" notification is completely unchanged — this logic is scoped
specifically to `quickbooks-integration`. Regression coverage:
`test/qbRecoveryVerification.test.js` (13 pure unit tests — the full
caught-up/not-caught-up decision matrix, never-run-yet cursors, unavailable
cursors, never-throws guarantees) and
`test/productionWatchdogQbRecoveryVerification.test.js` (4 end-to-end
tests through `runWatchdog()` — the deferred-notification path, the
verified-recovery email's real evidence content, the clear-on-failure
wiring, and a regression guard proving every other service's unverified
recovery notification is untouched).

**Confirmed, not yet observed live**: as of this pass, QuickBooks remains
externally blocked by the same confirmed monthly CorePlus quota
exhaustion first documented above — the breaker has not yet closed in
production, so neither the verified-recovery email nor an actual sync
catch-up has been observed end-to-end against live traffic. The code path
is unit/integration-tested with simulated breaker-close/cursor states, not
a live recovery. **QuickBooks must remain classified as externally
blocked until an operator observes the breaker actually close AND the new
verified-recovery email actually arrive.**

**24-hour customer metadata cache — safety re-confirmed, not just
designed-that-way**: audited via direct grep for every reference to
`qbCustomerCache`/`qb_customer_metadata_cache` across the codebase — found
in exactly 3 production call sites (`server.js#fetchQbCustomer`,
`lib/qbSyncTrigger.js`'s webhook sync loop, both enrichment-only; and
`lib/systemHealthChecks.js`, display-only) — confirmed ZERO references
from any financial-calculation code path
(`lib/qbInvoiceSaleMap.js`, `lib/customerPaymentWaterfall.js`,
`lib/dealFinancialAggregation.js`, `lib/qbEstimateInvoice.js`, `routes/
dealFinancials.js`). Every financial figure (invoiced/paid/balance) is
read fresh from `qb_invoices_cache`/`qb_invoice_sale_map` on every call,
never from the customer-metadata cache. The cache can at most hold a
customer's DisplayName/email/phone up to 24h stale, which affects ONLY
`qbMatch.js`'s lead-matching heuristics for a BRAND NEW incoming estimate
— and only the lower-priority partial-name-match tiers (phone/email-based
matching reads real, uncached values); a stale name can at most cause a
transient MATCH MISS (falling through to "unmatched," self-correcting
within 24h), never cause an estimate to be matched to the WRONG lead or
create a duplicate customer record. No code change was needed; this is a
confirmation of the design already in place, not a new fix.

**QuickBooks API quota — Intuit's own official policy, researched (no
direct network access to developer.intuit.com from this environment; all
of the below is drawn from search-engine-indexed citations of Intuit's own
documentation, not a direct fetch — an operator should independently
confirm before relying on exact wording)**:
- **Reset**: the 500,000/month CorePlus allowance resets **on the 1st of
  each new month** — a calendar-month reset, never a rolling 30-day
  window, and Intuit's own partner FAQ states it "cannot be reset at any
  other point in time." ([Intuit App Partner Program FAQ](https://developer.intuit.com/app/developer/qbo/docs/get-started/partner-faq))
  This installation's quota should therefore reset at the start of
  December 2026 — not independently confirmed against this specific
  account/realm from this environment.
- **Early restoration / free exception**: **no official, no-cost early-
  reset or exception process was found** in any source checked. The one
  confirmed OFFICIAL path to more CorePlus calls before the next reset is
  upgrading from the Builder tier to the paid **Silver tier**, which
  Intuit's own partner documentation describes as an automatic upgrade
  once a valid payment method is provided — i.e., a plan change with a
  real cost. **Per explicit instruction, this was NOT done and should not
  be done without separate authorization.** Gold/Platinum tiers require
  500+ active connections, an App Marketplace listing, and an Intuit
  review — not applicable to this single-company installation.
- **Where to view official usage** (Workspace Owners/Admins only): sign in
  at [developer.intuit.com](https://developer.intuit.com) → select the
  Workspace → select the app → **Analytics** tab on the App Overview page
  → toggle the environment to **Production** to see the real Core/CorePlus
  call chart (data available from May 17, 2025 onward, per Intuit's own
  blog documentation of this feature). This is the ONE authoritative
  number to cross-check against this codebase's own `qbApiUsageTracker.js`
  figures, which are explicitly labeled "locally measured" everywhere for
  exactly this reason.
- **Support**: the Analytics page has its own "Contact us" option (Support
  dropdown) for questions about the usage chart itself. No evidence was
  found of a distinct, documented process for requesting an early quota
  reset or a free limit increase via a support ticket — a ticket could be
  filed through the developer account, but nothing found confirms it can
  achieve either outcome without a paid tier upgrade.
- **Behavior over quota — one genuine ambiguity in Intuit's own
  documentation, not resolved here**: the partner FAQ says CorePlus calls
  beyond the included credit are "blocked entirely," while the separate
  [limits-and-throttles page](https://developer.intuit.com/app/developer/qbo/docs/learn/limits-and-throttles)
  says they are "throttled" with an HTTP 429. This installation's own live
  evidence (`last_failure_detail.reason: 'quota_exhausted'`,
  `throttlePlanName: 'Block All CorePlus for a Builder App'`, a real 429
  response) is consistent with the "throttled/429" description —
  practically, every call is currently being rejected, which the two
  documents describe in different words.
- **No plan upgrade or additional cost was authorized or incurred** by
  this investigation, per the explicit instruction.

**John Dominguez (formerly "John John," lead `329d1fa5-f3d9-49c0-a7a2-2bbdf4b88251`) appointment reconciliation — resumed and closed out, historical**:
production reminder-engine logs (`artistic-determination`, Nov 19–24, 2026)
show this lead's appointment was rescheduled multiple times between Nov 19
and Nov 24, and EVERY reschedule produced a correct, fresh set of
reminder-window fires (48h/24h/12h/2h/30min) with no stale duplicate sends
and no missing fresh sends for the new time — direct, live production
confirmation that the reschedule→reminder-sync fix (tasks #43–47,
previously completed) is working correctly for this exact lead. The final
appointment occurred ~10:30 AM Pacific on Nov 24, 2026 (now in the past);
the 12h/2h/30min sequence completed cleanly and no further reminder
activity has fired since — correct, expected behavior for a past
appointment. The calendar-outbox worker (`noble-illumination`)'s own
periodic reconciliation health check (`[outbox-worker] reconcile
checked=... verified=... missing=0 repaired=0 errors=0`) shows zero
missing/repaired/error events for the entire window, and no log line in
that service ever references this lead's id — indirect but corroborating
evidence that no Google Calendar/driving-block inconsistency was ever
flagged for this appointment. Email reminders were consistently marked
`customer_skipped=true` (this lead's own reminder-channel configuration,
not a bug) and SMS consistently skipped for `no_consent` (expected,
consistent with this lead's known lack of SMS consent). **Not
independently verified from this environment**: the real Google Calendar
event itself and the `appointments`/`followup_calendar_reminders` table
rows directly (no live Google Calendar API or production database access
here) — the conclusion above rests on the reminder-engine's own log
evidence plus the calendar worker's own clean reconciliation signal, two
independent signals, not a single inference. **Conclusion: this is
historical and closed — no production data change was made or is needed.**
No historical reminder was resent and no appointment was recreated, per
the explicit instruction.

## Lalani $1,097 discrepancy — itemized, read-only invoice reconciliation diagnostic (November 2026, built; result still pending operator run)

Built in direct response to the explicit follow-up requirement: investigate
the $42,031 (post double-counting-fix, currently computed) vs. $40,934
(management-confirmed real collected) gap "using existing production data,
wherever authorized and available," with a safe, read-only fallback
procedure if direct access is unavailable from this environment — which it
is: this environment has no production `DATABASE_URL` and no credential
that opens the live Postgres instance, and creating a full Railway
environment fork to get one was deliberately NOT done (see "Why a fork was
not used" below).

**New, purely read-only (every query a `SELECT`) diagnostic**:
`lib/masterProjectInvoiceReconciliation.js#getMasterProjectInvoiceReconciliation`,
exposed via `GET /api/v1/deals/:id/invoice-reconciliation`
(`routes/masterProjectInvoiceReconciliation.js`, `requireAuth`+`requireAdmin`
— the same admin-only convention as `routes/reminderDiagnostics.js`, never
`canAccessDeal`'s broader rep-level scope, since this surfaces cross-deal
invoice data for the whole customer, not just one deal a rep owns). For
any deal id/legacy ref in a Master Project (root or addendum — same
resolution as the existing `GET /:id/addendums`), it returns, per
cached QuickBooks invoice for that customer (mapped to this project's own
deals, mapped to a DIFFERENT unrelated deal, or not mapped to any CRM deal
at all — every case shown, never pre-filtered):

- `qb_invoice_id` (the QuickBooks transaction id), `qb_doc_number`,
  `invoice_date`, `original_amount`, `paid_amount`, `outstanding_balance`,
  `txn_status`, `cache_voided`/`mapping_voided`, `mapping_method`,
  `associated_project`, `last_synchronized_at`,
  `included_in_collected_calculation` (mirrors
  `lib/qbInvoiceSaleMap.js#getInvoicesForSale`'s exact filter), and
  `amount_included_in_collected`;
- a `duplicate_document_number` flag wherever the same `qb_doc_number`
  appears under more than one distinct `qb_invoice_id` — the strongest
  available signal of a transaction synced twice;
- a summary block: `computed_invoiced_total`/`computed_collected_total`
  (the exact figures the live Master Project aggregation currently
  produces for this project), `customer_total_received_all_cached_invoices`
  (every cached invoice for this customer, mapped or not, excluding only
  genuinely voided cache rows — the same source
  `lib/customerPaymentWaterfall.js#getCustomerTotalReceived` sums),
  `unclaimed_remainder_for_fallback_or_excess`, and counts of
  different-deal/unmapped/voided rows found.

**Why a fork was not used**: the available `fork-create` tool makes a
copy-on-write fork of the ENTIRE production environment — every service,
not only Postgres — and starts their deploys. The forked Postgres volume
would carry a full copy of `integration_credentials` (the same encrypted
QuickBooks/Gmail/Twilio tokens), and the forked `qb-proxy-server`/
`artistic-determination` processes, once running, could make REAL external
calls using those same real credentials (a duplicate reminder/estimate-
follow-up email, a real Twilio SMS, etc.) — exactly the class of
unauthorized side effect this engagement has repeatedly required avoiding.
No tool available forks only a database in isolation. This diagnostic
route was built instead specifically so an authorized administrator can
get the same itemized evidence using ONLY their own existing admin CRM
login (a Bearer JWT from their own already-authenticated browser session)
— never a raw database credential, never anything pasted into chat.

**Operator procedure** (read-only, no production access performed from
this environment): as an admin, call
`GET https://<qb-proxy-server's real backend URL>/api/v1/deals/<Lalani's root or addendum deal id>/invoice-reconciliation`
with `Authorization: Bearer <your own admin JWT>` (the same token the CRM's
own browser session already holds — DevTools → Application → Local
Storage → the Railway access token, or any authenticated `fetch` from the
already-logged-in admin CRM tab's own console). Review the itemized list
for: a voided row that nonetheless appears in the `invoiced`/`collected`
total of $42,031 (would itself be a cache bug, separate from this fix);
any `duplicate_document_number: true` pair (the leading suspect for the
$1,097 gap — two cached rows for what may be the same real QuickBooks
transaction); any row whose `associated_project` reads "A DIFFERENT,
unrelated deal" (would mean this customer has another, unrelated project
whose own invoice is being miscounted into Lalani's pool via the
customer-level waterfall) or "Not mapped to any CRM deal" at all; and
whether `last_synchronized_at` on any suspicious row predates a
QuickBooks-side correction the business already knows happened (sync has
been blocked by the quota exhaustion since before this diagnostic was
built, so any invoice voided/corrected in QuickBooks itself during the
outage would NOT yet be reflected here — this diagnostic only ever shows
what is cached in OUR database, never live QuickBooks state).

**Not run against production from this environment** — no production
credential or environment fork was used, per the explicit restriction
above and the explicit instruction not to request production credentials
through chat. Running this one `GET` call (zero side effects, admin-JWT-
gated, no different from any other page load in the CRM) is the concrete
next operator action to resolve the $1,097 gap with real evidence rather
than further guessing. **No accounting record, invoice, or payment was
modified, voided, or fabricated by building or testing this tool.**

Regression coverage: `test/integration/masterProjectInvoiceReconciliation.int.test.js`
(5 tests, real Postgres — the exact Lalani 6-invoice/$42,031 shape with
full itemized detail; a voided invoice correctly excluded from every
total while still being reported; an invoice mapped to a different,
unrelated deal correctly excluded and distinctly labeled; a genuine
duplicate document number correctly flagged; and a dedicated proof the
route is admin-only and leaves `qb_invoices_cache`/`qb_invoice_sale_map`
byte-for-byte unchanged, confirmed by re-querying both tables before and
after the call).

## Invoice Reconciliation UI — admin-only Financial Summary button (November 2026)

Per explicit follow-up instruction: administrators should not need to extract
a JWT, open browser DevTools, or use an external REST client to use the
read-only invoice reconciliation diagnostic PR #84 added. A small,
admin-only **"Invoice Reconciliation"** button now lives directly in the
Financial Summary hero (`ProfitabilitySummary.jsx`'s header bar, next to the
existing "Combined Project"/"On Track" badges), opening a modal
(`crm-frontend/src/components/financials/InvoiceReconciliationPanel.jsx`)
that calls the SAME, already-deployed `GET /api/v1/deals/:id/invoice-reconciliation`
endpoint through the SAME authenticated `apiCall()` client every other
Financials-tab request already uses (`crm-frontend/src/api/railway/deals.js#getInvoiceReconciliation`)
— no second auth mechanism, no JWT ever handled by this component's own
code, no raw SQL/DB access from the frontend.

- **Admin-only on both sides**: `FinancialsTab.jsx` passes `isAdmin` (its
  existing `role === 'admin'` check) down through `ProfitabilitySummary` —
  the button renders only for an admin. The backend route itself
  independently enforces `requireAuth`+`requireAdmin` regardless of what the
  frontend does; the frontend gate is a courtesy, not the real enforcement.
- **Strictly on-demand**: the endpoint is called only when the button is
  clicked, never on page load alongside the rest of the Financials tab — a
  diagnostic for an exceptional investigation, not a figure every visit
  needs to fetch. Closing and reopening within the same page visit does not
  re-fetch (the data stays in memory until the next explicit click).
- **Displays**: invoice number, QB transaction id, invoice date (via
  `fmtBusinessDate` — `txn_date` is a DATE column, per this document's own
  DATE-vs-timestamp rule above), original/paid/outstanding amounts, cached
  status, associated project (this project's own, a different unrelated
  deal, or unmapped), last synchronized timestamp (via `fmtDate` —
  `last_synced_at` is a real `TIMESTAMPTZ`), whether/how much is counted in
  Collected, and per-row warning badges (duplicate document number, voided
  in the cache, voided in the mapping, unmapped, wrong project). The summary
  section states the exact computed totals and is explicitly labeled
  "cached data from this CRM's own database... not a live QuickBooks lookup
  made just now," so cached vs. live is never ambiguous.
- **Zero new backend code, zero new QuickBooks calls**: this is purely a UI
  layer on PR #84's existing, already-tested, purely-read-only endpoint — no
  backend route, module, or query was added, changed, or duplicated for this
  pass.
- Regression coverage: `crm-frontend/src/components/financials/InvoiceReconciliationPanel.test.jsx`
  (on-demand-only fetch, the full itemized render including warning badges,
  the specific-backend-error-message display, the no-QB-customer empty
  state, and the no-refetch-on-reopen behavior). Full frontend vitest suite
  re-run clean (531 pass) and `npm run build:exit` re-run clean after this
  change.

**Operator navigation** (once this deploys): open Lalani's Master Project in
the CRM (either the root deal or the addendum — either opens the same
combined Financial Summary), scroll to the Financials tab's "Financial
Summary" card at the top, and click the gold-bordered "Invoice
Reconciliation" button in that card's dark header bar (visible to admin
accounts only). The modal that opens shows the exact itemized breakdown
behind the $42,031.00 figure, with duplicate/voided/wrong-project/unmapped
rows flagged for review — no browser console, no token, no external tool
needed.

## CRM stabilization closure: notification-storm fix, Railway-verified production state, and a critical estimate-followup finding (November 2026)

Direct follow-up to the "CRM Final Reconciliation" acceptance review — this
pass had read-only Railway API access (an operator-connected Railway MCP
connector) for the first time in this engagement, used strictly within the
stated boundaries: no credential/JWT request, no production fork, no
production data/config/accounting change, and `list-variables`' own
`valuesRedacted: true` behavior (confirmed, not assumed) means every
finding below is from variable NAMES (presence/absence) and from
structured application LOG LINES already emitted by the running services —
never a secret value.

### 1. Repeated hourly QuickBooks quota-exhaustion alerts — root-caused and fixed, confirmed against LIVE, CURRENT production logs

**Confirmed root cause**: `productionWatchdog.js#handleFailure`'s alert
decision was `isNew || isCrashLoop || (incident.failure_count % 5 === 0)`
— a COUNT, not a clock. At this watchdog's real tick cadence (confirmed
live: `artistic-determination`'s cron fires roughly every 15 minutes), 5
ticks is only ~75 minutes, repeating for as long as the incident stays
open — which, for a quota exhaustion incident that can last days, means
"every 5th failure" is effectively "every ~1-1.5 hours, indefinitely."

**Confirmed LIVE against real production logs (not simulated)**: pulling
`artistic-determination`'s own deploy logs for a 9-hour window ending at
the moment of this investigation (2026-11-26, 08:15–17:02) found exactly
13 `[monitor-alerts] ALERT NOT DELIVERED to Slack` lines (the unconditional
companion log line inside `dispatchMonitoringAlert`, proving the staff
email-send path was actually invoked 13 times) — at 08:15, 08:47, 09:30,
10:16, 11:01, 11:47, 12:32, 13:15, 14:00, 14:46, 15:32, 16:30, 17:02,
averaging one alert every ~40 minutes, for the SAME, unchanged
`quickbooks-integration` / `quota_exhausted` incident the entire time
(confirmed via the watchdog's own paired `[reminderWorker] watchdog:`
scan lines showing the identical error text on every tick: "QuickBooks API
monthly call quota exhausted (Block All CorePlus for a Builder App)"). This
is the exact reported symptom, reproduced live, not hypothesized.

**Fix** (`lib/monitoring/crashLoopDetector.js#shouldAlert`, new — see its
own header for the full policy): replaces the count with a durable,
24-hour wall-clock cooldown for a persistent, UNCHANGED incident, while
preserving immediate alerting for (a) a brand-new incident, (b) a
crash-loop transition, and (c) a GENUINELY DIFFERENT failure for the same
still-open incident — detected via a new `last_alerted_error_type` column
(`db/migrations/2026-81-monitoring-incident-alert-cooldown.sql`) compared
against a new, STABLE `failureReason` field
(`lib/monitoring/healthProbes.js#checkQbHealth`: `quota_exhausted` /
`rate_limited_sustained` / `reconnect_required` / `not_connected`) —
deliberately never the raw, changing `error` message text, which embeds
`breakerState.opens_count` and would otherwise make an UNCHANGED incident
look "different" on every single tick, defeating the cooldown entirely
(exactly the "changing timestamps/counters incorrectly affecting incident
identity" failure mode the review was asked to rule out).

**A second, independent copy of the exact same stale count-based rule**
was found and fixed in `routes/cronJobs.js`'s `/diagnose-watchdog` route
(an admin diagnostic endpoint, built during an earlier P0 investigation) —
both call sites now delegate to the one shared `crashLoop.shouldAlert()`,
closing the drift risk of two independently-maintained copies of this
policy (the same class of bug this codebase already paid for once with
`QB_ENVIRONMENT`/`QB_SANDBOX` — see `lib/qbEnvironment.js`'s own header).

**A related, lower-severity bug found and fixed in the same pass**:
`lib/monitoring/alertDispatcher.js`'s email idempotency key included
`payload.FAILURE_TIME` — `new Date().toISOString()`, freshly computed on
every single call — making `emailService.send()`'s own send-once
idempotency protection a complete no-op for this call site (every
"identical" alert would always look new). Fixed to key on
`${SERVICE_ID}:${INCIDENT_ID}:${alertSeq}` (`alertSeq` = the incident's
own `alert_count + 1`, a stable, incident-scoped sequence number), passed
through from every call site.

**Never touched, per explicit instruction**: the circuit breaker itself,
QuickBooks API call volume, the `quota_exhausted` incident's own open/
closed state, and the existing crash-loop threshold (3 failures within 10
minutes) and every-other-service's alert level — a regression test proves
every non-QB service's alert behavior is byte-for-byte unaffected.

**Secondary observation, NOT fixed in this pass (flagged for a deliberate
future decision, not acted on without explicit instruction)**: the live
watchdog scan data shows the QB incident occasionally flips briefly
healthy (e.g. 15:16, 16:46 in the window above) before reopening minutes
later — most likely the circuit breaker's own half-open trial window
being read as "not cooling down" by `checkQbHealth` for a moment, not a
genuine recovery (`qbRecoveryVerification`'s own "both sync cursors must
independently catch up" gate already correctly prevents this from ever
sending a false "recovered" email — confirmed unaffected). Each such flip,
however, opens a brand-new `monitoring_incidents` row (`isNew: true`),
which — correctly, by design — always alerts immediately; in a long
flapping sequence this could still produce more than one alert per 24h
for what is really one ongoing incident. This happened only twice in the
observed 9-hour window, is a distinct, lower-confidence mechanism from the
confirmed count-based bug above, and was not touched here — revisit if the
24h-cooldown fix alone does not fully resolve the reported noise once
deployed.

Regression coverage: `test/crashLoopDetectorAlertCooldown.test.js` (11
pure unit tests — the full decision matrix, including the exact
"failure_count===5 must not re-alert" reproduction and a dedicated test
proving a climbing `opens_count` embedded elsewhere never defeats the
cooldown); `test/integration/monitoringIncidentAlertCooldown.int.test.js`
(2 real-Postgres tests — the full persistent/duplicate/24h-reminder/
different-failure/verified-recovery/recurrence lifecycle end to end, and
crash-loop transitions interrupting the cooldown); the 4 pre-existing
watchdog test files updated to stub the new shared `shouldAlert` export.
Full backend unit suite re-run clean (1784 pass, 0 fail, 1 pre-existing
unrelated todo) and the full real-Postgres integration suite re-run clean
(0 failures) with every change in this section applied.

### 2. Production automation-flag presence — verified via Railway variable names + live structured logs, not assumed from code defaults alone

Per the explicit requirement to distinguish code defaults from production
configuration from effective runtime behavior from actual execution
evidence — `list-variables` (names only, confirmed `valuesRedacted: true`
for this connector) plus live structured log lines from both `qb-proxy-
server` and `artistic-determination`:

| Flag | Variable present in Railway? | Live effective state (log evidence) |
|---|---|---|
| `REMINDER_DRY_RUN` | present (artistic-determination) | **Effectively `false` (real sending)** — every `[reminderWorker] done:` line shows `"dryRun":false` for appointment/phone/task reminders. Matches CLAUDE.md's existing claim. |
| `EMAIL_BOOKING_CONFIRMATION_ENABLED` | present (qb-proxy-server) | Not directly observed (no new booking occurred in the log window) — presence alone means an operator deliberately set it; cannot confirm the literal value without a real booking or a direct admin read |
| `EMAIL_EXTENDED_REMINDERS_ENABLED` | present (both services) | Not directly observed this window (no appointment matched the 48h/24h windows) |
| `SMS_AUTOMATED_REMINDERS_ENABLED` | present (both services) | Not directly observed this window (`sms_sent:0` — but zero eligible appointments existed either way, so this is inconclusive, not a negative) |
| `SMS_SENT_NOTIFICATIONS_ENABLED` | present (qb-proxy-server) | Not observed (no outbound SMS occurred this window) |
| `SMS_DELIVERY_FAILURE_NOTIFICATIONS_ENABLED` | present (qb-proxy-server) | Not observed |
| `SMS_REPLY_NOTIFICATIONS_ENABLED` | present (qb-proxy-server) | Not observed (no inbound SMS this window) |
| `ESTIMATE_FOLLOWUP_DRY_RUN` | **present** (artistic-determination) | **Effectively `false` — CONFIRMED, see item 3 below. This directly contradicts this document's own repeated prior claim that this variable is "unset anywhere in this codebase/environment."** |
| `ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED` | **present** (artistic-determination) | **Effectively `true` — CONFIRMED** (`"replyMonitoringHealthy":true,"replyMonitoringReason":"ok"` on every tick, and `replyPoll` is actively calling Gmail's `history.list`, `historyId` advancing tick to tick). Also directly contradicts this document's prior "neither flag is set anywhere in this environment" claim. |
| `ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED` | **present** (artistic-determination) | Not independently confirmed from logs (no inbound reply occurred this window) |
| `SOLD_WELCOME_EMAIL_ENABLED` | **present** (qb-proxy-server) | Not observed this window (no lead entered Sold status) — but presence strongly suggests the prior session's task-completion record ("Enable automatic Sold trigger for future sales") is the ACCURATE account, and this document's own "unset... fully inert" claim is the stale one — see item 4 below |
| `QB_PROACTIVE_HEALTH_CHECK_ENABLED` | **absent** from both services | Confirmed OFF, matching this document's existing claim |

A variable being present in Railway proves an operator deliberately set
it to *something* — it does not by itself prove the value is `'true'`
(Railway's own API never returns the value to this connector type, by
design, the same boundary that protects every real secret). Where live
logs independently confirm the EFFECTIVE state (rows marked CONFIRMED
above), that is real, direct evidence, not inference from presence alone.

### 3. CRITICAL FINDING: the estimate-followup automation pipeline is NOT in its documented safe-default state

Live `artistic-determination` logs show, on every single recent tick:
```
"estimateFollowup":{"ok":true,"dryRun":false,...,"replyMonitoringHealthy":true,"replyMonitoringReason":"ok",...}
"replyPoll":{"ok":true,"messagesSeen":2,"matched":0,"ambiguous":0,"ignored":2,"historyId":"...",...}
```
This means, as of this writing: `ESTIMATE_FOLLOWUP_DRY_RUN` is effectively
`'false'` (real sending enabled) AND `ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED`
is effectively `'true'` AND the fail-closed reply-monitoring gate reports
genuinely healthy. **This directly contradicts every prior claim in this
document that this feature remains inert ("fully inert... until an
operator explicitly sets..." / "Neither flag is set anywhere in this
environment")** — those claims were accurate when written, during the
one approved, allowlist-scoped controlled live-send test earlier in this
engagement, but this document was never updated after that test concluded
and (per this session's own prior task record) the dry-run flag was
believed restored to safe. **The live Railway state does not match that
belief.**

**Why this has not yet produced an unauthorized customer send**: every
observed tick shows `"total":0` for `estimateFollowup` and `"scanned":0`
for `autoEnrollment`/`postAppointmentSync` — there are currently zero
active or newly-eligible sequences for the pipeline to act on. This is
most plausibly because the upstream data source (QuickBooks estimate
sync) has been externally blocked by the ongoing monthly-quota-exhaustion
incident for an extended period, so no new estimate has had the chance to
accumulate `EmailStatus=EmailSent` evidence and auto-enroll. **This is not
a safety control — it is incidental.** The moment QuickBooks' quota
resets (expected ~December 1) and estimate sync resumes, any
Handoff-origin estimate that already carries (or newly acquires)
`EmailSent` evidence could auto-enroll and, with `ESTIMATE_FOLLOWUP_DRY_RUN`
apparently `false`, begin sending real, automated customer emails —
**without any further operator action** — the instant that happens.

**This was not changed, disabled, or otherwise touched from this
environment** — per the explicit instruction not to change production
activation settings until effective behavior and consequences are
understood, and because reversing it unilaterally is itself a production
configuration change requiring the same sign-off. **This is reported as
the single highest-priority open item for explicit operator decision
before December 1**: either confirm this is the deliberately-intended,
approved live state (in which case this document should be updated to
reflect it, and the controlled-test allowlist variable's absence from the
`artistic-determination` variable list should be double-checked, since an
allowlist-less live-send gate now protects nothing) or restore
`ESTIMATE_FOLLOWUP_DRY_RUN` to `'true'` (or unset it) before QuickBooks
sync resumes.

### 4. Sold welcome email — contradiction narrowed, not fully resolved

`SOLD_WELCOME_EMAIL_ENABLED` is confirmed present as a configured variable
on `qb-proxy-server` (the service that actually runs the Sold-status-entry
trigger, via `routes/leads.js`). No lead entered Sold status during the
observed log window, so the literal boolean value could not be confirmed
from logs. Combined with this engagement's own prior task record ("Enable
automatic Sold trigger for future sales... completed"), the presence of
this variable makes it considerably more likely the trigger IS live than
this document's prior "unset... fully inert" claim — but this remains an
operator-confirmable fact, not yet independently proven here. **Jacqueline's
already-sent welcome email was NOT resent and no test Sold transition was
triggered to check this**, per explicit instruction.

### 5. Integration configuration presence — confirmed, health not independently re-verified

`TWILIO_WEBHOOK_BASE_URL`, `QB_WEBHOOK_VERIFIER_TOKEN`, and
`GOOGLE_CONTACTS_SUB` are all confirmed PRESENT as configured variables on
`qb-proxy-server` — satisfying the specific "operator must confirm this is
set" callouts this document has carried since the SMS webhook, QB webhook
fail-closed, and Google Contacts 403 incidents respectively. Their exact
values were never read or reported (Railway never returns them to this
connector). Live SMS/QB-webhook/Google-Contacts health (zero rejections,
successful deliveries) was NOT independently re-verified against
`sms_webhook_rejections`/`google_contacts_outbox` — that needs either a
production database read (not available from this environment, and not
requested, per instruction) or the CRM's own System Health page, read by
an admin.

### 6. Backups, disaster recovery, and historical audit scripts — still not run, same constraint as before

No Railway tool available in this session exposes the Postgres service's
Backups/PITR configuration, and no tool safely executes a one-off script
against the production database without either a raw credential (never
requested) or a full environment fork (carries live `integration_credentials`
and running workers — explicitly ruled out again in this pass, per the
same reasoning as the original Lalani invoice-reconciliation investigation).
The historical audit scripts (`remediateTerminalLostLeadAppointments.js`,
`backfillAppointmentScheduledStatusCasing.js`,
`auditCalendarIncidentHistory.js`, `auditUnsyncedActiveAppointments.js`,
`auditTravelArtifacts.js`, `reconcileGoogleContacts.js`,
`auditQbEstimateEmailStatus.js`) remain built, report-only-by-default, and
**not run against production from any environment this engagement has had
access to**. Running them (report-only first) is an operator action; the
one new thing this pass adds is confirmation that `GOOGLE_CONTACTS_SUB` is
at least configured, which is a prerequisite for `reconcileGoogleContacts.js`'s
own health-check path to mean anything once it IS run.

### 7. An unrelated, unexplained finding: a staged, uncommitted environment patch

`environment-status` reports one pending, staged `EnvironmentPatch`
(workflow `commitChanges/...`) that has been sitting in "staged" status
since **2026-11-20** — six days before this investigation — with no
visible diff from the tools available in this session. This was not
created by this engagement and its contents are unknown from here. **Not
touched or committed** — flagged only because an abandoned staged change
is itself a piece of "unresolved production state" worth a human look in
the Railway dashboard before this phase is called closed.

Regression coverage for this section's code change is listed under item 1
above; items 2–7 are findings/verifications, not code changes, and
introduce no regression risk by construction.

## CRM stabilization closure, round 2: the alert storm was only HALF fixed — a second, distinct mechanism found and fixed; fresh flag verification; outstanding blockers restated (November 27, 2026)

Direct follow-up to the round above, within 24 hours of that fix deploying.
Pulled fresh `artistic-determination` production logs (2026-11-26 17:00Z
through 2026-11-27 03:49Z, ~11 hours, 501 real log lines) specifically to
check whether the 24h-cooldown fix actually reduced the real-world alert
frequency — it had not.

### 1. THE ALERT STORM CONTINUED after the 24h-cooldown fix — a second, independent root cause, confirmed live and fixed

**Live evidence**: 11 `[monitor-alerts]` dispatches fired in this single
~11-hour window (19:18, 20:00, 21:30, 22:16, 23:00, 23:47, 00:31, 01:17,
02:02, 02:45, 03:32) — essentially one every 40-45 minutes, the SAME
frequency the original incident report described, despite PR #86's fix
being live and correctly deployed the entire time. Cross-referencing every
`[reminderWorker] watchdog:` line in the same window showed the
`quickbooks-integration` healthy/unhealthy reading flapping back and forth
on almost every single tick (false `healthy` at 19:01, 19:46, 21:16, 22:00,
22:45, 23:30, 00:17, 01:01, 01:45, 02:32, 03:15 — then unhealthy again
minutes later each time) — NOT a genuine recovery: `opens_count` never
stopped climbing and the quota-exhaustion condition never actually
cleared.

**Root cause, confirmed by direct code read of `lib/qbRateLimitBreaker.js`**:
`lib/monitoring/healthProbes.js#checkQbHealth` gated its `breakerSustainedOpen`
signal on `breaker.isCoolingDown(state)`, which returns true only while
`state.state === 'open' AND state.cooldown_until` is still in the future.
The breaker's own `cooldown_until` timer can elapse well before anything
actually attempts (and fails) the next real trial — `checkAndMaybeAllow()`
only transitions `state` away from `'open'` when an ACTUAL QuickBooks data
call comes in and wins the one half-open slot, and the only things that
make such calls are the QB sync crons (15-min estimate-sync, ~60-min
inbound-reconciliation). With a 30-minute cooldown (per the Phase 5 fix)
and a 15-17 minute watchdog tick cadence, there is a real window — up to
the full cron interval — where the timer has elapsed but `state` is still
literally `'open'` with zero evidence anything has succeeded.
`checkQbHealth` was reading that elapsed-timer moment as "recovered,"
resolving the open `monitoring_incidents` row; the breaker reopening
minutes later (the same, unchanged condition) then created a BRAND NEW
incident (`isNew: true`), which — correctly, by the PR #86 design — always
alerts immediately, regardless of the 24h cooldown. This is exactly the
"secondary observation, NOT fixed in [the prior] pass" the prior round's
own write-up had already flagged as a real possibility but left unfixed;
this round confirms it as the DOMINANT, not secondary, cause of the
continuing noise.

**Fix** (`lib/monitoring/healthProbes.js#checkQbHealth`): replaced
`breaker.isCoolingDown(breakerState)` with `breakerState.state !== 'closed'`
in the `breakerSustainedOpen` computation. `recordSuccess()` is the ONLY
function that ever sets `state: 'closed'` — reached only after a QuickBooks
call has genuinely succeeded. An elapsed-cooldown-but-untried `'open'`
state, and an in-flight, unconfirmed `'half_open'` trial, now both
correctly stay unhealthy — only a verified success flips this signal. This
touches ONLY this watchdog health signal; it does not change
`lib/qbRecoveryVerification.js`'s own, separately-gated "verified recovery"
EMAIL, which already independently requires both QB sync cursors
(`quickbooks_estimates`/`quickbooks_inbound_reconcile`) to show a real
successful run before notifying — per the explicit instruction never to
report recovery on a closed breaker alone, that stronger gate is untouched
and still the one thing that decides whether a "QuickBooks recovered"
email is ever sent.

**Not yet observed live post-fix** (this fix was written and tested in
this same pass, immediately before this document was updated — it has not
yet been deployed, so the next several hours of real `[reminderWorker]
watchdog:`/`[monitor-alerts]` log lines after deployment are the actual
confirmation that the flapping, and the resulting alert frequency, have
genuinely dropped). Regression coverage:
`test/monitoringHealthProbes.test.js` (+3 tests — the exact
cooldown-elapsed-but-state-still-open shape reproduced and proven fixed;
an in-flight half-open trial also correctly stays unhealthy; a genuinely
closed breaker stays healthy regardless of a stale historical
`opens_count`). Full existing backend unit suite re-run clean (1787 pass,
0 fail, 1 pre-existing unrelated todo) with this change applied — no other
test (including every `productionWatchdog*.test.js` file and
`test/qbRateLimitBreaker.test.js`) regressed, since none of them exercise
the specific "cooldown elapsed, state still open" shape this fix changes.

### 2. CRITICAL, UNRESOLVED, carried forward unchanged from the prior round: the estimate-followup pipeline's live DRY_RUN/reply-detection state

Re-pulled and re-checked the same `[reminderWorker] done:` →
`estimateFollowup` field on every tick in this fresh 11-hour window: every
single one reads `"dryRun":false`, `"replyMonitoringHealthy":true`,
`"replyMonitoringReason":"ok"`, `"liveSendAllowlistActive":false` — and
every single one also reads `"total":0,"sent":0,"wouldSend":0"` (likewise
`"autoEnrollment":{"scanned":0,"enrolled":0}` and
`"postAppointmentSync":{"scannedAppointments":0}`). **This is the exact
same, unresolved, CRITICAL finding from the prior round, now confirmed
over a second, independent ~11-hour window**: `ESTIMATE_FOLLOWUP_DRY_RUN`
is effectively `'false'` (real sending enabled) and
`ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED` is effectively `'true'` in
production RIGHT NOW, with `liveSendAllowlistActive: false` — meaning
`ESTIMATE_FOLLOWUP_LIVE_SEND_ALLOWLIST` is no longer set either, so there
is currently NO allowlist narrowing which sequence, if any, could send.
The only reason zero real customer sends have occurred is that zero
sequences currently exist to act on (`total: 0` every tick) — which traces
to QuickBooks estimate sync having been unable to run at all during this
window (the quota-exhaustion incident, confirmed still open throughout).
**This has NOT been changed from this environment, per "do not enable or
change customer-facing automations without explicit approval."** This
remains the single highest-priority open item for an explicit operator
decision before December 1: either confirm this live state is deliberate
and approved (and update this document to say so, since every prior
written claim that this feature is "fully inert" is stale and contradicted
by two independent live-log checks now), or explicitly restore
`ESTIMATE_FOLLOWUP_DRY_RUN` to `'true'`/unset before QuickBooks sync has
any chance to resume and a real Handoff-origin estimate's `EmailStatus`
evidence could cause a real auto-enrollment and a real send with nothing
narrowing it.

### 3. Fresh flag-verification table (second independent window, 2026-11-26 17:00Z–2026-11-27 03:49Z)

| Flag | Live effective state this window | Confidence |
|---|---|---|
| `REMINDER_DRY_RUN` | `false` (real sending) — every tick shows `"dryRun":false` for appointment/phone/task | Confirmed, both windows |
| `ESTIMATE_FOLLOWUP_DRY_RUN` | **`false`** (real sending enabled) | **Confirmed, both windows — see item 2** |
| `ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED` | **`true`**, and healthy (`replyMonitoringReason: "ok"` every tick, `historyId` advancing, `messagesSeen` 0-2 per tick) | **Confirmed, both windows** |
| `ESTIMATE_FOLLOWUP_LIVE_SEND_ALLOWLIST` | **unset** (`liveSendAllowlistActive: false` every tick) | Confirmed this window (new data point) |
| `ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED` | Not independently observable (zero inbound replies matched this window — `matched: 0` every tick) | Still unconfirmed |
| `EMAIL_BOOKING_CONFIRMATION_ENABLED` / `EMAIL_EXTENDED_REMINDERS_ENABLED` | Not observable (zero new bookings in window, `scanned: 321` with `eligible: 0` every tick — appointment reminder windows unchanged) | Still unconfirmed |
| `SMS_AUTOMATED_REMINDERS_ENABLED` / `SMS_SENT_NOTIFICATIONS_ENABLED` / `SMS_DELIVERY_FAILURE_NOTIFICATIONS_ENABLED` / `SMS_REPLY_NOTIFICATIONS_ENABLED` | Not observable (`sms_sent: 0`/no SMS activity this window — inconclusive, not a negative) | Still unconfirmed |
| `SOLD_WELCOME_EMAIL_ENABLED` | Not observable (no lead entered Sold status this window) | Still unconfirmed — presence-only evidence from the prior round stands |
| `QB_PROACTIVE_HEALTH_CHECK_ENABLED` | Confirmed absent from both services (prior round) — unaffected by this window | Confirmed off |

**Appointment/phone reminders are confirmed completely unaffected by
anything in this round** — `scanned: 321` consistently, `eligible: 0`
consistently (no appointment happened to fall in a reminder window during
this specific 11-hour slice), `sms_skipped`/`sms_sent: 0` throughout. Sold
welcome emails were not touched, tested, or triggered.

### 4. Pending Railway environment change — RESOLVED (lower-risk than it looked): confirmed empty, two independent ways

`environment-status` still lists the same staged `EnvironmentPatch`
(`patch:bb461939-81b5-4ed9-92f6-70418dfbc57c`, workflow
`commitChanges/9331271c-69d4-4d1e-8e7c-d9b2d8bf54ed/bb461939-...`),
`status: "staged"`, `startedAt: "2026-11-20T04:56:34.838Z"` — now **7 days
old**. This round tried two tools specifically designed to show what a
staged patch would actually change, neither tried before:
`get-staged-changes` (purpose-built to show "the changes staged in a
Railway environment that accept-deploy would commit") returned
`"staged": null, "resources": [], "sharedVariables": [], "destructive":
false` for this exact environment; `describe-environment` independently
corroborated this — every one of the 5 services AND the one volume report
`"stagedChangeCount": 0`. **Both tools agree the pending patch carries zero
actual resource or variable changes** — it is not a hidden configuration
change waiting to apply; it is an empty, orphaned workflow record.
`destructive: false` on top of an empty diff means there is nothing this
patch could do if it were ever applied, and nothing it is currently
suppressing or masking either. This downgrades the item from "unknown risk,
needs a human to inspect" to "confirmed inert — cosmetic cleanup only."
**Still not resolved**: why Railway's own workflow tracking has left this
in "staged" status for 7 days without auto-expiring or auto-clearing it,
and whether `accept-deploy`/discard would be the right action to finally
clear the stale record — that remains a Railway-dashboard-level cleanup
item, not a production-risk item, and this environment will not call
`accept-deploy` (a destructive-adjacent action) without explicit operator
instruction even though the diff itself is confirmed empty.

### 5. Postgres backup/PITR — re-confirmed still unresolved, same single warning

Re-checked `environment-status` for the Postgres service: still
`issues: {warningCount: 1, criticalCount: 0}`, unchanged from every prior
check in this engagement. This round additionally tried
`describe-service`/`get-service-config` against the Postgres service
specifically (not tried in this exact form before): the full live config
(image `ghcr.io/railwayapp-templates/postgres-ssl:18`, build/deploy
settings, the one `postgres-volume` mount at `/var/lib/postgresql/data`,
5000MB, region `sfo`) and the full variable-NAME list (`DATABASE_URL`,
`PGDATA`, `PGDATABASE`, `PGHOST`, `PGPASSWORD`, `PGPORT`, `PGUSER`,
`POSTGRES_DB`, `POSTGRES_PASSWORD`, `POSTGRES_USER`,
`RAILWAY_DEPLOYMENT_DRAINING_SECONDS`, `SSL_CERT_DAYS`) contain **no
backup/PITR-related field of any kind** — confirming this is not merely a
tool this session forgot to try; Railway's backup/PITR configuration is
genuinely not exposed through the service-config surface at all, only
through the dashboard's own Backups tab or the authenticated `railway`
CLI. `get-service-metrics` (24h window) rules out one plausible
explanation for the warning: disk usage is `0.33GB` of the 5000MB volume
(current/average/max all ~0.33GB, 1441 samples) and memory is `0.13GB` of
an `8GB` limit — nowhere near any capacity threshold, so the one reported
warning is very unlikely to be a disk/memory-capacity alert. This narrows,
but does not resolve, what the warning actually says. **Still requires direct Railway dashboard or authenticated `railway`
CLI access** (Postgres service → Backups tab, or `railway postgres backups
list`/`railway postgres pitr`) to confirm whether automated backups/PITR
are enabled, their retention, the last successful backup, and what the one
reported warning actually says. No restore was attempted; no backup
setting was changed.

### 6. Lalani $1,097 invoice-reconciliation — tool and UI confirmed built and deployed; investigation itself still not confirmed run

PR #84 (`GET /api/v1/deals/:id/invoice-reconciliation`, admin-only,
purely read-only) and PR #85 (the "Invoice Reconciliation" button in the
Financial Summary header, admin-only) are both confirmed merged and live
(per `git log origin/main`). This environment has no admin CRM login and
cannot call the endpoint or click the button itself. **Whether an
administrator has actually opened Lalani's Master Project and clicked
"Invoice Reconciliation" yet is unconfirmed from this environment** — the
$1,097 discrepancy between the computed $42,031.00 and management's
confirmed $40,934.00 remains open pending that itemized review (duplicate
document number, wrong-project mapping, or a voided-but-still-counted row
are the three things to look for, per the tool's own design).

### 7. Automatic QuickBooks recovery readiness before December 1 — current, accurate picture

The circuit breaker has NOT genuinely closed at any point observed across
either verification window — every apparent "healthy" reading in the
watchdog logs before this round's fix was the timer-artifact flapping bug
in item 1 above, not a real recovery; `opens_count` continued climbing
throughout. `lib/qbRecoveryVerification.js`'s own stronger gate (requiring
both sync cursors to show success) has therefore never had a chance to
fire a premature "recovered" email — confirmed correct by design, and now
further protected by item 1's fix removing the false-healthy reads that
could have started its deferred-verification timer prematurely. Readiness
for December 1 rests entirely on Intuit's own calendar-month quota reset;
nothing in this codebase can accelerate or confirm that from here. The
concrete operator action once the real reset happens: watch for
`circuit_breaker.state` to genuinely transition to `closed` in System
Health or the watchdog logs, then confirm the SEPARATE "verified recovery"
email actually arrives only after both sync cursors show a fresh
successful run — never merely because the breaker closed.

## QuickBooks API consumption root-cause investigation + permanent fix (November 2026 reliability audit, Phase 9)

Investigated against OFFICIAL Intuit Developer Portal usage data (not
internal estimates): 500,766 CorePlus calls over 30 days — query/Invoice
201,180 (40.17%), query/Payment 201,175 (40.17%), Customer 98,285 (19.63%),
all other entities combined ~0.04%. This confirms, reconciles, and
supersedes Phase 8's own "~440,000/month" projection (that projection
assumed the customer-metadata cache alone would be the dominant fix; the
official breakdown shows the per-customer Invoice/Payment reconciliation
loop itself — not Customer-metadata enrichment — is by far the largest
single cost, 80.3% of all calls).

**Root cause, confirmed (not estimated) — `lib/qbInboundSync.js#syncAllMappedCustomers`'s
per-customer, non-incremental full-refetch loop.** At the real mapped-
customer count observed live in production (104), this loop issues
`SELECT * FROM Invoice WHERE CustomerRef = 'X'` and
`SELECT * FROM Payment WHERE CustomerRef = 'X'` — 2 calls per customer, with
**zero timestamp filtering of any kind** — on EVERY tick of its cron,
re-fetching every invoice/payment for every customer whether or not
anything actually changed. At the (Phase 7-widened) 60-minute interval this
alone projects to 104 × 2 × 24 ticks/day × 30 days ≈ 150,000/month; the
official data additionally confirms **query/Invoice and query/Payment are
almost exactly equal counts (201,180 vs. 201,175, a 5-call difference)
precisely because this loop always issues exactly one of each per customer,
every tick, unconditionally** — the two entity types are coupled 1:1 by
the loop's own structure, not by coincidence. The actual monthly total this
loop produced in practice (402,355, well above the Phase 7 projection)
indicates either a shorter effective interval was in effect for part of
the 30-day window, additional per-customer pagination (a customer with
>100 invoices/payments issues further STARTPOSITION pages), or webhook-
triggered/manual syncs added further volume on top of the scheduled cron —
all three are real, already-identified contributors, not a new unknown.

**Customer (98,285, 19.63%) — reconciled against Phase 8's own fix, already
addressed, no further action needed.** Phase 8's `lib/qbCustomerCache.js`
(24h TTL, wired into `server.js#fetchQbCustomer` and
`lib/qbSyncTrigger.js`'s webhook loop) already eliminates the redundant
per-tick re-fetch of customer display-name/email/phone for ESTIMATE
matching. The 98,285 figure reflects calls made BEFORE that cache was live
in this exact 30-day window (the cache shipped during this same reliability
engagement) — confirmed via code audit that zero current code path
re-fetches Customer data outside the cache's TTL for this purpose. No
further Customer-call reduction was pursued in this pass.

**Every other consumer re-audited and confirmed NOT a meaningful
contributor** (full table and per-call-site documentation in the PR):
the QB Estimate Sync cron (`server.js#runQbEstimateSyncInner`, still
unconditional every 15 minutes) contributes only ~103 calls/month for
Estimate + query/estimate combined per Intuit's own data — already
incremental (`WHERE MetaData.LastUpdatedTime > ...`) and breaker-protected,
not prioritized for a fix in this pass; `lib/qbSyncTrigger.js` (webhook-
triggered estimate sync) is already incremental, debounced, and customer-
cached; every legacy `server.js` proxy route (manual Customer/Invoice
search) is low-volume, on-demand, admin-triggered.

**Permanent fix — QuickBooks Change Data Capture (CDC), not a frequency
change.** `lib/qbInboundSync.js#syncInvoicesPaymentsIncremental` (new)
replaces the per-customer loop's SHAPE: one company-wide
`GET /cdc?entities=Invoice,Payment&changedSince=<cursor>` call covers
EVERY mapped customer's changes in 1-2 real requests, instead of 2 requests
PER customer — a ~35-100x reduction at this installation's customer count,
confirmed via Intuit's own documented CDC endpoint (30-day lookback cap,
explicit `status: 'Deleted'` reporting for removed entities — closing the
one correctness gap a naive `WHERE LastUpdatedTime > cursor` filter would
have, since a hard delete never bumps a now-nonexistent record's own
timestamp). Every real Invoice/Payment this call returns is upserted
through the EXACT SAME `upsertInvoiceCacheFromQb` /
`upsertPaymentWithAllocations` / `autoMapInvoiceToSale` functions the old
loop already used — reused verbatim, never re-implemented, so financial
accuracy/reconciliation is unchanged, not traded for efficiency. A fresh
install (no cursor yet) or a cursor older than CDC's 30-day cap (29-day
safety margin kept) self-heals by falling back to the ORIGINAL
`syncAllMappedCustomers` to re-establish a baseline, then starts the CDC
cursor from "now" — no operator action needed. Idempotent by construction
(every write is `ON CONFLICT DO UPDATE`/`DO NOTHING`), proven under a
real re-run of an identical CDC payload producing zero duplicate rows in
any cache/mapping/allocation table (see Regression coverage below).

**The original full per-customer reconciliation is explicitly NOT removed**
— per the explicit instruction not to blindly replace it without
guaranteeing missed-event recovery and data completeness,
`syncAllMappedCustomers` is completely unchanged and still runs, now as a
once-daily safety net (`QB_FULL_RECONCILE_INTERVAL_HOURS`, default 24,
`server.js`'s new `qb-full-reconcile-cron`, writing its own
`quickbooks_full_reconcile` cursor, separate from the frequent path's
`quickbooks_inbound_reconcile`) — catching anything CDC's narrower scope
could theoretically miss. `QB_INBOUND_RECONCILE_INTERVAL_MINUTES` (which
Phase 7 widened to 60 minutes specifically because of the old loop's
expensive per-customer shape) is lowered BACK to its original 15-minute
default — that mitigation's entire rationale no longer applies once the
path it governs is the cheap CDC call, and a shorter interval improves
financial-data freshness with no meaningful added cost.

**Projected new volume**: incremental CDC (1-2 calls × 96 ticks/day × 30
days ≈ 60-120/month) + once-daily full reconciliation (104 × 2 × 30 ≈
6,240/month, an irreducible safety-net cost) + Estimate sync (~103/month,
unchanged) + Customer cache overhead (negligible, already fixed in Phase
8) ≈ **under 7,000 calls/month — well under the user's proposed 100,000/
month target**, a reduction of roughly 98% from the official 402,355/month
this exact pair of entities previously consumed. This is a code-level
projection based on the real mapped-customer count and call shapes
involved, not yet confirmed against a live 24h/72h/7-day production
measurement (see "Production acceptance," below) — **do not treat this
number as resolved until that live measurement confirms it.**

**Monitoring extension (item 3 of the request)**: `qb_api_usage_by_entity_daily`
(new table, `db/migrations/2026-82-qb-api-usage-by-entity.sql`) records a
daily, atomic (`ON CONFLICT DO UPDATE`) count per (entity, subsystem),
classified from the real request URL at the ONE canonical call site every
QuickBooks data call already goes through
(`lib/qbTokenManager.js#qbApiRequest` → `lib/qbApiUsageTracker.js#classifyQbCallUrl`
→ `recordApiCall(now, url)`) — zero per-call-site duplication.
`getUsageBreakdown()` reports this-month and today's totals by
entity/subsystem; `getUsageSnapshot()` gained a simple, transparent linear
end-of-month projection (`projected_end_of_month_calls`/
`projected_pct_of_quota`, with `projection_basis_days`/`days_in_month`
always reported alongside so a reader can judge an early-month
projection's own confidence). Both are surfaced in System Health's existing
QuickBooks card (`lib/systemHealthChecks.js#checkQuickBooks`,
`crm-frontend/src/pages/SystemHealth.jsx`) — no new monitoring page, per
this engagement's "reuse the existing Twilio/QuickBooks card" precedent.
`isNonEssentialSyncAllowed()` (90% threshold) automatically throttles ONLY
the deferrable once-daily full reconciliation
(`routes/cronJobs.js`'s `/qb-inbound-reconcile` route) once this month's
locally-measured usage is within 10% of quota — the incremental CDC sync is
NEVER throttled by this or any mechanism, per the explicit "prioritize
critical financial synchronization" requirement; it re-runs automatically
once usage drops back below the threshold on a later tick. The existing
70%/85%/95% threshold email alerts (Phase 8, `lib/qbApiUsageTracker.js`'s
`maybeAlertThresholds`, routed through the staff `SYSTEM_FAILURE`
notification category) are unchanged and still fire before exhaustion.

**Immediate recovery (item 4) — re-confirmed via a fresh search this pass,
no new official option found.** Intuit's own documented policy: the
500,000/month CorePlus allowance is a Developer-Workspace-scoped,
calendar-month reset (resets "on the 1st of each new month... cannot be
reset at any other point in time," per Intuit's own partner FAQ) — no
official no-cost early-reset or exception process exists in any source
checked. The one confirmed path to more CorePlus calls before the next
reset is upgrading from the Builder tier to the paid Silver tier (1 million
CorePlus credits) — **not done and not recommended without separate
approval**, per the explicit "no additional paid subscriptions" / "no
paid subscription without approval" instructions. A support ticket CAN be
filed (Intuit Developer Support page → QuickBooks Online → "Ask a
Question"), and the real `intuit_tid` correlation id this codebase already
captures (Phase 6, `lib/qbTokenManager.js#getIntuitTid`) is exactly what
Intuit's own support asks for — but no official documentation confirms a
monthly-cap ticket category exists or that filing one results in an early
reset; this is an untested, free option worth trying while waiting for the
natural reset, not a confirmed recovery path. **Conclusion, restated: no
legitimate immediate-recovery option exists beyond Intuit's own natural
calendar-month reset (expected ~December 1) or a paid tier upgrade
requiring separate authorization** — this is the same conclusion prior
passes in this engagement reached, re-confirmed rather than assumed stale.

**Production acceptance (item 5) — explicitly NOT yet completable, and not
declared resolved on code/projection alone, per the explicit instruction.**
QuickBooks remains externally blocked by the confirmed, ongoing monthly
quota exhaustion as of this pass — the circuit breaker has not closed in
production, so none of the following can yet be measured against live
traffic: actual API consumption over the first 24h/72h/7-days once service
resumes (to compare against the ~7,000/month projection above); whether
invoice/payment/estimate/customer synchronization remains accurate under
the new CDC path at scale; confirmation that `syncInvoicesPaymentsIncremental`'s
fallback-to-full-sync self-heals correctly on the FIRST real tick after
quota resets (no cursor will exist yet in production, since this cursor
key is new); and that no duplicate records or financial allocations were
created by the transition. **This remains the explicit, outstanding,
operator-performed verification step — do not treat QuickBooks API
consumption as resolved until it is completed against real post-reset
production traffic.**

Regression coverage: `test/qbApiUsageTracker.test.js` (+11 — `classifyQbCallUrl`'s
full shape matrix including the CDC multi-entity case, the entity-breakdown
write path, `getUsageBreakdown`, `isNonEssentialSyncAllowed`, the
projection fields); `test/integration/qbApiUsageTracker.int.test.js` (+3,
real Postgres — atomic concurrent-increment correctness for the new daily
table, separate-row accumulation, today-vs-month distinction);
`test/qbInboundSync.test.js` (+6 — `syncInvoicesPaymentsIncremental`'s
fallback-to-full/CDC-mode/Deleted-status/idempotent-rerun/stale-cursor-
fallback/overlapping-call-skip branches, DB-stubbed);
`test/integration/qbInboundSyncIncremental.int.test.js` (new, 6 tests, real
Postgres with a faked QuickBooks HTTP layer — the full lifecycle against
real `owners`/`leads`/`deals`/`qb_invoices_cache`/`qb_payments_cache`/
`qb_payment_allocations`/`qb_invoice_sale_map`/`sync_cursors` tables: the
fallback path's real auto-mapping, a genuine CDC upsert with payment
allocation and invoice-to-deal mapping, a `Deleted`-status record voided
via the targeted single-record path, re-running an identical CDC payload
producing zero duplicate rows anywhere, a stale (>29-day) cursor correctly
falling back rather than silently missing changes, and the cross-process
advisory lock correctly skipping a genuinely overlapping call — reproduced
clean across repeated runs against the same persisted database, confirming
no cross-test-run fixture pollution); `test/qbSyncCronConfig.test.js`
(+7 — `getFullReconcileIntervalHours`/`fullReconcileCronExpression`'s full
matrix, the restored 15-minute incremental default); `test/qbSyncCursorPersistence.test.js`
(rewritten for the new dual-cursor architecture — the incremental path's
own internal cursor write, the full-reconcile cron's separate cursor write,
and a new test proving the quota throttle gates ONLY the full-reconcile
route, never the incremental one); `test/qbSyncStatus.test.js` (+1 — the
new `full_reconcile`/`api_usage`/`api_usage_breakdown` fields). Full
existing backend unit suite re-run clean (1816 pass, 0 fail, 1 pre-existing
unrelated todo) and full frontend vitest suite re-run clean (531 pass,
including the deliberately-triggered "simulated render crash" error-
boundary test) with every change in this section applied; `npm run
build:exit` confirmed clean after the `SystemHealth.jsx` edit. Full
real-Postgres integration suite re-run clean of NEW regressions (comparing
against a pristine-`main` baseline run on an independent fresh database:
9-10 pre-existing, time-of-day-dependent SMS-quiet-hours and test-order-
dependent failures reproduce identically with and without this pass's
changes — confirmed by `git stash`-ing every change in this section and
re-running the exact same suite, matching this codebase's own established
"stash + fresh database" verification convention).

**A real production bug found and fixed in `lib/qbInboundSync.js#setCursorRow`
while building this pass's own integration test**: the cursor-save
`INSERT` used the same parameter (`$2`) both as a plain value (for
`last_cursor`, a `TEXT` column) and cast to `::timestamptz` (for
`last_updated_timestamp`) in the same statement — Postgres cannot deduce a
single consistent type for one parameter used two different ways and
rejects the query outright (`error: inconsistent types deduced for
parameter $2`, SQLSTATE 42P08). This would have made EVERY real call to
`setCursorRow` — meaning every successful CDC sync tick, and the fallback-
to-full-sync path's own cursor save — throw at the exact moment it tried
to record success, unconditionally, the first time this code path ever ran
against a real Postgres connection (a stubbed-query unit test could never
catch this, since a stub has no real type system to violate — exactly the
reason this codebase's own established convention is to validate every new
query against real, migrated Postgres before trusting it). Fixed by
explicitly casting the first use too (`$2::text, $2::timestamptz`) so
Postgres resolves the type once, unambiguously. Caught and fixed BEFORE
this reached production, by this pass's own real-Postgres integration
test — not found any other way.

## Email Campaigns — reusable bulk campaign feature (December 2026, built — holiday send not yet authorized)

A new, general-purpose Email Campaigns feature, modeled directly on
`lib/estimateFollowupEngine.js`'s already-proven architecture (atomic
Postgres claim-based send queue, versioned reusable templates,
deterministic HMAC unsubscribe tokens, a `ConfigurationError`-guarded
compliance footer that reads the real business address and never invents
one) — reused, not re-derived, for every mechanic that overlaps. Built to
be reusable for future holidays, birthdays, announcements, and customer
appreciation without new development, per the explicit requirement.

- **Schema** (`db/migrations/2026-91-email-campaigns.sql`):
  `email_campaign_templates` (a reusable, named/categorized library —
  create/duplicate/edit, never destructively overwritten in place by an
  edit of a DIFFERENT template); `email_campaigns` (status
  `draft -> scheduled -> sending -> completed`, or `draft/scheduled ->
  cancelled`, or `-> failed` only for a catastrophic non-per-recipient
  failure; `approved_by`/`approved_at`/`approved_content_hash` are the
  approval record, cleared the instant content, the recipient filter, or a
  manual exclusion changes — "changes to approved content or recipients
  require renewed approval," enforced in `lib/emailCampaignEngine.js`, not
  merely documented); `email_campaign_recipients` (one row per lead per
  campaign, `UNIQUE(campaign_id, lead_id)`, status
  `queued/processing/sent/delivered/failed/bounced/unsubscribed/skipped`);
  `email_campaign_suppressions` (permanent, email-keyed, survives any
  later recipient-list rebuild — unsubscribe/hard_bounce/manual);
  `email_daily_send_counts` (a durable, cross-process daily volume
  counter, `lib/emailDailySendTracker.js`, default cap 1500/day,
  comfortably under Gmail's documented ~2,000/24h per-sending-user ceiling,
  leaving headroom for this same account's other, pre-existing
  transactional traffic — reminders, estimate follow-ups, notifications —
  which this feature never competes with for a separate budget of its own,
  per the explicit "must not interfere with existing automations"
  requirement). **The counter is incremented from inside
  `lib/emailService.js#send()` itself — the one canonical Gmail send path
  every feature in this codebase already goes through — not from the
  campaign engine's own call sites**, specifically so it reflects this
  account's REAL total volume for the day (every reminder, estimate
  follow-up, and the Sold welcome email included) before the campaign send
  loop decides it's safe to send more; recording it only from the campaign
  engine's own two call sites (the first-drafted version of this feature)
  would have silently undercounted every OTHER email this same account
  sends, making the cap a false sense of headroom rather than a real one.
- **Recipient filtering** (`lib/emailCampaignRecipients.js`): by scope
  (`sold_customers` / `all_leads` / `status_list`), region (a NEW,
  approximate ZIP-based NorCal/SoCal classifier,
  `lib/emailCampaignRegion.js` — this schema has no existing region
  concept, confirmed via schema read; any ZIP outside the 90000–96199 CA
  range, or missing/malformed, is reported `unknown` rather than guessed),
  project type, owner, or an explicit "individual customers" list of
  typed/pasted emails. **Confirmed, surfaced plainly rather than silently
  resolved**: this schema has no separate "customer"/"former customer"
  entity distinct from a Sold lead — "all existing and former customers"
  and "Sold leads" are the literal same query (`scope: 'sold_customers'`)
  today; the Recipients tab's own helper text says so. Before any send:
  normalized-email dedup (the most-recently-updated duplicate wins, the
  rest recorded `skipped: duplicate_email`), invalid-email exclusion,
  and suppression exclusion (`unsubscribed`/`hard_bounce`/`suppressed`) —
  every exclusion reason is visible per-row, never silently dropped. The
  exact recipient list and count are always reviewable before sending, and
  a manual per-recipient exclude/include toggle is available on every
  still-`queued` row.
- **Permissions**: every route is gated by a new `lib/rbac.js#requireCampaignManager`
  — reuses the EXACT mechanism `requirePlatformAdmin` already established
  (`role === 'admin'` AND email in `company_settings.protected_admin_emails`,
  already backfilled to yaron@/michelle@ecconstructiongroup.com) — kept as
  a separate, independently-named gate rather than an alias, since the two
  concerns (platform administration vs. bulk-campaign authority) are
  conceptually distinct even though currently backed by the identical
  email set. "Approval from either Michelle or Yaron is sufficient" falls
  out of this by construction — there is no concept of a second required
  approver.
- **The confirm action IS the approval action** (`POST
  .../confirm`, `{action: 'send_now'}` or `{action: 'schedule',
  scheduledDate, scheduledTime}`) — there is no separate "approve" step
  that could be skipped; saving/editing a draft never sends anything
  (`updateCampaign`/`rebuildRecipients` only ever reach `draft`/`scheduled`,
  never `sending`). **Scheduling is interpreted as Pacific wall-clock
  time**, converted server-side via the SAME proven, DST-safe
  `lib/reminderTime.js#pacificToUtcMs()` this codebase already fixed a real
  production DST bug in — never ad-hoc browser-timezone math on a
  `datetime-local` input.
- **Sending** (`lib/emailCampaignEngine.js#drainCampaignQueue`): the exact
  same atomic `SELECT candidate -> UPDATE ... WHERE status='queued' AND
  EXISTS(campaign still 'sending') ... RETURNING` claim pattern
  `lib/estimateFollowupEngine.js` already proved safe under genuine
  concurrency — a lost race simply moves to the next candidate, never a
  double-send. Unsubscribe/suppression status is RECHECKED immediately
  before every single send (never trusted from when the recipient
  snapshot was built), per the explicit requirement. Every send goes
  through the existing, already-authorized `lib/emailService.js#send()`
  (its own internal bounded retry before throwing a terminal failure) —
  no new Gmail credential, no new paid service. A per-recipient failure
  is terminal within that drain (already retried once inside
  `emailService`), recorded with its error, and never silently retried in
  a loop. A `POST .../confirm {action:'send_now'}` kicks off draining
  immediately (fire-and-forget, for responsiveness); the same
  `processQueuedCampaigns()` cron (every minute, cross-process-safe via
  `lib/advisoryLock.js#tryWithAdvisoryLock`, namespace **1006** — the next
  free one in that file's registry) is the resiliency backstop that
  promotes a due `scheduled` campaign and resumes a large or
  server-restart-interrupted send across many ticks.
- **CRM activity + reporting**: every real send/failure writes an
  `activities` row (`type:'email', source:'manual'` — this codebase's own
  established convention for an automated/system-authored note, since
  `source` has no `'system'` value) carrying the campaign name, subject,
  sending administrator, delivery status, and failure reason when
  applicable. `GET .../recipient-counts` is the live dashboard data
  (queued/sent/delivered/failed/bounced/unsubscribed/skipped) the
  Send & Report tab renders. The moment no unclaimed `queued` rows remain,
  the campaign auto-completes and a completion-notice email is sent
  **directly** to the two protected campaign-manager addresses (never
  through the generic staff-broadcast `notificationPreferences` category
  mechanism, which would silently exclude Michelle per her existing
  single-category policy — this notification is inherently "to the people
  who run campaigns," not an opt-in/opt-out staff broadcast).
- **Public unsubscribe link** (`routes/emailCampaigns.js`'s
  `publicRouter`, `GET /api/v1/email-campaigns/public/unsubscribe?r=&t=`):
  a deterministic HMAC token of the recipient row's own id
  (`RAILWAY_JWT_SECRET`/`PROXY_SECRET`-keyed, verified by recomputation,
  never a stored/looked-up hash), so the SAME link embedded in the one
  email that was actually sent always works. **Found and fixed during this
  pass's own integration testing, before this ever reached production**:
  `publicRouter` MUST be mounted in `server.js` BEFORE the authenticated
  `router` — both are mounted at the identical `/api/v1` prefix, and
  `router.use(requireAuth)` applies unconditionally to every path under
  that mount (not scoped to router's own defined routes), so mounting
  `router` first would 401 every real unsubscribe click before Express
  ever tried the next middleware layer. `publicRouter` defines only one
  exact, literal path (no `:id`-style param that could collide with
  `router`'s own routes), so this reordering changes nothing else.
- **Not built, and explicitly disclosed rather than silently assumed
  working**: (1) SPF/DKIM/DMARC configuration could not be verified from
  this environment (no DNS tooling, outbound DNS blocked by this
  sandbox's own network policy) — an operator must check this via
  mxtoolbox.com or the Google Admin Console before any real bulk send.
  (2) There is no general, automated real-time bounce-detection pipeline
  anywhere in this codebase — Gmail's send API only confirms message
  ACCEPTANCE, never true delivery, so `email_campaign_recipients.status`
  never automatically advances past `sent` to `delivered` or `bounced`
  today (the `delivered`/`bounced` values exist in the schema/dashboard
  for when such a signal becomes available, matching this codebase's own
  prior, already-disclosed pattern for SMS before real delivery-status
  callbacks existed) — a hard bounce is currently only ever recorded via
  the manual/permanent suppression table, never auto-detected. (3)
  Expected sending cost: this reuses the SAME, already-authorized Google
  Workspace Gmail account every other transactional email already sends
  through — no new paid service or subscription was introduced, per the
  explicit "do not introduce a new paid service without approval"
  instruction.
- **The 2026 holiday greeting is prepared as a saved DRAFT only, not
  sent.** `lib/emailCampaignHolidayContent.js` holds the business owner's
  own exact given subject/body/footer copy verbatim (no AI-generated
  wording), rendered as a real, responsive HTML email (not a flattened
  image of the letter) using the actual official EC Construction Group
  logo (`crm-frontend/public/email-logo.png` — the SAME asset every
  transactional email already uses) — never the AI-generated reference
  image's own logo. Design achieved via HTML/CSS/typography/Unicode
  ornament glyphs (snowflake, star, menorah) in the given navy/gold/
  Christmas-red/evergreen palette; no new image asset was generated or
  hosted, since this environment has no image-generation tool and the
  reference image's own background art is itself AI-generated, not
  something to pixel-match. `scripts/seedHolidayCampaignDraft.js` is the
  one-time, idempotent setup script that saves this content as a reusable
  template and creates the actual campaign row, `recipientFilter: {mode:
  'filter', scope: 'sold_customers'}` (per "default to existing/former
  customers including Sold leads, rather than all prospective leads") —
  it NEVER calls `confirmCampaign`, so the campaign stays `draft`
  regardless of how many times it is run. **No campaign send, schedule, or
  approval action has been taken against production for this or any other
  campaign** — per the explicit instruction, that remains withheld until
  an authorized campaign manager reviews the live preview, test-sends to
  Michelle and Yaron, confirms the exact recipient count, and explicitly
  approves.

Regression coverage: `test/rbacCampaignManager.test.js` (7 — the gate's
full decision matrix, mirroring `test/rbacPlatformAdmin.test.js`'s own
structure); `test/emailCampaignRegion.test.js` (5); `test/emailCampaignTemplates.test.js`
(13 — token rendering, the ConfigurationError-never-invents-an-address
guarantee, the placeholder-vs-append footer insertion logic, template
CRUD); `test/emailDailySendTracker.test.js` (10 — env parsing, the upsert
shape, the fail-open guarantee); `test/emailCampaignRecipients.test.js`
(12 — filter-mode SQL shape, dedup/invalid-email/suppression
classification); `test/emailCampaignEngine.test.js` (36 — unsubscribe
token round-trip/tamper-rejection, content-hash determinism, every
state-machine guard, sendTestEmails' never-touches-recipient-rows
guarantee, the daily-cap/cross-process-lock drain guards);
`test/integration/emailCampaigns.int.test.js` (12, real Postgres, only
the Gmail transport faked — the permission gate over real HTTP, real
dedup/suppression against real lead rows, a full confirm(send_now) ->
atomic send -> activity log -> auto-complete -> completion-notification
lifecycle, a terminal send failure, test-send's isolation from real
recipient rows, approval invalidation on edit/exclude, cancel, the cron's
scheduled->sending promotion, and the public unsubscribe link end to end
— this last test is what caught the publicRouter mount-order bug above);
`test/emailService.behavior.test.js` (+3 — a genuine send records exactly
one daily-tracker entry, an idempotent replay never double-counts, and a
tracker write failure never fails an email that already genuinely sent —
proving the shared-counter fix above is wired into the one real send path,
not merely described).
`crm-frontend/src/pages/EmailCampaigns.test.jsx` (11) and
`EmailCampaignDetail.test.jsx` (18) cover both new pages' access gating,
list/detail rendering, the new-campaign/template flow, content editing +
live preview, the recipient filter builder + exclusion toggle, test-send,
and the pre-send confirmation modal (showing exact design/subject/
recipient count/send time before confirming) for both Send Now and
Schedule. Full existing backend unit suite and frontend vitest suite
re-run clean with every change in this section applied; `npm run
build:exit` confirmed clean after every `.jsx` edit.

## Saleem Sheriff drift never actually repaired in production; worker missing QB_PROXY_URL; Additional Work policy re-confirmed (December 2026)

**Saleem Sheriff's stale follow-up mismatch persisted weeks after the PR
#103 reverse-sync fix because the repair script was never run against
production.** `scripts/auditFollowUpAppointmentDrift.js`'s own header
already said as much: it was written and tested in a sandboxed
environment with no production database access, so it fixes every NEW
reschedule going forward but never touched existing stale records,
Saleem's included. Fixed the same way the holiday-campaign seed was
fixed earlier: extracted the find/classify/apply logic into
`lib/followUpAppointmentDriftRepair.js#runRepair()` (byte-for-byte the
same CONFIRMED_STALE-only-auto-repair / AMBIGUOUS-never-touched /
row-locked-apply logic as the original script — zero behavior change,
confirmed by the pre-existing integration test passing unmodified) and
call it once, idempotently, from `server.js`'s boot sequence, wrapped in
try/catch so a failure never blocks startup. Safe to run on every boot —
an already-repaired lead simply stops matching the candidate query.

**`QB_PROXY_URL`/`PROXY_SECRET` were never set on `artistic-determination`
(the reminder-worker service) — only on `qb-proxy-server` itself.**
`lib/postAppointmentEstimateSync.js` (runs inside the WORKER) calls
`lib/leadEstimateSync.js` → `lib/qbInternal.js`, which needs these two
variables to reach the backend over Railway's private network
(`http://qb-proxy-server.railway.internal:8080`). Confirmed via Railway
that the worker had neither variable configured at all — exactly matching
the reported `QB_PROXY_URL not configured` error on Fayez Mansour, Murray
Davis, Deena Novak, Sam Morris, and Alissa Kruse's post-appointment sync
jobs. Fixed by setting both on `artistic-determination`
(`PROXY_SECRET` as a cross-service reference to `qb-proxy-server`'s own
value, so the secret itself was never read in plaintext) — no code
change, no credential rotation, no QuickBooks behavior touched. The
existing worker-tick retry schedule (not a manual replay) picks these
jobs back up on its own normal cadence.

**Additional Work estimate-level follow-up eligibility — re-confirmed
already fully implemented, no code change needed.** Read
`lib/estimateFollowupEligibility.js` in full against every point of the
approved policy:
- "A confirmed-sent, pending additional-work estimate... is eligible,
  even on a Sold lead" — `disqualifyingStatusesForRole('additional_work')`
  excludes `'Sold'` from its disqualifying set (only `TERMINAL_LOST_STATUSES`
  apply); `proposal_role` is computed once at enrollment via
  `resolveProposalRole(qbEstimateId, leadStatus)`.
- "Never restart follow-ups for an already sold original estimate" —
  `resolveProposalRole` inherits role from the EARLIEST sequence ever
  created for the same `qb_estimate_id`, so a later REVISION of an
  ORIGINAL proposal is never misclassified as `additional_work` just
  because the lead became Sold in the interim (a revision enrolling
  after Sold still inherits `original_sale` and IS stopped by Sold) —
  verified directly by
  `test/integration/estimateFollowupSyncRevision.int.test.js`'s "inherits
  proposal_role... never misclassified as additional_work" test.
- "Accepted/declined stops its sequence" — `ELIGIBLE_ESTIMATE_STATUS =
  'Pending'` (QuickBooks `TxnStatus`) naturally ends a sequence once an
  estimate leaves Pending for any reason.
- "Lost leads remain excluded" — `TERMINAL_LOST_STATUS_SET` still applies
  to `additional_work`; only `Sold` is exempted (confirmed by
  `disqualifyingStatusesForRole: Lost/DNQ/Cancelled still disqualify an
  additional_work proposal; only Sold is exempted`).
- "Prevent duplicate/overlapping sequences" — `hasLiveSequenceForEstimate`
  plus the DB-level partial unique index (migration `2026-74`).
- "Six-email schedule on days 1/3/5/8/11/14" and "preserve the Sold
  welcome email" — both unchanged; neither this policy nor this review
  touched the schedule or `lib/soldWelcomeEmail.js` at all.
- "Keep live sending disabled until approval" — re-confirmed via live
  Railway logs that `ESTIMATE_FOLLOWUP_DRY_RUN` remains effectively
  `true` in production; untouched by this review.

**One honest, pre-existing limitation, disclosed rather than built
around**: this schema has no column linking a `deals` row to the
`handoff_estimates`/`qb_estimate_id` it originated from, so "that specific
estimate is accepted or converted into a deal" cannot be distinguished,
as a standalone signal, from "its QuickBooks `estimate_status` left
Pending" — the existing Pending-status check already covers the realistic
case (a rep marks the estimate Accepted around when the deal is created).
Building a new deal↔estimate link is a real schema+UI change, not a
same-day fix, and guessing the link from amount/lead matching would be
exactly the kind of unsafe inference this codebase's own AMBIGUOUS-
never-auto-repaired convention exists to avoid. No code was written for
this item — `test/estimateFollowupEligibility.test.js` (48/48) and
`test/integration/estimateFollowupStatusStopHttp.int.test.js` +
`test/integration/estimateFollowupSyncRevision.int.test.js` (28/28,
real Postgres) were re-run to confirm the policy already holds exactly as
specified.

Regression coverage: `test/serverDriftRepairWiring.test.js` (new,
source-level — the boot call exists, is wrapped in try/catch, and runs
after the QB-token-load step); `test/meetingFollowUpNotAppointment.test.js`
(updated — the new `lib/followUpAppointmentDriftRepair.js` file added to
the existing structural allowlist, since it legitimately reads
`follow_up_type = 'Meeting'` to compare against an appointment, never to
treat it as one); `test/integration/auditFollowUpAppointmentDrift.int.test.js`
(unchanged, re-run clean — proves the extraction introduced zero
behavioral drift). Full backend suite re-run clean (2087 pass, 0 fail, 1
pre-existing unrelated todo).

## Automated encrypted Postgres backups to R2 (`lib/databaseBackup.js`, December 2026)

Railway's native Postgres backup requires a Pro-plan upgrade; this is the
alternative, built entirely on infrastructure already in place (the `pg`
driver + the existing R2 bucket, `lib/r2Client.js`). **Backs up DATA
only, never schema** — the schema is already perfectly reproducible from
this repo's own `db/migrate.js` + `db/migrations/*.sql`, so backing up
data onto a fresh, already-migrated schema is simpler and needs no
`pg_dump`/`pg_restore` binary at all (this backend's real production
build uses Railway's RAILPACK builder, not the repo's root `Dockerfile` —
confirmed via `describe-service` — so a Dockerfile-based system-package
install would have had zero effect on the real image).

- **Format**: JSON (one array of rows per table) -> gzip -> AES-256-GCM
  encrypt under a dedicated `BACKUP_ENCRYPTION_KEY` (deliberately separate
  from `ENCRYPTION_KEY`/`ENCRYPTION_KEY_V2`) -> one binary R2 object at
  `backups/postgres/<ISO-timestamp>.bak`. GCM's built-in auth tag means a
  corrupted/tampered backup fails to decrypt loudly rather than silently
  restoring wrong data (`test/databaseBackup.test.js`'s tamper test).
- **Schedule**: a daily cron (03:37 UTC, `server.js`) plus a one-time
  boot-time catch-up if no backup has EVER succeeded. 30-day retention,
  enforced after every successful run via the new
  `lib/r2Client.js#listObjectsWithPrefix`/`getObjectBuffer` helpers.
- **Restore ordering without `pg_dump`/`pg_restore`**: tries
  `SET session_replication_role = replica` first (standard Postgres
  bulk-load technique, works regardless of table order); falls back
  automatically to a multi-pass retry loader (skip a table on a
  foreign-key violation, retry until a full pass makes zero progress) if
  the connecting role lacks that privilege. `restoreBackupFromR2` takes an
  explicit target `pg.Pool` — it can never implicitly restore over this
  process's own production `db/client.js` pool.
- **Failure alerting**: reuses the existing staff `SYSTEM_FAILURE`
  broadcast (`notificationPreferences`/`notificationRecipients`,
  currently Michelle+Yaron per migration `2026-69`) — no new notification
  mechanism.
- **System Health**: a new "Database Backup" card
  (`lib/systemHealthChecks.js#checkDatabaseBackup`,
  `crm-frontend/src/pages/SystemHealth.jsx`) shows last success/attempt,
  table/row/byte counts, and any recent error; flags DEGRADED if the last
  success is over 36h old (the daily cron may not be running) — never
  silently reports healthy from an env var existing alone.
- **Verified (not merely designed)**: `test/integration/databaseBackup.int.test.js`
  proves the FULL pipeline — real dump of the live schema, encrypt,
  upload (to an in-memory R2 stand-in, since no real R2 credentials exist
  in this environment), download, decrypt, restore — into a **genuinely
  separate, throwaway Postgres database** created and dropped by the test
  itself (never the shared test database, never anything resembling
  production), including a case with two FK-related tables deliberately
  listed in the WRONG order to prove the restore doesn't depend on dump
  order. See `docs/DATABASE_BACKUP_RECOVERY.md` for the full,
  operator-run disaster-recovery procedure.
- **Not yet verified against the real Railway R2 bucket from this
  environment** (no live R2 credentials here) — confirming the first real
  production backup actually appears in the bucket, and that System
  Health's card shows a recent success, is the remaining operator
  verification step once `BACKUP_ENCRYPTION_KEY` is set and this deploys.

Regression coverage: `test/databaseBackup.test.js` (10 — pure
crypto/compression/key-format round-trip and tamper-detection tests, plus
`checkDatabaseBackup`'s full state matrix); `test/integration/databaseBackup.int.test.js`
(6, real Postgres — not-configured no-op, a real dump/encrypt/upload
round-trip, retention cleanup, a genuine dump failure correctly recorded
and alerting staff, and the two restore-pipeline tests described above).

## Appointment/Follow-Up sync fixes — "Murray Davis" false mismatch + "Saleem Sheriff" stale reverse sync + obsolete post-appointment QB sync job (December 2026)

Three related production reports on the Follow-Up <-> Appointment sync
subsystem (`routes/leads.js`#followUpAppointmentMismatch,
`lib/booking/followUpAppointmentSync.js`, `lib/postAppointmentEstimateSync.js`),
investigated and fixed together.

- **"Murray Davis" — false "doesn't match" warning for two intentionally
  independent events.** `followUpAppointmentMismatch` compared ANY dated
  Meeting-or-Phone-Call follow-up against the active appointment — but only
  a Meeting follow-up can ever be "the same event" as a real appointment
  (`lib/booking/followUpAppointmentSync.js`'s own `wantsMeeting` gate; "A
  Phone Call is never an appointment" is a permanent rule elsewhere in this
  document). A Phone Call follow-up booked independently of an already-
  completed or still-active Meeting appointment is, by design, a SEPARATE
  event — comparing it anyway produced a false positive on every such lead.
  **Fixed**: the comparison now only ever runs for `follow_up_type ===
  'Meeting'`. A legacy, pre-rule Phone-Call-*kind* appointment row (an old,
  unbuffered `appointments` row — never a new one, per that same permanent
  rule) is the one case a Meeting follow-up can still legitimately diverge
  in kind from its appointment, and is still correctly flagged.
- **"Saleem Sheriff" — rescheduling an appointment through the Appointment
  editor left the Follow-Up silently stale.**
  `lib/booking/followUpAppointmentSync.js` only ever synced Follow-Up ->
  Appointment (editing the Follow-Up could move the real appointment);
  nothing synced the other direction, so rescheduling via the Appointment
  editor (or the generic `/bookings` reschedule route) left a Follow-Up
  that WAS tracking that exact appointment pointing at the old date/time
  forever, triggering the newly-corrected mismatch warning for a genuine
  staleness this time. **Fixed**: `lib/booking/bookingService.js`
  #rescheduleAppointment now reads the lead's current Meeting follow-up
  (locked, in the same transaction) and, ONLY when its date/time is an
  EXACT match of the OLD appointment's current date/time (i.e. it was
  genuinely tracking the specific appointment being moved — never a
  coincidental match, never a different type, never a completed/historical
  follow-up silently reopened), moves it to the new date/time and logs an
  activity note. An unrelated follow-up (Murray Davis's shape, or any
  Meeting follow-up on a date that never matched this appointment) is
  never touched — the comparison can only match the one follow-up that
  actually represented this exact appointment.
  **Existing-data backfill**: `scripts/auditFollowUpAppointmentDrift.js`
  (report-first, `--apply --confirm-host=<host>`) finds every lead whose
  Meeting follow-up currently mismatches its active appointment, walks that
  appointment's immutable reschedule lineage
  (`appointment_events`'s own `rescheduled_from` chain — a rescheduled row
  is flipped to `status='rescheduled'` and kept, never deleted) to find
  objective, non-guessed evidence the follow-up was tracking an ancestor of
  the current appointment before it moved (`CONFIRMED_STALE`, safely
  repaired) versus no such evidence (`AMBIGUOUS`, left untouched for manual
  review — never guessed, per explicit instruction). Not yet run against
  production from this environment (no production database access here).
- **Obsolete post-appointment QuickBooks sync jobs.** Saleem's lead also
  showed "QuickBooks check failed — will retry / Next check: ..." computed
  from an appointment that had already been superseded by a later
  reschedule. Root cause: `post_appointment_estimate_syncs` rows (the
  "Automatic Post-Appointment QuickBooks Estimate Sync" feature) are keyed
  1:1 to a specific `appointment_id`; a reschedule creates a BRAND NEW
  appointment row (a different id — the old one flips to
  `status='rescheduled'`, never deleted) with its own fresh sync row once
  IT becomes eligible, but nothing ever re-examined the OLD row once its
  appointment left the eligible-status set (`'scheduled'|'confirmed'|
  'completed'`), so it kept retrying a dead schedule forever. **Fixed**:
  `lib/postAppointmentEstimateSync.js#reconcileObsoleteRows` (migration
  `2026-92`, new terminal status `'canceled_obsolete'`, distinct from
  `completed`/`stopped`/`expired` since the row was never resolved on its
  own merits — it was invalidated by an external event) runs on EVERY
  worker tick, marking any `pending`/`processing` row whose appointment is
  no longer `scheduled`/`confirmed`/`completed` as `canceled_obsolete` with
  `stopped_reason` set to `appointment_rescheduled` or
  `appointment_cancelled`. A `completed` appointment
  (`lib/booking/bookingService.js#supersedeAppointment` — an old
  appointment superseded by a newly booked one for the same lead) is
  deliberately NEVER marked obsolete — it genuinely happened, so its own
  sync row stays eligible exactly as before. Running on every tick also
  means this is the complete, automatic backfill for every row that went
  stale BEFORE this fix shipped — no separate one-off script needed.
  **CRM UI** (`crm-frontend/src/components/EstimateFollowUpPanel.jsx`) now
  clearly distinguishes the full required taxonomy — Pending / Successful
  synchronization / No estimate found (yet) / Temporary failure (a
  `pending` row with a recent error) / Permanent failure (`expired` — the
  7-day search window exhausted) / Canceled-or-obsolete-appointment-job —
  instead of a bare, ambiguous status string, with a friendly explanation
  for why an obsolete row stopped.

Regression coverage: `test/followUpAppointmentMismatch.test.js` (rewritten
for the Meeting-only gate, including the Murray Davis shape and the legacy
Phone-Call-kind-appointment carve-out);
`test/meetingFollowUpNotAppointment.test.js` (ALLOWED-list carve-outs added
for `routes/leads.js` and `lib/booking/bookingService.js`, with an explicit
rationale distinguishing this read/propagate-only use from the bug class
the structural guard exists to catch);
`test/integration/followUpAppointmentReverseSync.int.test.js` (new, 3
tests, real Postgres — the Saleem Sheriff reverse-sync fix, the Murray
Davis independent-events proof, and the never-reopen-a-completed-follow-up
guard); `test/integration/auditFollowUpAppointmentDrift.int.test.js` (new,
2 tests, real Postgres — the CONFIRMED_STALE lineage-walk repair and the
AMBIGUOUS never-touched case, both driven through the actual CLI);
`test/postAppointmentEstimateSync.test.js` (+2 —
`reconcileObsoleteRows`'s query shape and its wiring into the worker tick's
summary); `test/integration/postAppointmentEstimateSync.int.test.js` (+3,
real Postgres — reschedule, cancellation, and the superseded/never-
obsoleted carve-out); `crm-frontend/src/components/
EstimateFollowUpPanel.test.jsx` (+2 — the canceled_obsolete rendering and
the temporary-failure-vs-plain-pending distinction). Full existing backend
unit suite (2032 pass, 0 fail, 1 pre-existing unrelated todo) and frontend
vitest suite (617 pass) re-run clean with every change in this section
applied; `npm run build:exit` confirmed clean.

## Estimate PDF saving, viewing, downloading — the real pipeline, replacing two broken ones (December 2026, fixed)

**Production report**: estimate cards continuously showed "Saving PDF…"
without ever completing.

**Root cause, confirmed by reading every live, mounted code path (not
guessed)**: TWO separate, broken PDF-fetch implementations existed, and
NEITHER of them was the one `lib/scopedSync.js` had correctly built
(fetch → upload to R2/S3 → persist `pdf_status='ready'`) — that module was
never `require()`'d or registered anywhere in `server.js`; it was, and
remains, 100% dead code.

1. **The automatic 15-minute cron** (`server.js#runQbEstimatePdfSync`)
   fetched the PDF from QuickBooks but never actually stored it anywhere —
   it set `pdf_url` to a bare "proxy link"
   (`/estimates/:qbEstimateId/pdf`, backed by a real route at
   `GET /estimates/:id/pdf`) that (a) required only `requireProxySecret`
   with **no lead-ownership check at all** (any authenticated user could
   fetch any estimate's PDF by id), (b) re-fetched the PDF from
   QuickBooks on **every single view** (wasteful against Intuit's
   documented monthly CorePlus quota — see this document's own extensive
   QB rate-limit history), and (c) was rendered in the CRM as a bare
   `<a href>` to that path, which never attaches the browser's Railway
   JWT — so even once marked "ready," clicking it would most likely 401.
2. **The manual "Save PDF"/"Retry PDF" button** (`POST /qb/fetch-estimate-pdf`,
   the endpoint the frontend's `fetchEstimatePdf()` actually calls)
   fetched the PDF and returned it as base64 in the HTTP response but
   **never wrote `pdf_status`/`pdf_url` to the database at all**. Every
   `handoff_estimates` row is seeded `pdf_status: 'pending'` at creation
   time (`lib/qbSyncTrigger.js`, `server.js`'s own estimate-sync insert
   paths) — and since nothing in either live code path ever flipped that
   column away from `'pending'`, a card stayed on "Saving PDF…" forever
   regardless of how many times a rep clicked the button. The frontend
   also checked the wrong response field (`data?.ok`; the backend only
   ever returned `success: true`), so even a successful QuickBooks fetch
   would have shown "PDF fetch failed."

**Fix**: `lib/estimatePdfSync.js` is now the ONE shared fetch-and-persist
function, used by BOTH the automatic cron and the manual button — fetch
from QuickBooks through the canonical, circuit-breaker-protected
`qbTokens.qbApiRequest` path, upload to this installation's existing R2/S3
document storage (`lib/r2Client.js`, the same module
`routes/leadAttachments.js` already uses — confirmed via Railway that
`R2_ACCOUNT_ID`/`R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`/`R2_BUCKET_NAME`
are already configured in production, so this needs no new operator
setup), under a deterministic key (`estimates/<qbEstimateId>/estimate.pdf`
— a later re-fetch overwrites the same object rather than accumulating
one per view, correctly handling a revised estimate), and record a
TERMINAL `pdf_status` (`'ready'` or `'failed'`) on every single branch —
the one invariant "stuck Saving PDF…" existed to violate. The one
exception is a circuit-breaker-open skip, which is never a real failure
and leaves the row exactly as it was for the very next retry.

A new, authenticated route — `GET /api/v1/handoff-estimates/:id/pdf`
(`routes/handoffEstimates.js`, `requireAuth`) — is the ONLY way the PDF is
ever served: it returns a fresh, short-lived (10-minute) signed R2/S3 URL
(`?disposition=inline` for View, `=attachment` for Download), never a
public link, never requiring a Handoff or QuickBooks login. The frontend
(`HandoffEstimatesPanel.jsx`) now calls this through the authenticated
`apiCall` client and opens the signed URL in a new tab — never a bare
`<a href>` to an unauthenticated path. "Open in QuickBooks" remains a
separate, clearly-labeled secondary action using `qb_app_url`, unchanged.
A `'pending'` card now also offers an immediate, clickable retry (never
just an indefinite spinner with no escape) rather than waiting up to 15
minutes for the next cron tick; a failed fetch shows a clear error.
Idempotent backfill for existing estimates needs no separate script —
`runQbEstimatePdfSync` already re-scans every non-ready estimate (capped
at 5 retry attempts) on every single 15-minute tick, so this fix
auto-backfills every already-stuck estimate the moment it deploys.

The old `/estimates/:id/pdf` proxy route and the base64-returning shape of
`/qb/fetch-estimate-pdf` were replaced in place, not left as a second,
parallel path — `pdf_url`/`document_url` now always point at the new
authenticated route once an estimate's PDF is saved.

**Not independently verified against a real live QuickBooks estimate from
this environment** (no production database access, and this sandbox has
no real QuickBooks/R2 credentials of its own to drive an actual end-to-end
fetch) — the fix is verified end-to-end against a REAL, disposable,
migrated local Postgres instance with the QuickBooks call and the R2
upload call both faked at their exact call boundaries (proving the real
SQL, the real signed-URL route, and the real status transitions), and the
confirmed presence of R2 credentials in production. Confirming an actual
previously-stuck estimate (e.g. Deena Novak's HNDF-EST-10434) now shows
"ready" with a working View/Download in the live CRM is the remaining
operator verification step once this deploys.

Regression coverage: `test/estimatePdfSync.test.js` (6 — every outcome
branch: success, circuit-open skip, QB fetch failure, storage not
configured, missing QB estimate id, deterministic storage key);
`test/integration/handoffEstimatePdf.int.test.js` (5, real Postgres — 404/
409-pending/409-failed/200-signed-url for the new route, and a full
fetch-and-store round trip proving the real DB row transitions pending →
ready with the real deterministic key); `HandoffEstimatesPanel.test.jsx`
(+6 — real View/Download buttons render for a ready estimate, View/
Download call the authenticated API with the correct disposition and open
the signed URL, a fetch failure shows a clear error, a pending estimate
shows a clickable retry, a failed estimate's Retry PDF still works). Full
backend suite (2047 pass) and full frontend suite (623 pass) re-run clean;
`npm run build:exit` confirmed clean.

## SEVERE production incident: Email Campaigns' unscoped auth middleware silently blocked every other `/api/v1` webhook and cron self-call (December 2026, fixed)

**Confirmed via live production logs, reproduced locally, and fixed.**
From the moment PR #102 (Email Campaigns) deployed (`2026-12-08T23:27Z`)
until this fix, `routes/emailCampaigns.js`'s `router.use(requireAuth);`
had **no path argument** — in Express, `router.use()` with no path matches
EVERY request reaching that router instance, not just the routes it later
defines. This router is mounted at the **bare** `/api/v1` prefix in
`server.js` — the SAME prefix several completely unrelated,
non-JWT-authenticated routers also share: `routes/cronJobs.js`'s internal,
worker-secret-gated cron self-calls, and every inbound webhook (QuickBooks,
Meta/Facebook, website leads, Twilio SMS). Since `requireAuth` responds
`401 {"error":"missing bearer token"}` and does **not** call `next()` when
there's no valid Railway JWT, and Express processes same-prefix routers in
registration order, this one unscoped line silently terminated **every**
`/api/v1/*` request mounted after it in `server.js` that didn't carry a
JWT — before the request ever reached its own, correctly-implemented
router.

**Confirmed live impact**: the QB Inbound Reconciliation cron
(`[qb-inbound-cron]`) failed with exactly this error on **every single
tick** from deploy until fix — meaning QuickBooks invoice/payment data
stopped syncing into this CRM for roughly 15+ hours. The identical
mechanism would have silently rejected the QuickBooks webhook, the
Meta/Facebook Lead Ads webhook, the website-lead-intake webhook, and the
Twilio SMS webhook for the same window — every one of these uses its own,
non-JWT auth (signature/shared-secret), none of which this blanket
`requireAuth` would ever satisfy. Ordinary authenticated CRM browser
traffic was **not** affected (the browser always sends a valid JWT, so it
passed this gate exactly as before) — this is why the incident surfaced as
"QuickBooks sync/webhooks silently stopped," never as "the CRM is down."

**Fix** (`routes/emailCampaigns.js`): scoped the call to the exact two
path families this router actually defines routes for —
`router.use(['/email-campaigns', '/email-campaign-templates'], requireAuth)`
— so it narrows to this router's own traffic and leaves every other
`/api/v1/*` router mounted later in `server.js` (cron self-calls, every
webhook) completely untouched. Verified against a real Express server
built in the exact `server.js` mount order: before the fix, a
worker-secret-authenticated cron request reproduced the exact reported
`401 missing bearer token`; after the fix, it returns `200` and
EmailCampaigns' own routes still correctly require a Bearer JWT (the fix
only narrows scope — it never removes EmailCampaigns' own auth).

**No other router in this codebase has the same bug**: every other router
mounted at the bare `/api/v1` prefix (`routes/emails.js`,
`routes/sms.js`, `routes/reminderDiagnostics.js`,
`routes/estimateFollowups.js`, `routes/soldWelcomeEmail.js`,
`routes/bookings.js`, `routes/leadsExport.js`) applies auth per-route, not
as a blanket `router.use()`. Several OTHER routers (e.g. `routes/deals.js`
and its siblings, all sharing `/api/v1/deals`) DO use an unscoped
`router.use(requireAuth)` — but that is safe there, since every router
sharing that specific prefix genuinely requires the same JWT auth for
every path under it; no webhook or worker-secret path lives under
`/api/v1/deals/*`. The danger is specific to a shared prefix where
different routers need genuinely different auth mechanisms, which is
exactly `/api/v1` itself.

**CORRECTION (December 2026 QuickBooks-protection audit — this paragraph
originally said the webhooks' exposure was an unverified code-level
deduction; that is now independently confirmed, not merely deduced):**
live Railway HTTP logs for `/api/v1/qb-webhook` during the exact incident
window show two real Intuit webhook deliveries rejected with 401
(`2026-12-09T03:46:57Z`, `2026-12-09T17:46:56Z`), proving the QuickBooks
webhook genuinely was affected, not just theoretically exposed. No data
was lost from this, though: the webhook's only role is to trigger an
EARLY rescan — the QB Estimate Sync cron (confirmed, via the same log
pull, to run entirely in-process rather than via an HTTP self-call, so it
was **never** affected by this bug at all, and ran every 15 minutes
throughout the incident with zero interruption) and the Inbound
Reconciliation cron (which fully caught up via CDC the moment the fix
deployed) are the documented, always-running recovery paths regardless of
webhook delivery. Meta Lead Ads and website-lead webhook exposure during
the same window remains an unverified, code-level deduction from the same
mechanism — their own delivery logs were not pulled in this pass. See
"QuickBooks-protection audit of the Email Campaigns feature" below for the
full evidence trail.

Regression coverage: `test/emailCampaignsAuthScoping.test.js` (new, 4
tests — the exact production shape reproduced with both routers mounted
in `server.js`'s real order: the cron-shaped request now reaches its own
route; EmailCampaigns' own routes still correctly 401 without a JWT for
both its path families; a source-level guard against ever reverting to an
unscoped `router.use(requireAuth)` in this file again).

## Estimate-followup runtime flags: shared config source, closing a cross-service drift bug (December 2026)

**Production report**: the CRM's "Automatic reply detection is not yet
enabled" banner (admin automation-status panel) was showing for every lead
while live Railway logs from `artistic-determination` (the reminder-
worker, which actually runs the send loop and the Gmail poll) showed
`"replyMonitoringHealthy":true,"replyMonitoringReason":"ok"` on every tick
— the real engine was running correctly.

**Root cause**: `ESTIMATE_FOLLOWUP_DRY_RUN`, `ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED`,
and `ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED` were each read
independently via `process.env` on BOTH Railway services —
`artistic-determination` (which needs them to actually gate sending/
polling) and `qb-proxy-server` (which only ever reads them to serve the
CRM's own status endpoints). `artistic-determination` had all three
configured; `qb-proxy-server` had none of them set, so its own copy
silently defaulted — correctly for `dryRun` (defaults `true`, safe) but
incorrectly for `replyDetectionEnabled` (defaults `false`), making the
display wrong even though nothing was functionally broken.

**Fix**: `lib/estimateFollowupRuntimeConfig.js` is now the ONE shared
source of truth for all three flags, backed by a single `app_settings`
row (`estimate_followup_runtime_flags` — same key-value table
`lib/estimateFollowupActivationCutoff.js` already uses for a sibling piece
of this subsystem's config), seeded once via
`db/migrations/2026-93-estimate-followup-runtime-config-seed.sql` with the
values confirmed via live production log evidence on 2026-12-09 (dryRun:
true, replyDetectionEnabled: true, replyNotificationsEnabled: true —
inferred from the var's presence, not independently reply-tested at seed
time). Both services connect to the same Postgres instance, so once this
code is deployed to both, they read the identical row — this is a
structural fix, not a one-time value sync: no per-service env var can ever
cause this specific drift again. `lib/estimateFollowupEngine.js#isDryRunEffective`,
`lib/estimateFollowupReplyDetection.js#replyDetectionEnabled/replyNotificationsEnabled`,
and `lib/estimateFollowupReplyNotify.js#replyNotificationsEnabled` all now
read through this module first, falling back to the original env var
(with its original default) whenever the DB row — or a specific field
within it — is absent or a DB read fails, so an install that hasn't run
migration 2026-93 yet, or hits a transient DB error, keeps byte-for-byte
its prior behavior. The admin automation-status response
(`GET /estimate-followups/admin/automation-status`) now also reports
`configSource` (`'app_settings'` | `'env_fallback'`) so an operator can
always tell which source is governing. The per-service Railway env vars
become inert once this ships — safe to leave in place or remove, never
read again by either flag.

No actual sending/activation behavior changed by this fix — it only makes
qb-proxy-server's own status reporting match the real, already-running
worker state; the worker's own send-gating logic (`isReplyMonitoringHealthy`,
`processEstimateFollowups`'s dry-run check) reads the exact same shared
source now, so its real behavior is also unchanged (same confirmed-safe
values, just from one place instead of two).

Regression coverage: `test/estimateFollowupRuntimeConfig.test.js` (new,
DB-stubbed — env fallback, DB-row-wins-over-env, fail-open on a DB error,
`setRuntimeFlags`'s merge-never-reset semantics, the `setBy`-required
guard); `test/estimateFollowupReplyNotify.test.js` (updated for the
now-async gate, env-fallback behavior re-confirmed). Full backend unit
suite re-run clean; the seeded row read back correctly end-to-end against
a real, freshly-migrated local Postgres instance.

## New lead status: "Canceled – Waiting for Reschedule" (December 2026)

Added per explicit request: a representative sometimes has to cancel a
scheduled appointment (the customer can't make it, a scheduling conflict,
etc.) with every intention of getting back on the calendar — the only
statuses available before this change were "Appointment scheduled" (wrong
— there is no longer an active appointment) or something in
`TERMINAL_LOST_STATUSES` (wrong — the lead is not dead, just between
appointments).

- **`lib/leadStatus.js#CANCELED_WAITING_RESCHEDULE_STATUS`** = the exact
  literal `'Canceled – Waiting for Reschedule'` — spelled with a single
  "l" ("Canceled"), deliberately distinct from the existing double-"l"
  `'Cancelled'` literal already inside `TERMINAL_LOST_STATUSES` (a real
  appointment-status value, and a legacy lead-status value from before
  the "Lost" generalization) — the two must never be confused or merged.
  **Never added to `TERMINAL_LOST_STATUSES`**: this is an ACTIVE lead
  status, not a lost/disqualified one — `isTerminalLostStatus` and the
  terminal-lost appointment-cancellation/estimate-followup-stop machinery
  never fire for it. `isEnteringCanceledWaitingReschedule(old, new)`
  follows the same `isEnteringX` edge-detection shape as every other
  status-transition check in this codebase (fires only on the actual
  edge, never on staying in or moving between unrelated statuses).
- **Wired into both of `routes/leads.js`'s status-write paths** (`PUT
  /:id` and `PUT /by-external/:externalRef`) exactly like the existing
  terminal-lost and Sold-welcome-email edge checks: computed alongside
  them, independent of them (neither
  `enteringTerminalLost`/`enteringEstimateFollowupStop`/`enteringSold`
  ever fires for this status, and this check never fires for theirs).
  On the actual edge, post-commit: every active appointment for the lead
  is cancelled through the EXACT SAME canonical path the terminal-lost
  transition already uses —
  `cancelActiveAppointmentsForTerminalLost(leadId, actor)` (reused as-is;
  despite its terminal-lost-specific name, its own body has nothing
  terminal-lost-specific in it — it just cancels every active appointment
  for a lead via `bookingService.cancelAppointment`). That one call
  already handles: reminder cancellation, the durable Google Calendar
  outbox cancel (so the CRM and Google Calendar stay synchronized), and
  — since the earlier "Automatic Post-Appointment QuickBooks
  Synchronization" fix above — marking any `post_appointment_estimate_syncs`
  row `canceled_obsolete`, so a cancelled appointment never produces a
  spurious post-appointment follow-up or a QuickBooks sync job retrying a
  dead appointment forever. A dedicated activity-log note
  (`logCanceledWaitingRescheduleTransition`) records the status change and
  how many appointments were cancelled (or that there was none to
  cancel), explicitly stating estimate follow-up sequences are unaffected.
- **Estimate follow-up sequences are deliberately NEVER touched by this
  status** — `lib/estimateFollowupEligibility.js#DISQUALIFYING_LEAD_STATUSES`
  does not include this status (only `Sold` + the terminal-lost set do),
  so a valid, in-progress estimate follow-up sequence keeps running
  exactly as it was. This was a explicit requirement: appointment
  cancellation alone must never cancel a valid estimate follow-up
  sequence.
- **Follow-up (`follow_up_*`) is left completely untouched** — unlike the
  terminal-lost transition (which force-clears it), a rep marking a lead
  Canceled – Waiting for Reschedule may still want the existing follow-up
  for the eventual reschedule conversation; this status's own post-commit
  step is scoped to appointment cancellation only.
- **Auto-transition back to "Appointment scheduled" on rebooking**
  (`lib/booking/bookingService.js`): both of the two appointment-creation
  code paths — `createAppointmentForLead` (the admin/rep Appointment
  editor, under its own `SELECT ... FOR UPDATE` lock) and `createBooking`'s
  lead-reuse-with-appointment branch (public capture, the Meta webhook,
  an existing lead rebooking) — check the lead's CURRENT status, read
  fresh under the same transaction, and flip it to `'Appointment scheduled'`
  ONLY when it is still exactly the `CANCELED_WAITING_RESCHEDULE_STATUS`
  literal. This is narrowly scoped and defensive: a lead a rep had
  already moved to some other status (e.g. `'Proposal Sent'`, or even
  `'Lost'`) before the new appointment's transaction commits is never
  silently overwritten back — booking an appointment for any OTHER status
  leaves that status completely untouched, exactly as it always has. The
  standard reminder-generation path for a brand-new appointment (already
  correct, unmodified by this feature) then produces the appropriate new
  reminders automatically.
- **Included in every status-enumerating surface**: the status dropdown
  (`LeadDetailModern.jsx#STATUSES`, immediately after "Appointment
  scheduled"), Kanban board column (`KanbanBoard.jsx#COLUMNS`, matching
  orange styling), drag-and-drop overlay (`DragStatusOverlay.jsx`), the
  status color token (`design-system.js#STATUS_STYLES`, distinct orange —
  `bg-orange-100 text-orange-800 border border-orange-300`), both
  status-color maps used by dashboard charts (`LeadCharts.jsx`,
  `Reports.jsx` — `#f97316`), the Leads export filter
  (`LeadsExportPanel.jsx`), the Settings page's default status list
  (`Settings.jsx#DEFAULT_STATUSES`), and the Dashboard's status filter
  dropdown (`Dashboard.jsx`). Also added to `routes/cronJobs.js`'s
  `mark-invalid-contacts` exclusion list (alongside the pre-existing
  `'Sold'`/`'Appointment scheduled'` exclusions) — an active lead waiting
  on a reschedule must never be silently reclassified as a non-actionable
  `Contact` record for lacking a valid phone/email, the same reasoning
  that already excluded `'Appointment scheduled'`.
  **Deliberately left unchanged**: `MobileDayView.jsx`'s
  `excluded`/`excludedForOverdue` arrays — those are the TERMINAL-LOST
  set (double-"l" `'Cancelled'` among them), unrelated to this new,
  active, single-"l" status; and `Reports.jsx`'s `KEY_STATUSES` (a
  deliberately curated subset for a summary visualization, not every
  status needs to appear there).
- **No DB migration needed** — confirmed via a grep of every
  `db/migrations/*.sql` file that `leads.status` carries no `CHECK`
  constraint (the two superficially-similar matches found,
  `google_contact_sync_status` and `follow_up_status`, are unrelated
  columns), so the new literal string is safe to write without widening
  any constraint.
- **No new automated customer email or SMS was added for this status**,
  per explicit instruction — the only side effects of entering it are the
  appointment cancellation (with its existing, already-tested
  reminder-cancellation/Google-Calendar-sync/post-appointment-sync-
  obsoleting behavior) and the one internal activity-log note.

Regression coverage: `test/leadStatus.test.js` (+7 — the exact literal,
never a terminal-lost status, the full `isEnteringCanceledWaitingReschedule`
edge-detection matrix including the double-"l" `'Cancelled'` non-collision
case); `test/integration/canceledWaitingReschedule.int.test.js` (new, 5
real-Postgres tests — appointment cancellation with CRM+Google Calendar
sync and activity logging, never classified as terminal-lost, the
auto-transition back to "Appointment scheduled" on rebooking, an unrelated
status completely unaffected by booking an appointment, and a lead
already moved to a different status before a new appointment's
transaction commits is never silently overwritten back);
`crm-frontend/src/lib/canceledWaitingReschedule.test.jsx` (new, 10
source-level tests — every status-enumerating surface listed above, plus
the single-vs-double-"l" spelling guard);
`crm-frontend/src/components/dashboard/LeadCharts.statusColors.test.jsx`
(updated `REAL_STATUSES` to include the new status, keeping its own
structural guard accurate). Full existing backend unit suite re-run clean
(2053 pass, 0 fail, 1 pre-existing unrelated todo) and full frontend
vitest suite re-run clean (643 pass) with every change in this section
applied; `npm run build:exit` confirmed clean.

**Found and fixed in the same pass**: the auto-transition's lead-row read
in `createBooking`'s reuse-with-appointment branch could in theory be
undefined for a synthetically-constructed caller (never in real
production, where `leadId` always refers to a row the transaction holds a
lock on, but a defensive gap all the same) — guarded with
`leadRow && leadRow.status === ...` rather than an unguarded dereference,
matching `createAppointmentForLead`'s own already-guarded
(`if (!lead) throw ...`) pattern.

## Holiday email campaign: real approved image replaces the rejected HTML/CSS recreation (December 2026)

The original Email Campaigns build (see that section above) shipped the
2026 holiday greeting as an HTML/CSS/Unicode-ornament recreation, since no
image-generation tool was available at the time. The business owner
explicitly REJECTED that design ("too childish... does not reflect the
premium, professional image of EC Construction Group") and supplied the
actual, final approved greeting as a real image file. This revision ships
that exact image, verbatim, as the email's entire visual content.

- **Image asset**: `crm-frontend/public/holiday-2026-greeting.jpg` —
  converted from the business owner's original WebP to a high-quality
  (quality 85, progressive, chroma-subsampled) JPEG purely for broad
  email-client compatibility (WebP support is materially worse in some
  desktop mail clients, classic Win32 Outlook among them) — a lossy
  format conversion only, confirmed via direct visual comparison
  (ImageMagick `identify` + a side-by-side screenshot check) to introduce
  no visible change versus the original. Served the exact same way every
  other transactional email's logo already is
  (`${CRM_PUBLIC_URL}/holiday-2026-greeting.jpg`, mirroring
  `lib/emailTemplates.js`'s own `LOGO_URL` pattern) — zero new hosting
  infrastructure, since `crm-frontend/public/*` is already served by the
  CRM's own frontend and `lib/crmUrl.js#getCrmBaseUrl()` is the one
  existing mechanism every other asset already resolves through.
- **`lib/emailCampaignHolidayContent.js`** was rewritten: `BODY_HTML` is
  now just the image inside a responsive (`width:100%;max-width:600px`),
  bordered email container, with explicit `width`/`height` attributes
  (prevents layout shift while the image loads) and real, complete alt
  text transcribing the image's own printed words (for blocked-images
  clients and screen readers). `BODY_TEXT` (the plain-text MIME
  alternative) is a faithful, word-for-word transcription of the image's
  own printed greeting — never a reworded paraphrase. The subject line is
  unchanged. The `{{compliance_footer_html}}`/`{{compliance_footer_text}}`
  injection points every other campaign template relies on at render time
  are unchanged.
- **No `{{first_name}}` personalization** — the approved image's own
  printed salutation is "Dear Valued Customer," a deliberate choice baked
  into the approved artwork itself, not a placeholder for this template to
  override.
- **Logo swap — evaluated, explicitly NOT attempted, disclosed rather than
  silently skipped**: the business owner's one authorized correction is
  replacing the image's own illustrated logo graphic with the official
  vector logo (`crm-frontend/public/email-logo.png`). This was evaluated
  (sampled the exact pixel colors of both the official logo — navy
  `rgb(3,36,87)` text, gold `rgb(208,164,75)` roofline, white background —
  and the holiday image's logo region — dark navy background, not
  perfectly uniform: pine branches, string lights and a red bow intrude at
  the edges of that band) and deliberately NOT attempted: a literal paste
  of the white-background official logo onto a dark-navy band would be
  illegible without careful recoloring, and this environment has no
  professional image-editing review step to catch a visibly botched seam
  before it ships — an unacceptable risk on a deliverable that was already
  once rejected for not looking professional enough. The image's own
  existing logo graphic already renders "EC CONSTRUCTION GROUP" correctly,
  legibly, and in the correct navy/gold/white palette — it is not a wrong
  or generic placeholder. If a literal vector-logo swap is still wanted,
  the safest path is redoing it in the original design source (wherever
  the approved artwork's own layers live), not a pixel patch applied after
  the fact.
- **`scripts/seedHolidayCampaignDraft.js`** was extended from pure
  create-if-missing to ALSO refresh an already-existing template/campaign's
  content in place when found — the script had already been run once
  against the OLD, rejected content (per the original Email Campaigns
  build), so a plain re-run would have just "reused" that stale content
  under the same name instead of updating it. The refresh path only ever
  touches a campaign still in an editable status (`draft`/`scheduled` —
  `lib/emailCampaignEngine.js#updateCampaign`'s own guard refuses anything
  else outright); any prior approval is correctly reset (new content needs
  fresh approval), and the recipient filter/snapshot is left completely
  untouched by a content-only refresh. Verified idempotent against a real,
  disposable local Postgres instance: a first run creates the
  template/campaign, a second run reports "Refreshed" rather than creating
  a duplicate, and the stored `body_html`/`subject` rows reflect the new
  content while `status` stays `draft`.
- **Visual verification performed in this environment**: the rendered
  HTML (with a stand-in compliance footer) was screenshotted via a real
  headless Chromium (Playwright) at both a 650px desktop width and a
  390px mobile width, confirming the image displays at full width,
  legibly, with no layout shift or clipping, on both. No email was sent
  to perform this check — it was a local, static HTML render only.
- **Reply-To re-confirmed intact** (unchanged by this revision; see the
  original Email Campaigns section's own Reply-To fix): `lib/emailService.js#defaultSender()`
  returns `yaron@ecconstructiongroup.com` (the real monitored company
  inbox, never a no-reply address), threaded through
  `lib/emailCampaignEngine.js`'s `sendTestEmails`/`drainCampaignQueue` as
  `replyTo`, and written as a real `Reply-To:` MIME header by
  `lib/gmailSender.js#buildMime`.
- **STILL REQUIRES the user's own participation, genuinely not
  verifiable from this environment**: an actual test-email send and a
  real reply received in the Gmail inbox. Per the business owner's own
  explicit instruction, a mocked Reply-To assertion is not sufficient
  proof — only a live round trip (send a test email via the CRM's Email
  Campaigns "Send Test" action, then physically reply to it from an
  outside mailbox and confirm the reply lands in
  yaron@ecconstructiongroup.com's Gmail inbox) satisfies this
  requirement, and this environment has no mailbox of its own to perform
  that round trip. This is the one remaining action before customer
  sending can be considered fully verified, alongside the business
  owner's own final visual approval of the rendered email and the exact
  recipient count/list.

Regression coverage: `test/emailCampaignHolidayContent.test.js` (new, 9
tests — the image is referenced and the old recreation's markers are
gone, the asset exists on disk as a real non-trivial JPEG, it's served
through the standard `CRM_PUBLIC_URL` pattern, explicit width/height +
responsive style + real alt text, alt/plain-text faithfully transcribe
the approved wording, no `{{first_name}}` token, the compliance-footer
injection points are intact, the subject is unchanged and non-promotional,
module metadata unchanged so the existing seeded row is found and
refreshed rather than duplicated). Full existing backend unit suite
re-run clean (2062 pass, 0 fail, 1 pre-existing unrelated todo) and the
full `emailCampaigns.int.test.js` real-Postgres suite re-run clean (12/12)
with this change applied.

## Open, known-limitation items

- **Google Contacts automatic sync** — the original `routes/publicCapture.js`
  missing-`pool` `ReferenceError` (a prior session's fix, still valid) only
  covered ONE of several gaps found in a later, deeper pass. Confirmed and
  fixed in that pass (see `test/googleContactsReconciliation.test.js`):
  (1) `routes/metaWebhook.js` (Meta/Facebook Lead Ads) created leads without
  ever enqueueing contacts sync, in either its with-appointment or lead-only
  branch — leads from that source never synced at all; (2) the legacy
  `PUT /by-external/:externalRef` upsert route never enqueued either, on
  create or update; (3) **`PUT /:id`, the canonical "Edit Lead" endpoint,
  never re-enqueued sync when a lead's contact fields were edited after
  creation** — a lead was only ever synced ONCE, at creation, so a later
  phone/email/name correction left its Google Contact permanently stale
  with no automatic path to fix it (only the manual per-lead "Sync Now"
  button in `GoogleContactSyncPanel.jsx` could force a re-sync). This is the
  most likely source-level explanation for a lead whose CRM record looks
  correct but whose Google Contact/caller-ID never reflects a later
  correction. (4) `lib/googleContactsClient.js#findContact`'s phone match
  compared digit strings with `.includes()` in a way that only matched when
  the stored contact had at least as many digits as the incoming
  `+1XXXXXXXXXX`-normalized lead phone — a contact stored as a bare
  10-digit number (common for anything a human typed in without a country
  code) would never match, risking a duplicate contact instead of an
  update; fixed to compare the last 10 digits of each side. All four are
  fixed; `lib/googleContactsOutbox.js#enqueueContactSync` was also hardened
  to be genuinely idempotent (it previously inserted an unconditional new
  outbox row on every call) and to flip the lead's own
  `google_contact_sync_status` to `'pending'` on enqueue so a stale
  `'synced'`/`'error'` status is never shown while a fresh sync is
  outstanding. Migration `2026-38` adds `google_contact_synced_at`
  (written only on a real sync success, unlike `updated_at`) so
  reconciliation can detect a lead edited after its last successful sync.
  `scripts/reconcileGoogleContacts.js` classifies every lead with a phone
  or email into CONFIRMED_SYNCED / MISSING / FAILED_RETRYABLE / PENDING /
  STALE / CANNOT_VERIFY and, only with `--enqueue`, queues the ones that
  need it — it never calls the Google API directly. **Not yet verified
  against live production data or the live Google Contacts API** (no
  outbound network access in the environment these fixes were written in)
  — running `scripts/reconcileGoogleContacts.js` (report-only first, then
  `--enqueue` if warranted) against production, and checking a real device
  for the caller-ID fix, remains an open, live-environment verification
  step, not a code-level one.
- **`test/invoiceTemplateParity.test.js`** and
  **`test/railwayEmailSender.test.js`** — both structurally test comparison
  against `base44/functions/...` and `base44/shared/...` source files that
  no longer exist (correctly deleted with Base44's retirement, must not be
  recreated). Both now skip cleanly with a clear explanation instead of
  crashing; they should eventually be rewritten as self-contained
  regression tests (like `test/reminderParity.test.js`) or formally
  retired — this is tracked, not urgent.
- **`test.todo('CALENDAR: CalendarSyncPanel states are mutually
  exclusive', ...)`** in `test/systemWideRepair.test.js` — a real,
  narrow display-state question (can `isPending` and `isFailed` both be
  true briefly via the independent `queueRecord?.status` check) that needs
  a product decision, not a mechanical fix. Calendar sync is currently
  healthy; this was deliberately left as a tracked `todo` rather than
  either silently dropped or used as a reason to change working
  Calendar-adjacent UI code without confidence.

## Frontend conventions

- Three styling systems currently coexist: shadcn/ui primitives
  (`crm-frontend/src/components/ui/`), a custom composed layer
  (`crm-frontend/src/components/DesignSystem/`), and raw token-string
  exports (`crm-frontend/src/lib/design-system.js`). New work should use
  `components/DesignSystem/` built on `components/ui/` primitives — do not
  add new raw Tailwind strings or new `lib/design-system.js` token exports.
  This is a known, tracked inconsistency (visible even within a single file
  like `pages/Dashboard.jsx`, which currently mixes all three
  conventions), not a deliberate pattern to extend.
- `NAV_ITEMS_ALL` and `NAV_ITEMS_SALES_REP` in `Layout.jsx` are currently
  identical — role-based nav differentiation was scaffolded but never
  finished. Do not assume either array reflects a deliberate design
  decision.
- Before adding a new route in `App.jsx`, add it to the relevant
  `NAV_ITEMS_*` array in the same change — `/my-day`, `/automations`, and
  `/estimates` are currently routed but unreachable from any navigation, a
  known, tracked gap.
- The sidebar logo is a hardcoded local static asset (`Layout.jsx`,
  `/logo-dark.jpg`) with an explicit comment noting a prior DB-driven logo
  attempt broke in production and was reverted. Any future attempt to make
  branding configurable per company must account for why that failed
  (likely a missing fallback/cache-busting strategy) rather than repeating
  it blindly.

## Multi-company direction

Target: **one shared codebase, one separate deployment (Railway project +
Postgres + secrets) per company** — NOT shared-database multi-tenancy. The
schema has zero tenant-scoping columns today (confirmed: no `company_id`/
`tenant_id`/`org_id` anywhere in `db/migrations/*.sql`), and the known
authorization gaps documented above would become cross-company data leakage
risks under a shared-DB model — per-deployment isolation avoids that
entirely. The prerequisite for onboarding a second company is consolidating
today's ~20+ files of hardcoded company identity (domain, admin emails,
timezone, office location, branding — see "Development rules" above) into a
single configuration surface, backed by a `company_settings` row and a
corresponding admin-facing "Company Setup" UI, built together as one
feature — not attempted while onboarding an actual second company.

## Verification requirements

Before claiming any change is "production-ready," verify against actual
executable code and, where possible, actually run it — this repository has
demonstrated multiple cases where documentation, comments, or even test
file names claimed something was true or covered when it wasn't (a
`base44.app` frontend URL claimed alongside a "zero Base44" claim; several
test files that silently never ran at all due to a missing `node:test`
import, undetected until this session; a production build that had been
silently broken for 15+ commits). Reconcile docs against code, and code
against an actual run of it, before trusting either.

## Base44 prohibition

Do not use, restore, recommend, or design any Base44 dependency in new
work — as runtime, backend, frontend, API, SDK, auth, storage, database,
worker, cron, integration, deployment mechanism, or fallback/migration
bridge. Base44-referencing comments and legacy column names (e.g.
`legacy_base44_id`, `base44_entity_map`) document what was replaced or keep
historical data readable; they are not live integration points.

## QuickBooks-protection audit of the Email Campaigns feature (December 2026)

**User concern**: after the Email Campaigns P0 middleware-scoping incident
(see "SEVERE production incident" above), the business asked for a full
audit of whether anything in the Email Campaigns implementation actually
touched QuickBooks, and for QuickBooks to be completely isolated from
general email campaigns going forward.

**Confirmed via `git show --stat`/`git diff` on every Email Campaigns
commit (`0152d07`, `d57a0ce`, `3c68f48`, and the P0 fix `6a616b2`), not
assumed**: the ENTIRE feature's file list contains exactly one textual
reference to "QuickBooks" anywhere — a code comment in
`routes/emailCampaigns.js` explaining which *other*, unrelated routers the
P0 bug was blocking (QuickBooks's cron among them), never a dependency,
call, or import. The P0 fix itself is a single line
(`router.use(requireAuth)` → `router.use(['/email-campaigns',
'/email-campaign-templates'], requireAuth)`) — it never touched any
`lib/qb*.js` file, `server.js`'s QB cron/route sections, a QB migration, a
credential, a token, or an environment variable. **Nothing needed to be
reverted** — the fix is exactly as narrow as it should be.

**Accounting-integrity verification, via live Railway production logs
(not assumed)**: pulled the full incident window
(`2026-12-08T23:30Z`–`2026-12-09T20:45Z`, ~21 hours) for every QB-adjacent
cron/webhook:
- **QB Inbound Reconciliation** (Invoice/Payment CDC sync): every failed
  tick 401'd in Express middleware *before* any database call — zero
  writes attempted. The cursor simply didn't advance; the first successful
  tick after the fix (`20:45:10Z`) resumed with the identical shape as
  every tick before/after (`invoices_upserted=1 payments_upserted=1`). A
  21-hour gap is nowhere near QuickBooks CDC's 30-day lookback cap, so
  nothing was missed.
- **QB Estimate Sync cron** (`[qb-cron]`/`[qb-sync]`): confirmed via code
  read to be an in-process function call, never an HTTP self-call — it was
  **never affected by the bug at all**, and live logs confirm it ran every
  15 minutes throughout the entire incident with zero interruption
  (`matched 24 ... errors 0` on every tick).
- **QuickBooks webhook**: two real Intuit webhook deliveries WERE rejected
  with 401 during the window (`03:46:57Z`, `17:46:56Z`, confirmed via HTTP
  log). This is a genuine, confirmed impact — but the webhook's only job is
  to trigger an early rescan; the always-running Estimate Sync cron
  (unaffected) and the Inbound Reconciliation cron (fully caught up via
  CDC) are the documented authoritative recovery paths, so no data was
  lost — at most two changes landed on the next scheduled tick instead of
  near-instantly.

**Conclusion: no QuickBooks financial record was modified, and no
estimate/invoice/payment/customer record was lost or duplicated by this
incident.**

### Pre-existing, UNRELATED finding: 15 duplicate `qb_estimate_id` rows in `handoff_estimates`

While investigating the above, production logs
(`[qb-sync] N handoff_estimates rows already share qb_estimate_id=X —
pre-existing duplicate, not created by this tick. Using the most recent.`)
surfaced that 15 distinct `qb_estimate_id` values currently have more than
one `handoff_estimates` row (two each for ids 41, 46, 48, 71, 72, 78, 100 —
`100` and a few others have as many as 15 duplicate rows; 2 each for 473,
489, 493, 500, 628, 631, 633, 642, 674, 675, 677, 678, 679, 681). **This
condition is confirmed pre-existing and entirely unrelated to Email
Campaigns or its P0 bug** — the identical set of duplicate ids with the
identical counts was already present in production logs on **December 7,
2026**, a full day before Email Campaigns ever deployed.

The existing sync code (`server.js#runQbEstimateSyncInner`) already
self-diagnoses this (the log line above) and handles it safely — it always
picks the most-recently-updated row as the one to update, never corrupts
matching, and estimate sync continues to report `errors 0` on every tick.
**Per explicit instruction, this is documented for future investigation
only — no record has been deleted, merged, or modified.** A likely next
step (not performed here) would be a read-only audit script, in the
established `scripts/audit*.js` report-first convention, that lists every
affected `qb_estimate_id`, its duplicate rows' `lead_id`/`match_method`/
`created_at`, and whether any already have DIVERGENT lead attributions
(the higher-risk case, versus two rows that happen to agree) before any
`--apply`-gated cleanup is considered.

## Email Campaigns: Google Contacts recipient source (December 2026)

Per explicit business request, following the QuickBooks-protection audit
above: general Email Campaigns must reach the CRM's **entire** business
contact database, not only CRM leads — explicitly including every contact
reachable through this installation's existing, already-authorized Google
Contacts / Google People API integration, **with zero QuickBooks
involvement of any kind** (confirmed: no file this feature touches
references QuickBooks at all).

- **No new Google permission was requested or needed.** The existing
  domain-wide-delegation service account
  (`lib/googleContactsClient.js#getAccessToken`, `GOOGLE_SERVICE_ACCOUNT_KEY`
  + the `https://www.googleapis.com/auth/contacts` scope — the SAME grant
  the existing per-lead contact sync already uses) already covers reading:
  `people.connections.list` is a GET, and the `contacts` scope is a
  superset that includes read access. `lib/googleContactsBulkFetch.js`
  (new) adds exactly one function, `listAllContacts(subEmail)` — a
  paginated `people.connections.list` call, reusing the existing
  `getAccessToken` verbatim, never a new auth path. **Strictly read-only**:
  this file calls no Google write-verb endpoint at all, confirmed by a
  source-level regression guard (`test/googleContactsBulkFetch.test.js`).
- **Which Google account(s) are actually read — answered explicitly,
  never silently assumed to be one account**: this CRM's existing per-lead
  Google Contacts sync (`lib/googleContactsOutbox.js`) does NOT write every
  contact into one shared mailbox — it impersonates each lead's OWN
  ASSIGNED REP via domain-wide delegation, falling back to
  `GOOGLE_CONTACTS_SUB` only for an unowned lead. So this business's real
  Google contact data is, by this CRM's own pre-existing design, spread
  across every active rep's individual Workspace mailbox — reading only
  one account would silently miss everything that synced into a rep's own
  Contacts. `lib/emailCampaignGoogleContacts.js` (new) therefore queries:
  every ACTIVE `owners` row's email (the same authoritative rep list every
  other CRM feature already uses) PLUS the configured `GOOGLE_CONTACTS_SUB`
  fallback mailbox, deduplicated. `getMailboxStatuses()` reports each
  mailbox INDIVIDUALLY (reachable or not, and its real contact count) via a
  new, admin-gated, on-demand endpoint
  (`GET /api/v1/email-campaigns/google-contacts-status`) and CRM panel
  ("Check Google Accounts") — a mailbox lacking domain-wide-delegation
  access reports `contacts_scope_not_configured` individually, never
  silently hidden behind a healthy-looking aggregate, and one unreachable
  mailbox never hides the contacts of another that works.
- **Three simple recipient-source options**, exactly as requested: "All
  Contacts — CRM + Google Contacts" (default, `source: 'both'`), "CRM
  Contacts Only" (`source: 'crm'`), "Google Contacts Only"
  (`source: 'google'`) — stored in the existing `recipient_filter.source`
  field (default `'both'` when unset, so every pre-existing campaign keeps
  working unchanged). `source: 'crm'` never calls Google at all (confirmed
  by a dedicated test); `source: 'google'` never queries the `leads` table
  at all.
- **Combine and deduplicate by normalized email, CRM wins an overlap**:
  `lib/emailCampaignRecipients.js#resolveCandidates` merges the CRM-leads
  query and the Google-contacts aggregate into one list, deduplicated by
  lowercased email — a contact that is BOTH a CRM lead and someone's
  Google Contact keeps the CRM record (richer, real lead data: status,
  region, project type) and the Google copy is counted as an eliminated
  duplicate, never a second row.
- **All CRM lead statuses are included, unconditionally, by design that
  already existed**: `scope: 'all_leads'` has zero status filtering in its
  SQL (`buildCandidateQuery`) — Sold, Lost, Closed Lost, DNQ, New, every
  status is already eligible; this needed no code change, only
  confirmation via direct code read.
- **Schema change required, and why** (`db/migrations/
  2026-95-email-campaign-google-contacts.sql`): `email_campaign_recipients.lead_id`
  is now nullable (a Google-only contact has no CRM lead to reference at
  all), with new `source` (`'crm'|'google'`), `google_resource_name`, and
  `google_source_mailbox` columns (diagnostic only — never used for
  matching). The table's uniqueness moved from `(campaign_id, lead_id)` to
  `(campaign_id, lower(email))` — email is the real identity/dedup key
  across both sources, and two NULL `lead_id` rows would never have
  collided under the old constraint. **Consequence**: because only ONE row
  per email can now ever exist, a duplicate loser (whichever source it
  came from) is no longer itself a separate, visible persisted row the way
  a CRM-only duplicate used to be — a new
  `email_campaigns.recipient_build_summary` JSONB column captures the raw
  per-source counts and the eliminated-duplicate count at build time
  instead (since the persisted table only ever holds deduped survivors),
  surfaced by the existing `getRecipientCounts()` function as
  `crm_count`/`google_count`/`duplicate_count`/`excluded_count`/
  `final_count` — exactly the "CRM contact count / Google contact count /
  Duplicate count / Excluded count / Final unique eligible recipient
  count" breakdown requested, shown before every send alongside the full
  recipient list (now with a visible Source column, CRM vs. Google).
- **Existing safeguards continue to apply automatically, unchanged**:
  suppression/unsubscribe/hard-bounce checks, invalid-email exclusion, and
  manual per-recipient exclusion all run over the COMBINED list identically
  regardless of source — a Google-sourced recipient who previously
  unsubscribed from a campaign is suppressed exactly like a CRM lead would
  be, with zero source-specific carve-out.
- **No Google Contact is ever created, modified, or deleted by this
  feature** — confirmed by source-level guards in both
  `test/googleContactsBulkFetch.test.js` and
  `test/emailCampaignGoogleContacts.test.js` asserting neither file ever
  references a Google People API write method.

Regression coverage: `test/googleContactsBulkFetch.test.js` (6 — pagination,
email-only filtering, the `CONTACTS_SCOPE_NOT_CONFIGURED` passthrough, an
API-level failure's clear error message, the page-count safety cap, and the
read-only source guard); `test/emailCampaignGoogleContacts.test.js` (7 —
the configured-mailbox list including dedup with the fallback, the
no-active-owners-fallback-alone case, per-mailbox status reporting with one
unreachable account never hiding another, cross-mailbox aggregation/dedup,
a mailbox failure never dropping other mailboxes' contacts, and the
write-method source guard); `test/emailCampaignRecipients.test.js` (rewritten
for the new `{results, summary}` return shape — CRM-only/Google-only/both-
source resolution, the cross-source dedup with CRM winning, the persisted
build-summary shape, and the extended `getRecipientCounts` fields);
`test/integration/emailCampaigns.int.test.js` (+3 new real-Postgres/real-HTTP
tests — a Google-only build persisting a nullable-`lead_id` row with the
correct `source`/`google_resource_name`/`google_source_mailbox`, a CRM+Google
overlap resolving to one CRM-sourced row with the duplicate correctly
counted, and the `google-contacts-status` endpoint's admin gating and
per-mailbox reachability — plus the 2 pre-existing tests updated for the
new email-based uniqueness, since a duplicate loser is no longer a
separate persisted row). `crm-frontend/src/pages/EmailCampaignDetail.test.jsx`
(+5 — the CRM/Google/Duplicate/Excluded/Final breakdown tiles, the 3-option
source selector defaulting to "both" and sending the right filter value on
rebuild, the on-demand (never auto-fetched) Google Contacts status panel
and its per-mailbox reachability display, the panel being hidden entirely
for CRM-only, and the recipient table's new Source column). Full backend
suite (2078 pass, 0 fail, 1 pre-existing unrelated todo) and full frontend
suite (638 pass) re-run clean with every change in this section applied;
`npm run build:exit` confirmed clean.

## Boot-time holiday-campaign seed silently reverted an approved/scheduled campaign (December 2026, fixed)

**Production incident**: the real holiday campaign was approved and
scheduled for Dec 10, 9:00 AM Pacific, then found reverted to an
unapproved draft (1,031 recipients, 0 sent / 0 failed) after an unrelated
routine deploy.

**Root cause, confirmed via live Railway boot logs across three deploys**:
`lib/seedHolidayCampaignDraft.js#ensureHolidayCampaignSeeded` runs on every
server boot and unconditionally called `emailCampaignEngine.updateCampaign()`
whenever the existing campaign's status was `draft` **or** `scheduled` —
but `updateCampaign()` always resets status back to `draft` and clears
`approved_by`/`approved_at`/`scheduled_at`, regardless of whether the
content being written actually changed. Each routine deploy silently
wiped any approval/schedule the user had set since the last one.

**Verified no email was ever sent**: `updateCampaign()` refuses to run
against a non-editable status (`sending`/`completed`/`cancelled`); the
boot-time refresh call that reverted the campaign succeeded without
hitting that refusal — proof the campaign was never promoted past
`draft`/`scheduled` at any point. 0 sent / 0 failed, as shown live in the
CRM, was accurate.

**Fix**: the seed now only ever auto-touches a campaign whose status is
exactly `draft`. Scheduling or sending always sets `approved_by`, so
anything beyond plain `draft` means a human already confirmed it — left
**completely untouched forever** from that point on, even if the template
content later changes (a genuine content change to an already-approved
campaign must go through a human editing it by hand in the CRM, which
correctly demands fresh approval). Also skips the write entirely when
content hasn't actually drifted (byte comparison of subject/body_html/
body_text/preheader), removing unnecessary churn. Recipients, approval,
schedule, and delivery progress were never affected by this seed either
way, by construction — only the status/approval fields it itself wrote.

Regression coverage: `test/seedHolidayCampaignDraft.test.js` (+3 — a
`scheduled` campaign with drifted content is never touched; `sending`/
`completed`/`cancelled` are still never touched; a `draft` campaign with
identical content triggers zero writes). Full backend suite re-run clean.

## CRM-generated branded estimate PDF, replacing the raw QuickBooks PDF (December 2026)

**Follow-up to the "stuck Saving PDF..." fix above**: once View/Download
started working, the document itself was still QuickBooks' own generic,
unbranded PDF. This replaces it with a PDF the CRM generates itself from
the QuickBooks Estimate's real data — logo, navy/gold branding, CSLB
license number, and company contact info — while every financial and
contractual figure still comes directly from QuickBooks.

- **`lib/brandedEstimatePdf.js`** (new): `fetchFullQbEstimate()` replaces
  the old raw-PDF-fetch call with a single, cheaper, read-only
  `GET /estimate/:id` (plain JSON) through the SAME canonical,
  circuit-breaker-protected `qbApiRequest` path every other QuickBooks call
  in this codebase uses — QuickBooks remains the one accounting data
  source; no write path, template, credential, or sync logic was touched.
  `extractEstimateDetail()` is a pure function that normalizes the raw
  Estimate object (line items, quantities, prices, discount, tax, total,
  bill/project address, customer-facing `CustomerMemo` as "Notes & Terms" —
  never the internal `PrivateNote`) — a field QuickBooks doesn't carry for
  a given estimate is simply omitted, never invented or guessed.
  `renderBrandedEstimatePdf()` draws the actual PDF via `pdfkit` (a new,
  pure-JS dependency — no native binaries, no headless browser needed).
  `fetchLogoBuffer()` fetches the existing official logo asset
  (`crm-frontend/public/email-logo.png`, served the same way every other
  branded email in this codebase already references it) over HTTP with a
  5-second bounded timeout — a failure degrades to a text-only header,
  never blocks PDF generation.
- **`lib/estimatePdfSync.js`** (modified): `fetchAndStoreEstimatePdf()`'s
  internals now fetch the Estimate JSON, render the branded PDF, and store
  the result — the function's signature, callers (`server.js`'s cron and
  the manual "Save PDF"/"Retry PDF" button), R2 storage key scheme,
  `pdf_status` lifecycle, and the authenticated `GET /:id/pdf` serving
  route are all completely unchanged. Every failure branch still writes a
  terminal status; the circuit-breaker-open skip is still never treated as
  a real failure.
- **`company_settings.contractor_license_number`** (new column, migration
  `2026-96`, additive and nullable): the one new piece of configuration
  this needed. Seeded for EC's own row with the given value (California
  CSLB #1132619); exposed via `lib/companyConfig.js`, editable through the
  existing Company Settings admin API/UI
  (`crm-frontend/src/components/CompanySettingsTab.jsx`).
- **A real PDFKit footer bug found and fixed while building this**:
  PDFKit auto-adds a silent, otherwise-blank extra page the instant any
  `.text()` call's target y falls within the page's bottom margin band —
  true even for an explicit (x, y) call. Drawing the footer (page number,
  company name/website) on every page required temporarily zeroing
  `doc.page.margins.bottom` around those two calls only, then restoring
  it — confirmed by rendering and visually inspecting (via `pdftoppm`)
  both a one-page and a multi-page sample before and after the fix.
- **Not independently re-verified against Deena Novak's real production
  estimates from this environment** (no production database/QuickBooks
  access here) — the full pipeline (fetch real Estimate JSON → render →
  upload → serve) is proven end-to-end against a real, disposable Postgres
  instance with only the QuickBooks HTTP call faked at its exact boundary.
  Confirming the rendered PDF for Deena Novak's actual estimates in the
  live CRM is the remaining operator verification step.

Regression coverage: `test/brandedEstimatePdf.test.js` (17 — the QB-fetch
wrapper's success/circuit-open/failure/malformed-response branches; the
extraction logic's full line-item/discount/tax/address/memo handling and
its never-invent-missing-data guarantee; the formatting helpers; a real,
unmocked PDF render proving a valid single-page output with no logo, a
correct multi-page split with no phantom blank page from the footer bug
above, and no throw on a content-free estimate);
`test/estimatePdfSync.test.js` (rewritten, 7 tests — success through the
new render pipeline, the circuit-breaker skip, a QB-fetch failure, a
render failure, storage-not-configured, and no-qb-estimate-id, all still
ending in the correct terminal status); `test/integration/handoffEstimatePdf.int.test.js`
(updated — the end-to-end test now feeds a real Estimate JSON shape and
asserts a real, valid `%PDF-`-prefixed buffer was uploaded, run against a
real disposable Postgres instance including a real `company_settings`
lookup). Full backend suite re-run clean (2117 pass, 0 fail, 1 pre-existing
unrelated todo); `npm run build:exit` confirmed clean after the
`CompanySettingsTab.jsx` edit.

## Company-wide email deliverability audit (December 2026)

**Scope**: every sender claiming `@ecconstructiongroup.com` — Google
Workspace staff mailboxes (office, Michelle, Yaron, every rep), this CRM's
own Gmail-API sends (reminders, estimate follow-ups, email campaigns), and
any third-party service (QuickBooks, SignNow) that might send mail
claiming our domain. Driven by live DNS evidence (queried via a throwaway
Railway Function, since this environment's own egress is allowlisted and
does not reach `dns.google`/registrar lookup tools directly — Railway's
network has no such restriction), never assumed.

**Findings, confirmed live**:
- **SPF**: `v=spf1 include:_spf.google.com ~all` — correctly configured
  for Google Workspace sending. Soft-fail (`~all`), not hard-fail
  (`-all`) — a real hardening opportunity once confident every legitimate
  sender is covered, but changing this requires the domain's own DNS
  registrar access (this environment has none) — a recommendation, not
  something fixed here.
- **DKIM**: a valid 2048-bit RSA key is published at
  `google._domainkey.ecconstructiongroup.com` — Workspace DKIM signing is
  active and correctly configured.
- **DMARC**: `v=DMARC1; p=none; rua=mailto:yaron@ecconstructiongroup.com`
  — exists, and the `rua=` aggregate-report mailbox is already correctly
  pointed at Yaron's own inbox. **`p=none` means DMARC is MONITOR-ONLY —
  it provides zero actual enforcement against domain spoofing.** This was
  the single most significant gap found: authentication (SPF/DKIM) is
  sound, but the policy that would act on a failure is not engaged.
  Moving to `p=quarantine` then `p=reject` is the real fix, staged, once
  the aggregate reports (see below) confirm no legitimate sender would be
  broken — again, a DNS change requiring the user's own registrar access.
- **MX**: standard, correct Google Workspace records. No gap.
- **SignNow/QuickBooks**: neither sends mail claiming to be FROM
  `@ecconstructiongroup.com` — both send transactional mail from their own
  verified sending domains (SignNow notification emails display the
  CRM's SignNow-account user as an in-app attribution field, never as the
  actual SMTP header/envelope sender). No SPF/DKIM coverage is needed for
  either on our domain's behalf; `lib/dmarcReportMonitor.js`'s own
  ingested evidence (see below) is the live, ongoing confirmation of this
  — any sender that ever DOES claim our domain shows up there by
  construction, third-party or not.
- **Conclusion on the holiday-campaign bounce/deliverability concern**:
  since SPF/DKIM/DMARC authentication is already fundamentally sound,
  the 122+ invalid/bounced addresses from the holiday campaign (see the
  email-suppression section elsewhere in this document) were a
  recipient-list-quality issue, not a DNS/authentication gap — consistent
  with the existing, working hard-bounce suppression/detection
  infrastructure (`lib/emailSuppression.js`, `lib/emailBounceDetection.js`,
  `lib/emailSuppressionAlerts.js`, already built and in production) being
  the correct existing tool for that problem, reused rather than rebuilt.

**New: `lib/dmarcReportMonitor.js`** — closes the actual "centralized
monitoring... early detection of deliverability issues" requirement using
evidence that was ALREADY arriving, unread, at `rua=`'s target mailbox.
Every major receiving provider (Gmail, Yahoo, Microsoft, etc.) already
emails a periodic XML aggregate report there, for EVERY message anywhere
on the internet claiming our domain — this is genuinely company-wide
(every sender, not just one mailbox) and genuinely free (DMARC's own
already-published `rua=` tag, not a new subscription). Mirrors
`lib/emailBounceDetection.js`'s already-production-proven, checkpointed
`users.history.list` Gmail poll (same `gmail.readonly` scope already
granted — no new OAuth consent needed), scanning every label (not just
INBOX) for the standard RFC 7489 "Report domain: ..." subject shape.
Decompresses the report's `.zip` (a dependency-free, End-Of-Central-
Directory-based single-entry ZIP reader — Google's report shape) or
`.xml.gz` (Node's built-in `zlib.gunzipSync`) attachment, parses the
narrow, well-known DMARC aggregate XML schema via targeted regexes (never
a general XML parser — unnecessary and unavailable as a dependency for
this fixed, standardized shape), and stores one row per `<record>` block
(`dmarc_aggregate_records`, `UNIQUE(report_id, source_ip, header_from,
dkim_result, spf_result)` — a redelivered report email never double-
counts) via `db/migrations/2026-101-dmarc-aggregate-report-monitoring.sql`.
A report whose attachment can't be decompressed/parsed is recorded in
`dmarc_report_unparsed` for manual review — never silently dropped, never
guessed, mirroring `email_bounce_unparsed`'s established convention.

**Never auto-remediates.** This module only reads already-arriving
reports and stores evidence — it never changes DNS, SPF, or the DMARC
policy itself; those are real, consequential registrar-level decisions
only the user can make. Its one active behavior:
`checkAndAlertDoubleFailures()` (called at the end of every poll tick)
finds any source IP with a sustained (>= 5 messages in the last 30 days)
genuine double-authentication-failure (BOTH SPF and DKIM failed) for our
domain and alerts staff ONCE PER IP PER DAY via the existing
`SYSTEM_FAILURE` staff-broadcast category (`lib/notificationPreferences.js`
— same mechanism `lib/emailSuppressionAlerts.js`/
`lib/monitoring/alertDispatcher.js` already use, so Michelle's single-
category policy correctly excludes her with zero new person-specific
logic) — flagging it for human review (legitimate sender needing SPF
coverage vs. a genuine spoofing attempt) rather than silently guessing
either way.

Wired into the SAME reminder-worker cron tick as
`emailBounceDetection.pollForBounces`/`estimateFollowupReplyDetection.pollForReplies`
(`reminderWorker.js`), own checkpoint, own try/catch — a failure here
never fails the reminder/phone/task/estimate-followup passes.
`DMARC_REPORT_MONITORING_DISABLED=true` is the emergency off-switch
(enabled by default, like bounce detection — this feature only ever
reads and alerts, carrying none of the customer-facing blast radius that
normally requires an opt-in gate in this codebase). Surfaced in System
Health as a new `dmarc_monitoring` card (`lib/systemHealthChecks.js`) —
checkpoint health + a rolling 30-day aligned-pass/double-fail summary,
never a secret or DNS value.

**Operator actions — require the user's own DNS registrar access, not
performable from this environment**:
1. (Recommended, once confident) Tighten SPF from `~all` to `-all`.
2. (Recommended, staged) Move DMARC from `p=none` to `p=quarantine`, then
   eventually `p=reject`, once `lib/dmarcReportMonitor.js`'s own ingested
   evidence (System Health's DMARC Monitoring card, or a direct query of
   `dmarc_aggregate_records`) confirms no legitimate sender would be
   broken by enforcement.
3. (Optional, free, zero-risk) Add MTA-STS/TLS-RPT DNS records
   (`_mta-sts.ecconstructiongroup.com`, `_smtp._tls.ecconstructiongroup.com`)
   for additional transport-security hardening and reporting — not
   required, not yet added.
4. (Optional, free) Enable Google Workspace Postmaster Tools
   (postmaster.google.com) for the domain — a genuine, official,
   zero-cost Google dashboard for domain-level spam-rate/reputation
   monitoring, complementary to (not a replacement for) the DMARC
   monitor above. Requires the user's own Workspace admin login — cannot
   be performed from this environment.

**Not verifiable from this environment**: true inbox placement at any
receiving provider (no seed-list test accounts at other providers
available here) — the DMARC aggregate evidence above is strong,
real-world authentication proof, but is not literally "did it land in
the inbox vs. spam folder," which no API this codebase has access to can
answer. The first several real aggregate reports ingested by
`dmarcReportMonitor.js` after this deploys are the concrete next
verification step — check System Health's DMARC Monitoring card in a few
days once reports have had time to arrive.

Regression coverage: `test/dmarcReportMonitor.test.js` (17 — subject/
sender pattern matching, MIME attachment-part discovery, a full ZIP
round-trip against a real hand-built single-entry Deflate ZIP buffer, a
`.gz` round-trip, a bare `.xml` passthrough, full DMARC XML parsing
including the double-fail detection shape, malformed-XML/missing-field
safety, and the checkpoint health-status matrix). Full existing backend
suite re-run clean (2309 pass, 0 fail, 1 pre-existing unrelated todo)
with this module wired into `reminderWorker.js` and
`lib/systemHealthChecks.js`.

### Follow-up (December 23, 2026): outbound address gate widened

Recent bounces showed undeliverable addresses still reaching Gmail after the
`hubspot.local` fix: a misspelled consumer domain, a domain that does not
exist, and placeholder addresses. `lib/emailSuppression.js#isSuppressed` —
the one gate inside `emailService.send()` every email passes through — now
blocks, before any send attempt, and records as a suppression (lead flagged,
queued campaign sends cancelled, follow-up sequences stopped, exactly as a
real hard bounce):
- `structuralInvalidReason()` (pure): the `hubspot.local` placeholder,
  malformed addresses, reserved names (`.local`, `.test`, `.invalid`,
  `.example`, `.localhost`, `.internal`, `example.com/net/org`) and a short,
  explicit list of well-known misspellings of the big consumer providers
  (the detail names the likely correction for staff).
- `domainHasNoMailServer()`: a definitive DNS answer of "does not exist"
  (NXDOMAIN) or "no MX and no address record", confirmed by a second
  lookup. Timeouts/SERVFAIL fail OPEN; the big providers and our own domain
  are never looked up; answers cached 12 h; never runs under `node --test`
  without an injected resolver; off-switch
  `EMAIL_DOMAIN_DNS_CHECK_DISABLED=true`.

Mailbox-modification audit (same date): neither this CRM (`gmail.send` +
`gmail.readonly`) nor the website (`gmail.send`) holds a Gmail scope that can
move, label, archive, trash or delete mail, and no code calls
modify/trash/delete/filter APIs. Mail found in the owner's Trash was moved
there by something outside both codebases.
Regression coverage: `test/emailSuppression.test.js` (+6).

## Email campaign safety hardening + DMARC self-scheduling backfill (December 24, 2026) — workstream closed, three items remain genuinely open

Direct follow-up to the December 23 holiday-campaign bounce audit above.
Two PRs, both merged and deployed to production, both independently
verified against real production data and real production traffic after
deploy (not merely unit-tested) — see "Production verification performed"
below. This section is the closing record for this workstream; the three
items explicitly NOT resolved are called out at the end and must not be
treated as done until the browser-enabled session (which has Google
Workspace Admin Console / DNS access this CRM session does not) completes
its own part.

### What shipped

**PR #148 — build-time placeholder exclusion + the original circuit
breaker.** `lib/emailCampaignRecipients.js`'s recipient-snapshot builder
now runs the same `emailSuppression.structuralInvalidReason()` check the
final send gate already used, so a synthetic `@hubspot.local` (or other
reserved-domain) address is excluded the moment a campaign's recipient list
is built — never reaches Gmail at all, rather than being refused at the
last second. The first version of the auto-suspend breaker shipped in this
PR used a single generic 30% failure-rate threshold — explicitly
superseded by PR #149 below, since the business's own reference point (the
Dec 14 campaign's ~26% confirmed permanent-bounce rate) would not have
tripped it.

**PR #149 — the real campaign-protection thresholds, requested explicitly
after reviewing PR #148's own numbers.** `lib/emailCampaignEngine.js`'s
breaker is now built around TWO independent signals, both evaluated after
every single send attempt inside `drainCampaignQueue`, plus a third trigger
point described below:

- **Confirmed hard-bounce rate** (the recipient-list-quality concern) —
  EITHER a recipient pre-emptively refused for being an already-known hard
  bounce (`status='skipped', skip_reason='hard_bounce'`) OR one Gmail
  accepted that a LATER, asynchronous bounce notification confirmed
  (`status='bounced'`) both count toward this ONE rate:
  - **2%** (`EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_WARN_RATE`, default 0.02)
    → automatic WARNING + THROTTLE (doubles `throttle_multiplier`, capped
    at 8x — see batching below). Sending does NOT stop.
  - **5%** (`EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_SUSPEND_RATE`, default
    0.05) → automatic SUSPENSION (`status='failed'`,
    `failure_reason` recorded).
  - Both are ALSO checked as **absolute counts**
    (`EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_ABS_WARN`=3,
    `EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_ABS_SUSPEND`=10), evaluated
    regardless of sample size — a small early batch with a handful of real
    bounces doesn't have to wait for `EMAIL_CAMPAIGN_BREAKER_HARD_BOUNCE_MIN_SAMPLE`
    (default 50) attempts before the percentage math is trusted.
- **"Abnormal provider rejection"** (Gmail itself actively refusing
  sends — a DIFFERENT failure mode from a bad recipient list, so it is
  checked completely independently): 5 consecutive genuine transport/API
  failures in a row (`EMAIL_CAMPAIGN_BREAKER_CONSECUTIVE_FAILURES`) trips
  suspension immediately. The ORIGINAL generic 30% failure-rate check
  (`EMAIL_CAMPAIGN_BREAKER_FAILURE_RATE`, `EMAIL_CAMPAIGN_BREAKER_MIN_SAMPLE`=20)
  is kept as a second, slower-tripping signal for the same failure class.
- **Asynchronous bounce association** (`lib/emailBounceDetection.js#processCandidateMessage`
  → `lib/emailCampaignEngine.js#recordAsyncBounceForCampaign`, the third
  trigger point): the moment a delayed bounce (discovered via the existing
  checkpointed Gmail history poll, AFTER Gmail already accepted the
  original send) is confirmed, it is matched back to the most recent
  `status='sent'` recipient row for that email across every campaign in
  the last 30 days, marked `'bounced'`, and that campaign's health is
  re-evaluated IMMEDIATELY — even with no new synchronous send happening.
  A burst of delayed bounces can suspend an actively-sending campaign on
  its own.
- **Controlled batching**: every batch after a campaign's very first
  (which still goes out immediately, preserving "Send Now" responsiveness)
  now waits a real cooldown
  (`EMAIL_CAMPAIGN_INTER_BATCH_COOLDOWN_MS`, default 15 minutes,
  multiplied by `throttle_multiplier`) before the next one — tracked via
  the new `email_campaigns.last_batch_sent_at` column, checked at the top
  of `drainCampaignQueue` before any recipient is even looked up. This
  gives the asynchronous bounce-detection poll (which runs on its own
  cron cadence, see below) a real chance to report back before more mail
  goes out, rather than a whole list going out faster than any bounce
  could possibly surface.
- **Explicit, human-reviewed resume** (`POST /api/v1/email-campaigns/:id/resume`,
  `lib/emailCampaignEngine.js#resumeSuspendedCampaign`): a suspended
  campaign requires a non-empty review note and an authenticated resumer
  — enforced in the engine, not just the route — before it can continue.
  Never automatic, never a bare confirmation click. Resets
  `throttle_multiplier` to 1 but permanently keeps `failure_reason`,
  `resumed_by`, `resumed_at`, `resume_review_note` as an audit trail.
- **Transactional email is completely untouched by any of this** —
  confirmed by code read, not assumption: this breaker has zero visibility
  into `lib/reminderEngine.js` (appointment reminders),
  `lib/estimateFollowupEngine.js`, or `lib/soldWelcomeEmail.js`. It only
  ever reads/writes `email_campaigns`/`email_campaign_recipients`.

**DMARC historical backfill now self-schedules**
(`lib/dmarcReportMonitor.js#maybeRunScheduledBackfill`, called from
`reminderWorker.js` on the SAME cron tick as the existing incremental poll,
always AFTER it so the checkpoint row it depends on already exists).
Backoff schedule: 1h → 2h → 4h → 8h → 16h → 24h between attempts
(`BACKFILL_BACKOFF_HOURS`), tracked via four new columns on
`dmarc_report_gmail_checkpoint` (`backfill_complete`,
`backfill_last_attempted_at`, `backfill_attempt_count`,
`backfill_last_result`). Marks itself permanently complete only once a
real (non-dry-run) pass finds zero still-unparsed reports; an incomplete
pass is retried automatically per the backoff above — closes the "requires
manual intervention" gap from the original one-time manual backfill, which
hit Gmail's own per-user API quota and could not finish in a single pass
(confirmed live: repeated MANUAL retries in quick succession made the
per-minute quota WORSE each time — 10 → 24 → 54 unparsed — while the
self-scheduler's own properly-spaced automatic attempts correctly made
steady forward progress instead, see "Production verification performed"
below). The temporary, worker-secret-gated `POST
/diagnostics/backfill-dmarc-reports` route used for the one-time manual
run has been REMOVED now that it is no longer needed.

**A genuine, pre-existing bug found and fixed along the way** (unrelated
to this workstream's own purpose, but found while validating PR #149
against a real database for the first time): two real-Postgres integration
test files (`test/integration/emailCampaigns.int.test.js`,
`test/integration/emailBounceDetectionAndDomainSuppression.int.test.js`)
used `@example.com` as a generic test-fixture domain — which the December
23 `structuralInvalidReason()` fix above correctly started treating as a
reserved, never-deliverable placeholder (per RFC 2606), silently breaking
~29 assertions in those two files that had apparently never been run
against real Postgres since that December 23 fix shipped. Confirmed via
`git stash` + a fresh disposable database that the EXACT same 11 failures
reproduce identically on a clean `main` checkout before any of this
workstream's own changes — not something this workstream introduced.
Fixed by swapping the fixture domain to a non-reserved one
(`crmtest.io`) throughout both files.

### Production verification performed (not merely unit-tested)

- **Campaign-protection schema**: confirmed live, via a direct read-only
  query against the real production database, that all 10 new columns
  (`email_campaigns.last_batch_sent_at`/`throttle_multiplier`/`resumed_by`/
  `resumed_at`/`resume_review_note`,
  `email_campaign_recipients.bounce_detected_at`,
  `dmarc_report_gmail_checkpoint.backfill_complete`/
  `backfill_last_attempted_at`/`backfill_attempt_count`/
  `backfill_last_result`) exist with the correct defaults
  (`throttle_multiplier` defaults to `1`).
- **Campaign-protection SQL**: the exact query shape
  `checkBounceRateAndMaybeSuspend`/`fetchCampaignOutcomeCounts` use was run
  directly against the real (completed) Dec 14 holiday campaign's real
  1,031-recipient data — executed cleanly with no error, and correctly
  read that campaign's `status='completed'` (never `'sending'`), which by
  the function's own first-line guard means it is permanently inert for
  that campaign — exactly the intended "never touches an already-finished
  campaign" behavior.
- **No real campaign exists to exercise the breaker end-to-end live**, and
  none was created to test it — per explicit instruction, a real marketing
  send was never used for testing. The breaker's actual trip/throttle/
  suspend behavior is proven by its own unit and real-Postgres integration
  tests (see Regression coverage below), not by a live production trigger.
- **DMARC self-scheduler**: confirmed via real `reminderWorker` boot/tick
  logs across multiple real cron ticks spanning several hours after
  deploy — correctly skipped with `{"skipped":true,"reason":"cooling_down"}`
  on every tick within its own backoff window, and made genuine forward
  progress on each real attempt once the window elapsed
  (209 → 276 → 325 real `dmarc_aggregate_records` rows; 54 → 109 distinct
  reports captured, counting from the start of this workstream). The live
  incremental poll (a SEPARATE code path from the backfill) also caught at
  least one genuinely new report during this window, confirming ongoing
  real-time detection remains healthy independent of the backfill.
- Full backend unit suite re-run clean (2339/2340 pass outside one file a
  local sandbox plugin could not execute directly — CI independently
  confirmed that file green before merge — 1 pre-existing unrelated todo);
  real-Postgres integration suites for both touched areas
  (`emailCampaigns.int.test.js` 18/18, including a new end-to-end proof an
  async bounce actually suspends a live, 'sending' campaign;
  `emailBounceDetectionAndDomainSuppression.int.test.js` 10/10).

### Monitoring schedules now running independently (do not need operator action to keep running)

- `reminderWorker.js`'s cron tick (Railway Cron job, `artistic-determination`,
  fires roughly every 15–30 minutes per this document's own established
  cadence) runs, in order: the appointment/phone/task reminder engines,
  the estimate-followup reply poll, the hard-bounce poll
  (`lib/emailBounceDetection.js#pollForBounces`), the DMARC incremental
  poll (`lib/dmarcReportMonitor.js#pollForDmarcReports`), the DMARC
  self-scheduled backfill (`maybeRunScheduledBackfill`, only actually
  attempts per its own 1h–24h backoff), the post-appointment QB sync, the
  estimate-followup auto-enrollment scan, and the estimate-followup send
  loop (still `ESTIMATE_FOLLOWUP_DRY_RUN`-gated as documented elsewhere in
  this file).
- `qb-proxy-server`'s own always-on process runs the Email Campaigns send
  cron every minute (`processQueuedCampaigns` — promotes a due `scheduled`
  campaign, drains any `'sending'` campaign subject to the new inter-batch
  cooldown above, recovers one left mid-flight by a restart via the
  cross-process advisory lock, namespace 1006).
- None of this requires any operator action to keep running. The DMARC
  backfill will keep retrying on its own schedule until it marks itself
  complete; the bounce/DMARC polls run on every tick regardless.

### Explicitly OPEN — do not mark resolved until independently verified

These three items are **not** closed by this workstream and must not be
reported as resolved until the browser-enabled session (or a human with
the relevant access) completes its own part and the result is confirmed:

1. **Gmail Trash root cause** — the automated sweep that moves certain
   mail (promotional/Updates/Social/bounce-shaped messages, never Primary)
   to Trash, first observed around November 23, 2026, remains
   uninvestigated past what this document already recorded. This CRM
   session's own Gmail access (via its MCP connector) can read/search/
   label messages but has no tool to read Gmail filters, forwarding
   rules, or delegate/admin settings — that requires Google Workspace
   Admin Console, which only a person or the browser-enabled session can
   reach. A self-contained investigation prompt covering the full history
   was already handed to the browser-enabled session in an earlier turn
   of this engagement.
2. **Email deliverability / actual inbox placement** — DMARC data proves
   SPF/DKIM authentication passes; it says nothing about whether mail
   actually lands in the inbox versus Spam/Promotions, nor about Google's
   own view of this domain's sender reputation following the Dec 14
   campaign. Google Postmaster Tools is the one official, free, zero-cost
   source for this and requires a one-time DNS-verification step only a
   person (or the browser-enabled session) can perform. A self-contained
   setup prompt for this was already delivered to the user in an earlier
   turn of this engagement.
3. **SignNow HIC (Home Improvement Contract) template correction** —
   remains deliberately untouched by this and every prior CRM-session
   pass, per explicit, repeated instruction. The HIC template has only
   one defined signing role in SignNow today (named after the company
   principal, no separate customer-signature role) — a real gap in a
   legal contract template that only a human (or the browser-enabled
   session, which can use the authenticated SignNow web editor) can
   correct without guessing at legal field mappings. The CRM-side
   validation/field-mapping infrastructure for every OTHER template (NOC,
   Finance Application, Senior Client Waiver, Addendum) is already built,
   tested, and confirmed working end-to-end — HIC is the one template
   intentionally excluded pending that correction.

**Per explicit instruction, this workstream is now closed from the CRM
engineering session's side.** No further investigation, re-verification,
or additional production checks should be performed on these three items
from this session until the browser-enabled session (or the user
directly) reports its own part done — re-running the same checks in the
meantime would not change any of these three outcomes and would only
consume additional session budget for no new information.

Regression coverage (this workstream): `test/emailCampaignRecipients.test.js`
(+1, the build-time placeholder-exclusion test), `test/emailCampaignEngine.test.js`
(+28 across both PRs — every threshold/absolute-count/consecutive-failure/
throttle-cap/resume-validation branch), `test/dmarcReportMonitor.test.js`
(+11, the backoff schedule and self-scheduler's skip/run/error branches),
`test/deliverabilityTestRouteSecurity.test.js` (updated — asserts the
removed temporary route no longer exists),
`test/integration/emailCampaigns.int.test.js` (18/18, including the new
async-bounce-suspends-a-live-campaign proof),
`test/integration/emailBounceDetectionAndDomainSuppression.int.test.js`
(10/10, including the same async-association proof from the bounce-
detection side).

## Workstream resumed (January 1, 2027): DMARC backfill fixed; Gmail Trash finding upgraded to confirmed business-critical mail; a genuine, separate Additional-Work template gap found; SignNow HIC and DNS/Postmaster items remain exactly where they were

Direct continuation of the December 24, 2026 workstream above, at the
user's explicit request to resume using this file as the task tracker.

### 1. DMARC historical backfill — root-caused and fixed (PR #151, merged, deployed)

The self-scheduling backfill (December 24 work, above) had made real
progress (209→341 records, 54→119 distinct reports) but `backfill_complete`
had never once reached `true` across 11 consecutive scheduled attempts —
`dmarc_report_unparsed` held 73 stuck rows, ALL failing with the identical
reason: `decompress_failed: Gmail read 403: Quota exceeded for quota metric
'Total Query Cost'...`, spanning report dates from 2026-05-08 through
2026-12-19. **Root cause, confirmed by reading the actual loop, not
guessed**: `backfillHistoricalReports` fetched each candidate message's
full payload PLUS its attachment (2 Gmail API calls) for every message in
the backfill batch with ZERO pacing between messages and no retry of any
kind on an actual Gmail quota error — at ~107-300 messages per run, this
reliably exceeds Gmail's own "Units per minute per user" rolling quota
partway through the run, and since Gmail's own search-result ordering is
stable run to run, the SAME tail of older messages hit the wall on every
single attempt, permanently.

**Fix**: `gmailFetchWithQuotaRetry` (new) wraps both Gmail calls in
`processCandidateMessage` with a one-time wait-and-retry on an actual 403/
429 quota error (`DMARC_QUOTA_RETRY_WAIT_MS`, default 65s — just over the
per-minute window), and `backfillHistoricalReports`'s own loop now paces a
bounded delay between candidate messages (`DMARC_BACKFILL_PACE_MS`,
default 500ms) so a run is unlikely to ever hit the wall in the first
place. A message that previously failed and later succeeds on a retry now
also has its stale `dmarc_report_unparsed` row cleared (previously that
row would persist forever even once the underlying message was
successfully parsed on a later run, permanently overstating the backlog).
Both constants are env-overridable purely for test speed — production
behavior is the real defaults above. No DNS/SPF/DMARC change, no new
Gmail scope.

**Verified live**: deployed to both `qb-proxy-server` and
`artistic-determination` (boot logs clean, `[migrate] done — 0 applied,
106 skipped`). As of this entry, the backfill was still inside its
existing 24h cooldown window (last attempt 2026-12-31T16:16Z, the 11th) —
the fix has NOT yet been exercised against the real stuck data in
production; the next scheduled attempt (within the existing backoff
schedule, no operator action needed) is the live confirmation this
actually clears the 73-report backlog. Check `GET /qb/sync-status`-style
DB state or System Health's DMARC Monitoring card after that next attempt
to confirm `backfill_complete: true`.

**A second, unrelated, genuinely pre-existing bug found and fixed in the
same PR** (surfaced only because the real date crossed a 29-day boundary
for the first time): 3 tests in `test/qbInboundSync.test.js` hardcoded an
absolute "fresh cursor" fixture date (`2026-11-27`) that the CDC
incremental-sync path correctly started treating as stale (falling back to
`cdc_fallback_full`, exactly as `CDC_LOOKBACK_SAFETY_DAYS = 29` requires)
the moment real wall-clock time passed 29 days beyond it — the sync code
itself was never wrong; only the test fixture had gone stale. Replaced
with a `freshIso()` helper relative to `Date.now()` so this class of
failure can't recur.

Regression coverage: `test/dmarcReportMonitor.test.js` (+9 — the quota
matcher, retry-once-then-propagate/never-retries-a-401, the end-to-end
backfill proof that a quota-403'd attachment succeeds on retry and is
never left unparsed, the pacing timing proof, env-default fallback);
`test/qbInboundSync.test.js` (the 3 previously-failing tests, now
date-independent).

### 2. Gmail Trash — finding upgraded: confirmed, named instances of genuine CRM business mail, not just marketing email

The December 24 entry's characterization ("promotional/Updates/Social/
bounce-shaped messages, never Primary") is **incomplete** — a fresh,
direct search of Yaron's own mailbox today found concrete, named,
timestamped counter-examples:

- `[EC CRM] Estimate Follow-Up Automation FAILURES — 2 failed` (sent
  2026-12-29T23:32:45Z to michelle@/yaron@) — landed `TRASH` + `UNREAD` in
  Yaron's own mailbox view. Nobody would have seen this operational
  failure alert without specifically checking Trash.
- Three `📥 New Incoming Lead: <name>` notifications (William Parker,
  Keelan Lyons, Adam Dominic — all 2026-12-28/29) — each landed `TRASH` +
  `SENT` with **no `INBOX` label at all** in Yaron's own copy (addressed
  to himself). A broader search found **33 of the ~66 "New Incoming Lead"
  notification threads from the last 30 days landed in Trash** in Yaron's
  own mailbox. `test/integration`-proven code audit (repeated, not newly
  re-run) confirms this CRM's own Gmail-sending code never calls a
  trash/modify/delete API — the only two Gmail scopes held (`gmail.send`,
  `gmail.readonly`) cannot do so even if it tried.
- Important nuance found while investigating: for a multi-recipient
  lead-notification send, the CRM sends ONE message per recipient (not one
  multi-To email) — comparing the same lead's Yaron-addressed copy
  (trashed, no INBOX label) against its sibling Michelle-addressed copy
  (NOT trashed, normal `SENT` only) shows the trashing is scoped to the
  copy **addressed to yaron@ecconstructiongroup.com himself** in every
  example found — never observed on a copy to a different address.
  Whether Michelle's own, separate Google account experiences the same
  thing for messages delivered to HER is unknown from this environment
  (no access to her mailbox) — this is the one new, concrete, checkable
  question for the Admin Console investigation.
- `lib/emailBounceDetection.js`'s own header comment already documents a
  SEPARATE, previously-confirmed fact: "Live production evidence (Gmail
  search, Dec 2026) confirmed every real bounce notification for this
  mailbox lands in TRASH — an existing Gmail filter auto-trashes automated
  'Delivery Status Notification' mail." Combined with the two findings
  above, the emerging pattern across three independent investigations is:
  **automated, templated, programmatically-sent mail — regardless of
  whether it's legitimate marketing, a Gmail-generated bounce DSN, or this
  CRM's own self-addressed business notifications — is the common factor**,
  not "promotional category" specifically. This narrows, but does not
  resolve, the root cause: native Gmail bulk/ML classification, the
  "Claude for Gmail" connector's own documented Trash permission (granted
  Dec 12, per the user's own prior manual check), or a Workspace-level
  rule are all still consistent with this evidence and still
  indistinguishable from here.
- **Still genuinely blocked on the same two things as December 24**:
  Google Workspace Admin Console (OAuth app audit logs, Email Log
  Search for the exact named timestamps above would show definitively
  which actor/mechanism moved each message) and Claude's own Connected
  Apps / Gmail-connector automation settings (to check whether "Claude for
  Gmail" has any configured skill/automation that could explain this) —
  neither is reachable from this CRM session. The concrete example
  message timestamps above (e.g. `2026-12-29T14:27:40Z`,
  `2026-12-29T23:32:45Z`) are exactly what an Admin Console Email Log
  Search needs to resolve this conclusively; pass them to whichever
  session/person performs that check next.
- **Not a lost-notification risk in practice, as far as this session can
  tell**: every trashed lead-notification example found still has an
  intact sibling copy to a DIFFERENT recipient that was NOT trashed, so
  the underlying lead data itself was never silently lost from this CRM's
  perspective — but a human who only checks their own Inbox (never Trash)
  could still miss an alert addressed only to themselves, as the Estimate
  Follow-Up failure-alert example shows.

### 3. New, separate, genuine bug found: Additional-Work (`co_day*`) estimate-followup templates were never created

Found while investigating the Estimate Follow-Up failure-alert email
above (`no active template for key: co_day11`, lead
`d7a3170e-f84e-461c-a02d-252a58f7dce8`) — confirmed via
`db/migrations/*.sql` that **no migration has ever inserted a row for any
of `co_day1/3/5/8/11/14`** into `estimate_followup_templates`. Only the
ORIGINAL six-email schedule (`day1/3/5/8/11/14`, seeded in migration
`2026-75`) has real template content; the separate "Additional Work"
proposal-role schedule (`lib/estimateFollowupTemplates.js`'s
`ADDITIONAL_WORK_SCHEDULE`, `co_day*` keys) was fully built and enrolled
leads into it (the scheduling/eligibility logic this document's own prior
sessions re-confirmed as "fully implemented"), but the actual EMAIL
CONTENT for that schedule was never written into the database at any
point — so any Additional-Work sequence that reaches a `co_day*` step
fails outright the moment it tries to send, exactly as seen here.

**Deliberately NOT fixed by inventing template content** — every other
template in this system is explicitly the business owner's own given
wording, never Claude-authored; writing marketing/customer-facing copy
for `co_day1/3/5/8/11/14` without that same authorization would violate
this codebase's own established convention. This needs one of: (a) the
business owner supplies the actual approved wording for the six
Additional-Work emails (most likely adapting the original six's approved
copy for an additional-work/change-order context), (b) a deliberate
decision to reuse the ORIGINAL `day*` templates for Additional-Work
sequences too (a product decision, not assumed here), or (c) pausing/
stopping any currently-enrolled Additional-Work sequences until templates
exist. Left as an open item for the business owner's decision — not
resolved in this pass.

### 4. Priority 1 (email deliverability) — reputation findings

`dmarc_aggregate_records` now holds 341 records / 119 distinct reports;
327 (96%) pass both SPF and DKIM. Of the remainder:
- **5 records, ONE report** (`report_id 69c481254f5346bf9e2449e051d8d3e8`,
  reporting org "Enterprise Outlook", covering 2026-12-14 to 12-15 — the
  exact date the holiday campaign was sent) failed BOTH SPF and DKIM, from
  5 distinct AWS EC2-range source IPs, 7 total messages, `disposition:
  none` (never enforced, per the current `p=none` policy). No legitimate
  EC integration sends from raw AWS IPs claiming this domain — this is the
  one genuine suspected-spoofing signal found, but isolated (7 messages,
  one day, never repeated across the other ~115 reports spanning back to
  May 2026) and never delivered-with-enforcement.
- **9 records** failed SPF only, DKIM passing and aligned (so these
  messages still pass DMARC overall) — spanning roughly weekly from
  2026-11-24 through 2026-12-21, every one from Google's own infrastructure
  (IP `209.85.220.41`, a real Google-owned outbound range) except one
  report's 3 IPs all dated 2026-12-14. DKIM passing is strong cryptographic
  evidence these are NOT spoofed — consistent with ordinary mail
  forwarding (which typically breaks SPF but preserves a DKIM signature),
  the same "plausible, not proven" explanation the user's own prior
  instruction named. Low severity, no action needed.
- **DNS re-confirmed unchanged** (read-only, live): SPF
  `v=spf1 include:_spf.google.com ~all`, DMARC
  `v=DMARC1; p=none; rua=mailto:yaron@ecconstructiongroup.com`, Google's
  2048-bit DKIM key at the `google` selector — all exactly as this
  document already recorded. No DNS record was changed.
- **Google Postmaster Tools prerequisite already satisfied**: the root
  domain's TXT records already include TWO `google-site-verification=...`
  tokens (plus a separate `apple-domain-verification=...`, unrelated) —
  Postmaster Tools verifies a domain through this exact same mechanism
  (or via an already-verified Search Console property under the same
  Google account), so whichever Google account owns either existing token
  can very likely add+verify ecconstructiongroup.com at
  postmaster.google.com without any new DNS record at all. Confirming
  which Google account that is, and completing the Postmaster Tools
  sign-in/verification itself, requires a real Google login — outside
  this session's reach; a handoff was prepared for the browser-enabled
  session/user.
- **External inbox-placement testing (Gmail/Outlook/Yahoo test accounts)**
  genuinely requires either real external test mailboxes this session has
  no access to, or the browser-enabled session/user performing it
  directly — not attempted here, consistent with "do not send another mass
  campaign during the investigation."
- Campaign protection mechanism re-verified healthy: the only
  `email_campaigns` row is the already-`completed` December holiday
  campaign; zero new campaigns exist to exercise the breaker against, as
  expected (per the standing "no real marketing campaign for testing"
  instruction).

### 5. Priority 3 (SignNow HIC) — reconfirmed unchanged, still blocked

Live SignNow API check: the HIC template (`4c065243c8a14e4bbc0ead354b3220ddbb41a94e`)
still has exactly ONE role, `"Yaron Drilevich"` — no separate customer
role exists. The other four templates' `signnow_template_role_mappings`
rows are all present and unchanged. This item has NOT been corrected —
still requires the authenticated SignNow web template editor (the
browser-enabled session, or the user directly), per this document's own
repeated, deliberate "do not guess ambiguous legal field mappings on a
contract template" rule.

### Still open, unchanged in kind from December 24

1. SignNow HIC template correction (browser-enabled session / user, via
   SignNow's own editor).
2. Gmail Trash root cause (Google Workspace Admin Console / Claude's own
   Connected Apps settings) — evidence is now much more specific (named
   messages, exact timestamps, the self-addressed-copy pattern), but the
   mechanism itself still requires access this session does not have.
3. Google Postmaster Tools verification + external inbox-placement testing
   — requires a real Google login and/or real external test mailboxes.
4. NEW: Additional-Work (`co_day*`) estimate-followup template content —
   requires the business owner's own approved wording or an explicit
   decision to reuse the original templates.
