-- T6 Telnyx: which carrier application Acalys routed a number to.
--
-- A Telnyx number reaches Acalys by naming the Call Control application Acalys owns as its
-- `connection_id`. Recorded once read back, for the same reason the Twilio number keeps its
-- owned voice URL: when the number is released, Acalys detaches it only if the number still
-- names Acalys' application. A number its owner has since pointed elsewhere is left alone.
ALTER TABLE phone_numbers
  ADD COLUMN carrier_owned_connection_id text,
  ADD CONSTRAINT phone_numbers_carrier_owned_connection_chk CHECK (
    carrier_owned_connection_id IS NULL OR carrier_owned_connection_id ~ '^[A-Za-z0-9_-]{1,128}$'
  );

COMMENT ON COLUMN phone_numbers.carrier_owned_connection_id IS
  'Carrier application id (Telnyx connection_id) last observed routing this number to Acalys.';
