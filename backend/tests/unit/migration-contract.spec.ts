import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const sql = await readFile(new URL("../../migrations/0001_foundation.sql", import.meta.url), "utf8");
const versionsSql = await readFile(new URL("../../migrations/0002_assistant_versions.sql", import.meta.url), "utf8");
const credentialsSql = await readFile(new URL("../../migrations/0003_credentials_and_provider_catalog.sql", import.meta.url), "utf8");
const toolsSql = await readFile(new URL("../../migrations/0004_tools.sql", import.meta.url), "utf8");
const toolVersionsSql = await readFile(new URL("../../migrations/0005_tool_versions.sql", import.meta.url), "utf8");
const toolDraftsSql = await readFile(new URL("../../migrations/0006_tool_user_drafts.sql", import.meta.url), "utf8");
const assistantDraftsSql = await readFile(new URL("../../migrations/0007_assistant_user_drafts.sql", import.meta.url), "utf8");
const draftChildIdentitySql = await readFile(new URL("../../migrations/0008_scope_draft_child_identity.sql", import.meta.url), "utf8");
const assistantDraftContractSql = await readFile(new URL("../../migrations/0010_assistant_draft_contract.sql", import.meta.url), "utf8");
const callsSql = await readFile(new URL("../../migrations/0011_calls_core.sql", import.meta.url), "utf8");
const authSessionsSql = await readFile(new URL("../../migrations/0014_auth_sessions_hardening.sql", import.meta.url), "utf8");
const dispatchClaimHardeningSql = await readFile(new URL("../../migrations/0016_dispatch_claim_hardening.sql", import.meta.url), "utf8");
const dispatchDatabaseClockAuthoritySql = await readFile(
  new URL("../../migrations/0021_dispatch_database_clock_authority.sql", import.meta.url),
  "utf8",
);
const currentScopeHardeningSql = await readFile(new URL("../../migrations/0026_current_scope_hardening.sql", import.meta.url), "utf8");
const squadCompositionSql = await readFile(
  new URL("../../migrations/0032_squad_composition.sql", import.meta.url),
  "utf8",
);
const webRuntimeSessionsSql = await readFile(
  new URL("../../migrations/0034_web_runtime_sessions.sql", import.meta.url),
  "utf8",
);
const runtimeDispatchExecutionSql = await readFile(
  new URL("../../migrations/0035_runtime_dispatch_execution.sql", import.meta.url),
  "utf8",
);
const credentialFamilySql = await readFile(
  new URL("../../migrations/0031_credential_family_provider_kind.sql", import.meta.url),
  "utf8",
);
const providerCredentialsSql = await readFile(
  new URL("../../migrations/0057_provider_credentials.sql", import.meta.url),
  "utf8",
);
const callProviderAccountSql = await readFile(
  new URL("../../migrations/0058_call_provider_credential_resolution.sql", import.meta.url),
  "utf8",
);
const toolHeaderRotationSql = await readFile(
  new URL("../../migrations/0059_tool_version_header_reencryption.sql", import.meta.url),
  "utf8",
);
const toolCallRoutesSql = await readFile(
  new URL("../../migrations/0091_call_tool_call_routes.sql", import.meta.url),
  "utf8",
);
const toolExecutionsSql = await readFile(
  new URL("../../migrations/0092_tool_executions.sql", import.meta.url),
  "utf8",
);
const toolExecutionRetriesSql = await readFile(
  new URL("../../migrations/0093_tool_execution_retries.sql", import.meta.url),
  "utf8",
);
const telephonyProviderAccountsSql = await readFile(
  new URL("../../migrations/0103_telephony_provider_accounts.sql", import.meta.url),
  "utf8",
);
const telephonyCredentialSchemaVersionSql = await readFile(
  new URL("../../migrations/0105_telephony_credential_schema_version.sql", import.meta.url),
  "utf8",
);
const phoneNumberProviderAccountsSql = await readFile(
  new URL("../../migrations/0104_phone_number_provider_accounts.sql", import.meta.url),
  "utf8",
);
const callTelephonySnapshotSql = await readFile(
  new URL("../../migrations/0107_call_telephony_snapshot.sql", import.meta.url),
  "utf8",
);

describe("foundation migration invariants", () => {
  it.each([
    "organizations",
    "organization_memberships",
    "auth_sessions",
    "api_keys",
    "assistant_folders",
    "assistants",
    "assistant_inline_tools",
    "assistant_secrets",
    "assistant_file_bindings",
    "audit_events",
    "outbox_events",
    "idempotency_keys",
  ])("creates %s", (table) => expect(sql).toMatch(new RegExp(`CREATE TABLE\\s+${table}\\b`, "i")));

  it("leaves transaction ownership to the migration runner", () => {
    expect(sql).not.toMatch(/^\s*BEGIN\s*;/i);
    expect(sql).not.toMatch(/COMMIT\s*;\s*$/i);
  });

  it("enforces same-org assistant/folder and dependent-row ownership in the database", () => {
    expect(sql).toContain("enforce_assistant_folder_org");
    expect(sql).toContain("assistant_inline_tools_org_trigger");
    expect(sql).toContain("assistant_secrets_org_trigger");
    expect(sql).toContain("assistant_file_bindings_org_trigger");
  });

  it("uses a partial active-folder name uniqueness constraint", () => {
    expect(sql).toMatch(/UNIQUE INDEX assistant_folders_org_name_uidx[\s\S]*WHERE deleted_at IS NULL/i);
  });

  it("stores API-key hashes and encrypted assistant secrets without plaintext-secret columns", () => {
    expect(sql).toContain("secret_hash text NOT NULL");
    expect(sql).toContain("server_url_secret_ciphertext text");
    expect(sql).not.toMatch(/server_url_secret\s+text/i);
  });
});

describe("web runtime session migration invariants", () => {
  it("binds one opaque provider room to one exact admitted web Call runtime", () => {
    expect(webRuntimeSessionsSql).toMatch(/CREATE TABLE\s+runtime_sessions\b/i);
    expect(webRuntimeSessionsSql).toContain("CONSTRAINT runtime_sessions_call_uidx UNIQUE (call_id)");
    expect(webRuntimeSessionsSql).toContain("provider_room_name = id");
    expect(webRuntimeSessionsSql).toContain("runtime session must execute the Call resolved Assistant version");
    expect(webRuntimeSessionsSql).toContain("runtime session requires the exact durable Call runtime resolution");
  });

  it("makes provisioning ownership recoverable without storing plaintext lease credentials", () => {
    expect(webRuntimeSessionsSql).toContain("provision_lease_token_hash text");
    expect(webRuntimeSessionsSql).not.toMatch(/provision_lease_token\s+text/i);
    expect(webRuntimeSessionsSql).toContain("runtime session live provision lease cannot be stolen");
    expect(webRuntimeSessionsSql).toContain("runtime session provision attempt may advance only once per retry");
  });

  it("enforces state shape, immutable execution history, and Call-terminal convergence", () => {
    expect(webRuntimeSessionsSql).toContain("runtime_sessions_state_shape_chk");
    expect(webRuntimeSessionsSql).toContain("runtime session execution identity is immutable");
    expect(webRuntimeSessionsSql).toContain("runtime sessions are durable execution history and cannot be deleted");
    expect(webRuntimeSessionsSql).toContain("calls_end_runtime_session_trigger");
  });

  it("never stores deployment credentials or participant tokens", () => {
    expect(webRuntimeSessionsSql).not.toMatch(/api_secret|api_key|participant_token|join_token/i);
  });
});

describe("runtime dispatch execution migration invariants", () => {
  it("binds the provider dispatch to the deterministic Call execution identity", () => {
    expect(runtimeDispatchExecutionSql).toContain("dispatch_idempotency_key = 'acalys-call-' || call_id");
    expect(runtimeDispatchExecutionSql).toContain("runtime_sessions_dispatch_idempotency_uidx");
    expect(runtimeDispatchExecutionSql).toContain("runtime session provider agent dispatch identity is immutable");
  });

  it("fences worker ownership with hashed expiring leases and monotonic generations", () => {
    expect(runtimeDispatchExecutionSql).toContain("execution_lease_token_hash text");
    expect(runtimeDispatchExecutionSql).not.toMatch(/execution_lease_token\s+text/i);
    expect(runtimeDispatchExecutionSql).toContain("runtime session execution attempt may advance only once");
    expect(runtimeDispatchExecutionSql).toContain("runtime session live execution ownership is immutable");
    expect(runtimeDispatchExecutionSql).toContain("OLD.execution_lease_expires_at <= clock_timestamp()");
  });

  it("clears both provisioning and execution authority when Call truth becomes terminal", () => {
    expect(runtimeDispatchExecutionSql).toContain("execution_lease_token_hash = NULL");
    expect(runtimeDispatchExecutionSql).toContain("execution_lease_expires_at = NULL");
    expect(runtimeDispatchExecutionSql).toContain("end_runtime_session_with_call");
  });
});


describe("assistant version migration invariants", () => {
  it("stores immutable, tenant-bound snapshots and a guarded published pointer", () => {
    expect(versionsSql).toMatch(/CREATE TABLE\s+assistant_versions\b/i);
    expect(versionsSql).toContain("assistant_versions_immutable_trigger");
    expect(versionsSql).toContain("assistant_versions_org_trigger");
    expect(versionsSql).toContain("assistants_published_version_guard");
    expect(versionsSql).toContain("snapshot_hash text NOT NULL");
  });

  it("makes first-publication metadata write-once", () => {
    expect(versionsSql).toContain("publication metadata is immutable after first publish");
    expect(versionsSql).toContain("publication timestamp and actor must be set together");
    expect(versionsSql).toContain("assistant_versions_publication_pair_chk");
  });
});


describe("credential and provider catalogue migration invariants", () => {
  it("stores only encrypted client-secret material and keeps active names unique per tenant", () => {
    expect(credentialsSql).toMatch(/CREATE TABLE\s+organization_credentials\b/i);
    expect(credentialsSql).toContain("client_secret_ciphertext text NOT NULL");
    expect(credentialsSql).toContain("client_secret_iv text NOT NULL");
    expect(credentialsSql).toContain("client_secret_tag text NOT NULL");
    expect(credentialsSql).not.toMatch(/client_secret\s+text/i);
    expect(credentialsSql).toMatch(/UNIQUE INDEX organization_credentials_org_name_uidx[\s\S]*WHERE deleted_at IS NULL/i);
    expect(credentialsSql).toContain("organization_credentials_identity_trigger");
  });

  it("seeds stable provider families but does not freeze volatile model or voice inventories", () => {
    expect(credentialsSql).toMatch(/CREATE TABLE\s+provider_catalog_entries\b/i);
    for (const provider of ["deepgram", "openai", "anthropic", "elevenlabs", "twilio", "byo-sip"]) {
      expect(credentialsSql).toContain(`'${provider}'`);
    }
    expect(credentialsSql).not.toContain("gpt-4o");
    expect(credentialsSql).not.toContain("claude-3");
  });
});


describe("tool migration invariants", () => {
  it("normalizes credential references and encrypted HTTP headers", () => {
    expect(toolsSql).toMatch(/CREATE TABLE\s+tools\b/i);
    expect(toolsSql).toContain("credential_id text REFERENCES organization_credentials(id) ON DELETE RESTRICT");
    expect(toolsSql).toContain("tools_credential_org_trigger");
    expect(toolsSql).toMatch(/CREATE TABLE\s+tool_http_headers\b/i);
    expect(toolsSql).toContain("value_ciphertext text NOT NULL");
    expect(toolsSql).not.toMatch(/\bvalue\s+text\b/i);
    expect(toolsSql).toContain("tool_http_headers_org_trigger");
  });
});


describe("tool version migration invariants", () => {
  it("stores immutable version snapshots and encrypted historical headers", () => {
    expect(toolVersionsSql).toMatch(/CREATE TABLE\s+tool_versions\b/i);
    expect(toolVersionsSql).toMatch(/CREATE TABLE\s+tool_version_http_headers\b/i);
    expect(toolVersionsSql).toContain("tool_versions_immutable_trigger");
    expect(toolVersionsSql).toContain("tool_version_http_headers_immutable_update_trigger");
    expect(toolVersionsSql).toContain("tools_published_version_guard");
    expect(toolVersionsSql).toContain("encrypted_value_hash text NOT NULL");
  });
});

describe("per-user tool draft migration invariants", () => {
  it("isolates drafts by tool and user and encrypts draft HTTP headers", () => {
    expect(toolDraftsSql).toMatch(/CREATE TABLE\s+tool_drafts\b/i);
    expect(toolDraftsSql).toContain("CONSTRAINT tool_drafts_tool_user_uidx UNIQUE (tool_id, user_id)");
    expect(toolDraftsSql).toMatch(/CREATE TABLE\s+tool_draft_http_headers\b/i);
    expect(toolDraftsSql).toContain("value_ciphertext text NOT NULL");
    expect(toolDraftsSql).not.toMatch(/\bvalue\s+text\b/i);
  });

  it("enforces tenant, membership, base-version, credential, and header identity in SQL", () => {
    expect(toolDraftsSql).toContain("tool_drafts_identity_trigger");
    expect(toolDraftsSql).toContain("tool draft user must be an organization member");
    expect(toolDraftsSql).toContain("tool draft base version must belong to the same tool and organization");
    expect(toolDraftsSql).toContain("tool draft credential must be active and belong to the same organization");
    expect(toolDraftsSql).toContain("tool_draft_http_headers_identity_trigger");
  });
});


