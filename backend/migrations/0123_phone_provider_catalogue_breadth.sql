-- T6 provider breadth: the rest of the carriers Acalys integrates, catalogued up front.
--
-- Exotel and Vobiz are Indian carriers; Plivo serves India and the world; Cloudonix is a SIP-first
-- CPaaS; Asterisk is a customer's own PBX, driven over its REST interface (ARI). Each is listed
-- now and stays refused by the API and hidden from registration until its adapters land: the
-- catalogue says a provider EXISTS, the telephony registry says what it can DO.
--
-- A projection of provider-registry.ts, like every catalogue row; a test holds the two equal.
-- Indian carriers sort right after Twilio.
INSERT INTO provider_catalog_entries (id, kind, provider_key, display_name, sort_order, capabilities, accepts_credential) VALUES
  ('provider_phone_exotel',    'phone', 'exotel',    'Exotel',         33, '{}'::jsonb, false),
  ('provider_phone_vobiz',     'phone', 'vobiz',     'Vobiz',          35, '{}'::jsonb, false),
  ('provider_phone_plivo',     'phone', 'plivo',     'Plivo',          37, '{}'::jsonb, false),
  ('provider_phone_cloudonix', 'phone', 'cloudonix', 'Cloudonix',      55, '{}'::jsonb, false),
  ('provider_phone_asterisk',  'phone', 'asterisk',  'Asterisk (ARI)', 58, '{"sip": true, "managed": false}'::jsonb, false);
