-- =====================================================================
-- 2026-103: widen signnow_template_role_mappings.crm_role to allow
-- 'company_no_signature' (bug fix, found while live-configuring the
-- Notice of Completion template's real roles right after PR #132 shipped).
--
-- ROOT CAUSE: PR #132 added a third application-level CRM role value,
-- 'company_no_signature' (lib/signnowRoleMapping.js's CRM_ROLES), for a
-- role that must hold prefillable text fields but is NEVER invited to
-- sign (the Notice of Completion's "Company" role — see that file's own
-- header). The original 2026-101 migration's CHECK constraint
-- (`crm_role IN ('customer', 'company_rep')`) was never widened to match
-- — confirmed directly: the very first attempt to save a real
-- 'company_no_signature' mapping for the live production NOC template
-- failed with `new row for relation "signnow_template_role_mappings"
-- violates check constraint "signnow_template_role_mappings_crm_role_check"`.
-- This means PR #132's own `company_no_signature` role could never
-- actually be saved for ANY template in production until this fix — a
-- gap this migration closes, additively, never editing the
-- already-applied 2026-101 file in place (this codebase's own standing
-- migration convention: db/migrate.js never re-executes a recorded
-- filename, so an edit there would silently never apply).
--
-- Startup-safe: ALTER TABLE ... DROP/ADD CONSTRAINT is a metadata-only
-- change on a table with no rows wider than this (the table started
-- empty per 2026-101's own header) — no AccessExclusiveLock contention
-- risk in practice, and no data rewrite either way.
-- =====================================================================

ALTER TABLE signnow_template_role_mappings
  DROP CONSTRAINT IF EXISTS signnow_template_role_mappings_crm_role_check;

ALTER TABLE signnow_template_role_mappings
  ADD CONSTRAINT signnow_template_role_mappings_crm_role_check
  CHECK (crm_role IN ('customer', 'company_rep', 'company_no_signature'));
