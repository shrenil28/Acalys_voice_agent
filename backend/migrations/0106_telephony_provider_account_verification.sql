-- T1 telephony foundation: carrier credential verification state.

ALTER TABLE telephony_provider_accounts
  ADD COLUMN verification_status text NOT NULL DEFAULT 'unverified',
  ADD COLUMN verified_at timestamptz,
  ADD COLUMN verification_checked_at timestamptz,
  ADD COLUMN verification_failure_code text,
  ADD COLUMN verification_next_allowed_at timestamptz,
  ADD CONSTRAINT telephony_provider_accounts_verification_status_chk
    CHECK (verification_status IN ('unverified', 'verified', 'failed')),
  ADD CONSTRAINT telephony_provider_accounts_verification_shape_chk CHECK (
    CASE verification_status
      WHEN 'verified' THEN verified_at IS NOT NULL AND verification_checked_at IS NOT NULL
        AND verification_failure_code IS NULL
      WHEN 'failed' THEN verified_at IS NULL AND verification_checked_at IS NOT NULL
        AND verification_failure_code IS NOT NULL
      WHEN 'unverified' THEN verified_at IS NULL AND (
        (verification_checked_at IS NULL AND verification_failure_code IS NULL)
        OR (verification_checked_at IS NOT NULL AND verification_failure_code IS NOT NULL)
      )
      ELSE false
    END
  ),
  ADD CONSTRAINT telephony_provider_accounts_verification_failure_code_chk CHECK (
    verification_failure_code IS NULL
    OR verification_failure_code ~ '^[a-z][a-z0-9_]{0,62}$'
  );

COMMENT ON COLUMN telephony_provider_accounts.verification_status IS
  'Verification of the current secret_version. Only an authoritative carrier rejection is failed; outages and permission-limited probes remain unverified.';
COMMENT ON COLUMN telephony_provider_accounts.verification_failure_code IS
  'Bounded Acalys-owned machine code. Carrier response bodies and error messages are never persisted.';
COMMENT ON COLUMN telephony_provider_accounts.verification_next_allowed_at IS
  'Durable per-account throttle reservation for explicit outbound credential probes.';
