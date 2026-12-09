-- Seeds a single, durable app_settings row holding the three estimate-
-- followup runtime flags (dry-run, reply-detection, reply-notifications)
-- so that qb-proxy-server (which only READS these for status display) and
-- artistic-determination (which actually runs the send loop + Gmail poll)
-- read the exact same source of truth instead of two independent,
-- per-service env vars that can silently drift apart.
--
-- Root cause this closes (December 2026): ESTIMATE_FOLLOWUP_DRY_RUN /
-- ESTIMATE_FOLLOWUP_REPLY_DETECTION_ENABLED / ESTIMATE_FOLLOWUP_REPLY_NOTIFICATIONS_ENABLED
-- were each read independently via process.env on both Railway services.
-- The worker (artistic-determination) had them configured and healthy;
-- qb-proxy-server had none of the three set, so the CRM's own status
-- endpoints (GET /estimate-followups/admin/automation-status,
-- GET /leads/:id/estimate-followup) reported "reply detection not yet
-- enabled" even while the real engine was running correctly.
--
-- Seeded here with the values CONFIRMED via live production log evidence
-- on 2026-12-09 (artistic-determination's own reminderWorker tick lines):
-- dryRun: true (safe — no live customer sending), replyDetectionEnabled:
-- true (healthy, "replyMonitoringReason":"ok" on every tick),
-- replyNotificationsEnabled: true (inferred from the var's presence as a
-- configured name on the worker; not independently confirmed from a real
-- reply event — see lib/estimateFollowupRuntimeConfig.js's own header).
--
-- ON CONFLICT DO NOTHING: this migration seeds the row ONCE. Once set, an
-- operator changes these values through the admin API
-- (lib/estimateFollowupRuntimeConfig.js#setRuntimeFlag), never by editing
-- this file or re-running the migration.
INSERT INTO app_settings (key, value, type)
VALUES (
  'estimate_followup_runtime_flags',
  '{"dryRun": true, "replyDetectionEnabled": true, "replyNotificationsEnabled": true, "setBy": "migration:2026-93:synced-from-live-worker-evidence", "setAt": null}'::jsonb,
  'json'
)
ON CONFLICT (key) DO NOTHING;
