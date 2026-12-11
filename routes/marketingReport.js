/* eslint-disable no-undef */
/**
 * marketingReport — admin-only, read-only server-side proxy for the
 * Website & Growth reporting API (December 2026 Marketing Dashboard).
 *
 *   GET /api/v1/marketing/growth-report?days=N
 *
 * This CRM never duplicates the publishing engine, the AI topic pipeline,
 * or the approval-email notifier that already live in the
 * ec-construction-group-website repo (see that repo's own
 * docs/CRM-REPORTING-API.md) — this route is a thin, read-only pass-through
 * so an admin can see that system's own state inside the CRM, never a
 * second source of truth. Website & Growth remains the single source of
 * truth for publishing/approvals; this route creates, modifies, or
 * triggers NOTHING on that side.
 *
 * Auth: admin only — this is explicitly one of the "sensitive
 * administrative sections" the request asked to keep admin-gated (never
 * requireCampaignManager, which is a separate, narrower grant for the
 * Email Campaigns feature alone and must not widen to cover this).
 *
 * The upstream bearer token (CRM_REPORT_TOKEN) is read server-side ONLY —
 * never sent to, logged by, or returned to the browser. It is never
 * included in any error response body either; every failure is mapped to
 * one of a small set of generic, typed reasons.
 */
'use strict';

const express = require('express');
const { requireAuth, requireRole } = require('../lib/rbac');
const { rateLimit } = require('../lib/rateLimit');

const router = express.Router();
router.use(requireAuth, requireRole('admin'));

const UPSTREAM_BASE = 'https://ecconstructiongroup.com/api/report/growth';
const UPSTREAM_TIMEOUT_MS = 10000;

// A page refresh (even the 10-minute auto-refresh) is cheap, but guard
// against a runaway client loop hammering the real website the same way
// routes/systemInfo.js's own ?verify=1 path is rate-limited.
const reportRateLimit = rateLimit({ windowMs: 60 * 1000, max: 20 });

function classifyUpstreamStatus(status) {
  if (status === 200) return null; // success
  if (status === 401) return 'upstream_unauthorized';
  if (status === 429) return 'upstream_rate_limited';
  if (status === 502) return 'upstream_unavailable';
  if (status === 503) return 'not_configured';
  return 'upstream_unexpected';
}

router.get('/growth-report', reportRateLimit, async (req, res) => {
  const token = process.env.CRM_REPORT_TOKEN || '';
  if (!token || token.length < 32) {
    return res.json({ ok: false, reason: 'not_configured', message: 'CRM_REPORT_TOKEN is not configured on this backend service yet.' });
  }

  let days = parseInt(req.query.days, 10);
  if (!Number.isFinite(days)) days = 60;
  days = Math.max(7, Math.min(120, days));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const upstreamRes = await fetch(`${UPSTREAM_BASE}?days=${days}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    clearTimeout(timeout);

    const reason = classifyUpstreamStatus(upstreamRes.status);
    if (reason) {
      // Never forward the upstream response body verbatim -- it could
      // theoretically change shape/wording independently of this contract.
      return res.json({ ok: false, reason, message: `Website & Growth reporting API returned HTTP ${upstreamRes.status}.` });
    }

    const data = await upstreamRes.json();
    return res.json({ ok: true, data, fetched_at: new Date().toISOString() });
  } catch (e) {
    clearTimeout(timeout);
    const aborted = e.name === 'AbortError';
    console.error('[marketing-report] upstream fetch failed:', e.message);
    return res.json({ ok: false, reason: aborted ? 'upstream_timeout' : 'upstream_unexpected', message: aborted ? 'Website & Growth reporting API did not respond in time.' : 'Failed to reach the Website & Growth reporting API.' });
  }
});

module.exports = router;
