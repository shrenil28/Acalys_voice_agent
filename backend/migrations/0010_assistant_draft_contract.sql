-- Align Assistant draft persistence with the current Vapi draft contract while preserving
-- Acalys dashboard per-user drafts.
--
-- Contract invariants introduced here:
--   * a draft has a stable actor slot independent of nullable user identity;
--   * JWT/dashboard drafts snapshot created_by once (email at creation time);
--   * API-key drafts can exist without pretending an API key is a dashboard user;
--   * baseVersion is a write-once published-version fact;
--   * a base version cannot disappear underneath a live draft;
--   * publication timestamps may have a null user actor for API-authored versions.

ALTER TABLE assistant_drafts
  ADD COLUMN actor_key text,
  ADD COLUMN created_by text,
  ADD COLUMN base_version_label text;

-- Existing dashboard drafts already have a concrete user. Snapshot the ownership/email and
-- whatever immutable published version they were actually forked from.
UPDATE assistant_drafts d
SET actor_key = 'user:' || d.user_id,
    created_by = u.email
FROM users u
WHERE u.id = d.user_id;

UPDATE assistant_drafts d
SET base_version_label = v.label
FROM assistant_versions v
WHERE v.id = d.based_on_version_id;

ALTER TABLE assistant_drafts
  ALTER COLUMN user_id DROP NOT NULL,
  ALTER COLUMN actor_key SET NOT NULL;

ALTER TABLE assistant_drafts
  DROP CONSTRAINT assistant_drafts_assistant_user_uidx;

ALTER TABLE assistant_drafts
  ADD CONSTRAINT assistant_drafts_actor_key_chk
  CHECK (
    actor_key ~ '^user:.+'
    OR actor_key ~ '^api:.+'
  );

ALTER TABLE assistant_drafts
  ADD CONSTRAINT assistant_drafts_assistant_actor_uidx
  UNIQUE (assistant_id, actor_key);

-- A draft's base version is a historical dependency, not a best-effort pointer. ON DELETE
-- SET NULL would mutate the meaning of baseVersion and violate the external draft contract.
ALTER TABLE assistant_drafts
  DROP CONSTRAINT assistant_drafts_based_on_version_id_fkey;

ALTER TABLE assistant_drafts
  ADD CONSTRAINT assistant_drafts_based_on_version_id_fkey
  FOREIGN KEY (based_on_version_id) REFERENCES assistant_versions(id) ON DELETE RESTRICT;

CREATE INDEX assistant_drafts_org_actor_updated_idx
  ON assistant_drafts(org_id, actor_key, updated_at DESC);
CREATE INDEX assistant_drafts_org_base_version_idx
  ON assistant_drafts(org_id, based_on_version_id)
  WHERE based_on_version_id IS NOT NULL;

-- Replace the original identity trigger with one that owns draft provenance. The trigger is
-- deliberately responsible for filling created_by/base_version_label, so future application
-- paths cannot accidentally forget to persist those immutable response fields.
DROP TRIGGER assistant_drafts_identity_trigger ON assistant_drafts;

