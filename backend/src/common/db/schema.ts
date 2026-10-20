import { sql } from "drizzle-orm";
import type { RuntimeServerConfigStored } from "../../modules/assistants/runtime-server.schemas.js";
import { DEFAULT_PHONE_NUMBER_SERVER, type PhoneNumberServerStored } from "../../modules/phone-numbers/phone-number-server.schemas.js";
import { DEFAULT_CAMPAIGN_SERVER, type CampaignServerStored } from "../../modules/campaigns/campaign-server.schemas.js";
import type { CampaignCallTimeWindow } from "../../modules/campaigns/campaign-call-time-window.js";
import {
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * `bytea`, for embedding vectors. Drizzle's pg-core has no built-in binary column, and the
 * alternative -- a float array column -- would let a vector's stored width disagree with its
 * declared dimensionality. As raw bytes, the database CHECK `octet_length = dimensions * 4`
 * makes that disagreement unrepresentable.
 */
const customBytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
  fromDriver(value) {
    return Buffer.isBuffer(value) ? value : Buffer.from(value as unknown as Uint8Array);
  },
});

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
};

export const orgRoleEnum = pgEnum("org_role", ["owner", "admin", "editor", "viewer", "billing"]);
export const sessionStateEnum = pgEnum("session_state", ["active", "revoked"]);
export const outboxStateEnum = pgEnum("outbox_state", ["pending", "processing", "published", "failed"]);
/** Transactional email delivery, production readiness R3 slice 1. `failed` is the dead letter. */
export const transactionalEmailStateEnum = pgEnum("transactional_email_state", ["pending", "sending", "sent", "failed"]);
export const callTypeEnum = pgEnum("call_type", ["webCall", "outboundPhoneCall", "inboundPhoneCall"]);
export const callStatusEnum = pgEnum("call_status", ["scheduled", "queued", "ringing", "in-progress", "forwarding", "ended"]);
/**
 * Who answered, as OBSERVED -- never re-derived from an ended reason at read time.
 *
 * NULL means no detection ran. `unknown` means it ran and could not decide. Those justify
 * different product behaviour, so they stay distinguishable. Immutable once written.
 */
export const callAnswerKindEnum = pgEnum("call_answer_kind", ["human", "machine", "unknown"]);
export const callDispatchJobStateEnum = pgEnum("call_dispatch_job_state", ["pending", "leased", "dispatched", "retry_wait", "completed", "dead_letter", "cancelled"]);
export const callDispatchAttemptStateEnum = pgEnum("call_dispatch_attempt_state", ["leased", "dispatched", "retry_wait", "expired", "completed", "dead_letter", "cancelled"]);
export const runtimeSessionStateEnum = pgEnum("runtime_session_state", ["provisioning", "ready", "active", "failed", "ended"]);
export const callArtifactKindEnum = pgEnum("call_artifact_kind", ["recording", "transcript", "log"]);
export const callArtifactStateEnum = pgEnum("call_artifact_state", ["pending", "recording", "finalizing", "finalized", "failed"]);
export const callRecordingSegmentStateEnum = pgEnum("call_recording_segment_state", [
  "planned", "starting", "active", "stopping", "finalized", "failed", "abandoned", "cancelled",
]);

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    emailNormalized: text("email_normalized").notNull(),
    passwordHash: text("password_hash").notNull(),
    firstName: text("first_name").notNull().default(""),
    lastName: text("last_name").notNull().default(""),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true, mode: "date" }),
    disabledAt: timestamp("disabled_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [uniqueIndex("users_email_normalized_uidx").on(table.emailNormalized)],
);

export const organizations = pgTable(
  "organizations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    billingCustomerId: text("billing_customer_id"),
    defaultServerUrl: text("default_server_url").notNull().default(""),
    /**
     * Whether everyone acting in this organization must hold a second factor (production readiness R3
     * slice 5). Default false: turning it on is an owner's decision, not something an upgrade does.
     */
    requireMfa: boolean("require_mfa").notNull().default(false),
    webhookSigningSecretCiphertext: text("webhook_signing_secret_ciphertext"),
    webhookSigningSecretIv: text("webhook_signing_secret_iv"),
    webhookSigningSecretTag: text("webhook_signing_secret_tag"),
    webhookSigningSecretKeyVersion: integer("webhook_signing_secret_key_version"),
    // Empty array means "all customer-visible events" (backward compatible). Stored
    // normalized: deduplicated, in canonical catalog order. See migration 0027.
    webhookSubscribedEventTypes: jsonb("webhook_subscribed_event_types")
      .$type<string[]>()
      .notNull()
      .default([]),
    /**
     * The organization's storage policy. `hipaa` stops structured-output results being
     * persisted unless the output itself opts in with `forceStoreOnHipaaEnabled`.
     *
     * Storage behaviour, never a certification: see migration 0086.
     */
    complianceMode: text("compliance_mode").$type<"off" | "hipaa">().notNull().default("off"),
    complianceModeUpdatedAt: timestamp("compliance_mode_updated_at", { withTimezone: true, mode: "date" }),
    complianceModeUpdatedByUserId: text("compliance_mode_updated_by_user_id"),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [uniqueIndex("organizations_slug_uidx").on(table.slug)],
);

export const organizationMemberships = pgTable(
  "organization_memberships",
  {
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    role: orgRoleEnum("role").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.userId], name: "organization_memberships_pk" }),
    index("organization_memberships_user_idx").on(table.userId),
  ],
);

export const sessions = pgTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    state: sessionStateEnum("state").notNull().default("active"),
    ipHash: text("ip_hash"),
    userAgent: text("user_agent"),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    revokedReason: text("revoked_reason"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("auth_sessions_token_hash_uidx").on(table.tokenHash),
    index("auth_sessions_user_idx").on(table.userId),
    index("auth_sessions_org_idx").on(table.orgId),
    index("auth_sessions_expiry_idx").on(table.expiresAt),
    index("auth_sessions_user_active_created_idx").on(table.userId, table.createdAt).where(sql`${table.state} = 'active'`),
    index("auth_sessions_active_last_seen_idx").on(table.lastSeenAt).where(sql`${table.state} = 'active'`),
    index("auth_sessions_revoked_at_idx").on(table.revokedAt).where(sql`${table.state} = 'revoked'`),
    foreignKey({
      columns: [table.orgId, table.userId],
      foreignColumns: [organizationMemberships.orgId, organizationMemberships.userId],
      name: "auth_sessions_membership_fk",
    }).onDelete("cascade"),
    check("auth_sessions_token_hash_shape_chk", sql`${table.tokenHash} ~ '^[A-Za-z0-9_-]{43}$'`),
    check("auth_sessions_ip_hash_shape_chk", sql`${table.ipHash} IS NULL OR ${table.ipHash} ~ '^[A-Za-z0-9_-]{43}$'`),
    check("auth_sessions_user_agent_length_chk", sql`${table.userAgent} IS NULL OR char_length(${table.userAgent}) <= 1024`),
    check("auth_sessions_revocation_state_chk", sql`(${table.state} = 'active' AND ${table.revokedAt} IS NULL AND ${table.revokedReason} IS NULL) OR (${table.state} = 'revoked' AND ${table.revokedAt} IS NOT NULL AND ${table.revokedReason} IN ('logout', 'logout_all', 'user_session_management', 'organization_switch', 'active_session_limit', 'idle_expired', 'absolute_expired', 'password_reset', 'password_change', 'legacy'))`),
    check("auth_sessions_expiry_after_creation_chk", sql`${table.expiresAt} > ${table.createdAt}`),
    check("auth_sessions_last_seen_window_chk", sql`${table.lastSeenAt} >= ${table.createdAt} AND ${table.lastSeenAt} <= ${table.expiresAt}`),
    check("auth_sessions_revoked_at_window_chk", sql`${table.revokedAt} IS NULL OR ${table.revokedAt} >= ${table.createdAt}`),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    secretHash: text("secret_hash").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    allowedOrigins: jsonb("allowed_origins").$type<string[]>().notNull().default([]),
    allowedAssistants: jsonb("allowed_assistants").$type<string[]>().notNull().default([]),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "date" }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("api_keys_prefix_uidx").on(table.prefix),
    index("api_keys_org_idx").on(table.orgId),
  ],
);

export const organizationCredentials = pgTable(
  "organization_credentials",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    deletedByUserId: text("deleted_by_user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    /**
     * `server_auth` authenticates Acalys to the CUSTOMER's server (Runtime Server, Tools);
     * `provider` authenticates Acalys to a third party. Capabilities are derived from
     * family+provider+kind by credential-policy.ts and are never accepted from a caller.
     */
    family: text("family").$type<"server_auth" | "provider">().notNull().default("server_auth"),
    /** Reserved synthetic `custom-http` for server_auth; otherwise a provider catalogue key. */
    providerKey: text("provider_key").notNull().default("custom-http"),
    kind: text("kind").$type<"oauth2" | "hmac" | "bearer" | "api_key">().notNull().default("oauth2"),
    /** The Server Configuration dialog's "Enable Encryption" toggle. Non-secret config. */
    encryptionEnabled: boolean("encryption_enabled").notNull().default(false),
    /** OAuth2-only; null for HMAC and Bearer, which carry no endpoint configuration. */
    tokenUrl: text("token_url"),
    clientId: text("client_id"),
    scope: text("scope"),
    clientSecretCiphertext: text("client_secret_ciphertext").notNull(),
    clientSecretIv: text("client_secret_iv").notNull(),
    clientSecretTag: text("client_secret_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    /**
     * Non-secret provider configuration (a region, an account id). Plain rather than encrypted
     * because it is not secret, and hiding it would only stop an operator identifying which
     * provider account a Call used. Always `{}` for the server_auth family.
     */
    providerConfig: jsonb("provider_config").$type<Record<string, string>>().notNull().default({}),
    /** Monotonic, advanced by rotation. Identifies WHICH secret, never retains a superseded one. */
    secretVersion: integer("secret_version").notNull().default(1),
    /** At most one per (org, provider) may hold this, enforced by a partial unique index. */
    isDefault: boolean("is_default").notNull().default(false),
    verificationStatus: text("verification_status").$type<"unverified" | "verified" | "failed">().notNull().default("unverified"),
    verifiedAt: timestamp("verified_at", { withTimezone: true, mode: "date" }),
    verificationCheckedAt: timestamp("verification_checked_at", { withTimezone: true, mode: "date" }),
    /** A bounded machine-readable code, never an upstream response body. */
    verificationFailureCode: text("verification_failure_code"),
    secretRotatedAt: timestamp("secret_rotated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("organization_credentials_org_name_uidx").on(table.orgId, table.normalizedName).where(sql`${table.deletedAt} is null`),
    index("organization_credentials_org_created_idx").on(table.orgId, table.createdAt),
  ],
);

export const providerCatalogEntries = pgTable(
  "provider_catalog_entries",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    providerKey: text("provider_key").notNull(),
    displayName: text("display_name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    capabilities: jsonb("capabilities").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Whether an organization credential may name this provider. Projected from
     * provider-registry.ts, which requires a documented authenticated verification endpoint
     * before a provider is enabled. Defaults false so a provider added later cannot become
     * credential-bearing by omission.
     */
    acceptsCredential: boolean("accepts_credential").notNull().default(false),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("provider_catalog_kind_key_uidx").on(table.kind, table.providerKey),
    index("provider_catalog_kind_order_idx").on(table.kind, table.enabled, table.sortOrder),
  ],
);

/**
 * Tenant-owned carrier identity and encrypted credentials.
 *
 * Phone-number rows intentionally do not reference this table yet. The next checkpoint owns
 * migration away from their duplicated credential envelopes; landing both concerns in one
 * migration would make a credential backfill impossible to roll back independently.
 */
export const telephonyProviderAccounts = pgTable(
  "telephony_provider_accounts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    deletedByUserId: text("deleted_by_user_id").references(() => users.id, { onDelete: "set null" }),
    providerKey: text("provider_key").notNull(),
    catalogKind: text("catalog_kind").$type<"phone">().notNull().default("phone"),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    secretCiphertext: text("secret_ciphertext"),
    secretIv: text("secret_iv"),
    secretTag: text("secret_tag"),
    encryptionKeyVersion: integer("encryption_key_version"),
    secretVersion: integer("secret_version").notNull().default(1),
    /** Provider credential schema version the document was written under (0105). */
    credentialSchemaVersion: integer("credential_schema_version").notNull().default(1),
    verificationStatus: text("verification_status").$type<"unverified" | "verified" | "failed">().notNull().default("unverified"),
    verifiedAt: timestamp("verified_at", { withTimezone: true, mode: "date" }),
    verificationCheckedAt: timestamp("verification_checked_at", { withTimezone: true, mode: "date" }),
    verificationFailureCode: text("verification_failure_code"),
    verificationNextAllowedAt: timestamp("verification_next_allowed_at", { withTimezone: true, mode: "date" }),
    secretRotatedAt: timestamp("secret_rotated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.catalogKind, table.providerKey],
      foreignColumns: [providerCatalogEntries.kind, providerCatalogEntries.providerKey],
      name: "telephony_provider_accounts_catalog_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    unique("telephony_provider_accounts_org_id_id_provider_uidx")
      .on(table.orgId, table.id, table.providerKey),
    uniqueIndex("telephony_provider_accounts_org_provider_name_uidx")
      .on(table.orgId, table.providerKey, table.normalizedName)
      .where(sql`${table.deletedAt} is null`),
    index("telephony_provider_accounts_org_created_idx")
      .on(table.orgId, table.createdAt, table.id)
      .where(sql`${table.deletedAt} is null`),
  ],
);

/**
 * The authoritative model lifecycle registry (migration 0090), append-only.
 *
 * The current state of a (kind, provider, model) is its newest record that has taken effect; no
 * record means `unknown`, which never blocks. Written only by the operator CLI and migrations.
 */
export const modelLifecycleRecords = pgTable(
  "model_lifecycle_records",
  {
    id: text("id").primaryKey(),
    kind: text("kind").$type<"model" | "transcriber" | "voice">().notNull(),
    providerKey: text("provider_key").notNull(),
    modelId: text("model_id").notNull(),
    state: text("state").$type<"active" | "deprecated" | "retired" | "unknown">().notNull(),
    effectiveAt: timestamp("effective_at", { withTimezone: true, mode: "date" }).notNull(),
    replacementModelId: text("replacement_model_id"),
    sourceKind: text("source_kind").$type<"provider" | "operator">().notNull(),
    sourceReference: text("source_reference").notNull(),
    reason: text("reason"),
    recordedBy: text("recorded_by").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("model_lifecycle_records_lookup_idx").on(table.kind, table.providerKey, table.modelId, table.recordedAt, table.id),
  ],
);

export type TranscriberConfig = {
  provider: "deepgram" | "assembly-ai" | "whisper" | "gladia" | "speechmatics";
  model: string;
  language: string;
};

export type ModelConfig = {
  provider: "openai" | "anthropic" | "groq" | "together" | "anyscale" | "custom-llm";
  model: string;
  temperature: number;
  maxTokens?: number;
  systemPrompt: string;
  firstMessage: string;
  firstMessageMode: "assistant-speaks-first" | "user-speaks-first" | "assistant-speaks-first-with-model-generated-message";
};

export type VoiceChoice = {
  provider: "acalys" | "vapi" | "elevenlabs" | "playht" | "azure" | "cartesia" | "deepgram" | "openai" | "rime" | "lmnt";
  voiceId: string;
  name: string;
  model?: string;
  speed?: number;
  stability?: number;
  similarityBoost?: number;
};

export type VoiceConfig = VoiceChoice & {
  /**
   * Voices tried in order when the primary fails. Absent means a voice failure ends the Call,
   * which stays the default: substituting a voice the customer did not choose would change
   * what their caller hears without being asked.
   */
  fallbackPlan?: { voices: VoiceChoice[] };
};

export type AnalysisConfig = {
  structuredDataSchema: string;
  summaryPrompt: string;
  successEvaluationPrompt: string;
  successEvaluationRubric: "NumericScore" | "Checklist" | "Descriptive";
};

export type TranscriptPlanStored = {
  enabled: boolean;
  assistantName: string;
  userName: string;
};

export type AdvancedConfigStored = {
  silenceTimeoutSeconds: number;
  maxDurationSeconds: number;
  backgroundSound: "off" | "office" | "cafe" | "rain";
  recordingEnabled: boolean;
  transcriptPlan: TranscriptPlanStored;
  loggingEnabled: boolean;
  privacyMode: boolean;
  fullMessageHistoryEnabled: boolean;
};

export const tools = pgTable(
  "tools",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    deletedByUserId: text("deleted_by_user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    apiType: text("api_type").notNull(),
    version: text("version").notNull().default("v1"),
    draft: boolean("draft").notNull().default(false),
    description: text("description").notNull().default(""),
    async: boolean("async").notNull().default(false),
    strict: boolean("strict").notNull().default(false),
    revision: integer("revision").notNull().default(1),
    credentialId: text("credential_id").references(() => organizationCredentials.id, { onDelete: "restrict" }),
    configuration: jsonb("configuration").$type<Record<string, unknown>>().notNull(),
    publishedVersionId: text("published_version_id"),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    index("tools_org_created_idx").on(table.orgId, table.createdAt),
    index("tools_org_api_type_idx").on(table.orgId, table.apiType, table.createdAt),
    index("tools_org_credential_idx").on(table.orgId, table.credentialId),
  ],
);

export const toolHttpHeaders = pgTable(
  "tool_http_headers",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    toolId: text("tool_id").notNull().references(() => tools.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    valueCiphertext: text("value_ciphertext").notNull(),
    valueIv: text("value_iv").notNull(),
    valueTag: text("value_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("tool_http_headers_tool_position_uidx").on(table.toolId, table.position),
    index("tool_http_headers_org_tool_idx").on(table.orgId, table.toolId, table.position),
  ],
);

export const toolVersions = pgTable(
  "tool_versions",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    toolId: text("tool_id").notNull().references(() => tools.id, { onDelete: "cascade" }),
    versionNumber: integer("version_number").notNull(),
    label: text("label").notNull(),
    name: text("name").notNull().default("Untitled version"),
    description: text("description").notNull().default(""),
    sourceRevision: integer("source_revision").notNull(),
    snapshotSchemaVersion: integer("snapshot_schema_version").notNull().default(1),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
    snapshotHash: text("snapshot_hash").notNull(),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    publishedByActorType: text("published_by_actor_type").notNull(),
    publishedByActorId: text("published_by_actor_id").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("tool_versions_tool_number_uidx").on(table.toolId, table.versionNumber),
    uniqueIndex("tool_versions_tool_label_uidx").on(table.toolId, table.label),
    index("tool_versions_org_tool_number_idx").on(table.orgId, table.toolId, table.versionNumber),
    index("tool_versions_org_published_idx").on(table.orgId, table.publishedAt),
  ],
);

export const toolDrafts = pgTable(
  "tool_drafts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    toolId: text("tool_id").notNull().references(() => tools.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    basedOnVersionId: text("based_on_version_id").references(() => toolVersions.id, { onDelete: "set null" }),
    revision: integer("revision").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    async: boolean("async").notNull().default(false),
    strict: boolean("strict").notNull().default(false),
    credentialId: text("credential_id").references(() => organizationCredentials.id, { onDelete: "restrict" }),
    configuration: jsonb("configuration").$type<Record<string, unknown>>().notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("tool_drafts_tool_user_uidx").on(table.toolId, table.userId),
    index("tool_drafts_org_user_updated_idx").on(table.orgId, table.userId, table.updatedAt),
    index("tool_drafts_org_tool_idx").on(table.orgId, table.toolId),
    index("tool_drafts_org_credential_idx").on(table.orgId, table.credentialId),
  ],
);

export const toolDraftHttpHeaders = pgTable(
  "tool_draft_http_headers",
  {
    id: text("id").notNull(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    toolId: text("tool_id").notNull().references(() => tools.id, { onDelete: "cascade" }),
    draftId: text("draft_id").notNull().references(() => toolDrafts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    valueCiphertext: text("value_ciphertext").notNull(),
    valueIv: text("value_iv").notNull(),
    valueTag: text("value_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.draftId, table.id], name: "tool_draft_http_headers_pkey" }),
    uniqueIndex("tool_draft_http_headers_draft_position_uidx").on(table.draftId, table.position),
    index("tool_draft_http_headers_org_tool_draft_idx").on(table.orgId, table.toolId, table.draftId, table.position),
  ],
);

export const toolVersionHttpHeaders = pgTable(
  "tool_version_http_headers",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    toolId: text("tool_id").notNull().references(() => tools.id, { onDelete: "cascade" }),
    versionId: text("version_id").notNull().references(() => toolVersions.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    valueCiphertext: text("value_ciphertext").notNull(),
    valueIv: text("value_iv").notNull(),
    valueTag: text("value_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    encryptedValueHash: text("encrypted_value_hash").notNull(),
    position: integer("position").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("tool_version_http_headers_version_position_uidx").on(table.versionId, table.position),
    index("tool_version_http_headers_org_tool_version_idx").on(table.orgId, table.toolId, table.versionId, table.position),
  ],
);

export const assistantFolders = pgTable(
  "assistant_folders",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    position: integer("position").notNull().default(0),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("assistant_folders_org_name_uidx").on(table.orgId, table.normalizedName).where(sql`${table.deletedAt} is null`),
    index("assistant_folders_org_position_idx").on(table.orgId, table.position),
  ],
);

export const assistants = pgTable(
  "assistants",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    folderId: text("folder_id").references(() => assistantFolders.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    version: text("version").notNull().default("v1"),
    revision: integer("revision").notNull().default(1),
    position: integer("position").notNull().default(0),
    transcriber: jsonb("transcriber").$type<TranscriberConfig>().notNull(),
    model: jsonb("model").$type<ModelConfig>().notNull(),
    voice: jsonb("voice").$type<VoiceConfig>().notNull(),
    analysis: jsonb("analysis").$type<AnalysisConfig>().notNull(),
    advanced: jsonb("advanced").$type<AdvancedConfigStored>().notNull(),
    /**
     * Optional Assistant-level destination for PLATFORM webhook events. Empty means inherit
     * the organization default. Deliberately separate from `advanced.serverUrl`, which is
     * the reserved Vapi runtime Server URL and is versioned into immutable snapshots.
     */
    platformWebhookUrl: text("platform_webhook_url").notNull().default(""),
    /**
     * Canonical non-secret Runtime Server configuration -- where the FUTURE voice runtime
     * posts live-call runtime messages. Versioned Assistant behaviour, unlike
     * `platformWebhookUrl` above, which routes control-plane events by CURRENT config.
     * Header VALUES and the signing secret are never stored here; see assistantSecrets.
     */
    runtimeServer: jsonb("runtime_server").$type<RuntimeServerConfigStored>().notNull(),
    /**
     * A real column rather than a key inside `runtimeServer` so the database can own its
     * integrity: a composite FK proves same-organization ownership and ON DELETE RESTRICT
     * stops a credential being deleted while an Assistant still authenticates with it.
     */
    runtimeServerCredentialId: text("runtime_server_credential_id"),
    /**
     * INLINE structured-output definitions on this Assistant's artifact plan.
     *
     * Assistant configuration, never account-level saved resources: `artifactPlan.structuredOutputs`
     * carries complete definitions, and promoting them into `structured_outputs` would create
     * resources the customer never asked for. Saved references live in
     * `assistant_structured_output_bindings` instead.
     */
    artifactPlanStructuredOutputs: jsonb("artifact_plan_structured_outputs")
      .$type<Record<string, unknown>[]>().notNull().default([]),
    publishedVersionId: text("published_version_id"),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    deletedByUserId: text("deleted_by_user_id").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("assistants_org_id_id_uidx").on(table.orgId, table.id),
    index("assistants_org_created_idx").on(table.orgId, table.createdAt),
    index("assistants_org_folder_position_idx").on(table.orgId, table.folderId, table.position),
    index("assistants_org_name_idx").on(table.orgId, table.name),
  ],
);

export const squads = pgTable(
  "squads",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    entryAssistantId: text("entry_assistant_id").notNull(),
    /** Provider configuration applied to every member unless the member overrides it. */
    overrides: jsonb("overrides").$type<Record<string, unknown>>().notNull().default({}),
    /** Ordered name/value pairs substituted into member prompts. */
    variables: jsonb("variables").$type<unknown[]>().notNull().default([]),
    /** Operator-configurable handoff limits. Empty means the shipped defaults apply. */
    handoffPolicy: jsonb("handoff_policy").$type<Record<string, unknown>>().notNull().default({}),
    /** Optimistic concurrency, matching Assistants. */
    revision: integer("revision").notNull().default(1),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.entryAssistantId],
      foreignColumns: [assistants.orgId, assistants.id],
      name: "squads_entry_assistant_org_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    check("squads_name_length_chk", sql`char_length(trim(${table.name})) BETWEEN 1 AND 120`),
    check("squads_overrides_object_chk", sql`jsonb_typeof(${table.overrides}) = 'object'`),
    check("squads_variables_array_chk", sql`jsonb_typeof(${table.variables}) = 'array'`),
    check("squads_handoff_policy_object_chk", sql`jsonb_typeof(${table.handoffPolicy}) = 'object'`),
    check("squads_revision_positive_chk", sql`${table.revision} >= 1`),
    // Children reference their parent by (org_id, id), so a child can never be
    // re-parented into another organization's Squad.
    unique("squads_org_id_uidx").on(table.orgId, table.id),
    unique("squads_org_id_id_entry_uidx").on(table.orgId, table.id, table.entryAssistantId),
    index("squads_org_created_idx").on(table.orgId, table.createdAt),
    index("squads_org_entry_assistant_idx").on(table.orgId, table.entryAssistantId),
    index("squads_org_active_name_idx").on(table.orgId, table.name).where(sql`${table.deletedAt} IS NULL`),
  ],
);

/**
 * A Squad's members.
 *
 * Relational rather than JSON because a member NAMES an Assistant, and that relationship has to
 * be org-scoped by the database: a Squad assembled across organizations must be impossible to
 * store, not merely rejected by a service somebody could bypass.
 */
export const squadMembers = pgTable(
  "squad_members",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    squadId: text("squad_id").notNull(),
    /** Null for a transient member, which has no saved Assistant to reference. */
    assistantId: text("assistant_id"),
    /** An inline Assistant definition. Present exactly when `assistantId` is not. */
    transientAssistant: jsonb("transient_assistant").$type<Record<string, unknown>>(),
    /** How handoffs address this member; a transient member has no Assistant name to use. */
    memberName: text("member_name").notNull(),
    /** Applied to this member only, leaving the saved Assistant untouched. */
    assistantOverrides: jsonb("assistant_overrides").$type<Record<string, unknown>>().notNull().default({}),
    description: text("description").notNull().default(""),
    position: integer("position").notNull().default(0),
    /** Canvas arrangement -- the customer's work, and exactly what used to be discarded. */
    canvasX: doublePrecision("canvas_x").notNull().default(0),
    canvasY: doublePrecision("canvas_y").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.squadId],
      foreignColumns: [squads.orgId, squads.id],
      name: "squad_members_squad_org_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId, table.assistantId],
      foreignColumns: [assistants.orgId, assistants.id],
      name: "squad_members_assistant_org_fk",
    }).onDelete("restrict"),
    unique("squad_members_squad_assistant_uidx").on(table.squadId, table.assistantId),
    unique("squad_members_org_id_uidx").on(table.orgId, table.id),
    index("squad_members_org_squad_position_idx").on(table.orgId, table.squadId, table.position),
    index("squad_members_org_assistant_idx").on(table.orgId, table.assistantId),
  ],
);

