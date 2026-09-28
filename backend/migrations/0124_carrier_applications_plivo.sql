-- T6: Plivo (and Vobiz, whose API has the same shape) route numbers through an application
-- Acalys owns, exactly as Telnyx does: carrier applications are no longer Telnyx-only.
ALTER TABLE telephony_carrier_applications DROP CONSTRAINT telephony_carrier_applications_provider_chk;
ALTER TABLE telephony_carrier_applications ADD CONSTRAINT telephony_carrier_applications_provider_chk
  CHECK (provider_key IN ('telnyx', 'plivo', 'vobiz'));
