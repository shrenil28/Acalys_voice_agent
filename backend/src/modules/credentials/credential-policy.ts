/**
 * What a credential is, and what it may be used for.
 *
 * Capabilities are DERIVED here from (family, provider, kind). They are never accepted from a
 * caller: a request that could declare its own capabilities would be declaring its own
 * authorization, and "this credential may be used for anything" would be one field away.
 *
 * The two families answer different questions and must not be conflated:
 *
 *   server_auth   authenticates Acalys TO THE CUSTOMER'S server.
 *                 The customer chose the scheme, so the credential is generic HTTP auth and
 *                 its provider is the reserved synthetic key `custom-http`.
 *
 *   provider      authenticates Acalys TO A THIRD PARTY (OpenAI, ElevenLabs, Deepgram ...).
 *                 The provider dictates the scheme, and the credential is only ever valid for
 *                 that provider.
 *
 * An ElevenLabs key and a customer's webhook signing secret are both "an organization
 * credential with a secret", which is exactly why the database and this policy keep them
 * apart. Only the server_auth family can authenticate an arbitrary outbound Runtime Server or
 * Tool request; a provider key cannot, and must never be offered for one.
 */

import { credentialBearingProviders, providerEntry, type ProviderKind } from "../provider-catalog/provider-registry.js";

/** The reserved provider identity for generic customer-server authentication. */
export const CUSTOM_HTTP_PROVIDER = "custom-http";

export const CREDENTIAL_FAMILIES = ["server_auth", "provider"] as const;
export type CredentialFamily = (typeof CREDENTIAL_FAMILIES)[number];

/**
 * Authentication kinds.
 *
 * The first three are exactly what the Server Configuration dialog exposes -- OAuth 2.0, HMAC
 * and Bearer Token. `api_key` is the shape every credential-bearing provider in the registry
 * uses: one opaque key, no token endpoint, no client id, no scope.
 *
 * `api_key` is a distinct kind rather than `bearer` reused, even though several providers do
 * send it as `Authorization: Bearer`. Collapsing them would make "is this a provider key or a
 * customer-server credential?" answerable only by reading `family`, and one mistaken read
 * would let a provider key authenticate an outbound request to a customer's server. The
 * database enforces the same disjointness in `organization_credentials_family_kind_chk`.
 *
 * Nothing speculative is listed: a kind that no product surface can create is a validation
 * branch that can never be exercised.
 */
export const CREDENTIAL_KINDS = ["oauth2", "hmac", "bearer", "api_key"] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

/**
 * What a credential may authenticate.
 *
 * Deliberately narrow. `runtime_server_auth` and `tool_auth` are separate even though both
 * are satisfied by the same family today, because they are different authorization questions
 * and collapsing them would make it impossible to grant one without the other later.
 */
export const CREDENTIAL_CAPABILITIES = [
  "runtime_server_auth",
  "tool_auth",
  "provider_model",
  "provider_voice",
  "provider_transcriber",
] as const;
export type CredentialCapability = (typeof CREDENTIAL_CAPABILITIES)[number];

export function isCredentialFamily(value: string): value is CredentialFamily {
  return (CREDENTIAL_FAMILIES as readonly string[]).includes(value);
}

export function isCredentialKind(value: string): value is CredentialKind {
  return (CREDENTIAL_KINDS as readonly string[]).includes(value);
}

/**
 * Which kinds each family may use.
 *
 * `server_auth` collects what the Server Configuration dialog collects. `provider` is exactly
 * one kind, because every provider the registry enables authenticates with a single opaque
 * key; a provider needing a key pair, a region or a signed request (Bedrock, S3, Azure OpenAI)
 * is recorded in the registry as unsupported with that reason, rather than being forced into
 * a shape that does not fit it.
 */
const KINDS_BY_FAMILY: Record<CredentialFamily, readonly CredentialKind[]> = {
  server_auth: ["oauth2", "hmac", "bearer"],
  provider: ["api_key"],
};

export function kindsForFamily(family: CredentialFamily): readonly CredentialKind[] {
  return KINDS_BY_FAMILY[family];
}

