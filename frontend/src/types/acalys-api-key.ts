/**
 * API keys — the tokens that reach the Acalys API.
 *
 * Two scopes with different rules: private keys are server-side, public keys
 * are handed to browsers and so also carry the transient-assistant switch.
 * This legacy client model is temporary until the existing server-owned API-key
 * resource is wired into the dashboard. Production keys are server-generated and
 * disclosed only once; they must never be persisted in browser storage.
 */

export type ApiKeyScope = "private" | "public";

export type ApiKeyDraft = {
  scope: ApiKeyScope;
  name: string;
  /** Empty means every origin is allowed. */
  allowedOrigins: string[];
  /** Assistant ids; empty means every assistant is allowed. */
  allowedAssistants: string[];
  /** Public keys only — private keys ignore it. */
  transientAssistants: boolean;
};

export type ApiKey = ApiKeyDraft & {
  id: string;
  token: string;
  createdAt: string;
  /** Seeded keys are the account's originals and show the generic card title. */
  seeded?: boolean;
};

export function emptyApiKeyDraft(scope: ApiKeyScope): ApiKeyDraft {
  return {
    scope,
    name: "",
    allowedOrigins: [],
    allowedAssistants: [],
    transientAssistants: true,
  };
}

/** The card title: a named key uses its name, the seeded pair uses the scope. */
export function apiKeyTitle(key: ApiKey): string {
  if (key.name.trim() !== "") return key.name;
  return key.scope === "private" ? "Private Key" : "Public Key";
}