/** A member's handoff tools: the named ways control can leave that Assistant. */
export const squadHandoffTools = pgTable(
  "squad_handoff_tools",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    squadMemberId: text("squad_member_id").notNull(),
    name: text("name").notNull(),
    /** What the caller hears at each handoff phase. */
    messages: jsonb("messages").$type<Record<string, unknown>[]>().notNull().default([]),
    /** When the handoff is refused rather than performed. */
    rejectionPlan: jsonb("rejection_plan").$type<Record<string, unknown>>().notNull().default({}),
    /** How much conversation history moves with the caller. */
    contextEngineeringPlan: jsonb("context_engineering_plan").$type<Record<string, unknown>>().notNull().default({}),
    /** Structured data pulled from the conversation and carried across. */
    variableExtractionPlan: jsonb("variable_extraction_plan").$type<Record<string, unknown>>().notNull().default({}),
    /** Derived variables: a name plus an expression evaluated against what the call holds. */
    variableAliases: jsonb("variable_aliases").$type<unknown[]>().notNull().default([]),
    /** JSON Schema for model-supplied handoff arguments, which become call variables. */
    functionParameters: jsonb("function_parameters").$type<Record<string, unknown>>().notNull().default({ type: "object", properties: {}, additionalProperties: false }),
    /** Spoken when the runtime returns no result of its own. */
    defaultResultMessage: text("default_result_message").notNull().default(""),
    position: integer("position").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.squadMemberId],
      foreignColumns: [squadMembers.orgId, squadMembers.id],
      name: "squad_handoff_tools_member_org_fk",
    }).onDelete("cascade"),
    unique("squad_handoff_tools_org_id_uidx").on(table.orgId, table.id),
    index("squad_handoff_tools_org_member_position_idx").on(table.orgId, table.squadMemberId, table.position),
  ],
);

/**
 * Where a handoff can send control.
 *
 * Org-scoped by composite foreign key, and constrained by trigger to an Assistant that is a
 * member of the SAME Squad -- handing control to an Assistant the Squad does not contain is not
 * a Squad any runtime could execute.
 */
export const squadHandoffDestinations = pgTable(
  "squad_handoff_destinations",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    handoffToolId: text("handoff_tool_id").notNull(),
    /** member | dynamic | squad -- modelled explicitly rather than inferred from which column is set. */
    destinationKind: text("destination_kind").$type<"member" | "dynamic" | "squad" | "transient-squad">().notNull().default("member"),
    /** Member destinations address by NAME, so a transient member is reachable. */
    toMemberName: text("to_member_name"),
    /** Kept alongside the name for saved members: the id is what the org-scoped FK can enforce. */
    toAssistantId: text("to_assistant_id"),
    /** Squad destinations. */
    toSquadId: text("to_squad_id"),
    entryMemberName: text("entry_member_name"),
    /** Dynamic destinations: where to ask, at call time, which member to hand off to. */
    server: jsonb("server").$type<Record<string, unknown>>(),
    /** A Squad defined inline, with no saved identity. */
    transientSquad: jsonb("transient_squad").$type<Record<string, unknown>>(),
    /** Extra arguments a dynamic destination's routing server receives. */
    parameters: jsonb("parameters").$type<Record<string, unknown>>().notNull().default({}),
    /** Most-specific-wins layering: destination over member over Squad. */
    assistantOverrides: jsonb("assistant_overrides").$type<Record<string, unknown>>().notNull().default({}),
    squadOverrides: jsonb("squad_overrides").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Per-destination plans, layered over the handoff tool's own.
     *
     * Nullable because absent and empty mean different things: NULL inherits the tool's plan,
     * `{}` is a destination that decided to carry no history / extract nothing. Defaulting
     * these to `{}` would silently turn every existing destination into the second.
     */
    contextEngineeringPlan: jsonb("context_engineering_plan").$type<Record<string, unknown>>(),
    variableExtractionPlan: jsonb("variable_extraction_plan").$type<Record<string, unknown>>(),
    condition: text("condition").notNull().default(""),
    message: text("message").notNull().default(""),
    position: integer("position").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.handoffToolId],
      foreignColumns: [squadHandoffTools.orgId, squadHandoffTools.id],
      name: "squad_handoff_destinations_tool_org_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId, table.toAssistantId],
      foreignColumns: [assistants.orgId, assistants.id],
      name: "squad_handoff_destinations_assistant_org_fk",
    }).onDelete("restrict"),
    index("squad_handoff_destinations_org_tool_position_idx").on(table.orgId, table.handoffToolId, table.position),
  ],
);

export const assistantDrafts = pgTable(
  "assistant_drafts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    // Dashboard/JWT drafts have a user; API-authored drafts intentionally do not. actorKey is
    // the stable ownership slot used for uniqueness and is immutable at the database layer.
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    actorKey: text("actor_key").notNull(),
    createdBy: text("created_by"),
    basedOnVersionId: text("based_on_version_id"),
    baseVersionLabel: text("base_version_label"),
    revision: integer("revision").notNull(),
    name: text("name").notNull(),
    transcriber: jsonb("transcriber").$type<TranscriberConfig>().notNull(),
    model: jsonb("model").$type<ModelConfig>().notNull(),
    voice: jsonb("voice").$type<VoiceConfig>().notNull(),
    analysis: jsonb("analysis").$type<AnalysisConfig>().notNull(),
    advanced: jsonb("advanced").$type<AdvancedConfigStored>().notNull(),
    runtimeServer: jsonb("runtime_server").$type<RuntimeServerConfigStored>().notNull(),
    runtimeServerCredentialId: text("runtime_server_credential_id"),
    serverUrlSecretMode: text("server_url_secret_mode").$type<"inherit" | "replace" | "clear">().notNull().default("inherit"),
    toolBindingsInitialized: boolean("tool_bindings_initialized").notNull().default(false),
    /** Inline artifact-plan definitions pending in this draft. See the Assistant column. */
    artifactPlanStructuredOutputs: jsonb("artifact_plan_structured_outputs")
      .$type<Record<string, unknown>[]>().notNull().default([]),
    /** Until the user first edits the selection, the draft inherits the shared bindings. */
    structuredOutputBindingsInitialized: boolean("structured_output_bindings_initialized").notNull().default(false),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("assistant_drafts_assistant_actor_uidx").on(table.assistantId, table.actorKey),
    index("assistant_drafts_org_user_updated_idx").on(table.orgId, table.userId, table.updatedAt),
    index("assistant_drafts_org_actor_updated_idx").on(table.orgId, table.actorKey, table.updatedAt),
    index("assistant_drafts_org_assistant_idx").on(table.orgId, table.assistantId),
  ],
);

export const assistantToolBindings = pgTable(
  "assistant_tool_bindings",
  {
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    toolId: text("tool_id").notNull().references(() => tools.id, { onDelete: "restrict" }),
    versionMode: text("version_mode").$type<"latest" | "pinned">().notNull(),
    toolVersionId: text("tool_version_id").references(() => toolVersions.id, { onDelete: "restrict" }),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.assistantId, table.toolId], name: "assistant_tool_bindings_pk" }),
    uniqueIndex("assistant_tool_bindings_assistant_position_uidx").on(table.assistantId, table.position),
    index("assistant_tool_bindings_org_tool_idx").on(table.orgId, table.toolId, table.assistantId),
  ],
);

export const assistantDraftToolBindings = pgTable(
  "assistant_draft_tool_bindings",
  {
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    draftId: text("draft_id").notNull().references(() => assistantDrafts.id, { onDelete: "cascade" }),
    toolId: text("tool_id").notNull().references(() => tools.id, { onDelete: "restrict" }),
    versionMode: text("version_mode").$type<"latest" | "pinned">().notNull(),
    toolVersionId: text("tool_version_id").references(() => toolVersions.id, { onDelete: "restrict" }),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.draftId, table.toolId], name: "assistant_draft_tool_bindings_pk" }),
    uniqueIndex("assistant_draft_tool_bindings_draft_position_uidx").on(table.draftId, table.position),
    index("assistant_draft_tool_bindings_org_tool_idx").on(table.orgId, table.toolId, table.assistantId, table.draftId),
  ],
);

export const assistantDraftInlineTools = pgTable(
  "assistant_draft_inline_tools",
  {
    id: text("id").notNull(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    draftId: text("draft_id").notNull().references(() => assistantDrafts.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    enabled: boolean("enabled").notNull().default(true),
    functionName: text("function_name"),
    destNumber: text("dest_number"),
    parameters: jsonb("parameters").$type<Record<string, unknown> | null>(),
    position: integer("position").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.draftId, table.id], name: "assistant_draft_inline_tools_pkey" }),
    uniqueIndex("assistant_draft_inline_tools_draft_position_uidx").on(table.draftId, table.position),
    index("assistant_draft_inline_tools_org_assistant_draft_idx").on(table.orgId, table.assistantId, table.draftId, table.position),
  ],
);

export const assistantDraftFiles = pgTable(
  "assistant_draft_file_bindings",
  {
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    draftId: text("draft_id").notNull().references(() => assistantDrafts.id, { onDelete: "cascade" }),
    fileId: text("file_id").notNull(),
    nameSnapshot: text("name_snapshot").notNull(),
    sizeSnapshot: text("size_snapshot").notNull(),
    position: integer("position").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.draftId, table.fileId], name: "assistant_draft_file_bindings_pk" }),
    uniqueIndex("assistant_draft_file_bindings_draft_position_uidx").on(table.draftId, table.position),
    index("assistant_draft_file_bindings_org_assistant_draft_idx").on(table.orgId, table.assistantId, table.draftId, table.position),
  ],
);

export const assistantDraftSecrets = pgTable(
  "assistant_draft_secrets",
  {
    draftId: text("draft_id").primaryKey().references(() => assistantDrafts.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    serverUrlSecretCiphertext: text("server_url_secret_ciphertext").notNull(),
    serverUrlSecretIv: text("server_url_secret_iv").notNull(),
    serverUrlSecretTag: text("server_url_secret_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    ...timestamps,
  },
  (table) => [index("assistant_draft_secrets_org_assistant_idx").on(table.orgId, table.assistantId)],
);

/**
 * Encrypted Runtime Server header VALUES for the published Assistant.
 *
 * Separate from `assistantSecrets` on purpose: that table exists to serve
 * `serverUrlSecretMode`, and migration 0007 enforces that a draft-secret row exists if and
 * only if the draft is in "replace" mode. Header values change independently of the signing
 * secret, so storing them there would have meant weakening those invariants for an
 * unrelated feature. `toolHttpHeaders` already models headers this way.
 */
export const assistantRuntimeServerHeaders = pgTable(
  "assistant_runtime_server_headers",
  {
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    valueCiphertext: text("value_ciphertext").notNull(),
    valueIv: text("value_iv").notNull(),
    valueTag: text("value_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.assistantId, table.name] }),
    uniqueIndex("assistant_runtime_server_headers_position_uidx").on(table.assistantId, table.position),
    index("assistant_runtime_server_headers_org_idx").on(table.orgId, table.assistantId, table.position),
  ],
);

/** The same, pending in a user's draft until publish. */
export const assistantDraftRuntimeServerHeaders = pgTable(
  "assistant_draft_runtime_server_headers",
  {
    draftId: text("draft_id").notNull().references(() => assistantDrafts.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    valueCiphertext: text("value_ciphertext").notNull(),
    valueIv: text("value_iv").notNull(),
    valueTag: text("value_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.draftId, table.name] }),
    uniqueIndex("assistant_draft_runtime_server_headers_position_uidx").on(table.draftId, table.position),
    index("assistant_draft_runtime_server_headers_org_idx").on(table.orgId, table.assistantId, table.position),
  ],
);

export const assistantInlineTools = pgTable(
  "assistant_inline_tools",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    enabled: boolean("enabled").notNull().default(true),
    functionName: text("function_name"),
    destNumber: text("dest_number"),
    parameters: jsonb("parameters").$type<Record<string, unknown> | null>(),
    position: integer("position").notNull().default(0),
    ...timestamps,
  },
  (table) => [index("assistant_inline_tools_assistant_idx").on(table.orgId, table.assistantId, table.position)],
);

export const assistantSecrets = pgTable(
  "assistant_secrets",
  {
    assistantId: text("assistant_id").primaryKey().references(() => assistants.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    serverUrlSecretCiphertext: text("server_url_secret_ciphertext"),
    serverUrlSecretIv: text("server_url_secret_iv"),
    serverUrlSecretTag: text("server_url_secret_tag"),
    keyVersion: integer("key_version").notNull().default(1),
    ...timestamps,
  },
  (table) => [index("assistant_secrets_org_idx").on(table.orgId)],
);

export const assistantFiles = pgTable(
  "assistant_file_bindings",
  {
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    fileId: text("file_id").notNull(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    nameSnapshot: text("name_snapshot").notNull(),
    sizeSnapshot: text("size_snapshot").notNull(),
    position: integer("position").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.assistantId, table.fileId], name: "assistant_file_bindings_pk" }),
    index("assistant_file_bindings_org_idx").on(table.orgId),
  ],
);

export const assistantVersions = pgTable(
  "assistant_versions",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    versionNumber: integer("version_number").notNull(),
    label: text("label").notNull(),
    name: text("name").notNull().default("Untitled version"),
    description: text("description").notNull().default(""),
    sourceRevision: integer("source_revision").notNull(),
    snapshotSchemaVersion: integer("snapshot_schema_version").notNull().default(1),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
    snapshotHash: text("snapshot_hash").notNull(),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    publishedByUserId: text("published_by_user_id").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("assistant_versions_assistant_number_uidx").on(table.assistantId, table.versionNumber),
    uniqueIndex("assistant_versions_assistant_label_uidx").on(table.assistantId, table.label),
    index("assistant_versions_org_assistant_number_idx").on(table.orgId, table.assistantId, table.versionNumber),
    index("assistant_versions_org_published_idx").on(table.orgId, table.publishedAt),
  ],
);

export const PHONE_NUMBER_LIFECYCLES = [
  "connecting", "active", "action_required", "failing",
  "releasing", "release_blocked", "released", "unmanaged",
] as const;
export type PhoneNumberLifecycle = typeof PHONE_NUMBER_LIFECYCLES[number];

export const phoneNumbers = pgTable(
  "phone_numbers",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    number: text("number"),
    sipUri: text("sip_uri"),
    name: text("name").notNull().default(""),
    revision: integer("revision").notNull().default(1),
    smsEnabled: boolean("sms_enabled").notNull().default(false),
    /**
     * What answers this number. At most one is set; both null means the number is unrouted,
     * and an inbound call is refused rather than answered by a default.
     *
     * No third "kind" column: two nullable ids plus the mutual-exclusion CHECK already make
     * every state say exactly one thing, and a redundant discriminator would be one more
     * value that can disagree with the ids it describes.
     */
    inboundAssistantId: text("inbound_assistant_id"),
    inboundSquadId: text("inbound_squad_id"),
    /** Dialable E.164 used when the routed target cannot take the call; empty means none. */
    fallbackDestination: text("fallback_destination").notNull().default(""),
    /**
     * Where Acalys reports on a call to THIS number, and the header names those requests
     * carry. Header VALUES live encrypted in `phoneNumberServerHeaders`; only the names are
     * here, so a read can describe the configuration without decrypting anything.
     */
    server: jsonb("server").$type<PhoneNumberServerStored>().notNull().default(DEFAULT_PHONE_NUMBER_SERVER),
    /**
     * A real column rather than a key inside `server`, so a composite foreign key can prove
     * same-organization ownership and ON DELETE RESTRICT can refuse to delete a credential a
     * number still authenticates with.
     */
    serverCredentialId: text("server_credential_id"),
    registrationStatus: text("registration_status").notNull().default("legacy"),
    /**
     * Whether the CARRIER points at Acalys, which is a different question from whether Acalys
     * holds this number's credentials.
     *
     * `registrationStatus` answers the second and is frozen once a number is registered. A
     * number can be fully registered and still unreachable because its voice webhook names a
     * previous vendor, so the two are separate observed states and inbound readiness needs
     * both.
     */
    carrierProvisioningStatus: text("carrier_provisioning_status").$type<
      "not_provisioned" | "pending" | "ready" | "requires_setup" | "failed"
    >().notNull().default("not_provisioned"),
    carrierDesiredRevision: text("carrier_desired_revision"),
    /** Set only by a pass that read the number back from the carrier and found it equal. */
    carrierObservedRevision: text("carrier_observed_revision"),
    carrierFailureCode: text("carrier_failure_code"),
    carrierReconciledAt: timestamp("carrier_reconciled_at", { withTimezone: true, mode: "date" }),
    /** Exact routes last observed after provisioning; teardown ownership survives base URL rotation. */
    carrierOwnedVoiceUrl: text("carrier_owned_voice_url"),
    carrierOwnedConnectionId: text("carrier_owned_connection_id"),
    carrierOwnedStatusCallback: text("carrier_owned_status_callback"),
    /** The SmsUrl Acalys read back after turning SMS on (0143); null when SMS routing is not ours. */
    carrierOwnedSmsUrl: text("carrier_owned_sms_url"),
    /** Frozen provider identity used by durable teardown; the database owns its FK. */
    telephonySipBindingId: text("telephony_sip_binding_id"),
    /** Soft-delete intent. Provider credentials remain until deprovisionedAt is committed. */
    deletionRequestedAt: timestamp("deletion_requested_at", { withTimezone: true, mode: "date" }),
    deprovisionedAt: timestamp("deprovisioned_at", { withTimezone: true, mode: "date" }),
    providerSecretCiphertext: text("provider_secret_ciphertext"),
    providerSecretIv: text("provider_secret_iv"),
    providerSecretTag: text("provider_secret_tag"),
    providerSecretKeyVersion: integer("provider_secret_key_version"),
    /**
     * The carrier account this registration authenticates through (0104). Mutually exclusive
     * with the legacy `providerSecret*` envelope, written once, and retained after deletion so
     * teardown still reaches the account that configured the carrier.
     */
    telephonyProviderAccountId: text("telephony_provider_account_id"),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    /** Closed code of the last unfinished teardown attempt (0139); cleared when released. */
    releaseFailureCode: text("release_failure_code"),
    /** Whether the teardown job retries by itself; false needs a person (`release_blocked`). */
    releaseFailureRetryable: boolean("release_failure_retryable"),
    /**
     * The number's lifecycle, GENERATED by the database from the columns above (0139) and never
     * written. Deriving it is what keeps it from disagreeing with the state it names.
     */
    lifecycle: text("lifecycle").$type<PhoneNumberLifecycle>().notNull()
      .generatedAlwaysAs(sql`CASE
      WHEN deprovisioned_at IS NOT NULL THEN 'released'
      WHEN deleted_at IS NOT NULL AND deletion_requested_at IS NULL THEN 'released'
      WHEN deletion_requested_at IS NOT NULL AND release_failure_retryable = false THEN 'release_blocked'
      WHEN deletion_requested_at IS NOT NULL THEN 'releasing'
      WHEN registration_status = 'legacy' THEN 'unmanaged'
      WHEN carrier_provisioning_status = 'ready' THEN 'active'
      WHEN carrier_provisioning_status = 'requires_setup' THEN 'action_required'
      WHEN carrier_provisioning_status = 'failed' THEN 'failing'
      ELSE 'connecting'
    END`),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.telephonyProviderAccountId, table.provider],
      foreignColumns: [
        telephonyProviderAccounts.orgId,
        telephonyProviderAccounts.id,
        telephonyProviderAccounts.providerKey,
      ],
      name: "phone_numbers_telephony_provider_account_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    index("phone_numbers_telephony_provider_account_idx").on(table.telephonyProviderAccountId)
      .where(sql`${table.telephonyProviderAccountId} IS NOT NULL`),
    // Tenancy is structural: a composite key cannot be pointed at another organization's
    // Assistant, Squad or credential, and RESTRICT refuses a hard delete rather than
    // silently unrouting a number that is still ringing.
    foreignKey({
      columns: [table.orgId, table.inboundAssistantId],
      foreignColumns: [assistants.orgId, assistants.id],
      name: "phone_numbers_inbound_assistant_org_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    foreignKey({
      columns: [table.orgId, table.inboundSquadId],
      foreignColumns: [squads.orgId, squads.id],
      name: "phone_numbers_inbound_squad_org_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    foreignKey({
      columns: [table.orgId, table.serverCredentialId],
      foreignColumns: [organizationCredentials.orgId, organizationCredentials.id],
      name: "phone_numbers_server_credential_fk",
    }).onDelete("restrict"),
    check(
      "phone_numbers_single_inbound_target_chk",
      sql`NOT (${table.inboundAssistantId} IS NOT NULL AND ${table.inboundSquadId} IS NOT NULL)`,
    ),
    check(
      "phone_numbers_fallback_destination_chk",
      sql`${table.fallbackDestination} = '' OR ${table.fallbackDestination} ~ '^\+[1-9][0-9]{6,14}$'`,
    ),
    index("phone_numbers_org_created_idx").on(table.orgId, table.createdAt),
    index("phone_numbers_inbound_assistant_idx").on(table.orgId, table.inboundAssistantId)
      .where(sql`${table.inboundAssistantId} IS NOT NULL`),
    index("phone_numbers_inbound_squad_idx").on(table.orgId, table.inboundSquadId)
      .where(sql`${table.inboundSquadId} IS NOT NULL`),
    index("phone_numbers_telephony_sip_binding_idx").on(table.telephonySipBindingId)
      .where(sql`${table.telephonySipBindingId} IS NOT NULL`),
    index("phone_numbers_deprovision_pending_idx").on(table.deletionRequestedAt, table.id)
      .where(sql`${table.deletionRequestedAt} IS NOT NULL AND ${table.deprovisionedAt} IS NULL`),
  ],
);

