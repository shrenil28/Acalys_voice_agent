# Telephony provider capability matrix

Generated from `backend/src/modules/telephony/providers/telephony-provider-specs.ts` by
`npm run telephony:matrix`. Do not edit by hand; a unit test fails when this file drifts.

- `implemented`: an adapter exists and passed this branch's automated acceptance. An operator
  may enable it. It is **not** a production-support claim.
- `certified`: sandbox and real-PSTN certification passed; the registry records the evidence.
- `—`: refused by the API and hidden by the dashboard, with the stable reason code shown.

| Capability | Acalys | Acalys SIP | Twilio | Vonage | Exotel | Vobiz | Cloudonix | Asterisk (ARI) | Telnyx | Plivo | Bring Your Own SIP |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `carrierAccount` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | implemented | implemented | — `not_implemented` |
| `credentialValidation` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | implemented | implemented | — `not_implemented` |
| `webhookAuthentication` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` |
| `numberImport` | — `managed_number_adapter_unavailable` | — `sip_uri_adapter_unavailable` | implemented | — `carrier_adapter_not_certified` | — `carrier_adapter_not_certified` | — `carrier_adapter_not_certified` | — `carrier_adapter_not_certified` | — `sip_trunk_adapter_unavailable` | implemented | — `carrier_adapter_not_certified` | — `sip_trunk_adapter_unavailable` |
| `numberProvisioning` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` |
| `numberPurchase` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` |
| `sipTermination` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` |
| `sipUriRegistration` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` |
| `sipTrunkRegistration` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` |
| `inboundVoice` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` |
| `outboundVoice` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` |
| `voiceStatusCallbacks` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` |
| `answeringMachineDetection` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` |
| `dtmf` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` |
| `coldTransfer` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` |
| `warmTransfer` | — `not_implemented` | — `not_implemented` | implemented | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` |
| `sms` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` | — `not_implemented` |
