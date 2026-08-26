import { describe, expect, it } from "vitest";
import {
  isSecretBearingKey,
  isSensitiveHeaderName,
  sanitizeStoredEntry,
  stripSecretBearing,
} from "@/features/settings/secret-safe-storage";

/**
 * The invariant: no secret-bearing production configuration may use browser storage as
 * authoritative or persistent state.
 *
 * These cover the policy itself. The storage boundary that applies it, and the real-browser
 * proof that residue never reaches the page, are tested separately.
 */

describe("secret-bearing key policy", () => {
  it.each([
    "clientSecret",
    "client_secret",
    "CLIENT-SECRET",
    "signingSecret",
    "webhookSigningSecret",
    "token",
    "accessToken",
    "refreshToken",
    "bearerToken",
    "apiKey",
    "xApiKey",
    "privateKey",
    "password",
    "passphrase",
    "authorization",
    "credentials",
  ])("treats %s as secret material", (key) => {
    expect(isSecretBearingKey(key)).toBe(true);
  });

  it.each([
    // Contains a secret-looking word but holds none. Deleting these would quietly destroy
    // legitimate configuration while claiming to fix a security problem.
    "tokenUrl",
    "credentialId",
    "hasClientSecret",
    "secretRotatedAt",
    "name",
    "timeout",
    "serverUrl",
  ])("leaves %s alone", (key) => {
    expect(isSecretBearingKey(key)).toBe(false);
  });
});

describe("stripping secret material", () => {
  it("removes it at any depth, not just the top level", () => {
    // A guard that only inspects the top level regresses the moment someone nests. The
    // nesting changes nothing about a plaintext secret sitting in browser storage.
    const { value, removed } = stripSecretBearing({
      org: { name: "Acme", credentialId: "cred_1" },
      auth: { credentials: { token: "super-secret" } },
      deep: [{ inner: { clientSecret: "also-secret", keep: 1 } }],
    });

    expect(JSON.stringify(value)).not.toContain("super-secret");
    expect(JSON.stringify(value)).not.toContain("also-secret");
    expect(removed).toContain("auth.credentials");
    expect(removed).toContain("deep[0].inner.clientSecret");
    // Everything else survives intact.
    expect(value).toMatchObject({ org: { name: "Acme", credentialId: "cred_1" } });
    expect(JSON.stringify(value)).toContain('"keep":1');
  });

  it("reports paths, never the values it removed", () => {
    const { removed } = stripSecretBearing({ a: { clientSecret: "leak-me" } });
    expect(removed).toEqual(["a.clientSecret"]);
    expect(removed.join(" ")).not.toContain("leak-me");
  });
});

describe("header records", () => {
  it.each(["Authorization", "authorization", "Proxy-Authorization", "Cookie", "X-Api-Key", "x-auth-token", "X-Custom-Secret"])(
    "treats %s as carrying credential material in its value",
    (headerName) => {
      expect(isSensitiveHeaderName(headerName)).toBe(true);
    },
  );

  it.each(["Content-Type", "Accept", "X-Request-Id", "User-Agent", ""])("leaves %s alone", (headerName) => {
    expect(isSensitiveHeaderName(headerName)).toBe(false);
  });

  it("blanks the value of a sensitive header without dropping the header", () => {
    // The sensitivity lives in the NAME the user typed into a value, so a policy that only
    // inspects property names sees `key` and `value` and lets the bearer token straight
    // through to storage. The header itself is legitimate configuration; only what it
    // carries is secret, so the record survives with an empty value.
    const { value, removed } = stripSecretBearing({
      org: {
        headers: [
          { id: "h1", key: "Authorization", value: "Bearer super-secret-token" },
          { id: "h2", key: "Content-Type", value: "application/json" },
        ],
      },
    });

    expect(JSON.stringify(value)).not.toContain("super-secret-token");
    expect(removed).toContain("org.headers[0].value");
    expect(value).toMatchObject({
      org: {
        headers: [
          { id: "h1", key: "Authorization", value: "" },
          { id: "h2", key: "Content-Type", value: "application/json" },
        ],
      },
    });
  });

  it("catches a sensitive header however the record names its fields", () => {
    const { value } = stripSecretBearing([
      { name: "Cookie", value: "session=leak-me" },
      { header: "X-Api-Key", value: "key-leak-me" },
    ]);
    expect(JSON.stringify(value)).not.toContain("leak-me");
  });
});

describe("deciding what to do with a stored entry", () => {
  it("keeps an entry that holds no secret, byte for byte", () => {
    // The previous helper treated "no credentials property" as "delete the entry", so a user
    // who never created a credential lost every unrelated preference they had.
    const raw = JSON.stringify({ org: { name: "Acme", timeout: 20 }, hideChannelPrompt: true });
    expect(sanitizeStoredEntry(raw)).toEqual({ kind: "keep" });
  });

  it("rewrites an entry that mixes preferences with secret material", () => {
    const raw = JSON.stringify({
      org: { name: "Acme", timeout: 20 },
      credentials: [{ id: "c1", clientSecret: "plaintext" }],
    });
    const action = sanitizeStoredEntry(raw);
    expect(action.kind).toBe("rewrite");
    if (action.kind !== "rewrite") throw new Error("expected a rewrite");
    expect(action.raw).not.toContain("plaintext");
    // Only the credential material disappears.
    expect(JSON.parse(action.raw)).toEqual({ org: { name: "Acme", timeout: 20 } });
  });

  it("removes the entry only once sanitizing has emptied it", () => {
    const raw = JSON.stringify({ credentials: [{ clientSecret: "plaintext" }] });
    expect(sanitizeStoredEntry(raw)).toEqual({ kind: "remove" });
  });

  it("removes an entry it cannot parse, since it cannot be inspected", () => {
    expect(sanitizeStoredEntry("{not json")).toEqual({ kind: "remove" });
  });
});