/** Every lifecycle change of a phone number, written by trigger (0139) and relayed by the worker. */
export const phoneNumberLifecycleTransitions = pgTable("phone_number_lifecycle_transitions", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
  orgId: text("org_id").notNull(),
  phoneNumberId: text("phone_number_id").notNull(),
  fromState: text("from_state").$type<PhoneNumberLifecycle>(),
  toState: text("to_state").$type<PhoneNumberLifecycle>().notNull(),
  code: text("code"),
  occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  relayedAt: timestamp("relayed_at", { withTimezone: true, mode: "date" }),
});

/**
 * Encrypted Server URL header VALUES for a phone number.
 *
 * Header values routinely carry API keys, so they are held here rather than in the
 * configuration document -- the shape `toolHttpHeaders` and `assistantRuntimeServerHeaders`
 * already use -- which keeps them out of anything diffable or loggable.
 */
export const phoneNumberServerHeaders = pgTable(
  "phone_number_server_headers",
  {
    phoneNumberId: text("phone_number_id").notNull().references(() => phoneNumbers.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    valueCiphertext: text("value_ciphertext").notNull(),
    valueIv: text("value_iv").notNull(),
    valueTag: text("value_tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.phoneNumberId, table.name] }),
    uniqueIndex("phone_number_server_headers_position_uidx").on(table.phoneNumberId, table.position),
    index("phone_number_server_headers_org_idx").on(table.orgId, table.phoneNumberId, table.position),
  ],
);

export const calls = pgTable(
  "calls",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    batchId: text("batch_id"),
    createdByActorType: text("created_by_actor_type").notNull(),
    createdByActorId: text("created_by_actor_id"),
    type: callTypeEnum("type").notNull(),
    status: callStatusEnum("status").notNull(),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "restrict" }),
    targetKind: text("target_kind").$type<"assistant" | "squad">().notNull().default("assistant"),
    squadId: text("squad_id"),
    assistantVersionRequested: text("assistant_version_requested"),
    resolvedAssistantVersionId: text("resolved_assistant_version_id").references(() => assistantVersions.id, { onDelete: "restrict" }),
    resolvedAssistantVersionLabel: text("resolved_assistant_version_label"),
    /**
     * Whether this Call is still eligible for the one-time legacy Tool re-resolution.
     *
     * `false` means it is governed by the durable runtime-resolution contract and may NEVER enter
     * that path -- either because it was created under the contract, or because its one allowed
     * compatibility transition already happened. `true` is the closed pre-0056 population.
     *
     * Recorded rather than inferred from "does a resolution row exist", because absence is also
     * what a bug looks like, and a compatibility path keyed on absence would silently re-resolve
     * a modern Call that had already been admitted against something else.
     *
     * Defaulted `false` in the database, so a writer that omits it -- including an older binary
     * -- can never mint a new eligible Call.
     */
    legacyRehydrationEligible: boolean("legacy_rehydration_eligible").notNull().default(false),
    /**
     * When the one-time legacy rehydration ran, under 0056+. Write-once, eligible Calls only.
     *
     * NULL does NOT prove a Call was never rehydrated: recoveries performed before this column
     * existed are evidenced by the resolution's LEGACY_CALL_RUNTIME_REHYDRATED warning instead.
     */
    runtimeRehydratedAt: timestamp("runtime_rehydrated_at", { withTimezone: true, mode: "date" }),
    phoneNumberId: text("phone_number_id").references(() => phoneNumbers.id, { onDelete: "restrict" }),
    /**
     * Versioned carrier/media identity selected once for a phone Call. NULL on web Calls,
     * pre-0107 history, and an outbound Call that is still waiting in `scheduled`.
     */
    telephonySnapshotVersion: integer("telephony_snapshot_version"),
    telephonyProvider: text("telephony_provider"),
    telephonyCredentialSource: text("telephony_credential_source")
      .$type<"provider_account" | "legacy_phone_number">(),
    telephonyProviderAccountId: text("telephony_provider_account_id"),
    /** Carrier credential generation at admission; never encryption material or a key version. */
    telephonyProviderSecretVersion: integer("telephony_provider_secret_version"),
    /** Carrier-signed From for inbound; registered source number for outbound. */
    callerNumber: text("caller_number"),
    /** LiveKit project/binding selected for the call's SIP media path. */
    telephonySipBindingId: text("telephony_sip_binding_id"),
    customer: jsonb("customer").$type<Record<string, unknown> | null>(),
    assistantOverrides: jsonb("assistant_overrides").$type<Record<string, unknown>>().notNull().default({}),
    artifactVariableValues: jsonb("artifact_variable_values").$type<Record<string, unknown> | null>(),
    artifactVariableProvenance: jsonb("artifact_variable_provenance").$type<Record<string, unknown> | null>(),
    scheduleEarliestAt: timestamp("schedule_earliest_at", { withTimezone: true, mode: "date" }),
    scheduleLatestAt: timestamp("schedule_latest_at", { withTimezone: true, mode: "date" }),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    customerPhone: text("customer_phone"),
    durationMs: bigint("duration_ms", { mode: "number" }),
    endedReason: text("ended_reason"),
    answerKind: callAnswerKindEnum("answer_kind"),
    answerDetectionSource: text("answer_detection_source"),
    answerDetectionConfidence: real("answer_detection_confidence"),
    answerDetectionAt: timestamp("answer_detection_at", { withTimezone: true, mode: "date" }),
    /** Automatic voicemail detection's facts, recorded with its verdict (0111). */
    voicemailDetectionReason: text("voicemail_detection_reason"),
    voicemailBeepObserved: boolean("voicemail_beep_observed"),
    voicemailDeliveryOutcome: text("voicemail_delivery_outcome"),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    index("calls_org_created_idx").on(table.orgId, table.createdAt),
    index("calls_org_assistant_created_idx").on(table.orgId, table.assistantId, table.createdAt),
    index("calls_org_status_created_idx").on(table.orgId, table.status, table.createdAt),
    foreignKey({
      columns: [table.orgId, table.telephonyProviderAccountId, table.telephonyProvider],
      foreignColumns: [
        telephonyProviderAccounts.orgId,
        telephonyProviderAccounts.id,
        telephonyProviderAccounts.providerKey,
      ],
      name: "calls_telephony_provider_account_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    index("calls_telephony_provider_account_idx").on(table.telephonyProviderAccountId)
      .where(sql`${table.telephonyProviderAccountId} IS NOT NULL`),
    index("calls_telephony_sip_binding_idx").on(table.telephonySipBindingId)
      .where(sql`${table.telephonySipBindingId} IS NOT NULL`),
    check(
      "calls_target_identity_chk",
      sql`(${table.targetKind} = 'assistant' AND ${table.squadId} IS NULL) OR (${table.targetKind} = 'squad' AND ${table.squadId} IS NOT NULL)`,
    ),
    index("calls_org_squad_created_idx").on(table.orgId, table.squadId, table.createdAt).where(sql`${table.squadId} IS NOT NULL`),
  ],
);

export const organizationConcurrencyLimits = pgTable(
  "organization_concurrency_limits",
  {
    orgId: text("org_id").primaryKey().references(() => organizations.id, { onDelete: "cascade" }),
    concurrencyLimit: integer("concurrency_limit").notNull().default(10),
    activeLeaseCount: integer("active_lease_count").notNull().default(0),
    lastDispatchTurn: bigint("last_dispatch_turn", { mode: "number" }).notNull().default(0),
    lastDispatchTurnAt: timestamp("last_dispatch_turn_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
);

/**
 * The frozen Squad universe one Call may actually enter.
 *
 * `callRuntimeResolutions` freezes the ADMITTED Squad. This freezes every Squad reachable from it
 * through a `squad`-kind handoff destination, so a Call that hands off into another Squad
 * mid-conversation resolves it from admitted state rather than from live control-plane storage.
 *
 * Holds resolution INPUTS -- per-member base version identities and `assistantOverrides`, plus the
 * Squad-wide `membersOverrides` -- never a pre-resolved effective member. Precedence belongs to the
 * canonical resolver alone; freezing its output would make every future precedence correction a
 * historical-compatibility problem.
 *
 * NODES ONLY. Arrival configuration is EDGE state and must never be denormalised onto a node:
 *
 * ```
 *   node   Squad B          members, their assistantOverrides, B's own membersOverrides
 *   edge   A --> B          that destination's squadOverrides / assistantOverrides
 *   edge   C --> B          a DIFFERENT destination's overrides, into the same Squad
 * ```
 *
 * Two edges can reach one Squad with different arrival overrides, so a `(call_id, squad_id)` row
 * cannot represent them and must not try. Edges are already frozen where they belong -- inside
 * the SOURCE member's `handoffTools[].destinations[]` -- and the canonical resolver takes the
 * node and the arrival as separate arguments precisely so this stays true.
 */
export const callRuntimeSquadGraphs = pgTable(
  "call_runtime_squad_graphs",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "cascade" }),
    /** Null for a transient node, which has no saved Squad to reference. */
    squadId: text("squad_id"),
    /** `admitted` is the Squad the Call started in; `reachable` was found by walking destinations. */
    origin: text("origin").$type<"admitted" | "reachable" | "transient" | "dynamic">().notNull(),
    /** The digest identity of an inline definition; null for saved nodes. */
    transientDigest: text("transient_digest"),
    entryMemberName: text("entry_member_name").notNull(),
    /**
     * The Squad's `revision` at freeze time -- the coherence token.
     *
     * The application runs at READ COMMITTED, so one transaction is not one snapshot. Every
     * Squad in a universe is read `FOR SHARE` (which blocks writers, who all bump this column
     * under the same row lock) and every revision is re-verified before commit, so a stored
     * universe corresponds to a real point-in-time state rather than a mix of several.
     */
    /** Null for a transient node: there is no control-plane row for it to be a revision of. */
    squadRevision: integer("squad_revision"),
    /** The Squad-wide override layer: `membersOverrides`. Node state, never arrival state. */
    membersOverrides: jsonb("members_overrides").$type<Record<string, unknown>>().notNull().default({}),
    variables: jsonb("variables").$type<Array<{ name: string; value: string }>>().notNull().default([]),
    policy: jsonb("policy").$type<Record<string, unknown>>().notNull().default({}),
    members: jsonb("members")
      .$type<Array<{
        memberName: string;
        assistantId: string | null;
        assistantVersionId: string | null;
        handoffTools?: unknown[];
        assistantOverrides?: Record<string, unknown>;
        transientAssistant?: Record<string, unknown> | null;
      }>>()
      .notNull()
      .default([]),
    frozenAt: timestamp("frozen_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("call_runtime_squad_graphs_call_squad_uidx").on(table.callId, table.squadId),
    index("call_runtime_squad_graphs_org_call_idx").on(table.orgId, table.callId),
  ],
);

export const callRuntimeResolutions = pgTable(
  "call_runtime_resolutions",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "restrict" }),
    assistantVersionId: text("assistant_version_id").notNull().references(() => assistantVersions.id, { onDelete: "restrict" }),
    assistantVersionLabel: text("assistant_version_label").notNull(),
    selectedBy: text("selected_by").notNull(),
    /**
     * What arrival semantics this Call was ADMITTED under. Null for Calls that predate them.
     *
     * Lets a completed boundary with no arrival be read correctly: normal for a historical Call,
     * a gap in the record for one admitted under C.4D.
     */
    arrivalTruthVersion: integer("arrival_truth_version"),
    /**
     * Which immutable Tool version executed for this Call, and how it was chosen.
     *
     * `selectionMode`/`requestedVersion`/`configHash` are optional because rows written before
     * migration 0054 do not carry them and this history is never rewritten. A `latest` entry has
     * no `requestedVersion`: the Assistant asked for no particular label, and recording one would
     * make a floating reference look retrospectively pinned. The key set is a closed allowlist
     * enforced by `validate_call_runtime_resolution`, so executable configuration and secrets
     * cannot be stored here even by a caller that tries.
     */
    toolVersions: jsonb("tool_versions").$type<Array<{
      toolId: string;
      toolVersionId: string;
      toolVersion: string;
      selectionMode?: "latest" | "pinned";
      requestedVersion?: string | null;
      configHash?: string;
      /** Where this Tool's tool-call envelope is delivered. A destination kind and URL hash only. */
      route?: { destination: "tool" | "assistant_runtime_server" | "phone_number_server"; urlHash: string };
    }>>().notNull().default([]),
    /**
     * Which provider account this Call was admitted against, per provider.
     *
     * REFERENCES ONLY -- a credential id and the secret version current at admission. Never
     * ciphertext, IV, tag, key version or plaintext: material frozen here would outlive the
     * customer's own rotation, deletion and revocation. The worker resolves the secret at
     * execution time, so a rotation during a Call takes effect on the next provider connection.
     *
     * Empty for Calls admitted before migration 0058, and on a deployment where every provider
     * falls back to the platform account. The closed key allowlist is enforced by
     * `validate_call_runtime_resolution`.
     */
    providerCredentials: jsonb("provider_credentials").$type<Array<
      | { providerKey: string; source: "organization"; credentialId: string; secretVersion: number }
      | { providerKey: string; source: "platform"; platformAccount: "openai" | "deepgram" }
    >>().notNull().default([]),
    /** Set for a Squad Call: the Squad, the member that answered, and every admitted member. */
    squadId: text("squad_id"),
    squadEntryMemberName: text("squad_entry_member_name"),
    squadOverrides: jsonb("squad_overrides").$type<Record<string, unknown>>().notNull().default({}),
    squadVariables: jsonb("squad_variables").$type<Array<{ name: string; value: string }>>().notNull().default([]),
    squadPolicy: jsonb("squad_policy").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Every admitted member, and the handoff topology frozen with it.
     *
     * The tools are here rather than read live because routing IS part of what a Call was
     * admitted to: a member's reachable destinations changing mid-conversation would send a
     * caller somewhere this Call never agreed to.
     */
    squadMembers: jsonb("squad_members")
      .$type<Array<{
        memberName: string;
        assistantId: string | null;
        assistantVersionId: string | null;
        handoffTools?: unknown[];
        assistantOverrides?: Record<string, unknown>;
        transientAssistant?: Record<string, unknown> | null;
      }>>()
      .notNull()
      .default([]),
    warnings: jsonb("warnings").$type<Array<{ code: string; message: string }>>().notNull().default([]),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("call_runtime_resolutions_call_uidx").on(table.callId),
    index("call_runtime_resolutions_org_call_idx").on(table.orgId, table.callId),
    index("call_runtime_resolutions_assistant_version_idx").on(table.orgId, table.assistantVersionId),
  ],
);

/**
 * The long-lived LiveKit SIP configuration one project needs before it can take a phone call.
 *
 * An inbound trunk and a dispatch rule are configuration, not per-call resources. LiveKit
 * documents both as long-lived and warns specifically against creating a dispatch rule per
 * call, so they are provisioned when a number becomes telephony-ready and reconciled on their
 * own schedule -- never from the ringing path.
 *
 * ## Keyed by project, because that is the isolation boundary LiveKit has
 *
 * One binding per LiveKit SERVER, enforced by a partial unique index. Not per phone number:
 * LiveKit selects an inbound trunk by called number, calling number and source address, and
 * the called number here is a per-call room token, so the trunk must be a wildcard -- and
 * LiveKit refuses a second wildcard trunk in one project both at creation and at match time.
 * Not per credential either: a project has one trunk namespace and may have several API keys,
 * so two organizations with different credentials for one server share its trunk. An
 * organization wanting a hard boundary gets one by bringing its own project, which Phase 3A.1
 * already supports.
 */
