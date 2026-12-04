-- =====================================================================
-- 2026-87-estimate-followup-revision-tracking.sql — "Fully Automatic
-- Estimate and Change Order Follow-Up" (December 2026 business-owner
-- directive). Supersedes the QuickBooks EmailStatus-based automatic
-- enrollment trigger (lib/estimateFollowupEngine.js#runAutoEnrollmentScan,
-- PR #64/#94) with a QuickBooks-SYNC-based trigger: the successful sync of
-- a qualifying NEW or SUBSTANTIVELY REVISED proposal (lib/
-- estimateRevisionDetection.js's content fingerprint — never raw sync/
-- modification timestamps, never QuickBooks EmailStatus) is now the
-- approved operational trigger. See lib/estimateRevisionDetection.js for
-- the full design rationale and lib/estimateFollowupActivationCutoff.js
-- (PR #94, reused unchanged) for the persisted, explicitly-approved
-- activation gate this still sits behind.
--
-- 1. handoff_estimates gains the raw evidence this detection needs —
--    ZERO new QuickBooks API calls: `qb_sync_token`/`qb_last_updated_time`
--    (QuickBooks' own SyncToken/MetaData.LastUpdatedTime — corroborating/
--    diagnostic only, never the sole trigger) and `proposal_fingerprint`
--    (our own computed, normalized content hash of the customer-facing
--    proposal — TotalAmt + Line items + CustomerMemo; explicitly NEVER
--    TxnDate, SyncToken alone, PrivateNote, or any purely administrative
--    field). `proposal_fingerprint_computed_at` is diagnostic only.
--
--    CRITICAL SAFETY PROPERTY this schema gives for free, with NO separate
--    backfill/baseline script needed: every row that already exists in
--    this table today has `proposal_fingerprint IS NULL`. The FIRST time
--    the new sync code computes a real fingerprint for an EXISTING row
--    (one whose `proposal_fingerprint` is still NULL), it is treated as
--    establishing that row's baseline — recorded, never itself logged as
--    a qualifying revision event, and never auto-enrolled. ONLY a
--    SUBSEQUENT, genuine CHANGE from an already-recorded fingerquoteprint
--    qualifies. A brand-new `handoff_estimates` row (no prior row at all
--    for that qb_estimate_id) is the one case that DOES qualify on first
--    sight — a customer's genuinely first estimate. This is what
--    "establish a durable baseline... so routine synchronization does not
--    misclassify historical documents as new" means in this design: it
--    happens automatically, is in place before the FIRST sync tick
--    completes after this deploys, and requires no separate migration
--    step — but automatic ENROLLMENT remains fully blocked regardless
--    until an operator explicitly approves an activation cutoff
--    (lib/estimateFollowupActivationCutoff.js, unchanged) — see that
--    module's and lib/estimateRevisionDetection.js's own headers for the
--    documented operator procedure (let at least one full sync cycle
--    complete, confirm via the Dry-Run Report's new
--    `pending_estimates_without_baseline` count, THEN approve a cutoff
--    dated after that point).
--
-- 2. estimate_followup_sequences gains `proposal_fingerprint` (the exact
--    content snapshot this sequence was enrolled against — durable,
--    auditable "current revision identifier"), `proposal_role` (whether
--    this proposal's follow-up is subject to the lead's overall Sold/Lost
--    disqualification, or is independent "additional work" issued AFTER
--    the lead was already Sold — see lib/estimateFollowupEligibility.js),
--    and `superseded_by_sequence_id` (set on an OLD sequence when a newer
--    revision of the SAME qb_estimate_id supersedes it — the previous
--    sequence and its full activity history are NEVER deleted or
--    modified beyond this one pointer + its own existing stopped_reason/
--    stopped_at/stopped_by columns).
--
--    `enrollment_method`'s CHECK is widened to add 'auto_qb_sync_revision'
--    — the new trigger's own attributable value, kept alongside every
--    existing value (including 'auto_qb_email_status', now superseded but
--    never deleted — historical rows enrolled under it keep their real,
--    accurate history).
--
-- 3. estimate_followup_sequences_one_live_per_lead (migration 2026-70) is
--    DROPPED. This was the ONE constraint standing in the way of
--    "independent, simultaneously pending proposals for the same lead"
--    (a change order while the original project's follow-up — if any
--    were still open — is unrelated; two genuinely independent additional
--    proposals). estimate_followup_sequences_one_live_per_estimate
--    (migration 2026-74, scoped by qb_estimate_id — UNCHANGED) remains
--    the real liveness guard: at most one active/paused sequence per
--    SPECIFIC QuickBooks estimate at a time — which is exactly right,
--    since a revision of THAT SAME estimate must supersede its own prior
--    sequence before a new one starts, while a DIFFERENT qb_estimate_id
--    (a separate proposal/change order) was never blocked by it at all.
--
-- 4. A NEW partial unique index, estimate_followup_sequences_one_per_fingerprint,
--    on (qb_estimate_id, proposal_fingerprint) WHERE both are NOT NULL —
--    regardless of status (never scoped to active/paused only) — is the
--    concurrency-safe backstop against ever creating two sequences for
--    the IDENTICAL content snapshot of the same estimate, even across a
--    completed/stopped one from a worker restart or duplicate sync tick.
--    CORRECTED by migration 2026-89: "regardless of status" was a
--    confirmed bug, not a deliberate design choice — it silently blocked
--    a genuine A -> B -> A revision sequence (e.g. $20,000 -> $18,000 ->
--    $20,000 again) from ever re-enrolling once content returned to a
--    PREVIOUSLY-SEEN fingerprint, even long after the first sequence for
--    that fingerprint had stopped/superseded. 2026-89 rescopes this index
--    to WHERE status IN ('active','paused') — a terminal sequence no
--    longer occupies this identity — and additionally re-keys
--    estimate_revision_events' own duplicate protection on
--    (qb_estimate_id, qb_sync_token) rather than content fingerprint
--    alone, for the same reason. See 2026-89's own header and
--    lib/estimateRevisionDetection.js's "DURABLE REVISION-EVENT IDENTITY"
--    section for the full fix. Concurrency safety for the common case
--    (two workers racing on the SAME estimate) was never solely carried
--    by this index anyway — estimate_followup_sequences_one_live_per_estimate
--    (migration 2026-74), scoped to qb_estimate_id alone, already blocks
--    any second LIVE sequence for the same estimate regardless of content.
--    Existing rows all have proposal_fingerprint NULL, and Postgres never
--    treats two NULLs as equal in a unique index, so this is safe to add
--    with zero backfill.
--
-- 5. estimate_revision_events — a new, append-only audit log: one row per
--    DETECTED qualifying revision (lead_id, handoff_estimate_id,
--    qb_estimate_id, qb_estimate_number, previous/new fingerprint,
--    previous/new amount, detected_at, outcome, outcome_detail,
--    resulting_sequence_id). This is BOTH the durable "why is this
--    customer getting this email" audit trail the CRM UI surfaces AND
--    the scan's own idempotency gate (UNIQUE (qb_estimate_id,
--    new_fingerprint) — an already-evaluated fingerprint, whatever its
--    recorded outcome, is never re-evaluated or re-logged by a later
--    tick, worker restart, or duplicate sync).
--
-- Entirely additive; no existing row is modified, no existing constraint
-- used by any OTHER feature is touched. db/migrate.js's own startup-
-- blocking-risk convention applies — verified against the current schema
-- shape before merging (see lib/estimateRevisionDetection.js's own test
-- coverage).
-- =====================================================================

