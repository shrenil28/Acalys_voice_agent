import { phoneNumberSecretAad, phoneNumberServerHeaderAad } from "../../modules/phone-numbers/phone-number-secret.js";
import { credentialAad } from "../../modules/credentials/credential.service.js";
import { assistantDraftSecretAad, assistantSecretAad } from "../../modules/assistants/assistant-secret-aad.js";
import { toolVersionHeaderAad } from "../../modules/tools/tool-version-integrity.js";
import { toolDraftHeaderAad, toolHeaderAad } from "../../modules/tools/tool.service.js";
import { organizationSigningSecretAad } from "../../modules/webhooks/webhook-signing.js";
import { livekitSipBindingSecretAad } from "../../modules/telephony/livekit-sip-binding-aad.js";
import { campaignServerHeaderAad } from "../../modules/campaigns/campaign-secret-aad.js";
import { toolExecutionRequestAad } from "../../modules/runtime/tool-execution-aad.js";
import { mfaSecretAad } from "../../modules/auth/mfa/mfa-secret-aad.js";
import { outboundTrunkSecretAad } from "../../modules/telephony/outbound/outbound-trunk-aad.js";
import { telephonyProviderAccountSecretAad } from "../../modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { usBrandSensitiveAad, usTollFreeSensitiveAad } from "../../modules/messaging/compliance/us/us-toll-free-aad.js";

/**
 * Every place this system stores an encrypted value.
 *
 * One registry rather than table-specific SQL scattered across jobs, because the preflight and
 * the re-encryption worker must agree about what "everything" means. If they disagree, the
 * preflight reports zero rows left on the old key while a domain nobody enumerated still holds
 * some -- and the old key gets retired on the strength of a count that was never complete.
 *
 * Adding an encrypted column WITHOUT adding it here is the failure this file exists to prevent,
 * so a completeness test cross-checks the registry against the schema.
 */
export type EncryptedDomain = {
  /** Stable label for counts and logs. Never a tenant identifier. */
  readonly name: string;
  readonly table: string;
  readonly ciphertextColumn: string;
  readonly ivColumn: string;
  readonly tagColumn: string;
  readonly keyVersionColumn: string;
  /** Columns that identify one row for the compare-and-set update. */
  readonly identityColumns: readonly string[];
  /** Extra columns the AAD needs, beyond the identity ones. */
  readonly aadColumns: readonly string[];
  /**
   * The additional-authenticated-data string this domain binds its ciphertext to.
   *
   * Re-encryption MUST reproduce it exactly. AAD is what stops a ciphertext being replayed
   * into another tenant's row, so a backfill that rebuilt it even slightly differently would
   * either fail to decrypt or, worse, quietly rebind the value to the wrong context.
   */
  readonly aad: (row: Record<string, unknown>) => string;
  /**
   * Whether the ciphertext column is nullable.
   *
   * Two domains hold a row whether or not a secret exists, so counts and batches must exclude
   * the empty ones rather than treat them as rows needing migration.
   */
  readonly nullable: boolean;
};

const text = (row: Record<string, unknown>, column: string): string => String(row[column] ?? "");

