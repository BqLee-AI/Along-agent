CREATE TABLE "auth_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider_id" text DEFAULT 'credential' NOT NULL,
	"account_id" text NOT NULL,
	"password_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_accounts_account_uniq" UNIQUE("provider_id","account_id"),
	CONSTRAINT "auth_accounts_user_id_key" UNIQUE("user_id"),
	CONSTRAINT "auth_accounts_provider_check" CHECK ((provider_id = 'credential'::text))
);
--> statement-breakpoint
CREATE TABLE "desktop_action_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"foreground_app" text,
	"summary_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"outcome" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "desktop_action_events_session_id_seq_key" UNIQUE("session_id","seq"),
	CONSTRAINT "desktop_action_events_foreground_app_check" CHECK (((foreground_app IS NULL) OR (char_length(foreground_app) <= 256))),
	CONSTRAINT "desktop_action_events_kind_check" CHECK ((kind = ANY (ARRAY['action'::text, 'overlay'::text, 'approval_wait'::text, 'human_takeover'::text, 'blocked'::text, 'session_end'::text]))),
	CONSTRAINT "desktop_action_events_outcome_check" CHECK (((char_length(btrim(outcome)) >= 1) AND (char_length(btrim(outcome)) <= 64))),
	CONSTRAINT "desktop_action_events_seq_check" CHECK ((seq >= 1))
);
--> statement-breakpoint
CREATE TABLE "desktop_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"platform" text DEFAULT 'windows' NOT NULL,
	"app_version" text,
	"capabilities_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_seen_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "desktop_devices_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "desktop_devices_app_version_check" CHECK (((app_version IS NULL) OR (char_length(app_version) <= 64))),
	CONSTRAINT "desktop_devices_name_check" CHECK (((char_length(btrim(name)) >= 1) AND (char_length(btrim(name)) <= 80))),
	CONSTRAINT "desktop_devices_platform_check" CHECK ((platform = 'windows'::text)),
	CONSTRAINT "desktop_devices_token_hash_check" CHECK ((char_length(token_hash) = 64)),
	CONSTRAINT "desktop_devices_token_prefix_check" CHECK (((char_length(token_prefix) >= 4) AND (char_length(token_prefix) <= 24)))
);
--> statement-breakpoint
CREATE TABLE "desktop_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"run_id" uuid,
	"mode" text NOT NULL,
	"model_binding_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"app_scope_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"control_generation" integer DEFAULT 1 NOT NULL,
	"max_duration_sec" integer DEFAULT 600 NOT NULL,
	"active_sec" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "desktop_sessions_active_sec_check" CHECK ((active_sec >= 0)),
	CONSTRAINT "desktop_sessions_control_generation_check" CHECK ((control_generation >= 1)),
	CONSTRAINT "desktop_sessions_max_duration_sec_check" CHECK (((max_duration_sec >= 30) AND (max_duration_sec <= 7200))),
	CONSTRAINT "desktop_sessions_mode_check" CHECK ((mode = ANY (ARRAY['turn_based'::text, 'skydive_guide'::text, 'skydive_act'::text]))),
	CONSTRAINT "desktop_sessions_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'paused_by_human'::text, 'ended'::text, 'revoked'::text])))
);
--> statement-breakpoint
CREATE TABLE "identity_account_admissions" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"invitation_id" uuid,
	"admitted_at" timestamp with time zone NOT NULL,
	"credential_revision" bigint DEFAULT 1 NOT NULL,
	"reset_generation" bigint DEFAULT 0 NOT NULL,
	"contact_generation" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "identity_account_admissions_invitation_id_key" UNIQUE("invitation_id"),
	CONSTRAINT "identity_account_admissions_contact_generation_check" CHECK ((contact_generation >= 0)),
	CONSTRAINT "identity_account_admissions_credential_revision_check" CHECK ((credential_revision >= 1)),
	CONSTRAINT "identity_account_admissions_reset_generation_check" CHECK ((reset_generation >= 0)),
	CONSTRAINT "identity_account_admissions_source_binding_check" CHECK ((((source = 'invitation'::text) AND (invitation_id IS NOT NULL)) OR ((source = ANY (ARRAY['installation_admin'::text, 'local_maintenance'::text, 'self_signup'::text])) AND (invitation_id IS NULL)))),
	CONSTRAINT "identity_account_admissions_source_check" CHECK ((source = ANY (ARRAY['installation_admin'::text, 'invitation'::text, 'local_maintenance'::text, 'self_signup'::text])))
);
--> statement-breakpoint
CREATE TABLE "identity_action_keys" (
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"key" uuid NOT NULL,
	"request_digest" "bytea" NOT NULL,
	"request_key_id" text NOT NULL,
	"invitation_id" uuid NOT NULL,
	"generation" bigint NOT NULL,
	"delivery_id" uuid NOT NULL,
	"response_snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"replay_until" timestamp with time zone NOT NULL,
	CONSTRAINT "identity_action_keys_pkey" PRIMARY KEY("actor_id","action","key"),
	CONSTRAINT "identity_action_keys_action_check" CHECK ((action = ANY (ARRAY['invite_create'::text, 'invite_resend'::text]))),
	CONSTRAINT "identity_action_keys_generation_check" CHECK ((generation >= 1)),
	CONSTRAINT "identity_action_keys_replay_check" CHECK ((replay_until >= (created_at + '7 days'::interval))),
	CONSTRAINT "identity_action_keys_request_digest_check" CHECK ((octet_length(request_digest) = 32))
);
--> statement-breakpoint
CREATE TABLE "identity_challenges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"purpose" text NOT NULL,
	"token_digest" "bytea" NOT NULL,
	"token_key_id" text NOT NULL,
	"user_id" uuid,
	"invitation_id" uuid,
	"lookup_digest" "bytea" NOT NULL,
	"lookup_key_id" text NOT NULL,
	"generation" bigint NOT NULL,
	"contact_revision" bigint,
	"candidate_ciphertext" "bytea",
	"candidate_nonce" "bytea",
	"candidate_tag" "bytea",
	"encryption_key_id" text,
	"masked_email" text,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "identity_challenges_purpose_invitation_id_generation_key" UNIQUE("purpose","invitation_id","generation"),
	CONSTRAINT "identity_challenges_purpose_user_id_generation_key" UNIQUE("purpose","user_id","generation"),
	CONSTRAINT "identity_challenges_token_digest_key" UNIQUE("token_digest"),
	CONSTRAINT "identity_challenges_binding_check" CHECK ((((purpose = 'invitation'::text) AND (invitation_id IS NOT NULL) AND (user_id IS NULL) AND (contact_revision IS NULL)) OR ((purpose = ANY (ARRAY['verify_contact'::text, 'signup_verify'::text])) AND (invitation_id IS NULL) AND (user_id IS NOT NULL) AND (contact_revision IS NULL)) OR ((purpose = 'reset_password'::text) AND (invitation_id IS NULL) AND (user_id IS NOT NULL) AND (contact_revision IS NOT NULL)))),
	CONSTRAINT "identity_challenges_candidate_check" CHECK ((((purpose = ANY (ARRAY['verify_contact'::text, 'signup_verify'::text])) AND (masked_email IS NOT NULL) AND (((candidate_ciphertext IS NOT NULL) AND (candidate_nonce IS NOT NULL) AND (octet_length(candidate_nonce) = 12) AND (candidate_tag IS NOT NULL) AND (octet_length(candidate_tag) = 16) AND (encryption_key_id IS NOT NULL)) OR ((candidate_ciphertext IS NULL) AND (candidate_nonce IS NULL) AND (candidate_tag IS NULL) AND (encryption_key_id IS NULL)))) OR ((purpose <> ALL (ARRAY['verify_contact'::text, 'signup_verify'::text])) AND (masked_email IS NULL) AND (candidate_ciphertext IS NULL) AND (candidate_nonce IS NULL) AND (candidate_tag IS NULL) AND (encryption_key_id IS NULL)))),
	CONSTRAINT "identity_challenges_contact_revision_check" CHECK ((contact_revision >= 1)),
	CONSTRAINT "identity_challenges_expiry_check" CHECK ((expires_at > created_at)),
	CONSTRAINT "identity_challenges_generation_check" CHECK ((generation >= 1)),
	CONSTRAINT "identity_challenges_lookup_digest_check" CHECK ((octet_length(lookup_digest) = 32)),
	CONSTRAINT "identity_challenges_purpose_check" CHECK ((purpose = ANY (ARRAY['invitation'::text, 'verify_contact'::text, 'reset_password'::text, 'signup_verify'::text]))),
	CONSTRAINT "identity_challenges_token_digest_check" CHECK ((octet_length(token_digest) = 32))
);
--> statement-breakpoint
CREATE TABLE "identity_contacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"lookup_digest" "bytea" NOT NULL,
	"lookup_key_id" text NOT NULL,
	"address_ciphertext" "bytea" NOT NULL,
	"address_nonce" "bytea" NOT NULL,
	"address_tag" "bytea" NOT NULL,
	"encryption_key_id" text NOT NULL,
	"masked_email" text NOT NULL,
	"revision" bigint NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "identity_contacts_lookup_digest_key" UNIQUE("lookup_digest"),
	CONSTRAINT "identity_contacts_user_id_key" UNIQUE("user_id"),
	CONSTRAINT "identity_contacts_address_nonce_check" CHECK ((octet_length(address_nonce) = 12)),
	CONSTRAINT "identity_contacts_address_tag_check" CHECK ((octet_length(address_tag) = 16)),
	CONSTRAINT "identity_contacts_lookup_digest_check" CHECK ((octet_length(lookup_digest) = 32)),
	CONSTRAINT "identity_contacts_revision_check" CHECK ((revision >= 1))
);
--> statement-breakpoint
CREATE TABLE "identity_invitations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"created_by" uuid NOT NULL,
	"lookup_digest" "bytea" NOT NULL,
	"lookup_key_id" text NOT NULL,
	"address_ciphertext" "bytea",
	"address_nonce" "bytea",
	"address_tag" "bytea",
	"encryption_key_id" text,
	"masked_email" text NOT NULL,
	"state" text NOT NULL,
	"generation" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"accepted_user_id" uuid,
	"accepted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "identity_invitations_accepted_user_id_key" UNIQUE("accepted_user_id"),
	CONSTRAINT "identity_invitations_address_check" CHECK ((((address_ciphertext IS NOT NULL) AND (address_nonce IS NOT NULL) AND (octet_length(address_nonce) = 12) AND (address_tag IS NOT NULL) AND (octet_length(address_tag) = 16) AND (encryption_key_id IS NOT NULL)) OR ((state <> 'pending'::text) AND (address_ciphertext IS NULL) AND (address_nonce IS NULL) AND (address_tag IS NULL) AND (encryption_key_id IS NULL)))),
	CONSTRAINT "identity_invitations_expiry_check" CHECK ((expires_at > created_at)),
	CONSTRAINT "identity_invitations_generation_check" CHECK ((generation >= 1)),
	CONSTRAINT "identity_invitations_lookup_digest_check" CHECK ((octet_length(lookup_digest) = 32)),
	CONSTRAINT "identity_invitations_state_check" CHECK ((state = ANY (ARRAY['pending'::text, 'accepted'::text, 'revoked'::text, 'expired'::text]))),
	CONSTRAINT "identity_invitations_terminal_check" CHECK ((((state = 'accepted'::text) AND (accepted_user_id IS NOT NULL) AND (accepted_at IS NOT NULL) AND (revoked_at IS NULL)) OR ((state = 'revoked'::text) AND (accepted_user_id IS NULL) AND (accepted_at IS NULL) AND (revoked_at IS NOT NULL)) OR ((state = ANY (ARRAY['pending'::text, 'expired'::text])) AND (accepted_user_id IS NULL) AND (accepted_at IS NULL) AND (revoked_at IS NULL))))
);
--> statement-breakpoint
CREATE TABLE "identity_mail_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"challenge_id" uuid NOT NULL,
	"generation" bigint NOT NULL,
	"purpose" text NOT NULL,
	"status" text NOT NULL,
	"payload_ciphertext" "bytea",
	"payload_nonce" "bytea",
	"payload_tag" "bytea",
	"encryption_key_id" text,
	"provider_request_id" text,
	"acceptance_id" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"submitted_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"payload_erased_at" timestamp with time zone,
	"failure_code" text,
	CONSTRAINT "identity_mail_deliveries_challenge_id_key" UNIQUE("challenge_id"),
	CONSTRAINT "identity_mail_deliveries_attempt_count_check" CHECK ((attempt_count >= 0)),
	CONSTRAINT "identity_mail_deliveries_generation_check" CHECK ((generation >= 1)),
	CONSTRAINT "identity_mail_deliveries_payload_check" CHECK ((((payload_ciphertext IS NOT NULL) AND (payload_nonce IS NOT NULL) AND (octet_length(payload_nonce) = 12) AND (payload_tag IS NOT NULL) AND (octet_length(payload_tag) = 16) AND (encryption_key_id IS NOT NULL)) OR ((payload_ciphertext IS NULL) AND (payload_nonce IS NULL) AND (payload_tag IS NULL) AND (encryption_key_id IS NULL)))),
	CONSTRAINT "identity_mail_deliveries_purpose_check" CHECK ((purpose = ANY (ARRAY['invitation'::text, 'verify_contact'::text, 'reset_password'::text, 'signup_verify'::text]))),
	CONSTRAINT "identity_mail_deliveries_status_check" CHECK ((status = ANY (ARRAY['queued'::text, 'submitting'::text, 'submitted'::text, 'failed'::text, 'unknown'::text, 'suppressed'::text])))
);
--> statement-breakpoint
CREATE TABLE "identity_rate_limits" (
	"action" text NOT NULL,
	"dimension" text NOT NULL,
	"subject_digest" "bytea" NOT NULL,
	"subject_key_id" text NOT NULL,
	"window_started_at" timestamp with time zone NOT NULL,
	"window_seconds" integer NOT NULL,
	"count" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "identity_rate_limits_pkey" PRIMARY KEY("action","dimension","subject_digest","window_started_at","window_seconds"),
	CONSTRAINT "identity_rate_limits_action_check" CHECK (((char_length(action) >= 1) AND (char_length(action) <= 80))),
	CONSTRAINT "identity_rate_limits_count_check" CHECK ((count >= 0)),
	CONSTRAINT "identity_rate_limits_dimension_check" CHECK ((dimension = ANY (ARRAY['identifier'::text, 'address'::text, 'ip'::text, 'actor'::text, 'token'::text]))),
	CONSTRAINT "identity_rate_limits_expiry_check" CHECK ((expires_at > window_started_at)),
	CONSTRAINT "identity_rate_limits_subject_digest_check" CHECK ((octet_length(subject_digest) = 32)),
	CONSTRAINT "identity_rate_limits_window_seconds_check" CHECK ((window_seconds > 0))
);
--> statement-breakpoint
CREATE TABLE "installation_admin" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "installation_admin_user_id_key" UNIQUE("user_id"),
	CONSTRAINT "installation_admin_singleton_check" CHECK (singleton)
);
--> statement-breakpoint
CREATE TABLE "schema_migrations" (
	"version" text PRIMARY KEY NOT NULL,
	"sha256" text,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "security_audit_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid,
	"actor_id" uuid,
	"event_type" text NOT NULL,
	"outcome" text NOT NULL,
	"resource_type" text,
	"resource_id" text,
	"ip_address" text,
	"user_agent_hash" text,
	"request_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"recorded_at_utc" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "security_audit_events_event_type_check" CHECK ((event_type = ANY (ARRAY['auth.sign_in'::text, 'auth.sign_out'::text, 'auth.sign_up'::text, 'auth.password_change'::text, 'auth.password_reset'::text, 'auth.session_revoke'::text, 'auth.invitation'::text, 'auth.extension_token'::text, 'auth.desktop_device'::text, 'account.status_change'::text, 'credential.model_provider'::text, 'credential.feishu'::text, 'credential.tencent_docs'::text, 'credential.email'::text, 'credential.wechat'::text, 'credential.mcp_server'::text, 'credential.key_rotation'::text, 'billing.subscription_change'::text, 'entitlement.override_change'::text, 'external_action.approval'::text]))),
	CONSTRAINT "security_audit_events_outcome_check" CHECK ((outcome = ANY (ARRAY['succeeded'::text, 'failed'::text, 'denied'::text, 'rate_limited'::text])))
);
--> statement-breakpoint
CREATE TABLE "security_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"task_id" uuid,
	"type" text NOT NULL,
	"recorded_at_utc" timestamp with time zone DEFAULT now() NOT NULL,
	"evidence_ref" text DEFAULT 'local' NOT NULL,
	CONSTRAINT "security_events_type_check" CHECK ((type = 'cancel_breach'::text))
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone,
	"client_info" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip_address" text,
	"user_agent" text,
	CONSTRAINT "sessions_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "sessions_expiry_check" CHECK ((expires_at > created_at))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"display_name" text DEFAULT '' NOT NULL,
	"primary_email_hash" text,
	"auth_subject" text,
	"auth_provider" text,
	"timezone_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"auth_email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"avatar" text,
	CONSTRAINT "users_auth_email_key" UNIQUE("auth_email"),
	CONSTRAINT "users_auth_provider_check" CHECK (((auth_provider IS NULL) OR (auth_provider = 'local'::text))),
	CONSTRAINT "users_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text, 'deleted_requested'::text])))
);
--> statement-breakpoint
CREATE TABLE "account_background_pauses" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"paused_since" timestamp with time zone NOT NULL,
	"paused_until" timestamp with time zone,
	"resumed_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "account_entitlement_overrides" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_by" uuid,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "account_inference_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"provider_version_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"charged_tokens" integer NOT NULL,
	"actual_tokens" integer,
	"dispatched" boolean DEFAULT false,
	"dispatched_at" timestamp with time zone,
	"model_id" text,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"feature_source" text,
	CONSTRAINT "account_inference_calls_actual_tokens_check" CHECK ((actual_tokens >= 0)),
	CONSTRAINT "account_inference_calls_charged_tokens_check" CHECK ((charged_tokens >= 0)),
	CONSTRAINT "account_inference_calls_completion_tokens_check" CHECK ((completion_tokens >= 0)),
	CONSTRAINT "account_inference_calls_prompt_tokens_check" CHECK ((prompt_tokens >= 0)),
	CONSTRAINT "account_inference_calls_purpose_check" CHECK ((purpose = ANY (ARRAY['opening'::text, 'memory'::text, 'service'::text])))
);
--> statement-breakpoint
CREATE TABLE "account_quota_usage" (
	"owner_id" uuid NOT NULL,
	"quota_key" text NOT NULL,
	"period_key" text NOT NULL,
	"used_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_quota_usage_pkey" PRIMARY KEY("owner_id","quota_key","period_key"),
	CONSTRAINT "account_quota_usage_quota_key_check" CHECK ((quota_key = ANY (ARRAY['browser_sessions_monthly'::text, 'web_search_daily'::text]))),
	CONSTRAINT "account_quota_usage_used_count_check" CHECK ((used_count >= 0))
);
--> statement-breakpoint
CREATE TABLE "account_subscriptions" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"plan_code" text NOT NULL,
	"billing_status" text NOT NULL,
	"current_period_start" timestamp with time zone,
	"current_period_end" timestamp with time zone,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"grace_until" timestamp with time zone,
	"provider" text,
	"provider_customer_id" text,
	"provider_subscription_id" text,
	"last_provider_event_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_subscriptions_provider_subscription_id_key" UNIQUE("provider_subscription_id"),
	CONSTRAINT "account_subscriptions_billing_status_check" CHECK ((billing_status = ANY (ARRAY['active'::text, 'trialing'::text, 'past_due'::text, 'canceled'::text, 'expired'::text]))),
	CONSTRAINT "account_subscriptions_plan_code_check" CHECK ((plan_code = ANY (ARRAY['free'::text, 'pro'::text])))
);
--> statement-breakpoint
CREATE TABLE "billing_checkout_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"interval" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"provider_session_id" text,
	"checkout_url" text,
	"status" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_checkout_sessions_interval_check" CHECK (("interval" = ANY (ARRAY['monthly'::text, 'yearly'::text]))),
	CONSTRAINT "billing_checkout_sessions_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'expired'::text, 'canceled'::text])))
);
--> statement-breakpoint
CREATE TABLE "billing_subscription_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"provider" text,
	"provider_event_id" text,
	"previous_plan_code" text,
	"new_plan_code" text NOT NULL,
	"previous_status" text,
	"new_status" text NOT NULL,
	"reason" text NOT NULL,
	"recorded_at_utc" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_webhook_events" (
	"provider" text NOT NULL,
	"provider_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"provider_created_at" timestamp with time zone,
	"payload_sha256" text NOT NULL,
	"status" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"error_code" text,
	CONSTRAINT "billing_webhook_events_pkey" PRIMARY KEY("provider","provider_event_id"),
	CONSTRAINT "billing_webhook_events_status_check" CHECK ((status = ANY (ARRAY['processing'::text, 'processed'::text, 'ignored'::text, 'failed'::text])))
);
--> statement-breakpoint
CREATE TABLE "cloud_workspace_files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"relative_path" text NOT NULL,
	"object_id" uuid NOT NULL,
	"version_sha256" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cloud_workspace_files_object_id_key" UNIQUE("object_id"),
	CONSTRAINT "cloud_workspace_files_workspace_id_relative_path_key" UNIQUE("workspace_id","relative_path"),
	CONSTRAINT "cloud_workspace_files_byte_size_check" CHECK ((byte_size >= 0)),
	CONSTRAINT "cloud_workspace_files_relative_path_check" CHECK (((relative_path !~ '(^|/)([.]{1,2})?(/|$)'::text) AND (relative_path !~ '[[:cntrl:]]'::text) AND (POSITION((chr(92)) IN (relative_path)) = 0))),
	CONSTRAINT "cloud_workspace_files_revision_check" CHECK ((revision >= 1))
);
--> statement-breakpoint
CREATE TABLE "cloud_workspaces" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"label" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cloud_workspaces_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "cloud_workspaces_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text])))
);
--> statement-breakpoint
CREATE TABLE "model_provider_defaults" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"provider_id" uuid NOT NULL,
	"model_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_provider_models" (
	"provider_id" uuid NOT NULL,
	"model_id" text NOT NULL,
	"context_window_tokens" bigint,
	"max_output_tokens" bigint,
	"image_input" boolean,
	"grant_revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	CONSTRAINT "model_provider_models_pkey" PRIMARY KEY("provider_id","model_id"),
	CONSTRAINT "model_provider_models_context_window_tokens_check" CHECK (((context_window_tokens > 0) AND (context_window_tokens <= '9007199254740991'::bigint))),
	CONSTRAINT "model_provider_models_max_output_tokens_check" CHECK (((max_output_tokens > 0) AND (max_output_tokens <= '9007199254740991'::bigint)))
);
--> statement-breakpoint
CREATE TABLE "model_provider_run_bindings" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"provider_name" text NOT NULL,
	"model_id" text NOT NULL,
	"context_window_tokens" bigint,
	CONSTRAINT "model_provider_run_bindings_context_window_tokens_check" CHECK (((context_window_tokens > 0) AND (context_window_tokens <= '9007199254740991'::bigint)))
);
--> statement-breakpoint
CREATE TABLE "model_provider_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"base_url" text DEFAULT '' NOT NULL,
	"credential_ciphertext" text,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_provider_versions_id_owner_id_provider_id_key" UNIQUE("id","owner_id","provider_id")
);
--> statement-breakpoint
CREATE TABLE "model_providers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"current_version_id" uuid NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"default_model_id" text,
	CONSTRAINT "model_providers_id_owner_id_key" UNIQUE("id","owner_id")
);
--> statement-breakpoint
CREATE TABLE "owner_storage_usage" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"committed_bytes" bigint DEFAULT 0 NOT NULL,
	"pending_bytes" bigint DEFAULT 0 NOT NULL,
	"object_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owner_storage_usage_committed_bytes_check" CHECK ((committed_bytes >= 0)),
	CONSTRAINT "owner_storage_usage_object_count_check" CHECK ((object_count >= 0)),
	CONSTRAINT "owner_storage_usage_pending_bytes_check" CHECK ((pending_bytes >= 0))
);
--> statement-breakpoint
CREATE TABLE "search_budget_reservations" (
	"invocation_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"budget_day" date NOT NULL,
	"baidu_reserved" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_budget_settings" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"personal_daily_limit" integer DEFAULT 10 NOT NULL,
	"free_daily_calls" integer DEFAULT 50 NOT NULL,
	"paid_daily_budget_fen" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "search_budget_settings_free_daily_calls_check" CHECK (((free_daily_calls >= 0) AND (free_daily_calls <= 1000000))),
	CONSTRAINT "search_budget_settings_paid_daily_budget_fen_check" CHECK (((paid_daily_budget_fen >= 0) AND (paid_daily_budget_fen <= 1000000))),
	CONSTRAINT "search_budget_settings_personal_daily_limit_check" CHECK (((personal_daily_limit >= 0) AND (personal_daily_limit <= 1000000))),
	CONSTRAINT "search_budget_settings_singleton_check" CHECK (singleton)
);
--> statement-breakpoint
CREATE TABLE "stored_objects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"category" text NOT NULL,
	"storage_key" text NOT NULL,
	"original_filename" text,
	"content_type" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"etag" text,
	"status" text NOT NULL,
	"bound" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	CONSTRAINT "stored_objects_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "stored_objects_storage_key_key" UNIQUE("storage_key"),
	CONSTRAINT "stored_objects_byte_size_check" CHECK ((byte_size >= 0)),
	CONSTRAINT "stored_objects_category_check" CHECK ((category = ANY (ARRAY['avatar'::text, 'attachment'::text, 'workspace_file'::text, 'browser_artifact'::text, 'proactive_draft'::text, 'standing_draft'::text, 'sandbox_artifact'::text]))),
	CONSTRAINT "stored_objects_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'committed'::text, 'deleted'::text])))
);
--> statement-breakpoint
CREATE TABLE "agent_event_inbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"source" text NOT NULL,
	"source_key" text NOT NULL,
	"payload_hash" text NOT NULL,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"handed_off_at" timestamp with time zone,
	"rejected_at" timestamp with time zone,
	"rejection_reason" text,
	CONSTRAINT "agent_event_inbox_owner_id_source_source_key_key" UNIQUE("owner_id","source","source_key"),
	CONSTRAINT "agent_event_inbox_run_id_key" UNIQUE("run_id"),
	CONSTRAINT "agent_event_inbox_check" CHECK (((run_id IS NULL) = (handed_off_at IS NULL))),
	CONSTRAINT "agent_event_inbox_check1" CHECK (((rejected_at IS NULL) = (rejection_reason IS NULL))),
	CONSTRAINT "agent_event_inbox_check2" CHECK (((run_id IS NULL) OR (rejected_at IS NULL))),
	CONSTRAINT "agent_event_inbox_payload_hash_check" CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
	CONSTRAINT "agent_event_inbox_source_check" CHECK ((source = ANY (ARRAY['chat'::text, 'followup'::text])))
);
--> statement-breakpoint
CREATE TABLE "agent_followup_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"followup_id" uuid NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "agent_followup_notices_followup_id_key" UNIQUE("followup_id")
);
--> statement-breakpoint
CREATE TABLE "agent_followup_results" (
	"followup_id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"reason" text,
	"read_invocation_id" uuid,
	"delivery_status" text,
	"delivery_reason" text,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "agent_followup_results_run_id_key" UNIQUE("run_id"),
	CONSTRAINT "agent_followup_results_check" CHECK (((outcome = ANY (ARRAY['condition_met'::text, 'condition_not_met'::text])) = (read_invocation_id IS NOT NULL))),
	CONSTRAINT "agent_followup_results_check1" CHECK (((read_invocation_id IS NULL) = (reason IS NOT NULL))),
	CONSTRAINT "agent_followup_results_check2" CHECK (((delivery_status IS NULL) OR (outcome = 'condition_met'::text))),
	CONSTRAINT "agent_followup_results_check3" CHECK (((delivery_reason IS NULL) OR ((outcome = 'condition_met'::text) AND (delivery_status IS NULL)))),
	CONSTRAINT "agent_followup_results_delivery_status_check" CHECK ((delivery_status = ANY (ARRAY['pending'::text, 'unknown'::text, 'accepted'::text]))),
	CONSTRAINT "agent_followup_results_outcome_check" CHECK ((outcome = ANY (ARRAY['condition_met'::text, 'condition_not_met'::text, 'needs_input'::text, 'failed'::text])))
);
--> statement-breakpoint
CREATE TABLE "agent_followups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"source_run_id" uuid NOT NULL,
	"input_message_id" uuid NOT NULL,
	"workspace_id" text NOT NULL,
	"document_path" text NOT NULL,
	"condition" text NOT NULL,
	"workspace_grant" jsonb NOT NULL,
	"notification_scope" text DEFAULT 'owner_in_app' NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"payload_hash" text NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "agent_followups_source_run_id_key" UNIQUE("source_run_id"),
	CONSTRAINT "agent_followups_check" CHECK ((expires_at > due_at)),
	CONSTRAINT "agent_followups_condition_check" CHECK ((condition <> ''::text)),
	CONSTRAINT "agent_followups_document_path_check" CHECK ((document_path <> ''::text)),
	CONSTRAINT "agent_followups_notification_scope_check" CHECK ((notification_scope = 'owner_in_app'::text)),
	CONSTRAINT "agent_followups_payload_hash_check" CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
	CONSTRAINT "agent_followups_status_check" CHECK ((status = ANY (ARRAY['scheduled'::text, 'queued'::text, 'cancelled'::text, 'expired'::text]))),
	CONSTRAINT "agent_followups_workspace_grant_check" CHECK ((jsonb_typeof(workspace_grant) = 'object'::text)),
	CONSTRAINT "agent_followups_workspace_id_check" CHECK ((workspace_id <> ''::text))
);
--> statement-breakpoint
CREATE TABLE "agent_revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid,
	"name" text NOT NULL,
	"revision" text NOT NULL,
	"prompt_version" text NOT NULL,
	"tools_allowlist" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_revisions_name_revision_uniq" UNIQUE("name","revision")
);
--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"agent_revision" text NOT NULL,
	"mode" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"budget_max_iterations" integer NOT NULL,
	"budget_max_tokens" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"execution" text DEFAULT 'business' NOT NULL,
	"tools_allowlist" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"frozen_context" jsonb,
	"input_message_id" uuid,
	"waiting_checkpoint_id" uuid,
	"waiting_invocation_id" uuid,
	"waiting_approval_id" uuid,
	"goal_result" jsonb,
	"cancellation_scope_candidates" jsonb,
	CONSTRAINT "agent_runs_id_owner_unique" UNIQUE("id","owner_id"),
	CONSTRAINT "agent_runs_inbox_scope_key" UNIQUE("id","owner_id","conversation_id"),
	CONSTRAINT "agent_runs_execution_check" CHECK ((execution = ANY (ARRAY['business'::text, 'harness'::text]))),
	CONSTRAINT "agent_runs_goal_result_check" CHECK (((goal_result IS NULL) OR ((((frozen_context ->> 'authorization_revision'::text) = 'delegation/1'::text) AND (status = ANY (ARRAY['done'::text, 'failed'::text, 'cancelled'::text])) AND (jsonb_typeof(goal_result) = 'object'::text) AND ((goal_result ->> 'status'::text) = ANY (ARRAY['completed'::text, 'partial'::text, 'blocked'::text, 'cancelled'::text, 'unknown'::text]))) IS TRUE))),
	CONSTRAINT "agent_runs_harness_context_check" CHECK (((jsonb_typeof(tools_allowlist) = 'array'::text) AND ((execution = 'business'::text) OR ((mode = 'chat'::text) AND (frozen_context IS NOT NULL) AND (jsonb_typeof(frozen_context) = 'object'::text) AND ((input_message_id IS NOT NULL) OR COALESCE((((frozen_context ->> 'execution_profile'::text) = 'compact-memory/1'::text) AND ((frozen_context ->> 'execution_lifecycle'::text) = 'server-owned'::text)), false)))))),
	CONSTRAINT "agent_runs_mode_check" CHECK ((mode = ANY (ARRAY['chat'::text, 'task'::text]))),
	CONSTRAINT "agent_runs_status_check" CHECK ((status = ANY (ARRAY['running'::text, 'suspended_approval'::text, 'paused'::text, 'done'::text, 'failed'::text, 'cancelled'::text]))),
	CONSTRAINT "agent_runs_waiting_check" CHECK ((((waiting_checkpoint_id IS NULL) AND (waiting_invocation_id IS NULL) AND (waiting_approval_id IS NULL) AND ((execution = 'business'::text) OR (status <> 'suspended_approval'::text))) OR ((execution = 'harness'::text) AND (status = 'suspended_approval'::text) AND (waiting_checkpoint_id IS NOT NULL) AND (waiting_invocation_id IS NOT NULL) AND (waiting_approval_id IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE "bot_conversation_requests" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "bot_conversation_requests_pkey" PRIMARY KEY("owner_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "bot_openings" (
	"bot_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"creation_key" uuid,
	"creation_hash" "bytea",
	"claim_id" uuid,
	"available_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"message_id" uuid,
	"memory_status" text,
	"memory_refs" jsonb,
	CONSTRAINT "bot_openings_conversation_id_key" UNIQUE("conversation_id"),
	CONSTRAINT "bot_openings_message_id_key" UNIQUE("message_id"),
	CONSTRAINT "bot_openings_owner_id_creation_key_key" UNIQUE("owner_id","creation_key"),
	CONSTRAINT "bot_openings_check" CHECK (((creation_key IS NULL) = (creation_hash IS NULL))),
	CONSTRAINT "bot_openings_check1" CHECK (((message_id IS NULL) = (memory_status IS NULL))),
	CONSTRAINT "bot_openings_check2" CHECK (((message_id IS NULL) = (memory_refs IS NULL))),
	CONSTRAINT "bot_openings_check3" CHECK (((message_id IS NULL) OR (claim_id IS NULL))),
	CONSTRAINT "bot_openings_memory_refs_check" CHECK ((jsonb_typeof(memory_refs) = 'array'::text)),
	CONSTRAINT "bot_openings_memory_status_check" CHECK ((memory_status = ANY (ARRAY['available'::text, 'partial'::text])))
);
--> statement-breakpoint
CREATE TABLE "bot_run_wechat_deliveries" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"binding_id" uuid,
	"bot_name" text NOT NULL,
	"status" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"permitted_at" timestamp with time zone,
	CONSTRAINT "bot_run_wechat_binding_check" CHECK (((binding_id IS NULL) = (status = 'unbound'::text))),
	CONSTRAINT "bot_run_wechat_permit_check" CHECK (((permitted_at IS NOT NULL) = (status = ANY (ARRAY['sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text])))),
	CONSTRAINT "bot_run_wechat_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'unbound'::text, 'sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text])))
);
--> statement-breakpoint
CREATE TABLE "compact_continuations" (
	"pause_id" uuid PRIMARY KEY NOT NULL,
	"attempt_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	"context" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compact_continuations_attempt_id_key" UNIQUE("attempt_id"),
	CONSTRAINT "compact_continuations_context_check" CHECK (
CASE
    WHEN (context ? 'encoding'::text) THEN ((((context ->> 'encoding'::text) = 'feishu-snapshot-aead/1'::text) AND (jsonb_typeof((context -> 'ciphertext'::text)) = 'string'::text) AND (((context - 'encoding'::text) - 'ciphertext'::text) = '{}'::jsonb) AND ((length(regexp_replace((context ->> 'ciphertext'::text), '^v1:[A-Za-z0-9_-]{1,64}:'::text, ''::text)) >= 40) AND (length(regexp_replace((context ->> 'ciphertext'::text), '^v1:[A-Za-z0-9_-]{1,64}:'::text, ''::text)) <= 1398140))) IS TRUE)
    ELSE (octet_length((context)::text) <= 1048576)
END),
	CONSTRAINT "compact_continuations_snapshot_check" CHECK (
CASE
    WHEN (snapshot ? 'encoding'::text) THEN ((((snapshot ->> 'encoding'::text) = 'feishu-snapshot-aead/1'::text) AND (jsonb_typeof((snapshot -> 'ciphertext'::text)) = 'string'::text) AND (((snapshot - 'encoding'::text) - 'ciphertext'::text) = '{}'::jsonb) AND ((length(regexp_replace((snapshot ->> 'ciphertext'::text), '^v1:[A-Za-z0-9_-]{1,64}:'::text, ''::text)) >= 40) AND (length(regexp_replace((snapshot ->> 'ciphertext'::text), '^v1:[A-Za-z0-9_-]{1,64}:'::text, ''::text)) <= 1398140))) IS TRUE)
    ELSE (octet_length((snapshot)::text) <= 1048576)
END)
);
--> statement-breakpoint
CREATE TABLE "compact_freeze_sources" (
	"freeze_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"message_id" uuid NOT NULL,
	"source_hash" "bytea" NOT NULL,
	CONSTRAINT "compact_freeze_sources_pkey" PRIMARY KEY("freeze_id","position"),
	CONSTRAINT "compact_freeze_sources_freeze_id_message_id_key" UNIQUE("freeze_id","message_id"),
	CONSTRAINT "compact_freeze_sources_position_check" CHECK (("position" >= 0)),
	CONSTRAINT "compact_freeze_sources_source_hash_check" CHECK ((octet_length(source_hash) = 32))
);
--> statement-breakpoint
CREATE TABLE "compact_freezes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"pause_id" uuid NOT NULL,
	"previous_summary_id" uuid,
	"previous_revision" bigint NOT NULL,
	"model_id" text NOT NULL,
	"prompt_revision" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compact_freezes_model_id_check" CHECK (((length(model_id) >= 1) AND (length(model_id) <= 512))),
	CONSTRAINT "compact_freezes_previous_revision_check" CHECK ((previous_revision >= 0)),
	CONSTRAINT "compact_freezes_prompt_revision_check" CHECK (((length(prompt_revision) >= 1) AND (length(prompt_revision) <= 128)))
);
--> statement-breakpoint
CREATE TABLE "compact_heads" (
	"conversation_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"summary_id" uuid NOT NULL,
	"revision" bigint NOT NULL,
	CONSTRAINT "compact_heads_summary_id_key" UNIQUE("summary_id"),
	CONSTRAINT "compact_heads_revision_check" CHECK ((revision > 0))
);
--> statement-breakpoint
CREATE TABLE "compact_operations" (
	"pause_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"status" text NOT NULL,
	"freeze_id" uuid,
	"summary_id" uuid,
	"error_code" text,
	"call_started" boolean DEFAULT false NOT NULL,
	"usage_recorded" boolean DEFAULT false NOT NULL,
	"usage_tokens" bigint,
	"candidate_status" text DEFAULT 'pending' NOT NULL,
	"candidate_error_code" text,
	"candidate_saved_count" integer DEFAULT 0 NOT NULL,
	"candidate_failed_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compact_operations_freeze_id_key" UNIQUE("freeze_id"),
	CONSTRAINT "compact_operations_summary_id_key" UNIQUE("summary_id"),
	CONSTRAINT "compact_operations_candidate_error_code_check" CHECK (((candidate_error_code IS NULL) OR ((length(candidate_error_code) >= 1) AND (length(candidate_error_code) <= 128)))),
	CONSTRAINT "compact_operations_candidate_failed_count_check" CHECK ((candidate_failed_count >= 0)),
	CONSTRAINT "compact_operations_candidate_saved_count_check" CHECK ((candidate_saved_count >= 0)),
	CONSTRAINT "compact_operations_candidate_status_check" CHECK ((candidate_status = ANY (ARRAY['pending'::text, 'saved'::text, 'failed'::text, 'cancelled'::text]))),
	CONSTRAINT "compact_operations_check" CHECK (((NOT usage_recorded) OR call_started)),
	CONSTRAINT "compact_operations_check1" CHECK (((usage_tokens IS NULL) OR usage_recorded)),
	CONSTRAINT "compact_operations_check2" CHECK (((status <> 'running'::text) OR (call_started AND (freeze_id IS NOT NULL)))),
	CONSTRAINT "compact_operations_check3" CHECK (((status <> 'published'::text) OR (call_started AND usage_recorded AND (summary_id IS NOT NULL)))),
	CONSTRAINT "compact_operations_check4" CHECK (((summary_id IS NULL) OR (status = 'published'::text))),
	CONSTRAINT "compact_operations_check5" CHECK (((status <> 'failed'::text) OR (error_code IS NOT NULL))),
	CONSTRAINT "compact_operations_check6" CHECK (((candidate_status <> 'failed'::text) OR (candidate_error_code IS NOT NULL))),
	CONSTRAINT "compact_operations_error_code_check" CHECK (((error_code IS NULL) OR ((length(error_code) >= 1) AND (length(error_code) <= 128)))),
	CONSTRAINT "compact_operations_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'published'::text, 'failed'::text, 'cancelled'::text]))),
	CONSTRAINT "compact_operations_usage_tokens_check" CHECK (((usage_tokens IS NULL) OR (usage_tokens >= 0)))
);
--> statement-breakpoint
CREATE TABLE "compact_summaries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"freeze_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"previous_summary_id" uuid,
	"revision" bigint NOT NULL,
	"summary_text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "compact_summaries_conversation_id_revision_key" UNIQUE("conversation_id","revision"),
	CONSTRAINT "compact_summaries_freeze_id_key" UNIQUE("freeze_id"),
	CONSTRAINT "compact_summaries_revision_check" CHECK ((revision > 0)),
	CONSTRAINT "compact_summaries_summary_text_check" CHECK (((octet_length(summary_text) >= 1) AND (octet_length(summary_text) <= 65536)))
);
--> statement-breakpoint
CREATE TABLE "compact_summary_sources" (
	"summary_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"message_id" uuid NOT NULL,
	"source_hash" "bytea" NOT NULL,
	CONSTRAINT "compact_summary_sources_pkey" PRIMARY KEY("summary_id","position"),
	CONSTRAINT "compact_summary_sources_summary_id_message_id_key" UNIQUE("summary_id","message_id"),
	CONSTRAINT "compact_summary_sources_position_check" CHECK (("position" >= 0)),
	CONSTRAINT "compact_summary_sources_source_hash_check" CHECK ((octet_length(source_hash) = 32))
);
--> statement-breakpoint
CREATE TABLE "conversation_idempotency" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"user_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "conversation_idempotency_pkey" PRIMARY KEY("owner_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"confirmed_timezone_id" text,
	"anchor_received_at_utc" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"bot_id" uuid NOT NULL,
	CONSTRAINT "conversations_inbox_owner_key" UNIQUE("id","owner_id"),
	CONSTRAINT "conversations_status_check" CHECK ((status = ANY (ARRAY['open'::text, 'closed'::text])))
);
--> statement-breakpoint
CREATE TABLE "harness_cancellations" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "harness_cancellations_pkey" PRIMARY KEY("owner_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "harness_pause_resumes" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"pause_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "harness_pause_resumes_pkey" PRIMARY KEY("owner_id","idempotency_key"),
	CONSTRAINT "harness_pause_resumes_attempt_id_key" UNIQUE("attempt_id"),
	CONSTRAINT "harness_pause_resumes_pause_id_key" UNIQUE("pause_id"),
	CONSTRAINT "harness_pause_resumes_source_check" CHECK ((source = ANY (ARRAY['user'::text, 'runtime'::text])))
);
--> statement-breakpoint
CREATE TABLE "harness_pauses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"reason" text NOT NULL,
	"purpose" text NOT NULL,
	"resume_source" text NOT NULL,
	"state" text NOT NULL,
	"snapshot" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "harness_pauses_owner_id_idempotency_key_key" UNIQUE("owner_id","idempotency_key"),
	CONSTRAINT "harness_pauses_check" CHECK ((((reason = 'user'::text) AND (purpose = 'none'::text) AND (resume_source = 'user'::text)) OR ((reason = 'runtime'::text) AND (purpose = ANY (ARRAY['manual_compact'::text, 'automatic_compact'::text])) AND (resume_source = 'runtime'::text)))),
	CONSTRAINT "harness_pauses_check1" CHECK ((((state = 'pending'::text) AND (snapshot IS NULL)) OR (state = 'invalidated'::text) OR ((state = ANY (ARRAY['paused'::text, 'consumed'::text])) AND (snapshot IS NOT NULL)))),
	CONSTRAINT "harness_pauses_purpose_check" CHECK ((purpose = ANY (ARRAY['none'::text, 'manual_compact'::text, 'automatic_compact'::text]))),
	CONSTRAINT "harness_pauses_reason_check" CHECK ((reason = ANY (ARRAY['user'::text, 'runtime'::text]))),
	CONSTRAINT "harness_pauses_resume_source_check" CHECK ((resume_source = ANY (ARRAY['user'::text, 'runtime'::text]))),
	CONSTRAINT "harness_pauses_state_check" CHECK ((state = ANY (ARRAY['pending'::text, 'paused'::text, 'consumed'::text, 'invalidated'::text])))
);
--> statement-breakpoint
CREATE TABLE "harness_resumes" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"checkpoint_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "harness_resumes_pkey" PRIMARY KEY("owner_id","idempotency_key"),
	CONSTRAINT "harness_resumes_attempt_id_key" UNIQUE("attempt_id"),
	CONSTRAINT "harness_resumes_checkpoint_id_key" UNIQUE("checkpoint_id")
);
--> statement-breakpoint
CREATE TABLE "idle_compact_requests" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idle_compact_requests_pkey" PRIMARY KEY("owner_id","idempotency_key"),
	CONSTRAINT "idle_compact_requests_run_id_key" UNIQUE("run_id")
);
--> statement-breakpoint
CREATE TABLE "legacy_history_bots" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"bot_id" uuid NOT NULL,
	CONSTRAINT "legacy_history_bots_bot_id_key" UNIQUE("bot_id")
);
--> statement-breakpoint
CREATE TABLE "message_attachments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"object_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"kind" text NOT NULL,
	"parse_status" text NOT NULL,
	"extracted_meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_attachments_message_id_position_key" UNIQUE("message_id","position"),
	CONSTRAINT "message_attachments_owner_id_object_id_key" UNIQUE("owner_id","object_id"),
	CONSTRAINT "message_attachments_byte_size_check" CHECK ((byte_size >= 0)),
	CONSTRAINT "message_attachments_content_type_check" CHECK (((char_length(content_type) >= 1) AND (char_length(content_type) <= 200))),
	CONSTRAINT "message_attachments_extracted_meta_check" CHECK ((jsonb_typeof(extracted_meta) = 'object'::text)),
	CONSTRAINT "message_attachments_filename_check" CHECK (((char_length(filename) >= 1) AND (char_length(filename) <= 255))),
	CONSTRAINT "message_attachments_kind_check" CHECK ((kind = ANY (ARRAY['image'::text, 'pdf'::text, 'xlsx'::text, 'docx'::text, 'csv'::text]))),
	CONSTRAINT "message_attachments_parse_status_check" CHECK ((parse_status = ANY (ARRAY['ready'::text, 'no_extractable_text'::text, 'failed'::text, 'not_applicable'::text]))),
	CONSTRAINT "message_attachments_position_check" CHECK ((("position" >= 0) AND ("position" < 5))),
	CONSTRAINT "message_attachments_sha256_check" CHECK ((sha256 ~ '^[a-f0-9]{64}$'::text))
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_run_id" uuid,
	"skill" jsonb,
	"opening_display_content" text,
	"reply_run_id" uuid,
	CONSTRAINT "messages_owner_conversation_id_uniq" UNIQUE("owner_id","conversation_id","id"),
	CONSTRAINT "messages_request_id_uniq" UNIQUE("request_id"),
	CONSTRAINT "assistant_opening_display_only" CHECK (((opening_display_content IS NULL) OR ((role = 'assistant'::text) AND (source_run_id IS NULL)))),
	CONSTRAINT "messages_reply_run_assistant" CHECK (((reply_run_id IS NULL) OR (role = 'assistant'::text))),
	CONSTRAINT "messages_role_check" CHECK ((role = ANY (ARRAY['user'::text, 'assistant'::text, 'system'::text]))),
	CONSTRAINT "messages_source_run_role_check" CHECK (((source_run_id IS NULL) OR (role = 'assistant'::text)))
);
--> statement-breakpoint
CREATE TABLE "personal_bots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"config" jsonb NOT NULL,
	CONSTRAINT "personal_bots_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "personal_bots_revision_check" CHECK ((revision > 0))
);
--> statement-breakpoint
CREATE TABLE "prompt_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"content_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prompt_versions_name_version_uniq" UNIQUE("name","version")
);
--> statement-breakpoint
CREATE TABLE "run_artifacts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"invocation_id" uuid NOT NULL,
	"object_id" uuid NOT NULL,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_artifacts_owner_id_object_id_key" UNIQUE("owner_id","object_id"),
	CONSTRAINT "run_artifacts_owner_id_run_id_invocation_id_id_key" UNIQUE("owner_id","run_id","invocation_id","id"),
	CONSTRAINT "run_artifacts_byte_size_check" CHECK ((byte_size >= 0)),
	CONSTRAINT "run_artifacts_content_type_check" CHECK (((char_length(content_type) >= 1) AND (char_length(content_type) <= 200))),
	CONSTRAINT "run_artifacts_filename_check" CHECK (((char_length(filename) >= 1) AND (char_length(filename) <= 255))),
	CONSTRAINT "run_artifacts_kind_check" CHECK ((kind = ANY (ARRAY['image'::text, 'spreadsheet'::text, 'document'::text, 'data'::text, 'text'::text]))),
	CONSTRAINT "run_artifacts_sha256_check" CHECK ((sha256 ~ '^[a-f0-9]{64}$'::text))
);
--> statement-breakpoint
CREATE TABLE "run_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_no" integer NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"status" text DEFAULT 'running' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "run_attempts_run_attempt_no_uniq" UNIQUE("run_id","attempt_no"),
	CONSTRAINT "run_attempts_status_check" CHECK ((status = ANY (ARRAY['running'::text, 'done'::text, 'failed'::text, 'fenced_out'::text])))
);
--> statement-breakpoint
CREATE TABLE "run_chart_inspections" (
	"owner_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"artifact_id" uuid NOT NULL,
	"invocation_id" uuid NOT NULL,
	"inspected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_chart_inspections_pkey" PRIMARY KEY("owner_id","run_id","artifact_id")
);
--> statement-breakpoint
CREATE TABLE "run_checkpoints" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"stream_protocol_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"event_seq" bigserial NOT NULL,
	CONSTRAINT "run_checkpoints_attempt_seq_uniq" UNIQUE("attempt_id","seq"),
	CONSTRAINT "run_checkpoints_kind_check" CHECK ((kind = ANY (ARRAY['thinking'::text, 'tool_call'::text, 'tool_result'::text, 'approval_required'::text, 'answer'::text, 'thread.started'::text, 'message.delta'::text, 'card.proposed'::text, 'thread.completed'::text, 'thread.failed'::text, 'thread.cancelled'::text, 'harness_snapshot'::text, 'harness_routing_policy'::text, 'harness_routing_decision'::text, 'harness_routing_render'::text])))
);
--> statement-breakpoint
CREATE TABLE "run_context_policies" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"policy" jsonb NOT NULL,
	"policy_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_context_policies_hash_check" CHECK ((policy_hash ~ '^[0-9a-f]{64}$'::text))
);
--> statement-breakpoint
CREATE TABLE "run_external_tool_exposures" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"exposed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tool_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_id" uuid,
	"tool_id" text NOT NULL,
	"args_hash" text NOT NULL,
	"decision" text NOT NULL,
	"approval_id" uuid,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invocation_id" uuid,
	"request_id" text,
	"record_kind" text DEFAULT 'legacy' NOT NULL,
	"outcome_kind" text,
	CONSTRAINT "tool_calls_decision_check" CHECK ((decision = ANY (ARRAY['allow'::text, 'deny'::text]))),
	CONSTRAINT "tool_calls_outcome_kind_check" CHECK (((outcome_kind IS NULL) OR (outcome_kind = ANY (ARRAY['success'::text, 'approval_pending'::text, 'clarification'::text, 'time_error'::text, 'denied'::text, 'failed'::text, 'unknown'::text])))),
	CONSTRAINT "tool_calls_record_kind_check" CHECK ((((record_kind = 'legacy'::text) AND (invocation_id IS NULL) AND (request_id IS NULL)) OR ((record_kind = ANY (ARRAY['accepted'::text, 'replayed'::text, 'denied'::text, 'failed'::text, 'dispatch'::text, 'unknown'::text, 'reconciled'::text])) AND (invocation_id IS NOT NULL) AND (request_id IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE "tool_invocations" (
	"invocation_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"call_key" text NOT NULL,
	"first_attempt_id" uuid NOT NULL,
	"first_request_id" text NOT NULL,
	"tool_id" text NOT NULL,
	"args_hash" text NOT NULL,
	"args_bytes" integer NOT NULL,
	"execution_kind" text NOT NULL,
	"frozen_context" jsonb NOT NULL,
	"state" text DEFAULT 'reserved' NOT NULL,
	"outcome_kind" text,
	"result_version" integer,
	"accepted_result" jsonb,
	"approval_id" uuid,
	"accepted_attempt_id" uuid,
	"accepted_request_id" text,
	"accepted_at" timestamp with time zone,
	"evidence_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tool_invocations_owner_conv_run_inv_uniq" UNIQUE("owner_id","conversation_id","run_id","invocation_id"),
	CONSTRAINT "tool_invocations_owner_invocation_uniq" UNIQUE("owner_id","invocation_id"),
	CONSTRAINT "tool_invocations_run_slot_uniq" UNIQUE("run_id","call_key"),
	CONSTRAINT "tool_invocations_args_bytes_check" CHECK ((args_bytes >= 0)),
	CONSTRAINT "tool_invocations_args_hash_check" CHECK ((args_hash ~ '^[0-9a-f]{64}$'::text)),
	CONSTRAINT "tool_invocations_call_key_check" CHECK (((length(call_key) >= 1) AND (length(call_key) <= 200))),
	CONSTRAINT "tool_invocations_execution_kind_check" CHECK ((execution_kind = ANY (ARRAY['local'::text, 'read_only'::text, 'non_transactional'::text]))),
	CONSTRAINT "tool_invocations_frozen_context_check" CHECK ((jsonb_typeof(frozen_context) = 'object'::text)),
	CONSTRAINT "tool_invocations_outcome_kind_check" CHECK ((outcome_kind = ANY (ARRAY['success'::text, 'approval_pending'::text, 'clarification'::text, 'time_error'::text, 'denied'::text, 'failed'::text]))),
	CONSTRAINT "tool_invocations_result_check" CHECK ((((state = ANY (ARRAY['reserved'::text, 'unknown'::text])) AND (outcome_kind IS NULL) AND (result_version IS NULL) AND (accepted_result IS NULL) AND (approval_id IS NULL) AND (accepted_attempt_id IS NULL) AND (accepted_request_id IS NULL) AND (accepted_at IS NULL) AND (evidence_ref IS NULL)) OR ((state = 'completed'::text) AND (outcome_kind IS NOT NULL) AND (result_version = 1) AND (accepted_result IS NOT NULL) AND (jsonb_typeof(accepted_result) = 'object'::text) AND (octet_length((accepted_result)::text) <=
CASE
    WHEN ((tool_id = 'feishu_docx_read'::text) AND (outcome_kind = 'success'::text) AND ((accepted_result ->> 'encoding'::text) = 'feishu-aead/2'::text) AND (jsonb_typeof((accepted_result -> 'ciphertext'::text)) = 'string'::text) AND (jsonb_typeof((accepted_result -> 'keyId'::text)) = 'string'::text) AND ((((accepted_result - 'encoding'::text) - 'ciphertext'::text) - 'keyId'::text) = '{}'::jsonb)) THEN 321000
    ELSE 262144
END) AND (accepted_attempt_id IS NOT NULL) AND (accepted_request_id IS NOT NULL) AND (accepted_at IS NOT NULL) AND (((outcome_kind = 'approval_pending'::text) AND (approval_id IS NOT NULL)) OR ((outcome_kind <> 'approval_pending'::text) AND (approval_id IS NULL)))))),
	CONSTRAINT "tool_invocations_state_check" CHECK ((state = ANY (ARRAY['reserved'::text, 'unknown'::text, 'completed'::text]))),
	CONSTRAINT "tool_invocations_unknown_check" CHECK (((state <> 'unknown'::text) OR (execution_kind = 'non_transactional'::text)))
);
--> statement-breakpoint
CREATE TABLE "web_research_dispatches" (
	"run_id" uuid NOT NULL,
	"invocation_id" uuid NOT NULL,
	"action" text NOT NULL,
	"target_hash" text NOT NULL,
	CONSTRAINT "web_research_dispatches_pkey" PRIMARY KEY("run_id","action","target_hash"),
	CONSTRAINT "web_research_dispatches_action_check" CHECK ((action = ANY (ARRAY['search'::text, 'read'::text]))),
	CONSTRAINT "web_research_dispatches_target_hash_check" CHECK ((target_hash ~ '^[0-9a-f]{64}$'::text))
);
--> statement-breakpoint
CREATE TABLE "browser_private_releases" (
	"run_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	CONSTRAINT "browser_private_releases_pkey" PRIMARY KEY("run_id","request_id")
);
--> statement-breakpoint
CREATE TABLE "browser_reports" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"invocation_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"metadata" jsonb,
	"markdown" text,
	CONSTRAINT "browser_reports_invocation_id_key" UNIQUE("invocation_id"),
	CONSTRAINT "browser_reports_acceptance_check" CHECK (((metadata IS NULL) = (markdown IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "browser_use_actions" (
	"invocation_id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"starts_session" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "browser_use_approvals" (
	"approval_id" uuid PRIMARY KEY NOT NULL,
	"invocation_id" uuid NOT NULL,
	"presentation_hash" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"checkpoint_id" uuid,
	"release_invocation_id" uuid,
	CONSTRAINT "browser_use_approvals_invocation_id_key" UNIQUE("invocation_id"),
	CONSTRAINT "browser_use_approvals_release_invocation_id_key" UNIQUE("release_invocation_id"),
	CONSTRAINT "browser_use_approvals_decision_check" CHECK ((((status = 'pending'::text) AND (checkpoint_id IS NULL)) OR ((status = ANY (ARRAY['approved'::text, 'rejected'::text])) AND (checkpoint_id IS NOT NULL)))),
	CONSTRAINT "browser_use_approvals_hash_check" CHECK ((presentation_hash ~ '^[0-9a-f]{64}$'::text)),
	CONSTRAINT "browser_use_approvals_release_check" CHECK (((status = 'approved'::text) OR (release_invocation_id IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "browser_use_artifacts" (
	"file_id" uuid PRIMARY KEY NOT NULL,
	"invocation_id" uuid NOT NULL,
	"name" text NOT NULL,
	"content" "bytea",
	"object_id" uuid,
	CONSTRAINT "browser_use_artifacts_invocation_id_key" UNIQUE("invocation_id"),
	CONSTRAINT "browser_use_artifacts_content_or_object_check" CHECK (((content IS NOT NULL) OR (object_id IS NOT NULL))),
	CONSTRAINT "browser_use_artifacts_name_check" CHECK (((length(name) >= 1) AND (length(name) <= 255))),
	CONSTRAINT "browser_use_artifacts_size_check" CHECK ((octet_length(content) <= 1048576))
);
--> statement-breakpoint
CREATE TABLE "channel_bindings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"channel_kind" text NOT NULL,
	"platform_user_id" text NOT NULL,
	"credential_ciphertext" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "channel_bindings_owner_id_channel_kind_id_key" UNIQUE("owner_id","channel_kind","id"),
	CONSTRAINT "channel_bindings_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "channel_bindings_channel_kind_check" CHECK ((channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))),
	CONSTRAINT "channel_bindings_check" CHECK (((status = 'revoked'::text) = (revoked_at IS NOT NULL))),
	CONSTRAINT "channel_bindings_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'needs_rebind'::text, 'revoked'::text])))
);
--> statement-breakpoint
CREATE TABLE "channel_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"channel_kind" text NOT NULL,
	"binding_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"client_id" text NOT NULL,
	"status" text NOT NULL,
	"payload_text" text NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"provider_receipt_id" text,
	"failure_code" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"eligible_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"permitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_deliveries_client_id_key" UNIQUE("client_id"),
	CONSTRAINT "channel_deliveries_idempotency_key_key" UNIQUE("idempotency_key"),
	CONSTRAINT "channel_deliveries_owner_id_channel_kind_id_key" UNIQUE("owner_id","channel_kind","id"),
	CONSTRAINT "channel_deliveries_attempt_count_check" CHECK ((attempt_count >= 0)),
	CONSTRAINT "channel_deliveries_channel_kind_check" CHECK ((channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))),
	CONSTRAINT "channel_deliveries_check" CHECK ((client_id = ('along-dlv-'::text || (id)::text))),
	CONSTRAINT "channel_deliveries_metadata_json_check" CHECK ((jsonb_typeof(metadata_json) = 'object'::text)),
	CONSTRAINT "channel_deliveries_source_kind_check" CHECK ((source_kind = ANY (ARRAY['reminder'::text, 'news'::text, 'bot_run'::text, 'standing'::text, 'proactive'::text, 'approval_notice'::text, 'im_run_reply'::text, 'im_cmd_reply'::text]))),
	CONSTRAINT "channel_deliveries_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text])))
);
--> statement-breakpoint
CREATE TABLE "channel_inbound_authorizations" (
	"owner_id" uuid NOT NULL,
	"channel_kind" text NOT NULL,
	"binding_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"default_bot_id" uuid,
	"active_conversation_id" uuid,
	"enabled_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_inbound_authorizations_pkey" PRIMARY KEY("owner_id","channel_kind","binding_id"),
	CONSTRAINT "channel_inbound_authorizations_channel_kind_check" CHECK ((channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))),
	CONSTRAINT "channel_inbound_authorizations_check" CHECK (((NOT enabled) OR ((default_bot_id IS NOT NULL) AND (enabled_at IS NOT NULL) AND (revoked_at IS NULL))))
);
--> statement-breakpoint
CREATE TABLE "channel_inbound_cursors" (
	"binding_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"channel_kind" text NOT NULL,
	"cursor_token" text DEFAULT '' NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"backoff_until" timestamp with time zone,
	"last_error_code" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_inbound_cursors_channel_kind_check" CHECK ((channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text])))
);
--> statement-breakpoint
CREATE TABLE "channel_inbound_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"channel_kind" text NOT NULL,
	"binding_id" uuid NOT NULL,
	"external_message_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"message_kind" text NOT NULL,
	"payload_ciphertext" text,
	"status" text NOT NULL,
	"failure_reason" text,
	"rate_limit_charged_at" timestamp with time zone,
	"processing_lease_owner" text,
	"processing_lease_expires_at" timestamp with time zone,
	"admit_deadline_at" timestamp with time zone NOT NULL,
	"route_conversation_id" uuid,
	"admitted_run_id" uuid,
	"reply_delivery_id" uuid,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_inbound_messages_channel_kind_binding_id_external_m_key" UNIQUE("channel_kind","binding_id","external_message_id"),
	CONSTRAINT "channel_inbound_messages_idempotency_key_key" UNIQUE("idempotency_key"),
	CONSTRAINT "channel_inbound_messages_channel_kind_check" CHECK ((channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))),
	CONSTRAINT "channel_inbound_messages_message_kind_check" CHECK ((message_kind = ANY (ARRAY['text'::text, 'command'::text, 'unsupported'::text]))),
	CONSTRAINT "channel_inbound_messages_status_check" CHECK ((status = ANY (ARRAY['received'::text, 'processing'::text, 'admitted'::text, 'handled'::text, 'replied'::text, 'rejected'::text, 'ignored'::text, 'expired'::text])))
);
--> statement-breakpoint
CREATE TABLE "channel_notification_preferences" (
	"owner_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"channel_kind" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"binding_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_notification_preferences_pkey" PRIMARY KEY("owner_id","source_kind","channel_kind"),
	CONSTRAINT "channel_notification_preferences_channel_kind_check" CHECK ((channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))),
	CONSTRAINT "channel_notification_preferences_check" CHECK (((NOT enabled) OR (binding_id IS NOT NULL))),
	CONSTRAINT "channel_notification_preferences_revision_check" CHECK ((revision >= 1)),
	CONSTRAINT "channel_notification_preferences_source_kind_check" CHECK ((source_kind = ANY (ARRAY['reminder'::text, 'news'::text, 'standing'::text, 'proactive'::text, 'approval_notice'::text])))
);
--> statement-breakpoint
CREATE TABLE "channel_pairings" (
	"owner_id" uuid NOT NULL,
	"channel_kind" text NOT NULL,
	"id" uuid NOT NULL,
	"secret_ciphertext" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"poll_lease_id" uuid,
	"poll_lease_expires_at" timestamp with time zone,
	CONSTRAINT "channel_pairings_pkey" PRIMARY KEY("owner_id","channel_kind"),
	CONSTRAINT "channel_pairings_id_key" UNIQUE("id"),
	CONSTRAINT "channel_pairings_channel_kind_check" CHECK ((channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text])))
);
--> statement-breakpoint
CREATE TABLE "email_connection_folders" (
	"owner_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"folder_name" text NOT NULL,
	"display_name" text NOT NULL,
	"grant_revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "email_connection_folders_pkey" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "email_connection_folders_id_key" UNIQUE("id"),
	CONSTRAINT "email_connection_folders_check" CHECK (((status = 'revoked'::text) = (revoked_at IS NOT NULL))),
	CONSTRAINT "email_connection_folders_display_name_check" CHECK (((char_length(display_name) >= 1) AND (char_length(display_name) <= 255))),
	CONSTRAINT "email_connection_folders_folder_name_check" CHECK (((char_length(folder_name) >= 1) AND (char_length(folder_name) <= 255))),
	CONSTRAINT "email_connection_folders_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'revoked'::text])))
);
--> statement-breakpoint
CREATE TABLE "email_connections" (
	"owner_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"provider_kind" text DEFAULT 'imap' NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"email_address" text NOT NULL,
	"imap_host" text NOT NULL,
	"imap_port" integer NOT NULL,
	"tls_mode" text NOT NULL,
	"credential_ciphertext" text,
	"lookback_days" integer DEFAULT 7 NOT NULL,
	"max_messages_per_read" integer DEFAULT 20 NOT NULL,
	"status" text DEFAULT 'connected' NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"grant_revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"last_verified_at" timestamp with time zone,
	"last_error_code" text,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "email_connections_pkey" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "email_connections_id_key" UNIQUE("id"),
	CONSTRAINT "email_connections_check" CHECK (((status = 'revoked'::text) = (revoked_at IS NOT NULL))),
	CONSTRAINT "email_connections_check1" CHECK (((status = 'connected'::text) = ((credential_ciphertext IS NOT NULL) AND (octet_length(credential_ciphertext) > 0)))),
	CONSTRAINT "email_connections_email_address_check" CHECK (((char_length(email_address) >= 3) AND (char_length(email_address) <= 320))),
	CONSTRAINT "email_connections_imap_host_check" CHECK (((char_length(imap_host) >= 1) AND (char_length(imap_host) <= 255))),
	CONSTRAINT "email_connections_imap_port_check" CHECK (((imap_port >= 1) AND (imap_port <= 65535))),
	CONSTRAINT "email_connections_label_check" CHECK ((char_length(label) <= 120)),
	CONSTRAINT "email_connections_last_error_code_check" CHECK (((last_error_code IS NULL) OR (last_error_code = ANY (ARRAY['authentication'::text, 'timeout'::text, 'tls'::text, 'folder_unavailable'::text, 'connection'::text, 'blocked_address'::text, 'protocol'::text])))),
	CONSTRAINT "email_connections_lookback_days_check" CHECK (((lookback_days >= 1) AND (lookback_days <= 30))),
	CONSTRAINT "email_connections_max_messages_per_read_check" CHECK (((max_messages_per_read >= 1) AND (max_messages_per_read <= 20))),
	CONSTRAINT "email_connections_provider_kind_check" CHECK ((provider_kind = 'imap'::text)),
	CONSTRAINT "email_connections_status_check" CHECK ((status = ANY (ARRAY['connected'::text, 'revoked'::text]))),
	CONSTRAINT "email_connections_tls_mode_check" CHECK ((tls_mode = ANY (ARRAY['imaps'::text, 'starttls'::text])))
);
--> statement-breakpoint
CREATE TABLE "email_write_grants" (
	"owner_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"purpose" text DEFAULT 'email_send' NOT NULL,
	"sender_address" text NOT NULL,
	"smtp_host" text NOT NULL,
	"smtp_port" integer NOT NULL,
	"tls_mode" text NOT NULL,
	"credential_ciphertext" text,
	"status" text DEFAULT 'connected' NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"write_grant_revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"last_verified_at" timestamp with time zone,
	"last_error_code" text,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "email_write_grants_pkey" PRIMARY KEY("owner_id","connection_id","purpose"),
	CONSTRAINT "email_write_grants_check" CHECK (((status = 'revoked'::text) = (revoked_at IS NOT NULL))),
	CONSTRAINT "email_write_grants_check1" CHECK (((status = 'connected'::text) = ((credential_ciphertext IS NOT NULL) AND (octet_length(credential_ciphertext) > 0)))),
	CONSTRAINT "email_write_grants_check2" CHECK (((status = 'connected'::text) OR (credential_ciphertext IS NULL))),
	CONSTRAINT "email_write_grants_last_error_code_check" CHECK (((last_error_code IS NULL) OR (last_error_code = ANY (ARRAY['authentication'::text, 'timeout'::text, 'tls'::text, 'connection'::text, 'blocked_address'::text, 'protocol'::text])))),
	CONSTRAINT "email_write_grants_purpose_check" CHECK ((purpose = 'email_send'::text)),
	CONSTRAINT "email_write_grants_sender_address_check" CHECK (((char_length(sender_address) >= 3) AND (char_length(sender_address) <= 320))),
	CONSTRAINT "email_write_grants_smtp_host_check" CHECK (((char_length(smtp_host) >= 1) AND (char_length(smtp_host) <= 255))),
	CONSTRAINT "email_write_grants_smtp_port_check" CHECK (((smtp_port >= 1) AND (smtp_port <= 65535))),
	CONSTRAINT "email_write_grants_status_check" CHECK ((status = ANY (ARRAY['connected'::text, 'revoked'::text]))),
	CONSTRAINT "email_write_grants_tls_mode_check" CHECK ((tls_mode = ANY (ARRAY['smtps'::text, 'starttls'::text])))
);
--> statement-breakpoint
CREATE TABLE "feishu_bot_connections" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"session_id" uuid,
	"attempt_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"app_id" text,
	"bot_name" text,
	"secret_ciphertext" text,
	CONSTRAINT "feishu_bot_connections_app_id_key" UNIQUE("app_id"),
	CONSTRAINT "feishu_bot_connections_check" CHECK ((((app_id IS NULL) AND (bot_name IS NULL) AND (session_id IS NOT NULL)) OR ((app_id IS NOT NULL) AND (bot_name IS NOT NULL) AND (session_id IS NULL))))
);
--> statement-breakpoint
CREATE TABLE "feishu_docx_connections" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"app_id" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"phase" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token_expires_at" timestamp with time zone,
	"state_digest" text,
	"secret_box" text,
	"open_id" text,
	"tenant_key" text,
	"display_name" text,
	CONSTRAINT "feishu_docx_connections_id_key" UNIQUE("id"),
	CONSTRAINT "feishu_docx_connections_phase_check" CHECK ((phase = ANY (ARRAY['authorizing'::text, 'exchanging'::text, 'pending'::text, 'active'::text])))
);
--> statement-breakpoint
CREATE TABLE "feishu_pending_disclosures" (
	"run_id" uuid NOT NULL,
	"event_seq" bigint NOT NULL,
	"is_terminal" boolean NOT NULL,
	"source_kind" text NOT NULL,
	CONSTRAINT "feishu_pending_disclosures_pkey" PRIMARY KEY("run_id","event_seq")
);
--> statement-breakpoint
CREATE TABLE "mcp_server_tool_snapshots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"catalog_revision" integer NOT NULL,
	"grant_revision" integer NOT NULL,
	"tools_json" jsonb NOT NULL,
	"catalog_sha256" text NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_server_tool_snapshots_owner_id_server_id_catalog_revisi_key" UNIQUE("owner_id","server_id","catalog_revision"),
	CONSTRAINT "mcp_server_tool_snapshots_catalog_revision_check" CHECK ((catalog_revision >= 1)),
	CONSTRAINT "mcp_server_tool_snapshots_catalog_sha256_check" CHECK ((catalog_sha256 ~ '^[a-f0-9]{64}$'::text)),
	CONSTRAINT "mcp_server_tool_snapshots_grant_revision_check" CHECK ((grant_revision >= 1)),
	CONSTRAINT "mcp_server_tool_snapshots_tools_json_check" CHECK ((jsonb_typeof(tools_json) = 'array'::text))
);
--> statement-breakpoint
CREATE TABLE "mcp_servers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"endpoint_url" text NOT NULL,
	"auth_kind" text NOT NULL,
	"auth_header_name" text,
	"credential_ciphertext" text,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"grant_revision" integer DEFAULT 1 NOT NULL,
	"latest_catalog_revision" integer DEFAULT 0 NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_sync_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "mcp_servers_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "mcp_servers_owner_id_slug_key" UNIQUE("owner_id","slug"),
	CONSTRAINT "mcp_servers_auth_kind_check" CHECK ((auth_kind = ANY (ARRAY['none'::text, 'bearer'::text, 'header'::text]))),
	CONSTRAINT "mcp_servers_check" CHECK ((((auth_kind = 'none'::text) AND (auth_header_name IS NULL)) OR ((auth_kind = 'bearer'::text) AND (auth_header_name = 'authorization'::text)) OR ((auth_kind = 'header'::text) AND (auth_header_name IS NOT NULL) AND ((char_length(auth_header_name) >= 1) AND (char_length(auth_header_name) <= 128))))),
	CONSTRAINT "mcp_servers_check1" CHECK ((((auth_kind = 'none'::text) AND (credential_ciphertext IS NULL)) OR ((auth_kind <> 'none'::text) AND ((status = 'deleted'::text) OR ((credential_ciphertext IS NOT NULL) AND (octet_length(credential_ciphertext) > 0)))))),
	CONSTRAINT "mcp_servers_check2" CHECK ((((status = 'deleted'::text) AND (deleted_at IS NOT NULL) AND (credential_ciphertext IS NULL)) OR ((status <> 'deleted'::text) AND (deleted_at IS NULL)))),
	CONSTRAINT "mcp_servers_display_name_check" CHECK (((char_length(display_name) >= 1) AND (char_length(display_name) <= 120))),
	CONSTRAINT "mcp_servers_endpoint_url_check" CHECK (((char_length(endpoint_url) >= 8) AND (char_length(endpoint_url) <= 2048))),
	CONSTRAINT "mcp_servers_grant_revision_check" CHECK ((grant_revision >= 1)),
	CONSTRAINT "mcp_servers_last_sync_error_code_check" CHECK (((last_sync_error_code IS NULL) OR ((char_length(last_sync_error_code) >= 1) AND (char_length(last_sync_error_code) <= 64)))),
	CONSTRAINT "mcp_servers_latest_catalog_revision_check" CHECK ((latest_catalog_revision >= 0)),
	CONSTRAINT "mcp_servers_revision_check" CHECK ((revision >= 1)),
	CONSTRAINT "mcp_servers_slug_check" CHECK (((slug ~ '^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$'::text) AND (POSITION(('__'::text) IN (slug)) = 0))),
	CONSTRAINT "mcp_servers_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'disabled'::text, 'deleted'::text])))
);
--> statement-breakpoint
CREATE TABLE "news_deliveries" (
	"edition_id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"permitted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "news_deliveries_status_check" CHECK ((status = ANY (ARRAY['sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text])))
);
--> statement-breakpoint
CREATE TABLE "news_editions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"binding_id" uuid NOT NULL,
	"local_date" date NOT NULL,
	"timezone_id" text NOT NULL,
	"cutoff_at" timestamp with time zone NOT NULL,
	"topics" text[] NOT NULL,
	"region" text,
	"claim_id" uuid NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"coverage" text,
	"items" jsonb,
	CONSTRAINT "news_editions_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "news_editions_owner_id_local_date_key" UNIQUE("owner_id","local_date"),
	CONSTRAINT "news_editions_check" CHECK (((coverage IS NULL) = (items IS NULL))),
	CONSTRAINT "news_editions_coverage_check" CHECK ((coverage = ANY (ARRAY['complete'::text, 'partial'::text, 'failed'::text])))
);
--> statement-breakpoint
CREATE TABLE "news_subscriptions" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"binding_id" uuid,
	"topics" text[] NOT NULL,
	"region" text,
	"enabled" boolean NOT NULL,
	"enabled_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	CONSTRAINT "news_subscriptions_check" CHECK (((NOT enabled) OR (binding_id IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "news_wechat_bindings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"platform_user_id" text NOT NULL,
	"credential_ciphertext" text,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "news_wechat_bindings_owner_id_id_key" UNIQUE("owner_id","id")
);
--> statement-breakpoint
CREATE TABLE "news_wechat_pairings" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"secret_ciphertext" text,
	"expires_at" timestamp with time zone NOT NULL,
	"poll_lease_id" uuid,
	"poll_lease_expires_at" timestamp with time zone,
	CONSTRAINT "news_wechat_pairings_id_key" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "office_learning_device_attempts" (
	"owner_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"attempt_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"grant_revision" uuid NOT NULL,
	"device_ciphertext" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"next_poll_at" timestamp with time zone NOT NULL,
	"interval_seconds" integer NOT NULL,
	CONSTRAINT "office_learning_device_attempts_pkey" PRIMARY KEY("owner_id","purpose"),
	CONSTRAINT "office_learning_device_attempts_attempt_id_key" UNIQUE("attempt_id"),
	CONSTRAINT "office_learning_device_attempts_interval_seconds_check" CHECK ((interval_seconds > 0))
);
--> statement-breakpoint
CREATE TABLE "office_learning_evidence" (
	"root_id" uuid NOT NULL,
	"remote_id" text NOT NULL,
	"source_id" text NOT NULL,
	"seen_scan" uuid NOT NULL,
	"grant_revision" uuid NOT NULL,
	"permission_version" uuid DEFAULT gen_random_uuid() NOT NULL,
	"path" text[] NOT NULL,
	"format" text NOT NULL,
	"status" text NOT NULL,
	"version" text,
	"title" text NOT NULL,
	"url" text,
	"modified_at" timestamp with time zone,
	"observed_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"paragraphs" jsonb,
	"event" jsonb,
	CONSTRAINT "office_learning_evidence_pkey" PRIMARY KEY("root_id","remote_id"),
	CONSTRAINT "office_learning_evidence_check" CHECK (((status = 'read'::text) = ((version IS NOT NULL) AND (paragraphs IS NOT NULL)))),
	CONSTRAINT "office_learning_evidence_status_check" CHECK ((status = ANY (ARRAY['read'::text, 'unsupported'::text, 'permission_denied'::text, 'temporary_failure'::text, 'too_large'::text])))
);
--> statement-breakpoint
CREATE TABLE "office_learning_grants" (
	"owner_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"source_stamp" uuid DEFAULT gen_random_uuid() NOT NULL,
	"app_id" text,
	"open_id" text,
	"display_name" text,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"access_ciphertext" text,
	"refresh_ciphertext" text,
	"access_expires_at" timestamp with time zone,
	"refresh_expires_at" timestamp with time zone,
	"status" text DEFAULT 'disconnected' NOT NULL,
	"authorization_revision" uuid,
	"authorization_app_id" text,
	CONSTRAINT "office_learning_grants_pkey" PRIMARY KEY("owner_id","purpose"),
	CONSTRAINT "office_learning_grants_check" CHECK (((status <> 'connected'::text) OR ((app_id IS NOT NULL) AND (open_id IS NOT NULL) AND (access_ciphertext IS NOT NULL) AND (refresh_ciphertext IS NOT NULL) AND (access_expires_at IS NOT NULL) AND (refresh_expires_at IS NOT NULL)))),
	CONSTRAINT "office_learning_grants_purpose_check" CHECK ((purpose = ANY (ARRAY['documents'::text, 'calendar'::text]))),
	CONSTRAINT "office_learning_grants_status_check" CHECK ((status = ANY (ARRAY['disconnected'::text, 'connected'::text, 'reconnect'::text, 'permission_denied'::text])))
);
--> statement-breakpoint
CREATE TABLE "office_learning_oauth" (
	"consumed" boolean DEFAULT false NOT NULL,
	"owner_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"session_id" uuid NOT NULL,
	"grant_revision" uuid NOT NULL,
	"state_hash" text NOT NULL,
	"verifier" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "office_learning_oauth_pkey" PRIMARY KEY("owner_id","purpose"),
	CONSTRAINT "office_learning_oauth_state_hash_key" UNIQUE("state_hash")
);
--> statement-breakpoint
CREATE TABLE "office_learning_roots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"kind" text NOT NULL,
	"remote_id" text NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"due_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"checked_at" timestamp with time zone,
	"lease_id" uuid,
	"lease_until" timestamp with time zone,
	"scan_id" uuid,
	"scan_cursor" jsonb,
	CONSTRAINT "office_learning_roots_owner_id_kind_remote_id_key" UNIQUE("owner_id","kind","remote_id"),
	CONSTRAINT "office_learning_roots_check" CHECK (((kind = 'calendar'::text) = (purpose = 'calendar'::text))),
	CONSTRAINT "office_learning_roots_kind_check" CHECK ((kind = ANY (ARRAY['wiki'::text, 'drive'::text, 'calendar'::text]))),
	CONSTRAINT "office_learning_roots_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'scanning'::text, 'ready'::text, 'partial'::text, 'permission_denied'::text, 'temporary_failure'::text])))
);
--> statement-breakpoint
CREATE TABLE "office_write_device_attempts" (
	"owner_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"attempt_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"grant_revision" uuid NOT NULL,
	"device_ciphertext" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"next_poll_at" timestamp with time zone NOT NULL,
	"interval_seconds" integer NOT NULL,
	CONSTRAINT "office_write_device_attempts_pkey" PRIMARY KEY("owner_id","purpose"),
	CONSTRAINT "office_write_device_attempts_attempt_id_key" UNIQUE("attempt_id"),
	CONSTRAINT "office_write_device_attempts_interval_seconds_check" CHECK ((interval_seconds > 0)),
	CONSTRAINT "office_write_device_attempts_purpose_check" CHECK ((purpose = ANY (ARRAY['calendar_write'::text, 'document_write'::text])))
);
--> statement-breakpoint
CREATE TABLE "office_write_grants" (
	"owner_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"connection_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"grant_revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"authorization_revision" uuid,
	"authorization_app_id" text,
	"app_id" text,
	"open_id" text,
	"display_name" text,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"access_ciphertext" text,
	"refresh_ciphertext" text,
	"access_expires_at" timestamp with time zone,
	"refresh_expires_at" timestamp with time zone,
	"status" text DEFAULT 'disconnected' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "office_write_grants_pkey" PRIMARY KEY("owner_id","purpose"),
	CONSTRAINT "office_write_grants_owner_id_connection_id_key" UNIQUE("owner_id","connection_id"),
	CONSTRAINT "office_write_grants_check" CHECK (((status <> 'connected'::text) OR ((app_id IS NOT NULL) AND (open_id IS NOT NULL) AND (access_ciphertext IS NOT NULL) AND (refresh_ciphertext IS NOT NULL) AND (access_expires_at IS NOT NULL) AND (refresh_expires_at IS NOT NULL)))),
	CONSTRAINT "office_write_grants_check1" CHECK (((status = 'connected'::text) OR ((access_ciphertext IS NULL) AND (refresh_ciphertext IS NULL)))),
	CONSTRAINT "office_write_grants_purpose_check" CHECK ((purpose = ANY (ARRAY['calendar_write'::text, 'document_write'::text]))),
	CONSTRAINT "office_write_grants_status_check" CHECK ((status = ANY (ARRAY['disconnected'::text, 'connected'::text, 'reconnect'::text, 'permission_denied'::text])))
);
--> statement-breakpoint
CREATE TABLE "office_write_oauth" (
	"owner_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"session_id" uuid NOT NULL,
	"grant_revision" uuid NOT NULL,
	"state_hash" text NOT NULL,
	"verifier" text NOT NULL,
	"consumed" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "office_write_oauth_pkey" PRIMARY KEY("owner_id","purpose"),
	CONSTRAINT "office_write_oauth_state_hash_key" UNIQUE("state_hash"),
	CONSTRAINT "office_write_oauth_purpose_check" CHECK ((purpose = ANY (ARRAY['calendar_write'::text, 'document_write'::text])))
);
--> statement-breakpoint
CREATE TABLE "personal_skill_requests" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"skill_id" uuid NOT NULL,
	CONSTRAINT "personal_skill_requests_pkey" PRIMARY KEY("owner_id","idempotency_key"),
	CONSTRAINT "personal_skill_requests_idempotency_key_check" CHECK (((length(idempotency_key) >= 1) AND (length(idempotency_key) <= 200)))
);
--> statement-breakpoint
CREATE TABLE "personal_skill_revisions" (
	"skill_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"body" text NOT NULL,
	"allowed_tools" text[],
	CONSTRAINT "personal_skill_revisions_pkey" PRIMARY KEY("skill_id","revision"),
	CONSTRAINT "personal_skill_revisions_body_check" CHECK (((octet_length(body) >= 1) AND (octet_length(body) <= 16384))),
	CONSTRAINT "personal_skill_revisions_revision_check" CHECK ((revision > 0))
);
--> statement-breakpoint
CREATE TABLE "personal_skills" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"current_revision" integer DEFAULT 1 NOT NULL,
	"disabled_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "personal_skills_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "personal_skills_current_revision_check" CHECK ((current_revision > 0)),
	CONSTRAINT "personal_skills_deleted_requires_disabled" CHECK (((deleted_at IS NULL) OR (disabled_at IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "tencent_docs_connections" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid NOT NULL,
	"token_ciphertext" text NOT NULL,
	"space_id" text,
	"space_title" text,
	CONSTRAINT "tencent_docs_connections_space_binding_check" CHECK ((((token_ciphertext = ''::text) AND (space_id IS NULL) AND (space_title IS NULL)) OR ((token_ciphertext <> ''::text) AND (space_id IS NOT NULL) AND (space_title IS NOT NULL))))
);
--> statement-breakpoint
CREATE TABLE "account_memory_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"topic_key" text NOT NULL,
	"current_revision" integer DEFAULT 1 NOT NULL,
	"forgotten" boolean DEFAULT false NOT NULL,
	CONSTRAINT "account_memory_items_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "account_memory_items_owner_id_topic_key_key" UNIQUE("owner_id","topic_key")
);
--> statement-breakpoint
CREATE TABLE "account_memory_learning_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"epoch" uuid NOT NULL,
	"source_key" text NOT NULL,
	"source" jsonb NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"paragraph_offset" integer DEFAULT 0 NOT NULL,
	"text_offset" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_memory_learning_jobs_owner_id_source_key_key" UNIQUE("owner_id","source_key"),
	CONSTRAINT "account_memory_learning_jobs_attempts_check" CHECK ((attempts >= 0)),
	CONSTRAINT "account_memory_learning_jobs_paragraph_offset_check" CHECK ((paragraph_offset >= 0)),
	CONSTRAINT "account_memory_learning_jobs_state_check" CHECK ((state = ANY (ARRAY['pending'::text, 'done'::text]))),
	CONSTRAINT "account_memory_learning_jobs_text_offset_check" CHECK ((text_offset >= 0))
);
--> statement-breakpoint
CREATE TABLE "account_memory_manual_requests" (
	"owner_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"payload_hash" text NOT NULL,
	CONSTRAINT "account_memory_manual_requests_pkey" PRIMARY KEY("owner_id","request_id")
);
--> statement-breakpoint
CREATE TABLE "account_memory_revisions" (
	"owner_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"category" text NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"scope" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disclosure_scope" text DEFAULT 'private_readonly' NOT NULL,
	"trigger_hints" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "account_memory_revisions_pkey" PRIMARY KEY("owner_id","item_id","revision"),
	CONSTRAINT "account_memory_revisions_category_check" CHECK ((category = ANY (ARRAY['project'::text, 'person'::text, 'goal'::text, 'preference'::text, 'responsibility'::text]))),
	CONSTRAINT "account_memory_revisions_disclosure_evidence_check" CHECK (((disclosure_scope = 'private_readonly'::text) OR (NOT (evidence @> '[{"kind": "office"}]'::jsonb)))),
	CONSTRAINT "account_memory_revisions_disclosure_scope_check" CHECK ((disclosure_scope = ANY (ARRAY['private_readonly'::text, 'work_preference'::text]))),
	CONSTRAINT "account_memory_revisions_evidence_check" CHECK ((jsonb_typeof(evidence) = 'array'::text)),
	CONSTRAINT "account_memory_revisions_trigger_hints_check" CHECK (((cardinality(trigger_hints) <= 8) AND (array_position(trigger_hints, NULL::text) IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "account_memory_run_context" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"refs" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "account_memory_settings" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"chat_epoch" uuid,
	"office_epoch" uuid,
	"binding" jsonb,
	"binding_epoch" uuid,
	"office_stamp" text,
	"office_due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"auto_managed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "account_memory_settings_check" CHECK ((((chat_epoch IS NULL) AND (office_epoch IS NULL)) OR (binding IS NOT NULL))),
	CONSTRAINT "account_memory_settings_check1" CHECK (((binding IS NULL) = (binding_epoch IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "account_memory_suppressed_sources" (
	"owner_id" uuid NOT NULL,
	"source_key" text NOT NULL,
	CONSTRAINT "account_memory_suppressed_sources_pkey" PRIMARY KEY("owner_id","source_key")
);
--> statement-breakpoint
CREATE TABLE "r3_context_freezes" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"input_message_id" uuid,
	"context" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "r3_context_freezes_context_check" CHECK ((octet_length((context)::text) <= 1048576)),
	CONSTRAINT "r3_context_freezes_input_kind_check" CHECK (COALESCE((((input_message_id IS NULL) AND ((context -> 'input'::text) = '{"type": "compact_control"}'::jsonb)) OR ((input_message_id IS NOT NULL) AND (((context -> 'input'::text) ->> 'type'::text) = 'user'::text) AND (((context -> 'input'::text) ->> 'message_id'::text) = (input_message_id)::text))), false))
);
--> statement-breakpoint
CREATE TABLE "r3_memories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"current_revision" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "r3_memories_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "r3_memories_current_revision_check" CHECK ((current_revision > 0)),
	CONSTRAINT "r3_memories_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'stopped'::text])))
);
--> statement-breakpoint
CREATE TABLE "r3_memory_recall_receipts" (
	"invocation_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"revisions" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "r3_memory_recall_receipts_revisions_check" CHECK (((jsonb_typeof(revisions) = 'array'::text) AND (jsonb_array_length(revisions) <= 100)))
);
--> statement-breakpoint
CREATE TABLE "r3_memory_requests" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"memory_id" uuid NOT NULL,
	CONSTRAINT "r3_memory_requests_pkey" PRIMARY KEY("owner_id","idempotency_key"),
	CONSTRAINT "r3_memory_requests_idempotency_key_check" CHECK (((length(idempotency_key) >= 1) AND (length(idempotency_key) <= 200)))
);
--> statement-breakpoint
CREATE TABLE "r3_memory_revisions" (
	"owner_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"conversation_id" uuid,
	"message_ids" uuid[] NOT NULL,
	"content" text NOT NULL,
	"source_kind" text NOT NULL,
	"summary_id" uuid,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"category" text,
	"trigger_hints" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "r3_memory_revisions_pkey" PRIMARY KEY("owner_id","memory_id","revision"),
	CONSTRAINT "r3_memory_revisions_category_check" CHECK ((category = ANY (ARRAY['project'::text, 'preference'::text, 'goal'::text]))),
	CONSTRAINT "r3_memory_revisions_check" CHECK (((source_kind = 'compact'::text) = (summary_id IS NOT NULL))),
	CONSTRAINT "r3_memory_revisions_content_check" CHECK (((length(btrim(content)) >= 1) AND (length(btrim(content)) <= 12000))),
	CONSTRAINT "r3_memory_revisions_message_ids_check" CHECK ((((cardinality(message_ids) = 0) = (source_kind = 'manual'::text)) AND (array_position(message_ids, NULL::uuid) IS NULL))),
	CONSTRAINT "r3_memory_revisions_provenance_check" CHECK ((((source_kind = 'manual'::text) = (conversation_id IS NULL)) AND ((source_kind = 'manual'::text) = (category IS NOT NULL)) AND ((source_kind <> 'manual'::text) OR (expires_at IS NULL)))),
	CONSTRAINT "r3_memory_revisions_revision_check" CHECK ((revision > 0)),
	CONSTRAINT "r3_memory_revisions_source_kind_check" CHECK ((source_kind = ANY (ARRAY['explicit'::text, 'compact'::text, 'manual'::text]))),
	CONSTRAINT "r3_memory_revisions_trigger_hints_check" CHECK (((cardinality(trigger_hints) <= 8) AND (array_position(trigger_hints, NULL::text) IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "r3_memory_vectors" (
	"owner_id" uuid NOT NULL,
	"memory_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"binding_sha256" text NOT NULL,
	"embedding" real[] NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "r3_memory_vectors_pkey" PRIMARY KEY("owner_id","memory_id","revision","binding_sha256"),
	CONSTRAINT "r3_memory_vectors_binding_sha256_check" CHECK ((binding_sha256 ~ '^[a-f0-9]{64}$'::text)),
	CONSTRAINT "r3_memory_vectors_embedding_check" CHECK (((cardinality(embedding) = 512) AND (array_position(embedding, NULL::real) IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "approval_revision_requests" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"target_approval_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"anchor_received_at_utc" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"successor_approval_id" uuid,
	CONSTRAINT "approval_revision_requests_pkey" PRIMARY KEY("owner_id","idempotency_key"),
	CONSTRAINT "approval_revision_requests_successor_approval_id_key" UNIQUE("successor_approval_id"),
	CONSTRAINT "approval_revision_requests_check" CHECK (((successor_approval_id IS NULL) OR (successor_approval_id <> target_approval_id))),
	CONSTRAINT "approval_revision_requests_request_hash_check" CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text))
);
--> statement-breakpoint
CREATE TABLE "approvals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid,
	"original_text" text,
	"fire_at_utc" timestamp with time zone NOT NULL,
	"wall_time" text NOT NULL,
	"timezone_id" text NOT NULL,
	"fold" smallint DEFAULT 0 NOT NULL,
	"resolved_utc_offset_seconds" integer NOT NULL,
	"tzdb_version" text,
	"occurrence" text DEFAULT 'single' NOT NULL,
	"presentation_hash" text NOT NULL,
	"presentation_version" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_task_id" uuid,
	"supersedes_approval_id" uuid,
	"kind" text DEFAULT 'create_task' NOT NULL,
	"target_task_id" uuid,
	"expected_state_version" integer,
	"decided_at" timestamp with time zone,
	CONSTRAINT "approvals_consumed_task_id_uniq" UNIQUE("consumed_task_id"),
	CONSTRAINT "approvals_cancel_target_check" CHECK ((((kind = 'create_task'::text) AND (target_task_id IS NULL) AND (expected_state_version IS NULL)) OR ((kind = 'cancel_task'::text) AND (target_task_id IS NOT NULL) AND (expected_state_version IS NOT NULL)))),
	CONSTRAINT "approvals_fold_check" CHECK ((fold = ANY (ARRAY[0, 1]))),
	CONSTRAINT "approvals_kind_check" CHECK ((kind = ANY (ARRAY['create_task'::text, 'cancel_task'::text]))),
	CONSTRAINT "approvals_occurrence_check" CHECK ((occurrence = 'single'::text)),
	CONSTRAINT "approvals_state_check" CHECK ((state = ANY (ARRAY['pending'::text, 'consumed'::text, 'rejected'::text, 'expired'::text, 'superseded'::text]))),
	CONSTRAINT "approvals_tzdb_version_check" CHECK (((tzdb_version IS NOT NULL) OR ((kind = 'cancel_task'::text) AND (timezone_id = 'UTC'::text) AND (fold = 0) AND (resolved_utc_offset_seconds = 0))))
);
--> statement-breakpoint
CREATE TABLE "document_approval_decisions" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"target_approval_id" uuid NOT NULL,
	"action" text NOT NULL,
	"request_hash" text NOT NULL,
	"decision" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "document_approval_decisions_pkey" PRIMARY KEY("owner_id","idempotency_key"),
	CONSTRAINT "document_approval_decisions_action_check" CHECK ((action = ANY (ARRAY['confirm'::text, 'reject'::text]))),
	CONSTRAINT "document_approval_decisions_check" CHECK ((((action = 'confirm'::text) AND (decision = 'approved'::text)) OR ((action = 'reject'::text) AND (decision = 'rejected'::text)))),
	CONSTRAINT "document_approval_decisions_decision_check" CHECK ((decision = ANY (ARRAY['approved'::text, 'rejected'::text]))),
	CONSTRAINT "document_approval_decisions_request_hash_check" CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text))
);
--> statement-breakpoint
CREATE TABLE "document_approvals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"workspace_id" text NOT NULL,
	"workspace_grant" jsonb NOT NULL,
	"relative_path" text NOT NULL,
	"base_read_invocation_id" uuid NOT NULL,
	"base_version" text NOT NULL,
	"exact_new_content" text NOT NULL,
	"new_version" text NOT NULL,
	"presentation_version" text NOT NULL,
	"presentation_hash" text NOT NULL,
	"preview" jsonb NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"apply_invocation_id" uuid,
	"replaces_approval_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "document_approvals_apply_invocation_id_key" UNIQUE("apply_invocation_id"),
	CONSTRAINT "document_approvals_replaces_approval_id_key" UNIQUE("replaces_approval_id"),
	CONSTRAINT "document_approvals_base_version_check" CHECK ((base_version ~ '^[0-9a-f]{64}$'::text)),
	CONSTRAINT "document_approvals_check" CHECK (((apply_invocation_id IS NULL) OR (state = 'approved'::text))),
	CONSTRAINT "document_approvals_check1" CHECK (((replaces_approval_id IS NULL) OR (replaces_approval_id <> id))),
	CONSTRAINT "document_approvals_check2" CHECK ((base_version <> new_version)),
	CONSTRAINT "document_approvals_new_version_check" CHECK ((new_version ~ '^[0-9a-f]{64}$'::text)),
	CONSTRAINT "document_approvals_presentation_hash_check" CHECK ((presentation_hash ~ '^[0-9a-f]{64}$'::text)),
	CONSTRAINT "document_approvals_presentation_version_check" CHECK ((presentation_version = 'document_replace.v1'::text)),
	CONSTRAINT "document_approvals_preview_check" CHECK ((jsonb_typeof(preview) = 'object'::text)),
	CONSTRAINT "document_approvals_relative_path_check" CHECK ((length(relative_path) > 0)),
	CONSTRAINT "document_approvals_state_check" CHECK ((state = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text]))),
	CONSTRAINT "document_approvals_workspace_grant_check" CHECK ((jsonb_typeof(workspace_grant) = 'object'::text)),
	CONSTRAINT "document_approvals_workspace_id_check" CHECK ((length(workspace_id) > 0))
);
--> statement-breakpoint
CREATE TABLE "external_action_approvals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"source_invocation_id" uuid,
	"standing_run_id" uuid,
	"source_action_ordinal" integer,
	"delegation_id" text NOT NULL,
	"source_evidence" jsonb NOT NULL,
	"correlation_basis" jsonb NOT NULL,
	"action_correlation_key" text NOT NULL,
	"target_connection_id" uuid NOT NULL,
	"target_purpose" text NOT NULL,
	"target_grant_revision" uuid NOT NULL,
	"action_kind" text NOT NULL,
	"frozen_action" jsonb NOT NULL,
	"presentation_version" text NOT NULL,
	"presentation_hash" text NOT NULL,
	"seen_content" text NOT NULL,
	"replaces_approval_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"effect_state" text DEFAULT 'not_started' NOT NULL,
	"permit_id" uuid,
	"permitted_at" timestamp with time zone,
	"executor_instance_id" uuid,
	"executor_process_identity" jsonb,
	"dispatch_ended_at" timestamp with time zone,
	"dispatch_end_reason" text,
	"dispatch_end_evidence" jsonb,
	"upstream_receipt_id" text,
	"upstream_receipt" jsonb,
	"effect_updated_at" timestamp with time zone,
	"blocked_by_approval_id" uuid,
	"blocked_reason" text,
	CONSTRAINT "external_action_approvals_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "external_action_approvals_permit_id_key" UNIQUE("permit_id"),
	CONSTRAINT "external_action_approvals_action_correlation_key_check" CHECK ((action_correlation_key ~ '^[0-9a-f]{64}$'::text)),
	CONSTRAINT "external_action_approvals_correlation_basis_check" CHECK ((jsonb_typeof(correlation_basis) = 'object'::text)),
	CONSTRAINT "external_action_approvals_effect_state_check" CHECK ((effect_state = ANY (ARRAY['not_started'::text, 'dispatching'::text, 'executed'::text, 'failed'::text, 'unknown'::text]))),
	CONSTRAINT "external_action_approvals_frozen_action_check" CHECK ((jsonb_typeof(frozen_action) = 'object'::text)),
	CONSTRAINT "external_action_approvals_presentation_hash_check" CHECK ((presentation_hash ~ '^[0-9a-f]{64}$'::text)),
	CONSTRAINT "external_action_approvals_source_evidence_check" CHECK ((jsonb_typeof(source_evidence) = 'object'::text)),
	CONSTRAINT "external_action_approvals_source_kind_check" CHECK ((source_kind = ANY (ARRAY['conversation'::text, 'standing'::text]))),
	CONSTRAINT "external_action_approvals_state_check" CHECK ((state = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'expired'::text, 'superseded'::text]))),
	CONSTRAINT "external_action_block_check" CHECK (((num_nonnulls(blocked_by_approval_id, blocked_reason) = 0) OR ((num_nonnulls(blocked_by_approval_id, blocked_reason) = 2) AND (blocked_by_approval_id <> id) AND (length(blocked_reason) > 0) AND (effect_state = 'not_started'::text)))),
	CONSTRAINT "external_action_dispatch_end_check" CHECK (((num_nonnulls(dispatch_ended_at, dispatch_end_reason, dispatch_end_evidence) = 0) OR ((num_nonnulls(dispatch_ended_at, dispatch_end_reason, dispatch_end_evidence) = 3) AND (permit_id IS NOT NULL) AND (dispatch_ended_at >= permitted_at) AND (dispatch_end_reason = ANY (ARRAY['transport_drained'::text, 'never_started'::text, 'process_exit_verified'::text])) AND (jsonb_typeof(dispatch_end_evidence) = 'object'::text)))),
	CONSTRAINT "external_action_expiry_check" CHECK ((expires_at > created_at)),
	CONSTRAINT "external_action_permit_check" CHECK ((((effect_state = 'not_started'::text) AND (num_nonnulls(permit_id, permitted_at, executor_instance_id, executor_process_identity) = 0)) OR ((effect_state <> 'not_started'::text) AND (state = 'approved'::text) AND (num_nonnulls(permit_id, permitted_at, executor_instance_id, executor_process_identity) = 4) AND (jsonb_typeof(executor_process_identity) = 'object'::text) AND (permitted_at >= created_at) AND (permitted_at < expires_at) AND (effect_updated_at IS NOT NULL)))),
	CONSTRAINT "external_action_receipt_check" CHECK ((((effect_state = 'executed'::text) AND (upstream_receipt_id IS NOT NULL) AND (length(upstream_receipt_id) > 0) AND (upstream_receipt IS NOT NULL) AND (jsonb_typeof(upstream_receipt) = 'object'::text)) OR ((effect_state <> 'executed'::text) AND (upstream_receipt_id IS NULL) AND (upstream_receipt IS NULL)))),
	CONSTRAINT "external_action_replaces_check" CHECK (((replaces_approval_id IS NULL) OR (replaces_approval_id <> id))),
	CONSTRAINT "external_action_source_check" CHECK ((((source_kind = 'conversation'::text) AND (source_invocation_id IS NOT NULL) AND (standing_run_id IS NULL) AND (source_action_ordinal IS NULL)) OR ((source_kind = 'standing'::text) AND (source_invocation_id IS NULL) AND (standing_run_id IS NOT NULL) AND (source_action_ordinal IS NOT NULL) AND (source_action_ordinal >= 0)))),
	CONSTRAINT "external_action_target_check" CHECK ((((((action_kind = 'email_send'::text) AND (target_purpose = 'email_send'::text)) OR ((action_kind = 'feishu_calendar_upsert'::text) AND (target_purpose = 'calendar_write'::text))) OR ((action_kind = 'feishu_doc_write'::text) AND (target_purpose = 'document_write'::text))) AND (((frozen_action ->> 'kind'::text) = action_kind) IS TRUE)))
);
--> statement-breakpoint
CREATE TABLE "external_action_decisions" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"target_approval_id" uuid NOT NULL,
	"action" text NOT NULL,
	"request_hash" text NOT NULL,
	"successor_approval_id" uuid,
	"reconciliation_basis" jsonb,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "external_action_decisions_pkey" PRIMARY KEY("owner_id","idempotency_key"),
	CONSTRAINT "external_action_decision_fields_check" CHECK ((((action = ANY (ARRAY['confirm'::text, 'reject'::text])) AND (successor_approval_id IS NULL) AND (reconciliation_basis IS NULL)) OR ((action = 'revise'::text) AND (successor_approval_id IS NOT NULL) AND (successor_approval_id <> target_approval_id) AND (reconciliation_basis IS NULL)) OR (((action = 'resolve_not_effective'::text) AND (successor_approval_id IS NULL) AND (reconciliation_basis IS NOT NULL) AND (jsonb_typeof(reconciliation_basis) = 'object'::text) AND (jsonb_typeof((reconciliation_basis -> 'permit_id'::text)) = 'string'::text) AND (jsonb_typeof((reconciliation_basis -> 'action_correlation_key'::text)) = 'string'::text) AND (jsonb_typeof((reconciliation_basis -> 'basis'::text)) = 'string'::text) AND (length((reconciliation_basis ->> 'basis'::text)) > 0) AND ((reconciliation_basis - ARRAY['permit_id'::text, 'action_correlation_key'::text, 'basis'::text]) = '{}'::jsonb)) IS TRUE))),
	CONSTRAINT "external_action_decisions_action_check" CHECK ((action = ANY (ARRAY['confirm'::text, 'reject'::text, 'revise'::text, 'resolve_not_effective'::text]))),
	CONSTRAINT "external_action_decisions_request_hash_check" CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text))
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"channel" text DEFAULT 'inapp' NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"fire_at_utc" timestamp with time zone,
	"expected_state_version" integer,
	CONSTRAINT "notifications_idempotency_key_uniq" UNIQUE("idempotency_key"),
	CONSTRAINT "notifications_channel_check" CHECK ((channel = 'inapp'::text)),
	CONSTRAINT "notifications_receive_binding_complete" CHECK (((fire_at_utc IS NULL) = (expected_state_version IS NULL))),
	CONSTRAINT "notifications_receive_version_positive" CHECK ((expected_state_version > 0)),
	CONSTRAINT "notifications_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text])))
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"expected_state_version" integer NOT NULL,
	"command" jsonb NOT NULL,
	"idempotency_key" text NOT NULL,
	"attempt_no" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"ack_check_no" integer DEFAULT 0 NOT NULL,
	"provider_receipt_id" text,
	"last_error" text,
	CONSTRAINT "outbox_idempotency_key_uniq" UNIQUE("idempotency_key"),
	CONSTRAINT "outbox_ack_check_no_check" CHECK (((ack_check_no >= 0) AND (ack_check_no <= 3))),
	CONSTRAINT "outbox_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'dispatched'::text, 'acked_unknown'::text, 'superseded'::text, 'failed_deadline'::text])))
);
--> statement-breakpoint
CREATE TABLE "proactive_assessments" (
	"owner_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"consent_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "proactive_assessments_pkey" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "proactive_assessments_outcome_check" CHECK ((outcome = ANY (ARRAY['quiet'::text, 'revoked'::text, 'unverifiable'::text, 'failed'::text, 'skipped'::text])))
);
--> statement-breakpoint
CREATE TABLE "proactive_deliveries" (
	"owner_id" uuid NOT NULL,
	"matter_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"binding_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"settings_revision" integer NOT NULL,
	"retry_at" timestamp with time zone DEFAULT now() NOT NULL,
	"permitted_at" timestamp with time zone,
	"eligible_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp(),
	CONSTRAINT "proactive_deliveries_pkey" PRIMARY KEY("owner_id","matter_id","revision"),
	CONSTRAINT "proactive_deliveries_revision_check" CHECK ((revision > 0)),
	CONSTRAINT "proactive_deliveries_settings_revision_check" CHECK ((settings_revision > 0)),
	CONSTRAINT "proactive_deliveries_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text])))
);
--> statement-breakpoint
CREATE TABLE "proactive_drafts" (
	"owner_id" uuid NOT NULL,
	"matter_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"content" "bytea",
	"digest" "bytea" NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp(),
	"object_id" uuid,
	CONSTRAINT "proactive_drafts_pkey" PRIMARY KEY("owner_id","matter_id","revision"),
	CONSTRAINT "proactive_drafts_content_check" CHECK (((octet_length(content) >= 1) AND (octet_length(content) <= 65536))),
	CONSTRAINT "proactive_drafts_content_or_object_check" CHECK (((content IS NOT NULL) OR (object_id IS NOT NULL))),
	CONSTRAINT "proactive_drafts_digest_check" CHECK ((octet_length(digest) = 32)),
	CONSTRAINT "proactive_drafts_revision_check" CHECK ((revision > 0))
);
--> statement-breakpoint
CREATE TABLE "proactive_feedback" (
	"owner_id" uuid NOT NULL,
	"matter_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"command" text NOT NULL,
	"text" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"consent_id" uuid NOT NULL,
	"processed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"rejected_attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "proactive_feedback_pkey" PRIMARY KEY("owner_id","matter_id","id"),
	CONSTRAINT "proactive_feedback_check" CHECK (((command = 'reply'::text) = (text IS NOT NULL))),
	CONSTRAINT "proactive_feedback_check1" CHECK (((processed_at IS NULL) OR (cancelled_at IS NULL))),
	CONSTRAINT "proactive_feedback_command_check" CHECK ((command = ANY (ARRAY['reply'::text, 'stop'::text, 'brief'::text, 'later'::text, 'todo'::text, 'continue'::text])))
);
--> statement-breakpoint
CREATE TABLE "proactive_matters" (
	"owner_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"anchor_source_id" text NOT NULL,
	"matter_key" text NOT NULL,
	"bot_id" uuid NOT NULL,
	"conversation_id" uuid,
	"status" text NOT NULL,
	"consent_id" uuid NOT NULL,
	"visibility" text NOT NULL,
	"brief_at" timestamp with time zone,
	"snooze_until" timestamp with time zone,
	"review_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	"draft_revision" integer,
	"result" jsonb NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivery_cancelled_revision" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "proactive_matters_pkey" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "proactive_matters_owner_id_anchor_source_id_matter_key_key" UNIQUE("owner_id","anchor_source_id","matter_key"),
	CONSTRAINT "proactive_matters_owner_id_conversation_id_key" UNIQUE("owner_id","conversation_id"),
	CONSTRAINT "proactive_matters_delivery_cancelled_revision_check" CHECK ((delivery_cancelled_revision >= 0)),
	CONSTRAINT "proactive_matters_draft_revision_check" CHECK ((draft_revision > 0)),
	CONSTRAINT "proactive_matters_revision_check" CHECK ((revision > 0)),
	CONSTRAINT "proactive_matters_status_check" CHECK ((status = ANY (ARRAY['watching'::text, 'open'::text, 'waiting'::text, 'todo'::text, 'resolved'::text, 'stopped'::text]))),
	CONSTRAINT "proactive_matters_visibility_check" CHECK ((visibility = ANY (ARRAY['silent'::text, 'brief'::text, 'timely'::text])))
);
--> statement-breakpoint
CREATE TABLE "proactive_service_settings" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"consent_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"binding" jsonb,
	"policy" jsonb NOT NULL,
	"enabled" boolean NOT NULL,
	"wechat_binding_id" uuid,
	"source_stamp" text,
	"scan_stamp" text,
	"scan_offset" integer DEFAULT 0 NOT NULL,
	"calendar_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"probe_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"scan_opportunity_at" timestamp with time zone,
	"auto_managed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "proactive_service_settings_check" CHECK (((lease_token IS NULL) = (lease_until IS NULL))),
	CONSTRAINT "proactive_service_settings_check1" CHECK (((NOT enabled) OR (binding IS NOT NULL))),
	CONSTRAINT "proactive_service_settings_revision_check" CHECK ((revision > 0)),
	CONSTRAINT "proactive_service_settings_scan_offset_check" CHECK ((scan_offset >= 0))
);
--> statement-breakpoint
CREATE TABLE "recurring_reminder_exceptions" (
	"owner_id" uuid NOT NULL,
	"series_id" uuid NOT NULL,
	"series_revision" integer NOT NULL,
	"original_slot_wall_time" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"wall_time" text,
	"fold" text DEFAULT 'none' NOT NULL,
	"predecessor_task_id" uuid,
	"next_generation" integer DEFAULT 1 NOT NULL,
	"task_id" uuid,
	CONSTRAINT "recurring_reminder_exceptions_pkey" PRIMARY KEY("series_id","series_revision","original_slot_wall_time"),
	CONSTRAINT "recurring_reminder_exceptions_fold_check" CHECK ((fold = ANY (ARRAY['first'::text, 'second'::text, 'none'::text]))),
	CONSTRAINT "recurring_reminder_exceptions_kind_check" CHECK ((kind = ANY (ARRAY['skip'::text, 'override'::text, 'restore'::text]))),
	CONSTRAINT "recurring_reminder_exceptions_next_generation_check" CHECK ((next_generation >= 1)),
	CONSTRAINT "recurring_reminder_exceptions_series_revision_check" CHECK ((series_revision >= 1)),
	CONSTRAINT "recurring_reminder_exceptions_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'materialized'::text, 'settled'::text])))
);
--> statement-breakpoint
CREATE TABLE "recurring_reminder_requests" (
	"owner_id" uuid NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"command" jsonb NOT NULL,
	"result" jsonb NOT NULL,
	CONSTRAINT "recurring_reminder_requests_pkey" PRIMARY KEY("owner_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "recurring_reminder_series" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"note" text NOT NULL,
	"rule" jsonb NOT NULL,
	"state" text NOT NULL,
	"error" jsonb,
	"current_task_id" uuid,
	"cursor_wall_time" text,
	"source_invocation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recurring_reminder_series_owner_id_id_key" UNIQUE("owner_id","id"),
	CONSTRAINT "recurring_reminder_series_source_invocation_id_key" UNIQUE("source_invocation_id"),
	CONSTRAINT "recurring_reminder_series_revision_check" CHECK ((revision >= 1)),
	CONSTRAINT "recurring_reminder_series_rule_check" CHECK ((jsonb_typeof(rule) = 'object'::text)),
	CONSTRAINT "recurring_reminder_series_state_check" CHECK ((state = ANY (ARRAY['active'::text, 'paused'::text, 'stopped'::text, 'completed'::text, 'schedule_error'::text])))
);
--> statement-breakpoint
CREATE TABLE "standing_task_action_blocks" (
	"owner_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"source_action_ordinal" integer NOT NULL,
	"action_kind" text NOT NULL,
	"action_correlation_key" text,
	"blocked_by_approval_id" uuid,
	"reason" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "standing_task_action_blocks_pkey" PRIMARY KEY("owner_id","run_id","source_action_ordinal"),
	CONSTRAINT "standing_task_action_blocks_action_correlation_key_check" CHECK (((action_correlation_key IS NULL) OR (action_correlation_key ~ '^[0-9a-f]{64}$'::text))),
	CONSTRAINT "standing_task_action_blocks_action_kind_check" CHECK ((action_kind = ANY (ARRAY['email_send'::text, 'feishu_calendar_upsert'::text, 'feishu_doc_write'::text]))),
	CONSTRAINT "standing_task_action_blocks_reason_check" CHECK ((reason = ANY (ARRAY['related_dispatch_permitted'::text, 'related_effect_unknown'::text, 'contradictory_upstream_receipt'::text, 'delegation_rejected'::text, 'duplicate_in_batch'::text, 'missing_correlation_identity'::text, 'ambiguous_correlation_identity'::text]))),
	CONSTRAINT "standing_task_action_blocks_reason_fields_check" CHECK ((((reason = ANY (ARRAY['related_dispatch_permitted'::text, 'related_effect_unknown'::text, 'contradictory_upstream_receipt'::text, 'delegation_rejected'::text, 'duplicate_in_batch'::text])) AND (action_correlation_key IS NOT NULL) AND (blocked_by_approval_id IS NOT NULL)) OR ((reason = ANY (ARRAY['missing_correlation_identity'::text, 'ambiguous_correlation_identity'::text])) AND (action_correlation_key IS NULL) AND (blocked_by_approval_id IS NULL)))),
	CONSTRAINT "standing_task_action_blocks_source_action_ordinal_check" CHECK ((source_action_ordinal >= 0))
);
--> statement-breakpoint
CREATE TABLE "standing_task_deliveries" (
	"owner_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"retry_at" timestamp with time zone,
	"permitted_at" timestamp with time zone,
	"recorded_at" timestamp with time zone NOT NULL,
	"reason" text,
	"conversation_id" uuid,
	CONSTRAINT "standing_task_deliveries_pkey" PRIMARY KEY("owner_id","run_id"),
	CONSTRAINT "standing_task_deliveries_channel_check" CHECK ((channel = ANY (ARRAY['conversation'::text, 'brief'::text, 'wechat'::text]))),
	CONSTRAINT "standing_task_deliveries_check" CHECK ((((status = ANY (ARRAY['sending'::text, 'accepted'::text, 'unknown'::text])) = (permitted_at IS NOT NULL)) OR ((channel = 'wechat'::text) AND (status = 'failed'::text)))),
	CONSTRAINT "standing_task_deliveries_check1" CHECK (((channel = 'wechat'::text) OR (status <> ALL (ARRAY['sending'::text, 'accepted'::text, 'unknown'::text])))),
	CONSTRAINT "standing_task_deliveries_check2" CHECK (((conversation_id IS NOT NULL) = ((channel = 'conversation'::text) AND (status = 'recorded'::text)))),
	CONSTRAINT "standing_task_deliveries_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text, 'recorded'::text])))
);
--> statement-breakpoint
CREATE TABLE "standing_task_drafts" (
	"owner_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"content" "bytea",
	"digest" "bytea" NOT NULL,
	"authority" jsonb NOT NULL,
	"proof" jsonb NOT NULL,
	"object_id" uuid,
	CONSTRAINT "standing_task_drafts_pkey" PRIMARY KEY("owner_id","run_id"),
	CONSTRAINT "standing_task_drafts_authority_check" CHECK ((jsonb_typeof(authority) = 'object'::text)),
	CONSTRAINT "standing_task_drafts_content_check" CHECK (((octet_length(content) >= 1) AND (octet_length(content) <= 65536))),
	CONSTRAINT "standing_task_drafts_content_or_object_check" CHECK (((content IS NOT NULL) OR (object_id IS NOT NULL))),
	CONSTRAINT "standing_task_drafts_digest_check" CHECK ((octet_length(digest) = 32)),
	CONSTRAINT "standing_task_drafts_proof_check" CHECK ((jsonb_typeof(proof) = 'object'::text))
);
--> statement-breakpoint
CREATE TABLE "standing_task_handoffs" (
	"owner_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	CONSTRAINT "standing_task_handoffs_pkey" PRIMARY KEY("owner_id","run_id"),
	CONSTRAINT "standing_task_handoffs_check" CHECK ((lease_until > started_at))
);
--> statement-breakpoint
CREATE TABLE "standing_task_receipts" (
	"owner_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"request_hash" "bytea" NOT NULL,
	"response" jsonb NOT NULL,
	CONSTRAINT "standing_task_receipts_pkey" PRIMARY KEY("owner_id","request_id"),
	CONSTRAINT "standing_task_receipts_request_hash_check" CHECK ((octet_length(request_hash) = 32)),
	CONSTRAINT "standing_task_receipts_response_check" CHECK ((jsonb_typeof(response) = 'object'::text))
);
--> statement-breakpoint
CREATE TABLE "standing_task_results" (
	"owner_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"basis" "bytea",
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "standing_task_results_pkey" PRIMARY KEY("owner_id","run_id"),
	CONSTRAINT "standing_task_results_basis_check" CHECK ((octet_length(basis) = 32)),
	CONSTRAINT "standing_task_results_check" CHECK (((status = ANY (ARRAY['silent'::text, 'draft'::text])) = (basis IS NOT NULL))),
	CONSTRAINT "standing_task_results_check1" CHECK (((basis IS NOT NULL) = (reason IS NULL))),
	CONSTRAINT "standing_task_results_status_check" CHECK ((status = ANY (ARRAY['silent'::text, 'draft'::text, 'blocked'::text, 'budget'::text, 'failed'::text, 'interrupted'::text, 'missed'::text])))
);
--> statement-breakpoint
CREATE TABLE "standing_task_runs" (
	"owner_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"standing_task_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"generation" integer NOT NULL,
	"trigger_kind" text NOT NULL,
	"slot_at" timestamp with time zone,
	"slot_display" text,
	"slot_end" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "standing_task_runs_pkey" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "standing_task_runs_standing_task_id_slot_at_key" UNIQUE("standing_task_id","slot_at"),
	CONSTRAINT "standing_task_runs_check" CHECK ((generation >= revision)),
	CONSTRAINT "standing_task_runs_check1" CHECK (((trigger_kind = 'scheduled'::text) = (slot_at IS NOT NULL))),
	CONSTRAINT "standing_task_runs_check2" CHECK (((slot_display IS NULL) = (slot_at IS NULL))),
	CONSTRAINT "standing_task_runs_check3" CHECK (((slot_at IS NULL) OR (slot_end > slot_at))),
	CONSTRAINT "standing_task_runs_revision_check" CHECK ((revision > 0)),
	CONSTRAINT "standing_task_runs_trigger_kind_check" CHECK ((trigger_kind = ANY (ARRAY['scheduled'::text, 'trial'::text])))
);
--> statement-breakpoint
CREATE TABLE "standing_tasks" (
	"owner_id" uuid NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"definition" jsonb NOT NULL,
	"authority" jsonb NOT NULL,
	"deliver_only_on_change" boolean DEFAULT true NOT NULL,
	"next_fire_at" timestamp with time zone,
	"next_slot" jsonb,
	"schedule_error" jsonb,
	"conversation_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "standing_tasks_pkey" PRIMARY KEY("owner_id","id"),
	CONSTRAINT "standing_tasks_id_key" UNIQUE("id"),
	CONSTRAINT "standing_tasks_authority_check" CHECK ((jsonb_typeof(authority) = 'object'::text)),
	CONSTRAINT "standing_tasks_check" CHECK ((generation >= revision)),
	CONSTRAINT "standing_tasks_check1" CHECK (((next_fire_at IS NULL) = (next_slot IS NULL))),
	CONSTRAINT "standing_tasks_check2" CHECK ((num_nonnulls(next_fire_at, schedule_error) =
CASE
    WHEN (status = 'active'::text) THEN 1
    ELSE 0
END)),
	CONSTRAINT "standing_tasks_definition_check" CHECK ((jsonb_typeof(definition) = 'object'::text)),
	CONSTRAINT "standing_tasks_revision_check" CHECK ((revision > 0)),
	CONSTRAINT "standing_tasks_status_check" CHECK ((status = ANY (ARRAY['active'::text, 'paused'::text, 'stopped'::text])))
);
--> statement-breakpoint
CREATE TABLE "task_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"state_version" integer NOT NULL,
	"type" text NOT NULL,
	"recorded_at_utc" timestamp with time zone DEFAULT now() NOT NULL,
	"evidence_ref" text DEFAULT 'local' NOT NULL,
	CONSTRAINT "task_events_type_check" CHECK ((type = ANY (ARRAY['created'::text, 'scheduled'::text, 'fired'::text, 'missed'::text, 'cancel_requested'::text, 'cancelled'::text, 'reconciliation_run'::text])))
);
--> statement-breakpoint
CREATE TABLE "task_leases" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"expected_state_version" integer NOT NULL,
	"lease_owner" text NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"kind" text DEFAULT 'notify_only' NOT NULL,
	"source_approval_id" uuid,
	"recreated_from_task_id" uuid,
	"fire_at_utc" timestamp with time zone NOT NULL,
	"wall_time" text NOT NULL,
	"timezone_id" text NOT NULL,
	"fold" smallint DEFAULT 0 NOT NULL,
	"resolved_utc_offset_seconds" integer NOT NULL,
	"tzdb_version" text,
	"occurrence" text DEFAULT 'once' NOT NULL,
	"state" text DEFAULT 'saved' NOT NULL,
	"state_version" integer DEFAULT 1 NOT NULL,
	"schedule_receipt" text,
	"original_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_invocation_id" uuid,
	"time_basis" jsonb,
	"display_version" text,
	"series_id" uuid,
	"series_revision" integer,
	"series_slot_key" text,
	CONSTRAINT "tasks_id_fire_at_utc_uniq" UNIQUE("id","fire_at_utc"),
	CONSTRAINT "tasks_owner_id_uniq" UNIQUE("owner_id","id"),
	CONSTRAINT "tasks_recreated_from_task_id_uniq" UNIQUE("recreated_from_task_id"),
	CONSTRAINT "tasks_series_slot_uniq" UNIQUE("series_id","series_slot_key"),
	CONSTRAINT "tasks_source_invocation_id_uniq" UNIQUE("source_invocation_id"),
	CONSTRAINT "tasks_display_version_check" CHECK ((((time_basis IS NULL) AND (display_version IS NULL)) OR ((time_basis IS NOT NULL) AND (display_version = 'elapsed/1'::text)))),
	CONSTRAINT "tasks_kind_check" CHECK ((kind = 'notify_only'::text)),
	CONSTRAINT "tasks_occurrence_check" CHECK ((occurrence = 'once'::text)),
	CONSTRAINT "tasks_series_fields_check" CHECK (((num_nonnulls(series_id, series_revision, series_slot_key) = ANY (ARRAY[0, 3])) AND ((series_revision IS NULL) OR (series_revision >= 1)))),
	CONSTRAINT "tasks_source_xor_check" CHECK ((num_nonnulls(source_approval_id, source_invocation_id, series_id) <= 1)),
	CONSTRAINT "tasks_state_check" CHECK ((state = ANY (ARRAY['saved'::text, 'pending_schedule'::text, 'scheduled'::text, 'fired'::text, 'missed'::text, 'cancel_pending'::text, 'cancelled'::text]))),
	CONSTRAINT "tasks_time_basis_check" CHECK (((time_basis IS NULL) OR (((jsonb_typeof(time_basis) = 'object'::text) AND (time_basis ?& ARRAY['kind'::text, 'anchor_utc'::text, 'duration_seconds'::text, 'source_message_id'::text, 'revision'::text]) AND ((time_basis - ARRAY['kind'::text, 'anchor_utc'::text, 'duration_seconds'::text, 'source_message_id'::text, 'revision'::text]) = '{}'::jsonb) AND ((time_basis ->> 'kind'::text) = 'elapsed'::text) AND ((time_basis ->> 'revision'::text) = 'elapsed/1'::text) AND (jsonb_typeof((time_basis -> 'anchor_utc'::text)) = 'string'::text) AND ((time_basis ->> 'anchor_utc'::text) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'::text) AND (jsonb_typeof((time_basis -> 'source_message_id'::text)) = 'string'::text) AND ((time_basis ->> 'source_message_id'::text) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text) AND (jsonb_typeof((time_basis -> 'duration_seconds'::text)) = 'number'::text) AND ((time_basis ->> 'duration_seconds'::text) ~ '^[1-9][0-9]{0,11}$'::text) AND (source_invocation_id IS NOT NULL) AND (source_approval_id IS NULL) AND (display_version = 'elapsed/1'::text) AND (wall_time ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$'::text)) IS TRUE))),
	CONSTRAINT "tasks_tzdb_version_check" CHECK ((((tzdb_version IS NOT NULL) AND ((time_basis IS NULL) OR (length(tzdb_version) > 0))) OR ((tzdb_version IS NULL) AND (time_basis IS NOT NULL) AND (timezone_id = 'UTC'::text) AND (fold = 0) AND (resolved_utc_offset_seconds = 0))))
);
--> statement-breakpoint
CREATE TABLE "worker_owner_backoffs" (
	"owner_id" uuid NOT NULL,
	"worker_kind" text NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"backoff_until" timestamp with time zone NOT NULL,
	"last_error_code" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "worker_owner_backoffs_pkey" PRIMARY KEY("owner_id","worker_kind")
);
--> statement-breakpoint
CREATE INDEX "auth_accounts_user_idx" ON "auth_accounts" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX "desktop_action_events_owner_session_seq_idx" ON "desktop_action_events" USING btree ("owner_id","session_id","seq");
--> statement-breakpoint
CREATE INDEX "desktop_devices_owner_created_idx" ON "desktop_devices" USING btree ("owner_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE UNIQUE INDEX "desktop_sessions_active_device_uniq" ON "desktop_sessions" USING btree ("device_id") WHERE (status = ANY (ARRAY['active'::text, 'paused_by_human'::text]));
--> statement-breakpoint
CREATE INDEX "desktop_sessions_owner_started_idx" ON "desktop_sessions" USING btree ("owner_id","started_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "identity_challenges_expiry_idx" ON "identity_challenges" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX "identity_challenges_invitation_generation_idx" ON "identity_challenges" USING btree ("invitation_id","generation");
--> statement-breakpoint
CREATE INDEX "identity_challenges_user_purpose_generation_idx" ON "identity_challenges" USING btree ("user_id","purpose","generation");
--> statement-breakpoint
CREATE INDEX "identity_signup_lookup_idx" ON "identity_challenges" USING btree ("lookup_digest","created_at" DESC NULLS FIRST) WHERE (purpose = 'signup_verify'::text);
--> statement-breakpoint
CREATE INDEX "identity_invitations_creator_created_idx" ON "identity_invitations" USING btree ("created_by","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE UNIQUE INDEX "identity_invitations_pending_lookup_idx" ON "identity_invitations" USING btree ("lookup_digest") WHERE (state = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "identity_invitations_state_expiry_idx" ON "identity_invitations" USING btree ("state","expires_at");
--> statement-breakpoint
CREATE INDEX "identity_mail_deliveries_status_created_idx" ON "identity_mail_deliveries" USING btree ("status","created_at","id");
--> statement-breakpoint
CREATE INDEX "identity_rate_limits_expiry_idx" ON "identity_rate_limits" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX "security_audit_owner_time" ON "security_audit_events" USING btree ("owner_id","recorded_at_utc" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "security_audit_request" ON "security_audit_events" USING btree ("request_id") WHERE (request_id IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "security_audit_type_time" ON "security_audit_events" USING btree ("event_type","recorded_at_utc" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "sessions_expires_at_idx" ON "sessions" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX "sessions_user_created_idx" ON "sessions" USING btree ("user_id","created_at" DESC NULLS FIRST);
--> statement-breakpoint
CREATE UNIQUE INDEX "users_auth_subject_uniq" ON "users" USING btree ("auth_provider","auth_subject") WHERE ((auth_provider IS NOT NULL) AND (auth_subject IS NOT NULL));
--> statement-breakpoint
CREATE INDEX "users_created_at_idx" ON "users" USING btree ("created_at" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "users_status_idx" ON "users" USING btree ("status");
--> statement-breakpoint
CREATE INDEX "entitlement_overrides_owner_time" ON "account_entitlement_overrides" USING btree ("owner_id","created_at","id") WHERE (revoked_at IS NULL);
--> statement-breakpoint
CREATE INDEX "account_inference_calls_activity_idx" ON "account_inference_calls" USING btree ("owner_id",COALESCE(dispatched_at, started_at));
--> statement-breakpoint
CREATE INDEX "account_inference_calls_owner_time" ON "account_inference_calls" USING btree ("owner_id","started_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_checkout_sessions_pending_owner_provider" ON "billing_checkout_sessions" USING btree ("owner_id","provider") WHERE (status = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "billing_subscription_owner_time" ON "billing_subscription_events" USING btree ("owner_id","recorded_at_utc" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "cloud_workspace_files_owner_path_idx" ON "cloud_workspace_files" USING btree ("owner_id","workspace_id","relative_path");
--> statement-breakpoint
CREATE UNIQUE INDEX "cloud_workspaces_active_label_idx" ON "cloud_workspaces" USING btree ("owner_id","label") WHERE (status = 'active'::text);
--> statement-breakpoint
CREATE INDEX "model_providers_owner_idx" ON "model_providers" USING btree ("owner_id") WHERE (deleted_at IS NULL);
--> statement-breakpoint
CREATE INDEX "search_budget_reservations_day_owner_idx" ON "search_budget_reservations" USING btree ("budget_day","owner_id") WHERE baidu_reserved;
--> statement-breakpoint
CREATE INDEX "stored_objects_deleted_idx" ON "stored_objects" USING btree ("status","deleted_at") WHERE (status = 'deleted'::text);
--> statement-breakpoint
CREATE INDEX "stored_objects_owner_status_category_idx" ON "stored_objects" USING btree ("owner_id","status","category");
--> statement-breakpoint
CREATE INDEX "stored_objects_pending_idx" ON "stored_objects" USING btree ("status","expires_at") WHERE (status = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "agent_event_inbox_pending" ON "agent_event_inbox" USING btree ("source","created_at","id") WHERE ((run_id IS NULL) AND (rejected_at IS NULL));
--> statement-breakpoint
CREATE INDEX "agent_followup_results_pending" ON "agent_followup_results" USING btree ("recorded_at","followup_id") WHERE (delivery_status = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "agent_followup_results_read_invocation_id_rls_idx" ON "agent_followup_results" USING btree ("read_invocation_id");
--> statement-breakpoint
CREATE INDEX "agent_followups_due" ON "agent_followups" USING btree ("due_at","id") WHERE (status = 'scheduled'::text);
--> statement-breakpoint
CREATE INDEX "agent_followups_history" ON "agent_followups" USING btree ("owner_id","conversation_id","created_at" DESC NULLS FIRST,"id");
--> statement-breakpoint
CREATE INDEX "agent_runs_active_owner_status" ON "agent_runs" USING btree ("owner_id","status") WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]));
--> statement-breakpoint
CREATE INDEX "agent_runs_conversation_created_idx" ON "agent_runs" USING btree ("conversation_id","created_at");
--> statement-breakpoint
CREATE INDEX "agent_runs_owner_conversation_history_idx" ON "agent_runs" USING btree ("owner_id","conversation_id","created_at","id");
--> statement-breakpoint
CREATE INDEX "agent_runs_owner_status_idx" ON "agent_runs" USING btree ("owner_id","status");
--> statement-breakpoint
CREATE INDEX "bot_conversation_requests_conversation_idx" ON "bot_conversation_requests" USING btree ("conversation_id");
--> statement-breakpoint
CREATE INDEX "bot_openings_pending_idx" ON "bot_openings" USING btree ("available_at","conversation_id") WHERE (message_id IS NULL);
--> statement-breakpoint
CREATE INDEX "bot_run_wechat_pending_idx" ON "bot_run_wechat_deliveries" USING btree ("requested_at","run_id") WHERE (status = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "bot_run_wechat_sending_idx" ON "bot_run_wechat_deliveries" USING btree ("permitted_at") WHERE (status = 'sending'::text);
--> statement-breakpoint
CREATE INDEX "compact_freeze_sources_message_id_rls_idx" ON "compact_freeze_sources" USING btree ("message_id");
--> statement-breakpoint
CREATE INDEX "compact_summary_sources_message_id_rls_idx" ON "compact_summary_sources" USING btree ("message_id");
--> statement-breakpoint
CREATE INDEX "conversation_idempotency_expires_at_idx" ON "conversation_idempotency" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX "conversation_idempotency_run_id_idx" ON "conversation_idempotency" USING btree ("run_id");
--> statement-breakpoint
CREATE INDEX "conversations_bot_created_idx" ON "conversations" USING btree ("owner_id","bot_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "conversations_owner_created_idx" ON "conversations" USING btree ("owner_id","created_at" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "conversations_owner_history_idx" ON "conversations" USING btree ("owner_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "conversations_owner_status_idx" ON "conversations" USING btree ("owner_id","status");
--> statement-breakpoint
CREATE UNIQUE INDEX "harness_pauses_compact_binding" ON "harness_pauses" USING btree ("id","owner_id","conversation_id","run_id","attempt_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "harness_pauses_one_live_run" ON "harness_pauses" USING btree ("run_id") WHERE (state = ANY (ARRAY['pending'::text, 'paused'::text]));
--> statement-breakpoint
CREATE INDEX "message_attachments_owner_conv_msg_idx" ON "message_attachments" USING btree ("owner_id","conversation_id","message_id","position");
--> statement-breakpoint
CREATE INDEX "messages_conversation_created_idx" ON "messages" USING btree ("conversation_id","created_at");
--> statement-breakpoint
CREATE INDEX "messages_owner_conversation_history_idx" ON "messages" USING btree ("owner_id","conversation_id","created_at","id") WHERE (role = ANY (ARRAY['user'::text, 'assistant'::text]));
--> statement-breakpoint
CREATE INDEX "messages_owner_created_idx" ON "messages" USING btree ("owner_id","created_at" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "run_artifacts_owner_run_created_idx" ON "run_artifacts" USING btree ("owner_id","run_id","created_at","id");
--> statement-breakpoint
CREATE INDEX "run_attempts_run_created_idx" ON "run_attempts" USING btree ("run_id","created_at");
--> statement-breakpoint
CREATE INDEX "run_checkpoints_attempt_event_seq_idx" ON "run_checkpoints" USING btree ("attempt_id","event_seq");
--> statement-breakpoint
CREATE UNIQUE INDEX "run_checkpoints_event_seq_uniq" ON "run_checkpoints" USING btree ("event_seq");
--> statement-breakpoint
CREATE UNIQUE INDEX "run_checkpoints_routing_attempt_kind_unique" ON "run_checkpoints" USING btree ("attempt_id","kind") WHERE (kind = ANY (ARRAY['harness_routing_policy'::text, 'harness_routing_decision'::text, 'harness_routing_render'::text]));
--> statement-breakpoint
CREATE INDEX "tool_calls_invocation_created_idx" ON "tool_calls" USING btree ("invocation_id","created_at");
--> statement-breakpoint
CREATE INDEX "tool_calls_run_created_idx" ON "tool_calls" USING btree ("run_id","created_at");
--> statement-breakpoint
CREATE INDEX "tool_invocations_owner_run_created_idx" ON "tool_invocations" USING btree ("owner_id","run_id","created_at");
--> statement-breakpoint
CREATE INDEX "web_research_dispatches_invocation_idx" ON "web_research_dispatches" USING btree ("invocation_id");
--> statement-breakpoint
CREATE INDEX "browser_use_actions_run_id_rls_idx" ON "browser_use_actions" USING btree ("run_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "browser_use_one_start" ON "browser_use_actions" USING btree ("run_id") WHERE starts_session;
--> statement-breakpoint
CREATE INDEX "browser_use_approvals_checkpoint_id_rls_idx" ON "browser_use_approvals" USING btree ("checkpoint_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "channel_bindings_active_owner_kind_idx" ON "channel_bindings" USING btree ("owner_id","channel_kind") WHERE (revoked_at IS NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX "channel_bindings_active_platform_user_idx" ON "channel_bindings" USING btree ("channel_kind","platform_user_id") WHERE (revoked_at IS NULL);
--> statement-breakpoint
CREATE INDEX "channel_deliveries_pending_idx" ON "channel_deliveries" USING btree ("status","eligible_at") WHERE (status = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "channel_deliveries_sending_idx" ON "channel_deliveries" USING btree ("status","permitted_at") WHERE (status = 'sending'::text);
--> statement-breakpoint
CREATE INDEX "channel_deliveries_source_idx" ON "channel_deliveries" USING btree ("owner_id","source_kind","source_id");
--> statement-breakpoint
CREATE INDEX "channel_inbound_messages_pending_idx" ON "channel_inbound_messages" USING btree ("status","admit_deadline_at") WHERE (status = ANY (ARRAY['received'::text, 'processing'::text]));
--> statement-breakpoint
CREATE UNIQUE INDEX "email_connection_folders_active_uidx" ON "email_connection_folders" USING btree ("owner_id","connection_id","folder_name") WHERE (status = 'active'::text);
--> statement-breakpoint
CREATE INDEX "email_connection_folders_conn_idx" ON "email_connection_folders" USING btree ("owner_id","connection_id","status","folder_name");
--> statement-breakpoint
CREATE INDEX "email_connections_owner_status_idx" ON "email_connections" USING btree ("owner_id","status","updated_at" DESC NULLS FIRST,"id");
--> statement-breakpoint
CREATE INDEX "email_write_grants_owner_status_idx" ON "email_write_grants" USING btree ("owner_id","status","updated_at" DESC NULLS FIRST,"connection_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "feishu_docx_connections_subject_unique" ON "feishu_docx_connections" USING btree ("app_id","tenant_key","open_id") WHERE (phase = 'active'::text);
--> statement-breakpoint
CREATE INDEX "mcp_servers_owner_status_idx" ON "mcp_servers" USING btree ("owner_id","status","created_at","id");
--> statement-breakpoint
CREATE INDEX "news_subscriptions_fair_due" ON "news_subscriptions" USING btree ("last_checked_at" NULLS FIRST,"owner_id") WHERE (enabled = true);
--> statement-breakpoint
CREATE UNIQUE INDEX "news_wechat_active_owner_idx" ON "news_wechat_bindings" USING btree ("owner_id") WHERE (revoked_at IS NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX "news_wechat_active_recipient_idx" ON "news_wechat_bindings" USING btree ("platform_user_id") WHERE (revoked_at IS NULL);
--> statement-breakpoint
CREATE INDEX "office_learning_device_attempts_session_id_idx" ON "office_learning_device_attempts" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX "office_learning_evidence_source" ON "office_learning_evidence" USING btree ("source_id");
--> statement-breakpoint
CREATE INDEX "office_learning_due" ON "office_learning_roots" USING btree ("due_at");
--> statement-breakpoint
CREATE INDEX "office_learning_roots_owner_due" ON "office_learning_roots" USING btree ("owner_id","due_at","id");
--> statement-breakpoint
CREATE INDEX "account_memory_learning_due" ON "account_memory_learning_jobs" USING btree ("available_at","id") WHERE (state = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "account_memory_learning_owner_due" ON "account_memory_learning_jobs" USING btree ("owner_id","available_at","id") WHERE (state = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "account_memory_office_due" ON "account_memory_settings" USING btree ("office_due_at","owner_id") WHERE (office_epoch IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "r3_memories_owner_active_idx" ON "r3_memories" USING btree ("owner_id","id") WHERE (status = 'active'::text);
--> statement-breakpoint
CREATE INDEX "approvals_expires_at_idx" ON "approvals" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX "approvals_owner_kind_idx" ON "approvals" USING btree ("owner_id","kind");
--> statement-breakpoint
CREATE INDEX "approvals_owner_state_idx" ON "approvals" USING btree ("owner_id","state");
--> statement-breakpoint
CREATE UNIQUE INDEX "approvals_supersedes_approval_id_uniq" ON "approvals" USING btree ("supersedes_approval_id") WHERE (supersedes_approval_id IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "document_approvals_owner_run" ON "document_approvals" USING btree ("owner_id","run_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "external_action_conversation_root_uniq" ON "external_action_approvals" USING btree ("owner_id","source_invocation_id") WHERE ((replaces_approval_id IS NULL) AND (source_kind = 'conversation'::text));
--> statement-breakpoint
CREATE INDEX "external_action_correlation_idx" ON "external_action_approvals" USING btree ("owner_id","action_correlation_key");
--> statement-breakpoint
CREATE UNIQUE INDEX "external_action_standing_root_uniq" ON "external_action_approvals" USING btree ("owner_id","standing_run_id","source_action_ordinal") WHERE ((replaces_approval_id IS NULL) AND (source_kind = 'standing'::text));
--> statement-breakpoint
CREATE UNIQUE INDEX "external_action_successor_uniq" ON "external_action_approvals" USING btree ("owner_id","replaces_approval_id") WHERE (replaces_approval_id IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX "external_action_resolution_uniq" ON "external_action_decisions" USING btree ("owner_id","target_approval_id") WHERE (action = 'resolve_not_effective'::text);
--> statement-breakpoint
CREATE UNIQUE INDEX "external_action_terminal_decision_uniq" ON "external_action_decisions" USING btree ("owner_id","target_approval_id") WHERE (action = ANY (ARRAY['confirm'::text, 'reject'::text, 'revise'::text]));
--> statement-breakpoint
CREATE INDEX "notifications_owner_created_idx" ON "notifications" USING btree ("owner_id","created_at" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "notifications_task_idx" ON "notifications" USING btree ("task_id");
--> statement-breakpoint
CREATE INDEX "outbox_dispatch_idx" ON "outbox" USING btree ("status","last_attempt_at");
--> statement-breakpoint
CREATE INDEX "outbox_status_created_idx" ON "outbox" USING btree ("status","created_at");
--> statement-breakpoint
CREATE INDEX "outbox_task_idx" ON "outbox" USING btree ("task_id");
--> statement-breakpoint
CREATE INDEX "proactive_assessments_activity_idx" ON "proactive_assessments" USING btree ("owner_id","recorded_at" DESC NULLS FIRST,"id");
--> statement-breakpoint
CREATE INDEX "proactive_deliveries_activity_idx" ON "proactive_deliveries" USING btree ("owner_id","recorded_at" DESC NULLS FIRST,"matter_id","revision") WHERE (recorded_at IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "proactive_deliveries_due_idx" ON "proactive_deliveries" USING btree ("retry_at","owner_id","matter_id","revision") WHERE (status = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "proactive_feedback_pending_idx" ON "proactive_feedback" USING btree ("owner_id","created_at") WHERE ((processed_at IS NULL) AND (cancelled_at IS NULL));
--> statement-breakpoint
CREATE INDEX "proactive_matters_review_idx" ON "proactive_matters" USING btree ("owner_id","review_at") WHERE (review_at IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "proactive_service_due_idx" ON "proactive_service_settings" USING btree ("probe_at","owner_id") WHERE enabled;
--> statement-breakpoint
CREATE INDEX "recurring_reminder_series_state_idx" ON "recurring_reminder_series" USING btree ("state","updated_at","id");
--> statement-breakpoint
CREATE INDEX "standing_task_action_blocks_approval_idx" ON "standing_task_action_blocks" USING btree ("owner_id","blocked_by_approval_id") WHERE (blocked_by_approval_id IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "standing_task_deliveries_due_idx" ON "standing_task_deliveries" USING btree (COALESCE(retry_at, due_at),"run_id") WHERE (status = 'pending'::text);
--> statement-breakpoint
CREATE INDEX "standing_task_runs_history_idx" ON "standing_task_runs" USING btree ("owner_id","standing_task_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "standing_task_runs_owner_due" ON "standing_task_runs" USING btree ("owner_id","created_at","id");
--> statement-breakpoint
CREATE INDEX "standing_tasks_due_idx" ON "standing_tasks" USING btree ("next_fire_at","id") WHERE (next_fire_at IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "task_events_owner_recorded_idx" ON "task_events" USING btree ("owner_id","recorded_at_utc" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX "task_events_task_version_idx" ON "task_events" USING btree ("task_id","state_version");
--> statement-breakpoint
CREATE INDEX "tasks_fire_at_utc_idx" ON "tasks" USING btree ("fire_at_utc");
--> statement-breakpoint
CREATE INDEX "tasks_owner_fire_at_idx" ON "tasks" USING btree ("owner_id","fire_at_utc");
--> statement-breakpoint
CREATE INDEX "tasks_owner_state_idx" ON "tasks" USING btree ("owner_id","state");
--> statement-breakpoint
ALTER TABLE "auth_accounts" ADD CONSTRAINT "auth_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "desktop_action_events" ADD CONSTRAINT "desktop_action_events_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "desktop_action_events" ADD CONSTRAINT "desktop_action_events_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "desktop_sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "desktop_devices" ADD CONSTRAINT "desktop_devices_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD CONSTRAINT "desktop_sessions_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "desktop_devices"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD CONSTRAINT "desktop_sessions_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_account_admissions" ADD CONSTRAINT "identity_account_admissions_invitation_id_fkey" FOREIGN KEY ("invitation_id") REFERENCES "identity_invitations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_account_admissions" ADD CONSTRAINT "identity_account_admissions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_action_keys" ADD CONSTRAINT "identity_action_keys_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_action_keys" ADD CONSTRAINT "identity_action_keys_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "identity_mail_deliveries"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_action_keys" ADD CONSTRAINT "identity_action_keys_invitation_id_fkey" FOREIGN KEY ("invitation_id") REFERENCES "identity_invitations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_challenges" ADD CONSTRAINT "identity_challenges_invitation_id_fkey" FOREIGN KEY ("invitation_id") REFERENCES "identity_invitations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_challenges" ADD CONSTRAINT "identity_challenges_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_contacts" ADD CONSTRAINT "identity_contacts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_invitations" ADD CONSTRAINT "identity_invitations_accepted_user_id_fkey" FOREIGN KEY ("accepted_user_id") REFERENCES "users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_invitations" ADD CONSTRAINT "identity_invitations_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "identity_mail_deliveries" ADD CONSTRAINT "identity_mail_deliveries_challenge_id_fkey" FOREIGN KEY ("challenge_id") REFERENCES "identity_challenges"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "installation_admin" ADD CONSTRAINT "installation_admin_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_background_pauses" ADD CONSTRAINT "account_background_pauses_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_entitlement_overrides" ADD CONSTRAINT "account_entitlement_overrides_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_entitlement_overrides" ADD CONSTRAINT "account_entitlement_overrides_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_quota_usage" ADD CONSTRAINT "account_quota_usage_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD CONSTRAINT "account_subscriptions_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "billing_checkout_sessions" ADD CONSTRAINT "billing_checkout_sessions_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "billing_subscription_events" ADD CONSTRAINT "billing_subscription_events_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cloud_workspace_files" ADD CONSTRAINT "cloud_workspace_files_owner_id_object_id_fkey" FOREIGN KEY ("owner_id","object_id") REFERENCES "stored_objects"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "cloud_workspace_files" ADD CONSTRAINT "cloud_workspace_files_owner_id_workspace_id_fkey" FOREIGN KEY ("owner_id","workspace_id") REFERENCES "cloud_workspaces"("owner_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "model_provider_defaults" ADD CONSTRAINT "model_provider_defaults_provider_id_model_id_fkey" FOREIGN KEY ("provider_id","model_id") REFERENCES "model_provider_models"("provider_id","model_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "model_provider_defaults" ADD CONSTRAINT "model_provider_defaults_provider_id_owner_id_fkey" FOREIGN KEY ("provider_id","owner_id") REFERENCES "model_providers"("id","owner_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "model_provider_models" ADD CONSTRAINT "model_provider_models_provider_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "model_providers"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "model_provider_run_bindings" ADD CONSTRAINT "model_provider_run_bindings_version_id_owner_id_provider_i_fkey" FOREIGN KEY ("version_id","owner_id","provider_id") REFERENCES "model_provider_versions"("id","owner_id","provider_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "model_provider_versions" ADD CONSTRAINT "model_provider_versions_provider_id_owner_id_fkey" FOREIGN KEY ("provider_id","owner_id") REFERENCES "model_providers"("id","owner_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "model_providers" ADD CONSTRAINT "model_providers_default_model_fk" FOREIGN KEY ("id","default_model_id") REFERENCES "model_provider_models"("provider_id","model_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_event_inbox" ADD CONSTRAINT "agent_event_inbox_conversation_id_owner_id_fkey" FOREIGN KEY ("conversation_id","owner_id") REFERENCES "conversations"("id","owner_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_event_inbox" ADD CONSTRAINT "agent_event_inbox_run_id_owner_id_conversation_id_fkey" FOREIGN KEY ("run_id","owner_id","conversation_id") REFERENCES "agent_runs"("id","owner_id","conversation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_followup_notices" ADD CONSTRAINT "agent_followup_notices_followup_id_fkey" FOREIGN KEY ("followup_id") REFERENCES "agent_followup_results"("followup_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_followup_results" ADD CONSTRAINT "agent_followup_results_followup_id_fkey" FOREIGN KEY ("followup_id") REFERENCES "agent_followups"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_followup_results" ADD CONSTRAINT "agent_followup_results_read_invocation_id_fkey" FOREIGN KEY ("read_invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_followup_results" ADD CONSTRAINT "agent_followup_results_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_event_inbox"("run_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_followups" ADD CONSTRAINT "agent_followups_bot_id_fkey" FOREIGN KEY ("bot_id") REFERENCES "personal_bots"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_followups" ADD CONSTRAINT "agent_followups_input_message_id_fkey" FOREIGN KEY ("input_message_id") REFERENCES "messages"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_followups" ADD CONSTRAINT "agent_followups_source_run_id_owner_id_conversation_id_fkey" FOREIGN KEY ("source_run_id","owner_id","conversation_id") REFERENCES "agent_runs"("id","owner_id","conversation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_input_message_id_fkey" FOREIGN KEY ("input_message_id") REFERENCES "messages"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_waiting_checkpoint_id_fkey" FOREIGN KEY ("waiting_checkpoint_id") REFERENCES "run_checkpoints"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "bot_conversation_requests" ADD CONSTRAINT "bot_conversation_requests_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "bot_openings" ADD CONSTRAINT "bot_openings_conversation_id_owner_id_fkey" FOREIGN KEY ("conversation_id","owner_id") REFERENCES "conversations"("id","owner_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "bot_openings" ADD CONSTRAINT "bot_openings_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "bot_openings" ADD CONSTRAINT "bot_openings_owner_id_bot_id_fkey" FOREIGN KEY ("owner_id","bot_id") REFERENCES "personal_bots"("owner_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "bot_run_wechat_deliveries" ADD CONSTRAINT "bot_run_wechat_run_fk" FOREIGN KEY ("run_id","owner_id") REFERENCES "agent_runs"("id","owner_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_continuations" ADD CONSTRAINT "compact_continuations_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "run_attempts"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_continuations" ADD CONSTRAINT "compact_continuations_pause_id_fkey" FOREIGN KEY ("pause_id") REFERENCES "compact_operations"("pause_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_freeze_sources" ADD CONSTRAINT "compact_freeze_sources_freeze_id_fkey" FOREIGN KEY ("freeze_id") REFERENCES "compact_freezes"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_freeze_sources" ADD CONSTRAINT "compact_freeze_sources_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_freezes" ADD CONSTRAINT "compact_freezes_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "run_attempts"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_freezes" ADD CONSTRAINT "compact_freezes_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_freezes" ADD CONSTRAINT "compact_freezes_pause_id_fkey" FOREIGN KEY ("pause_id") REFERENCES "harness_pauses"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_freezes" ADD CONSTRAINT "compact_freezes_previous_summary_id_fkey" FOREIGN KEY ("previous_summary_id") REFERENCES "compact_summaries"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_freezes" ADD CONSTRAINT "compact_freezes_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_heads" ADD CONSTRAINT "compact_heads_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_heads" ADD CONSTRAINT "compact_heads_summary_id_fkey" FOREIGN KEY ("summary_id") REFERENCES "compact_summaries"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_operations" ADD CONSTRAINT "compact_operations_freeze_id_fkey" FOREIGN KEY ("freeze_id") REFERENCES "compact_freezes"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_operations" ADD CONSTRAINT "compact_operations_pause_id_owner_id_conversation_id_run_i_fkey" FOREIGN KEY ("pause_id","owner_id","conversation_id","run_id","attempt_id") REFERENCES "harness_pauses"("id","owner_id","conversation_id","run_id","attempt_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_operations" ADD CONSTRAINT "compact_operations_summary_id_fkey" FOREIGN KEY ("summary_id") REFERENCES "compact_summaries"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_summaries" ADD CONSTRAINT "compact_summaries_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_summaries" ADD CONSTRAINT "compact_summaries_freeze_id_fkey" FOREIGN KEY ("freeze_id") REFERENCES "compact_freezes"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_summaries" ADD CONSTRAINT "compact_summaries_previous_summary_id_fkey" FOREIGN KEY ("previous_summary_id") REFERENCES "compact_summaries"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_summary_sources" ADD CONSTRAINT "compact_summary_sources_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "compact_summary_sources" ADD CONSTRAINT "compact_summary_sources_summary_id_fkey" FOREIGN KEY ("summary_id") REFERENCES "compact_summaries"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "conversation_idempotency" ADD CONSTRAINT "conversation_idempotency_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "conversation_idempotency" ADD CONSTRAINT "conversation_idempotency_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "conversation_idempotency" ADD CONSTRAINT "conversation_idempotency_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "conversation_idempotency" ADD CONSTRAINT "conversation_idempotency_user_message_id_fkey" FOREIGN KEY ("user_message_id") REFERENCES "messages"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_personal_bot_fkey" FOREIGN KEY ("owner_id","bot_id") REFERENCES "personal_bots"("owner_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_cancellations" ADD CONSTRAINT "harness_cancellations_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_pause_resumes" ADD CONSTRAINT "harness_pause_resumes_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "run_attempts"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_pause_resumes" ADD CONSTRAINT "harness_pause_resumes_pause_id_fkey" FOREIGN KEY ("pause_id") REFERENCES "harness_pauses"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_pause_resumes" ADD CONSTRAINT "harness_pause_resumes_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_pauses" ADD CONSTRAINT "harness_pauses_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "run_attempts"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_pauses" ADD CONSTRAINT "harness_pauses_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_pauses" ADD CONSTRAINT "harness_pauses_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_resumes" ADD CONSTRAINT "harness_resumes_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "run_attempts"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_resumes" ADD CONSTRAINT "harness_resumes_checkpoint_id_fkey" FOREIGN KEY ("checkpoint_id") REFERENCES "run_checkpoints"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "harness_resumes" ADD CONSTRAINT "harness_resumes_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "idle_compact_requests" ADD CONSTRAINT "idle_compact_requests_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "idle_compact_requests" ADD CONSTRAINT "idle_compact_requests_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "legacy_history_bots" ADD CONSTRAINT "legacy_history_bots_owner_id_bot_id_fkey" FOREIGN KEY ("owner_id","bot_id") REFERENCES "personal_bots"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "message_attachments" ADD CONSTRAINT "message_attachments_owner_id_conversation_id_message_id_fkey" FOREIGN KEY ("owner_id","conversation_id","message_id") REFERENCES "messages"("owner_id","conversation_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "message_attachments" ADD CONSTRAINT "message_attachments_owner_id_object_id_fkey" FOREIGN KEY ("owner_id","object_id") REFERENCES "stored_objects"("owner_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_source_run_scope_fkey" FOREIGN KEY ("source_run_id","owner_id") REFERENCES "agent_runs"("id","owner_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_artifacts" ADD CONSTRAINT "run_artifacts_run_id_owner_id_conversation_id_fkey" FOREIGN KEY ("run_id","owner_id","conversation_id") REFERENCES "agent_runs"("id","owner_id","conversation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_artifacts" ADD CONSTRAINT "run_artifacts_owner_id_conversation_id_run_id_invocation_i_fkey" FOREIGN KEY ("owner_id","conversation_id","run_id","invocation_id") REFERENCES "tool_invocations"("owner_id","conversation_id","run_id","invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_artifacts" ADD CONSTRAINT "run_artifacts_owner_id_object_id_fkey" FOREIGN KEY ("owner_id","object_id") REFERENCES "stored_objects"("owner_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_attempts" ADD CONSTRAINT "run_attempts_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_chart_inspections" ADD CONSTRAINT "run_chart_inspections_owner_id_run_id_invocation_id_artifa_fkey" FOREIGN KEY ("owner_id","run_id","invocation_id","artifact_id") REFERENCES "run_artifacts"("owner_id","run_id","invocation_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_checkpoints" ADD CONSTRAINT "run_checkpoints_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "run_attempts"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_context_policies" ADD CONSTRAINT "run_context_policies_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_external_tool_exposures" ADD CONSTRAINT "run_external_tool_exposures_run_id_owner_id_fkey" FOREIGN KEY ("run_id","owner_id") REFERENCES "agent_runs"("id","owner_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "run_attempts"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "web_research_dispatches" ADD CONSTRAINT "web_research_dispatches_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_private_releases" ADD CONSTRAINT "browser_private_releases_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_reports" ADD CONSTRAINT "browser_reports_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_reports" ADD CONSTRAINT "browser_reports_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_reports" ADD CONSTRAINT "browser_reports_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_use_actions" ADD CONSTRAINT "browser_use_actions_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_use_actions" ADD CONSTRAINT "browser_use_actions_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_use_approvals" ADD CONSTRAINT "browser_use_approvals_checkpoint_id_fkey" FOREIGN KEY ("checkpoint_id") REFERENCES "run_checkpoints"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_use_approvals" ADD CONSTRAINT "browser_use_approvals_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_use_approvals" ADD CONSTRAINT "browser_use_approvals_release_invocation_id_fkey" FOREIGN KEY ("release_invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_use_artifacts" ADD CONSTRAINT "browser_use_artifacts_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "browser_use_artifacts" ADD CONSTRAINT "browser_use_artifacts_object_id_fkey" FOREIGN KEY ("object_id") REFERENCES "stored_objects"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_bindings" ADD CONSTRAINT "channel_bindings_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_deliveries" ADD CONSTRAINT "channel_deliveries_owner_id_channel_kind_binding_id_fkey" FOREIGN KEY ("owner_id","channel_kind","binding_id") REFERENCES "channel_bindings"("owner_id","channel_kind","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_deliveries" ADD CONSTRAINT "channel_deliveries_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_authorizations" ADD CONSTRAINT "channel_inbound_authorization_active_conversation_id_owner_fkey" FOREIGN KEY ("active_conversation_id","owner_id") REFERENCES "conversations"("id","owner_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_authorizations" ADD CONSTRAINT "channel_inbound_authorization_owner_id_channel_kind_bindin_fkey" FOREIGN KEY ("owner_id","channel_kind","binding_id") REFERENCES "channel_bindings"("owner_id","channel_kind","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_authorizations" ADD CONSTRAINT "channel_inbound_authorizations_owner_id_default_bot_id_fkey" FOREIGN KEY ("owner_id","default_bot_id") REFERENCES "personal_bots"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_authorizations" ADD CONSTRAINT "channel_inbound_authorizations_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_cursors" ADD CONSTRAINT "channel_inbound_cursors_owner_id_channel_kind_binding_id_fkey" FOREIGN KEY ("owner_id","channel_kind","binding_id") REFERENCES "channel_bindings"("owner_id","channel_kind","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_cursors" ADD CONSTRAINT "channel_inbound_cursors_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_messages" ADD CONSTRAINT "channel_inbound_messages_admitted_run_id_owner_id_fkey" FOREIGN KEY ("admitted_run_id","owner_id") REFERENCES "agent_runs"("id","owner_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_messages" ADD CONSTRAINT "channel_inbound_messages_owner_id_channel_kind_binding_id_fkey" FOREIGN KEY ("owner_id","channel_kind","binding_id") REFERENCES "channel_bindings"("owner_id","channel_kind","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_messages" ADD CONSTRAINT "channel_inbound_messages_owner_id_channel_kind_reply_deliv_fkey" FOREIGN KEY ("owner_id","channel_kind","reply_delivery_id") REFERENCES "channel_deliveries"("owner_id","channel_kind","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_messages" ADD CONSTRAINT "channel_inbound_messages_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_inbound_messages" ADD CONSTRAINT "channel_inbound_messages_route_conversation_id_owner_id_fkey" FOREIGN KEY ("route_conversation_id","owner_id") REFERENCES "conversations"("id","owner_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_notification_preferences" ADD CONSTRAINT "channel_notification_preferen_owner_id_channel_kind_bindin_fkey" FOREIGN KEY ("owner_id","channel_kind","binding_id") REFERENCES "channel_bindings"("owner_id","channel_kind","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_notification_preferences" ADD CONSTRAINT "channel_notification_preferences_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "channel_pairings" ADD CONSTRAINT "channel_pairings_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "email_connection_folders" ADD CONSTRAINT "email_connection_folders_owner_id_connection_id_fkey" FOREIGN KEY ("owner_id","connection_id") REFERENCES "email_connections"("owner_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "email_connections" ADD CONSTRAINT "email_connections_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "email_write_grants" ADD CONSTRAINT "email_write_grants_owner_id_connection_id_fkey" FOREIGN KEY ("owner_id","connection_id") REFERENCES "email_connections"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "email_write_grants" ADD CONSTRAINT "email_write_grants_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "feishu_bot_connections" ADD CONSTRAINT "feishu_bot_connections_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "feishu_bot_connections" ADD CONSTRAINT "feishu_bot_connections_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "feishu_docx_connections" ADD CONSTRAINT "feishu_docx_connections_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "feishu_docx_connections" ADD CONSTRAINT "feishu_docx_connections_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "feishu_pending_disclosures" ADD CONSTRAINT "feishu_pending_disclosures_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "mcp_server_tool_snapshots" ADD CONSTRAINT "mcp_server_tool_snapshots_owner_id_server_id_fkey" FOREIGN KEY ("owner_id","server_id") REFERENCES "mcp_servers"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "news_deliveries" ADD CONSTRAINT "news_deliveries_edition_id_fkey" FOREIGN KEY ("edition_id") REFERENCES "news_editions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "news_editions" ADD CONSTRAINT "news_editions_owner_id_binding_id_fkey" FOREIGN KEY ("owner_id","binding_id") REFERENCES "channel_bindings"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "news_editions" ADD CONSTRAINT "news_editions_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "news_subscriptions"("owner_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "news_subscriptions" ADD CONSTRAINT "news_subscriptions_owner_id_binding_id_fkey" FOREIGN KEY ("owner_id","binding_id") REFERENCES "channel_bindings"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "news_subscriptions" ADD CONSTRAINT "news_subscriptions_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "news_wechat_bindings" ADD CONSTRAINT "news_wechat_bindings_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "news_wechat_pairings" ADD CONSTRAINT "news_wechat_pairings_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_learning_device_attempts" ADD CONSTRAINT "office_learning_device_attempts_owner_id_purpose_fkey" FOREIGN KEY ("owner_id","purpose") REFERENCES "office_learning_grants"("owner_id","purpose") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_learning_device_attempts" ADD CONSTRAINT "office_learning_device_attempts_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_learning_evidence" ADD CONSTRAINT "office_learning_evidence_root_id_fkey" FOREIGN KEY ("root_id") REFERENCES "office_learning_roots"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_learning_grants" ADD CONSTRAINT "office_learning_grants_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_learning_oauth" ADD CONSTRAINT "office_learning_oauth_owner_id_purpose_fkey" FOREIGN KEY ("owner_id","purpose") REFERENCES "office_learning_grants"("owner_id","purpose") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_learning_oauth" ADD CONSTRAINT "office_learning_oauth_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_learning_roots" ADD CONSTRAINT "office_learning_roots_owner_id_purpose_fkey" FOREIGN KEY ("owner_id","purpose") REFERENCES "office_learning_grants"("owner_id","purpose") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_write_device_attempts" ADD CONSTRAINT "office_write_device_attempts_owner_id_purpose_fkey" FOREIGN KEY ("owner_id","purpose") REFERENCES "office_write_grants"("owner_id","purpose") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_write_device_attempts" ADD CONSTRAINT "office_write_device_attempts_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_write_grants" ADD CONSTRAINT "office_write_grants_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_write_oauth" ADD CONSTRAINT "office_write_oauth_owner_id_purpose_fkey" FOREIGN KEY ("owner_id","purpose") REFERENCES "office_write_grants"("owner_id","purpose") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "office_write_oauth" ADD CONSTRAINT "office_write_oauth_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "personal_skill_requests" ADD CONSTRAINT "personal_skill_requests_owner_id_skill_id_fkey" FOREIGN KEY ("owner_id","skill_id") REFERENCES "personal_skills"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "personal_skill_revisions" ADD CONSTRAINT "personal_skill_revisions_skill_id_fkey" FOREIGN KEY ("skill_id") REFERENCES "personal_skills"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tencent_docs_connections" ADD CONSTRAINT "tencent_docs_connections_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_memory_manual_requests" ADD CONSTRAINT "account_memory_manual_requests_owner_id_item_id_fkey" FOREIGN KEY ("owner_id","item_id") REFERENCES "account_memory_items"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "account_memory_revisions" ADD CONSTRAINT "account_memory_revisions_owner_id_item_id_fkey" FOREIGN KEY ("owner_id","item_id") REFERENCES "account_memory_items"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "r3_context_freezes" ADD CONSTRAINT "r3_context_freezes_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "r3_context_freezes" ADD CONSTRAINT "r3_context_freezes_input_message_id_fkey" FOREIGN KEY ("input_message_id") REFERENCES "messages"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "r3_context_freezes" ADD CONSTRAINT "r3_context_freezes_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "r3_memory_recall_receipts" ADD CONSTRAINT "r3_memory_recall_receipts_invocation_id_fkey" FOREIGN KEY ("invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "r3_memory_requests" ADD CONSTRAINT "r3_memory_requests_owner_id_memory_id_fkey" FOREIGN KEY ("owner_id","memory_id") REFERENCES "r3_memories"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "r3_memory_revisions" ADD CONSTRAINT "r3_memory_revisions_owner_id_memory_id_fkey" FOREIGN KEY ("owner_id","memory_id") REFERENCES "r3_memories"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "r3_memory_vectors" ADD CONSTRAINT "r3_memory_vectors_owner_id_memory_id_revision_fkey" FOREIGN KEY ("owner_id","memory_id","revision") REFERENCES "r3_memory_revisions"("owner_id","memory_id","revision") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "approval_revision_requests" ADD CONSTRAINT "approval_revision_requests_successor_approval_id_fkey" FOREIGN KEY ("successor_approval_id") REFERENCES "approvals"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "approval_revision_requests" ADD CONSTRAINT "approval_revision_requests_target_approval_id_fkey" FOREIGN KEY ("target_approval_id") REFERENCES "approvals"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_target_task_id_fkey" FOREIGN KEY ("target_task_id") REFERENCES "tasks"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "document_approval_decisions" ADD CONSTRAINT "document_approval_decisions_target_approval_id_fkey" FOREIGN KEY ("target_approval_id") REFERENCES "document_approvals"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "document_approvals" ADD CONSTRAINT "document_approvals_replaces_approval_id_fkey" FOREIGN KEY ("replaces_approval_id") REFERENCES "document_approvals"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_action_approvals" ADD CONSTRAINT "external_action_approvals_owner_id_blocked_by_approval_id_fkey" FOREIGN KEY ("owner_id","blocked_by_approval_id") REFERENCES "external_action_approvals"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_action_approvals" ADD CONSTRAINT "external_action_approvals_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_action_approvals" ADD CONSTRAINT "external_action_approvals_owner_id_replaces_approval_id_fkey" FOREIGN KEY ("owner_id","replaces_approval_id") REFERENCES "external_action_approvals"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_action_approvals" ADD CONSTRAINT "external_action_approvals_owner_id_source_invocation_id_fkey" FOREIGN KEY ("owner_id","source_invocation_id") REFERENCES "tool_invocations"("owner_id","invocation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_action_approvals" ADD CONSTRAINT "external_action_approvals_owner_id_standing_run_id_fkey" FOREIGN KEY ("owner_id","standing_run_id") REFERENCES "standing_task_runs"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_action_decisions" ADD CONSTRAINT "external_action_decisions_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_action_decisions" ADD CONSTRAINT "external_action_decisions_owner_id_successor_approval_id_fkey" FOREIGN KEY ("owner_id","successor_approval_id") REFERENCES "external_action_approvals"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_action_decisions" ADD CONSTRAINT "external_action_decisions_owner_id_target_approval_id_fkey" FOREIGN KEY ("owner_id","target_approval_id") REFERENCES "external_action_approvals"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "proactive_assessments" ADD CONSTRAINT "proactive_assessments_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "proactive_service_settings"("owner_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "proactive_deliveries" ADD CONSTRAINT "proactive_deliveries_owner_id_matter_id_fkey" FOREIGN KEY ("owner_id","matter_id") REFERENCES "proactive_matters"("owner_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "proactive_drafts" ADD CONSTRAINT "proactive_drafts_object_fkey" FOREIGN KEY ("owner_id","object_id") REFERENCES "stored_objects"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "proactive_drafts" ADD CONSTRAINT "proactive_drafts_owner_id_matter_id_fkey" FOREIGN KEY ("owner_id","matter_id") REFERENCES "proactive_matters"("owner_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "proactive_feedback" ADD CONSTRAINT "proactive_feedback_owner_id_matter_id_fkey" FOREIGN KEY ("owner_id","matter_id") REFERENCES "proactive_matters"("owner_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "proactive_matters" ADD CONSTRAINT "proactive_matters_conversation_id_owner_id_fkey" FOREIGN KEY ("conversation_id","owner_id") REFERENCES "conversations"("id","owner_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "proactive_matters" ADD CONSTRAINT "proactive_matters_owner_id_bot_id_fkey" FOREIGN KEY ("owner_id","bot_id") REFERENCES "personal_bots"("owner_id","id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "proactive_matters" ADD CONSTRAINT "proactive_matters_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "proactive_service_settings"("owner_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "proactive_service_settings" ADD CONSTRAINT "proactive_service_settings_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_exceptions" ADD CONSTRAINT "recurring_reminder_exceptions_owner_id_predecessor_task_id_fkey" FOREIGN KEY ("owner_id","predecessor_task_id") REFERENCES "tasks"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_exceptions" ADD CONSTRAINT "recurring_reminder_exceptions_owner_id_series_id_fkey" FOREIGN KEY ("owner_id","series_id") REFERENCES "recurring_reminder_series"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_exceptions" ADD CONSTRAINT "recurring_reminder_exceptions_owner_id_task_id_fkey" FOREIGN KEY ("owner_id","task_id") REFERENCES "tasks"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_requests" ADD CONSTRAINT "recurring_reminder_requests_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_series" ADD CONSTRAINT "recurring_reminder_series_owner_id_current_task_id_fkey" FOREIGN KEY ("owner_id","current_task_id") REFERENCES "tasks"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_series" ADD CONSTRAINT "recurring_reminder_series_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_series" ADD CONSTRAINT "recurring_reminder_series_owner_id_source_invocation_id_fkey" FOREIGN KEY ("owner_id","source_invocation_id") REFERENCES "tool_invocations"("owner_id","invocation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_task_action_blocks" ADD CONSTRAINT "standing_task_action_blocks_owner_id_blocked_by_approval_i_fkey" FOREIGN KEY ("owner_id","blocked_by_approval_id") REFERENCES "external_action_approvals"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_task_action_blocks" ADD CONSTRAINT "standing_task_action_blocks_owner_id_run_id_fkey" FOREIGN KEY ("owner_id","run_id") REFERENCES "standing_task_runs"("owner_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_task_deliveries" ADD CONSTRAINT "standing_task_deliveries_owner_id_run_id_fkey" FOREIGN KEY ("owner_id","run_id") REFERENCES "standing_task_drafts"("owner_id","run_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_task_drafts" ADD CONSTRAINT "standing_task_drafts_object_fkey" FOREIGN KEY ("owner_id","object_id") REFERENCES "stored_objects"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_task_drafts" ADD CONSTRAINT "standing_task_drafts_owner_id_run_id_fkey" FOREIGN KEY ("owner_id","run_id") REFERENCES "standing_task_results"("owner_id","run_id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_task_handoffs" ADD CONSTRAINT "standing_task_handoffs_owner_id_run_id_fkey" FOREIGN KEY ("owner_id","run_id") REFERENCES "standing_task_runs"("owner_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_task_receipts" ADD CONSTRAINT "standing_task_receipts_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_task_results" ADD CONSTRAINT "standing_task_results_owner_id_run_id_fkey" FOREIGN KEY ("owner_id","run_id") REFERENCES "standing_task_runs"("owner_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_task_runs" ADD CONSTRAINT "standing_task_runs_owner_id_standing_task_id_fkey" FOREIGN KEY ("owner_id","standing_task_id") REFERENCES "standing_tasks"("owner_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "standing_tasks" ADD CONSTRAINT "standing_tasks_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "task_leases" ADD CONSTRAINT "task_leases_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_series_owner_fk" FOREIGN KEY ("owner_id","series_id") REFERENCES "recurring_reminder_series"("owner_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_source_invocation_id_fkey" FOREIGN KEY ("source_invocation_id") REFERENCES "tool_invocations"("invocation_id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "worker_owner_backoffs" ADD CONSTRAINT "worker_owner_backoffs_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