export const livekitSipBindings = pgTable(
  "livekit_sip_bindings",
  {
    id: text("id").primaryKey(),
    /**
     * The organization whose credential ADMINISTERS this binding, not an exclusive owner:
     * organizations sharing a project share its trunk. NULL for the deployment's own project.
     */
    orgId: text("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    projectSource: text("project_source").$type<"platform" | "organization">().notNull(),
    projectCredentialId: text("project_credential_id"),
    projectServerUrl: text("project_server_url").notNull(),

    /**
     * The SIP credential the carrier authenticates the INVITE with. Generated by Acalys and
     * encrypted at rest; the plaintext reaches exactly one place, the answering document.
     */
    /** Frozen: a call answered against one SIP host must keep resolving to that host. */
    sipEndpointHost: text("sip_endpoint_host").notNull(),
    sipUsername: text("sip_username").notNull(),
    sipPasswordCiphertext: text("sip_password_ciphertext").notNull(),
    sipPasswordIv: text("sip_password_iv").notNull(),
    sipPasswordTag: text("sip_password_tag").notNull(),
    sipPasswordKeyVersion: integer("sip_password_key_version").notNull(),
    /** Advances on rotation only, so the revision below can cover the credential without it. */
    secretGeneration: integer("secret_generation").notNull().default(1),
    /**
     * The generation LiveKit has been OBSERVED to accept.
     *
     * LiveKit does not return an inbound trunk's password, so no readback can establish which
     * secret it holds. This is explicit write evidence: it advances only after a successful
     * `UpdateSIPInboundTrunk` applying exactly that secret. Readiness requires the two to be
     * equal, so a call can never be answered with a credential the trunk would reject.
     */
    remoteSecretGeneration: integer("remote_secret_generation").notNull().default(0),

    remoteInboundTrunkId: text("remote_inbound_trunk_id"),
    remoteDispatchRuleId: text("remote_dispatch_rule_id"),

    /** A hash of the configuration Acalys wants. Never contains secret material. */
    desiredRevision: text("desired_revision").notNull(),
    /** Set only by a pass that read the remote objects back and found them equal. */
    observedRevision: text("observed_revision"),

    status: text("status").$type<
      "pending" | "provisioning" | "ready" | "degraded" | "delete_pending" | "deleted" | "failed"
    >().notNull().default("pending"),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true, mode: "date" }),
    /** Retired rather than deleted: calls that froze it must stay resolvable. */
    retiredAt: timestamp("retired_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    // `coalesce` because NULLs do not conflict in a unique index, which would have allowed
    // unlimited platform bindings -- the exact case this index exists to refuse.
    // The server alone: a LiveKit project has one trunk namespace regardless of how many API
    // keys address it, and two live bindings for one server would be two wildcard trunks.
    uniqueIndex("livekit_sip_bindings_live_project_uidx")
      .on(table.projectServerUrl)
      .where(sql`${table.retiredAt} IS NULL`),
    index("livekit_sip_bindings_reconcile_idx")
      .on(table.status, table.lastReconciledAt)
      .where(sql`${table.retiredAt} IS NULL`),
    index("livekit_sip_bindings_org_idx").on(table.orgId).where(sql`${table.orgId} IS NOT NULL`),
  ],
);

/** An additional inbound trunk trusting a carrier by source address; see migration 0127. */
export const livekitSipIpTrunks = pgTable("livekit_sip_ip_trunks", {
  id: text("id").primaryKey(),
  sipBindingId: text("sip_binding_id").notNull().references(() => livekitSipBindings.id, { onDelete: "restrict" }),
  trustKey: text("trust_key").notNull(),
  desiredRevision: text("desired_revision").notNull(),
  observedRevision: text("observed_revision"),
  status: text("status").$type<"pending" | "provisioning" | "ready" | "degraded" | "failed" | "retired">().notNull().default("pending"),
  failureCode: text("failure_code"),
  remoteTrunkId: text("remote_trunk_id"),
  remoteDispatchRuleId: text("remote_dispatch_rule_id"),
  lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true, mode: "date" }),
  retiredAt: timestamp("retired_at", { withTimezone: true, mode: "date" }),
  ...timestamps,
});

/**
 * A caller ringing in a trunk-first LiveKit room, recorded by the runtime worker and decided by
 * the control plane's admitter (0130). A request, never evidence: the admitter re-reads the SIP
 * participant from LiveKit before deciding.
 */
export const sipTrunkFirstArrivals = pgTable("sip_trunk_first_arrivals", {
  id: text("id").primaryKey(),
  ipTrunkId: text("ip_trunk_id").notNull().references(() => livekitSipIpTrunks.id, { onDelete: "restrict" }),
  roomName: text("room_name").notNull(),
  jobId: text("job_id").notNull(),
  state: text("state").$type<"pending" | "admitting" | "admitted" | "refused">().notNull().default("pending"),
  outcomeCode: text("outcome_code"),
  admissionId: text("admission_id"),
  attempts: integer("attempts").notNull().default(0),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
  receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  settledAt: timestamp("settled_at", { withTimezone: true, mode: "date" }),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
}, (table) => [uniqueIndex("sip_trunk_first_arrivals_room_uidx").on(table.roomName)]);

/**
 * Single-use callback nonces for carriers whose signature does not cover the body (0128).
 * Each nonce is bound to a digest of the first request that carried it; no body is kept.
 */
export const carrierWebhookNonces = pgTable(
  "carrier_webhook_nonces",
  {
    provider: text("provider").notNull(),
    accountIdentifier: text("account_identifier").notNull(),
    nonce: text("nonce").notNull(),
    requestDigest: text("request_digest").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true, mode: "date" }).notNull(),
    retainUntil: timestamp("retain_until", { withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.provider, table.accountIdentifier, table.nonce], name: "carrier_webhook_nonces_pkey" }),
  ],
);

/**
 * One outbound SIP path: a tenant carrier account joined to one LiveKit project (0108).
 *
 * Desired and observed state for the carrier trunk and credential list in the customer's carrier
 * account and the LiveKit outbound trunk, plus the Acalys-generated SIP credential they share.
 */
export const telephonyOutboundTrunkBindings = pgTable(
  "telephony_outbound_trunk_bindings",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    providerKey: text("provider_key").notNull(),
    telephonyProviderAccountId: text("telephony_provider_account_id").notNull(),
    projectSource: text("project_source").$type<"platform" | "organization">().notNull(),
    projectCredentialId: text("project_credential_id"),
    projectServerUrl: text("project_server_url").notNull(),
    carrierDomainName: text("carrier_domain_name").notNull(),
    sipPasswordCiphertext: text("sip_password_ciphertext"),
    sipPasswordIv: text("sip_password_iv"),
    sipPasswordTag: text("sip_password_tag"),
    sipPasswordKeyVersion: integer("sip_password_key_version"),
    secretGeneration: integer("secret_generation").notNull().default(1),
    carrierSecretGeneration: integer("carrier_secret_generation"),
    livekitSecretGeneration: integer("livekit_secret_generation"),
    desiredRevision: text("desired_revision").notNull(),
    observedRevision: text("observed_revision"),
    status: text("status").$type<
      "pending" | "provisioning" | "ready" | "degraded" | "failed" | "deprovisioning" | "deleted"
    >().notNull().default("pending"),
    failureCode: text("failure_code"),
    carrierTrunkSid: text("carrier_trunk_sid"),
    carrierCredentialListSid: text("carrier_credential_list_sid"),
    livekitTrunkId: text("livekit_trunk_id"),
    lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true, mode: "date" }),
    deprovisionRequestedAt: timestamp("deprovision_requested_at", { withTimezone: true, mode: "date" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.telephonyProviderAccountId, table.providerKey],
      foreignColumns: [
        telephonyProviderAccounts.orgId,
        telephonyProviderAccounts.id,
        telephonyProviderAccounts.providerKey,
      ],
      name: "telephony_outbound_trunk_bindings_account_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    uniqueIndex("telephony_outbound_trunk_bindings_domain_uidx").on(table.carrierDomainName)
      .where(sql`provider_key = 'twilio'`),
    index("telephony_outbound_trunk_bindings_org_idx").on(table.orgId, table.createdAt),
  ],
);

export const telephonyCarrierApplications = pgTable(
  "telephony_carrier_applications",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    providerKey: text("provider_key").$type<"telnyx" | "plivo" | "vobiz">().notNull(),
    telephonyProviderAccountId: text("telephony_provider_account_id").notNull(),
    desiredRevision: text("desired_revision").notNull(),
    observedRevision: text("observed_revision"),
    status: text("status").$type<
      "pending" | "provisioning" | "ready" | "degraded" | "failed" | "deprovisioning" | "deleted"
    >().notNull().default("pending"),
    failureCode: text("failure_code"),
    remoteApplicationId: text("remote_application_id"),
    lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true, mode: "date" }),
    deprovisionRequestedAt: timestamp("deprovision_requested_at", { withTimezone: true, mode: "date" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.telephonyProviderAccountId, table.providerKey],
      foreignColumns: [
        telephonyProviderAccounts.orgId,
        telephonyProviderAccounts.id,
        telephonyProviderAccounts.providerKey,
      ],
      name: "telephony_carrier_applications_account_fk",
    }).onUpdate("restrict").onDelete("restrict"),
  ],
);

export const runtimeSessions = pgTable(
  "runtime_sessions",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "cascade" }),
    assistantVersionId: text("assistant_version_id").notNull().references(() => assistantVersions.id, { onDelete: "restrict" }),
    provider: text("provider").$type<"livekit">().notNull(),
    providerRoomName: text("provider_room_name").notNull(),
    /** The LiveKit project the room was created in. NULL predates per-organization projects. */
    providerServerUrl: text("provider_server_url"),
    /** Which account backed that project. An identifier only -- never secret material. */
    providerProjectSource: text("provider_project_source").$type<"organization" | "platform">(),
    providerCredentialId: text("provider_credential_id"),
    dispatchIdempotencyKey: text("dispatch_idempotency_key").notNull(),
    /**
     * The SIP binding that carried this session's media into the room. NULL for a web Call,
     * which never touches SIP. ON DELETE RESTRICT: a binding cannot be collected while a call
     * that froze it can still be replayed.
     */
    sipBindingId: text("sip_binding_id")
      .references(() => livekitSipBindings.id, { onDelete: "restrict", onUpdate: "restrict" }),
    /**
     * How a SIP call reached its room (0130): `room_token`, a room Acalys froze before the
     * carrier answered, or `trunk_first`, the room LiveKit's trunk-first rule made, admitted
     * while the caller was still ringing. NULL exactly when `sipBindingId` is.
     */
    sipCarriage: text("sip_carriage").$type<"room_token" | "trunk_first">(),
    providerAgentDispatchId: text("provider_agent_dispatch_id"),
    state: runtimeSessionStateEnum("state").notNull(),
    provisionAttempt: integer("provision_attempt").notNull().default(1),
    provisionLeaseTokenHash: text("provision_lease_token_hash"),
    provisionLeaseExpiresAt: timestamp("provision_lease_expires_at", { withTimezone: true, mode: "date" }),
    readyAt: timestamp("ready_at", { withTimezone: true, mode: "date" }),
    activeAt: timestamp("active_at", { withTimezone: true, mode: "date" }),
    executionAttempt: integer("execution_attempt").notNull().default(0),
    executionWorkerId: text("execution_worker_id"),
    executionJobId: text("execution_job_id"),
    executionLeaseTokenHash: text("execution_lease_token_hash"),
    executionLeaseExpiresAt: timestamp("execution_lease_expires_at", { withTimezone: true, mode: "date" }),
    executionHeartbeatAt: timestamp("execution_heartbeat_at", { withTimezone: true, mode: "date" }),
    failedAt: timestamp("failed_at", { withTimezone: true, mode: "date" }),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    endedReason: text("ended_reason"),
    ...timestamps,
  },
  (table) => [
    unique("runtime_sessions_call_uidx").on(table.callId),
    unique("runtime_sessions_provider_room_uidx").on(table.provider, table.providerRoomName),
    unique("runtime_sessions_dispatch_idempotency_uidx").on(table.dispatchIdempotencyKey),
    index("runtime_sessions_org_call_idx").on(table.orgId, table.callId),
    index("runtime_sessions_state_updated_idx").on(table.state, table.updatedAt),
    index("runtime_sessions_execution_lease_idx").on(table.executionLeaseExpiresAt).where(sql`${table.state} = 'active'`),
  ],
);

/** Operator-set outbound calling policy per organization (0110). Absent or disabled refuses. */
export const organizationOutboundCallingPolicies = pgTable("organization_outbound_calling_policies", {
  orgId: text("org_id").primaryKey().references(() => organizations.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  allowedCountryCodes: text("allowed_country_codes").array().notNull(),
  callsPerMinute: integer("calls_per_minute").notNull().default(10),
  dailyMinutesCap: integer("daily_minutes_cap").notNull().default(60),
  /** SMS is off until an operator turns it on (0143), independently of outbound calling. */
  smsEnabled: boolean("sms_enabled").notNull().default(false),
  /** Outbound messages per UTC day, counted from the message log. */
  smsDailyCap: integer("sms_daily_cap").notNull().default(100),
  updatedBy: text("updated_by").notNull(),
  ...timestamps,
});

export type SmsMessageState =
  | "requested" | "outcome_unknown" | "queued" | "sent" | "delivered" | "undelivered" | "failed" | "received";

/**
 * A sending identity for SMS (0146): an E.164 number, a short code or an alphanumeric sender id.
 * Phone-linked rows are projected from `phone_numbers.sms_enabled` by trigger; `phoneNumberId` is
 * absent for a sender that is not one of the organization's numbers.
 */
export const messagingEndpoints = pgTable("messaging_endpoints", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  kind: text("kind").$type<"e164" | "alphanumeric" | "short_code">().notNull(),
  address: text("address").notNull(),
  country: text("country"),
  provider: text("provider").notNull(),
  telephonyProviderAccountId: text("telephony_provider_account_id"),
  providerResourceId: text("provider_resource_id"),
  phoneNumberId: text("phone_number_id"),
  senderClass: text("sender_class")
    .$type<"long_code" | "10dlc" | "toll_free" | "short_code" | "alphanumeric" | "dlt_header" | "unknown">().notNull(),
  active: boolean("active").notNull().default(true),
  /** Set (0148) on every endpoint that existed before US registration enforcement; null for later ones. */
  complianceGrandfatheredAt: timestamp("compliance_grandfathered_at", { withTimezone: true, mode: "date" }),
  /** The binding (0149) the sender's inbound texts reach Acalys through, for providers that route by one. */
  providerBindingId: text("provider_binding_id"),
  /** Whether that route is Acalys', as last read back (0149); `unverified` until examined. */
  inboundRouteStatus: text("inbound_route_status").$type<InboundRouteStatus>().notNull().default("unverified"),
  inboundRouteResourceId: text("inbound_route_resource_id"),
  inboundRouteFailureCode: text("inbound_route_failure_code"),
  inboundRouteCheckedAt: timestamp("inbound_route_checked_at", { withTimezone: true, mode: "date" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

export type InboundRouteStatus = "unverified" | "pending" | "confirmed" | "failed" | "removed";

/**
 * An object Acalys owns in a provider account for messaging (0149): a Telnyx messaging profile.
 * Converged by owned name, `ready` only on read-back; its id is in the inbound webhook path.
 */
export const messagingProviderBindings = pgTable("messaging_provider_bindings", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  telephonyProviderAccountId: text("telephony_provider_account_id").notNull(),
  bindingType: text("binding_type").$type<"messaging_profile">().notNull(),
  remoteId: text("remote_id"),
  desiredRevision: text("desired_revision").notNull(),
  observedRevision: text("observed_revision"),
  status: text("status").$type<"pending" | "provisioning" | "ready" | "degraded" | "failed" | "deprovisioning" | "deleted">()
    .notNull().default("pending"),
  failureCode: text("failure_code"),
  lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true, mode: "date" }),
  deprovisionRequestedAt: timestamp("deprovision_requested_at", { withTimezone: true, mode: "date" }),
  deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

/** Provider webhook events processed once (0149), by the id the provider signed. */
export const messagingWebhookReceipts = pgTable("messaging_webhook_receipts", {
  provider: text("provider").notNull(),
  scopeId: text("scope_id").notNull(),
  eventId: text("event_id").notNull(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.provider, table.scopeId, table.eventId] })]);

/** One SMS sent or received on an organization endpoint (0143, 0146). `body` is cleared at retention. */
export const smsMessages = pgTable("sms_messages", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  /** The number the endpoint is, when it is one; null for an alphanumeric or short-code sender. */
  phoneNumberId: text("phone_number_id"),
  /** The sending identity (0146); null only on rows no endpoint backfill could attribute. */
  endpointId: text("endpoint_id"),
  direction: text("direction").$type<"outbound" | "inbound">().notNull(),
  provider: text("provider").notNull(),
  providerMessageId: text("provider_message_id"),
  acalysNumber: text("acalys_number").notNull(),
  counterpartNumber: text("counterpart_number").notNull(),
  body: text("body"),
  bodyPurgedAt: timestamp("body_purged_at", { withTimezone: true, mode: "date" }),
  state: text("state").$type<SmsMessageState>().notNull(),
  failureCode: text("failure_code"),
  carrierErrorCode: integer("carrier_error_code"),
  /** The provider's own error code as opaque text (0146); `carrierErrorCode` keeps numeric ones. */
  providerErrorCode: text("provider_error_code"),
  source: text("source").$type<"api" | "tool" | "inbound">().notNull(),
  callId: text("call_id"),
  idempotencyKeyHash: text("idempotency_key_hash"),
  requestHash: text("request_hash"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }),
  deliveredAt: timestamp("delivered_at", { withTimezone: true, mode: "date" }),
  /** What the carrier charged (0145): read from its record after the message settles. */
  priceState: text("price_state").$type<"pending" | "priced" | "unavailable">().notNull().default("pending"),
  priceMicros: bigint("price_micros", { mode: "number" }),
  priceCurrency: text("price_currency"),
  priceAttempts: integer("price_attempts").notNull().default(0),
  priceNextAt: timestamp("price_next_at", { withTimezone: true, mode: "date" }),
  /** A message rendered from a registered template (0150): which version, and the rendered body's hash. */
  templateId: text("template_id"),
  templateVersion: integer("template_version"),
  renderedBodySha256: text("rendered_body_sha256"),
  /** SHA-256 of the delivery-callback token (0151), for a provider that does not sign its reports. */
  deliveryTokenSha256: text("delivery_token_sha256"),
  /** What the provider reported it billed, in its own units (0151); never the local segment estimate. */
  providerUnits: integer("provider_units"),
  /** Status lookups for a message whose delivery report is overdue (0151). */
  statusCheckAttempts: integer("status_check_attempts").notNull().default(0),
  statusNextAt: timestamp("status_next_at", { withTimezone: true, mode: "date" }),
});

/**
 * Whether an endpoint's provider account is configured to carry it (0151): for senders that exist
 * only as provider-side configuration (an India Header's Sender ID). One row per endpoint.
 */
export const messagingSenderTransports = pgTable("messaging_sender_transports", {
  endpointId: text("endpoint_id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  senderStatus: text("sender_status").$type<"unverified" | "manual_verified" | "provider_api">().notNull().default("unverified"),
  senderVerifiedAt: timestamp("sender_verified_at", { withTimezone: true, mode: "date" }),
  senderVerifiedBy: text("sender_verified_by"),
  accountMessaging: text("account_messaging").$type<"unknown" | "enabled" | "not_enabled">().notNull().default("unknown"),
  enabled: boolean("enabled").notNull().default(true),
  actionCode: text("action_code"),
  actionAt: timestamp("action_at", { withTimezone: true, mode: "date" }),
  lastAcceptedAt: timestamp("last_accepted_at", { withTimezone: true, mode: "date" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

/** Provider-reported network preference refusals (0151), dated and expiring; never consent events. */
export const messagingPreferenceObservations = pgTable("messaging_preference_observations", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  recipient: text("recipient").notNull(),
  jurisdiction: text("jurisdiction").notNull(),
  observation: text("observation").$type<"preference_blocked">().notNull(),
  category: text("category"),
  provider: text("provider").notNull(),
  providerCode: text("provider_code"),
  endpointId: text("endpoint_id"),
  sourceMessageId: text("source_message_id").notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
});

/**
 * Per-organization SMS opt-out state per recipient (0143). Since 0147 a projection of the
 * all-purpose events in `messagingConsentEvents`, written only by the ledger's trigger; read-only
 * to the application. Checked before every send.
 */
export const smsRecipientConsents = pgTable("sms_recipient_consents", {
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  recipient: text("recipient").notNull(),
  status: text("status").$type<"opted_out" | "opted_in">().notNull(),
  keyword: text("keyword"),
  source: text("source").notNull(),
  sourceMessageId: text("source_message_id"),
  changedAt: timestamp("changed_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  /** The ledger event this row shows (0147). */
  lastEventId: text("last_event_id").notNull(),
}, (table) => [primaryKey({ columns: [table.orgId, table.recipient] })]);

/** Append-only SMS consent and revocation facts per organization and recipient (0147, phase 2A). */
export const messagingConsentEvents = pgTable("messaging_consent_events", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  recipient: text("recipient").notNull(),
  channel: text("channel").$type<"sms">().notNull().default("sms"),
  purpose: text("purpose"),
  kind: text("kind").notNull(),
  source: text("source").notNull(),
  actorType: text("actor_type").notNull(),
  actorId: text("actor_id"),
  endpointId: text("endpoint_id"),
  campaignId: text("campaign_id"),
  sourceMessageId: text("source_message_id"),
  keyword: text("keyword"),
  evidenceType: text("evidence_type"),
  evidenceReference: text("evidence_reference"),
  disclosureVersion: text("disclosure_version"),
  supersedesEventId: text("supersedes_event_id"),
  dedupeKey: text("dedupe_key"),
  /** Filled from the database clock by trigger when not given. */
  occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" }),
  effectiveAt: timestamp("effective_at", { withTimezone: true, mode: "date" }),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
  recordedAt: timestamp("recorded_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
});

/** Sender registrations as a generic lifecycle with provenance (0147, phase 2B). */
export const messagingRegistrations = pgTable("messaging_registrations", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationType: text("registration_type").notNull(),
  jurisdiction: text("jurisdiction").notNull(),
  label: text("label").notNull(),
  provider: text("provider"),
  telephonyProviderAccountId: text("telephony_provider_account_id"),
  externalRegistrationId: text("external_registration_id"),
  status: text("status").notNull().default("draft"),
  statusReasonCode: text("status_reason_code"),
  source: text("source").notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true, mode: "date" }),
  approvedAt: timestamp("approved_at", { withTimezone: true, mode: "date" }),
  rejectedAt: timestamp("rejected_at", { withTimezone: true, mode: "date" }),
  suspendedAt: timestamp("suspended_at", { withTimezone: true, mode: "date" }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "date" }),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
  evidenceReference: text("evidence_reference"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  /** The provider's own status word (0148), opaque diagnostics beside the generic `status`. */
  providerStatus: text("provider_status"),
  providerErrorCodes: text("provider_error_codes").array().notNull().default(sql`'{}'::text[]`),
  lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true, mode: "date" }),
  nextReconcileAt: timestamp("next_reconcile_at", { withTimezone: true, mode: "date" }),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
});