describe("per-user Assistant draft migration invariants", () => {
  it("isolates drafts by Assistant/user and stores pending secret replacement only as ciphertext", () => {
    expect(assistantDraftsSql).toMatch(/CREATE TABLE\s+assistant_drafts\b/i);
    expect(assistantDraftsSql).toContain("CONSTRAINT assistant_drafts_assistant_user_uidx UNIQUE (assistant_id, user_id)");
    expect(assistantDraftsSql).toMatch(/CREATE TABLE\s+assistant_draft_secrets\b/i);
    expect(assistantDraftsSql).toContain("server_url_secret_ciphertext text NOT NULL");
    expect(assistantDraftsSql).not.toMatch(/server_url_secret\s+text/i);
    expect(assistantDraftsSql).toContain("server_url_secret_mode IN ('inherit', 'replace', 'clear')");
    expect(assistantDraftsSql).toContain("assistant_drafts_identity_trigger");
    expect(assistantDraftsSql).toContain("assistant_draft_secrets_mode_complete_trigger");
  });

  it("forbids plaintext serverUrlSecret keys inside current, draft, and immutable JSON snapshots", () => {
    expect(assistantDraftsSql).toContain("assistants_advanced_no_server_secret_chk");
    expect(assistantDraftsSql).toContain("assistant_drafts_advanced_no_server_secret_chk");
    expect(assistantDraftsSql).toContain("assistant_versions_snapshot_no_server_secret_chk");
  });
});

describe("per-user draft child identity scope", () => {
  it("allows two editors to inherit the same child id in different drafts without PK collisions", () => {
    expect(draftChildIdentitySql).toContain("PRIMARY KEY (draft_id, id)");
    expect(draftChildIdentitySql).toContain("tool_draft_http_headers_pkey");
    expect(draftChildIdentitySql).toContain("assistant_draft_inline_tools_pkey");
  });
});


describe("Assistant draft external-contract migration invariants", () => {
  it("supports API-authored drafts while preserving one stable actor slot per Assistant", () => {
    expect(assistantDraftContractSql).toContain("ALTER COLUMN user_id DROP NOT NULL");
    expect(assistantDraftContractSql).toContain("ADD COLUMN actor_key text");
    expect(assistantDraftContractSql).toContain("assistant_drafts_assistant_actor_uidx");
    expect(assistantDraftContractSql).toContain("actor_key ~ '^api:.+'");
    expect(assistantDraftContractSql).toContain("assistant API draft createdBy must be null");
  });

  it("snapshots createdBy and makes baseVersion a durable write-once published-version fact", () => {
    expect(assistantDraftContractSql).toContain("ADD COLUMN created_by text");
    expect(assistantDraftContractSql).toContain("ADD COLUMN base_version_label text");
    expect(assistantDraftContractSql).toContain("assistant draft identity and creator metadata are immutable");
    expect(assistantDraftContractSql).toContain("assistant draft baseVersion is immutable");
    expect(assistantDraftContractSql).toContain("assistant draft baseVersion must reference a published assistant version");
    expect(assistantDraftContractSql).toContain("ON DELETE RESTRICT");
  });

  it("allows API-authored published versions without weakening publication immutability", () => {
    expect(assistantDraftContractSql).toContain("DROP CONSTRAINT assistant_versions_publication_pair_chk");
    expect(assistantDraftContractSql).toContain("assistant_versions_publication_actor_chk");
    expect(assistantDraftContractSql).toContain("published_by_user_id IS NULL OR published_at IS NOT NULL");
    expect(assistantDraftContractSql).toContain("publication metadata is immutable after first publish");
  });
});


describe("browser-session hardening migration invariants", () => {
  it("binds every session to an exact organization membership", () => {
    expect(authSessionsSql).toContain("FOREIGN KEY (org_id, user_id)");
    expect(authSessionsSql).toContain("REFERENCES organization_memberships(org_id, user_id)");
    expect(authSessionsSql).toContain("ON DELETE CASCADE");
  });

  it("makes revocation explainable and rejects impossible timestamp/security states", () => {
    expect(authSessionsSql).toContain("revoked_reason text");
    for (const reason of ["logout", "logout_all", "user_session_management", "organization_switch", "active_session_limit", "idle_expired", "absolute_expired"]) {
      expect(authSessionsSql).toContain(`'${reason}'`);
    }
    expect(authSessionsSql).toContain("auth_sessions_last_seen_window_chk");
    expect(authSessionsSql).toContain("auth_sessions_expiry_after_creation_chk");
    expect(authSessionsSql).toContain("auth_sessions_token_hash_shape_chk");
  });

  it("indexes both active expiry maintenance and bounded revoked-session retention", () => {
    expect(authSessionsSql).toContain("auth_sessions_user_active_created_idx");
    expect(authSessionsSql).toContain("auth_sessions_active_last_seen_idx");
    expect(authSessionsSql).toContain("auth_sessions_revoked_at_idx");
  });
});

describe("Call core migration invariants", () => {
  it("enforces tenant ownership for Assistants, phone numbers, and resolved published versions in SQL", () => {
    expect(callsSql).toMatch(/CREATE TABLE\s+calls\b/i);
    expect(callsSql).toContain("call assistant must be active and belong to the call organization");
    expect(callsSql).toContain("call phone number must be active and belong to the call organization");
    expect(callsSql).toContain("resolved assistant version must be a published version of the call assistant and organization");
    expect(callsSql).toContain("calls_requested_version_resolution_chk");
    expect(callsSql).toContain("calls_executable_resolution_chk");
  });

  it("keeps lifecycle history append-only, contiguous, and consistent with current state at commit", () => {
    expect(callsSql).toContain("call state transitions are append-only");
    expect(callsSql).toContain("call transition history must be contiguous");
    expect(callsSql).toContain("calls_transition_history_consistency_trigger");
    expect(callsSql).toContain("DEFERRABLE INITIALLY DEFERRED");
    expect(callsSql).toContain("call current status must match append-only transition history");
  });

  it("makes lifecycle timestamps state-bound/write-once and uses bigint micro-cost accounting", () => {
    expect(callsSql).toContain("cost_micros bigint NOT NULL DEFAULT 0");
    expect(callsSql).toContain("calls_ended_reason_pair_chk");
    expect(callsSql).toContain("calls_active_started_chk");
    expect(callsSql).toContain("call started_at is immutable once set");
    expect(callsSql).toContain("call ended_at is immutable once set");
    expect(callsSql).toContain("call ended_reason is immutable after termination");
  });
});

const callInboundTypeSql = await readFile(new URL("../../migrations/0012_call_type_inbound.sql", import.meta.url), "utf8");
const callDispatcherSql = await readFile(new URL("../../migrations/0013_call_query_dispatcher.sql", import.meta.url), "utf8");

describe("Call query/dispatcher migration invariants", () => {
  it("commits the inbound enum value in its own migration before later DDL uses it", () => {
    expect(callInboundTypeSql).toMatch(/ALTER TYPE\s+call_type\s+ADD VALUE IF NOT EXISTS\s+'inboundPhoneCall'/i);
    expect(callInboundTypeSql).not.toMatch(/CREATE TABLE|ALTER TABLE\s+calls/i);
    expect(callDispatcherSql).not.toMatch(/ALTER TYPE\s+call_type\s+ADD VALUE/i);
  });

  it("persists durable dispatcher state and concurrency leases rather than an in-memory authoritative queue", () => {
    for (const table of [
      "organization_concurrency_limits",
      "call_runtime_resolutions",
      "call_dispatch_jobs",
      "call_dispatch_attempts",
      "call_concurrency_leases",
    ]) expect(callDispatcherSql).toMatch(new RegExp(`CREATE TABLE\\s+${table}\\b`, "i"));
    expect(callDispatcherSql).toContain("concurrency_limit integer NOT NULL DEFAULT 10");
    expect(callDispatcherSql).toContain("lease_token_hash text NOT NULL");
    expect(callDispatcherSql).not.toMatch(/lease_token\s+text/i);
  });

  it("upgrades Call-Core scheduled/queued work instead of orphaning it", () => {
    expect(callDispatcherSql).toContain("ALTER TABLE calls DISABLE TRIGGER calls_identity_and_status_trigger");
    expect(callDispatcherSql).toMatch(/UPDATE calls[\s\S]*resolved_assistant_version_id = NULL[\s\S]*WHERE status = 'scheduled'/i);
    expect(callDispatcherSql).toMatch(/INSERT INTO call_dispatch_jobs[\s\S]*calldj_migrated_[\s\S]*status IN \('scheduled', 'queued'\)/i);
    expect(callDispatcherSql).toContain("'acalys-call-' || c.id");
  });

  it("enforces exact tenant/job/attempt/lease/runtime ownership and capacity in PostgreSQL", () => {
    expect(callDispatcherSql).toContain("validate_call_runtime_resolution");
    expect(callDispatcherSql).toContain("runtime resolution tool version must be an exact published version in the call organization");
    expect(callDispatcherSql).toContain("enforce_call_dispatch_job_identity");
    expect(callDispatcherSql).toContain("inbound call dispatch is not implemented in this phase");
    expect(callDispatcherSql).toContain("enforce_call_dispatch_attempt_identity");
    expect(callDispatcherSql).toContain("dispatch attempt sequence must be contiguous");
    expect(callDispatcherSql).toContain("enforce_call_concurrency_lease");
    expect(callDispatcherSql).toContain("organization concurrency limit reached");
    expect(callDispatcherSql).toContain("enforce_dispatch_job_commit_consistency");
    expect(callDispatcherSql).toContain("enforce_call_dispatch_presence_consistency");
    expect(callDispatcherSql).toContain("enforce_call_runtime_commit_consistency");
    expect(callDispatcherSql).toContain("reject_call_dispatch_history_delete");
    for (const trigger of [
      "call_runtime_resolutions_no_delete_trigger",
      "call_dispatch_jobs_no_delete_trigger",
      "call_dispatch_attempts_no_delete_trigger",
      "call_concurrency_leases_no_delete_trigger",
    ]) expect(callDispatcherSql).toContain(trigger);
  });

  it("requires job state and Call state to agree at commit and fails closed on missing dispatcher work", () => {
    expect(callDispatcherSql).toContain("pending/retry dispatch job requires a scheduled or queued call");
    expect(callDispatcherSql).toContain("leased/dispatched job requires an executable non-terminal call");
    expect(callDispatcherSql).toContain("terminal dispatch job requires an ended call");
    expect(callDispatcherSql).toContain("non-terminal web/outbound call must own exactly one durable dispatcher job");
    expect(callDispatcherSql).toContain("inbound call cannot own an outbound dispatcher job");
  });

  it("fails closed on expired-but-unrecovered capacity and cleans dispatcher ownership when a Call ends", () => {
    expect(callDispatcherSql).toMatch(/released_at IS NULL[\s\S]*organization concurrency limit reached/i);
    expect(callDispatcherSql).toContain("cleanup_dispatch_on_call_end");
    expect(callDispatcherSql).toContain("completed dispatch job requires a completed latest attempt and no active capacity lease");
    expect(callDispatcherSql).toContain("cancelled dispatch job requires no active capacity lease and a cancellation-compatible latest attempt");
  });

  it("allows active heartbeat expiry extension but prevents shortening/rewriting attempt ownership", () => {
    expect(callDispatcherSql).toContain("heartbeat cannot clear or shorten a dispatch attempt lease");
    expect(callDispatcherSql).toContain("only an active dispatch attempt heartbeat may extend lease expiry");
    expect(callDispatcherSql).toContain("heartbeat cannot shorten a concurrency lease");
  });

  it("allows scheduled pinned Calls to stay unresolved while executable Calls require an exact immutable resolution", () => {
    expect(callDispatcherSql).toContain("calls_requested_version_resolution_v2_chk");
    expect(callDispatcherSql).toMatch(/assistant_version_requested IS NULL[\s\S]*resolved_assistant_version_label IS NULL[\s\S]*resolved_assistant_version_label = assistant_version_requested/i);
    expect(callDispatcherSql).toContain("executable call must have one exact durable runtime resolution");
  });

  it("derives queryable customer phone and terminal duration from persisted truth", () => {
    expect(callDispatcherSql).toMatch(/customer_phone text GENERATED ALWAYS AS/i);
    expect(callDispatcherSql).toMatch(/duration_ms bigint GENERATED ALWAYS AS/i);
    expect(callDispatcherSql).toContain("started_at IS NULL OR ended_at IS NULL");
  });
});


describe("Phase 1B.2.1 dispatcher claim hardening migration invariants", () => {
  it("is a forward migration that leaves transaction ownership to the migration runner", () => {
    expect(dispatchClaimHardeningSql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im);
    expect(dispatchClaimHardeningSql).toContain("ALTER TABLE organization_concurrency_limits");
    expect(dispatchClaimHardeningSql).toContain("CREATE SEQUENCE IF NOT EXISTS call_dispatch_fairness_turn_seq");
  });

  it("makes capacity an authoritative serialized allocation-row invariant", () => {
    expect(dispatchClaimHardeningSql).toContain("active_lease_count integer NOT NULL DEFAULT 0");
    expect(dispatchClaimHardeningSql).toContain("active_lease_count >= 0 AND active_lease_count <= concurrency_limit");
    expect(dispatchClaimHardeningSql).toContain("SELECT concurrency_limit, active_lease_count");
    expect(dispatchClaimHardeningSql).toContain("FOR UPDATE");
    expect(dispatchClaimHardeningSql).toContain("SET active_lease_count = active_lease_count + 1");
    expect(dispatchClaimHardeningSql).toContain("SET active_lease_count = active_lease_count - 1");
    expect(dispatchClaimHardeningSql).toContain("organization active capacity counter must equal durable active lease rows");
    expect(dispatchClaimHardeningSql).toContain("DEFERRABLE INITIALLY DEFERRED");
  });

  it("uses monotonic sequence fairness rather than relying on equal wall clocks", () => {
    expect(dispatchClaimHardeningSql).toContain("last_dispatch_turn bigint NOT NULL DEFAULT 0");
    expect(dispatchClaimHardeningSql).toContain("call_dispatch_fairness_turn_seq");
    expect(dispatchClaimHardeningSql).toContain("NEW.last_dispatch_turn := nextval('call_dispatch_fairness_turn_seq')");
    expect(dispatchClaimHardeningSql).toContain("organization concurrency authority row cannot be deleted while its organization exists");
  });

  it("binds mutable job eligibility and capacity leases to the authoritative Call schedule", () => {
    expect(dispatchClaimHardeningSql).toContain("dispatch eligibility cannot precede the authoritative call schedule earliestAt");
    expect(dispatchClaimHardeningSql).toContain("pending/retry dispatch eligibility cannot extend beyond the authoritative call schedule latestAt");
    expect(dispatchClaimHardeningSql).toContain("capacity lease cannot be acquired before the authoritative call schedule earliestAt");
    expect(dispatchClaimHardeningSql).toContain("capacity lease cannot be acquired after the authoritative call schedule latestAt");
  });

  it("prevents durable pre-resolution and secret-shaped runtime snapshots", () => {
    expect(dispatchClaimHardeningSql).toContain("scheduled call must remain runtime-unresolved until dispatcher admission");
    expect(dispatchClaimHardeningSql).toContain("cannot harden dispatcher runtime admission while a scheduled Call already owns a runtime resolution");
    expect(dispatchClaimHardeningSql).toContain("runtime resolution tool entries may not contain executable configuration or secrets");
    expect(dispatchClaimHardeningSql).toContain("runtime resolution warnings may not contain executable configuration or secrets");
    expect(dispatchClaimHardeningSql).toContain("runtime resolution cannot be fabricated after a Call is terminal");
  });

  it("tightens new worker identities without invalidating historical 0013 worker labels", () => {
    expect(dispatchClaimHardeningSql).toContain("call_dispatch_attempts_worker_v2_chk");
    expect(dispatchClaimHardeningSql).toContain("call_concurrency_leases_worker_v2_chk");
    expect(dispatchClaimHardeningSql).toMatch(/worker_v2_chk[\s\S]*NOT VALID/i);
    expect(dispatchClaimHardeningSql).toContain("{0,127}");
  });

  it("keeps exhausted attempts out of nonterminal pending/retry states", () => {
    expect(dispatchClaimHardeningSql).toContain("attempt-exhausted dispatch work cannot remain pending or retry-wait");
  });
});

