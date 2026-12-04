-- =====================================================================
-- 2026-89-revision-event-durable-identity.sql — fixes a confirmed bug in
-- migration 2026-87's own uniqueness design: the A -> B -> A proposal-
-- revision scenario (e.g. $20,000 -> $18,000 -> $20,000, all three
-- genuinely re-issued by Handoff/QuickBooks) silently suppressed the
-- THIRD, legitimate revision event, because BOTH of 2026-87's uniqueness
-- mechanisms keyed off CONTENT alone, never off which real QuickBooks
-- sync observation produced that content:
--
--   1. estimate_revision_events UNIQUE (qb_estimate_id, new_fingerprint) —
--      the third transition's new_fingerprint (A) collides with the ROW
--      ALREADY WRITTEN for the first transition into A, so
--      `ON CONFLICT (qb_estimate_id, new_fingerprint) DO NOTHING` silently
--      discards the genuinely new event. Fixed by re-keying this table's
--      identity on (qb_estimate_id, qb_sync_token) instead — QuickBooks'
--      own SyncToken strictly increases on every real save of an Estimate
--      (confirmed: it is QuickBooks' documented optimistic-concurrency
--      counter, bumped on every write regardless of which fields
--      changed), so it uniquely identifies WHICH sync observation produced
--      a given fingerprint, never which CONTENT was produced. A real
--      duplicate/retried sync of the exact same unchanged QuickBooks state
--      reports the exact same SyncToken and is still correctly deduped;
--      three distinct real saves (A, then B, then back to A) carry three
--      distinct SyncTokens and are now three distinct, independently
--      qualifying events.
--
--   2. estimate_followup_sequences_one_per_fingerprint UNIQUE
--      (qb_estimate_id, proposal_fingerprint) WHERE both NOT NULL,
--      "regardless of status" (2026-87's own stated design) — this ALSO
--      independently blocked the third transition: once ANY sequence
--      (even one long since stopped/superseded) had ever been created for
--      (this estimate, fingerprint A), inserting a SECOND, fresh sequence
--      for the same pair would violate this index forever, no matter how
--      much later the content genuinely returned to A. Fixed by scoping
--      it to LIVE statuses only (WHERE status IN ('active','paused')),
--      the exact same convention estimate_followup_sequences_
--      one_live_per_estimate (migration 2026-74) already established for
--      the sibling, estimate-scoped index — a stopped/superseded sequence
--      no longer occupies this identity, so a later, genuinely fresh
--      sequence for the same (estimate, fingerprint) pair is allowed.
--      Concurrency safety (two simultaneous enrollment attempts for the
--      SAME estimate) is unaffected and in fact already double-covered by
--      estimate_followup_sequences_one_live_per_estimate, which is scoped
--      to qb_estimate_id alone (not fingerprint) and therefore blocks any
--      second LIVE sequence for the same estimate regardless of content —
--      this fingerprint-scoped index was always a secondary, narrower
--      backstop, never the sole protection.
--
-- qb_sync_token is added to estimate_revision_events itself (the evidence
-- column existed only on handoff_estimates before this) so the identity
-- key is self-contained and auditable on the event row. A NULL
-- qb_sync_token (never observed in practice — QuickBooks always returns
-- SyncToken on every Estimate — but defended against anyway) is excluded
-- from the unique index entirely (WHERE qb_sync_token IS NOT NULL), so a
-- hypothetical missing-SyncToken event is still recorded and still
-- processed, just without duplicate protection for that one row — see
-- lib/estimateRevisionDetection.js's header for this honestly-documented
-- edge case.
--
-- Both existing tables are modified additively; no row is deleted, no
-- row's existing data is altered. estimate_revision_events has zero rows
-- in any environment that has not yet deployed 2026-87 at all (this PR's
-- own, not-yet-released feature), so no backfill is needed or attempted.
-- =====================================================================

ALTER TABLE estimate_revision_events
  ADD COLUMN IF NOT EXISTS qb_sync_token TEXT;

ALTER TABLE estimate_revision_events
  DROP CONSTRAINT IF EXISTS estimate_revision_events_qb_estimate_id_new_fingerprint_key;

CREATE UNIQUE INDEX IF NOT EXISTS estimate_revision_events_one_per_sync_token
  ON estimate_revision_events (qb_estimate_id, qb_sync_token)
  WHERE qb_sync_token IS NOT NULL;

DROP INDEX IF EXISTS estimate_followup_sequences_one_per_fingerprint;

CREATE UNIQUE INDEX IF NOT EXISTS estimate_followup_sequences_one_per_fingerprint
  ON estimate_followup_sequences (qb_estimate_id, proposal_fingerprint)
  WHERE qb_estimate_id IS NOT NULL AND proposal_fingerprint IS NOT NULL
    AND status IN ('active', 'paused');
