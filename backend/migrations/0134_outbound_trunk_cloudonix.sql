-- T6 Cloudonix outbound: Cloudonix bindings record Cloudonix's alias domain as their marker.
--
-- LiveKit dials the customer domain's auto alias, `<alias>.sip.cloudonix.net`, the way Vapi and
-- Retell reach Cloudonix; the alias is resolved from Cloudonix on every pass and never stored.
-- Replaced whole: 0132's rule plus Cloudonix.
ALTER TABLE telephony_outbound_trunk_bindings DROP CONSTRAINT telephony_outbound_trunk_bindings_domain_chk;
ALTER TABLE telephony_outbound_trunk_bindings ADD CONSTRAINT telephony_outbound_trunk_bindings_domain_chk CHECK (
  (provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\.pstn\.twilio\.com$')
  OR (provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')
  OR (provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')
  OR (provider_key = 'vobiz' AND carrier_domain_name = 'sip.vobiz.ai')
  OR (provider_key = 'exotel' AND carrier_domain_name = 'in.voip.exotel.com')
  OR (provider_key = 'cloudonix' AND carrier_domain_name = 'sip.cloudonix.net')
);

-- A Cloudonix binding creates nothing at the carrier: no trunk, no credential. Its `ready` rests
-- on the LiveKit trunk alone, so it is exempt from the two carrier-object ids -- and only it.
-- Everything else in 0108's rule is kept exactly; no other carrier's evidence is weakened.
ALTER TABLE telephony_outbound_trunk_bindings DROP CONSTRAINT telephony_outbound_trunk_bindings_ready_evidence_chk;
ALTER TABLE telephony_outbound_trunk_bindings ADD CONSTRAINT telephony_outbound_trunk_bindings_ready_evidence_chk CHECK (
  status <> 'ready' OR (
    observed_revision IS NOT NULL
    AND observed_revision = desired_revision
    AND carrier_secret_generation IS NOT DISTINCT FROM secret_generation
    AND livekit_secret_generation IS NOT DISTINCT FROM secret_generation
    AND (provider_key = 'cloudonix' OR (carrier_trunk_sid IS NOT NULL AND carrier_credential_list_sid IS NOT NULL))
    AND livekit_trunk_id IS NOT NULL
    AND failure_code IS NULL
    AND deprovision_requested_at IS NULL
  )
);
