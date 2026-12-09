-- Email Campaigns: add a second, read-only recipient source (the CRM's
-- existing Google Contacts / Google People API integration) alongside the
-- existing CRM leads table, per explicit business request (December 2026):
-- "I explicitly want BOTH recipient sources... reach our entire business
-- contact database, not only paying customers or people who have CRM lead
-- records." No new Google permission is required — the service account's
-- existing domain-wide-delegation `contacts` scope
-- (lib/googleContactsClient.js) already covers read access via
-- people.connections.list; this migration only changes this CRM's own
-- schema to let a recipient row exist without a corresponding `leads` row.
--
-- lead_id becomes nullable: a contact sourced from Google Contacts has no
-- CRM lead to reference at all. The old UNIQUE(campaign_id, lead_id)
-- constraint is replaced with UNIQUE(campaign_id, lower(email)) — email is
-- the real identity/dedup key the business asked for ("combine and
-- deduplicate recipients by normalized email address"), and it's the one
-- key that exists for every recipient regardless of source; two NULL
-- lead_id rows would never have collided under the old constraint, which
-- is exactly the gap this fixes.

ALTER TABLE email_campaign_recipients ALTER COLUMN lead_id DROP NOT NULL;

ALTER TABLE email_campaign_recipients
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'crm' CHECK (source IN ('crm', 'google'));

-- Diagnostic-only — which Google People API resource/mailbox a
-- google-sourced row came from, so an admin can see exactly which account
-- surfaced a given contact (per the explicit "do not silently assume one
-- Google account contains every business contact" requirement). Never
-- used for matching/dedup (email is) and never written to or read by
-- Google — purely a local audit trail.
ALTER TABLE email_campaign_recipients ADD COLUMN IF NOT EXISTS google_resource_name TEXT;
ALTER TABLE email_campaign_recipients ADD COLUMN IF NOT EXISTS google_source_mailbox TEXT;

ALTER TABLE email_campaign_recipients DROP CONSTRAINT IF EXISTS email_campaign_recipients_campaign_id_lead_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS email_campaign_recipients_campaign_email_idx
  ON email_campaign_recipients (campaign_id, lower(email));

-- Because a recipient row is now uniquely identified by email alone (never
-- two rows for the same email, whichever source "lost" a dedup race), a
-- duplicate loser is no longer a persisted, visible row the way it used
-- to be under the old per-lead-id uniqueness. The raw per-source counts
-- and the duplicate count ("CRM contact count / Google contact count /
-- Duplicate count" the business asked to see before every send) are
-- computed at build time and stored here instead, alongside the campaign
-- itself, since they can't be recovered later by querying the recipients
-- table (which only ever holds the deduped survivors).
ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS recipient_build_summary JSONB;
