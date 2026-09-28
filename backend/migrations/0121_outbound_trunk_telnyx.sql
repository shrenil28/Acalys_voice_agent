-- T6 Telnyx outbound: the carrier half of an outbound trunk binding, per carrier.
--
-- A Twilio binding owns its own termination domain, unique across Twilio. A Telnyx binding owns
-- an outbound voice profile and one credential connection per credential generation, and every
-- Telnyx credential connection is reached at the same registrar, sip.telnyx.com. So the
-- domain's shape is decided by the carrier, and only Twilio domains are unique.
--
-- For a Telnyx binding, `carrier_trunk_sid` holds the outbound voice profile id and
-- `carrier_credential_list_sid` the CURRENT generation's credential connection id, so the
-- ready-evidence rule (both present, both providers on the current generation) holds unchanged.
ALTER TABLE telephony_outbound_trunk_bindings DROP CONSTRAINT telephony_outbound_trunk_bindings_domain_chk;
ALTER TABLE telephony_outbound_trunk_bindings ADD CONSTRAINT telephony_outbound_trunk_bindings_domain_chk CHECK (
  (provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\.pstn\.twilio\.com$')
  OR (provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')
);

DROP INDEX telephony_outbound_trunk_bindings_domain_uidx;
CREATE UNIQUE INDEX telephony_outbound_trunk_bindings_domain_uidx
  ON telephony_outbound_trunk_bindings (carrier_domain_name)
  WHERE provider_key = 'twilio';
