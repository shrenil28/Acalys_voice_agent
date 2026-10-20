-- T6 Vobiz outbound: Vobiz bindings record Vobiz's marker as their carrier domain.
--
-- Vobiz gives each trunk its own `<trunk_id>.sip.vobiz.ai` domain, known only once the trunk
-- exists, so the binding records the fixed marker and the Vobiz pass resolves the real domain.
-- Replaced whole: 0126's rule plus Vobiz.
ALTER TABLE telephony_outbound_trunk_bindings DROP CONSTRAINT telephony_outbound_trunk_bindings_domain_chk;
ALTER TABLE telephony_outbound_trunk_bindings ADD CONSTRAINT telephony_outbound_trunk_bindings_domain_chk CHECK (
  (provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\.pstn\.twilio\.com$')
  OR (provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')
  OR (provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')
  OR (provider_key = 'vobiz' AND carrier_domain_name = 'sip.vobiz.ai')
);
