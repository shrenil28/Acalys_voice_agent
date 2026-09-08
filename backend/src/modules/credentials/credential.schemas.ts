import { z } from "zod";
import { isPublicHttpsUrl } from "../../common/security/outbound-http.js";
import { providerEntry } from "../provider-catalog/provider-registry.js";
import { CREDENTIAL_KINDS } from "./credential-policy.js";

export const isSafeOAuthTokenUrl = isPublicHttpsUrl;

/**
 * Creating a Server Configuration credential.
 *
 * A discriminated union on `kind` rather than one loose object with optional fields: the
 * Server Configuration dialog collects genuinely different inputs per authentication type,
 * and a single shape would accept an OAuth2 token URL alongside an HMAC signing secret and
 * leave the service to decide which half to believe.
 *
 * Only the fields the dialog actually collects are accepted. Nothing common to OAuth or HMAC
 * implementations generally is added speculatively -- an unobserved field would be inventing
 * product surface.
 *
 * `kind` is deliberately absent from the family/provider decision: every credential this API
 * creates is a server_auth credential for the reserved `custom-http` provider. The provider
 * family has no create path because its dialog has not been specified.
 */
const CredentialNameSchema = z.string().trim().min(1).max(120);

/** Bounded so a secret cannot be used as an unbounded write channel. */
const SecretSchema = z.string().min(1).max(8_192);

const OAuth2CredentialSchema = z.object({
  kind: z.literal("oauth2"),
  name: CredentialNameSchema,
  tokenUrl: z.string().trim().min(1).max(2048).refine(isSafeOAuthTokenUrl, {
    message: "tokenUrl must be a public HTTPS URL without embedded credentials or a fragment.",
  }),
  clientId: z.string().trim().min(1).max(512),
  clientSecret: SecretSchema,
  scope: z.string().trim().max(4000).default(""),
  encryptionEnabled: z.boolean().default(false),
}).strict();

const HmacCredentialSchema = z.object({
  kind: z.literal("hmac"),
  name: CredentialNameSchema,
  /** The dialog labels this "Signing Secret". */
  signingSecret: SecretSchema,
  encryptionEnabled: z.boolean().default(false),
}).strict();

const BearerCredentialSchema = z.object({
  kind: z.literal("bearer"),
  name: CredentialNameSchema,
  /** The dialog labels this "Token". */
  token: SecretSchema,
  encryptionEnabled: z.boolean().default(false),
}).strict();

/**
 * Creating a provider credential.
 *
 * `kind: "api_key"` is the discriminator AND the family decision: no server-auth credential may
 * be an api_key and no provider credential may be anything else, so the request shape cannot
 * express a credential whose family is ambiguous. The database enforces the same disjointness
 * in `organization_credentials_family_kind_chk`, which is what makes it a guarantee rather than
 * a convention.
 *
 * `providerKey` is checked against the registry here so an unsupported provider is a 422 naming
 * the field, rather than a database trigger surfacing as a generic constraint violation. The
 * trigger still exists and still fires -- this is the readable half of a rule enforced twice.
 */
const ProviderApiKeyCredentialSchema = z.object({
  kind: z.literal("api_key"),
  name: CredentialNameSchema,
  providerKey: z.string().trim().min(1).max(80).refine(
    (value) => providerEntry(value)?.credential.supported === true,
    { message: "providerKey must name a provider that accepts organization credentials." },
  ),
  apiKey: SecretSchema,
  /**
   * Non-secret provider configuration (a region, an account id).
   *
   * Validated against the registry's declared non-secret fields for the named provider, so it
   * cannot become an unbounded key/value store attached to every credential. Every provider
   * enabled today declares none, which means the only currently valid value is an empty object
   * -- and an attempt to smuggle a field in is rejected rather than stored and ignored.
   */
  providerConfig: z.record(z.string(), z.string().max(512)).default({}),
  /**
   * Whether this becomes the credential used when nothing names one explicitly.
   *
   * Requested rather than assumed. Silently making the first credential for a provider the
   * default would mean the account a Call bills depends on creation order.
   */
  isDefault: z.boolean().default(false),
}).strict().superRefine((value, ctx) => {
  const entry = providerEntry(value.providerKey);
  if (!entry || !entry.credential.supported) return;
  const allowed = new Set(entry.credential.fields.filter((field) => !field.secret).map((field) => field.name));
  for (const key of Object.keys(value.providerConfig)) {
    if (!allowed.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["providerConfig", key],
        message: `${entry.displayName} declares no configuration field named "${key}".`,
      });
    }
  }
  const missing = entry.credential.fields
    .filter((field) => !field.secret && field.required && !(field.name in value.providerConfig))
    .map((field) => field.name);
  for (const name of missing) {
    ctx.addIssue({ code: "custom", path: ["providerConfig", name], message: `${entry.displayName} requires ${name}.` });
  }
  const secretField = entry.credential.fields.find((field) => field.secret);
  if (secretField && value.apiKey.length > secretField.maxLength) {
    ctx.addIssue({ code: "custom", path: ["apiKey"], message: `apiKey must be at most ${secretField.maxLength} characters.` });
  }
});

/**
 * A request without `kind` is treated as OAuth2.
 *
 * That was the only shape this endpoint ever accepted, so absence unambiguously means
 * OAuth2. Defaulting keeps every existing caller and the published contract working while
 * the stored model becomes explicit; a required discriminator would have turned a
 * compatible extension into a breaking change for no security gain.
 */
export const CreateCredentialSchema = z.preprocess(
  (value) => (
    typeof value === "object" && value !== null && !Array.isArray(value) && !("kind" in value)
      ? { ...value, kind: "oauth2" }
      : value
  ),
  z.discriminatedUnion("kind", [
    OAuth2CredentialSchema,
    HmacCredentialSchema,
    BearerCredentialSchema,
    ProviderApiKeyCredentialSchema,
  ]),
);

export type CreateCredentialInput = z.infer<typeof CreateCredentialSchema>;

/**
 * Rotation replaces only the secret material.
 *
 * Name, kind and the OAuth2 endpoint configuration are metadata changes, not rotation;
 * mixing them in would make "rotate" ambiguous about what it just replaced.
 */
export const RotateCredentialSchema = z.object({
  secret: SecretSchema,
}).strict();

export type RotateCredentialInput = z.infer<typeof RotateCredentialSchema>;

/** Exposed for the contract tests, so the API and the policy cannot drift apart. */
export const SUPPORTED_CREDENTIAL_KINDS = CREDENTIAL_KINDS;
