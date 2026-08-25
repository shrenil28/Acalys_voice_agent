/**
 * API key dialog input.
 *
 * The server-owned resource lives in `@/lib/api/api-keys` (`OrganizationApiKey`). What
 * remains here is only what the create dialog collects before anything is sent.
 *
 * There is deliberately NO client `ApiKey` type carrying a `token`. The server discloses a
 * key's secret exactly once, in the creation response, and stores only its `prefix`. A type
 * with a persistent `token` describes something the server cannot provide, and the previous
 * one led to keys being minted with `crypto.randomUUID()` and persisted to `localStorage` --
 * credential-shaped strings that authenticated nothing.
 */

/** How the dashboard groups keys: "private" is server-side, "public" is browser-facing. */
export type ApiKeyScope = "private" | "public";

export type ApiKeyDraft = {
  scope: ApiKeyScope;
  name: string;
  /** Empty means every origin is allowed. */
  allowedOrigins: string[];
  /** Assistant ids; empty means every assistant is allowed. */
  allowedAssistants: string[];
  /** Public keys only -- private keys ignore it. */
  transientAssistants: boolean;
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
