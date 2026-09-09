-- ---------------------------------------------------------------------------
-- Phase 3B.1 -- which Assistant answers this number
-- ---------------------------------------------------------------------------
--
-- `phone_numbers` could say who OWNS a number, what carrier it came from and whether it is
-- registered, but nothing about what happens when it rings. A number was a record, not a
-- route.
--
-- Inbound routing is CONFIGURATION, which is why it lives here rather than being decided per
-- call: an inbound Call arrives with nothing but a destination number, and there is no request
-- to carry a choice. The number is the whole input, so the answer must already be stored.

ALTER TABLE phone_numbers
  ADD COLUMN inbound_assistant_id text,
  ADD COLUMN inbound_squad_id text;

COMMENT ON COLUMN phone_numbers.inbound_assistant_id IS
  'The Assistant that answers this number. Mutually exclusive with inbound_squad_id; NULL in both means the number is not routed and an inbound call is refused rather than answered by a default.';
COMMENT ON COLUMN phone_numbers.inbound_squad_id IS
  'The Squad that answers this number, entered at its entry member. Mutually exclusive with inbound_assistant_id.';

-- ---------------------------------------------------------------------------
-- A number never routes across a tenant boundary
-- ---------------------------------------------------------------------------
--
-- A plain foreign key proves the target EXISTS; it cannot prove it belongs to the same
-- organization. Without that proof one organization could point its number at another's
-- Assistant and answer calls with a script it does not own -- reading, in the process,
-- whatever that Assistant's Tools can reach.
--
-- Enforced by a COMPOSITE foreign key on (org_id, target_id) rather than by a row trigger.
-- Both refuse the write, but the key is the mechanism this schema already uses for exactly
-- this problem -- `squads_entry_assistant_org_fk`, `assistants_runtime_server_credential_fk`,
-- every Tool binding -- and it is structural: it costs no per-row plpgsql, it cannot be left
-- disabled by an ALTER TABLE ... DISABLE TRIGGER during maintenance, and it is checked again
-- by the same index on every future UPDATE without anyone maintaining a second code path.
--
-- The uniqueness these reference (`assistants_org_id_uidx`, `squads_org_id_uidx`) is already
-- in place for the same reason.
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_inbound_assistant_org_fk
    FOREIGN KEY (org_id, inbound_assistant_id)
    REFERENCES assistants (org_id, id)
    ON UPDATE RESTRICT
    ON DELETE RESTRICT;

ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_inbound_squad_org_fk
    FOREIGN KEY (org_id, inbound_squad_id)
    REFERENCES squads (org_id, id)
    ON UPDATE RESTRICT
    ON DELETE RESTRICT;

-- ---------------------------------------------------------------------------
-- A number answers with ONE thing
-- ---------------------------------------------------------------------------
--
-- Both set would leave "which one answers" decided by whichever branch of the resolver runs
-- first -- a question with no answer in the data, resolved differently by any two readers.
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_single_inbound_target_chk CHECK (
    NOT (inbound_assistant_id IS NOT NULL AND inbound_squad_id IS NOT NULL)
  );

-- Answering "which numbers point at this Assistant", which is what deleting one has to ask.
CREATE INDEX phone_numbers_inbound_assistant_idx
  ON phone_numbers(org_id, inbound_assistant_id) WHERE inbound_assistant_id IS NOT NULL;
CREATE INDEX phone_numbers_inbound_squad_idx
  ON phone_numbers(org_id, inbound_squad_id) WHERE inbound_squad_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Why RESTRICT, and what a soft delete deliberately does NOT do
-- ---------------------------------------------------------------------------
--
-- Assistants and Squads are SOFT-deleted in this system, so these clauses almost never fire;
-- they govern a HARD delete, where the alternatives are worse in both directions. SET NULL
-- would silently unroute a live number -- the number keeps ringing and nothing answers, with
-- no record of why. CASCADE would delete the registration, taking a carrier-owned asset with
-- an application row. RESTRICT refuses the delete instead, which is the only outcome an
-- operator can see and act on.
--
-- The case that actually happens is a soft delete: the row remains, the binding remains, and
-- the target is no longer usable. That is deliberately NOT repaired here. Silently unrouting
-- a number on soft delete would turn "your Assistant was deleted" into "your number stopped
-- working" with nothing connecting the two. The binding is kept, and inbound admission (3B.3)
-- refuses the Call with a reason naming the deleted target -- the message an operator can act
-- on.

-- ---------------------------------------------------------------------------
-- Where a call goes when the routed target cannot take it
-- ---------------------------------------------------------------------------
--
-- Empty means NO fallback, and that is a real choice rather than a missing value: without one
-- an unanswerable call is refused, which is better than transferring a caller somewhere nobody
-- chose. Anything else is held to the same E.164 shape as the registration's own number, so
-- the ingress can never hand the carrier a string it will reject.
--
-- A plain column rather than a second routing target: a fallback is a dialable address, not an
-- Acalys resource, so it has no tenancy to enforce and nothing to cascade from.
ALTER TABLE phone_numbers
  ADD COLUMN fallback_destination text NOT NULL DEFAULT '';

ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_fallback_destination_chk
    CHECK (fallback_destination = '' OR fallback_destination ~ '^\+[1-9][0-9]{6,14}$');

COMMENT ON COLUMN phone_numbers.fallback_destination IS
  'E.164 address a call transfers to when the routed target cannot take it. Empty means no fallback and the call is refused.';
