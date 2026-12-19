-- =====================================================================
-- 2026-101: SignNow per-template ROLE mappings + company signer identity.
--
-- Root cause fixed by this migration's companion code (lib/signnowRoleMapping.js,
-- routes/signnow.js): every outbound SignNow invite in this codebase
-- hardcoded `role: 'Signer 1'` — a string that matches NONE of this
-- account's real template roles (confirmed via a live, read-only audit:
-- real role names include "Yaron Drilevich", "Recipient 1"/"Recipient 2",
-- and a role literally named after what looks like a past customer's own
-- email address). A role string that doesn't match a real role never
-- binds the invited recipient to that role's signature/initial fields —
-- this is the direct cause of "recipient information and signing-field
-- assignments are not being reliably populated," forcing a manual fix
-- inside SignNow itself every time (production example: Bruce Nelson's
-- Notice of Completion).
--
-- signnow_template_role_mappings is the admin-configured, per-template,
-- per-role mapping from a REAL SignNow role name (an opaque string —
-- NEVER treated as a usable email address or display name, since at
-- least one real role name in this account IS a stale, unrelated
-- person's email) to what that role actually means for recipient-
-- building purposes: the lead/customer ('customer'), or this
-- installation's own authorized signer ('company_rep'). A template with
-- any role missing a saved mapping is treated as NOT fully configured —
-- routes/signnow.js falls back to its historical customer-only behavior
-- rather than guessing, and reports exactly which role(s) still need an
-- admin's one-time review.
--
-- Starts EMPTY, same precedent as 2026-55's field-mapping table — an
-- admin configures each template once via the SignNow settings UI; no
-- behavior changes for any template until that happens.
--
-- signnow_company_signer is a one-row singleton (boolean PK trick — the
-- CHECK forces exactly one row, matching the "exactly one config record"
-- intent company_settings itself already has, without actually coupling
-- to that table) holding the real, stable person who signs as this
-- installation's authorized company representative (e.g. the business
-- owner) on a SignNow document — never "whoever happens to be logged
-- in," since a legal document's signer should not vary by which staff
-- member clicked Prepare. Deliberately its OWN standalone table, never an
-- ALTER TABLE company_settings: this codebase's migration filenames are
-- not zero-padded, so a 3-digit migration number (100+) sorts, under a
-- plain lexicographic file sort, BEFORE any 2-digit-numbered migration
-- (e.g. "2026-101-*" < "2026-14-*" as plain strings) — the exact
-- position company_settings is created at. db/migrate.js applies
-- migrations in that sorted order and never re-runs an already-applied
-- filename, so on a genuinely fresh install (e.g. a brand-new per-company
-- deployment under this codebase's own documented multi-company
-- direction) an ALTER TABLE company_settings here would fail outright —
-- confirmed by reproducing exactly that failure against a fresh,
-- from-scratch disposable Postgres instance while building this feature.
-- A standalone table has no such ordering dependency on anything else in
-- this migration history.
--
-- Nullable: until configured, a template with a 'company_rep' role falls
-- back to the connected SignNow account's own user info, and if even
-- that is unavailable, /prepare reports a clear, actionable
-- missing-configuration error rather than silently omitting the signer.
--
-- Startup-safe: additive only, CREATE TABLE IF NOT EXISTS.
-- =====================================================================

CREATE TABLE IF NOT EXISTS signnow_template_role_mappings (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id         TEXT NOT NULL,
  signnow_role_name   TEXT NOT NULL,   -- the role's "name" exactly as SignNow returns it — an opaque matching key, never parsed as an email/display name
  display_label       TEXT,            -- human label for the admin UI (e.g. "Property Owner"), distinct from the (possibly confusing/stale) real role name
  crm_role            TEXT NOT NULL CHECK (crm_role IN ('customer', 'company_rep')),
  signing_order       TEXT,            -- the role's own signing_order, as last seen, for display/ordering only — not re-validated against SignNow
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (template_id, signnow_role_name)
);

CREATE INDEX IF NOT EXISTS signnow_template_role_mappings_template_idx
  ON signnow_template_role_mappings (template_id);

CREATE TABLE IF NOT EXISTS signnow_company_signer (
  singleton      BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  signer_name    TEXT,
  signer_email   TEXT,
  updated_by     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