ALTER TABLE handoff_estimates
  ADD COLUMN IF NOT EXISTS qb_sync_token TEXT,
  ADD COLUMN IF NOT EXISTS qb_last_updated_time TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS proposal_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS proposal_fingerprint_computed_at TIMESTAMPTZ;

ALTER TABLE estimate_followup_sequences
  ADD COLUMN IF NOT EXISTS proposal_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS proposal_role TEXT NOT NULL DEFAULT 'original_sale'
    CHECK (proposal_role IN ('original_sale', 'additional_work')),
  ADD COLUMN IF NOT EXISTS superseded_by_sequence_id UUID REFERENCES estimate_followup_sequences(id);

ALTER TABLE estimate_followup_sequences
  DROP CONSTRAINT IF EXISTS estimate_followup_sequences_enrollment_method_check;
ALTER TABLE estimate_followup_sequences
  ADD CONSTRAINT estimate_followup_sequences_enrollment_method_check
  CHECK (enrollment_method IN ('confirm_sent', 'manual_enroll', 'auto_qb_email_status', 'auto_post_appointment_sync', 'auto_qb_sync_revision'));

DROP INDEX IF EXISTS estimate_followup_sequences_one_live_per_lead;

CREATE UNIQUE INDEX IF NOT EXISTS estimate_followup_sequences_one_per_fingerprint
  ON estimate_followup_sequences (qb_estimate_id, proposal_fingerprint)
  WHERE qb_estimate_id IS NOT NULL AND proposal_fingerprint IS NOT NULL;

CREATE TABLE IF NOT EXISTS estimate_revision_events (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id                UUID REFERENCES leads(id) ON DELETE CASCADE,
  handoff_estimate_id    UUID REFERENCES handoff_estimates(id) ON DELETE SET NULL,
  qb_estimate_id         TEXT NOT NULL,
  qb_estimate_number     TEXT,
  previous_fingerprint   TEXT,
  new_fingerprint        TEXT NOT NULL,
  previous_amount        NUMERIC(12,2),
  new_amount             NUMERIC(12,2),
  detected_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  outcome                TEXT NOT NULL CHECK (outcome IN (
                            'pending_enrollment', 'enrolled', 'superseded_previous_and_enrolled',
                            'blocked_historical', 'blocked_ineligible',
                            'blocked_cutoff_not_configured', 'baseline_established'
                          )),
  outcome_detail         TEXT,
  resulting_sequence_id  UUID REFERENCES estimate_followup_sequences(id),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (qb_estimate_id, new_fingerprint)
);
CREATE INDEX IF NOT EXISTS estimate_revision_events_lead_idx ON estimate_revision_events (lead_id, created_at DESC);