export const ENCRYPTED_DOMAINS: readonly EncryptedDomain[] = [
  {
    name: "telephony_outbound_trunk_sip_password",
    table: "telephony_outbound_trunk_bindings",
    ciphertextColumn: "sip_password_ciphertext",
    ivColumn: "sip_password_iv",
    tagColumn: "sip_password_tag",
    keyVersionColumn: "sip_password_key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id"],
    aad: (row) => outboundTrunkSecretAad(text(row, "org_id"), text(row, "id")),
    // Deleted bindings deliberately retain no credential.
    nullable: true,
  },
  {
    name: "telephony_provider_account_secret",
    table: "telephony_provider_accounts",
    ciphertextColumn: "secret_ciphertext",
    ivColumn: "secret_iv",
    tagColumn: "secret_tag",
    keyVersionColumn: "encryption_key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id"],
    aad: (row) => telephonyProviderAccountSecretAad(text(row, "org_id"), text(row, "id")),
    // Tombstones deliberately retain no secret envelope.
    nullable: true,
  },
  {
    // Production readiness R3 slice 5. Without this entry a rotation would report zero rows left on the old
    // key while every second factor still sat on it, and retiring that key would destroy them all.
    name: "user_mfa_totp_secret",
    table: "user_mfa_factors",
    ciphertextColumn: "secret_ciphertext",
    ivColumn: "secret_iv",
    tagColumn: "secret_tag",
    keyVersionColumn: "secret_key_version",
    identityColumns: ["id"],
    aadColumns: ["user_id"],
    // Bound to the person, not the factor row: re-enrolling replaces the row, and binding to its id would
    // make a replayed ciphertext indistinguishable from a legitimate one.
    aad: (row) => mfaSecretAad(text(row, "user_id")),
    nullable: false,
  },
  {
    name: "phone_number_provider_secret",
    table: "phone_numbers",
    ciphertextColumn: "provider_secret_ciphertext",
    ivColumn: "provider_secret_iv",
    tagColumn: "provider_secret_tag",
    keyVersionColumn: "provider_secret_key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id"],
    aad: (row) => phoneNumberSecretAad(text(row, "org_id"), text(row, "id")),
    nullable: true,
  },
  {
    name: "phone_number_server_headers",
    table: "phone_number_server_headers",
    ciphertextColumn: "value_ciphertext",
    ivColumn: "value_iv",
    tagColumn: "value_tag",
    keyVersionColumn: "key_version",
    // Composite primary key, so identity is two columns rather than one.
    identityColumns: ["phone_number_id", "name"],
    aadColumns: ["org_id"],
    // Bound to the number rather than the header row: a rename is a delete plus an insert,
    // and binding to the name would make one indistinguishable from a replayed ciphertext.
    aad: (row) => phoneNumberServerHeaderAad(text(row, "org_id"), text(row, "phone_number_id")),
    nullable: false,
  },
  {
    name: "campaign_server_headers",
    table: "campaign_server_headers",
    ciphertextColumn: "value_ciphertext",
    ivColumn: "value_iv",
    tagColumn: "value_tag",
    keyVersionColumn: "value_key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id"],
    // Bound to the campaign, not the header row, for the same reason phone-number headers
    // are: a rename is a delete plus an insert, and binding to the name would make one
    // indistinguishable from a replayed ciphertext.
    //
    // Registered here rather than left out because a campaign server header is exactly the
    // kind of long-lived secret rotation exists for: a campaign can hold one for hours while
    // the organization rotates its master key underneath it.
    aad: (row) => campaignServerHeaderAad(text(row, "org_id"), text(row, "campaign_id")),
    nullable: false,
  },
  {
    name: "livekit_sip_binding_password",
    table: "livekit_sip_bindings",
    ciphertextColumn: "sip_password_ciphertext",
    ivColumn: "sip_password_iv",
    tagColumn: "sip_password_tag",
    keyVersionColumn: "sip_password_key_version",
    identityColumns: ["id"],
    // No tenant column: the platform binding belongs to no organization, and an AAD with a
    // conditional tenant would be two different bindings wearing one name.
    aadColumns: [],
    aad: (row) => livekitSipBindingSecretAad(text(row, "id")),
    nullable: false,
  },
  {
    name: "organization_webhook_signing_secret",
    table: "organizations",
    ciphertextColumn: "webhook_signing_secret_ciphertext",
    ivColumn: "webhook_signing_secret_iv",
    tagColumn: "webhook_signing_secret_tag",
    keyVersionColumn: "webhook_signing_secret_key_version",
    identityColumns: ["id"],
    aadColumns: [],
    aad: (row) => organizationSigningSecretAad(text(row, "id")),
    nullable: true,
  },
  {
    name: "organization_credentials",
    table: "organization_credentials",
    ciphertextColumn: "client_secret_ciphertext",
    ivColumn: "client_secret_iv",
    tagColumn: "client_secret_tag",
    keyVersionColumn: "key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id"],
    aad: (row) => credentialAad(text(row, "org_id"), text(row, "id")),
    nullable: false,
  },
  {
    name: "tool_http_headers",
    table: "tool_http_headers",
    ciphertextColumn: "value_ciphertext",
    ivColumn: "value_iv",
    tagColumn: "value_tag",
    keyVersionColumn: "key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id", "tool_id"],
    aad: (row) => toolHeaderAad(text(row, "org_id"), text(row, "tool_id"), text(row, "id")),
    nullable: false,
  },
  {
    name: "tool_draft_http_headers",
    table: "tool_draft_http_headers",
    ciphertextColumn: "value_ciphertext",
    ivColumn: "value_iv",
    tagColumn: "value_tag",
    keyVersionColumn: "key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id", "tool_id", "draft_id"],
    aad: (row) => toolDraftHeaderAad(
      text(row, "org_id"), text(row, "tool_id"), text(row, "draft_id"), text(row, "id"),
    ),
    nullable: false,
  },
  {
    name: "tool_version_http_headers",
    table: "tool_version_http_headers",
    ciphertextColumn: "value_ciphertext",
    ivColumn: "value_iv",
    tagColumn: "value_tag",
    keyVersionColumn: "key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id", "tool_id", "version_id"],
    // Re-encrypting these rows is safe, and the binding to the published version survives it.
    //
    // It was NOT safe until Phase 3A.1 Round 3D. The runtime compared the frozen snapshot's
    // `encryptedValueHash` against a hash of the LIVE ciphertext, and re-encryption changes
    // the ciphertext, IV, tag and key version -- so a published Tool version rejected its own
    // headers the moment a rotation touched them, making key rotation and published Tool
    // headers mutually exclusive.
    //
    // That comparison defended nothing this AAD does not. `toolVersionHeaderAad` names the
    // organization, the Tool, the VERSION and the header row, and AES-GCM authenticates it, so
    // a header moved from any other place fails outright -- proven scenario by scenario in
    // tests/unit/tool-version-header-binding.spec.ts. The row-against-snapshot comparison is
    // kept, because neither side of it moves during re-encryption.
    aad: (row) => toolVersionHeaderAad(
      text(row, "org_id"), text(row, "tool_id"), text(row, "version_id"), text(row, "id"),
    ),
    nullable: false,
  },
  {
    name: "assistant_secrets",
    table: "assistant_secrets",
    ciphertextColumn: "server_url_secret_ciphertext",
    ivColumn: "server_url_secret_iv",
    tagColumn: "server_url_secret_tag",
    keyVersionColumn: "key_version",
    identityColumns: ["assistant_id"],
    aadColumns: ["org_id"],
    aad: (row) => assistantSecretAad(text(row, "org_id"), text(row, "assistant_id")),
    nullable: true,
  },
  {
    name: "assistant_draft_secrets",
    table: "assistant_draft_secrets",
    ciphertextColumn: "server_url_secret_ciphertext",
    ivColumn: "server_url_secret_iv",
    tagColumn: "server_url_secret_tag",
    keyVersionColumn: "key_version",
    identityColumns: ["draft_id"],
    aadColumns: ["org_id", "assistant_id"],
    aad: (row) => assistantDraftSecretAad(
      text(row, "org_id"), text(row, "assistant_id"), text(row, "draft_id"),
    ),
    nullable: false,
  },
  {
    name: "assistant_runtime_server_headers",
    table: "assistant_runtime_server_headers",
    ciphertextColumn: "value_ciphertext",
    ivColumn: "value_iv",
    tagColumn: "value_tag",
    keyVersionColumn: "key_version",
    // Composite primary key, so identity is two columns rather than one.
    identityColumns: ["assistant_id", "name"],
    aadColumns: ["org_id"],
    // Shares the Assistant's own AAD: these headers belong to the published Assistant, not to
    // a separate resource, and assistant-version.service re-encrypts them under exactly this.
    aad: (row) => assistantSecretAad(text(row, "org_id"), text(row, "assistant_id")),
    nullable: false,
  },
  {
    name: "assistant_draft_runtime_server_headers",
    table: "assistant_draft_runtime_server_headers",
    ciphertextColumn: "value_ciphertext",
    ivColumn: "value_iv",
    tagColumn: "value_tag",
    keyVersionColumn: "key_version",
    identityColumns: ["draft_id", "name"],
    aadColumns: ["org_id", "assistant_id"],
    aad: (row) => assistantDraftSecretAad(
      text(row, "org_id"), text(row, "assistant_id"), text(row, "draft_id"),
    ),
    nullable: false,
  },
  {
    name: "tool_execution_request",
    table: "tool_executions",
    ciphertextColumn: "request_ciphertext",
    ivColumn: "request_iv",
    tagColumn: "request_tag",
    keyVersionColumn: "request_key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id", "call_id"],
    aad: (row) => toolExecutionRequestAad(text(row, "org_id"), text(row, "call_id"), text(row, "id")),
    // Purged at every terminal state, so most rows hold no request at all.
    nullable: true,
  },
  {
    // SMS phase 3A: a toll-free verification's business registration number and notification e-mail.
    name: "us_toll_free_verification_sensitive",
    table: "us_toll_free_verifications",
    ciphertextColumn: "sensitive_ciphertext",
    ivColumn: "sensitive_iv",
    tagColumn: "sensitive_tag",
    keyVersionColumn: "sensitive_key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id"],
    aad: (row) => usTollFreeSensitiveAad(text(row, "org_id"), text(row, "id")),
    // A verification discovered from the provider holds none.
    nullable: true,
  },
  {
    // SMS phase 3B: a brand drafted in Acalys -- tax id, contact names, e-mail, phones and address.
    name: "us_a2p_brand_sensitive",
    table: "us_a2p_brands",
    ciphertextColumn: "sensitive_ciphertext",
    ivColumn: "sensitive_iv",
    tagColumn: "sensitive_tag",
    keyVersionColumn: "sensitive_key_version",
    identityColumns: ["id"],
    aadColumns: ["org_id"],
    aad: (row) => usBrandSensitiveAad(text(row, "org_id"), text(row, "id")),
    // A brand discovered from the provider holds none.
    nullable: true,
  },
];

export function encryptedDomain(name: string): EncryptedDomain {
  const domain = ENCRYPTED_DOMAINS.find((candidate) => candidate.name === name);
  if (!domain) throw new Error(`Unknown encrypted domain: ${name}`);
  return domain;
}