/** Which registrations a messaging endpoint relies on (0147); one organization on both sides. */
export const messagingEndpointRegistrations = pgTable("messaging_endpoint_registrations", {
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  endpointId: text("endpoint_id").notNull(),
  registrationId: text("registration_id").notNull(),
  registrationType: text("registration_type").notNull(),
  /** Whether the sender is where its registration says (0148): observed on the provider, never assumed. */
  assignmentStatus: text("assignment_status")
    .$type<"not_required" | "unverified" | "pending" | "confirmed" | "failed" | "removed">().notNull().default("not_required"),
  assignmentResourceId: text("assignment_resource_id"),
  assignmentFailureCode: text("assignment_failure_code"),
  assignmentCheckedAt: timestamp("assignment_checked_at", { withTimezone: true, mode: "date" }),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.endpointId, table.registrationId] })]);

const usTimestamps = {
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
};

/** US messaging business profiles discovered from the provider (0148): identity and status only. */
export const usMessagingBusinessProfiles = pgTable("us_messaging_business_profiles", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  provider: text("provider").notNull(),
  telephonyProviderAccountId: text("telephony_provider_account_id").notNull(),
  providerAccountRef: text("provider_account_ref").notNull(),
  customerProfileSid: text("customer_profile_sid").notNull(),
  friendlyName: text("friendly_name"),
  ...usTimestamps,
});

/** US A2P 10DLC brands (0148). */
export const usA2pBrands = pgTable("us_a2p_brands", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  provider: text("provider").notNull(),
  telephonyProviderAccountId: text("telephony_provider_account_id").notNull(),
  providerAccountRef: text("provider_account_ref").notNull(),
  businessProfileId: text("business_profile_id"),
  /** The provider's id; null only for a brand drafted in Acalys and not yet submitted (0149). */
  brandRegistrationSid: text("brand_registration_sid"),
  customerProfileSid: text("customer_profile_sid"),
  trustProductSid: text("trust_product_sid"),
  brandType: text("brand_type"),
  identityStatus: text("identity_status"),
  tcrBrandId: text("tcr_brand_id"),
  brandScore: integer("brand_score"),
  origin: text("origin").$type<"discovered" | "acalys">().notNull(),
  // A brand drafted here for a provider that takes brands by API (0149).
  entityType: text("entity_type"),
  displayName: text("display_name"),
  companyName: text("company_name"),
  vertical: text("vertical"),
  website: text("website"),
  country: text("country"),
  stockSymbol: text("stock_symbol"),
  stockExchange: text("stock_exchange"),
  altBusinessIdType: text("alt_business_id_type"),
  sensitiveCiphertext: text("sensitive_ciphertext"),
  sensitiveIv: text("sensitive_iv"),
  sensitiveTag: text("sensitive_tag"),
  sensitiveKeyVersion: integer("sensitive_key_version"),
  otpReferenceId: text("otp_reference_id"),
  otpRequestedAt: timestamp("otp_requested_at", { withTimezone: true, mode: "date" }),
  otpStatus: text("otp_status"),
  submittedAt: timestamp("submitted_at", { withTimezone: true, mode: "date" }),
  ...usTimestamps,
});

/** US A2P 10DLC campaigns (0148): one use case, one brand, one messaging service, one account. */
export const usA2pCampaigns = pgTable("us_a2p_campaigns", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  provider: text("provider").notNull(),
  telephonyProviderAccountId: text("telephony_provider_account_id").notNull(),
  providerAccountRef: text("provider_account_ref"),
  brandId: text("brand_id").notNull(),
  /** Where the provider keeps a campaign (0149): a messaging service, or nowhere (it stands alone). */
  campaignContainer: text("campaign_container").$type<"messaging_service" | "none">().notNull().default("messaging_service"),
  messagingServiceSid: text("messaging_service_sid"),
  serviceUsesSenderWebhook: boolean("service_uses_sender_webhook"),
  campaignSid: text("campaign_sid"),
  tcrCampaignId: text("tcr_campaign_id"),
  useCase: text("use_case").notNull(),
  description: text("description"),
  messageFlow: text("message_flow"),
  messageSamples: text("message_samples").array().notNull().default(sql`'{}'::text[]`),
  optInMessage: text("opt_in_message"),
  optOutMessage: text("opt_out_message"),
  helpMessage: text("help_message"),
  optInKeywords: text("opt_in_keywords").array().notNull().default(sql`'{}'::text[]`),
  optOutKeywords: text("opt_out_keywords").array().notNull().default(sql`'{}'::text[]`),
  helpKeywords: text("help_keywords").array().notNull().default(sql`'{}'::text[]`),
  hasEmbeddedLinks: boolean("has_embedded_links"),
  hasEmbeddedPhone: boolean("has_embedded_phone"),
  subscriberOptIn: boolean("subscriber_opt_in"),
  ageGated: boolean("age_gated").notNull().default(false),
  directLending: boolean("direct_lending").notNull().default(false),
  privacyPolicyUrl: text("privacy_policy_url"),
  termsAndConditionsUrl: text("terms_and_conditions_url"),
  origin: text("origin").$type<"discovered" | "acalys">().notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true, mode: "date" }),
  ...usTimestamps,
});

/** US toll-free verifications (0148), one per toll-free sender. */
export const usTollFreeVerifications = pgTable("us_toll_free_verifications", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  provider: text("provider").notNull(),
  telephonyProviderAccountId: text("telephony_provider_account_id").notNull(),
  providerAccountRef: text("provider_account_ref"),
  endpointId: text("endpoint_id").notNull(),
  tollfreeNumber: text("tollfree_number").notNull(),
  senderResourceId: text("sender_resource_id"),
  verificationSid: text("verification_sid"),
  customerProfileSid: text("customer_profile_sid"),
  businessName: text("business_name"),
  businessWebsite: text("business_website"),
  businessType: text("business_type"),
  businessRegistrationAuthority: text("business_registration_authority"),
  businessRegistrationCountry: text("business_registration_country"),
  doingBusinessAs: text("doing_business_as"),
  useCaseCategories: text("use_case_categories").array().notNull().default(sql`'{}'::text[]`),
  useCaseSummary: text("use_case_summary"),
  productionMessageSample: text("production_message_sample"),
  optInType: text("opt_in_type"),
  /** How people opt in, described (0149), for providers that take a description rather than a type. */
  optInWorkflow: text("opt_in_workflow"),
  optInImageUrls: text("opt_in_image_urls").array().notNull().default(sql`'{}'::text[]`),
  messageVolume: text("message_volume"),
  optInConfirmationMessage: text("opt_in_confirmation_message"),
  helpMessageSample: text("help_message_sample"),
  optInKeywords: text("opt_in_keywords").array().notNull().default(sql`'{}'::text[]`),
  ageGatedContent: boolean("age_gated_content").notNull().default(false),
  additionalInformation: text("additional_information"),
  privacyPolicyUrl: text("privacy_policy_url"),
  termsAndConditionsUrl: text("terms_and_conditions_url"),
  sensitiveCiphertext: text("sensitive_ciphertext"),
  sensitiveIv: text("sensitive_iv"),
  sensitiveTag: text("sensitive_tag"),
  sensitiveKeyVersion: integer("sensitive_key_version"),
  editAllowed: boolean("edit_allowed"),
  editExpiration: timestamp("edit_expiration", { withTimezone: true, mode: "date" }),
  origin: text("origin").$type<"discovered" | "acalys">().notNull(),
  submittedAt: timestamp("submitted_at", { withTimezone: true, mode: "date" }),
  ...usTimestamps,
});

export type RegistrationOperationKind =
  | "create_messaging_service" | "create_campaign" | "attach_sender" | "detach_sender"
  | "create_toll_free_verification" | "update_toll_free_verification"
  | "create_brand" | "request_brand_otp" | "verify_brand_otp";

/** The journal of provider registration mutations (0148): committed before attempted. */
export const messagingRegistrationOperations = pgTable("messaging_registration_operations", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  endpointId: text("endpoint_id"),
  provider: text("provider").notNull(),
  telephonyProviderAccountId: text("telephony_provider_account_id").notNull(),
  operation: text("operation").$type<RegistrationOperationKind>().notNull(),
  idempotencyKeyHash: text("idempotency_key_hash"),
  requestHash: text("request_hash").notNull(),
  state: text("state").$type<"started" | "succeeded" | "refused" | "outcome_unknown" | "verified_absent">().notNull(),
  providerResourceId: text("provider_resource_id"),
  failureCode: text("failure_code"),
  attemptCount: integer("attempt_count").notNull().default(1),
  actorId: text("actor_id"),
  startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
});

/** Every outbound SMS compliance decision with its policy version (0147, phase 2B). Immutable. */
export const messagingComplianceDecisions = pgTable("messaging_compliance_decisions", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  stage: text("stage").$type<"admission" | "dispatch">().notNull(),
  origin: text("origin").$type<"api" | "tool">().notNull(),
  messageId: text("message_id"),
  requestKeyHash: text("request_key_hash"),
  endpointId: text("endpoint_id").notNull(),
  recipient: text("recipient").notNull(),
  purpose: text("purpose").notNull(),
  jurisdiction: text("jurisdiction"),
  policyId: text("policy_id").notNull(),
  policyVersion: text("policy_version").notNull(),
  policiesEvaluated: text("policies_evaluated").array().notNull(),
  allowed: boolean("allowed").notNull(),
  decisionCode: text("decision_code").notNull(),
  reasonCodes: text("reason_codes").array().notNull().default(sql`'{}'::text[]`),
  consentEventId: text("consent_event_id"),
  consentCertainty: text("consent_certainty").$type<"known" | "unknown">().notNull(),
  registrationIds: text("registration_ids").array().notNull().default(sql`'{}'::text[]`),
  evaluatedAt: timestamp("evaluated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  /** The registered template version a decision was about (0150), when the send named one. */
  templateId: text("template_id"),
  templateVersion: integer("template_version"),
});

/** India DLT (0150): typed records beside their generic `messagingRegistrations` rows. */
const indiaTimestamps = {
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
};

export type IndiaHeaderCategory = "promotional" | "service" | "transactional" | "government";
export type IndiaTemplateCategory = "promotional" | "service_implicit" | "service_explicit" | "transactional" | "government";
export type IndiaVariableTag = "numeric" | "alphanumeric" | "url" | "urlott" | "cbn" | "email";
export type IndiaResourceKind = "url_domain" | "url" | "ott_link" | "apk_link" | "callback_number";

export const indiaPrincipalEntities = pgTable("india_principal_entities", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  principalEntityId: text("principal_entity_id"),
  legalName: text("legal_name").notNull(),
  entityType: text("entity_type"),
  registrarAccessProvider: text("registrar_access_provider"),
  ...indiaTimestamps,
});

export const indiaHeaders = pgTable("india_headers", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  principalEntityId: text("principal_entity_id").notNull(),
  header: text("header").notNull(),
  category: text("category").$type<IndiaHeaderCategory>().notNull(),
  dltHeaderId: text("dlt_header_id"),
  endpointId: text("endpoint_id"),
  activityState: text("activity_state").$type<"active" | "temporarily_deactivated" | "suspended" | "blacklisted">().notNull().default("active"),
  activityCheckedAt: timestamp("activity_checked_at", { withTimezone: true, mode: "date" }),
  ...indiaTimestamps,
});

export const indiaConsentTemplates = pgTable("india_consent_templates", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  principalEntityId: text("principal_entity_id").notNull(),
  dltConsentTemplateId: text("dlt_consent_template_id"),
  brandName: text("brand_name").notNull(),
  scope: text("scope").notNull(),
  canonicalBody: text("canonical_body"),
  ...indiaTimestamps,
});

export const indiaContentTemplates = pgTable("india_content_templates", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  principalEntityId: text("principal_entity_id").notNull(),
  headerId: text("header_id").notNull(),
  consentTemplateId: text("consent_template_id"),
  dltTemplateId: text("dlt_template_id"),
  category: text("category").$type<IndiaTemplateCategory>().notNull(),
  version: integer("version").notNull().default(1),
  supersedesTemplateId: text("supersedes_template_id"),
  canonicalBody: text("canonical_body").notNull(),
  ast: jsonb("ast").$type<{ segments: Array<{ type: "fixed"; value: string } | { type: "variable"; key: string }> }>().notNull(),
  fixedCharacters: integer("fixed_characters").notNull(),
  variableCount: integer("variable_count").notNull(),
  variableCapacity: integer("variable_capacity").notNull(),
  variableExceptionReference: text("variable_exception_reference"),
  activityState: text("activity_state")
    .$type<"active" | "temporarily_deactivated" | "reactivation_pending" | "suspended" | "blacklisted">().notNull().default("active"),
  activityCheckedAt: timestamp("activity_checked_at", { withTimezone: true, mode: "date" }),
  contentFrozenAt: timestamp("content_frozen_at", { withTimezone: true, mode: "date" }),
  ...indiaTimestamps,
});

export const indiaContentTemplateVariables = pgTable("india_content_template_variables", {
  orgId: text("org_id").notNull(),
  templateId: text("template_id").notNull(),
  position: integer("position").notNull(),
  variableKey: text("variable_key").notNull(),
  tag: text("tag").$type<IndiaVariableTag>().notNull(),
  maxLength: integer("max_length").notNull(),
  label: text("label"),
}, (table) => [primaryKey({ columns: [table.templateId, table.position] })]);

export const indiaTemplateAllowedResources = pgTable("india_template_allowed_resources", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  principalEntityId: text("principal_entity_id").notNull(),
  templateId: text("template_id"),
  kind: text("kind").$type<IndiaResourceKind>().notNull(),
  value: text("value").notNull(),
  normalizedValue: text("normalized_value").notNull(),
  verification: text("verification").$type<"declared" | "manual_verified" | "provider_api" | "revoked">().notNull().default("declared"),
  ...indiaTimestamps,
});

export const indiaTelemarketerChains = pgTable("india_telemarketer_chains", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  registrationId: text("registration_id").notNull(),
  principalEntityId: text("principal_entity_id").notNull(),
  chainReference: text("chain_reference"),
  ...indiaTimestamps,
});

export const indiaTelemarketerChainHops = pgTable("india_telemarketer_chain_hops", {
  orgId: text("org_id").notNull(),
  chainId: text("chain_id").notNull(),
  position: integer("position").notNull(),
  function: text("function").$type<"aggregator" | "delivery">().notNull(),
  telemarketerName: text("telemarketer_name").notNull(),
  telemarketerRegistrationId: text("telemarketer_registration_id"),
}, (table) => [primaryKey({ columns: [table.chainId, table.position] })]);

export const indiaMessagingRoutes = pgTable("india_messaging_routes", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  principalEntityId: text("principal_entity_id").notNull(),
  endpointId: text("endpoint_id").notNull(),
  telemarketerChainId: text("telemarketer_chain_id"),
  routeClass: text("route_class").$type<"domestic" | "international">().notNull(),
  status: text("status").$type<"draft" | "action_required" | "pending" | "ready" | "blocked">().notNull().default("action_required"),
  statusSource: text("status_source").$type<"customer" | "manual_verified" | "provider_api">().notNull().default("customer"),
  verifiedAt: timestamp("verified_at", { withTimezone: true, mode: "date" }),
  ...indiaTimestamps,
});

/**
 * At most one PSTN dial per outbound Call (0109): frozen trunk, caller ID, destination and
 * deterministic participant identity, with intent committed before the provider is asked.
 */
export const callOutboundDialAttempts = pgTable(
  "call_outbound_dial_attempts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    runtimeSessionId: text("runtime_session_id").notNull().references(() => runtimeSessions.id, { onDelete: "cascade" }),
    outboundTrunkBindingId: text("outbound_trunk_binding_id").notNull()
      .references(() => telephonyOutboundTrunkBindings.id, { onDelete: "restrict" }),
    livekitTrunkId: text("livekit_trunk_id").notNull(),
    destinationNumber: text("destination_number").notNull(),
    callerNumber: text("caller_number").notNull(),
    participantIdentity: text("participant_identity").notNull(),
    ringingTimeoutSeconds: integer("ringing_timeout_seconds").notNull(),
    maxCallDurationSeconds: integer("max_call_duration_seconds").notNull(),
    state: text("state").$type<
      | "awaiting_runtime" | "dialing" | "answered"
      | "no_answer" | "busy" | "declined" | "invalid_destination" | "failed" | "canceled" | "outcome_unknown"
    >().notNull().default("awaiting_runtime"),
    sipStatusCode: integer("sip_status_code"),
    failureCode: text("failure_code"),
    livekitSipCallId: text("livekit_sip_call_id"),
    carrierCallId: text("carrier_call_id"),
    dialRequestedAt: timestamp("dial_requested_at", { withTimezone: true, mode: "date" }),
    answeredAt: timestamp("answered_at", { withTimezone: true, mode: "date" }),
    settledAt: timestamp("settled_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("call_outbound_dial_attempts_call_uidx").on(table.callId),
    uniqueIndex("call_outbound_dial_attempts_identity_uidx").on(table.participantIdentity),
  ],
);

/**
 * Durable per-Call artifact truth.
 *
 * `desiredCapture` is derived ONCE from the admitted (frozen) Assistant policy and is then
 * immutable: editing the Assistant mid-Call cannot retroactively change what this Call was
 * admitted to produce. The database refuses to rewrite it.
 *
 * One row per kind per Call. The column is named for the artifact's intent rather than for
 * recording specifically, because transcript is the second kind and logging will be the third.
 */