CREATE OR REPLACE FUNCTION enforce_assistant_draft_identity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_org text;
DECLARE version_org text;
DECLARE version_assistant text;
DECLARE version_label text;
DECLARE version_published_at timestamptz;
DECLARE membership_exists boolean;
DECLARE current_email text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.org_id IS DISTINCT FROM OLD.org_id
      OR NEW.assistant_id IS DISTINCT FROM OLD.assistant_id
      OR NEW.actor_key IS DISTINCT FROM OLD.actor_key
      OR NEW.user_id IS DISTINCT FROM OLD.user_id
      OR NEW.created_by IS DISTINCT FROM OLD.created_by
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'assistant draft identity and creator metadata are immutable' USING ERRCODE = '23514';
    END IF;

    -- New drafts always receive a base. Legacy drafts created before this migration may have
    -- no base at all; allow that pair to be stamped exactly once when the draft is next
    -- upgraded, then make it immutable for the remainder of its lifetime.
    IF OLD.based_on_version_id IS NOT NULL OR OLD.base_version_label IS NOT NULL THEN
      IF NEW.based_on_version_id IS DISTINCT FROM OLD.based_on_version_id
        OR NEW.base_version_label IS DISTINCT FROM OLD.base_version_label
      THEN
        RAISE EXCEPTION 'assistant draft baseVersion is immutable' USING ERRCODE = '23514';
      END IF;
    ELSIF (NEW.based_on_version_id IS NULL) <> (NEW.base_version_label IS NULL) THEN
      RAISE EXCEPTION 'assistant draft base version id and label must be set together' USING ERRCODE = '23514';
    END IF;
  END IF;

  SELECT org_id INTO parent_org
  FROM assistants
  WHERE id = NEW.assistant_id AND deleted_at IS NULL;
  IF parent_org IS NULL OR parent_org <> NEW.org_id THEN
    RAISE EXCEPTION 'assistant draft must belong to the active assistant organization' USING ERRCODE = '23514';
  END IF;

  IF NEW.user_id IS NOT NULL THEN
    IF NEW.actor_key IS NULL THEN
      NEW.actor_key := 'user:' || NEW.user_id;
    END IF;
    IF NEW.actor_key <> 'user:' || NEW.user_id THEN
      RAISE EXCEPTION 'assistant draft user actor key does not match user identity' USING ERRCODE = '23514';
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM organization_memberships
      WHERE org_id = NEW.org_id AND user_id = NEW.user_id
    ) INTO membership_exists;
    IF NOT membership_exists THEN
      RAISE EXCEPTION 'assistant draft user must be an organization member' USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'INSERT' THEN
      SELECT email INTO current_email FROM users WHERE id = NEW.user_id;
      IF current_email IS NULL THEN
        RAISE EXCEPTION 'assistant draft user does not exist' USING ERRCODE = '23514';
      END IF;
      IF NEW.created_by IS NOT NULL AND NEW.created_by <> current_email THEN
        RAISE EXCEPTION 'assistant draft createdBy must match the authenticated user email' USING ERRCODE = '23514';
      END IF;
      NEW.created_by := current_email;
    END IF;
  ELSE
    -- API-key authenticated drafts intentionally have no dashboard user/email identity.
    IF NEW.actor_key IS NULL OR NEW.actor_key !~ '^api:.+' THEN
      RAISE EXCEPTION 'assistant API draft requires a stable api actor key' USING ERRCODE = '23514';
    END IF;
    IF NEW.created_by IS NOT NULL THEN
      RAISE EXCEPTION 'assistant API draft createdBy must be null' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.based_on_version_id IS NOT NULL THEN
    SELECT org_id, assistant_id, label, published_at
      INTO version_org, version_assistant, version_label, version_published_at
    FROM assistant_versions
    WHERE id = NEW.based_on_version_id;

    IF version_org IS NULL OR version_org <> NEW.org_id OR version_assistant <> NEW.assistant_id THEN
      RAISE EXCEPTION 'assistant draft base version must belong to the same assistant and organization' USING ERRCODE = '23514';
    END IF;
    IF version_published_at IS NULL THEN
      RAISE EXCEPTION 'assistant draft baseVersion must reference a published assistant version' USING ERRCODE = '23514';
    END IF;
    IF NEW.base_version_label IS NULL THEN
      NEW.base_version_label := version_label;
    ELSIF NEW.base_version_label <> version_label THEN
      RAISE EXCEPTION 'assistant draft base version label does not match its version row' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.base_version_label IS NOT NULL THEN
    RAISE EXCEPTION 'assistant draft base version id and label must be set together' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

CREATE TRIGGER assistant_drafts_identity_trigger
BEFORE INSERT OR UPDATE ON assistant_drafts
FOR EACH ROW EXECUTE FUNCTION enforce_assistant_draft_identity();

-- Vapi's draft/version DTOs permit API-authored resources whose user-facing creator is null.
-- Publication time remains mandatory when a user actor exists, but published_at no longer
-- requires a dashboard user actor.
ALTER TABLE assistant_versions
  DROP CONSTRAINT assistant_versions_publication_pair_chk;

ALTER TABLE assistant_versions
  ADD CONSTRAINT assistant_versions_publication_actor_chk
  CHECK (published_by_user_id IS NULL OR published_at IS NOT NULL);

CREATE OR REPLACE FUNCTION enforce_assistant_version_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
    OR NEW.assistant_id IS DISTINCT FROM OLD.assistant_id
    OR NEW.version_number IS DISTINCT FROM OLD.version_number
    OR NEW.label IS DISTINCT FROM OLD.label
    OR NEW.source_revision IS DISTINCT FROM OLD.source_revision
    OR NEW.snapshot_schema_version IS DISTINCT FROM OLD.snapshot_schema_version
    OR NEW.snapshot IS DISTINCT FROM OLD.snapshot
    OR NEW.snapshot_hash IS DISTINCT FROM OLD.snapshot_hash
    OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'assistant version snapshot fields are immutable' USING ERRCODE = '23514';
  END IF;

  -- Publication may be stamped once. API-authored publication has no user actor, so the
  -- timestamp is the immutable historical fact and the actor, when present, is write-once.
  IF OLD.published_at IS NOT NULL AND (
    NEW.published_at IS DISTINCT FROM OLD.published_at
    OR NEW.published_by_user_id IS DISTINCT FROM OLD.published_by_user_id
  ) THEN
    RAISE EXCEPTION 'assistant version publication metadata is immutable after first publish' USING ERRCODE = '23514';
  END IF;
  IF OLD.published_at IS NULL AND OLD.published_by_user_id IS NULL
    AND NEW.published_at IS NULL AND NEW.published_by_user_id IS NOT NULL
  THEN
    RAISE EXCEPTION 'assistant version publication actor requires a publication timestamp' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
