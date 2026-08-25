import { api } from "@/lib/api/client";

// Paths are relative to the same-origin gateway, which prepends /dashboard/v1.
// Including that prefix produces a doubled path and a runtime 404.

/** Authentication schemes a Server Configuration credential can use. */
export type CredentialKind = "oauth2" | "hmac" | "bearer";

/** What a credential is allowed to authenticate. Derived by the server, never claimed. */
export type CredentialCapability =
  | "runtime_server_auth"
  | "tool_auth"
  | "provider_model"
  | "provider_voice"
  | "provider_transcriber";

/**
 * An organization credential as the server returns it.
 *
 * There is deliberately no secret field of any kind. The server encrypts secret material at
 * rest and never echoes it; a reader learns only that a secret exists (`hasClientSecret`) and
 * when it was last replaced. Adding a secret to this type would be the first step back
 * towards keeping one in the browser.
 *
 * `tokenUrl`, `clientId` and `scope` are OAuth2-only configuration and are null for the HMAC
 * and Bearer kinds, which carry no endpoint configuration at all.
 */
export type OrganizationCredential = {
  id: string;
  name: string;
  family: "server_auth" | "provider";
  providerKey: string;
  kind: CredentialKind;
  capabilities: CredentialCapability[];
  encryptionEnabled: boolean;
  tokenUrl: string | null;
  clientId: string | null;
  scope: string | null;
  hasClientSecret: true;
  secretRotatedAt: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * Creating a credential.
 *
 * A discriminated union, matching the server: each authentication type collects genuinely
 * different inputs, and one loose shape would let a caller send an OAuth2 token URL beside an
 * HMAC signing secret and leave the server to guess which half was meant.
 */
export type CreateCredentialInput =
  | {
      kind: "oauth2";
      name: string;
      tokenUrl: string;
      clientId: string;
      clientSecret: string;
      scope: string;
      encryptionEnabled: boolean;
    }
  | { kind: "hmac"; name: string; signingSecret: string; encryptionEnabled: boolean }
  | { kind: "bearer"; name: string; token: string; encryptionEnabled: boolean };

/**
 * List credentials, optionally only those able to satisfy a capability.
 *
 * The server does the filtering. Fetching everything and narrowing in the browser would make
 * the visible list advisory while the real decision happened elsewhere, which is how a picker
 * ends up offering something the save then rejects.
 */
export async function listCredentials(
  options: { capability?: CredentialCapability; signal?: AbortSignal } = {},
): Promise<OrganizationCredential[]> {
  const query = options.capability ? `?capability=${encodeURIComponent(options.capability)}` : "";
  return api.get<OrganizationCredential[]>(
    `/credentials${query}`,
    options.signal ? { signal: options.signal } : {},
  );
}

export async function createCredential(input: CreateCredentialInput): Promise<OrganizationCredential> {
  return api.post<OrganizationCredential>("/credentials", input);
}

/** Replace a credential's secret. Only the secret changes; name and configuration do not. */
export async function rotateCredential(id: string, secret: string): Promise<OrganizationCredential> {
  return api.post<OrganizationCredential>(`/credentials/${encodeURIComponent(id)}/rotate`, { secret });
}

export async function deleteCredential(id: string): Promise<void> {
  await api.delete<void>(`/credentials/${encodeURIComponent(id)}`);
}