export const callArtifacts = pgTable(
  "call_artifacts",
  {
    /** Deterministic: derived from (orgId, callId, kind), so a restarted worker recomputes it. */
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    kind: callArtifactKindEnum("kind").notNull(),
    state: callArtifactStateEnum("state").notNull().default("pending"),
    /** The DESIRED side of the desired/observed/durable invariant. Frozen at admission. */
    desiredCapture: boolean("desired_capture").notNull(),
    /** Frozen evidence of the policy this was derived from. Read by humans, never by decisions. */
    admittedPlan: jsonb("admitted_plan").$type<Record<string, unknown>>().notNull().default({}),
    /** Logical profile name only -- never a bucket, endpoint, key or credential. */
    storageProfile: text("storage_profile"),
    nextSegmentSequence: integer("next_segment_sequence").notNull().default(1),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    finalizedAt: timestamp("finalized_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique("call_artifacts_call_kind_uidx").on(table.callId, table.kind),
    index("call_artifacts_org_call_idx").on(table.orgId, table.callId),
  ],
);

/**
 * Ordered physical recording segments.
 *
 * There is no pause/resume here on purpose. Recorders (LiveKit Egress included) expose start
 * and stop, so a "paused" recording is represented the only way it can be represented
 * honestly: as segment N stopped and segment N+1 started.
 */
export const callRecordingSegments = pgTable(
  "call_recording_segments",
  {
    /** Deterministic: derived from (orgId, callId, artifactId, sequence) BEFORE any provider call. */
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    artifactId: text("artifact_id").notNull(),
    sequence: integer("sequence").notNull(),
    state: callRecordingSegmentStateEnum("state").notNull().default("planned"),
    /**
     * The logical operation identity given to the provider as correlation metadata and
     * embedded in the server-generated object key. Adoption matches on THIS, so a foreign or
     * concurrent recording in the same room can never be mistaken for ours.
     */
    operationKey: text("operation_key").notNull(),
    provider: text("provider").notNull(),
    /** Null until the provider's own identifier is durable. Required by `active`/`stopping`. */
    providerOperationId: text("provider_operation_id"),
    /** The safe half of the storage target. No credentials, no signed URLs, no SDK structures. */
    storageTarget: jsonb("storage_target").$type<Record<string, unknown>>().notNull().default({}),
    ownerWorkerId: text("owner_worker_id"),
    ownerExecutionAttempt: integer("owner_execution_attempt"),
    startAttempts: integer("start_attempts").notNull().default(0),
    stopAttempts: integer("stop_attempts").notNull().default(0),
    /** True when this segment's external operation was found and adopted, not started by us. */
    adopted: boolean("adopted").notNull().default(false),
    requestedAt: timestamp("requested_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    stopRequestedAt: timestamp("stop_requested_at", { withTimezone: true, mode: "date" }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    durationMs: bigint("duration_ms", { mode: "number" }),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique("call_recording_segments_artifact_sequence_uidx").on(table.artifactId, table.sequence),
    unique("call_recording_segments_operation_key_uidx").on(table.operationKey),
    index("call_recording_segments_org_call_idx").on(table.orgId, table.callId, table.sequence),
    /** The one-active-segment invariant; the partial index itself lives in migration 0040. */
    uniqueIndex("call_recording_segments_single_open_uidx").on(table.artifactId)
      .where(sql`${table.state} IN ('planned', 'starting', 'active', 'stopping')`),
  ],
);

/**
 * The durable, append-only conversation substrate.
 *
 * ONE source of truth. `transcript`, `messages` and OpenAI-formatted views are renderings over
 * these rows -- never three independently stored copies that can drift apart.
 *
 * Only messages whose effective artifact policy permitted capture are here. That is the whole
 * point: a Squad member configured for privacy is still fully reasoned about by the runtime and
 * still leaves nothing durable behind.
 */
export const callArtifactMessages = pgTable(
  "call_artifact_messages",
  {
    /** Derived from (org, call, attempt, ordinal) BEFORE the write, so a retry cannot duplicate. */
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    artifactId: text("artifact_id").notNull(),
    /** A re-claimed execution restarts the conversation, so its messages are new, not duplicates. */
    executionAttempt: integer("execution_attempt").notNull(),
    /**
     * The commit ordinal within the attempt. Every committed runtime message takes the next
     * one whether or not policy permitted capturing it, so a gap here honestly marks where a
     * member with capture disabled was speaking.
     */
    sequence: integer("sequence").notNull(),
    role: text("role").$type<"user" | "assistant" | "tool" | "system">().notNull(),
    content: text("content").notNull(),
    toolCalls: jsonb("tool_calls").$type<Array<Record<string, unknown>> | null>(),
    toolCallId: text("tool_call_id"),
    isError: boolean("is_error").notNull().default(false),
    /** Capture-time provenance: which member said it, under which frozen version. */
    memberName: text("member_name"),
    assistantVersionId: text("assistant_version_id"),
    /**
     * Which Squad member segment committed this. 0 until the first applied handoff.
     *
     * Stamped at commit time from the session's own handoff counter, exactly like `memberName`.
     * This -- not a sequence cutoff -- is what the final-context selector filters on, because
     * the outgoing member's farewell commits after its context projection has already run and
     * would otherwise be attributed to the member that followed.
     */
    handoffGeneration: integer("handoff_generation").notNull().default(0),
    /**
     * Resolved at capture and stored, while `role` keeps the semantic identity. Renaming an
     * Assistant later must not retroactively relabel what was already said.
     */
    speakerLabel: text("speaker_label"),
    /** Milliseconds from the authoritative session start. One monotonic timeline per Call. */
    msFromStart: bigint("ms_from_start", { mode: "number" }).notNull(),
    durationMs: bigint("duration_ms", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    /** Exact-once by logical identity, never by content: "Okay." may legitimately be said twice. */
    unique("call_artifact_messages_logical_uidx").on(table.callId, table.executionAttempt, table.sequence),
    index("call_artifact_messages_ordered_idx").on(table.orgId, table.callId, table.executionAttempt, table.sequence),
    index("call_artifact_messages_artifact_idx").on(table.artifactId, table.sequence),
    index("call_artifact_messages_generation_idx").on(table.orgId, table.callId, table.handoffGeneration, table.sequence),
    /**
     * The composite-FK target context membership references. Keyed on the Call as well as the
     * organization, so a snapshot cannot reference a message from a different Call.
     */
    unique("call_artifact_messages_org_call_id_uidx").on(table.orgId, table.callId, table.id),
  ],
);

/**
 * The customer-facing structured Call log.
 *
 * Gated by `loggingEnabled`, and independent of both transcript capture and recording. NOT
 * Acalys' operational telemetry: worker crashes, lease losses, security events and
 * dead-lettered jobs are recorded through their own channels and are never suppressed by an
 * Assistant's artifact policy.
 *
 * Nothing here comes from captured application output. Only allowlisted, deliberately
 * constructed runtime events reach this table, and the allowlist is a database CHECK.
 */
export const callArtifactLogEvents = pgTable(
  "call_artifact_log_events",
  {
    /** Derived from (org, call, attempt, logical key) BEFORE the write, so a retry cannot duplicate. */
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    artifactId: text("artifact_id").notNull(),
    executionAttempt: integer("execution_attempt").notNull(),
    /**
     * THE ordering authority. Wall-clock milliseconds are not: two asynchronous runtime
     * operations can finish inside the same millisecond, and a clock correction can reorder
     * them outright.
     */
    sequence: integer("sequence").notNull(),
    /** The runtime operation's stable identity plus its phase -- never the payload or clock. */
    logicalEventKey: text("logical_event_key").notNull(),
    eventType: text("event_type").notNull(),
    eventSchemaVersion: integer("event_schema_version").notNull().default(1),
    memberName: text("member_name"),
    assistantVersionId: text("assistant_version_id"),
    msFromStart: bigint("ms_from_start", { mode: "number" }).notNull(),
    durationMs: bigint("duration_ms", { mode: "number" }),
    /** Normalized, low cardinality. Never raw provider text. */
    outcome: text("outcome").$type<"success" | "failed" | "rejected" | "aborted" | "skipped" | null>(),
    errorCode: text("error_code"),
    /** Sanitized metadata only: counts, durations, names. Never prompts, bodies or headers. */
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique("call_artifact_log_events_logical_uidx").on(table.callId, table.executionAttempt, table.logicalEventKey),
    unique("call_artifact_log_events_sequence_uidx").on(table.callId, table.executionAttempt, table.sequence),
    index("call_artifact_log_events_ordered_idx").on(table.orgId, table.callId, table.executionAttempt, table.sequence),
    index("call_artifact_log_events_artifact_idx").on(table.artifactId, table.sequence),
  ],
);

/**
 * Durable structural handoff truth.
 *
 * Independent of every customer artifact toggle: a member may keep its words private and still
 * appear here, because this describes the SHAPE of the Call, not its content. Only
 * `state: "completed"` proves the runtime transition actually linearized -- a surviving
 * `"prepared"` row means the process died before the transfer, and nothing ever promotes it.
 */
export const callRuntimeArrivals = pgTable(
  "call_runtime_arrivals",
  {
    /** Deterministic, from (org, call, source generation, tool-call id). */
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    /**
     * The logical identity of the handoff INVOCATION -- not the structural sequence. An arrival
     * is frozen before its boundary exists, so an aborted handoff leaves one behind while
     * `handoffsSoFar + 1` is unchanged; keying on that number would collide with the next
     * legitimate handoff. Independent of the execution attempt by design.
     */
    operationId: text("operation_id").notNull(),
    /** HOW the configuration was obtained, orthogonal to WHAT kind of destination it is. */
    origin: text("origin").$type<"admitted" | "transient" | "dynamic">().notNull(),
    destinationKind: text("destination_kind").$type<"assistant" | "squad">().notNull(),
    sourceMemberName: text("source_member_name"),
    /** Resolution INPUTS, never resolved output, and never decrypted secret material. */
    frozenInputs: jsonb("frozen_inputs").$type<Record<string, unknown>>().notNull(),
    /** Canonical-JSON digest: "is this retry claiming the same fact?" -- not "same handoff?". */
    payloadFingerprint: text("payload_fingerprint").notNull(),
    /** Provenance only. Never identity. */
    createdByExecutionAttempt: integer("created_by_execution_attempt").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique("call_runtime_arrivals_operation_uidx").on(table.orgId, table.callId, table.operationId),
    unique("call_runtime_arrivals_scope_uidx").on(table.orgId, table.callId, table.id),
    index("call_runtime_arrivals_call_idx").on(table.orgId, table.callId, table.createdAt),
  ],
);

export const callHandoffBoundaries = pgTable(
  "call_handoff_boundaries",
  {
    /** Deterministic: derived from (orgId, callId, handoffNumber), so a retry cannot duplicate. */
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    state: text("state").$type<"prepared" | "completed">().notNull().default("prepared"),
    handoffNumber: integer("handoff_number").notNull(),
    fromMemberName: text("from_member_name"),
    toMemberName: text("to_member_name"),
    contextPlanType: text("context_plan_type").notNull(),
    contextPlanSafeParameters: jsonb("context_plan_safe_parameters").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * The session's COMMIT ORDINAL when this handoff was prepared -- not a durable row's
     * `sequence`. The two diverge whenever capture was suppressed, because the ordinal advances
     * for every committed message while only permitted ones become rows. Provenance only; the
     * selector uses `handoffGeneration` and never reads this.
     */
    outgoingGenerationLastCommitOrdinal: integer("outgoing_generation_last_commit_ordinal"),
    boundaryExecutionAttempt: integer("boundary_execution_attempt").notNull(),
    /** Which arrival this transfer used. Null only for boundaries written before C.4D. */
    arrivalId: text("arrival_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique("call_handoff_boundaries_number_uidx").on(table.callId, table.handoffNumber),
    index("call_handoff_boundaries_ordered_idx").on(table.orgId, table.callId, table.handoffNumber),
  ],
);

/** One per handoff boundary, written in the SAME transaction as it. */
export const callArtifactContextSnapshots = pgTable(
  "call_artifact_context_snapshots",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    handoffBoundaryId: text("handoff_boundary_id").notNull(),
    /** The generation this membership feeds INTO. Authoritative for the final-context selector. */
    handoffGeneration: integer("handoff_generation").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique("call_artifact_context_snapshots_generation_uidx").on(table.callId, table.handoffGeneration),
    unique("call_artifact_context_snapshots_boundary_uidx").on(table.handoffBoundaryId),
    /** The composite-FK target membership references; keyed on the Call, not just the org. */
    unique("call_artifact_context_snapshots_org_call_id_uidx").on(table.orgId, table.callId, table.id),
  ],
);

/**
 * Ordered references. Never copies. A suppressed message has no row here at all.
 *
 * `orgId`/`callId` are denormalized so both foreign keys can include the Call: independent
 * single-column FKs would each validate while still letting a snapshot from one Call reference
 * a message from another. Those composite FKs live in migration 0044 -- Drizzle's
 * `references()` helper does not express multi-column keys, the same split `callArtifactMessages`
 * already has.
 */
export const callArtifactContextSnapshotMessages = pgTable(
  "call_artifact_context_snapshot_messages",
  {
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    snapshotId: text("snapshot_id").notNull(),
    artifactMessageId: text("artifact_message_id").notNull(),
    /** Position among the references that survived capture policy, contiguous from 1. */
    ordinal: integer("ordinal").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.snapshotId, table.ordinal] }),
    unique("call_artifact_context_snapshot_messages_message_uidx").on(table.snapshotId, table.artifactMessageId),
    index("call_artifact_context_snapshot_messages_message_idx").on(table.artifactMessageId),
  ],
);

export const callDispatchJobs = pgTable(
  "call_dispatch_jobs",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "cascade" }),
    state: callDispatchJobStateEnum("state").notNull().default("pending"),
    nextEligibleAt: timestamp("next_eligible_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    attemptCount: integer("attempt_count").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(8),
    activeAttemptId: text("active_attempt_id"),
    providerIdempotencyKey: text("provider_idempotency_key").notNull(),
    lastFailureCode: text("last_failure_code"),
    lastFailureMessage: text("last_failure_message"),
    leasedAt: timestamp("leased_at", { withTimezone: true, mode: "date" }),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "date" }),
    deadLetteredAt: timestamp("dead_lettered_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("call_dispatch_jobs_call_uidx").on(table.callId),
    uniqueIndex("call_dispatch_jobs_provider_idem_uidx").on(table.providerIdempotencyKey),
    index("call_dispatch_jobs_org_state_eligible_idx").on(table.orgId, table.state, table.nextEligibleAt, table.createdAt),
  ],
);

export const callDispatchAttempts = pgTable(
  "call_dispatch_attempts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    jobId: text("job_id").notNull().references(() => callDispatchJobs.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    state: callDispatchAttemptStateEnum("state").notNull(),
    workerId: text("worker_id").notNull(),
    leaseTokenHash: text("lease_token_hash"),
    leaseStartedAt: timestamp("lease_started_at", { withTimezone: true, mode: "date" }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    transportDispatchAttemptedAt: timestamp("transport_dispatch_attempted_at", { withTimezone: true, mode: "date" }),
    providerDispatchId: text("provider_dispatch_id"),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    reportedFailureCode: text("reported_failure_code"),
    reportedFailureMessage: text("reported_failure_message"),
    reportedRetryable: boolean("reported_retryable"),
    failureCause: text("failure_cause"),
    retryNextEligibleAt: timestamp("retry_next_eligible_at", { withTimezone: true, mode: "date" }),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("call_dispatch_attempts_job_sequence_uidx").on(table.jobId, table.sequence),
    index("call_dispatch_attempts_org_call_idx").on(table.orgId, table.callId, table.sequence),
    index("call_dispatch_attempts_job_state_idx").on(table.jobId, table.state),
  ],
);

export const callConcurrencyLeases = pgTable(
  "call_concurrency_leases",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    jobId: text("job_id").notNull().references(() => callDispatchJobs.id, { onDelete: "cascade" }),
    attemptId: text("attempt_id").notNull().references(() => callDispatchAttempts.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "cascade" }),
    workerId: text("worker_id").notNull(),
    leaseTokenHash: text("lease_token_hash").notNull(),
    acquiredAt: timestamp("acquired_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    releasedAt: timestamp("released_at", { withTimezone: true, mode: "date" }),
    releaseReason: text("release_reason"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("call_concurrency_leases_attempt_uidx").on(table.attemptId),
    index("call_concurrency_leases_org_active_idx").on(table.orgId, table.releasedAt),
    index("call_concurrency_leases_expiry_idx").on(table.releasedAt, table.expiresAt),
  ],
);

export const callStateTransitions = pgTable(
  "call_state_transitions",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    fromStatus: callStatusEnum("from_status"),
    toStatus: callStatusEnum("to_status").notNull(),
    reason: text("reason"),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("call_state_transitions_call_sequence_uidx").on(table.callId, table.sequence),
    index("call_state_transitions_org_call_idx").on(table.orgId, table.callId, table.sequence),
  ],
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    action: text("action").notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    requestId: text("request_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [index("audit_events_org_created_idx").on(table.orgId, table.createdAt)],
);

export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    aggregateType: text("aggregate_type").notNull(),
    aggregateId: text("aggregate_id").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    state: outboxStateEnum("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    claimGeneration: bigint("claim_generation", { mode: "number" }).notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    lastError: text("last_error"),
    /** Authoritative Assistant routing identity. No FK: history survives Assistant deletion. */
    routingAssistantId: text("routing_assistant_id"),
    // Set together on a replay EXECUTION row: the original event being replayed and the
    // request that authorized it. Both null on an original event. See migration 0028.
    replayOfEventId: text("replay_of_event_id"),
    replayRequestId: text("replay_request_id"),
    workerId: text("worker_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [index("outbox_events_pending_idx").on(table.state, table.availableAt)],
);

/**
 * Transactional email, production readiness R3 slice 1 (migration 0095).
 *
 * Enqueued in the same transaction as the change that justifies it, delivered outside it. `orgId` and `userId`
 * are nullable because a verification message exists before its organization does, and an invitation is
 * addressed to someone with no user row yet. The body is cleared once the message reaches the transport, so a
 * live verification or reset link does not outlive its delivery in the database.
 */
export const transactionalEmails = pgTable(
  "transactional_emails",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    recipientEmail: text("recipient_email").notNull(),
    subject: text("subject").notNull(),
    bodyText: text("body_text"),
    bodyHtml: text("body_html"),
    state: transactionalEmailStateEnum("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    claimGeneration: integer("claim_generation").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    leasedBy: text("leased_by"),
    sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }),
    lastError: text("last_error"),
    idempotencyKey: text("idempotency_key"),
    ...timestamps,
  },
  (table) => [
    index("transactional_emails_claim_idx").on(table.availableAt, table.createdAt, table.id)
      .where(sql`${table.state} = 'pending'`),
    index("transactional_emails_lease_recovery_idx").on(table.leaseExpiresAt)
      .where(sql`${table.state} = 'sending'`),
    uniqueIndex("transactional_emails_idempotency_uidx").on(table.kind, table.recipientEmail, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
  ],
);

/**
 * Email verification tokens, production readiness R3 slice 2 (migration 0096).
 *
 * The token is never stored, only its SHA-256 digest, so a database copy cannot verify anyone's address --
 * the rule the session table already follows. `emailNormalized` binds a token to the address it was issued
 * for, so a token issued before an address change cannot verify the new one.
 */
export const emailVerificationTokens = pgTable(
  "email_verification_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    emailNormalized: text("email_normalized").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    /** The outbox row that carried it, so "was it actually sent?" is answerable. */
    transactionalEmailId: text("transactional_email_id").references(() => transactionalEmails.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("email_verification_tokens_hash_uidx").on(table.tokenHash),
    index("email_verification_tokens_user_idx").on(table.userId, table.createdAt),
  ],
);

/**
 * Password reset tokens, production readiness R3 slice 3 (migration 0097).
 *
 * Same rules as a session token: digest only, single use, short lived -- one hour, because unlike a
 * verification link this one changes a password. `emailNormalized` binds the token to the address it was
 * sent to, so a link mailed to a previous address cannot open the account after the address changes.
 */
export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    emailNormalized: text("email_normalized").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    transactionalEmailId: text("transactional_email_id").references(() => transactionalEmails.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("password_reset_tokens_hash_uidx").on(table.tokenHash),
    index("password_reset_tokens_user_idx").on(table.userId, table.createdAt),
  ],
);

/**
 * Organization invitations, production readiness R3 slice 4 (migration 0098).
 *
 * An invitation grants access to an organization's Calls, recordings and provider credentials, so the token
 * is digest-only, single use and expiring. `emailNormalized` binds it to the address it was sent to:
 * accepting requires the signed-in account to hold that address, so forwarding the message hands over
 * nothing. A partial unique index keeps at most one live invitation per address per organization.
 */
export const organizationInvitations = pgTable(
  "organization_invitations",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    emailNormalized: text("email_normalized").notNull(),
    role: orgRoleEnum("role").notNull(),
    invitedByUserId: text("invited_by_user_id").references(() => users.id, { onDelete: "set null" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" }),
    acceptedUserId: text("accepted_user_id").references(() => users.id, { onDelete: "set null" }),
    declinedAt: timestamp("declined_at", { withTimezone: true, mode: "date" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    revokedByUserId: text("revoked_by_user_id").references(() => users.id, { onDelete: "set null" }),
    transactionalEmailId: text("transactional_email_id").references(() => transactionalEmails.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("organization_invitations_hash_uidx").on(table.tokenHash),
    index("organization_invitations_org_idx").on(table.orgId, table.createdAt),
    uniqueIndex("organization_invitations_pending_uidx").on(table.orgId, table.emailNormalized)
      .where(sql`${table.acceptedAt} IS NULL AND ${table.declinedAt} IS NULL AND ${table.revokedAt} IS NULL`),
  ],
);

/**
 * Multi-factor authentication, production readiness R3 slice 5 (migration 0099).
 *
 * The shared secret is encrypted with the same keyring as provider credentials and bound by additional
 * authenticated data to its user, so a secret lifted from one row cannot be replayed as somebody else's.
 * `lastUsedStep` records the time step a code was accepted for, so the same code cannot be used twice.
 */
export const userMfaFactors = pgTable(
  "user_mfa_factors",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    type: text("type").$type<"totp">().notNull().default("totp"),
    secretCiphertext: text("secret_ciphertext").notNull(),
    secretIv: text("secret_iv").notNull(),
    secretTag: text("secret_tag").notNull(),
    secretKeyVersion: integer("secret_key_version").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true, mode: "date" }),
    lastUsedStep: bigint("last_used_step", { mode: "number" }),
    ...timestamps,
  },
  (table) => [uniqueIndex("user_mfa_factors_user_uidx").on(table.userId)],
);

/** Recovery codes for a lost phone: digests only, each spendable once. */
export const userMfaBackupCodes = pgTable(
  "user_mfa_backup_codes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("user_mfa_backup_codes_hash_uidx").on(table.codeHash),
    index("user_mfa_backup_codes_unused_idx").on(table.userId).where(sql`${table.usedAt} IS NULL`),
  ],
);

/**
 * The half-finished login: a password alone produces this rather than a session when a second factor exists.
 * Short lived, single use, and counted, so guessing a six-digit code is bounded.
 */
export const mfaChallenges = pgTable(
  "mfa_challenges",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("mfa_challenges_hash_uidx").on(table.tokenHash),
    index("mfa_challenges_user_idx").on(table.userId, table.createdAt),
  ],
);

export const webhookDeliveryOutcomeEnum = pgEnum("webhook_delivery_outcome", ["delivered", "failed", "skipped"]);

export const webhookReplayStateEnum = pgEnum("webhook_replay_state", [
  "pending",
  "processing",
  "succeeded",
  "failed",
  "skipped",
]);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    outboxEventId: text("outbox_event_id").notNull().references(() => outboxEvents.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    url: text("url"),
    attempt: integer("attempt").notNull(),
    outcome: webhookDeliveryOutcomeEnum("outcome").notNull(),
    statusCode: integer("status_code"),
    retryable: boolean("retryable"),
    // Stable machine-readable outcome code; `reason` carries the human-readable detail.
    reasonCode: text("reason_code"),
    /** Which configuration layer supplied this attempt's destination. */
    destinationSource: text("destination_source"),
    destinationResourceId: text("destination_resource_id"),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("webhook_deliveries_org_created_idx").on(table.orgId, table.createdAt, table.id),
    index("webhook_deliveries_outbox_event_idx").on(table.outboxEventId),
  ],
);

export const durableJobStateEnum = pgEnum("durable_job_state", ["pending", "leased", "retry_wait", "succeeded", "dead_letter", "cancelled"]);

export const durableJobs = pgTable(
  "durable_jobs",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    state: durableJobStateEnum("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    nextEligibleAt: timestamp("next_eligible_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    workerId: text("worker_id"),
    leaseTokenHash: text("lease_token_hash"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    result: jsonb("result").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("durable_jobs_claim_idx").on(table.kind, table.state, table.nextEligibleAt, table.id),
    index("durable_jobs_lease_recovery_idx").on(table.leaseExpiresAt),
    index("durable_jobs_org_kind_idx").on(table.orgId, table.kind, table.createdAt),
  ],
);

/**
 * Durable async Function Tool executions (Function Tool parity P2).
 *
 * Accepted by the live session BEFORE the model is acknowledged, and carried out by the
 * tool-execution worker whether or not the Call is still live. The encrypted request holds only
 * what the Tool may send; the destination, headers and credentials are resolved again at dispatch.
 * Migration 0092 enforces the lifecycle: a terminal row holds no request, and a lease exists only
 * while dispatching.
 */
export const toolExecutions = pgTable(
  "tool_executions",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "cascade" }),
    toolId: text("tool_id").notNull(),
    toolVersionId: text("tool_version_id").notNull().references(() => toolVersions.id, { onDelete: "restrict" }),
    toolCallId: text("tool_call_id").notNull(),
    toolName: text("tool_name").notNull(),
    state: text("state").$type<"accepted" | "dispatching" | "succeeded" | "failed" | "timed_out">().notNull().default("accepted"),
    attempts: integer("attempts").notNull().default(0),
    workerId: text("worker_id"),
    leaseTokenHash: text("lease_token_hash"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true, mode: "date" }).notNull(),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
    loggingEnabled: boolean("logging_enabled").notNull(),
    memberName: text("member_name"),
    assistantVersionId: text("assistant_version_id"),
    requestCiphertext: text("request_ciphertext"),
    requestIv: text("request_iv"),
    requestTag: text("request_tag"),
    requestKeyVersion: integer("request_key_version"),
    outcomeCode: text("outcome_code"),
    statusCode: integer("status_code"),
    durationMs: bigint("duration_ms", { mode: "number" }),
    responseBytes: integer("response_bytes"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique("tool_executions_call_tool_call_uidx").on(table.callId, table.toolCallId),
    index("tool_executions_call_idx").on(table.orgId, table.callId, table.acceptedAt),
  ],
);

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    route: text("route").notNull(),
    requestHash: text("request_hash").notNull(),
    resourceType: text("resource_type"),
    resourceId: text("resource_id"),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body").$type<unknown>(),
    lockedUntil: timestamp("locked_until", { withTimezone: true, mode: "date" }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("idempotency_keys_scope_uidx").on(table.orgId, table.route, table.key),
    index("idempotency_keys_expiry_idx").on(table.expiresAt),
  ],
);

