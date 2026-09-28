-- T6 Plivo outbound: Zentrunk bindings record Plivo's marker as their carrier domain.
--
-- Plivo gives each Zentrunk trunk its own `<id>.zt.plivo.com` domain, and a binding creates a
-- trunk per credential generation, so no single domain identifies the binding; the Plivo pass
-- resolves the current generation's domain and hands it to LiveKit. Replaced whole: 0121's rule
-- plus Plivo.
ALTER TABLE telephony_outbound_trunk_bindings DROP CONSTRAINT telephony_outbound_trunk_bindings_domain_chk;
ALTER TABLE telephony_outbound_trunk_bindings ADD CONSTRAINT telephony_outbound_trunk_bindings_domain_chk CHECK (
  (provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\.pstn\.twilio\.com$')
  OR (provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')
  OR (provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')
);
