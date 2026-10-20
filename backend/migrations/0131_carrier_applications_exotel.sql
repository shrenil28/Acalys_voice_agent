-- T6: Exotel's numbers reach Acalys through a SIP trunk Acalys owns in the customer's account --
-- its "application". The trunk's destination URI is the organization's LiveKit SIP host, and each
-- imported ExoPhone is mapped to it; one trunk per account, like every carrier application.
ALTER TABLE telephony_carrier_applications DROP CONSTRAINT telephony_carrier_applications_provider_chk;
ALTER TABLE telephony_carrier_applications ADD CONSTRAINT telephony_carrier_applications_provider_chk
  CHECK (provider_key IN ('telnyx', 'plivo', 'vobiz', 'exotel'));