describe("Phase 1B.2.2 dispatcher database-clock authority migration invariants", () => {
  it("is a forward migration that leaves transaction ownership to the migration runner", () => {
    expect(dispatchDatabaseClockAuthoritySql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im);
    expect(dispatchDatabaseClockAuthoritySql).toContain(
      "CREATE OR REPLACE FUNCTION enforce_dispatch_attempt_lease_renewal()",
    );
    expect(dispatchDatabaseClockAuthoritySql).toContain(
      "CREATE OR REPLACE FUNCTION enforce_dispatch_capacity_lease_renewal()",
    );
    expect(dispatchDatabaseClockAuthoritySql).not.toMatch(/\b(DROP|CREATE)\s+TRIGGER\b/i);
  });

  it("evaluates expiry from the PostgreSQL wall clock inside each row-lock trigger invocation", () => {
    expect(dispatchDatabaseClockAuthoritySql.match(/authority_now timestamptz := clock_timestamp\(\)/g)).toHaveLength(2);
    expect(dispatchDatabaseClockAuthoritySql).not.toContain("statement_timestamp()");
    expect(dispatchDatabaseClockAuthoritySql).toMatch(
      /OLD\.lease_expires_at <= authority_now[\s\S]*OLD\.expires_at <= authority_now/i,
    );
  });

  it("publishes stable, distinct SQLSTATE constraint contracts for expired renewals", () => {
    expect(dispatchDatabaseClockAuthoritySql.match(/ERRCODE = '23514'/g)).toHaveLength(3);
    expect(dispatchDatabaseClockAuthoritySql).toContain(
      "CONSTRAINT = 'call_dispatch_attempts_expired_lease_renewal_chk'",
    );
    expect(dispatchDatabaseClockAuthoritySql).toContain(
      "DETAIL = 'dispatch_clock_authority=postgresql; lease_kind=attempt; operation=renew'",
    );
    expect(dispatchDatabaseClockAuthoritySql).toContain(
      "CONSTRAINT = 'call_concurrency_leases_expired_lease_renewal_chk'",
    );
    expect(dispatchDatabaseClockAuthoritySql).toContain(
      "DETAIL = 'dispatch_clock_authority=postgresql; lease_kind=capacity; operation=renew'",
    );
  });

  it("preserves the deferred attempt/capacity expiry consistency authority", () => {
    expect(dispatchDatabaseClockAuthoritySql).toContain("enforce_dispatch_lease_expiry_consistency()");
    expect(dispatchDatabaseClockAuthoritySql).not.toMatch(/DROP\s+(FUNCTION|TRIGGER).*lease_expiry_consistency/i);
  });
});


describe("current implemented-scope hardening migration invariants", () => {
  it("is a forward migration owned by the migration runner and does not rewrite older files", () => {
    expect(currentScopeHardeningSql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/im);
    expect(currentScopeHardeningSql).toContain("Current-scope production hardening");
  });

  it("serializes active soft-delete relationships at the database boundary", () => {
    expect(currentScopeHardeningSql).toMatch(/FROM assistant_folders[\s\S]*deleted_at IS NULL[\s\S]*FOR SHARE/i);
    expect(currentScopeHardeningSql).toMatch(/FROM assistants[\s\S]*deleted_at IS NULL[\s\S]*FOR SHARE/i);
  });

  it("makes session, API-key, and idempotency security lifecycles terminal or write-once", () => {
    expect(currentScopeHardeningSql).toContain("revoked auth sessions are immutable");
    expect(currentScopeHardeningSql).toContain("auth session identity and absolute lifetime are immutable");
    expect(currentScopeHardeningSql).toContain("revoked api keys are immutable");
    expect(currentScopeHardeningSql).toContain("api key identity and secret material are immutable");
    expect(currentScopeHardeningSql).toContain("idempotency reservation identity is immutable");
    expect(currentScopeHardeningSql).toContain("idempotency response body is write-once");
  });

  it("fences outbox ownership by a claim generation and consumes attempts at claim time", () => {
    expect(currentScopeHardeningSql).toContain("ADD COLUMN claim_generation bigint NOT NULL DEFAULT 0");
    expect(currentScopeHardeningSql).toContain("claim_generation = attempts");
    expect(currentScopeHardeningSql).toContain("NEW.attempts := OLD.attempts + 1");
    expect(currentScopeHardeningSql).toContain("NEW.claim_generation := OLD.claim_generation + 1");
    expect(currentScopeHardeningSql).toContain("outbox_events_initial_lease_future_chk");
    expect(currentScopeHardeningSql).toContain("terminal outbox events are immutable");
  });

  it("normalizes historical outbox attempts from append-only delivery evidence without double-counting a processing attempt", () => {
    expect(currentScopeHardeningSql).toContain("LEFT JOIN webhook_deliveries");
    expect(currentScopeHardeningSql).toContain("COALESCE(max(d.attempt), 0)");
    expect(currentScopeHardeningSql).toMatch(/o\.attempts \+ CASE WHEN o\.state = 'processing' THEN 1 ELSE 0 END/i);
  });

  it("makes durable-job execution intent immutable and lease acquisition budgeted/live", () => {
    expect(currentScopeHardeningSql).toContain("durable job identity and execution intent are immutable");
    expect(currentScopeHardeningSql).toContain("durable_jobs_claim_budget_chk");
    expect(currentScopeHardeningSql).toContain("durable_jobs_initial_lease_future_chk");
    expect(currentScopeHardeningSql).toContain("durable job claim must increment attempts exactly once");
    expect(currentScopeHardeningSql).toContain("terminal durable jobs are immutable");
  });

});

describe("Phase 3A.1A credential family/provider/kind migration invariants", () => {
  it("classifies existing credentials by DEFAULT rather than inferring identity from customer strings", () => {
    // The only writer was the Server Configuration flow, so every existing row is an OAuth2
    // server-auth credential and the DEFAULT describes that population exactly. A backfill
    // that read names, URLs or secret contents would be guessing at identity.
    expect(credentialFamilySql).toContain("ADD COLUMN family text NOT NULL DEFAULT 'server_auth'");
    expect(credentialFamilySql).toContain("ADD COLUMN provider_key text NOT NULL DEFAULT 'custom-http'");
    expect(credentialFamilySql).toContain("ADD COLUMN kind text NOT NULL DEFAULT 'oauth2'");
    expect(credentialFamilySql).not.toMatch(/UPDATE\s+organization_credentials/i);
    expect(credentialFamilySql).not.toMatch(/\bLIKE\b|\bILIKE\b/i);
  });

  it("reserves the synthetic custom-http provider to the server_auth family in both directions", () => {
    // Without this a provider key could be stored as server_auth and would then pass the
    // Runtime Server eligibility filter -- the precise confusion the migration exists to
    // prevent -- and a server-auth row could impersonate a real provider.
    expect(credentialFamilySql).toContain("organization_credentials_family_provider_chk");
    expect(credentialFamilySql).toContain("(family = 'server_auth' AND provider_key = 'custom-http')");
    expect(credentialFamilySql).toContain("(family = 'provider' AND provider_key <> 'custom-http')");
    expect(credentialFamilySql).toContain("organization_credentials_family_chk");
    expect(credentialFamilySql).toContain("organization_credentials_kind_chk");
  });

  it("moves OAuth2 field requirements from the columns to the kind rather than merely relaxing them", () => {
    // Dropping NOT NULL alone would let an OAuth2 row be stored without the token endpoint
    // it needs, so the requirement has to reappear keyed on kind.
    expect(credentialFamilySql).toContain("ALTER COLUMN token_url DROP NOT NULL");
    expect(credentialFamilySql).toContain("ALTER COLUMN client_id DROP NOT NULL");
    expect(credentialFamilySql).toContain("ALTER COLUMN scope DROP NOT NULL");
    expect(credentialFamilySql).toContain("organization_credentials_kind_shape_chk");
    expect(credentialFamilySql).toMatch(/WHEN 'hmac'\s+THEN token_url IS NULL AND client_id IS NULL AND scope IS NULL/);
    expect(credentialFamilySql).toMatch(/WHEN 'bearer' THEN token_url IS NULL AND client_id IS NULL AND scope IS NULL/);
    // An unlisted kind must fail the shape check rather than fall through as satisfied.
    expect(credentialFamilySql).toContain("ELSE false");
    // With the column nullable, the old DEFAULT '' would make "absent" and "configured as
    // empty" indistinguishable on the kinds that have no scope.
    expect(credentialFamilySql).toContain("ALTER COLUMN scope DROP DEFAULT");
  });

  it("restates the client_id length check instead of leaving it resting on three-valued logic", () => {
    expect(credentialFamilySql).toContain("DROP CONSTRAINT IF EXISTS organization_credentials_client_id_check");
    expect(credentialFamilySql).toContain("organization_credentials_client_id_chk");
    expect(credentialFamilySql).toContain("client_id IS NULL");
  });

  it("validates a provider credential against the catalogue by relation, on insert and on re-parenting", () => {
    // A CHECK may not query another table, so this has to be a trigger; keying it on the
    // catalogue rather than a literal list means adding a provider needs no migration here.
    expect(credentialFamilySql).toContain("acalys_credential_provider_is_known");
    expect(credentialFamilySql).toContain("FROM provider_catalog_entries");
    expect(credentialFamilySql).toContain("organization_credentials_provider_known_trigger");
    expect(credentialFamilySql).toMatch(/BEFORE INSERT OR UPDATE OF family, provider_key ON organization_credentials/);
    expect(credentialFamilySql).toContain("ERRCODE = '23514'");
  });

  it("indexes eligibility on plain columns so filtering never requires decrypting a secret", () => {
    expect(credentialFamilySql).toContain("organization_credentials_org_family_kind_idx");
    expect(credentialFamilySql).toMatch(/\(org_id, family, kind\)/);
    expect(credentialFamilySql).toContain("WHERE deleted_at IS NULL");
  });

  it("leaves transaction ownership to the migration runner", () => {
    expect(credentialFamilySql).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(credentialFamilySql).not.toMatch(/COMMIT\s*;\s*$/im);
  });
});