export const webhookReplayRequests = pgTable(
  "webhook_replay_requests",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    /** Always the ORIGINAL event; a replay execution row can never be the target. */
    outboxEventId: text("outbox_event_id").notNull().references(() => outboxEvents.id, { onDelete: "cascade" }),
    /** The historical attempt that motivated this replay, when the operator started from one. */
    sourceDeliveryId: text("source_delivery_id").references(() => webhookDeliveries.id, { onDelete: "set null" }),
    requestedByUserId: text("requested_by_user_id").references(() => users.id, { onDelete: "set null" }),
    requestReason: text("request_reason"),
    state: webhookReplayStateEnum("state").notNull().default("pending"),
    /** Machine-readable outcome, reusing the 2C.1 reason-code vocabulary. */
    resultCode: text("result_code"),
    resultDetail: text("result_detail"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("webhook_replay_requests_org_created_idx").on(table.orgId, table.createdAt, table.id),
    index("webhook_replay_requests_event_idx").on(table.outboxEventId),
  ],
);

/* ---------------------------------------------------------------------------------------
 * Files + Knowledge Bases (migrations 0060-0063)
 *
 * The database, not this file, is the authority for these tables: the lifecycle triggers
 * and CHECK constraints in the migrations enforce invariants that Drizzle cannot express.
 * Columns declared here are the read/write surface; the guarantees live in SQL.
 * ------------------------------------------------------------------------------------ */

/** File lifecycle. Transitions are allowlisted by the `file_lifecycle_guard` trigger. */
export const FILE_STATUSES = [
  "awaiting_upload", "uploaded", "processing", "ready", "failed", "deleting", "deleted",
] as const;
export type FileStatus = (typeof FILE_STATUSES)[number];

export const files = pgTable(
  "files",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * Upload-only columns.
     *
     * Nullable since migration 0063, and required BY SOURCE rather than unconditionally: a
     * pasted text has no object, no transfer to verify, no declared MIME type and no original
     * filename, and inventing values would make a synthetic source indistinguishable from a
     * real upload afterwards. `files_source_shape_chk` enforces the split.
     */
    originalFilename: text("original_filename"),
    storageProvider: text("storage_provider"),
    storageKey: text("storage_key"),
    /** Sniffed server-side at finalize. The only MIME the parser selection may trust. */
    mimeType: text("mime_type"),
    declaredMimeType: text("declared_mime_type"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    checksumSha256: text("checksum_sha256"),
    /** What the reservation promised; compared against the verified values at finalize. */
    declaredSizeBytes: bigint("declared_size_bytes", { mode: "number" }),
    declaredChecksumSha256: text("declared_checksum_sha256"),
    /**
     * Where this row's content came from. `upload` is a transferred object; `text` is content
     * a customer pasted, which lives in `textContent` and has no object at all.
     */
    source: text("source").$type<"upload" | "text" | "website">().notNull().default("upload"),
    /** Extracted text for `text` and `website` sources; null for an upload. */
    textContent: text("text_content"),
    /** The URL a customer asked for. Never rewritten by a redirect. */
    sourceUrl: text("source_url"),
    sourceMode: text("source_mode").$type<"single_page">(),
    /** `[{ pageNumber, url }]`, aligned with `ParsedDocument.pages` so chunks resolve to a URL. */
    sourcePages: jsonb("source_pages").$type<Array<{ pageNumber: number; url: string }>>(),
    /** Where the content actually came from, after redirects. */
    sourceResolvedUrl: text("source_resolved_url"),
    sourceFetchedAt: timestamp("source_fetched_at", { withTimezone: true, mode: "date" }),
    status: text("status").$type<FileStatus>().notNull().default("awaiting_upload"),
    revision: integer("revision").notNull().default(1),
    parserId: text("parser_id"),
    processingVersion: integer("processing_version"),
    chunkConfig: jsonb("chunk_config").$type<Record<string, unknown>>().notNull().default({}),
    chunkCount: integer("chunk_count"),
    textCharCount: integer("text_char_count"),
    /** Which embedding identity the stored vectors belong to. NULL until first indexed. */
    embeddingModelKey: text("embedding_model_key"),
    /** Equal to `chunkCount` whenever status is `ready`; a database CHECK enforces it. */
    embeddedChunkCount: integer("embedded_chunk_count"),
    /**
     * The version a background re-index is building. The file stays `ready` and keeps
     * serving `processingVersion` until the rebuild commits and advances it.
     */
    targetProcessingVersion: integer("target_processing_version"),
    ingestionJobId: text("ingestion_job_id"),
    ingestionAttempts: integer("ingestion_attempts").notNull().default(0),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    uploadExpiresAt: timestamp("upload_expires_at", { withTimezone: true, mode: "date" }),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true, mode: "date" }),
    readyAt: timestamp("ready_at", { withTimezone: true, mode: "date" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    unique("files_org_id_uidx").on(table.orgId, table.id),
    uniqueIndex("files_storage_key_uidx").on(table.storageKey),
    index("files_org_live_idx").on(table.orgId, table.id),
    index("files_org_status_idx").on(table.orgId, table.status, table.id),
  ],
);

export const fileChunks = pgTable(
  "file_chunks",
  {
    orgId: text("org_id").notNull(),
    fileId: text("file_id").notNull(),
    processingVersion: integer("processing_version").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    charCount: integer("char_count").notNull(),
    tokenEstimate: integer("token_estimate").notNull(),
    checksumSha256: text("checksum_sha256").notNull(),
    startOffset: integer("start_offset").notNull(),
    endOffset: integer("end_offset").notNull(),
    pageStart: integer("page_start"),
    pageEnd: integer("page_end"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.fileId, table.processingVersion, table.chunkIndex], name: "file_chunks_pkey" }),
    foreignKey({ columns: [table.orgId, table.fileId], foreignColumns: [files.orgId, files.id], name: "file_chunks_org_id_file_id_fkey" }).onDelete("cascade"),
    index("file_chunks_org_file_version_idx").on(table.orgId, table.fileId, table.processingVersion, table.chunkIndex),
  ],
);

export const fileChunkEmbeddings = pgTable(
  "file_chunk_embeddings",
  {
    orgId: text("org_id").notNull(),
    fileId: text("file_id").notNull(),
    processingVersion: integer("processing_version").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    /** `provider:model:dimensions`. Vectors from different model keys never mix. */
    modelKey: text("model_key").notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    dimensions: integer("dimensions").notNull(),
    /** Float32 little-endian; `octet_length = dimensions * 4` is a database CHECK. */
    embedding: customBytea("embedding").notNull(),
    indexVersion: integer("index_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.fileId, table.processingVersion, table.chunkIndex, table.modelKey], name: "file_chunk_embeddings_pkey" }),
    foreignKey({ columns: [table.fileId, table.processingVersion, table.chunkIndex], foreignColumns: [fileChunks.fileId, fileChunks.processingVersion, fileChunks.chunkIndex], name: "file_chunk_embeddings_chunk_fkey" }).onDelete("cascade"),
    foreignKey({ columns: [table.orgId, table.fileId], foreignColumns: [files.orgId, files.id], name: "file_chunk_embeddings_org_id_file_id_fkey" }).onDelete("cascade"),
    index("file_chunk_embeddings_org_model_idx").on(table.orgId, table.modelKey, table.fileId, table.processingVersion, table.chunkIndex),
  ],
);

/**
 * What an organization consumed, and whose provider account bore it.
 *
 * Immutable by trigger and unique per (unit of work, unit measured), so a retried job cannot
 * bill the same work twice. See migration 0065.
 */
export const providerUsageEvents = pgTable(
  "provider_usage_events",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    providerKey: text("provider_key").notNull(),
    unit: text("unit").$type<"tokens" | "requests" | "seconds">().notNull(),
    quantity: numeric("quantity", { precision: 20, scale: 6 }).notNull(),
    accountKind: text("account_kind").$type<"organization" | "platform" | "none">().notNull(),
    /** Not a foreign key on purpose: the record outlives a revoked credential. */
    credentialId: text("credential_id"),
    resourceKind: text("resource_kind").$type<"call" | "file_ingestion" | "kb_query" | "structured_output_run">().notNull(),
    resourceId: text("resource_id").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("provider_usage_events_once_idx")
      .on(table.orgId, table.providerKey, table.resourceKind, table.resourceId, table.unit),
    index("provider_usage_events_org_window_idx")
      .on(table.orgId, table.providerKey, table.occurredAt),
  ],
);

/**
 * The decision to answer an inbound carrier call, committed BEFORE the carrier is told to
 * answer. Unique per (provider, provider_call_id), which is what makes a carrier retry map to
 * one Call. See migration 0072.
 */
export const inboundCallAdmissions = pgTable(
  "inbound_call_admissions",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    providerCallId: text("provider_call_id").notNull(),
    orgId: text("org_id").references(() => organizations.id, { onDelete: "cascade" }),
    phoneNumberId: text("phone_number_id"),
    callId: text("call_id"),
    state: text("state").$type<
      | "admitting" | "refused" | "admitted" | "answer_requested" | "answered"
      | "provisioning" | "active" | "caller_abandoned" | "answer_failed" | "provisioning_failed"
    >().notNull(),
    refusalCode: text("refusal_code"),
    refusalMessage: text("refusal_message"),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    /**
     * The LiveKit SIP binding this call was ADMITTED against, frozen with the admission.
     *
     * Not resolved again later. A process that died between admitting a call and answering it
     * used to leave the retry resolving the organization's CURRENT project, carrying a call
     * admitted under one project's configuration through another's.
     */
    sipBindingId: text("sip_binding_id"),
    admissionDurationMs: integer("admission_duration_ms"),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    admittedAt: timestamp("admitted_at", { withTimezone: true, mode: "date" }),
    answerRequestedAt: timestamp("answer_requested_at", { withTimezone: true, mode: "date" }),
    answeredAt: timestamp("answered_at", { withTimezone: true, mode: "date" }),
    /** The fallback decided for a refusal, once (0140). NULL when none was considered. */
    fallbackState: text("fallback_state").$type<"forwarded" | "not_forwarded">(),
    fallbackCode: text("fallback_code"),
    /** The E.164 the carrier was told to dial; frozen so a retry renders the same forward. */
    fallbackDestination: text("fallback_destination"),
    fallbackMaxSeconds: integer("fallback_max_seconds"),
    fallbackDecidedAt: timestamp("fallback_decided_at", { withTimezone: true, mode: "date" }),
    /** The forwarded call's real duration, once the carrier reports its end. */
    fallbackSettledSeconds: integer("fallback_settled_seconds"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("inbound_call_admissions_carrier_identity_idx")
      .on(table.provider, table.providerCallId),
  ],
);

/** One transfer of a live Call's caller to a published destination (0117). */
export const callTransfers = pgTable(
  "call_transfers",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    runtimeSessionId: text("runtime_session_id").notNull().references(() => runtimeSessions.id, { onDelete: "cascade" }),
    /** `tool`: a published transferCall Tool asked; `number_fallback`: the number's fallback (0141). */
    source: text("source").$type<"tool" | "number_fallback">().notNull().default("tool"),
    /** Null exactly for a `number_fallback` transfer, which no Tool asked for. */
    toolId: text("tool_id"),
    toolVersionId: text("tool_version_id"),
    destinationId: text("destination_id").notNull(),
    destinationKind: text("destination_kind").$type<"phone" | "sip">().notNull(),
    target: text("target").notNull(),
    mode: text("mode").$type<"blind-transfer" | "warm-transfer" | "warm-transfer-with-summary">().notNull(),
    verb: text("verb").$type<"refer" | "dial">().notNull(),
    callerId: text("caller_id"),
    participantIdentity: text("participant_identity"),
    livekitTrunkId: text("livekit_trunk_id"),
    maxCallDurationSeconds: integer("max_call_duration_seconds"),
    state: text("state").$type<CallTransferState>().notNull().default("requested"),
    sipStatusCode: integer("sip_status_code"),
    failureCode: text("failure_code"),
    requestedAt: timestamp("requested_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    answeredAt: timestamp("answered_at", { withTimezone: true, mode: "date" }),
    settledAt: timestamp("settled_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
);

export type CallTransferState =
  | "requested" | "referring" | "dialing" | "consulting" | "referred" | "bridged" | "completed" | "failed" | "canceled";

/** The durable release of an ended Call's media: its LiveKit room and dispatch (0115). */
export const runtimeMediaReleases = pgTable(
  "runtime_media_releases",
  {
    runtimeSessionId: text("runtime_session_id").primaryKey().references(() => runtimeSessions.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    state: text("state").$type<"pending" | "released" | "abandoned">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "date" }),
    releasedAt: timestamp("released_at", { withTimezone: true, mode: "date" }),
    failureCode: text("failure_code").$type<"provider_error" | "session_not_terminal">(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
);

/**
 * The carrier event ledger (0113): every AUTHENTICATED carrier webhook, once, with redacted
 * normalized facts, the provider's ordering evidence, and what Acalys did with it.
 */
export const carrierWebhookEvents = pgTable(
  "carrier_webhook_events",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    eventKind: text("event_kind").$type<"inbound_call" | "voice_status" | "call_refer" | "call_cost">().notNull(),
    phoneNumberId: text("phone_number_id").notNull(),
    providerAccountIdentifier: text("provider_account_identifier").notNull(),
    providerCallId: text("provider_call_id").notNull(),
    identitySource: text("identity_source").$type<"provider_event_id" | "canonical_digest">().notNull(),
    identityKey: text("identity_key").notNull(),
    providerDeliveryId: text("provider_delivery_id"),
    providerSequence: integer("provider_sequence"),
    providerOccurredAt: timestamp("provider_occurred_at", { withTimezone: true, mode: "date" }),
    facts: jsonb("facts").$type<Record<string, unknown>>().notNull(),
    deliveryCount: integer("delivery_count").notNull().default(1),
    firstReceivedAt: timestamp("first_received_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    lastReceivedAt: timestamp("last_received_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    processingState: text("processing_state").$type<"received" | "processed">().notNull().default("received"),
    processedAt: timestamp("processed_at", { withTimezone: true, mode: "date" }),
    outcome: text("outcome").$type<CarrierWebhookEventOutcome>(),
    retainUntil: timestamp("retain_until", { withTimezone: true, mode: "date" }).notNull(),
  },
  (table) => [
    uniqueIndex("carrier_webhook_events_identity_uidx").on(table.provider, table.identitySource, table.identityKey),
    index("carrier_webhook_events_org_received_idx").on(table.orgId, table.firstReceivedAt),
    index("carrier_webhook_events_retention_idx").on(table.retainUntil),
  ],
);

/**
 * What the carrier says about one phone Call (0114): final status, duration, SIP code,
 * answered-by and the carrier's price, from callbacks and a post-call fetch.
 */
export const callCarrierFacts = pgTable(
  "call_carrier_facts",
  {
    callId: text("call_id").primaryKey().references(() => calls.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    direction: text("direction").$type<"inbound" | "outbound">().notNull(),
    providerCallId: text("provider_call_id"),
    finalStatus: text("final_status"),
    durationSeconds: integer("duration_seconds"),
    sipResponseCode: integer("sip_response_code"),
    answeredBy: text("answered_by"),
    factsSource: text("facts_source").$type<"callback" | "fetch">(),
    costState: text("cost_state").$type<"pending" | "priced" | "unavailable">().notNull().default("pending"),
    costMicros: bigint("cost_micros", { mode: "number" }),
    costCurrency: text("cost_currency"),
    costUnavailableReason: text("cost_unavailable_reason").$type<CarrierCostUnavailableReason>(),
    pricedAt: timestamp("priced_at", { withTimezone: true, mode: "date" }),
    fetchAttempts: integer("fetch_attempts").notNull().default(0),
    nextFetchAt: timestamp("next_fetch_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
);

/** Cost a carrier reported for one leg of a Call (Telnyx `call.cost`), summed when the Call settles. */
export const callCarrierCostParts = pgTable(
  "call_carrier_cost_parts",
  {
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "cascade" }),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerLegId: text("provider_leg_id").notNull(),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    billedSeconds: integer("billed_seconds"),
    reportedAt: timestamp("reported_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.callId, table.providerLegId] })],
);

export type CarrierCostUnavailableReason =
  | "no_carrier_call_id" | "not_found" | "credentials_unavailable" | "carrier_unreachable" | "price_never_published"
  | "provider_unsupported" | "cost_parts_inconsistent";

export type CarrierWebhookEventOutcome =
  | "settled_answered" | "settled_not_answered" | "settled_terminal" | "ignored" | "stale"
  | "answer_requested" | "refused" | "deferred"
  | "transfer_accepted" | "transfer_declined"
  | "cost_recorded";

/**
 * The capacity an admitted inbound call owns until it ends or fails before becoming active.
 * Separate from dispatcher leases because an already-arrived call has no job/attempt owner.
 */
export const inboundCallCapacityLeases = pgTable(
  "inbound_call_capacity_leases",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    admissionId: text("admission_id").notNull().references(() => inboundCallAdmissions.id, { onDelete: "restrict" }),
    callId: text("call_id").notNull().references(() => calls.id, { onDelete: "restrict" }),
    acquiredAt: timestamp("acquired_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    releasedAt: timestamp("released_at", { withTimezone: true, mode: "date" }),
    releaseReason: text("release_reason"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("inbound_call_capacity_leases_admission_uidx").on(table.admissionId),
    uniqueIndex("inbound_call_capacity_leases_call_uidx").on(table.callId),
    index("inbound_call_capacity_leases_org_active_idx").on(table.orgId, table.releasedAt),
  ],
);

/* ------------------------------------------------------------------ */
/* Campaigns                                                          */
/*                                                                    */
/* Bulk-call orchestration. Owns which contacts become Calls and when; */
/* owns nothing about how a Call executes. Everything after "this      */
/* contact is eligible" is the Call domain above, unchanged.          */
/* See migrations 0078-0081.                                          */
/* ------------------------------------------------------------------ */

export const campaignStatusEnum = pgEnum("campaign_status", [
  "scheduled", "in-progress", "ended", "cancelled", "archived",
]);

export const campaignEndedReasonEnum = pgEnum("campaign_ended_reason", [
  "campaign.scheduled.ended-by-user",
  "campaign.in-progress.ended-by-user",
  "campaign.ended.success",
]);

/**
 * Declaration order is the documented lifecycle order, and PostgreSQL orders an enum by
 * declaration. `ORDER BY status` is therefore already "pending, dispatched, completed,
 * failed, skipped, predial-failed" -- the public contacts API's `sortBy=status` needs no CASE
 * expression and no parallel rank column that could drift away from the enum it describes.
 */
export const campaignContactStatusEnum = pgEnum("campaign_contact_status", [
  "contact.pending",
  "contact.dispatched",
  "contact.completed",
  "contact.failed",
  "contact.skipped",
  "contact.predial-failed",
]);

/**
 * `workflow` is deliberately absent. Acalys has no Workflow execution domain, and a column
 * able to hold a value nothing can run would turn a clear create-time refusal into a row
 * that fails much later for a worse reason.
 */
export const campaignTargetKindEnum = pgEnum("campaign_target_kind", ["assistant", "squad"]);

export const campaignPhoneNumberModeEnum = pgEnum("campaign_phone_number_mode", ["single", "dial_plan"]);

/**
 * Kept separate from contact status because it is evidence about an external system that has
 * to outlive the contact moving on: "skipped" alone cannot say whether the server declined
 * the contact or never answered at all.
 */
export const campaignPredialDecisionEnum = pgEnum("campaign_predial_decision", [
  "eligible", "ineligible", "failed",
]);

export const campaignServerMessageStateEnum = pgEnum("campaign_server_message_state", [
  "pending", "delivering", "delivered", "failed", "dead_letter", "suppressed",
]);

export const campaigns = pgTable(
  "campaigns",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),

    /**
     * Target IDENTITY only, never a copy of the Assistant or Squad document. Reproducing what
     * a Call actually executed is the Call's job, and it already does it properly through
     * runtime resolution and the frozen Squad universe. A snapshot here would be a second,
     * weaker answer to a question that already has a good one.
     */
    targetKind: campaignTargetKindEnum("target_kind").notNull(),
    assistantId: text("assistant_id"),
    squadId: text("squad_id"),

    phoneNumberMode: campaignPhoneNumberModeEnum("phone_number_mode").notNull(),
    /** Set only in simple mode. In dial-plan mode the numbers live on the contacts. */
    phoneNumberId: text("phone_number_id"),

    scheduleEarliestAt: timestamp("schedule_earliest_at", { withTimezone: true, mode: "date" }),
    scheduleLatestAt: timestamp("schedule_latest_at", { withTimezone: true, mode: "date" }),
    /**
     * Presentation truth, not execution truth. Kept so the dashboard can redisplay and
     * duplicate the window in the zone the operator chose, which an absolute instant cannot
     * recover. Never read by an eligibility decision.
     */
    scheduleTimezone: text("schedule_timezone"),

    maxConcurrency: integer("max_concurrency").notNull().default(10),

    assistantOverrides: jsonb("assistant_overrides").$type<Record<string, unknown>>().notNull().default({}),
    squadOverrides: jsonb("squad_overrides").$type<Record<string, unknown>>().notNull().default({}),

    server: jsonb("server").$type<CampaignServerStored>().notNull().default(DEFAULT_CAMPAIGN_SERVER),
    /** A real column, so a composite FK proves same-org ownership and RESTRICT refuses to
     * delete a credential a campaign still authenticates with. */
    serverCredentialId: text("server_credential_id"),

    serverMessages: text("server_messages").array().$type<string[]>().notNull().default([]),
    /** An empty array cannot distinguish "not provided" from "explicitly none", and those are
     * different intentions. */
    serverMessagesSelected: boolean("server_messages_selected").notNull().default(false),

    predialConfigured: boolean("predial_configured").notNull().default(false),
    predialEnabled: boolean("predial_enabled").notNull().default(false),
    /** When the campaign may dial, in its own time zone (0142); null means any time. */
    callTimeWindow: jsonb("call_time_window").$type<CampaignCallTimeWindow>(),

    status: campaignStatusEnum("status").notNull(),
    endedReason: campaignEndedReasonEnum("ended_reason"),

    /**
     * min(started_at + capacity horizon, schedule_latest_at), computed once at activation.
     * Persisted rather than recomputed so eligibility is one indexed comparison against the
     * database clock instead of an expression over three nullable columns on every claim.
     */
    dispatchDeadlineAt: timestamp("dispatch_deadline_at", { withTimezone: true, mode: "date" }),

    /**
     * Round-robin key: when the worker last TOOK this campaign for a tick.
     *
     * Stamped before the work, so a campaign that errors or makes no progress still yields its
     * turn. NULL sorts first, so a newly started campaign is served ahead of the rotation
     * rather than behind all of it. Says when the campaign was last CONSIDERED -- deliberately
     * not when it last dispatched, and not a lease.
     */
    lastServicedAt: timestamp("last_serviced_at", { withTimezone: true, mode: "date" }),

    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true, mode: "date" }),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),

    /**
     * Counter half of the campaign slot authority; `campaignCapacityLeases` is the row half.
     * Mutated only under a row lock on this row, which is what serializes two workers racing
     * for the last slot.
     */
    activeSlotCount: integer("active_slot_count").notNull().default(0),

    duplicatedFromCampaignId: text("duplicated_from_campaign_id"),

    createdByActorType: text("created_by_actor_type").notNull(),
    createdByActorId: text("created_by_actor_id"),

    ...timestamps,
  },
  (table) => [
    unique("campaigns_org_id_uk").on(table.orgId, table.id),
    // Tenancy is structural: a composite key cannot be pointed at another organization's
    // Assistant, Squad, phone number or credential.
    foreignKey({
      columns: [table.orgId, table.assistantId],
      foreignColumns: [assistants.orgId, assistants.id],
      name: "campaigns_assistant_org_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    foreignKey({
      columns: [table.orgId, table.squadId],
      foreignColumns: [squads.orgId, squads.id],
      name: "campaigns_squad_org_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    foreignKey({
      columns: [table.orgId, table.phoneNumberId],
      foreignColumns: [phoneNumbers.orgId, phoneNumbers.id],
      name: "campaigns_phone_number_org_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    foreignKey({
      columns: [table.orgId, table.serverCredentialId],
      foreignColumns: [organizationCredentials.orgId, organizationCredentials.id],
      name: "campaigns_server_credential_fk",
    }).onDelete("restrict"),
    index("campaigns_org_created_idx").on(table.orgId, table.createdAt, table.id),
    index("campaigns_org_status_created_idx").on(table.orgId, table.status, table.createdAt, table.id),
    index("campaigns_org_updated_idx").on(table.orgId, table.updatedAt, table.id),
  ],
);

export const campaignServerHeaders = pgTable(
  "campaign_server_headers",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: text("campaign_id").notNull(),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    valueCiphertext: text("value_ciphertext").notNull(),
    valueIv: text("value_iv").notNull(),
    valueTag: text("value_tag").notNull(),
    valueKeyVersion: integer("value_key_version").notNull(),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.campaignId],
      foreignColumns: [campaigns.orgId, campaigns.id],
      name: "campaign_server_headers_campaign_org_fk",
    }).onDelete("cascade"),
    index("campaign_server_headers_campaign_position_idx").on(table.campaignId, table.position),
  ],
);

