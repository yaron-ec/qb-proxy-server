-- =====================================================================
-- 2026-96-company-contractor-license.sql
--
-- Branded estimate PDF feature (December 2026): the CRM now generates its
-- own branded PDF for a QuickBooks estimate (lib/brandedEstimatePdf.js),
-- which must display this installation's contractor license number
-- (required on a California-licensed contractor's customer-facing
-- documents). No column on company_settings carried this before now.
--
-- Additive, nullable (a future non-EC installation leaves it unset until
-- an admin fills it in via Company Settings, same as every other
-- PRODUCTIZATION FOUNDATION field in this table). The UPDATE below seeds
-- EC's own existing row with the real, explicitly-given value (California
-- CSLB #1132619) — never invented, never applied to a different
-- installation's row, and never overwrites a value an admin already set
-- through the UI (WHERE ... IS NULL).
-- =====================================================================

ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS contractor_license_number TEXT;

UPDATE company_settings
   SET contractor_license_number = '1132619'
 WHERE contractor_license_number IS NULL
   AND (company_name ILIKE '%EC Construction%' OR company_email ILIKE '%ecconstructiongroup.com');
