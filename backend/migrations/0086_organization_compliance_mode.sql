-- Organization compliance mode: the storage policy structured-output results obey.
--
-- `compliancePlan.forceStoreOnHipaaEnabled` on a structured output is meaningless without
-- something for it to override. The reference platform is explicit that HIPAA is an
-- ORGANIZATION-level setting -- "this is the only way to enable HIPAA compliance, and it
-- applies to every assistant in your organization. There is no per-assistant HIPAA setting" --
-- so this is where it lives.
--
-- ## What it actually does, and what it does not
--
-- It changes STORAGE BEHAVIOUR. With compliance mode on, a structured output's extracted value
-- is computed and delivered but never persisted, unless that output explicitly opts in. That
-- is the whole mechanism.
--
-- It is NOT a certification, and nothing in this platform should imply otherwise. Turning a
-- column on does not make a deployment HIPAA-compliant; it makes one storage decision go the
-- conservative way. The column is therefore named for the behaviour rather than the regulation,
-- and the enum leaves room for the next policy without a second flag to keep in step.
--
-- Default `off`: an existing organization's behaviour is unchanged by this migration, which is
-- the only safe default for a setting that silently stops data being stored.

ALTER TABLE organizations
  ADD COLUMN compliance_mode text NOT NULL DEFAULT 'off'
    CHECK (compliance_mode IN ('off', 'hipaa')),
  -- When it was last changed and by whom, because "why did results stop being stored?" is the
  -- question this setting generates, and the answer must not require reading an audit log by
  -- hand.
  ADD COLUMN compliance_mode_updated_at timestamptz,
  ADD COLUMN compliance_mode_updated_by_user_id text REFERENCES users(id) ON DELETE SET NULL;

-- A non-default mode always records when it was set, so an organization in compliance mode
-- can always answer "since when".
ALTER TABLE organizations
  ADD CONSTRAINT organizations_compliance_mode_attribution_chk
  CHECK (compliance_mode = 'off' OR compliance_mode_updated_at IS NOT NULL);
