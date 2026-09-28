-- T6 provider breadth: phone-number registrations for every catalogued carrier.
--
-- The same rule as 0104 with the carrier list widened to the carriers catalogued in 0123. Which
-- carriers may actually register a number is decided by the telephony registry's capabilities
-- (the API refuses one whose adapters have not landed); this constraint only stops the database
-- from being the thing that says no to a carrier that has.
ALTER TABLE phone_numbers DROP CONSTRAINT phone_numbers_registration_check;
ALTER TABLE phone_numbers
  ADD CONSTRAINT phone_numbers_registration_check CHECK (
    registration_status = 'legacy' OR (
      provider IN ('twilio', 'vonage', 'telnyx', 'plivo', 'vobiz', 'exotel', 'cloudonix', 'asterisk')
      AND number IS NOT NULL
      AND number ~ '^\+[1-9][0-9]{6,14}$'
      AND sip_uri IS NULL
      AND char_length(name) <= 120
      AND (NOT sms_enabled OR provider = 'twilio')
      AND (
        provider_secret_ciphertext IS NOT NULL
        OR telephony_provider_account_id IS NOT NULL
        OR deprovisioned_at IS NOT NULL
      )
    )
  );
