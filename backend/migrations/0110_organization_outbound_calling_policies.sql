-- T3 outbound calling: per-organization enablement, destination, rate and spend controls.
--
-- Outbound PSTN calling is the one feature that can spend money and reach a stranger's phone on
-- a customer's behalf, so it is off per organization until an operator turns it on, and every
-- dial is checked against the organization's policy at the moment it is placed:
--
--   * destinations: an allowlist of E.164 country calling codes (default +1); premium-rate and
--     satellite ranges are refused in code regardless of the list;
--   * rate: dials created per rolling minute;
--   * spend: a daily budget of outbound MINUTES (UTC day). Each dial reserves its maximum
--     duration when placed and is settled to actual connected minutes when its Call ends, so the
--     budget can never be overrun by calls already in flight.
--
-- Concurrency is deliberately not here: inbound, outbound and web Calls share the
-- organization's one concurrency allocation.

-- Every element a country calling code: 1-3 digits, no leading zero, no NULLs.
CREATE OR REPLACE FUNCTION outbound_country_codes_valid(codes text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(bool_and(code IS NOT NULL AND code ~ '^[1-9][0-9]{0,2}$'), false) FROM unnest(codes) AS code
$$;

CREATE TABLE organization_outbound_calling_policies (
  org_id text PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  allowed_country_codes text[] NOT NULL DEFAULT ARRAY['1'],
  calls_per_minute integer NOT NULL DEFAULT 10,
  daily_minutes_cap integer NOT NULL DEFAULT 60,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organization_outbound_calling_policies_countries_chk CHECK (
    cardinality(allowed_country_codes) BETWEEN 1 AND 250
    AND outbound_country_codes_valid(allowed_country_codes)
  ),
  CONSTRAINT organization_outbound_calling_policies_rate_chk CHECK (calls_per_minute BETWEEN 1 AND 1000),
  CONSTRAINT organization_outbound_calling_policies_minutes_chk CHECK (daily_minutes_cap BETWEEN 1 AND 1000000),
  CONSTRAINT organization_outbound_calling_policies_updated_by_chk CHECK (char_length(btrim(updated_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE organization_outbound_calling_policies IS
  'Operator-set outbound calling policy per organization. Absent or disabled means outbound phone Calls are refused.';
