-- T6 Asterisk: an address-trusted LiveKit trunk may trust a customer's own PBX, not only a
-- carrier's published ranges. `pbx:<account id>` names the telephony provider account whose
-- declared signalling addresses and inbound digest the trunk carries; its calls are admitted
-- trunk-first and only to that account's registrations.
ALTER TABLE livekit_sip_ip_trunks DROP CONSTRAINT livekit_sip_ip_trunks_trust_key_check;
ALTER TABLE livekit_sip_ip_trunks ADD CONSTRAINT livekit_sip_ip_trunks_trust_key_check
  CHECK (trust_key ~ '^carrier:[a-z][a-z0-9-]{0,31}$' OR trust_key ~ '^pbx:[a-z0-9_]{1,64}$');
