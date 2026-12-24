/* eslint-disable no-undef */
'use strict';

/**
 * emailSendResultCheckedAudit.test.js — source-level regression guard.
 *
 * emailService.send() does NOT throw on a refused send (e.g. a confirmed
 * hard bounce) -- it returns { ok: false, suppressed: true, reason } instead.
 * A December 2026 audit found FOUR real call sites (lib/reminderEngine.js
 * x2, lib/estimateFollowupEngine.js, lib/soldWelcomeEmail.js,
 * lib/taskReminderEngine.js) that treated ANY non-throwing result as a
 * successful send -- recording a refused, never-actually-delivered message
 * as 'sent' (often with a null gmail_message_id). All five are now fixed.
 *
 * This is a structural guard against that exact bug class recurring: for
 * every customer/staff-facing automated-email file this codebase has,
 * every `emailService.send(` call must be followed, before the next such
 * call (or end of file), by a check on the result's `.ok` field. It is
 * deliberately permissive about the exact shape of that check (an `if
 * (result.ok)`, `if (!r.ok)`, etc.) -- it only proves the result's `ok`
 * field is read at all, never that the branching logic itself is correct
 * (that's each file's own dedicated test's job).
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

// Every file with at least one customer-or-staff-facing automated-email
// send call site, confirmed via a full `grep -rn emailService.send( lib/`
// audit (December 2026). Deliberately excludes files whose ONLY calls are
// fire-and-forget staff alerts about a DIFFERENT system already correctly
// using try/catch around a call whose return value genuinely doesn't need
// branching (e.g. a one-shot notification where any outcome is logged the
// same way) -- those are reviewed individually, not swept into this guard.
const FILES_REQUIRING_OK_CHECK = [
  'lib/reminderEngine.js',
  'lib/estimateFollowupEngine.js',
  'lib/soldWelcomeEmail.js',
  'lib/taskReminderEngine.js',
  'lib/emailCampaignEngine.js',
];

for (const relPath of FILES_REQUIRING_OK_CHECK) {
  test(`${relPath}: every emailService.send() call site checks the result's .ok field before treating it as sent`, () => {
    const source = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    const callIndices = [];
    // Only a call site whose result is CAPTURED into a variable
    // (`const x = await emailService.send(...)`) can possibly feed into a
    // later "mark this as sent" decision — a fire-and-forget call with no
    // captured result (e.g. a best-effort internal staff notification
    // chained with .catch()) structurally cannot have this bug, since
    // nothing downstream even has access to its outcome. This also
    // sidesteps matching the literal text "emailService.send()" inside
    // this file's own explanatory comments.
    const re = /(?:const|let)\s+\w+\s*=\s*await\s+emailService\.send\(\s*\{/g;
    let m;
    while ((m = re.exec(source))) callIndices.push(m.index);
    assert.ok(callIndices.length > 0, `expected at least one emailService.send( call in ${relPath}`);

    for (let i = 0; i < callIndices.length; i++) {
      const start = callIndices[i];
      const end = i + 1 < callIndices.length ? callIndices[i + 1] : source.length;
      const block = source.slice(start, Math.min(end, start + 4000));
      assert.match(
        block, /\.ok\b/,
        `emailService.send( call at offset ${start} in ${relPath} never appears to check its result's .ok field`
      );
    }
  });
}
