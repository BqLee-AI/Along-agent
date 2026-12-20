BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0075') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0074') THEN
    RAISE EXCEPTION '0074 must be applied before 0075';
  END IF;

  ALTER TABLE identity_account_admissions
    DROP CONSTRAINT identity_account_admissions_source_check,
    DROP CONSTRAINT identity_account_admissions_source_binding_check,
    ADD CONSTRAINT identity_account_admissions_source_check CHECK (
      source IN ('installation_admin','invitation','local_maintenance','self_signup')),
    ADD CONSTRAINT identity_account_admissions_source_binding_check CHECK (
      (source='invitation' AND invitation_id IS NOT NULL)
      OR (source IN ('installation_admin','local_maintenance','self_signup') AND invitation_id IS NULL));

  -- Signup, like contact verification, retains the encrypted candidate only until consumption/cleanup.
  ALTER TABLE identity_challenges
    DROP CONSTRAINT identity_challenges_purpose_check,
    DROP CONSTRAINT identity_challenges_binding_check,
    DROP CONSTRAINT identity_challenges_candidate_check,
    ADD CONSTRAINT identity_challenges_purpose_check CHECK (
      purpose IN ('invitation','verify_contact','reset_password','signup_verify')),
    ADD CONSTRAINT identity_challenges_binding_check CHECK (
      (purpose='invitation' AND invitation_id IS NOT NULL AND user_id IS NULL AND contact_revision IS NULL)
      OR (purpose IN ('verify_contact','signup_verify') AND invitation_id IS NULL AND user_id IS NOT NULL AND contact_revision IS NULL)
      OR (purpose='reset_password' AND invitation_id IS NULL AND user_id IS NOT NULL AND contact_revision IS NOT NULL)),
    ADD CONSTRAINT identity_challenges_candidate_check CHECK (
      (purpose IN ('verify_contact','signup_verify') AND masked_email IS NOT NULL AND
        ((candidate_ciphertext IS NOT NULL AND candidate_nonce IS NOT NULL AND octet_length(candidate_nonce)=12
          AND candidate_tag IS NOT NULL AND octet_length(candidate_tag)=16 AND encryption_key_id IS NOT NULL)
        OR (candidate_ciphertext IS NULL AND candidate_nonce IS NULL AND candidate_tag IS NULL AND encryption_key_id IS NULL)))
      OR (purpose NOT IN ('verify_contact','signup_verify') AND masked_email IS NULL AND candidate_ciphertext IS NULL
        AND candidate_nonce IS NULL AND candidate_tag IS NULL AND encryption_key_id IS NULL));
  ALTER TABLE identity_mail_deliveries
    DROP CONSTRAINT identity_mail_deliveries_purpose_check,
    ADD CONSTRAINT identity_mail_deliveries_purpose_check CHECK (
      purpose IN ('invitation','verify_contact','reset_password','signup_verify'));
  CREATE INDEX identity_signup_lookup_idx ON identity_challenges(lookup_digest, created_at DESC)
    WHERE purpose='signup_verify';

  -- API scopes share the pre-auth ledger; identity actions remain closed in application code.
  ALTER TABLE identity_rate_limits
    DROP CONSTRAINT identity_rate_limits_action_check,
    ADD CONSTRAINT identity_rate_limits_action_check CHECK (char_length(action) BETWEEN 1 AND 80);
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='along_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON identity_rate_limits TO along_app;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='along_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON identity_rate_limits TO along_worker;
  END IF;
  INSERT INTO schema_migrations(version) VALUES ('0075');
END;
$migration$;
COMMIT;
