-- ---------------------------------------------------------------------------
-- Phase 3B.4 P0 -- freezing the SIP binding at ADMISSION, and converging rotation
-- ---------------------------------------------------------------------------
--
-- Two crash windows, both of which end with a call carried by configuration it was never
-- admitted against.
--
-- ## 1. The binding was frozen too late
--
-- The room and its binding were committed when the answer was produced, one transaction after
-- the Call was admitted. A process that died in between left an `admitted` row with no runtime
-- session -- and the carrier's retry then resolved the organization's CURRENT project:
--
--     readiness passes on P1  ->  Call admitted  ->  CRASH
--       ->  organization moves to P2  ->  carrier retries
--       ->  no session exists  ->  the P1-era Call is carried through P2
--
-- Nothing detected it. The Call's frozen runtime resolution still named P1's accounts while its
-- media ran in P2, and both halves looked healthy.
--
-- So the binding becomes immutable in the SAME transaction that commits `admitted`. The room
-- token can still be minted later -- it is per-call and derived from nothing -- but WHICH
-- LiveKit project and trunk carry the call is part of the admission decision, exactly like the
-- Assistant version and the provider accounts frozen beside it.
ALTER TABLE inbound_call_admissions
  ADD COLUMN sip_binding_id text
    REFERENCES livekit_sip_bindings(id) ON UPDATE RESTRICT ON DELETE RESTRICT;

COMMENT ON COLUMN inbound_call_admissions.sip_binding_id IS
  'The LiveKit SIP binding this call was ADMITTED against, frozen with the admission and immutable. NULL only for rows that never reached `admitted`.';

-- The same shape rule the organization and Call already follow: past `admitted`, the row must
-- name what it admitted. A state claiming a live call whose media path nothing recorded is one
-- a replay cannot safely answer.
ALTER TABLE inbound_call_admissions
  ADD CONSTRAINT inbound_call_admissions_binding_shape_chk CHECK (
    state IN ('admitting', 'refused', 'caller_abandoned')
    OR sip_binding_id IS NOT NULL
  );

CREATE INDEX inbound_call_admissions_binding_idx
  ON inbound_call_admissions (sip_binding_id)
  WHERE sip_binding_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. A rotated SIP secret has two truths, and only one of them was recorded
-- ---------------------------------------------------------------------------
--
-- `secret_generation` said what Acalys WANTS LiveKit to hold. Nothing said what LiveKit
-- actually holds -- and LiveKit does not return an inbound trunk's password, so no readback can
-- establish it. A binding was therefore answerable with generation N+1 the instant the local
-- ciphertext changed, while the trunk still expected N: every answering document emitted in
-- that window carried a credential the provider would reject.
--
-- `remote_secret_generation` is explicit write evidence. It advances only after
-- `UpdateSIPInboundTrunk` has successfully applied that exact secret, and never as a side
-- effect of generating one.
ALTER TABLE livekit_sip_bindings
  ADD COLUMN remote_secret_generation integer NOT NULL DEFAULT 0;

COMMENT ON COLUMN livekit_sip_bindings.remote_secret_generation IS
  'The secret generation LiveKit has been observed to accept. Advances only after a successful UpdateSIPInboundTrunk applying exactly that secret; never on local generation alone.';

-- A generation can be wanted before it is applied, never the reverse: a remote generation ahead
-- of the local one would mean LiveKit holds a secret this deployment cannot produce.
ALTER TABLE livekit_sip_bindings
  ADD CONSTRAINT livekit_sip_bindings_remote_generation_chk
    CHECK (remote_secret_generation >= 0 AND remote_secret_generation <= secret_generation);

-- Readiness now requires the credential to have landed.
--
-- Rewritten in full because a CHECK is one expression: the three original clauses are unchanged
-- and the fourth is new. This is what makes "no call may receive generation N+1 while LiveKit
-- still expects N" structural rather than a rule a service is trusted to remember.
ALTER TABLE livekit_sip_bindings
  DROP CONSTRAINT livekit_sip_bindings_ready_requires_evidence_chk;

ALTER TABLE livekit_sip_bindings
  ADD CONSTRAINT livekit_sip_bindings_ready_requires_evidence_chk CHECK (
    status <> 'ready' OR (
      remote_inbound_trunk_id IS NOT NULL
      AND remote_dispatch_rule_id IS NOT NULL
      AND observed_revision IS NOT NULL
      AND observed_revision = desired_revision
      AND remote_secret_generation = secret_generation
    )
  );

-- Existing rows were provisioned with their first secret already applied by `createInboundTrunk`.
UPDATE livekit_sip_bindings SET remote_secret_generation = secret_generation;

-- ---------------------------------------------------------------------------
-- 3. Retirement is eligibility, not health
-- ---------------------------------------------------------------------------
--
-- `retired_at` answers "may a NEW call choose this binding". It was conflated with health by a
-- constraint forbidding a retired binding from being `ready`, which forced retirement to
-- overwrite the status -- destroying the only record of whether the binding still worked for
-- the calls that had already frozen it.
--
-- The two questions are now separate, and the code that reads them is too: eligibility for a
-- new call requires `retired_at IS NULL`; usability for a call that already froze the binding
-- requires health, and health alone. A binding known to be broken is refused for BOTH, with no
-- fallback to whatever project the organization has moved to since.
ALTER TABLE livekit_sip_bindings
  DROP CONSTRAINT livekit_sip_bindings_retired_not_ready_chk;

-- ---------------------------------------------------------------------------
-- The frozen binding is identity, and identity does not change
-- ---------------------------------------------------------------------------
--
-- Written into the transition trigger beside the carrier identity it belongs with. Once an
-- admission names the binding it was admitted against, no later write may re-point it: doing so
-- is precisely the crash-window bug this migration exists to close, only performed deliberately.
--
-- NULL -> a value is permitted exactly once, which is the `admitting -> admitted` move itself.
CREATE OR REPLACE FUNCTION enforce_inbound_admission_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  legal jsonb := '{
    "admitting":        ["refused", "admitted", "caller_abandoned"],
    "admitted":         ["answer_requested", "caller_abandoned"],
    "answer_requested": ["answered", "answer_failed"],
    "answered":         ["provisioning", "provisioning_failed", "caller_abandoned"],
    "provisioning":     ["active", "provisioning_failed", "caller_abandoned"]
  }'::jsonb;
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    -- A state with no outgoing edges is terminal: refused, caller_abandoned, answer_failed,
    -- provisioning_failed and active. Naming them by their ABSENCE from the map above means a
    -- new terminal state cannot be added and silently left mutable.
    IF NOT (legal ? OLD.state) THEN
      RAISE EXCEPTION 'inbound admission state % is terminal and cannot change', OLD.state
        USING ERRCODE = '23514';
    END IF;
    IF NOT (legal -> OLD.state ? NEW.state) THEN
      RAISE EXCEPTION 'inbound admission cannot move from % to %', OLD.state, NEW.state
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- The carrier's identity for a call never changes. Rewriting it would move an admission onto
  -- a different ringing phone and break the idempotency the unique index provides.
  IF NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.provider_call_id IS DISTINCT FROM OLD.provider_call_id THEN
    RAISE EXCEPTION 'inbound admission carrier identity is immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.sip_binding_id IS NOT NULL
     AND NEW.sip_binding_id IS DISTINCT FROM OLD.sip_binding_id THEN
    RAISE EXCEPTION 'inbound admission SIP binding is immutable once frozen'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
