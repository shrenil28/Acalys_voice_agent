-- T7 slice 3b: a Campaign's calling window, the shape Retell's batch calls use (owner decision
-- 2026-10-02: exact parity with Vapi and Retell, which leave calling hours to the customer).
--
-- `call_time_window` is `{windows: [{start, end}], timezone, days?}`: half-open intervals in
-- minutes since local midnight, one IANA time zone for the whole campaign, and optional weekdays.
-- Contacts are claimed only while the campaign's local time is inside it; outside it they stay
-- pending and are claimed the moment it opens. It is not a TCPA/TRAI control -- Acalys does not
-- know each callee's time zone -- and the docs say so. The shape is validated by the API.
--
-- Fixed after creation, like the rest of a Campaign's configuration (0078); its own trigger,
-- rather than a rewrite of that function, so the rule it adds is the whole of what changes.

ALTER TABLE campaigns
  ADD COLUMN call_time_window jsonb,
  ADD CONSTRAINT campaigns_call_time_window_shape_chk CHECK (
    call_time_window IS NULL
    OR (jsonb_typeof(call_time_window) = 'object'
        AND jsonb_typeof(call_time_window -> 'windows') = 'array'
        AND jsonb_array_length(call_time_window -> 'windows') BETWEEN 1 AND 24
        AND jsonb_typeof(call_time_window -> 'timezone') = 'string')
  );

CREATE FUNCTION campaigns_reject_call_time_window_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.call_time_window IS DISTINCT FROM OLD.call_time_window THEN
    RAISE EXCEPTION 'campaign configuration is immutable after creation (campaign %)', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'campaigns_configuration_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER campaigns_call_time_window_immutable
  BEFORE UPDATE ON campaigns
  FOR EACH ROW EXECUTE FUNCTION campaigns_reject_call_time_window_update();

COMMENT ON COLUMN campaigns.call_time_window IS
  'Calling window {windows:[{start,end}] minutes since local midnight, timezone (IANA), days?}. Contacts are claimed only inside it. Customer-set; not a TCPA/TRAI control.';