export function isSupportedCombination(family: CredentialFamily, kind: CredentialKind): boolean {
  return KINDS_BY_FAMILY[family].includes(kind);
}

export type CredentialIdentity = {
  readonly family: CredentialFamily;
  readonly providerKey: string;
  readonly kind: CredentialKind;
};

/**
 * The provider categories that map onto a credential capability.
 *
 * `phone` is deliberately absent: carrier credentials live in the Phone Number registration
 * domain, and giving them a capability here would advertise a second home for the same secret.
 * `cloud` and `observability` are absent because no domain consumes them yet -- a capability
 * nothing can use is an authorization nobody audits.
 */
const CAPABILITY_BY_PROVIDER_KIND: Partial<Record<ProviderKind, CredentialCapability>> = {
  model: "provider_model",
  voice: "provider_voice",
  transcriber: "provider_transcriber",
};

/**
 * The capabilities a credential actually has.
 *
 * A server_auth credential can authenticate any outbound HTTP request Acalys makes on the
 * organization's behalf, which is what the Runtime Server and Tool surfaces need, and that
 * holds for all three kinds -- the scheme differs, the reach does not.
 *
 * A provider credential's capabilities come from the REGISTRY, not from a second list here:
 * one Deepgram key serves both transcription and speech, so it carries `provider_transcriber`
 * and `provider_voice` together, and one OpenAI key carries `provider_model` and
 * `provider_voice`. Deriving that from the same declaration the catalogue projects is what
 * stops the credential policy and the provider catalogue disagreeing about what a provider is.
 *
 * A provider that does not accept a credential yields none. That matters: a row inserted by
 * direct SQL naming a catalogued-but-unsupported provider is listed, and grants nothing.
 */
export function capabilitiesFor(identity: CredentialIdentity): readonly CredentialCapability[] {
  if (identity.family === "server_auth") return ["runtime_server_auth", "tool_auth"];

  const entry = providerEntry(identity.providerKey);
  if (!entry || !entry.credential.supported) return [];
  const capabilities = new Set<CredentialCapability>();
  for (const { kind } of entry.kinds) {
    const capability = CAPABILITY_BY_PROVIDER_KIND[kind];
    if (capability) capabilities.add(capability);
  }
  // Ordered by the canonical capability list rather than by provider-kind declaration order,
  // so two providers serving the same categories always serialize identically.
  return CREDENTIAL_CAPABILITIES.filter((capability) => capabilities.has(capability));
}

export function hasCapability(
  identity: CredentialIdentity,
  capability: CredentialCapability,
): boolean {
  return capabilitiesFor(identity).includes(capability);
}

/**
 * The families that can satisfy a capability.
 *
 * The first half of the query side of `capabilitiesFor`, used to filter a picker without
 * decrypting anything: family is a plain indexed column. Deriving both directions from one
 * policy is what stops the filter and the check disagreeing.
 *
 * For a provider capability this is necessary but NOT sufficient -- every provider credential
 * is in the `provider` family, including ones that grant a different capability entirely. Pair
 * it with `providersWithCapability` to narrow to the right providers.
 */
export function familiesWithCapability(capability: CredentialCapability): readonly CredentialFamily[] {
  return CREDENTIAL_FAMILIES.filter((family) =>
    // A representative identity per family. `server_auth` ignores the provider; `provider`
    // ignores the kind, but a real provider key is passed so this stays honest if that
    // changes.
    family === "server_auth"
      ? capabilitiesFor({ family, providerKey: CUSTOM_HTTP_PROVIDER, kind: "oauth2" }).includes(capability)
      : providersWithCapability(capability).length > 0,
  );
}

/**
 * The provider keys whose credentials carry a capability.
 *
 * Empty for `runtime_server_auth` and `tool_auth`, which no provider credential may ever
 * satisfy -- that is the whole point of the family split. A caller filtering on those must use
 * the family alone.
 */
export function providersWithCapability(capability: CredentialCapability): readonly string[] {
  return credentialBearingProviders()
    .filter((entry) => capabilitiesFor({
      family: "provider",
      providerKey: entry.providerKey,
      kind: "api_key",
    }).includes(capability))
    .map((entry) => entry.providerKey);
}
