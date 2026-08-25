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

/** The reserved provider identity for generic customer-server authentication. */
export const CUSTOM_HTTP_PROVIDER = "custom-http";

export const CREDENTIAL_FAMILIES = ["server_auth", "provider"] as const;
export type CredentialFamily = (typeof CREDENTIAL_FAMILIES)[number];

/**
 * Authentication kinds.
 *
 * These are exactly the three the Server Configuration dialog exposes -- OAuth 2.0, HMAC and
 * Bearer Token. Nothing speculative is listed: a kind that no product surface can create is
 * a validation branch that can never be exercised.
 */
export const CREDENTIAL_KINDS = ["oauth2", "hmac", "bearer"] as const;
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
 * The provider family is intentionally empty: Acalys has not yet designed the provider
 * credential surface, so there is no product decision about which authentication schemes each
 * provider requires or what configuration accompanies them. Declaring kinds now would commit
 * the domain to guesses that the provider adapters have not yet had to satisfy.
 *
 * The database can already store the family, so the model is ready. Returning an empty list
 * is what actually prevents one being created, rather than a comment asking people not to.
 */
const KINDS_BY_FAMILY: Record<CredentialFamily, readonly CredentialKind[]> = {
  server_auth: ["oauth2", "hmac", "bearer"],
  provider: [],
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
 * The capabilities a credential actually has.
 *
 * A server_auth credential can authenticate any outbound HTTP request Acalys makes on the
 * organization's behalf, which is what the Runtime Server and Tool surfaces need, and that
 * holds for all three kinds -- the scheme differs, the reach does not.
 *
 * Provider capabilities return empty for the same reason `KINDS_BY_FAMILY.provider` is empty:
 * the provider credential surface is not designed yet, and granting a capability now would
 * let a credential nothing can create authorize something nothing can use. The entries exist
 * in `CREDENTIAL_CAPABILITIES` so the model/voice/transcriber slices extend this derivation
 * rather than reshaping every caller.
 */
export function capabilitiesFor(identity: CredentialIdentity): readonly CredentialCapability[] {
  if (identity.family === "server_auth") return ["runtime_server_auth", "tool_auth"];
  return [];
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
 * This is the query side of `capabilitiesFor`, used to filter a picker without decrypting
 * anything: family and kind are plain indexed columns, so eligibility is answerable in SQL.
 * Deriving both directions from one policy is what stops the filter and the check disagreeing.
 */
export function familiesWithCapability(capability: CredentialCapability): readonly CredentialFamily[] {
  return CREDENTIAL_FAMILIES.filter((family) =>
    capabilitiesFor({ family, providerKey: CUSTOM_HTTP_PROVIDER, kind: "bearer" }).includes(capability)
    // `providerKey`/`kind` are irrelevant to today's derivation, but passing a concrete
    // identity keeps this honest if the derivation ever starts depending on them.
    || capabilitiesFor({ family, providerKey: CUSTOM_HTTP_PROVIDER, kind: "oauth2" }).includes(capability),
  );
}
