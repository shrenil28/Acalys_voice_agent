-- SMS phase 4A: the India commercial-communication (DLT) domain -- Principal Entities, Headers,
-- Content Templates with pre-tagged variables, whitelisted resources, Consent Templates,
-- Telemarketer chains and delivery routes -- as typed records beside the generic registration
-- lifecycle (0147). No India provider exists yet; nothing here is submitted anywhere.
--
-- Additive. Each typed record is tied to its generic `messaging_registrations` row (one to one,
-- same organization, same kind, by foreign key): the generic row owns lifecycle, provider,
-- external id, status and source; the typed row owns what an India record is. Relations between
-- typed records carry the organization AND the Principal Entity in their keys, so a Header can
-- belong only to its own organization's PE, a Template only to a Header of the same PE, a route
-- only to the PE's own chain -- enforced by the database, not by the application alone.
--
-- Regulatory identifiers (PE ID, Header ID, Content/Consent Template ID, chain reference) come
-- from the DLT platform. Acalys never generates one; they are copied from the DLT portal by the
-- business and become usable only when an operator verifies them (`manual_verified`) or, later, a
-- provider reports them (`provider_api`).

-- --------------------------------------------------------------------------------------------
-- Principal Entities (the registered Sender, TCCCPR 2018)
-- --------------------------------------------------------------------------------------------
CREATE TABLE india_principal_entities (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL UNIQUE,
  registration_type text NOT NULL DEFAULT 'india_principal_entity' CHECK (registration_type = 'india_principal_entity'),
  -- The DLT-issued Entity ID; null on a draft that has none yet.
  principal_entity_id text CHECK (principal_entity_id IS NULL OR principal_entity_id ~ '^[A-Za-z0-9-]{4,40}$'),
  legal_name text NOT NULL CHECK (char_length(legal_name) BETWEEN 1 AND 200),
  entity_type text CHECK (entity_type IS NULL OR entity_type ~ '^[a-z][a-z0-9_]{1,40}$'),
  -- The Access Provider whose DLT platform registered it (a registrar, not a delivery provider).
  registrar_access_provider text CHECK (registrar_access_provider IS NULL OR registrar_access_provider ~ '^[a-z][a-z0-9_-]{1,40}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT india_principal_entities_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE
);
CREATE UNIQUE INDEX india_principal_entities_org_id_idx ON india_principal_entities (org_id, id);
CREATE UNIQUE INDEX india_principal_entities_external_idx ON india_principal_entities (org_id, principal_entity_id)
  WHERE principal_entity_id IS NOT NULL;

-- --------------------------------------------------------------------------------------------
-- Headers (the registered sender identity)
-- --------------------------------------------------------------------------------------------
--
-- `header` is the registered identity: an alphanumeric string of up to eleven characters (TCCCPR
-- Schedule-I item 2(1), as amended 2025). The suffix a recipient sees (-P, -S, -T, -G) is the
-- carrier's formatting of the category, never part of what is stored here. A Header becomes a
-- messaging endpoint (kind alphanumeric, country IN, sender class dlt_header) when it is given a
-- delivery provider account; it is never a phone number.
CREATE TABLE india_headers (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL UNIQUE,
  registration_type text NOT NULL DEFAULT 'india_header' CHECK (registration_type = 'india_header'),
  principal_entity_id text NOT NULL,
  header text NOT NULL CHECK (header ~ '^[A-Za-z0-9]{1,11}$'),
  category text NOT NULL CHECK (category IN ('promotional', 'service', 'transactional', 'government')),
  dlt_header_id text CHECK (dlt_header_id IS NULL OR dlt_header_id ~ '^[A-Za-z0-9-]{1,64}$'),
  endpoint_id text,
  -- What the DLT platform says of its use: unused for ninety days is temporarily deactivated (2025
  -- amendment), and a misused one suspended. Observed or operator-verified, never inferred locally.
  activity_state text NOT NULL DEFAULT 'active' CHECK (activity_state IN ('active', 'temporarily_deactivated', 'suspended', 'blacklisted')),
  activity_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT india_headers_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT india_headers_principal_entity_fk FOREIGN KEY (org_id, principal_entity_id)
    REFERENCES india_principal_entities (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT india_headers_endpoint_fk FOREIGN KEY (org_id, endpoint_id)
    REFERENCES messaging_endpoints (org_id, id) ON UPDATE RESTRICT ON DELETE SET NULL (endpoint_id)
);
CREATE UNIQUE INDEX india_headers_org_id_idx ON india_headers (org_id, id);
CREATE UNIQUE INDEX india_headers_pe_id_idx ON india_headers (org_id, principal_entity_id, id);
CREATE UNIQUE INDEX india_headers_org_header_idx ON india_headers (org_id, lower(header));
CREATE UNIQUE INDEX india_headers_endpoint_idx ON india_headers (endpoint_id) WHERE endpoint_id IS NOT NULL;

-- --------------------------------------------------------------------------------------------
-- Consent Templates
-- --------------------------------------------------------------------------------------------
CREATE TABLE india_consent_templates (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL UNIQUE,
  registration_type text NOT NULL DEFAULT 'india_consent_template' CHECK (registration_type = 'india_consent_template'),
  principal_entity_id text NOT NULL,
  dlt_consent_template_id text CHECK (dlt_consent_template_id IS NULL OR dlt_consent_template_id ~ '^[A-Za-z0-9-]{1,64}$'),
  -- The brand and scope a consent-seeking message must name (2025 amendment, Schedule-I 4(2)(j)).
  brand_name text NOT NULL CHECK (char_length(brand_name) BETWEEN 1 AND 100),
  scope text NOT NULL CHECK (char_length(scope) BETWEEN 1 AND 500),
  canonical_body text CHECK (canonical_body IS NULL OR char_length(canonical_body) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT india_consent_templates_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT india_consent_templates_principal_entity_fk FOREIGN KEY (org_id, principal_entity_id)
    REFERENCES india_principal_entities (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE
);
CREATE UNIQUE INDEX india_consent_templates_pe_id_idx ON india_consent_templates (org_id, principal_entity_id, id);
CREATE UNIQUE INDEX india_consent_templates_external_idx ON india_consent_templates (org_id, dlt_consent_template_id)
  WHERE dlt_consent_template_id IS NOT NULL;

-- --------------------------------------------------------------------------------------------
-- Content Templates, versioned, with their structure and pre-tagged variables
-- --------------------------------------------------------------------------------------------
--
-- A Template belongs to exactly one Header of the same PE (Schedule-I 4(3)(l): one Template is not
-- linked with more than one Header), by a key that carries the PE. Its structure (`ast`) is the
-- authority a message is rendered from; `canonical_body` keeps the registered text. Once a
-- Template leaves draft its content is frozen (trigger below): a material change is a new version
-- (`supersedes_template_id`), so every message and decision stays explainable against the version
-- it used.
CREATE TABLE india_content_templates (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL UNIQUE,
  registration_type text NOT NULL DEFAULT 'india_content_template' CHECK (registration_type = 'india_content_template'),
  principal_entity_id text NOT NULL,
  header_id text NOT NULL,
  consent_template_id text,
  dlt_template_id text CHECK (dlt_template_id IS NULL OR dlt_template_id ~ '^[A-Za-z0-9-]{1,64}$'),
  category text NOT NULL CHECK (category IN ('promotional', 'service_implicit', 'service_explicit', 'transactional', 'government')),
  version integer NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 1000),
  supersedes_template_id text,
  canonical_body text NOT NULL CHECK (char_length(canonical_body) BETWEEN 1 AND 2000),
  ast jsonb NOT NULL CHECK (jsonb_typeof(ast) = 'object' AND pg_column_size(ast) <= 16384),
  -- Computed by Acalys from the structure, never taken from a client.
  fixed_characters integer NOT NULL CHECK (fixed_characters >= 0),
  variable_count integer NOT NULL CHECK (variable_count BETWEEN 0 AND 50),
  variable_capacity integer NOT NULL CHECK (variable_capacity >= 0),
  -- The recorded justification for more than three variables or contiguous same-type variables
  -- (Schedule-I 4(3)(j),(k)): the Access Provider's reference, as the business copies it.
  variable_exception_reference text CHECK (variable_exception_reference IS NULL OR char_length(variable_exception_reference) BETWEEN 1 AND 200),
  activity_state text NOT NULL DEFAULT 'active' CHECK (activity_state IN (
    'active', 'temporarily_deactivated', 'reactivation_pending', 'suspended', 'blacklisted'
  )),
  activity_checked_at timestamptz,
  content_frozen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT india_content_templates_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT india_content_templates_header_fk FOREIGN KEY (org_id, principal_entity_id, header_id)
    REFERENCES india_headers (org_id, principal_entity_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT india_content_templates_consent_template_fk FOREIGN KEY (org_id, principal_entity_id, consent_template_id)
    REFERENCES india_consent_templates (org_id, principal_entity_id, id) ON UPDATE RESTRICT ON DELETE SET NULL (consent_template_id)
);
CREATE UNIQUE INDEX india_content_templates_org_id_idx ON india_content_templates (org_id, id);
CREATE UNIQUE INDEX india_content_templates_pe_id_idx ON india_content_templates (org_id, principal_entity_id, id);
CREATE UNIQUE INDEX india_content_templates_external_idx ON india_content_templates (org_id, dlt_template_id)
  WHERE dlt_template_id IS NOT NULL;
ALTER TABLE india_content_templates ADD CONSTRAINT india_content_templates_supersedes_fk FOREIGN KEY (org_id, supersedes_template_id)
  REFERENCES india_content_templates (org_id, id) ON UPDATE RESTRICT ON DELETE SET NULL (supersedes_template_id);

CREATE TABLE india_content_template_variables (
  org_id text NOT NULL,
  template_id text NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 0 AND 49),
  variable_key text NOT NULL CHECK (variable_key ~ '^[a-z][a-z0-9_]{0,39}$'),
  -- The TRAI tag (Direction of 18 November 2025, Annexure-I): what the slot may hold.
  tag text NOT NULL CHECK (tag IN ('numeric', 'alphanumeric', 'url', 'urlott', 'cbn', 'email')),
  max_length integer NOT NULL CHECK (max_length BETWEEN 1 AND 500),
  label text CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 100),
  PRIMARY KEY (template_id, position),
  CONSTRAINT india_content_template_variables_template_fk FOREIGN KEY (org_id, template_id)
    REFERENCES india_content_templates (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE
);
CREATE UNIQUE INDEX india_content_template_variables_key_idx ON india_content_template_variables (template_id, variable_key);

-- Content (structure, body, variables) of a Template that has left draft cannot change.
CREATE FUNCTION guard_india_content_template_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.content_frozen_at IS NOT NULL AND (
       NEW.canonical_body IS DISTINCT FROM OLD.canonical_body OR NEW.ast IS DISTINCT FROM OLD.ast
       OR NEW.header_id IS DISTINCT FROM OLD.header_id OR NEW.principal_entity_id IS DISTINCT FROM OLD.principal_entity_id
       OR NEW.category IS DISTINCT FROM OLD.category OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.content_frozen_at IS DISTINCT FROM OLD.content_frozen_at) THEN
    RAISE EXCEPTION 'a submitted content template is immutable; create a new version' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER india_content_templates_frozen_guard BEFORE UPDATE ON india_content_templates
  FOR EACH ROW EXECUTE FUNCTION guard_india_content_template_frozen();

CREATE FUNCTION guard_india_template_variables_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  frozen timestamptz;
BEGIN
  SELECT content_frozen_at INTO frozen FROM india_content_templates
   WHERE id = COALESCE(NEW.template_id, OLD.template_id);
  IF frozen IS NOT NULL THEN
    RAISE EXCEPTION 'the variables of a submitted content template are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;
CREATE TRIGGER india_content_template_variables_frozen_guard BEFORE INSERT OR UPDATE OR DELETE ON india_content_template_variables
  FOR EACH ROW EXECUTE FUNCTION guard_india_template_variables_frozen();

-- A template's content freezes the moment it is filed (or anything further), by whatever path its
-- registration moved: the API's submit, the generic transition, an operator. From then on the
-- guards above refuse any change of content; a change is a new version.
CREATE FUNCTION freeze_india_content_template_on_filing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.registration_type = 'india_content_template' AND NEW.status IN ('submitted', 'pending', 'approved', 'suspended')
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    UPDATE india_content_templates SET content_frozen_at = clock_timestamp()
     WHERE registration_id = NEW.id AND content_frozen_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER messaging_registrations_india_template_freeze AFTER UPDATE OF status ON messaging_registrations
  FOR EACH ROW EXECUTE FUNCTION freeze_india_content_template_on_filing();

-- --------------------------------------------------------------------------------------------
-- Whitelisted resources (URLs, OTT/APK links, callback numbers) a variable may carry
-- --------------------------------------------------------------------------------------------
--
-- Scrubbing is against whitelisted data the Sender uploaded (Schedule-I 4(4)(f), 2025) under the
-- tags of the 18 November 2025 Direction. Per PE, optionally narrowed to one Template. Values are
-- literal (a domain, a URL, a number), never a pattern a customer could make Acalys execute.
CREATE TABLE india_template_allowed_resources (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  principal_entity_id text NOT NULL,
  template_id text,
  kind text NOT NULL CHECK (kind IN ('url_domain', 'url', 'ott_link', 'apk_link', 'callback_number')),
  value text NOT NULL CHECK (char_length(value) BETWEEN 1 AND 2048),
  normalized_value text NOT NULL CHECK (char_length(normalized_value) BETWEEN 1 AND 2048),
  verification text NOT NULL DEFAULT 'declared' CHECK (verification IN ('declared', 'manual_verified', 'provider_api', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT india_template_allowed_resources_pe_fk FOREIGN KEY (org_id, principal_entity_id)
    REFERENCES india_principal_entities (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT india_template_allowed_resources_template_fk FOREIGN KEY (org_id, principal_entity_id, template_id)
    REFERENCES india_content_templates (org_id, principal_entity_id, id) ON UPDATE RESTRICT ON DELETE CASCADE
);
CREATE UNIQUE INDEX india_template_allowed_resources_value_idx
  ON india_template_allowed_resources (org_id, principal_entity_id, coalesce(template_id, ''), kind, normalized_value);

-- --------------------------------------------------------------------------------------------
-- PE–Telemarketer chains and routes
-- --------------------------------------------------------------------------------------------
--
-- A chain is the PE's registered path through Telemarketers to the Access Provider. At most two
-- Telemarketers (one aggregator, one delivery) under the 2025 amendment "or as directed": the
-- limit is the policy's (sourced, versioned), so the schema allows a little more.
CREATE TABLE india_telemarketer_chains (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  registration_id text NOT NULL UNIQUE,
  registration_type text NOT NULL DEFAULT 'india_telemarketer_chain' CHECK (registration_type = 'india_telemarketer_chain'),
  principal_entity_id text NOT NULL,
  chain_reference text CHECK (chain_reference IS NULL OR chain_reference ~ '^[A-Za-z0-9:_.-]{1,128}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT india_telemarketer_chains_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)
    REFERENCES messaging_registrations (org_id, id, registration_type) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT india_telemarketer_chains_principal_entity_fk FOREIGN KEY (org_id, principal_entity_id)
    REFERENCES india_principal_entities (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE
);
CREATE UNIQUE INDEX india_telemarketer_chains_pe_id_idx ON india_telemarketer_chains (org_id, principal_entity_id, id);
CREATE UNIQUE INDEX india_telemarketer_chains_org_id_idx ON india_telemarketer_chains (org_id, id);

CREATE TABLE india_telemarketer_chain_hops (
  org_id text NOT NULL,
  chain_id text NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 4),
  function text NOT NULL CHECK (function IN ('aggregator', 'delivery')),
  telemarketer_name text NOT NULL CHECK (char_length(telemarketer_name) BETWEEN 1 AND 200),
  telemarketer_registration_id text CHECK (telemarketer_registration_id IS NULL OR telemarketer_registration_id ~ '^[A-Za-z0-9-]{1,64}$'),
  PRIMARY KEY (chain_id, position),
  CONSTRAINT india_telemarketer_chain_hops_chain_fk FOREIGN KEY (org_id, chain_id)
    REFERENCES india_telemarketer_chains (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE
);

-- A route is a usable delivery path for one Header endpoint: the PE, its chain, and the delivery
-- provider the endpoint is on. `ready` only on verified evidence (an operator now, a provider in
-- the next phase), and only with a chain. Domestic and international are distinct classes: a
-- missing domestic registration is never answered by choosing an international route.
CREATE TABLE india_messaging_routes (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  principal_entity_id text NOT NULL,
  endpoint_id text NOT NULL,
  telemarketer_chain_id text,
  route_class text NOT NULL CHECK (route_class IN ('domestic', 'international')),
  status text NOT NULL DEFAULT 'action_required' CHECK (status IN ('draft', 'action_required', 'pending', 'ready', 'blocked')),
  status_source text NOT NULL DEFAULT 'customer' CHECK (status_source IN ('customer', 'manual_verified', 'provider_api')),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT india_messaging_routes_pe_fk FOREIGN KEY (org_id, principal_entity_id)
    REFERENCES india_principal_entities (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT india_messaging_routes_endpoint_fk FOREIGN KEY (org_id, endpoint_id)
    REFERENCES messaging_endpoints (org_id, id) ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT india_messaging_routes_chain_fk FOREIGN KEY (org_id, principal_entity_id, telemarketer_chain_id)
    REFERENCES india_telemarketer_chains (org_id, principal_entity_id, id) ON UPDATE RESTRICT ON DELETE SET NULL (telemarketer_chain_id),
  CONSTRAINT india_messaging_routes_ready_chk CHECK (
    status <> 'ready' OR (status_source IN ('manual_verified', 'provider_api') AND telemarketer_chain_id IS NOT NULL AND verified_at IS NOT NULL)
  )
);
CREATE UNIQUE INDEX india_messaging_routes_endpoint_class_idx ON india_messaging_routes (endpoint_id, route_class);

-- --------------------------------------------------------------------------------------------
-- Templated sends: what a decision was about
-- --------------------------------------------------------------------------------------------
--
-- A message rendered from a registered template keeps which template version and the hash of the
-- rendered body, never the variable values (they live only in the body, under its retention).
ALTER TABLE sms_messages
  ADD COLUMN template_id text CHECK (template_id IS NULL OR char_length(template_id) BETWEEN 1 AND 64),
  ADD COLUMN template_version integer CHECK (template_version IS NULL OR template_version BETWEEN 1 AND 1000),
  ADD COLUMN rendered_body_sha256 text CHECK (rendered_body_sha256 IS NULL OR rendered_body_sha256 ~ '^[0-9a-f]{64}$');
ALTER TABLE messaging_compliance_decisions
  ADD COLUMN template_id text CHECK (template_id IS NULL OR char_length(template_id) BETWEEN 1 AND 64),
  ADD COLUMN template_version integer CHECK (template_version IS NULL OR template_version BETWEEN 1 AND 1000);

COMMENT ON TABLE india_principal_entities IS 'India DLT Principal Entities (registered Senders), typed beside their generic registration.';
COMMENT ON TABLE india_headers IS 'India DLT Headers: registered sender identities of a PE; an endpoint (alphanumeric, dlt_header) once given a delivery account.';
COMMENT ON TABLE india_content_templates IS 'India DLT Content Templates, versioned and frozen once submitted; one Header each.';
COMMENT ON TABLE india_content_template_variables IS 'Pre-tagged variable slots of a Content Template (TRAI Direction 18 Nov 2025).';
COMMENT ON TABLE india_template_allowed_resources IS 'Whitelisted URLs, OTT/APK links and callback numbers a PE (or one Template) may carry in variables.';
COMMENT ON TABLE india_consent_templates IS 'India DLT Consent Templates of a PE; consent facts themselves stay in messaging_consent_events.';
COMMENT ON TABLE india_telemarketer_chains IS 'PE–Telemarketer chains (aggregator, delivery) as registered.';
COMMENT ON TABLE india_messaging_routes IS 'Delivery routes of an India Header endpoint: PE, chain, provider; ready only on verified evidence.';
