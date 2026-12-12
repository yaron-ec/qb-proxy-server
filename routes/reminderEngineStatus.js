/* eslint-disable no-undef */
/**
 * GET  /api/v1/reminder-engine-status       — admin-only, read-only.
 * POST /api/v1/reminder-engine-status/check — admin-only, forced dry-run.
 *
 * Admin-JWT-gated replacement for the Settings > Automations > Appointment
 * Reminders card's previous, nonexistent `/reminders/test` endpoint — a
 * leftover from a pre-Railway implementation that never existed on this
 * backend, so the button always failed. See lib/reminderEngineStatus.js's
 * own header for the full explanation and the real-data sources this
 * reuses, and why `check` can never send a duplicate customer reminder.
 */
'use strict';

const express = require('express');
const { requireAuth, requireAdmin } = require('../lib/rbac');
const { getEngineStatus, runSafeDiagnosticCheck } = require('../lib/reminderEngineStatus');

const router = express.Router();

router.get('/reminder-engine-status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const status = await getEngineStatus();
    res.json(status);
  } catch (e) {
    console.error('[reminder-engine-status] error:', e.message);
    res.status(500).json({ error: 'reminder_engine_status_failed', message: e.message });
  }
});

router.post('/reminder-engine-status/check', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await runSafeDiagnosticCheck({ triggeredBy: `admin-ui:${req.user?.email || 'unknown'}` });
    res.json(result);
  } catch (e) {
    console.error('[reminder-engine-status] check error:', e.message);
    res.status(500).json({ error: 'reminder_engine_check_failed', message: e.message });
  }
});

module.exports = router;
