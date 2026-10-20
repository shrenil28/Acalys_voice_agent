-- T7 slice 4b: what each SMS cost, from the carrier's own record.
--
-- Twilio prices a message after it settles, on the message resource (`price`, `price_unit`), not
-- in the status callback. The telephony worker reads it once a message is final, retrying with
-- backoff while Twilio has not priced it yet, and records `unavailable` rather than guessing when
-- it never does. Inbound texts are priced too: carriers bill for them.
ALTER TABLE sms_messages
  ADD COLUMN price_state text NOT NULL DEFAULT 'pending' CHECK (price_state IN ('pending', 'priced', 'unavailable')),
  ADD COLUMN price_micros bigint CHECK (price_micros IS NULL OR price_micros >= 0),
  ADD COLUMN price_currency text CHECK (price_currency IS NULL OR price_currency ~ '^[A-Z]{3}$'),
  ADD COLUMN price_attempts integer NOT NULL DEFAULT 0 CHECK (price_attempts BETWEEN 0 AND 100),
  ADD COLUMN price_next_at timestamptz,
  ADD CONSTRAINT sms_messages_price_shape_chk CHECK (
    (price_state = 'priced') = (price_micros IS NOT NULL AND price_currency IS NOT NULL)
  );

-- A price, once known, is final.
CREATE FUNCTION guard_sms_message_price() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.price_state <> 'pending' AND (
       NEW.price_state IS DISTINCT FROM OLD.price_state
       OR NEW.price_micros IS DISTINCT FROM OLD.price_micros
       OR NEW.price_currency IS DISTINCT FROM OLD.price_currency) THEN
    RAISE EXCEPTION 'an sms message price is final' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sms_messages_price_guard BEFORE UPDATE ON sms_messages
  FOR EACH ROW EXECUTE FUNCTION guard_sms_message_price();

CREATE INDEX sms_messages_price_due_idx ON sms_messages (price_next_at NULLS FIRST, created_at)
  WHERE price_state = 'pending' AND provider_message_id IS NOT NULL;
