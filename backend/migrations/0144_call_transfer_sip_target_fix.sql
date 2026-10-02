-- Fix: every transfer to a SIP URI was refused by the database.
--
-- 0117's target CHECK wrote the SIP host as `[^\s]{1,260}`. PostgreSQL's regex engine caps a
-- bounded repetition at 255, so that pattern does not compile, and it is compiled when a row is
-- CHECKED, not when the constraint is created: the migration applied cleanly, and then every
-- `destination_kind = 'sip'` insert failed with "invalid regular expression". A phone transfer
-- never reached that branch, which is why nothing noticed. Found by the T7 4a guard that scans
-- migrations for repetition counts PostgreSQL cannot compile.
--
-- Same rule, written so it compiles: a 1-64 character user part, and a host of 1-260 non-space
-- characters bounded by length rather than by repetition.
ALTER TABLE call_transfers DROP CONSTRAINT call_transfers_check;
ALTER TABLE call_transfers ADD CONSTRAINT call_transfers_target_chk CHECK (
  (destination_kind = 'phone' AND target ~ '^\+[1-9][0-9]{6,14}$')
  OR (destination_kind = 'sip'
      AND target ~ '^sips?:[^@[:space:]]{1,64}@[^[:space:]]+$'
      AND char_length(substring(target from '@(.*)$')) BETWEEN 1 AND 260)
);
