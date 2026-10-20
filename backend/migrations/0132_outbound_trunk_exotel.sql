-- T6 Exotel outbound: Exotel bindings record Exotel's digest-auth edge as their carrier domain.
--
-- LiveKit dials `in.voip.exotel.com` (Exotel's edge "specifically used for SIP Auth") with the
-- binding's digest credential, which lives on the SIP trunk Acalys already owns in the account
-- (its carrier application), so the ExoPhones mapped to that trunk are the caller IDs it may
-- present. Replaced whole: 0129's rule plus Exotel.
ALTER TABLE telephony_outbound_trunk_bindings DROP CONSTRAINT telephony_outbound_trunk_bindings_domain_chk;
ALTER TABLE telephony_outbound_trunk_bindings ADD CONSTRAINT telephony_outbound_trunk_bindings_domain_chk CHECK (
  (provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\.pstn\.twilio\.com$')
  OR (provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')
  OR (provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')
  OR (provider_key = 'vobiz' AND carrier_domain_name = 'sip.vobiz.ai')
  OR (provider_key = 'exotel' AND carrier_domain_name = 'in.voip.exotel.com')
);
