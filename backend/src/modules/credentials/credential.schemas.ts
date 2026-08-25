import { z } from "zod";
import { isPublicHttpsUrl } from "../../common/security/outbound-http.js";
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