export const campaignContacts = pgTable(
  "campaign_contacts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: text("campaign_id").notNull(),

    /**
     * Immutable audience order, and therefore dial order. Assigned at ingestion and never
     * recomputed: it is the only stable way to refer to "the 4,312th row of the upload" once
     * statuses start changing.
     */
    position: integer("position").notNull(),

    /** Resolved at ingestion from either the campaign's single number or this contact's
     * dial-plan entry, so the dispatch path reads one column and never re-derives the mode. */
    phoneNumberId: text("phone_number_id").notNull(),

    number: text("number").notNull(),
    sipUri: text("sip_uri"),
    extension: text("extension"),
    numberE164CheckEnabled: boolean("number_e164_check_enabled").notNull().default(true),

    name: text("name"),
    email: text("email"),
    externalId: text("external_id"),

    /**
     * Deep-merged over the campaign-level overrides at dispatch and handed to ordinary Call
     * admission. This is where the CSV's dynamic columns end up; there is no Campaign
     * templating engine and no second variable system.
     */
    assistantOverrides: jsonb("assistant_overrides").$type<Record<string, unknown>>().notNull().default({}),
    squadOverrides: jsonb("squad_overrides").$type<Record<string, unknown>>().notNull().default({}),

    status: campaignContactStatusEnum("status").notNull().default("contact.pending"),

    /**
     * At most one Call, ever. Still NULL for a contact that reached a terminal status without
     * a Call existing -- the normal outcome for a skip or a pre-dial failure, not an anomaly.
     */
    callId: text("call_id"),

    /**
     * Pre-dial evidence, persisted rather than logged because it decides retry behaviour after
     * a crash: an attempt id that survives lets a retry be the SAME request rather than a
     * second one.
     */
    predialAttemptId: text("predial_attempt_id"),
    predialAttemptCount: integer("predial_attempt_count").notNull().default(0),
    predialRequestedAt: timestamp("predial_requested_at", { withTimezone: true, mode: "date" }),
    predialDecision: campaignPredialDecisionEnum("predial_decision"),
    predialFailureCode: text("predial_failure_code"),
    predialDecidedAt: timestamp("predial_decided_at", { withTimezone: true, mode: "date" }),

    dispatchedAt: timestamp("dispatched_at", { withTimezone: true, mode: "date" }),
    terminalAt: timestamp("terminal_at", { withTimezone: true, mode: "date" }),
    /** A projection of the Call's ended reason, or a campaign-side reason for a contact that
     * never had a Call. The Call remains authoritative for its own outcome. */
    endedReason: text("ended_reason"),

    ...timestamps,
  },
  (table) => [
    unique("campaign_contacts_org_id_uk").on(table.orgId, table.id),
    foreignKey({
      columns: [table.orgId, table.campaignId],
      foreignColumns: [campaigns.orgId, campaigns.id],
      name: "campaign_contacts_campaign_org_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId, table.phoneNumberId],
      foreignColumns: [phoneNumbers.orgId, phoneNumbers.id],
      name: "campaign_contacts_phone_number_org_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    foreignKey({
      columns: [table.orgId, table.callId],
      foreignColumns: [calls.orgId, calls.id],
      name: "campaign_contacts_call_org_fk",
    }).onUpdate("restrict").onDelete("restrict"),
    // Two identical destinations may legitimately appear twice in one audience, so position
    // -- not number -- is what makes a contact unique.
    unique("campaign_contacts_campaign_position_uk").on(table.campaignId, table.position),
    // The exactly-once cardinality from the Call's side: one Call can never back two campaign
    // contacts, so a Call cannot be double-counted into two campaigns' metrics.
    unique("campaign_contacts_call_uk").on(table.callId),
    index("campaign_contacts_campaign_status_position_idx").on(table.campaignId, table.status, table.position),
    index("campaign_contacts_counter_idx").on(table.campaignId, table.status),
  ],
);

/**
 * One row per held campaign slot, and also the contact claim token.
 *
 * A contact being worked on is a contact with an unbound active lease, so ownership has
 * exactly one mechanism rather than two that can disagree -- and the public contact status
 * stays inside its six documented values instead of growing an internal `claimed`.
 *
 * Two lives, one CHECK saying which (see migration 0079):
 *   unbound  call_id NULL, expires_at set   -- held across the blocking pre-dial request
 *   bound    call_id set, expires_at NULL   -- the Call exists and is authoritative
 */
export const campaignCapacityLeases = pgTable(
  "campaign_capacity_leases",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: text("campaign_id").notNull(),
    contactId: text("contact_id").notNull(),
    callId: text("call_id"),
    /** Diagnostics only. The partial unique index on the contact is what actually prevents a
     * second holder. */
    workerId: text("worker_id").notNull(),
    acquiredAt: timestamp("acquired_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    /** Set only while unbound. NULL once bound, because a live Call must never have its slot
     * reclaimed by a timer that cannot tell a stuck call from a long one. */
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    boundAt: timestamp("bound_at", { withTimezone: true, mode: "date" }),
    releasedAt: timestamp("released_at", { withTimezone: true, mode: "date" }),
    releaseReason: text("release_reason"),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.campaignId],
      foreignColumns: [campaigns.orgId, campaigns.id],
      name: "campaign_capacity_leases_campaign_org_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId, table.contactId],
      foreignColumns: [campaignContacts.orgId, campaignContacts.id],
      name: "campaign_capacity_leases_contact_org_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId, table.callId],
      foreignColumns: [calls.orgId, calls.id],
      name: "campaign_capacity_leases_call_org_fk",
    }).onUpdate("restrict").onDelete("restrict"),
  ],
);

export const campaignStateTransitions = pgTable(
  "campaign_state_transitions",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: text("campaign_id").notNull(),
    sequence: integer("sequence").notNull(),
    fromStatus: campaignStatusEnum("from_status"),
    toStatus: campaignStatusEnum("to_status").notNull(),
    reason: text("reason"),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    /** Identifiers, counts and enums only. Durable, read by support, and exported -- never
     * contact numbers, names or variable values. */
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.campaignId],
      foreignColumns: [campaigns.orgId, campaigns.id],
      name: "campaign_state_transitions_campaign_org_fk",
    }).onDelete("cascade"),
    uniqueIndex("campaign_state_transitions_campaign_sequence_uidx").on(table.campaignId, table.sequence),
    index("campaign_state_transitions_org_campaign_idx").on(table.orgId, table.campaignId, table.sequence),
  ],
);

/**
 * The transactional outbox for per-campaign serverMessages.
 *
 * Separate from `outboxEvents` because its destination and selection were frozen onto one
 * campaign at launch, while the org publisher resolves both from CURRENT configuration.
 * Routing this through that publisher would mean teaching it a second, contradictory
 * destination policy. The hardened sender, the SSRF re-resolution and the credential store
 * are shared; only routing is not.
 */
export const campaignServerMessages = pgTable(
  "campaign_server_messages",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    campaignId: text("campaign_id").notNull(),
    messageType: text("message_type").notNull(),
    contactId: text("contact_id"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    state: campaignServerMessageStateEnum("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(6),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    workerId: text("worker_id"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    lastStatusCode: integer("last_status_code"),
    /** A classified code, never raw server text: a customer's error body can contain
     * anything, including their own secrets. */
    lastErrorCode: text("last_error_code"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true, mode: "date" }),
    ...timestamps,
  },
  (table) => [
    foreignKey({
      columns: [table.orgId, table.campaignId],
      foreignColumns: [campaigns.orgId, campaigns.id],
      name: "campaign_server_messages_campaign_org_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId, table.contactId],
      foreignColumns: [campaignContacts.orgId, campaignContacts.id],
      name: "campaign_server_messages_contact_org_fk",
    }).onDelete("cascade"),
    index("campaign_server_messages_campaign_idx").on(table.campaignId, table.createdAt, table.id),
  ],
);

export const campaignServerMessageDeliveries = pgTable(
  "campaign_server_message_deliveries",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull().references(() => campaignServerMessages.id, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
    outcome: text("outcome").$type<"succeeded" | "failed" | "refused" | "timeout">().notNull(),
    statusCode: integer("status_code"),
    reasonCode: text("reason_code"),
    durationMs: integer("duration_ms"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("campaign_server_message_deliveries_attempt_uidx").on(table.messageId, table.attempt),
    index("campaign_server_message_deliveries_org_created_idx").on(table.orgId, table.createdAt, table.id),
  ],
);

/* ------------------------------------------------------------------------------------- */
/* Structured Outputs                                                                     */
/* ------------------------------------------------------------------------------------- */

/**
 * One condition gating whether a structured output runs at all.
 *
 * Discriminated by `type`, matching the reference platform's wire shape exactly. Every
 * condition must pass (AND semantics), and a failure means SKIPPED -- never failed.
 */
export type StructuredOutputConditionStored =
  | { type: "minMessages"; count: number }
  | { type: "minCallDuration"; seconds: number }
  | { type: "endedReason"; operator: "oneOf" | "notOneOf"; values: string[] };

/**
 * One structured-output definition: the current, editable state a customer sees.
 *
 * What a Call actually EXECUTES is never this row -- it is the immutable revision below that
 * the Call pinned at admission. This row is what the CRUD API reads and writes, and what the
 * next revision is minted from.
 */
export const structuredOutputs = pgTable(
  "structured_outputs",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    deletedByUserId: text("deleted_by_user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    type: text("type").$type<"ai" | "regex">().notNull().default("ai"),
    schema: jsonb("schema").$type<Record<string, unknown>>().notNull(),
    /** RE2 source. Null for an AI output, and required for a regex one; the database enforces both. */
    regex: text("regex"),
    /** Null means the Acalys managed default extraction model resolves at execution time. */
    model: jsonb("model").$type<Record<string, unknown> | null>(),
    compliancePlan: jsonb("compliance_plan").$type<{ forceStoreOnHipaaEnabled?: boolean }>().notNull().default({}),
    /** Omitted, `[]` and `null` all converge here on `[]`: no user-defined gate. */
    conditions: jsonb("conditions").$type<StructuredOutputConditionStored[]>().notNull().default([]),
    currentRevisionId: text("current_revision_id"),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    uniqueIndex("structured_outputs_org_id_uidx").on(table.orgId, table.id),
    index("structured_outputs_org_created_idx").on(table.orgId, table.createdAt, table.id).where(sql`${table.deletedAt} IS NULL`),
    index("structured_outputs_org_updated_idx").on(table.orgId, table.updatedAt, table.id).where(sql`${table.deletedAt} IS NULL`),
    index("structured_outputs_org_name_idx").on(table.orgId, table.name).where(sql`${table.deletedAt} IS NULL`),
  ],
);

/**
 * An immutable executable definition.
 *
 * `structuredOutputId` is null for an INLINE definition -- one published inside an Assistant
 * version's artifact plan, or supplied transiently to a run -- which has immutable identity
 * without ever becoming a saved account-level resource.
 */
export const structuredOutputRevisions = pgTable(
  "structured_output_revisions",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    structuredOutputId: text("structured_output_id").references(() => structuredOutputs.id, { onDelete: "cascade" }),
    definition: jsonb("definition").$type<Record<string, unknown>>().notNull(),
    definitionHash: text("definition_hash").notNull(),
    /** Frozen so a result can name its output after a rename or a delete. */
    name: text("name").notNull(),
    type: text("type").$type<"ai" | "regex">().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("structured_output_revisions_org_id_uidx").on(table.orgId, table.id),
    uniqueIndex("structured_output_revisions_saved_hash_uidx")
      .on(table.structuredOutputId, table.definitionHash)
      .where(sql`${table.structuredOutputId} IS NOT NULL`),
    uniqueIndex("structured_output_revisions_inline_hash_uidx")
      .on(table.orgId, table.definitionHash)
      .where(sql`${table.structuredOutputId} IS NULL`),
  ],
);

/** Which Structured Outputs the shared/live Assistant runs. `structuredOutput.assistantIds` reads these. */
export const assistantStructuredOutputBindings = pgTable(
  "assistant_structured_output_bindings",
  {
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    structuredOutputId: text("structured_output_id").notNull().references(() => structuredOutputs.id, { onDelete: "restrict" }),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.assistantId, table.structuredOutputId], name: "assistant_structured_output_bindings_pk" }),
    uniqueIndex("assistant_structured_output_bindings_position_uidx").on(table.assistantId, table.position),
    index("assistant_structured_output_bindings_org_output_idx").on(table.orgId, table.structuredOutputId, table.assistantId),
  ],
);

/** The same selection, pending in one user's draft until publish. */
export const assistantDraftStructuredOutputBindings = pgTable(
  "assistant_draft_structured_output_bindings",
  {
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull().references(() => assistants.id, { onDelete: "cascade" }),
    draftId: text("draft_id").notNull().references(() => assistantDrafts.id, { onDelete: "cascade" }),
    structuredOutputId: text("structured_output_id").notNull().references(() => structuredOutputs.id, { onDelete: "restrict" }),
    position: integer("position").notNull(),
    ...timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.draftId, table.structuredOutputId], name: "assistant_draft_structured_output_bindings_pk" }),
    uniqueIndex("assistant_draft_structured_output_bindings_position_uidx").on(table.draftId, table.position),
    index("assistant_draft_structured_output_bindings_org_output_idx")
      .on(table.orgId, table.structuredOutputId, table.assistantId, table.draftId),
  ],
);

/**
 * One Call's scheduling record for post-call structured-output analysis.
 *
 * Written in the Call's terminal transaction, keyed by the Call, so duplicate terminal events
 * schedule nothing twice. The worker expands it into runs.
 */
export const callStructuredOutputAnalyses = pgTable(
  "call_structured_output_analyses",
  {
    callId: text("call_id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    state: text("state").$type<"pending" | "expanding" | "expanded" | "failed">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    nextEligibleAt: timestamp("next_eligible_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    workerId: text("worker_id"),
    leaseTokenHash: text("lease_token_hash"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    plannedRunCount: integer("planned_run_count"),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
  },
  (table) => [
    index("call_structured_output_analyses_claim_idx").on(table.nextEligibleAt, table.callId)
      .where(sql`${table.state} = 'pending'`),
    index("call_structured_output_analyses_lease_recovery_idx").on(table.leaseExpiresAt)
      .where(sql`${table.state} = 'expanding'`),
  ],
);

/**
 * Which revision of a saved structured output one Call runs.
 *
 * Written at admission, immutable afterwards. This is what lets a Call that ended after an
 * operator edited an output still be explained by the definition it actually ran.
 */
export const callStructuredOutputPins = pgTable(
  "call_structured_output_pins",
  {
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    structuredOutputId: text("structured_output_id").notNull(),
    revisionId: text("revision_id").notNull(),
    source: text("source").$type<"admission" | "call_end">().notNull().default("admission"),
    pinnedAt: timestamp("pinned_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.callId, table.structuredOutputId], name: "call_structured_output_pins_pk" }),
    index("call_structured_output_pins_org_call_idx").on(table.orgId, table.callId),
  ],
);

/** One unit of extraction work, and its authoritative result. */
export const structuredOutputRuns = pgTable(
  "structured_output_runs",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    /** Null for an inline output, which is not a saved resource. */
    structuredOutputId: text("structured_output_id"),
    revisionId: text("revision_id").notNull(),
    /** The Call artifact key: a saved output id, or `inline:<name>`. */
    planKey: text("plan_key").notNull(),
    origin: text("origin").$type<"automatic" | "manual_rerun" | "preview" | "simulation">().notNull(),
    state: text("state").$type<"queued" | "running" | "succeeded" | "skipped" | "failed">().notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    nextEligibleAt: timestamp("next_eligible_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    workerId: text("worker_id"),
    leaseTokenHash: text("lease_token_hash"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    outputName: text("output_name").notNull(),
    outputType: text("output_type").$type<"ai" | "regex">().notNull(),
    /**
     * `{ value: <extracted> }`. SQL NULL means nothing is stored; `{"value": null}` means the
     * extraction ran and established nothing. See migration 0087 for why it is wrapped.
     */
    result: jsonb("result").$type<{ value: unknown } | null>(),
    resultStored: boolean("result_stored").notNull().default(false),
    resultSuppressedReason: text("result_suppressed_reason").$type<"compliance_mode" | null>(),
    skippedCondition: jsonb("skipped_condition").$type<StructuredOutputConditionStored | null>(),
    failureCode: text("failure_code"),
    failureMessage: text("failure_message"),
    provider: text("provider"),
    model: text("model"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    cachedPromptTokens: integer("cached_prompt_tokens"),
    contextTruncated: boolean("context_truncated").notNull().default(false),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("structured_output_runs_automatic_uidx").on(table.callId, table.planKey)
      .where(sql`${table.origin} = 'automatic'`),
    index("structured_output_runs_claim_idx")
      .on(table.orgId, table.nextEligibleAt, table.createdAt, table.id)
      .where(sql`${table.state} = 'queued'`),
    index("structured_output_runs_lease_recovery_idx").on(table.leaseExpiresAt)
      .where(sql`${table.state} = 'running'`),
    index("structured_output_runs_call_idx").on(table.orgId, table.callId, table.createdAt, table.id),
    index("structured_output_runs_output_idx").on(table.orgId, table.structuredOutputId, table.createdAt)
      .where(sql`${table.structuredOutputId} IS NOT NULL`),
  ],
);