describe("Phase 3B.1 squad composition migration invariants", () => {
  it("makes a cross-organization Squad impossible to store, not merely rejected by a service", () => {
    // Every relationship a Squad has is org-scoped by composite foreign key, so direct SQL
    // cannot assemble one across organizations either.
    expect(squadCompositionSql).toContain("squad_members_squad_org_fk");
    expect(squadCompositionSql).toMatch(/FOREIGN KEY \(org_id, squad_id\) REFERENCES squads\(org_id, id\)/);
    expect(squadCompositionSql).toContain("squad_members_assistant_org_fk");
    expect(squadCompositionSql).toMatch(/FOREIGN KEY \(org_id, assistant_id\) REFERENCES assistants\(org_id, id\)/);
    expect(squadCompositionSql).toContain("squad_handoff_destinations_assistant_org_fk");
    expect(squadCompositionSql).toMatch(/FOREIGN KEY \(org_id, to_assistant_id\) REFERENCES assistants\(org_id, id\)/);
  });

  it("keeps composition relational and only configuration as JSON", () => {
    // Members and handoffs are relationships and must be enforceable; overrides and variables
    // carry none, so normalising them would buy nothing the JSON does not already give.
    expect(squadCompositionSql).toMatch(/CREATE TABLE squad_members/);
    expect(squadCompositionSql).toMatch(/CREATE TABLE squad_handoff_tools/);
    expect(squadCompositionSql).toMatch(/CREATE TABLE squad_handoff_destinations/);
    expect(squadCompositionSql).toContain("ADD COLUMN overrides jsonb");
    expect(squadCompositionSql).toContain("ADD COLUMN variables jsonb");
    // Shape-checked rather than trusted, so a scalar cannot be stored where an object belongs.
    expect(squadCompositionSql).toContain("squads_overrides_object_chk");
    expect(squadCompositionSql).toContain("squads_variables_array_chk");
  });

  it("persists the canvas arrangement, which is what was being discarded", () => {
    expect(squadCompositionSql).toContain("canvas_x double precision");
    expect(squadCompositionSql).toContain("canvas_y double precision");
  });

  it("restricts a handoff to a member of the same Squad, by trigger", () => {
    // Org scoping alone still allows a handoff to an Assistant this Squad does not contain,
    // which no runtime could execute. A CHECK cannot express it -- the answer is in two other
    // tables -- so it is a trigger.
    expect(squadCompositionSql).toContain("acalys_squad_handoff_targets_member");
    expect(squadCompositionSql).toContain("squad_handoff_destinations_member_trigger");
    expect(squadCompositionSql).toMatch(/BEFORE INSERT OR UPDATE OF handoff_tool_id, to_member_name, destination_kind/);
    expect(squadCompositionSql).toContain("ERRCODE = '23514'");
  });

  it("requires the entry Assistant to be a member, deferred so creation can be one transaction", () => {
    // A Squad and its first member are created together, so an immediate check would fail on
    // the Squad's own INSERT before the member exists.
    expect(squadCompositionSql).toContain("acalys_squad_entry_is_member");
    expect(squadCompositionSql).toContain("CREATE CONSTRAINT TRIGGER squads_entry_is_member_trigger");
    expect(squadCompositionSql).toContain("DEFERRABLE INITIALLY DEFERRED");
  });

  it("backfills existing Squads deterministically, inferring nothing", () => {
    // Existing Squads predate membership, so the deferred trigger would block their next
    // update. They are given the entry Assistant they already name -- derived from a column,
    // not guessed from a name or a URL.
    expect(squadCompositionSql).toMatch(/INSERT INTO squad_members[\s\S]*FROM squads s/);
    expect(squadCompositionSql).toContain("ON CONFLICT (squad_id, assistant_id) DO NOTHING");
    // Comments stripped first: the assertion is about SQL doing pattern matching, and the
    // English word "like" in a sentence is not that. Checking the raw text made the rule fire
    // on prose, which is the kind of false positive that gets a real rule deleted.
    const statementsOnly = squadCompositionSql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--") && !line.trimStart().startsWith("*"))
      .join("\n");
    expect(statementsOnly).not.toMatch(/\bLIKE\b|\bILIKE\b/i);
  });

  it("gives a Squad a revision, because two people editing one canvas is the ordinary case", () => {
    expect(squadCompositionSql).toContain("ADD COLUMN revision integer NOT NULL DEFAULT 1");
    expect(squadCompositionSql).toContain("squads_revision_positive_chk");
  });

  it("leaves transaction ownership to the migration runner", () => {
    expect(squadCompositionSql).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(squadCompositionSql).not.toMatch(/COMMIT\s*;\s*$/im);
  });

  it("supports a transient member, which has no Assistant row to reference", () => {
    // A Squad may contain an Assistant defined inline. Requiring `assistant_id` would make
    // that unrepresentable, so it is nullable and exclusive with the inline definition.
    expect(squadCompositionSql).toContain("transient_assistant jsonb");
    expect(squadCompositionSql).toContain("squad_members_saved_or_transient_chk");
    expect(squadCompositionSql).toMatch(/assistant_id IS NOT NULL AND transient_assistant IS NULL/);
    expect(squadCompositionSql).toMatch(/assistant_id IS NULL AND transient_assistant IS NOT NULL/);
  });

  it("addresses members by name, so a transient member can be handed off to", () => {
    // A handoff cannot point at an Assistant id that does not exist. Names belong to the
    // MEMBERSHIP and are unique per Squad for the same reason Assistant ids are.
    expect(squadCompositionSql).toContain("member_name text NOT NULL");
    expect(squadCompositionSql).toContain("squad_members_squad_name_uidx");
    expect(squadCompositionSql).toMatch(/m\.member_name = NEW\.to_member_name/);
  });

  it("gives a member its own overrides, distinct from the Squad-wide ones", () => {
    // One member getting a different voice must not mean editing the Assistant every other
    // Squad also uses.
    expect(squadCompositionSql).toContain("assistant_overrides jsonb");
    expect(squadCompositionSql).toContain("squad_members_overrides_object_chk");
  });

  it("carries the handoff plans a multi-agent conversation needs", () => {
    // Context surviving a handoff is the point of a Squad, so how much survives is a stored
    // setting rather than an implementation detail.
    for (const column of [
      "messages jsonb",
      "rejection_plan jsonb",
      "context_engineering_plan jsonb",
      "variable_extraction_plan jsonb",
    ]) {
      expect(squadCompositionSql).toContain(column);
    }
  });

  it("models the three destination kinds explicitly and lets each carry only its own fields", () => {
    // Inferring the kind from which column happens to be populated would allow a destination
    // that names a member AND a server AND a Squad, with nothing saying which one wins.
    expect(squadCompositionSql).toContain("squad_handoff_destinations_kind_chk");
    expect(squadCompositionSql).toMatch(/destination_kind IN \('member', 'dynamic', 'squad'\)/);
    expect(squadCompositionSql).toContain("squad_handoff_destinations_shape_chk");
    expect(squadCompositionSql).toContain("squad_handoff_destinations_squad_org_fk");
    // An unlisted kind fails the shape check rather than falling through as satisfied.
    expect(squadCompositionSql).toMatch(/ELSE false/);
  });
});

describe("provider credential migration (0057)", () => {
  it("leaves transaction ownership to the migration runner", () => {
    expect(providerCredentialsSql).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(providerCredentialsSql).not.toMatch(/COMMIT\s*;/i);
  });

  it("admits the two provider categories the catalogue had no room for", () => {
    // The dashboard already rendered Cloud and Observability sections against a kind CHECK
    // that admitted neither, so those providers had nowhere to live.
    expect(providerCredentialsSql).toMatch(/kind IN \('transcriber', 'model', 'voice', 'phone', 'cloud', 'observability'\)/);
  });

  it("defaults accepts_credential to false so a provider cannot become credential-bearing by omission", () => {
    expect(providerCredentialsSql).toMatch(/ADD COLUMN accepts_credential boolean NOT NULL DEFAULT false/);
  });

  it("makes the credential families structurally disjoint in kind as well as provider", () => {
    // Defence in depth behind 0031's family/provider CHECK: no row can be both a plausible
    // provider key and a plausible customer-server credential, so one mis-read of `family`
    // cannot let a provider key authenticate an outbound request to a customer's server.
    expect(providerCredentialsSql).toContain("organization_credentials_family_kind_chk");
    expect(providerCredentialsSql).toMatch(/family = 'server_auth' AND kind IN \('oauth2', 'hmac', 'bearer'\)/);
    expect(providerCredentialsSql).toMatch(/family = 'provider' AND kind = 'api_key'/);
  });

  it("keeps a provider key free of OAuth2 endpoint configuration", () => {
    expect(providerCredentialsSql).toMatch(/WHEN 'api_key' THEN token_url IS NULL AND client_id IS NULL AND scope IS NULL/);
  });

  it("keeps the provider-only columns inert for a server-auth credential", () => {
    // Otherwise a server-auth row could be marked default for a provider it does not belong
    // to, or carry verification state that nothing ever set.
    expect(providerCredentialsSql).toContain("organization_credentials_server_auth_shape_chk");
  });

  it("allows exactly one default credential per organization per provider", () => {
    // Enforced by index rather than by service code, so "which key does this Call use?" can
    // never have two answers.
    expect(providerCredentialsSql).toMatch(
      /CREATE UNIQUE INDEX organization_credentials_provider_default_uidx[\s\S]*?WHERE family = 'provider' AND is_default AND deleted_at IS NULL/,
    );
  });

  it("requires a provider credential to name a provider that accepts one", () => {
    // 0031 checked only that the provider EXISTS. Every carrier exists too, so without the
    // accepts_credential predicate a direct-SQL writer could duplicate carrier secrets that
    // already live encrypted and number-bound in the Phone Number domain.
    expect(providerCredentialsSql).toMatch(/FROM provider_catalog_entries p[\s\S]*?AND p\.accepts_credential/);
  });

  it("makes every verification status internally consistent", () => {
    expect(providerCredentialsSql).toMatch(/verification_status IN \('unverified', 'verified', 'failed'\)/);
    expect(providerCredentialsSql).toContain("organization_credentials_verification_shape_chk");
    // A verified row must record when; a failed row must record why.
    expect(providerCredentialsSql).toMatch(/WHEN 'verified'\s+THEN verified_at IS NOT NULL AND verification_failure_code IS NULL/);
    expect(providerCredentialsSql).toMatch(/WHEN 'failed'\s+THEN verified_at IS NULL AND verification_failure_code IS NOT NULL/);
  });

  it("bounds the failure code so an upstream body cannot be stored in it", () => {
    expect(providerCredentialsSql).toMatch(/verification_failure_code ~ '\^\[a-z\]\[a-z0-9_\]\{0,62\}\$'/);
  });

  it("binds secret_version to real secret changes in both directions", () => {
    // A version that could advance without a new secret would misattribute; a secret replaced
    // without advancing the version would leave every attribution record pointing at a secret
    // that no longer exists.
    expect(providerCredentialsSql).toContain("credential secret_version cannot regress");
    expect(providerCredentialsSql).toContain("credential secret_version advanced without replacing the secret");
    expect(providerCredentialsSql).toContain("credential secret replaced without advancing secret_version");
    // ...with the one exemption that keeps ENCRYPTION KEY rotation working: re-encrypting the
    // same plaintext under a new key changes the ciphertext while the secret does not.
    expect(providerCredentialsSql).toMatch(/NEW\.key_version IS DISTINCT FROM OLD\.key_version[\s\S]*?NEW\.secret_rotated_at = OLD\.secret_rotated_at/);
    expect(providerCredentialsSql).toContain("CREATE TRIGGER organization_credentials_secret_version_trigger");
  });

  it("adds the managed voice row the catalogue never had, and de-lists the superseded one", () => {
    // `acalys` was selectable in the Assistant schema and executable by ProviderVoiceAdapter
    // while absent from the catalogue; `vapi` was catalogued while no adapter drove it.
    expect(providerCredentialsSql).toContain("'provider_voice_acalys'");
    expect(providerCredentialsSql).toMatch(/SET enabled = false[\s\S]*?WHERE id = 'provider_voice_vapi'/);
  });

  it("re-runs safely against a database that already has the new catalogue rows", () => {
    expect(providerCredentialsSql).toContain("ON CONFLICT (kind, provider_key) DO NOTHING");
  });
});

describe("frozen provider account migration (0058)", () => {
  it("leaves transaction ownership to the migration runner", () => {
    expect(callProviderAccountSql).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(callProviderAccountSql).not.toMatch(/COMMIT\s*;/i);
  });

  it("defaults to empty so a Call admitted before this column stays valid", () => {
    // The resolutions table is immutable, so historical rows can never be backfilled. An empty
    // array is the honest record of "this Call was admitted before accounts were decided".
    expect(callProviderAccountSql).toMatch(/ADD COLUMN provider_credentials jsonb NOT NULL DEFAULT '\[\]'::jsonb/);
  });

  it("keeps credential material impossible to store, by closed allowlist", () => {
    // The same construction `tool_versions` uses, for the same reason: this record answers
    // "which account did this Call bill", and being careful in the writing service is not the
    // same as making the wrong thing unstorable.
    expect(callProviderAccountSql).toMatch(/key_name NOT IN \('providerKey', 'source', 'credentialId', 'secretVersion', 'platformAccount'\)/);
    expect(callProviderAccountSql).toContain("may not contain credential material");
    // The allowlist above is the guarantee. This is the second half: the validator never READS
    // a secret column either, so there is no path by which material could be copied into the
    // frozen row even if the allowlist were widened. (Asserted on the column prefix rather than
    // on words like "ciphertext", which legitimately appear in the migration's own prose
    // explaining why they are absent.)
    expect(callProviderAccountSql).not.toContain("client_secret");
  });

  it("verifies an organization reference against the credential rather than trusting it", () => {
    // Otherwise a resolution naming another tenant's credential, a deleted one, a server-auth
    // one, or one belonging to a different provider would be storable by anything that can
    // write this table.
    expect(callProviderAccountSql).toMatch(/FROM organization_credentials WHERE id = entry ->> 'credentialId'/);
    expect(callProviderAccountSql).toMatch(/credential_org <> NEW\.org_id/);
    expect(callProviderAccountSql).toMatch(/credential_family <> 'provider'/);
    expect(callProviderAccountSql).toMatch(/credential_deleted IS NOT NULL/);
  });

  it("refuses to admit a Call against a credential the provider rejected", () => {
    expect(callProviderAccountSql).toMatch(/credential_verification = 'failed'/);
    expect(callProviderAccountSql).toContain("cannot be admitted against a provider credential the provider rejected");
  });

  it("checks the recorded secret version against the credential, so it is evidence", () => {
    expect(callProviderAccountSql).toMatch(/credential_secret_version IS DISTINCT FROM \(entry ->> 'secretVersion'\)::integer/);
  });

  it("keeps the two sources structurally exclusive", () => {
    // A platform entry that also carried a credential id would make "which account" ambiguous
    // on an immutable row that can never be corrected.
    expect(callProviderAccountSql).toContain("an organization provider account must not name a platform account");
    expect(callProviderAccountSql).toContain("a platform provider account must not reference an organization credential");
    expect(callProviderAccountSql).toMatch(/entry ->> 'platformAccount' NOT IN \('openai', 'deepgram'\)/);
  });

  it("names one account per provider", () => {
    expect(callProviderAccountSql).toContain("names a provider account twice");
  });

  it("pins the new warning message exactly, like the two before it", () => {
    // The warnings array is a closed allowlist of code AND message, so it cannot become a
    // free-text channel on a row nothing can ever update.
    expect(callProviderAccountSql).toContain("'PROVIDER_CREDENTIAL_UNVERIFIED'");
    expect(callProviderAccountSql).toContain("This Call was admitted against a provider credential that has not been verified against its provider.");
  });

  it("replaces the validator in place rather than adding a second one", () => {
    // Two validators on one table raises an ordering question that has no good answer.
    expect(callProviderAccountSql).toContain("CREATE OR REPLACE FUNCTION validate_call_runtime_resolution()");
    expect(callProviderAccountSql).not.toMatch(/CREATE TRIGGER/i);
  });

  it("keeps every rule the previous validator enforced", () => {
    // CREATE OR REPLACE swaps the whole body, so anything omitted here is silently repealed.
    for (const preserved of [
      "call runtime resolutions are immutable",
      "runtime resolution cannot be removed from an executable call",
      "runtime resolution must belong to the exact call organization and assistant",
      "runtime resolution cannot be fabricated after a Call is terminal",
      "runtime resolution assistant version must be an exact published version of the call assistant",
      "runtime resolution must match the version already recorded on the call",
      "runtime resolution contains duplicate tool ids",
      "runtime resolution tool entries may not contain executable configuration or secrets",
      "a pinned runtime resolution must record the requested label",
      "runtime resolution configHash must equal the resolved tool version snapshot hash",
      "LEGACY_ASSISTANT_VERSION_TOOL_SELECTIONS_UNVERSIONED",
      "LEGACY_CALL_RUNTIME_REHYDRATED",
    ]) {
      expect(callProviderAccountSql, preserved).toContain(preserved);
    }
  });
});

