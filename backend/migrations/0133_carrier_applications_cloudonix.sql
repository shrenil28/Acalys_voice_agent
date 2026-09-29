-- T6: Cloudonix numbers (DNIDs) are routed to a CXML voice application Acalys owns on the
-- customer's domain -- its carrier application, one per account like every other carrier's.
ALTER TABLE telephony_carrier_applications DROP CONSTRAINT telephony_carrier_applications_provider_chk;
ALTER TABLE telephony_carrier_applications ADD CONSTRAINT telephony_carrier_applications_provider_chk
  CHECK (provider_key IN ('telnyx', 'plivo', 'vobiz', 'exotel', 'cloudonix'));
