-- T6 Vonage outbound: LiveKit dials the customer's own Vonage SIP trunk at
-- `<domain>.sip-<region>.vonage.com`, with the digest the account declares. Vonage creates trunks
-- only in its dashboard, so nothing is created at the carrier.
--
-- The binding records the fixed marker `customer-vonage` (the host is the customer's and moves
-- with the account's declared trunk). Like a PBX, a Vonage binding's `ready` rests on the LiveKit
-- trunk alone. Both rules are replaced whole from 0136, with only this added.
ALTER TABLE telephony_outbound_trunk_bindings DROP CONSTRAINT telephony_outbound_trunk_bindings_domain_chk;
ALTER TABLE telephony_outbound_trunk_bindings ADD CONSTRAINT telephony_outbound_trunk_bindings_domain_chk CHECK (
  (provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\.pstn\.twilio\.com$')
  OR (provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')
  OR (provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')
  OR (provider_key = 'vobiz' AND carrier_domain_name = 'sip.vobiz.ai')
  OR (provider_key = 'exotel' AND carrier_domain_name = 'in.voip.exotel.com')
  OR (provider_key = 'cloudonix' AND carrier_domain_name = 'sip.cloudonix.net')
  OR (provider_key = 'asterisk' AND carrier_domain_name = 'customer-pbx')
  OR (provider_key = 'vonage' AND carrier_domain_name = 'customer-vonage')
);

ALTER TABLE telephony_outbound_trunk_bindings DROP CONSTRAINT telephony_outbound_trunk_bindings_ready_evidence_chk;
ALTER TABLE telephony_outbound_trunk_bindings ADD CONSTRAINT telephony_outbound_trunk_bindings_ready_evidence_chk CHECK (
  status <> 'ready' OR (
    observed_revision IS NOT NULL
    AND observed_revision = desired_revision
    AND carrier_secret_generation IS NOT DISTINCT FROM secret_generation
    AND livekit_secret_generation IS NOT DISTINCT FROM secret_generation
    AND (provider_key IN ('cloudonix', 'asterisk', 'vonage') OR (carrier_trunk_sid IS NOT NULL AND carrier_credential_list_sid IS NOT NULL))
    AND livekit_trunk_id IS NOT NULL
    AND failure_code IS NULL
    AND deprovision_requested_at IS NULL
  )
);
