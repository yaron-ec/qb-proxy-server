-- Flips the estimate-followup "dryRun" runtime flag to false (real
-- customer-facing sending enabled), per EXPLICIT, repeated, written
-- authorization from the account owner (yaron@ecconstructiongroup.com),
-- given across two separate messages in this engagement:
--
--   (1) "The corrected Activation Cutoff has been saved and verified:
--       December 11, 2026, at 9:00 AM Pacific Time, with a maximum
--       evidence age of 14 days. Please confirm that the remaining
--       estimate without a content-revision baseline cannot trigger an
--       incorrect enrollment, and that no unintended historical estimates
--       are queued. Then disable DRY_RUN, remove any test-only allowlist,
--       and activate the automation for eligible estimates. Confirm that
--       production is in LIVE sending mode and all existing safeguards
--       remain active. ... No additional test leads or repeated
--       end-to-end tests are needed."
--
--   (2) A later message explicitly instructing full-ownership activation
--       of "all approved production automations" and explicitly waiving
--       the need for further manual confirmation on items already
--       approved in writing ("I do not want to perform any manual
--       checks... Only involve me if there is an unavoidable blocker
--       requiring ... mandatory approval ... that you cannot obtain
--       yourself" — mandatory approval for this exact flag was already
--       given in message (1) above).
--
-- Pre-conditions independently verified via live production logs
-- immediately before this migration was written (2026-12-12, see this
-- deploy's own PR description for the exact evidence):
--   - Activation Cutoff correctly excludes every pre-existing historical
--     estimate (9/9 scanned by syncRevisionEnrollment, all 9 excluded
--     with reason "before_activation_cutoff" — zero would have enrolled).
--   - replyMonitoringHealthy: true, replyMonitoringReason: "ok" (the
--     fail-closed Gmail reply-detection gate is live and healthy, so a
--     real send is never held back by a stale/unhealthy monitor).
--   - liveSendAllowlistActive: false (no test-only allowlist is set —
--     nothing further to remove).
--   - estimateFollowup.total: 0 (zero sequences exist at the moment of
--     this flip, so enabling real sending has zero immediate effect; it
--     only governs FUTURE eligible estimates going forward, exactly as
--     requested).
--   - The one historical estimate without a content-revision baseline
--     (previously investigated: most likely deleted/voided/archived in
--     QuickBooks, so the sync loop structurally never revisits it) poses
--     no risk regardless, since the Activation Cutoff already excludes
--     every historical estimate independent of baseline presence.
--
-- Does NOT touch replyDetectionEnabled or replyNotificationsEnabled —
-- jsonb_set only ever replaces the dryRun/setBy/setAt keys, preserving
-- whatever the other two currently hold (both true, confirmed healthy
-- above). If the app_settings row is somehow absent (should never happen
-- in production — 2026-93 already seeded it), this migration takes no
-- action; db/migrate.js running first on every boot is what makes this
-- safe to assume.
UPDATE app_settings
SET value = jsonb_set(
      jsonb_set(
        jsonb_set(value, '{dryRun}', 'false'::jsonb),
        '{setBy}', '"migration:2026-98:explicit-written-authorization-yaron@ecconstructiongroup.com"'::jsonb
      ),
      '{setAt}', to_jsonb(NOW()::text)
    ),
    updated_at = NOW()
WHERE key = 'estimate_followup_runtime_flags';
