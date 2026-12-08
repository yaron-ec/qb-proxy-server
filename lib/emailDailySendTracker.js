/* eslint-disable no-undef */
/**
 * emailDailySendTracker — a durable, cross-process-safe counter of how many
 * emails this installation has ACTUALLY sent today, via Gmail, through
 * lib/emailService.js.
 *
 * Why this is new: before Email Campaigns, every email this codebase ever
 * sent was triggered by a single logical event (one reminder, one reply
 * notification, one welcome email) — there was never a plausible path to
 * approaching Gmail's documented per-sending-user volume limits, so no
 * pacing/volume tracking existed anywhere. A bulk campaign is the first
 * caller that can realistically approach that ceiling, especially stacked
 * on the SAME Gmail account's existing transactional traffic — this
 * tracker counts BOTH (every real send through emailService.js, not only
 * campaign sends), so the campaign engine can see the installation's true
 * total before deciding it's safe to send more.
 *
 * Deliberately NOT a hard, provider-confirmed quota: Gmail API's own
 * documented limit (~2,000 recipients/24h per sending user, per Google's
 * public documentation — not independently reproducible from this
 * environment) is treated as the ceiling to stay well clear of, never as a
 * number this code claims to enforce authoritatively. `DAILY_SEND_CAP`
 * defaults conservatively below that figure specifically to leave headroom
 * for the account's other, pre-existing transactional email traffic.
 */
'use strict';

const db = require('../db/client');

// Conservative default — comfortably under Gmail's documented ~2,000/24h
// per-sending-user ceiling, leaving headroom for this SAME account's other
// transactional traffic (reminders, estimate follow-ups, notifications)
// that runs independently of any campaign. Overridable per installation.
function getDailyCap() {
  const n = parseInt(process.env.EMAIL_CAMPAIGN_DAILY_SEND_CAP, 10);
  return Number.isFinite(n) && n > 0 ? n : 1500;
}

function todayKey() {
  // A plain calendar-day key in the installation's own configured timezone
  // would need an extra company-config read on every check; UTC calendar
  // day is deliberately used instead — the cap is a soft safety margin, not
  // a precise legal boundary, so a day-boundary that doesn't exactly match
  // Pacific midnight is an acceptable, documented simplification.
  return new Date().toISOString().slice(0, 10);
}

/** Increments today's sent counter — call once per REAL Gmail send (never for an idempotent replay/skip). */
async function recordSend(count = 1) {
  const day = todayKey();
  await db.query(
    `INSERT INTO email_daily_send_counts (send_date, sent_count) VALUES ($1, $2)
     ON CONFLICT (send_date) DO UPDATE SET sent_count = email_daily_send_counts.sent_count + $2`,
    [day, count]
  );
}

async function getTodaysSentCount() {
  const { rows } = await db.query(`SELECT sent_count FROM email_daily_send_counts WHERE send_date = $1`, [todayKey()]);
  return rows[0] ? parseInt(rows[0].sent_count, 10) || 0 : 0;
}

/** Returns { allowed, sentToday, cap, remaining } — never throws; fails OPEN (allowed:true) on a read error so a transient DB hiccup never silently blocks all sending (the ordinary per-recipient suppression/validity checks remain the real safety net). */
async function checkDailyCapacity() {
  const cap = getDailyCap();
  try {
    const sentToday = await getTodaysSentCount();
    return { allowed: sentToday < cap, sentToday, cap, remaining: Math.max(0, cap - sentToday) };
  } catch (e) {
    return { allowed: true, sentToday: null, cap, remaining: null, checkError: e.message };
  }
}

module.exports = { getDailyCap, recordSend, getTodaysSentCount, checkDailyCapacity };
