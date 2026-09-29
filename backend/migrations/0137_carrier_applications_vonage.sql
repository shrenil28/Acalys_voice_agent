-- T6: Vonage numbers are linked to a Voice application Acalys owns in the customer's account --
-- its carrier application, one per account like every other carrier's.
ALTER TABLE telephony_carrier_applications DROP CONSTRAINT telephony_carrier_applications_provider_chk;
ALTER TABLE telephony_carrier_applications ADD CONSTRAINT telephony_carrier_applications_provider_chk
  CHECK (provider_key IN ('telnyx', 'plivo', 'vobiz', 'exotel', 'cloudonix', 'vonage'));