describe("tool version header re-encryption migration (0059)", () => {
  it("leaves transaction ownership to the migration runner", () => {
    expect(toolHeaderRotationSql).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(toolHeaderRotationSql).not.toMatch(/COMMIT\s*;/i);
  });

  it("keeps every column that is not part of an envelope immutable", () => {
    // The rule these rows exist under is unchanged: a published secret may not be rewritten in
    // place. Only the fields a re-encryption touches are now movable.
    for (const column of ["id", "org_id", "tool_id", "version_id", "name", "position", "created_at"]) {
      expect(toolHeaderRotationSql, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
  });

  it("keeps the published envelope hash immutable", () => {
    // It is the one remaining thing binding a row to the version snapshot that published it,
    // so a rotation moving it would destroy the comparison the runtime still makes.
    expect(toolHeaderRotationSql).toContain("NEW.encrypted_value_hash IS DISTINCT FROM OLD.encrypted_value_hash");
  });

  it("permits an envelope rewrite ONLY when the key version actually changes", () => {
    // Without this, an attacker holding the key could re-seal their own value under the same
    // key version -- which is exactly the in-place secret swap the original rule prevented.
    expect(toolHeaderRotationSql).toContain("NEW.key_version IS NOT DISTINCT FROM OLD.key_version");
    expect(toolHeaderRotationSql).toContain("may only be rewritten by a key rotation");
  });

  it("replaces the function in place rather than dropping the trigger", () => {
    // No window in which these rows are writable.
    expect(toolHeaderRotationSql).toContain("CREATE OR REPLACE FUNCTION enforce_tool_version_header_immutable()");
    expect(toolHeaderRotationSql).not.toMatch(/DROP TRIGGER/i);
    expect(toolHeaderRotationSql).not.toMatch(/CREATE TRIGGER/i);
  });
});

describe("frozen tool call routes migration (0091)", () => {
  it("replaces the validator in place rather than adding a second one", () => {
    expect(toolCallRoutesSql).toContain("CREATE OR REPLACE FUNCTION validate_call_runtime_resolution()");
    expect(toolCallRoutesSql).not.toMatch(/CREATE TRIGGER/i);
  });

  it("admits a route as exactly a known destination and a URL hash, never a URL", () => {
    expect(toolCallRoutesSql).toContain("'selectionMode', 'requestedVersion', 'configHash', 'route'");
    expect(toolCallRoutesSql).toContain("('tool', 'assistant_runtime_server', 'phone_number_server')");
    expect(toolCallRoutesSql).toContain("'^[0-9a-f]{64}$'");
    expect(toolCallRoutesSql).toContain("jsonb_object_keys(entry -> 'route')) <> 2");
    expect(toolCallRoutesSql).toContain("a phone number tool route requires a Call placed through a phone number");
  });

  it("lets a phone number server subscribe without admitting any other new key", () => {
    // Replaced in place: the constraint calls the function, so no window is left unchecked.
    expect(toolCallRoutesSql).toContain("CREATE OR REPLACE FUNCTION acalys_phone_number_server_is_valid(config jsonb)");
    expect(toolCallRoutesSql).toContain("CASE WHEN config ? 'messages' THEN 5 ELSE 4 END");
    expect(toolCallRoutesSql).toContain("jsonb_array_length(config -> 'messages') <= 100");
    // A subscription with no destination is a promise nothing can keep.
    expect(toolCallRoutesSql).toContain("jsonb_array_length(config -> 'messages') = 0 OR config ->> 'url' <> ''");
    // 0071's floor, still whole.
    for (const preserved of [
      "AND NOT acalys_is_forbidden_literal_host(acalys_url_host(config ->> 'url'))",
      "(config ->> 'timeoutSeconds')::numeric BETWEEN 1 AND 300",
      "jsonb_array_length(config -> 'headerNames') <= 25",
      "(config -> 'networkPolicy' ->> 'staticEgressEnabled')::boolean = false",
    ]) {
      expect(toolCallRoutesSql, preserved).toContain(preserved);
    }
  });

  it("keeps every rule the previous validator enforced", () => {
    // CREATE OR REPLACE swaps the whole body, so anything omitted here is silently repealed.
    for (const preserved of [
      "call runtime resolutions are immutable",
      "runtime resolution cannot be removed from an executable call",
      "runtime resolution must belong to the exact call organization and assistant",
      "runtime resolution cannot be fabricated after a Call is terminal",
      "runtime resolution assistant version must be an exact published version of the call assistant",
      "runtime resolution must match the version already recorded on the call",
      "runtime resolution contains duplicate tool ids",
      "runtime resolution tool entries may not contain executable configuration or secrets",
      "a pinned runtime resolution must record the requested label",
      "runtime resolution configHash must equal the resolved tool version snapshot hash",
      "runtime resolution provider entries may not contain credential material",
      "runtime resolution secretVersion must equal the credential secret version at admission",
      "a Call cannot be admitted against a provider credential the provider rejected",
      "LEGACY_ASSISTANT_VERSION_TOOL_SELECTIONS_UNVERSIONED",
      "LEGACY_CALL_RUNTIME_REHYDRATED",
      "PROVIDER_CREDENTIAL_UNVERIFIED",
    ]) {
      expect(toolCallRoutesSql, preserved).toContain(preserved);
    }
  });
});


describe("durable async Tool executions migration (0092)", () => {
  it("holds an async execution to the owner's 300 second ceiling, measured from acceptance", () => {
    expect(toolExecutionsSql).toContain("deadline_at > accepted_at AND deadline_at <= accepted_at + interval '300 seconds'");
    expect(toolExecutionsSql).toContain("CHECK (state IN ('accepted', 'dispatching', 'succeeded', 'failed', 'timed_out'))");
    // One dispatch: retries are a later, explicit policy.
    expect(toolExecutionsSql).toContain("CHECK (attempts BETWEEN 0 AND 1)");
    // A repeated model call id is the same execution, never a second one.
    expect(toolExecutionsSql).toContain("UNIQUE (call_id, tool_call_id)");
  });

  it("keeps the request only while work is live, and never a partial envelope", () => {
    expect(toolExecutionsSql).toContain("(state IN ('accepted', 'dispatching') AND request_ciphertext IS NOT NULL AND completed_at IS NULL)");
    expect(toolExecutionsSql).toContain("state IN ('succeeded', 'failed', 'timed_out') AND request_ciphertext IS NULL AND completed_at IS NOT NULL");
    expect(toolExecutionsSql).toContain("tool_executions_request_envelope_chk");
    expect(toolExecutionsSql).toContain("(state = 'dispatching' AND worker_id IS NOT NULL AND lease_token_hash IS NOT NULL AND lease_expires_at IS NOT NULL)");
  });

  it("stores no destination, header or credential, and outcome codes only from a closed vocabulary", () => {
    for (const column of ["url text", "headers", "credential_id", "signing_secret"]) {
      expect(toolExecutionsSql.split("CREATE TABLE tool_executions")[1]!.split(");")[0], column).not.toContain(column);
    }
    expect(toolExecutionsSql).toContain("'delivered', 'http_status', 'unreachable', 'tool_reported_error', 'invalid_response'");
    expect(toolExecutionsSql).toContain("'deadline_exceeded', 'destination_unresolvable', 'request_unreadable', 'executor_lost'");
  });

  it("admits the async Tool log events and a reserved detached attempt, and nothing else new", () => {
    expect(toolExecutionsSql).toContain("'tool.execution.accepted',");
    expect(toolExecutionsSql).toContain("'tool.execution.timed_out',");
    expect(toolExecutionsSql).toContain("CHECK (execution_attempt BETWEEN 1 AND 1001)");
  });
});


describe("async Tool execution retries migration (0093)", () => {
  it("widens the attempt count to one dispatch plus at most ten retries, in place", () => {
    expect(toolExecutionRetriesSql).toContain("DROP CONSTRAINT tool_executions_attempts_chk");
    expect(toolExecutionRetriesSql).toContain("CHECK (attempts BETWEEN 0 AND 11)");
    expect(toolExecutionRetriesSql).not.toMatch(/CREATE TABLE|DROP TABLE/i);
  });
});

describe("telephony provider accounts migration (0103)", () => {
  it("creates a tenant/provider-bound account identity for future phone-number foreign keys", () => {
    expect(telephonyProviderAccountsSql).toContain("CREATE TABLE telephony_provider_accounts");
    expect(telephonyProviderAccountsSql).toContain("FOREIGN KEY (catalog_kind, provider_key)");
    expect(telephonyProviderAccountsSql).toContain("UNIQUE (org_id, id, provider_key)");
    expect(telephonyProviderAccountsSql).toContain("telephony_provider_accounts_org_provider_name_uidx");
  });

  it("requires a complete encrypted envelope while active and no envelope after deletion", () => {
    expect(telephonyProviderAccountsSql).toContain("telephony_provider_accounts_secret_lifecycle_chk");
    expect(telephonyProviderAccountsSql).toContain("deleted_at IS NULL");
    expect(telephonyProviderAccountsSql).toContain("encryption_key_version > 0");
    expect(telephonyProviderAccountsSql).toContain("deleted_at IS NOT NULL");
    expect(telephonyProviderAccountsSql).toContain("secret_ciphertext IS NULL");
  });

  it("binds secret versions to real rotations without confusing master-key re-encryption", () => {
    for (const invariant of [
      "secret_version cannot regress",
      "secret_version cannot skip",
      "secret_version advanced without replacing the secret",
      "secret replaced without advancing secret_version",
      "secret_rotated_at changed without rotation",
    ]) expect(telephonyProviderAccountsSql, invariant).toContain(invariant);
    expect(telephonyProviderAccountsSql).toContain("encryption_key_version IS DISTINCT FROM OLD.encryption_key_version");
    expect(telephonyProviderAccountsSql).toContain("deleting telephony provider account cannot rotate its secret");
    expect(telephonyProviderAccountsSql).toContain("deleted telephony provider account is immutable");
  });
});

describe("telephony credential schema versions migration (0105)", () => {
  it("versions every encrypted credential document and rejects unversioned readers", () => {
    expect(telephonyCredentialSchemaVersionSql).toContain("ADD COLUMN credential_schema_version integer NOT NULL DEFAULT 1");
    expect(telephonyCredentialSchemaVersionSql).toContain("credential_schema_version >= 1");
  });

  it("changes a document schema only as part of a real carrier-secret rotation", () => {
    expect(telephonyCredentialSchemaVersionSql)
      .toContain("telephony credential schema version cannot regress");
    expect(telephonyCredentialSchemaVersionSql)
      .toContain("credential schema version changes only with a credential rotation");
    expect(telephonyCredentialSchemaVersionSql)
      .toContain("NEW.secret_version IS NOT DISTINCT FROM OLD.secret_version");
    expect(telephonyCredentialSchemaVersionSql)
      .toContain("telephony_provider_accounts_schema_version_trigger");
  });
});

describe("phone number provider account migration (0104)", () => {
  it("references accounts through a tenant- and provider-bound composite key", () => {
    expect(phoneNumberProviderAccountsSql).toContain("FOREIGN KEY (org_id, telephony_provider_account_id, provider)");
    expect(phoneNumberProviderAccountsSql).toContain("REFERENCES telephony_provider_accounts (org_id, id, provider_key)");
  });

  it("allows exactly one credential source and keeps it until teardown completes", () => {
    expect(phoneNumberProviderAccountsSql).toContain("phone_numbers_single_credential_source_chk");
    expect(phoneNumberProviderAccountsSql).toMatch(
      /provider_secret_ciphertext IS NOT NULL\s+OR telephony_provider_account_id IS NOT NULL\s+OR deprovisioned_at IS NOT NULL/,
    );
  });

  it("does not move ciphertext in SQL and guards the link and account deletion", () => {
    // Carrier secrets are application-encrypted; adoption happens in application transactions.
    expect(phoneNumberProviderAccountsSql).not.toMatch(/UPDATE\s+phone_numbers/i);
    expect(phoneNumberProviderAccountsSql).toContain("phone number carrier account link is immutable");
    expect(phoneNumberProviderAccountsSql).toContain("telephony provider account is still referenced by a phone number");
  });
});

describe("Call telephony snapshot migration (0107)", () => {
  it("stores only carrier identity and version references, never credential material", () => {
    for (const column of [
      "telephony_provider_account_id text",
      "telephony_provider_secret_version integer",
      "caller_number text",
      "telephony_sip_binding_id text",
    ]) expect(callTelephonySnapshotSql).toContain(column);
    expect(callTelephonySnapshotSql).not.toMatch(/ADD COLUMN[^\n]*(ciphertext|auth_token|secret_iv|secret_tag)/i);
  });

  it("binds account tenancy/provider, exact current version, and the SIP binding structurally", () => {
    expect(callTelephonySnapshotSql).toContain("calls_telephony_provider_account_fk");
    expect(callTelephonySnapshotSql).toContain("(org_id, telephony_provider_account_id, telephony_provider)");
    expect(callTelephonySnapshotSql).toContain("calls_telephony_sip_binding_fk");
    expect(callTelephonySnapshotSql)
      .toContain("call carrier secret version must equal the active account version at admission");
    expect(callTelephonySnapshotSql).toContain("FOR SHARE");
  });

  it("permits one scheduled admission freeze and makes every frozen field immutable afterwards", () => {
    expect(callTelephonySnapshotSql).toContain("OLD.status = 'scheduled'");
    expect(callTelephonySnapshotSql).toContain("NEW.status = 'queued'");
    expect(callTelephonySnapshotSql).toContain("call telephony snapshot is immutable once frozen");
    expect(callTelephonySnapshotSql).toContain("new executable phone Call requires a telephony snapshot");
    expect(callTelephonySnapshotSql)
      .toContain("scheduled phone Call requires a telephony snapshot before execution");
    expect(callTelephonySnapshotSql).toContain("IF OLD.telephony_snapshot_version IS NOT NULL THEN");
  });
});

const outboundTrunkBindingsSql = await readFile(
  new URL("../../migrations/0108_telephony_outbound_trunk_bindings.sql", import.meta.url),
  "utf8",
);

describe("Outbound trunk bindings migration (0108)", () => {
  it("binds tenant, carrier account and provider structurally, one live binding per account and project", () => {
    expect(outboundTrunkBindingsSql).toContain("FOREIGN KEY (org_id, telephony_provider_account_id, provider_key)");
    expect(outboundTrunkBindingsSql).toContain("telephony_outbound_trunk_bindings_live_uidx");
    expect(outboundTrunkBindingsSql).toContain("telephony_outbound_trunk_bindings_domain_uidx");
  });

  it("requires provider evidence for ready without NULL comparisons that a CHECK would accept", () => {
    expect(outboundTrunkBindingsSql).toContain("carrier_secret_generation IS NOT DISTINCT FROM secret_generation");
    expect(outboundTrunkBindingsSql).toContain("livekit_secret_generation IS NOT DISTINCT FROM secret_generation");
    expect(outboundTrunkBindingsSql).toContain("sip_password_key_version IS NOT NULL AND sip_password_key_version > 0");
  });

  it("guards identity, generation monotonicity, deprovision intent and account deletion", () => {
    for (const invariant of [
      "outbound trunk binding identity is immutable",
      "outbound trunk secret generation must advance by exactly one",
      "outbound trunk rotation must replace the password",
      "outbound trunk deprovision intent is irreversible",
      "telephony provider account still owns an outbound trunk binding",
    ]) expect(outboundTrunkBindingsSql, invariant).toContain(invariant);
    expect(outboundTrunkBindingsSql).not.toMatch(/auth_token|account_sid/i);
  });
});

const outboundDialAttemptsSql = await readFile(
  new URL("../../migrations/0109_call_outbound_dial_attempts.sql", import.meta.url),
  "utf8",
);

describe("Outbound dial attempts migration (0109)", () => {
  it("allows at most one dial per Call and one participant identity per dial", () => {
    expect(outboundDialAttemptsSql).toContain("call_outbound_dial_attempts_call_uidx ON call_outbound_dial_attempts (call_id)");
    expect(outboundDialAttemptsSql).toContain("call_outbound_dial_attempts_identity_uidx");
  });

  it("moves forward only, freezes identity, and settles a Call-ended dial as canceled", () => {
    expect(outboundDialAttemptsSql).toContain("illegal outbound dial transition");
    expect(outboundDialAttemptsSql).toContain("outbound dial attempt identity is frozen");
    expect(outboundDialAttemptsSql).toContain("settled outbound dial attempt is immutable");
    expect(outboundDialAttemptsSql).toContain("SET state = 'canceled'");
    // No path back to a new dial from an ambiguous one.
    expect(outboundDialAttemptsSql).not.toMatch(/"outcome_unknown":\s*\[/);
  });

  it("keeps trunks carrying live Calls and admits outbound phone Calls to runtime sessions", () => {
    expect(outboundDialAttemptsSql).toContain("outbound trunk binding still carries a live Call");
    expect(outboundDialAttemptsSql).toContain("parent_type NOT IN ('webCall', 'outboundPhoneCall')");
  });
});

const outboundCallingPoliciesSql = await readFile(
  new URL("../../migrations/0110_organization_outbound_calling_policies.sql", import.meta.url),
  "utf8",
);

describe("Outbound calling policies migration (0110)", () => {
  it("defaults to disabled, +1 only, with bounded rate and daily minutes", () => {
    expect(outboundCallingPoliciesSql).toContain("enabled boolean NOT NULL DEFAULT false");
    expect(outboundCallingPoliciesSql).toContain("allowed_country_codes text[] NOT NULL DEFAULT ARRAY['1']");
    expect(outboundCallingPoliciesSql).toContain("calls_per_minute BETWEEN 1 AND 1000");
    expect(outboundCallingPoliciesSql).toContain("daily_minutes_cap BETWEEN 1 AND 1000000");
    expect(outboundCallingPoliciesSql).toContain("outbound_country_codes_valid(allowed_country_codes)");
  });
});

const voicemailDetectionResultSql = await readFile(
  new URL("../../migrations/0111_call_voicemail_detection_result.sql", import.meta.url),
  "utf8",
);

describe("Call voicemail detection result migration (0111)", () => {
  it("stores a closed vocabulary beside the answer classification, never detector inputs", () => {
    expect(voicemailDetectionResultSql).toContain("ADD COLUMN voicemail_detection_reason text");
    expect(voicemailDetectionResultSql).toContain("ADD COLUMN voicemail_beep_observed boolean");
    expect(voicemailDetectionResultSql).toContain("ADD COLUMN voicemail_delivery_outcome text");
    expect(voicemailDetectionResultSql).not.toMatch(/ADD COLUMN \w*(transcript|audio)\w*/);
    expect(voicemailDetectionResultSql).toContain("'voicemail_left', 'no_message', 'mailbox_full', 'delivery_failed'");
    // `ended_reason` keeps meaning how the Call ended.
    expect(voicemailDetectionResultSql).not.toMatch(/ended_reason\s*(=|IN)/);
  });

  it("binds the result to runtime detection with NULL-safe comparisons and freezes it", () => {
    expect(voicemailDetectionResultSql).toContain("answer_detection_source IS NOT DISTINCT FROM 'runtime-detector'");
    expect(voicemailDetectionResultSql).toContain("answer_kind IS NOT DISTINCT FROM 'machine'");
    const statements = voicemailDetectionResultSql.replace(/--.*$/gm, "");
    expect(statements).not.toMatch(/answer_detection_source = '/);
    expect(voicemailDetectionResultSql).toContain("BEFORE UPDATE OF voicemail_detection_reason, voicemail_beep_observed, voicemail_delivery_outcome");
  });

  it("adds detection as its own usage category without dropping an existing one", () => {
    expect(voicemailDetectionResultSql).toContain(
      "resource_kind IN ('call', 'file_ingestion', 'kb_query', 'structured_output_run', 'voicemail_detection')",
    );
  });
});

const carrierWebhookEventsSql = await readFile(
  new URL("../../migrations/0113_carrier_webhook_events.sql", import.meta.url),
  "utf8",
);

describe("Carrier webhook event ledger migration (0113)", () => {
  it("keys an event by a signed identity, never by an unsigned delivery token", () => {
    expect(carrierWebhookEventsSql).toContain("UNIQUE (provider, identity_source, identity_key)");
    expect(carrierWebhookEventsSql).toContain("identity_source IN ('provider_event_id', 'canonical_digest')");
    expect(carrierWebhookEventsSql).not.toMatch(/UNIQUE \([^)]*provider_delivery_id/);
  });

  it("stores no raw body, number or credential column, and bounds the facts", () => {
    const statements = carrierWebhookEventsSql.replace(/--.*$/gm, "");
    expect(statements).not.toMatch(/\b(raw_body|payload|to_number|from_number|caller|signature|auth_token|secret)\b/);
    expect(statements).toContain("pg_column_size(facts) <= 4096");
  });

  it("moves processing forward only, freezes what was received, and always sets retention", () => {
    expect(carrierWebhookEventsSql).toContain("a processed carrier webhook event is final");
    expect(carrierWebhookEventsSql).toContain("carrier webhook event identity and facts are immutable");
    expect(carrierWebhookEventsSql).toContain("retain_until timestamptz NOT NULL");
    expect(carrierWebhookEventsSql).toContain("carrier_webhook_events_retention_idx");
  });
});

const callCarrierFactsSql = await readFile(new URL("../../migrations/0114_call_carrier_facts.sql", import.meta.url), "utf8");

describe("Call carrier facts migration (0114)", () => {
  it("keeps the carrier's facts beside Acalys' own measurements, never over them", () => {
    const statements = callCarrierFactsSql.replace(/--.*$/gm, "");
    expect(statements).not.toMatch(/ALTER TABLE calls|UPDATE calls/);
    expect(statements).not.toMatch(/\b(to_number|from_number|caller_number|customer_phone|auth_token|secret)\b/);
  });

  it("makes a settled cost final and its shape exact, in exact integer money", () => {
    expect(callCarrierFactsSql).toContain("a settled carrier cost is final");
    expect(callCarrierFactsSql).toContain("cost_micros bigint");
    expect(callCarrierFactsSql).toContain("cost_currency ~ '^[A-Z]{3}$'");
    expect(callCarrierFactsSql).toContain("CONSTRAINT call_carrier_facts_cost_shape_chk");
    expect(callCarrierFactsSql).not.toMatch(/\b(real|double precision|float)\b/);
  });
});

const runtimeMediaReleasesSql = await readFile(new URL("../../migrations/0115_runtime_media_releases.sql", import.meta.url), "utf8");

describe("Runtime media releases migration (0115)", () => {
  it("records a release beside the immutable session rather than on it, and makes a settled one final", () => {
    const statements = runtimeMediaReleasesSql.replace(/--.*$/gm, "");
    expect(statements).not.toMatch(/ALTER TABLE runtime_sessions/);
    expect(statements).toContain("runtime_session_id text PRIMARY KEY REFERENCES runtime_sessions(id) ON DELETE CASCADE");
    expect(statements).toContain("a settled runtime media release is final");
    expect(statements).toContain("state IN ('pending', 'released', 'abandoned')");
  });
});

const callTransferConsultingSql = await readFile(new URL("../../migrations/0118_call_transfer_consulting.sql", import.meta.url), "utf8");

describe("Call transfer consulting migration (0118)", () => {
  it("keeps a consulting transfer live and unsettled, and lets only a warm transfer consult", () => {
    expect(callTransferConsultingSql).toContain("WHERE state IN ('requested', 'referring', 'dialing', 'consulting', 'bridged')");
    expect(callTransferConsultingSql).toContain("(state IN ('requested', 'referring', 'dialing', 'consulting') AND settled_at IS NULL)");
    expect(callTransferConsultingSql).toContain("(OLD.state = 'consulting' AND NEW.state IN ('bridged', 'failed', 'canceled'))");
    expect(callTransferConsultingSql).toContain("only a warm transfer consults the destination");
  });
});

const telnyxOutboundSql = await readFile(new URL("../../migrations/0121_outbound_trunk_telnyx.sql", import.meta.url), "utf8");

describe("Telnyx outbound trunk migration (0121)", () => {
  it("keeps Twilio domains unique and shaped, and lets Telnyx bindings share the registrar", () => {
    expect(telnyxOutboundSql).toContain("(provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\\.pstn\\.twilio\\.com$')");
    expect(telnyxOutboundSql).toContain("(provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')");
    expect(telnyxOutboundSql).toMatch(/UNIQUE INDEX telephony_outbound_trunk_bindings_domain_uidx[\s\S]*WHERE provider_key = 'twilio'/);
  });
});

const costPartsSql = await readFile(new URL("../../migrations/0122_call_carrier_cost_parts.sql", import.meta.url), "utf8");

describe("Carrier cost parts migration (0122)", () => {
  it("keeps one immutable part per leg and teaches the ledger the cost event", () => {
    expect(costPartsSql).toContain("PRIMARY KEY (call_id, provider_leg_id)");
    expect(costPartsSql).toContain("a reported carrier cost part is immutable");
    expect(costPartsSql).toContain("CHECK (event_kind IN ('inbound_call', 'voice_status', 'call_refer', 'call_cost'))");
    expect(costPartsSql).toContain("OR (event_kind = 'call_cost' AND outcome IN ('cost_recorded', 'ignored'))");
    expect(costPartsSql).toContain("'provider_unsupported', 'cost_parts_inconsistent'");
  });
});

const readMigration = (name: string) => readFile(new URL(`../../migrations/${name}`, import.meta.url), "utf8");
const [plivoApplicationsSql, registrationCarriersSql, plivoTrunkSql] = await Promise.all([
  readMigration("0124_carrier_applications_plivo.sql"),
  readMigration("0125_phone_number_registration_carriers.sql"),
  readMigration("0126_outbound_trunk_plivo.sql"),
]);

describe("Provider breadth migrations (0124-0126)", () => {
  it("admits Plivo and Vobiz applications, every catalogued carrier's numbers, and Plivo's trunk marker", () => {
    expect(plivoApplicationsSql).toContain("CHECK (provider_key IN ('telnyx', 'plivo', 'vobiz'))");
    expect(registrationCarriersSql).toContain("provider IN ('twilio', 'vonage', 'telnyx', 'plivo', 'vobiz', 'exotel', 'cloudonix', 'asterisk')");
    // The credential-survival rule of 0104 is kept whole.
    expect(registrationCarriersSql).toContain("OR telephony_provider_account_id IS NOT NULL");
    expect(plivoTrunkSql).toContain("(provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')");
    expect(plivoTrunkSql).toContain("(provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\\.pstn\\.twilio\\.com$')");
  });
});

const ipTrunksSql = await readMigration("0127_livekit_sip_ip_trunks.sql");

describe("Address-trusted LiveKit trunks migration (0127)", () => {
  it("keeps one live trunk per binding and trust key, ready only on evidence, and final once retired", () => {
    expect(ipTrunksSql).toContain("ON livekit_sip_ip_trunks (sip_binding_id, trust_key) WHERE retired_at IS NULL");
    expect(ipTrunksSql).toContain("trust_key ~ '^carrier:[a-z][a-z0-9-]{0,31}$'");
    expect(ipTrunksSql).toContain("AND remote_trunk_id IS NOT NULL AND remote_dispatch_rule_id IS NOT NULL AND failure_code IS NULL");
    expect(ipTrunksSql).toContain("a retired address trunk is immutable");
  });
});

const noncesSql = await readMigration("0128_carrier_webhook_nonces.sql");

describe("Carrier webhook nonces migration (0128)", () => {
  it("keys a nonce by carrier account, binds it to one request digest, and keeps no body", () => {
    expect(noncesSql).toContain("PRIMARY KEY (provider, account_identifier, nonce)");
    expect(noncesSql).toContain("request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$')");
    expect(noncesSql).toContain("CHECK (retain_until > first_seen_at)");
    expect(noncesSql).toContain("ON carrier_webhook_nonces (retain_until)");
    expect(noncesSql).not.toMatch(/\b(body|params|phone|number|secret)\b\s+(text|jsonb)/);
  });
});

const vobizTrunkSql = await readMigration("0129_outbound_trunk_vobiz.sql");

describe("Vobiz outbound trunk migration (0129)", () => {
  it("admits Vobiz's marker and keeps every earlier carrier's rule exactly", () => {
    expect(vobizTrunkSql).toContain("(provider_key = 'vobiz' AND carrier_domain_name = 'sip.vobiz.ai')");
    expect(vobizTrunkSql).toContain("(provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')");
    expect(vobizTrunkSql).toContain("(provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')");
    expect(vobizTrunkSql).toContain("(provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\\.pstn\\.twilio\\.com$')");
  });
});

const trunkFirstSql = await readMigration("0130_trunk_first_sip_carriage.sql");

describe("Trunk-first SIP carriage migration (0130)", () => {
  it("labels every SIP session with an immutable carriage and keeps the room-token rule for the rest", () => {
    expect(trunkFirstSql).toContain("UPDATE runtime_sessions SET sip_carriage = 'room_token' WHERE sip_binding_id IS NOT NULL");
    expect(trunkFirstSql).toContain("(sip_binding_id IS NULL AND sip_carriage IS NULL)");
    expect(trunkFirstSql).toContain("THEN provider_room_name ~ '^acalys-tf-[A-Za-z0-9+._-]{1,120}$'");
    expect(trunkFirstSql).toContain(
      "ELSE provider_room_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'",
    );
    expect(trunkFirstSql).toContain("runtime session SIP carriage is immutable");
  });

  it("keeps one arrival per room, a closed transition graph, and no caller data", () => {
    expect(trunkFirstSql).toContain("ON sip_trunk_first_arrivals (room_name)");
    expect(trunkFirstSql).toContain(`"pending":   ["admitting", "refused"]`);
    expect(trunkFirstSql).toContain("trunk-first arrival identity is immutable");
    expect(trunkFirstSql).toContain("(state = 'admitted' AND lease_expires_at IS NULL AND settled_at IS NOT NULL AND admission_id IS NOT NULL");
    expect(trunkFirstSql).not.toMatch(/\b(caller|phone|number|attributes)\b\s+(text|jsonb)/);
  });
});

const exotelApplicationsSql = await readMigration("0131_carrier_applications_exotel.sql");

describe("Exotel carrier applications migration (0131)", () => {
  it("admits Exotel's owned trunk as a carrier application and keeps every earlier carrier", () => {
    expect(exotelApplicationsSql).toContain("CHECK (provider_key IN ('telnyx', 'plivo', 'vobiz', 'exotel'))");
  });
});

const exotelTrunkSql = await readMigration("0132_outbound_trunk_exotel.sql");

describe("Exotel outbound trunk migration (0132)", () => {
  it("admits Exotel's digest edge as its marker and keeps every earlier carrier's rule exactly", () => {
    expect(exotelTrunkSql).toContain("(provider_key = 'exotel' AND carrier_domain_name = 'in.voip.exotel.com')");
    expect(exotelTrunkSql).toContain("(provider_key = 'vobiz' AND carrier_domain_name = 'sip.vobiz.ai')");
    expect(exotelTrunkSql).toContain("(provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')");
    expect(exotelTrunkSql).toContain("(provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')");
    expect(exotelTrunkSql).toContain("(provider_key = 'twilio' AND carrier_domain_name ~ '^acalys-[0-9a-f]{24}\\.pstn\\.twilio\\.com$')");
  });
});

const cloudonixApplicationsSql = await readMigration("0133_carrier_applications_cloudonix.sql");

describe("Cloudonix carrier applications migration (0133)", () => {
  it("admits Cloudonix's voice application and keeps every earlier carrier", () => {
    expect(cloudonixApplicationsSql).toContain("CHECK (provider_key IN ('telnyx', 'plivo', 'vobiz', 'exotel', 'cloudonix'))");
  });
});

const cloudonixTrunkSql = await readMigration("0134_outbound_trunk_cloudonix.sql");

describe("Cloudonix outbound trunk migration (0134)", () => {
  it("admits Cloudonix's alias domain as its marker and keeps every earlier carrier's rule exactly", () => {
    expect(cloudonixTrunkSql).toContain("(provider_key = 'cloudonix' AND carrier_domain_name = 'sip.cloudonix.net')");
    expect(cloudonixTrunkSql).toContain("(provider_key = 'exotel' AND carrier_domain_name = 'in.voip.exotel.com')");
    expect(cloudonixTrunkSql).toContain("(provider_key = 'vobiz' AND carrier_domain_name = 'sip.vobiz.ai')");
    expect(cloudonixTrunkSql).toContain("(provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')");
    expect(cloudonixTrunkSql).toContain("(provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')");
    // Only Cloudonix is exempt from the carrier-object ids; the rest of the evidence is intact.
    expect(cloudonixTrunkSql).toContain("AND (provider_key = 'cloudonix' OR (carrier_trunk_sid IS NOT NULL AND carrier_credential_list_sid IS NOT NULL))");
    expect(cloudonixTrunkSql).toContain("AND carrier_secret_generation IS NOT DISTINCT FROM secret_generation");
    expect(cloudonixTrunkSql).toContain("AND livekit_trunk_id IS NOT NULL");
  });
});

const pbxTrunksSql = await readMigration("0135_livekit_sip_ip_trunks_pbx.sql");

describe("PBX address trunks migration (0135)", () => {
  it("admits a PBX trust key by account id, and keeps carrier keys exactly", () => {
    expect(pbxTrunksSql).toContain("CHECK (trust_key ~ '^carrier:[a-z][a-z0-9-]{0,31}$' OR trust_key ~ '^pbx:[a-z0-9_]{1,64}$')");
  });
});

const pbxOutboundSql = await readMigration("0136_outbound_trunk_pbx.sql");

describe("PBX outbound trunk migration (0136)", () => {
  it("admits the customer-pbx marker and exempts only Cloudonix and PBX bindings from carrier ids", () => {
    expect(pbxOutboundSql).toContain("(provider_key = 'asterisk' AND carrier_domain_name = 'customer-pbx')");
    expect(pbxOutboundSql).toContain("(provider_key = 'cloudonix' AND carrier_domain_name = 'sip.cloudonix.net')");
    expect(pbxOutboundSql).toContain("AND (provider_key IN ('cloudonix', 'asterisk') OR (carrier_trunk_sid IS NOT NULL AND carrier_credential_list_sid IS NOT NULL))");
    expect(pbxOutboundSql).toContain("AND livekit_trunk_id IS NOT NULL");
  });
});

const vonageApplicationsSql = await readMigration("0137_carrier_applications_vonage.sql");

describe("Vonage carrier applications migration (0137)", () => {
  it("admits Vonage's voice application and keeps every earlier carrier", () => {
    expect(vonageApplicationsSql).toContain("CHECK (provider_key IN ('telnyx', 'plivo', 'vobiz', 'exotel', 'cloudonix', 'vonage'))");
  });
});

const vonageTrunkSql = await readMigration("0138_outbound_trunk_vonage.sql");

describe("Vonage outbound trunk migration (0138)", () => {
  it("admits the customer-vonage marker, keeps every earlier carrier's rule, and exempts only Vonage, Cloudonix and PBX bindings from carrier ids", () => {
    expect(vonageTrunkSql).toContain("(provider_key = 'vonage' AND carrier_domain_name = 'customer-vonage')");
    expect(vonageTrunkSql).toContain("(provider_key = 'asterisk' AND carrier_domain_name = 'customer-pbx')");
    expect(vonageTrunkSql).toContain("(provider_key = 'cloudonix' AND carrier_domain_name = 'sip.cloudonix.net')");
    expect(vonageTrunkSql).toContain("(provider_key = 'exotel' AND carrier_domain_name = 'in.voip.exotel.com')");
    expect(vonageTrunkSql).toContain("(provider_key = 'vobiz' AND carrier_domain_name = 'sip.vobiz.ai')");
    expect(vonageTrunkSql).toContain("(provider_key = 'plivo' AND carrier_domain_name = 'zt.plivo.com')");
    expect(vonageTrunkSql).toContain("(provider_key = 'telnyx' AND carrier_domain_name = 'sip.telnyx.com')");
    expect(vonageTrunkSql).toContain("AND (provider_key IN ('cloudonix', 'asterisk', 'vonage') OR (carrier_trunk_sid IS NOT NULL AND carrier_credential_list_sid IS NOT NULL))");
    expect(vonageTrunkSql).toContain("AND carrier_secret_generation IS NOT DISTINCT FROM secret_generation");
    expect(vonageTrunkSql).toContain("AND livekit_trunk_id IS NOT NULL");
  });
});

const lifecycleSql = await readMigration("0139_phone_number_lifecycle.sql");

describe("Phone number lifecycle migration (0139)", () => {
  it("derives the lifecycle from the row, deletion first, and never as a written column", () => {
    expect(lifecycleSql).toContain("ADD COLUMN lifecycle text GENERATED ALWAYS AS (");
    const order = ["'released'", "'release_blocked'", "'releasing'", "'unmanaged'", "'active'", "'action_required'", "'failing'", "'connecting'"]
      .map((state) => lifecycleSql.indexOf(`THEN ${state}`) === -1 ? lifecycleSql.indexOf(`ELSE ${state}`) : lifecycleSql.indexOf(`THEN ${state}`));
    expect(order.every((index) => index > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("keeps a release failure only on an unfinished release, in Acalys' closed code shape", () => {
    expect(lifecycleSql).toContain("release_failure_code ~ '^[a-z0-9_]{1,64}$'");
    expect(lifecycleSql).toContain("AND deletion_requested_at IS NOT NULL\n      AND deprovisioned_at IS NULL");
  });

  it("records every change by trigger and makes released terminal", () => {
    expect(lifecycleSql).toContain("AFTER INSERT OR UPDATE ON phone_numbers");
    expect(lifecycleSql).toContain("IF previous IS NOT DISTINCT FROM NEW.lifecycle THEN");
    expect(lifecycleSql).toContain("A released phone number cannot change lifecycle");
    expect(lifecycleSql).toContain("A phone number being released can only finish releasing");
    expect(lifecycleSql).toContain("from_state IS DISTINCT FROM to_state");
  });
});

const fallbackSql = await readMigration("0140_inbound_fallback_forwarding.sql");

describe("Inbound fallback forwarding migration (0140)", () => {
  it("allows a fallback only on a refused admission, to E.164, within the carriers' limits", () => {
    expect(fallbackSql).toContain("(fallback_state = 'forwarded' AND state = 'refused'");
    expect(fallbackSql).toContain("AND fallback_destination ~ '^\\+[1-9][0-9]{6,14}$'");
    expect(fallbackSql).toContain("AND fallback_max_seconds BETWEEN 60 AND 7200");
    expect(fallbackSql).toContain("(fallback_state = 'not_forwarded' AND state = 'refused'");
  });

  it("makes the decision and its settlement immutable, and indexes forwards for usage", () => {
    expect(fallbackSql).toContain("An inbound fallback decision is immutable");
    expect(fallbackSql).toContain("An inbound fallback settlement is immutable");
    expect(fallbackSql).toContain("WHERE fallback_state = 'forwarded';");
  });
});

const fallbackTransferSql = await readMigration("0141_call_transfer_number_fallback.sql");

describe("Number fallback transfer migration (0141)", () => {
  it("lets a transfer name no Tool only as the number's refer-only fallback, once per Call", () => {
    expect(fallbackTransferSql).toContain("(source = 'tool' AND tool_id IS NOT NULL AND tool_version_id IS NOT NULL)");
    expect(fallbackTransferSql).toContain("AND destination_kind = 'phone' AND mode = 'blind-transfer' AND verb = 'refer')");
    expect(fallbackTransferSql).toContain("CREATE UNIQUE INDEX call_transfers_one_number_fallback_idx ON call_transfers (call_id)");
  });

  it("keeps the source immutable and the 0118 transition rules intact", () => {
    expect(fallbackTransferSql).toContain("OR NEW.source IS DISTINCT FROM OLD.source");
    expect(fallbackTransferSql).toContain("(OLD.state = 'consulting' AND NEW.state IN ('bridged', 'failed', 'canceled'))");
    expect(fallbackTransferSql).toContain("only a warm transfer consults the destination");
  });
});

const callTimeWindowSql = await readMigration("0142_campaign_call_time_window.sql");

describe("Campaign calling window migration (0142)", () => {
  it("stores a shaped window and fixes it after creation like the rest of the configuration", () => {
    expect(callTimeWindowSql).toContain("ADD COLUMN call_time_window jsonb");
    expect(callTimeWindowSql).toContain("jsonb_array_length(call_time_window -> 'windows') BETWEEN 1 AND 24");
    expect(callTimeWindowSql).toContain("IF NEW.call_time_window IS DISTINCT FROM OLD.call_time_window THEN");
    expect(callTimeWindowSql).toContain("CONSTRAINT = 'campaigns_configuration_immutable'");
  });
});

const smsSql = await readMigration("0143_sms_messaging.sql");

describe("SMS messaging migration (0143)", () => {
  it("keeps SMS off by default with a bounded daily cap", () => {
    expect(smsSql).toContain("ADD COLUMN sms_enabled boolean NOT NULL DEFAULT false");
    expect(smsSql).toContain("CHECK (sms_daily_cap BETWEEN 1 AND 1000000)");
  });

  it("logs messages with a monotonic, final delivery state and immutable content", () => {
    expect(smsSql).toContain("CREATE UNIQUE INDEX sms_messages_provider_identity_idx");
    expect(smsSql).toContain("CREATE UNIQUE INDEX sms_messages_idempotency_idx");
    expect(smsSql).toContain("sms message identity and content are immutable");
    expect(smsSql).toContain("sms message state % is final");
    expect(smsSql).toContain("CONSTRAINT sms_messages_body_retention_chk CHECK ((body IS NULL) = (body_purged_at IS NOT NULL))");
  });

  it("records opt-out per organization and recipient, and SMS routing apart from the voice revision", () => {
    expect(smsSql).toContain("PRIMARY KEY (org_id, recipient)");
    expect(smsSql).toContain("ADD COLUMN carrier_owned_sms_url text");
  });
});

describe("regular expressions PostgreSQL can compile (0144)", () => {
  /**
   * PostgreSQL caps a bounded repetition (`{m,n}`) at 255 and compiles a CHECK's pattern when a
   * row is checked, not when the constraint is created -- so a pattern over the cap applies
   * cleanly and then refuses every write. 0117 shipped one (fixed by 0144). Comment lines are
   * skipped, and 0117 is allowed only because 0144 drops the constraint it created.
   */
  it("uses no repetition count above 255 in any migration's SQL", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = join(process.cwd(), "migrations");
    const offenders: string[] = [];
    for (const file of (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort()) {
      if (file.startsWith("0117_")) continue;
      const lines = (await readFile(join(dir, file), "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (line.trim().startsWith("--")) return;
        for (const match of line.matchAll(/\{(\d+)(?:,(\d+))?\}/g)) {
          if (Number(match[1]) > 255 || Number(match[2] ?? 0) > 255) offenders.push(`${file}:${index + 1} ${match[0]}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it("replaces 0117's uncompilable SIP target rule", async () => {
    const fix = await readMigration("0144_call_transfer_sip_target_fix.sql");
    expect(fix).toContain("DROP CONSTRAINT call_transfers_check");
    expect(fix).toContain("char_length(substring(target from '@(.*)$')) BETWEEN 1 AND 260");
  });
});

const smsCostSql = await readMigration("0145_sms_message_cost.sql");

describe("SMS message cost migration (0145)", () => {
  it("prices from the carrier's record, never guesses, and keeps a price final", () => {
    expect(smsCostSql).toContain("CHECK (price_state IN ('pending', 'priced', 'unavailable'))");
    expect(smsCostSql).toContain("(price_state = 'priced') = (price_micros IS NOT NULL AND price_currency IS NOT NULL)");
    expect(smsCostSql).toContain("an sms message price is final");
  });
});

const messagingEndpointsSql = await readMigration("0146_messaging_endpoints.sql");

describe("Messaging endpoints migration (0146, SMS foundation phase 1)", () => {
  it("is additive: keeps the SMS switch and the consent table, drops no column or table", () => {
    const statements = messagingEndpointsSql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    expect(statements).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(statements).not.toMatch(/sms_recipient_consents/);
    expect(statements).not.toMatch(/RENAME/i);
  });

  it("models senders that are not phone numbers, tenant-scoped", () => {
    expect(messagingEndpointsSql).toContain("kind text NOT NULL CHECK (kind IN ('e164', 'alphanumeric', 'short_code'))");
    expect(messagingEndpointsSql).toContain("CHECK (phone_number_id IS NULL OR kind = 'e164')");
    expect(messagingEndpointsSql).toContain("REFERENCES phone_numbers (org_id, id)");
    expect(messagingEndpointsSql).toContain("REFERENCES messaging_endpoints (org_id, id)");
    expect(messagingEndpointsSql).toContain("CHECK (endpoint_id IS NOT NULL OR phone_number_id IS NOT NULL)");
  });

  it("names no provider in a constraint, and keeps provider ids opaque", () => {
    expect(messagingEndpointsSql).toContain("CHECK (provider ~ '^[a-z][a-z0-9-]{1,31}$')");
    expect(messagingEndpointsSql).toContain("char_length(provider_message_id) BETWEEN 1 AND 256");
    const checks = messagingEndpointsSql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
    expect(checks).not.toContain("provider = 'twilio'");
    expect(checks).not.toContain("/carrier/twilio/sms");
    expect(checks).not.toMatch(/\(SM\|MM\)/);
  });

  it("projects the SMS switch by trigger and backfills idempotently", () => {
    expect(messagingEndpointsSql).toContain("AFTER INSERT OR UPDATE OF sms_enabled, deleted_at, number, provider, telephony_provider_account_id ON phone_numbers");
    expect(messagingEndpointsSql).toContain("AND NOT EXISTS (SELECT 1 FROM messaging_endpoints e WHERE e.phone_number_id = p.id)");
    expect(messagingEndpointsSql).toContain("an sms message endpoint is immutable");
  });
});

const consentComplianceSql = await readMigration("0147_messaging_consent_compliance.sql");

describe("Consent ledger and compliance migration (0147, SMS phase 2)", () => {
  const statements = consentComplianceSql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

  it("is additive: keeps sms_recipient_consents, drops no table or column, rewrites no message", () => {
    expect(statements).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(statements).not.toMatch(/RENAME/i);
    expect(statements).not.toMatch(/UPDATE\s+sms_messages|ALTER TABLE sms_messages|ALTER TABLE messaging_endpoints/i);
    expect(statements).toContain("ALTER TABLE sms_recipient_consents");
  });

  it("keys suppression by organization and recipient, never by provider, account or sender", () => {
    const ledger = statements.slice(statements.indexOf("CREATE TABLE messaging_consent_events"), statements.indexOf("CREATE UNIQUE INDEX messaging_consent_events_org_id_idx"));
    expect(ledger).not.toMatch(/\bprovider\s+text|telephony_provider_account_id/);
    expect(statements).toContain("hashtextextended('acalys:messaging-consent:' || p_org_id || ':' || p_recipient, 0)");
    expect(statements).toContain("sms_recipient_consents_last_event_fk");
  });

  it("makes the ledger append-only and lets only it write the projection", () => {
    expect(consentComplianceSql).toContain("consent events are append-only");
    expect(consentComplianceSql).toContain("BEFORE UPDATE OR DELETE ON messaging_consent_events");
    expect(consentComplianceSql).toContain("a recipient''s own consent event can never be superseded");
    expect(consentComplianceSql).toContain("sms_recipient_consents is projected from messaging_consent_events");
    expect(consentComplianceSql).toContain("ALTER TABLE sms_recipient_consents ALTER COLUMN last_event_id SET NOT NULL");
    expect(consentComplianceSql).toContain("CHECK (kind <> 'resubscribed' OR purpose IS NULL)");
  });

  it("holds the registration lifecycle and tenancy in the database", () => {
    expect(consentComplianceSql).toContain("a messaging registration cannot move from % to %");
    expect(consentComplianceSql).toContain("\"expired\": []");
    expect(consentComplianceSql).toContain("status <> 'approved' OR (source IN ('provider_api', 'manual_verified', 'system') AND approved_at IS NOT NULL)");
    expect(consentComplianceSql).toContain("FOREIGN KEY (org_id, endpoint_id)\n    REFERENCES messaging_endpoints (org_id, id)");
    expect(consentComplianceSql).toContain("FOREIGN KEY (org_id, registration_id, registration_type)\n    REFERENCES messaging_registrations (org_id, id, registration_type)");
  });

  it("records decisions by reference, without message text, immutably", () => {
    const decisions = statements.slice(statements.indexOf("CREATE TABLE messaging_compliance_decisions"));
    expect(decisions).not.toMatch(/\bbody\b/);
    expect(consentComplianceSql).toContain("compliance decisions are immutable");
    expect(consentComplianceSql).toContain("CHECK (allowed = (decision_code = 'ALLOW'))");
  });
});

const usRegistrationSql = await readMigration("0148_us_messaging_registration.sql");

describe("US messaging registration migration (0148, SMS phase 3A)", () => {
  const statements = usRegistrationSql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

  it("is additive: drops no table or column and rewrites no message", () => {
    expect(statements).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(statements).not.toMatch(/RENAME|UPDATE\s+sms_messages|DELETE\s+FROM/i);
  });

  it("ties every typed record to its generic registration and its own provider account, by key", () => {
    for (const table of ["us_messaging_business_profiles", "us_a2p_brands", "us_a2p_campaigns", "us_toll_free_verifications"]) {
      expect(usRegistrationSql).toContain(`CONSTRAINT ${table}_registration_fk FOREIGN KEY (org_id, registration_id, registration_type)`);
      expect(usRegistrationSql).toContain(`CONSTRAINT ${table}_account_fk FOREIGN KEY (org_id, telephony_provider_account_id, provider)`);
    }
    expect(usRegistrationSql).toContain("CONSTRAINT us_a2p_campaigns_brand_fk FOREIGN KEY (org_id, telephony_provider_account_id, brand_id)");
    expect(usRegistrationSql).toContain("us_a2p_campaigns_service_idx ON us_a2p_campaigns (org_id, telephony_provider_account_id, messaging_service_sid)");
  });

  it("journals provider mutations: one in flight per kind, replays by key, completion consistent", () => {
    expect(usRegistrationSql).toContain("messaging_registration_operations_in_flight_idx");
    expect(usRegistrationSql).toContain("WHERE state IN ('started', 'outcome_unknown')");
    expect(usRegistrationSql).toContain("CHECK ((state IN ('started', 'outcome_unknown')) = (completed_at IS NULL))");
  });

  it("keeps sensitive toll-free fields encrypted, and assignment state only for campaigns", () => {
    expect(usRegistrationSql).toContain("sensitive_ciphertext text");
    expect(statements).not.toMatch(/business_registration_number|notification_email/);
    expect(usRegistrationSql).toContain("(registration_type = 'us_a2p_campaign') = (assignment_status <> 'not_required')");
  });

  it("marks only the endpoints that existed at migration as predating enforcement", () => {
    expect(usRegistrationSql).toContain("ALTER TABLE messaging_endpoints ADD COLUMN compliance_grandfathered_at timestamptz;");
    expect(usRegistrationSql).toContain("UPDATE messaging_endpoints SET compliance_grandfathered_at = clock_timestamp();");
  });
});

const telnyxMessagingSql = await readMigration("0149_telnyx_messaging.sql");

describe("Second messaging provider migration (0149, SMS phase 3B)", () => {
  const statements = telnyxMessagingSql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

  it("drops nothing but two constraints that named one provider's shape, and rewrites no data", () => {
    // The projection trigger's own body writes endpoints as numbers change; the migration itself writes nothing.
    const outsideFunctions = statements.replace(/\$\$[\s\S]*?\$\$/g, "");
    expect(statements).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);
    expect(outsideFunctions).not.toMatch(/RENAME|UPDATE\s+\w+\s+SET|DELETE\s+FROM/i);
    expect([...statements.matchAll(/DROP CONSTRAINT (\w+)/g)].map((match) => match[1])).toEqual([
      "us_a2p_campaigns_submitted_chk", "messaging_registration_operations_operation_check",
    ]);
  });

  it("names no provider in any table, column or constraint", () => {
    expect(statements).not.toMatch(/telnyx|twilio/i);
  });

  it("keeps one live binding per account, ready only on read-back, on the account's own key", () => {
    expect(telnyxMessagingSql).toContain("messaging_provider_bindings_live_idx ON messaging_provider_bindings (telephony_provider_account_id, binding_type)");
    expect(telnyxMessagingSql).toContain("CHECK (status <> 'ready' OR (remote_id IS NOT NULL AND observed_revision IS NOT NULL))");
    expect(telnyxMessagingSql).toContain("CONSTRAINT messaging_provider_bindings_account_fk FOREIGN KEY (org_id, telephony_provider_account_id, provider)");
  });

  it("lets a sender's route be confirmed only on a binding, and starts it over when the sender changes", () => {
    expect(telnyxMessagingSql).toContain("CHECK (inbound_route_status <> 'confirmed' OR provider_binding_id IS NOT NULL)");
    expect(telnyxMessagingSql).toContain("THEN messaging_endpoints.inbound_route_status ELSE 'pending' END");
    // A sender moved onto another provider or account is never grandfathered by the old one's history.
    expect(telnyxMessagingSql).toMatch(/compliance_grandfathered_at = CASE[\s\S]*?THEN NULL ELSE messaging_endpoints.compliance_grandfathered_at END/);
  });

  it("processes a signed webhook event once per provider, scope and id", () => {
    expect(telnyxMessagingSql).toContain("PRIMARY KEY (provider, scope_id, event_id)");
  });

  it("keeps a drafted brand's identity encrypted, and lets only an Acalys draft lack the provider's id", () => {
    expect(telnyxMessagingSql).toContain("ADD COLUMN sensitive_ciphertext text");
    expect(statements).not.toMatch(/ADD COLUMN (ein|first_name|last_name|phone|mobile_phone|email|street|postal_code)\b/);
    expect(telnyxMessagingSql).toContain("CHECK (origin = 'acalys' OR brand_registration_sid IS NOT NULL)");
  });

  it("keeps a containerized campaign's container, and lets a stand-alone campaign have none", () => {
    expect(telnyxMessagingSql).toContain("campaign_sid IS NULL OR campaign_container = 'none' OR messaging_service_sid IS NOT NULL");
    expect(telnyxMessagingSql).toContain("campaign_container = 'messaging_service' OR messaging_service_sid IS NULL");
  });
});
