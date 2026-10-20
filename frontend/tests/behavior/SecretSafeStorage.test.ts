import { describe, expect, it } from "vitest";
import {
  isSecretBearingKey,
  persisted,
  persistedArray,
  persistedObject,
  persistedUnion,
  excluded,
  pickPersistable,
  sanitizeForStorage,
  isSensitiveHeaderName,
  sanitizeStoredEntry,
  stripSecretBearing,
} from "@/lib/secret-safe-storage";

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

  it("still sanitizes sibling fields of a sensitive header record", () => {
    // Blanking `value` and returning early would spread the rest through untouched, so a
    // sibling holding secret material would survive precisely BECAUSE it sat next to a
    // recognised header. The header case is one field, not a short circuit for the record.
    const { value, removed } = stripSecretBearing({
      headers: [
        {
          id: "h1",
          key: "Authorization",
          value: "Bearer header-leak",
          clientSecret: "sibling-leak",
          nested: { token: "deep-leak" },
        },
      ],
    });

    const serialized = JSON.stringify(value);
    expect(serialized).not.toContain("header-leak");
    expect(serialized).not.toContain("sibling-leak");
    expect(serialized).not.toContain("deep-leak");
    expect(removed).toEqual(
      expect.arrayContaining([
        "headers[0].value",
        "headers[0].clientSecret",
        "headers[0].nested.token",
      ]),
    );
    // The header itself survives; only what it carried is gone.
    expect(value).toMatchObject({ headers: [{ id: "h1", key: "Authorization", value: "" }] });
  });

  it("catches a sensitive header however the record names its fields", () => {
    const { value } = stripSecretBearing([
      { name: "Cookie", value: "session=leak-me" },
      { header: "X-Api-Key", value: "key-leak-me" },
    ]);
    expect(JSON.stringify(value)).not.toContain("leak-me");
  });
});

describe("notifier delivery headers", () => {
  it("blanks an Authorization header value in a notifier record", () => {
    // The notifier store persists user-supplied header names and values, so it had the exact
    // defect the settings store did -- in a store the settings boundary does not reach.
    const { value, removed } = stripSecretBearing([
      {
        id: "n1",
        kind: "webhook",
        value: "https://hooks.example.com/notify",
        headers: [
          { id: "h1", key: "Authorization", value: "Bearer notifier-token-leak" },
          { id: "h2", key: "X-Trace-Id", value: "abc-123" },
        ],
      },
    ]);

    const serialized = JSON.stringify(value);
    expect(serialized).not.toContain("notifier-token-leak");
    expect(removed).toContain("[0].headers[0].value");
    // The notifier's own destination is not a secret and must survive.
    expect(serialized).toContain("https://hooks.example.com/notify");
    expect(serialized).toContain("abc-123");
  });
});

describe("Assistant configuration", () => {
  it("strips an Assistant's server URL secret", () => {
    // `advanced.serverUrlSecret` is credential material by name. Nothing populates it today
    // -- the editor sends secrets through a write-only endpoint -- but the field is persisted
    // with the Assistant, so the store was one UI wiring away from leaking it silently.
    const { value, removed } = stripSecretBearing([
      {
        id: "asst_1",
        name: "Riley",
        advanced: { serverUrl: "https://runtime.example.com/hooks", serverUrlSecret: "assistant-secret-leak" },
      },
    ]);

    const serialized = JSON.stringify(value);
    expect(serialized).not.toContain("assistant-secret-leak");
    expect(removed).toContain("[0].advanced.serverUrlSecret");
    // The destination is configuration, not a secret, and must survive.
    expect(serialized).toContain("https://runtime.example.com/hooks");
    expect(value).toMatchObject([{ id: "asst_1", name: "Riley" }]);
  });
});

describe("false positives the header rule must not cause", () => {
  it("blanks the value when ANY name field is sensitive, not just the first one present", () => {
    // Taking the first string field meant a benign `key` shadowed a sensitive `header`, and
    // the token was persisted -- the guard failing open because of field ordering.
    const conflicting = stripSecretBearing([
      { id: "h1", key: "Content-Type", header: "Authorization", value: "Bearer ordering-leak" },
    ]);
    expect(JSON.stringify(conflicting.value)).not.toContain("ordering-leak");
    expect(conflicting.removed).toContain("[0].value");

    // And the reverse ordering.
    const reversed = stripSecretBearing([
      { id: "h2", header: "Content-Type", key: "X-Api-Key", value: "reverse-leak" },
    ]);
    expect(JSON.stringify(reversed.value)).not.toContain("reverse-leak");
  });

  it("does not blank a notifier's destination just because the user named it 'auth'", () => {
    // Name-matching alone would treat { name: "auth", value: "https://..." } as a sensitive
    // header and blank the destination, silently breaking delivery in the name of security.
    // A header record carries nothing but its identity, name and value; this one carries a
    // kind and a header list, so it is a domain object.
    const { value, removed } = stripSecretBearing([
      { id: "n1", name: "auth", kind: "webhook", value: "https://hooks.example.com/auth", headers: [] },
    ]);
    expect(JSON.stringify(value)).toContain("https://hooks.example.com/auth");
    expect(removed).toEqual([]);
  });

  it.each(["__proto__", "constructor", "prototype"])(
    "cannot be defeated by adding %s to a header record",
    (pollutingKey) => {
      // The two guards used to disable each other: a polluting key made the record fail the
      // header shape check BEFORE it was dropped, so the `name` spelling stopped counting and
      // the token was preserved. Adding one was a way to defeat the header rule on purpose.
      const raw = `[{"id":"h1","name":"Authorization","value":"Bearer shape-bypass-leak","${pollutingKey}":{"x":1}}]`;
      const { value } = stripSecretBearing(JSON.parse(raw));
      expect(JSON.stringify(value)).not.toContain("shape-bypass-leak");
    },
  );

  it("still blanks a bare header record that uses the name spelling", () => {
    const { value } = stripSecretBearing([{ id: "h1", name: "Authorization", value: "Bearer x" }]);
    expect(JSON.stringify(value)).not.toContain("Bearer x");
  });
});

describe("policy semantics that must hold for the boundary to be trustworthy", () => {
  it.each(["Authorization", "authorization", "AUTHORIZATION", "  Authorization  ", "auth-orization"])(
    "matches the header name %j regardless of case, spacing or punctuation",
    (headerName) => {
      expect(isSensitiveHeaderName(headerName)).toBe(true);
    },
  );

  it("judges a field by its NAME, not by what its value happens to say", () => {
    // A value that reads like security terminology is not a secret. Erasing configuration
    // because it mentions "authorization" would destroy real data while proving nothing.
    const { value, removed } = stripSecretBearing({
      purpose: "authorization",
      description: "rotates the api key nightly",
      label: "password reset flow",
    });
    expect(removed).toEqual([]);
    expect(value).toMatchObject({
      purpose: "authorization",
      description: "rotates the api key nightly",
      label: "password reset flow",
    });
  });

  it("rewrites stored data that contains a polluting key, rather than leaving it in place", () => {
    // The guard rebuilt a clean object but reported nothing removed, so `sanitizeStoredEntry`
    // answered "keep" and every read path went on parsing the ORIGINAL string -- the
    // polluting key surviving everything the guard exists to stop. Asserted through the
    // storage action, not just the rebuild, because that is where the decision is made.
    // A literal string, because `{ __proto__: ... }` in an object literal SETS the prototype
    // rather than creating an own property, so JSON.stringify would emit nothing at all.
    const raw = '{"__proto__":{"polluted":"yes"},"org":{"name":"Acme"}}';
    const action = sanitizeStoredEntry(raw);
    expect(action.kind).toBe("rewrite");
    if (action.kind !== "rewrite") throw new Error("expected a rewrite");
    expect(action.raw).not.toContain("polluted");
    expect(JSON.parse(action.raw)).toEqual({ org: { name: "Acme" } });
  });

  it("reports a polluting key as dropped but not as a removed secret", () => {
    // Honest diagnostics: it was dropped because it is unsafe to copy, not because it held
    // credential material. Conflating the two would make the secret paths meaningless.
    const { removed, droppedUnsafeKeys } = stripSecretBearing(
      JSON.parse('{"__proto__":{"x":1},"a":{"clientSecret":"s"}}'),
    );
    expect(removed).toEqual(["a.clientSecret"]);
    expect(droppedUnsafeKeys).toEqual(["__proto__"]);
  });

  it("never copies prototype-polluting keys out of untrusted storage", () => {
    // Anything running on the origin can write this storage. Assigning a parsed `__proto__`
    // onto a fresh object does not create an own property -- it replaces that object's
    // prototype with whatever was supplied.
    const parsed = JSON.parse(
      '{"__proto__":{"polluted":"yes"},"constructor":{"bad":1},"org":{"name":"Acme"}}',
    );
    const { value } = stripSecretBearing(parsed) as { value: Record<string, unknown> };

    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect((value as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(value, "constructor")).toBe(false);
    // Real configuration is untouched.
    expect(value).toMatchObject({ org: { name: "Acme" } });
  });

  it("is idempotent", () => {
    // The read path rewrites storage with the sanitized value, which is then read and
    // sanitized again on the next load. If a second pass differed, storage would churn on
    // every visit and the two paths could diverge.
    const input = {
      org: { name: "Acme", headers: [{ id: "h1", key: "Authorization", value: "Bearer x" }] },
      credentials: [{ clientSecret: "s" }],
      nested: { auth: { token: "t" } },
    };
    const once = stripSecretBearing(input).value;
    const twice = stripSecretBearing(once).value;
    expect(twice).toEqual(once);
    // And a second pass finds nothing left to remove.
    expect(stripSecretBearing(once).removed).toEqual([]);
  });

  it("leaves an already-sanitized entry alone rather than rewriting it every load", () => {
    // The read path rewrites storage whenever anything was removed. A blanked header is
    // still recognised as sensitive on the next pass, so reporting it again would rewrite
    // storage on every single page load for anyone who has an Authorization header.
    const clean = JSON.stringify({
      org: { name: "Acme", headers: [{ id: "h1", key: "Authorization", value: "" }] },
    });
    expect(sanitizeStoredEntry(clean)).toEqual({ kind: "keep" });
  });

  it("does not mutate the caller's object", () => {
    // The write path sanitizes what it is handed while the in-memory state keeps what the
    // user typed for the session. Mutating in place would strip the live UI state too.
    const input = {
      org: { headers: [{ id: "h1", key: "Authorization", value: "Bearer keep-in-memory" }] },
      credentials: [{ clientSecret: "also-keep" }],
    };
    const snapshot = JSON.stringify(input);
    stripSecretBearing(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it("applies one policy to both the read decision and the write filter", () => {
    // Drift between "purge old residue" and "prevent new residue" is how a boundary quietly
    // stops covering half of what it claims to. sanitizeStoredEntry is defined in terms of
    // stripSecretBearing, so a rewrite decision and a write filter cannot disagree.
    const raw = JSON.stringify({ org: { name: "Acme" }, credentials: [{ clientSecret: "s" }] });
    const action = sanitizeStoredEntry(raw);
    if (action.kind !== "rewrite") throw new Error("expected a rewrite");
    expect(JSON.parse(action.raw)).toEqual(stripSecretBearing(JSON.parse(raw)).value);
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

describe("the allowlist, which is what ends the fail-open class", () => {
  it("drops a deliberately excluded field WITHOUT reporting it as undeclared", () => {
    // An intentional exclusion that warned on every write trained people to ignore the warning,
    // and the real drift it exists to surface went unseen.
    const shape = persistedObject({ id: persisted, secret: excluded("credential material") });
    const { value, undeclared } = pickPersistable({ id: "a1", secret: "hunter2" }, shape);
    expect(value).toEqual({ id: "a1" });
    expect(undeclared).toEqual([]);
  });

  it("still reports a genuinely undeclared field next to an excluded one", () => {
    const shape = persistedObject({ id: persisted, secret: excluded("credential material") });
    const { value, undeclared } = pickPersistable({ id: "a1", secret: "x", drifted: true }, shape);
    expect(value).toEqual({ id: "a1" });
    expect(undeclared).toEqual(["drifted"]);
  });

  it("excludes an object-valued field inside arrays, silently", () => {
    const shape = persistedArray(persistedObject({ id: persisted, parameters: excluded("server-owned JSON Schema") }));
    const { value, undeclared } = pickPersistable([{ id: "t1", parameters: { type: "object" } }], shape);
    expect(value).toEqual([{ id: "t1" }]);
    expect(undeclared).toEqual([]);
  });

  it("keeps an excluded field out of storage even if it carries credential-looking content", () => {
    const shape = persistedObject({ advanced: persistedObject({ serverUrlSecret: excluded("credential material") }) });
    const { value, removed, undeclared } = sanitizeForStorage({ advanced: { serverUrlSecret: "sk_live_123" } }, shape);
    expect(JSON.stringify(value)).not.toContain("sk_live_123");
    expect(undeclared).toEqual([]);
    expect(removed).toEqual([]);
  });

  const shape = persistedObject({
    org: persistedObject({
      name: persisted,
      headers: persistedArray(persistedObject({ id: persisted, key: persisted, value: persisted })),
    }),
  });

  it("drops any field nobody declared, whatever it is called", () => {
    // The denylist had to RECOGNISE a dangerous shape to stop it, so every shape it did not
    // enumerate got through. Eight rounds found eight such shapes. Here an undeclared field
    // is dropped because it is undeclared -- no recognition required, nothing to enumerate.
    const { value, undeclared } = pickPersistable(
      { org: { name: "Acme", surpriseCredential: "totally-new-shape" }, whatIsThis: { deep: 1 } },
      shape,
    );
    expect(JSON.stringify(value)).not.toContain("totally-new-shape");
    expect(undeclared).toEqual(expect.arrayContaining(["org.surpriseCredential", "whatIsThis"]));
    expect(value).toEqual({ org: { name: "Acme" } });
  });

  it.each(["__proto__", "constructor", "prototype"])("drops %s without needing a rule for it", (key) => {
    // Prototype pollution needed its own denylist rule and then its own interaction fix. Under
    // an allowlist it is simply a field nobody declared.
    const { value } = pickPersistable(JSON.parse(`{"org":{"name":"Acme"},"${key}":{"x":1}}`), shape);
    expect(Object.getPrototypeOf(value as object)).toBe(Object.prototype);
    expect(value).toEqual({ org: { name: "Acme" } });
  });

  it("does not report a declared optional field that simply has no value", () => {
    // Notifier.name is optional and is created as undefined. Reporting it as UNDECLARED would
    // be false, and a warning firing for every absent optional field is one nobody reads --
    // which is how a genuine undeclared-field warning ends up ignored.
    const optionalShape = persistedObject({ id: persisted, name: persisted });
    const { value, undeclared } = pickPersistable({ id: "n1", name: undefined }, optionalShape);
    expect(undeclared).toEqual([]);
    expect(value).toEqual({ id: "n1" });
  });

  it("still reports a genuinely undeclared field alongside absent optional ones", () => {
    const optionalShape = persistedObject({ id: persisted, name: persisted });
    const { undeclared } = pickPersistable(
      { id: "n1", name: undefined, smuggled: "surprise" },
      optionalShape,
    );
    expect(undeclared).toEqual(["smuggled"]);
  });

  it("refuses an object arriving where a scalar was declared", () => {
    // A shape nobody planned for, in a slot that was planned for. Persisting it is how
    // unforeseen structures get in.
    const { value, undeclared } = pickPersistable({ org: { name: { nested: "surprise" } } }, shape);
    expect(undeclared).toContain("org.name");
    expect(value).toEqual({ org: {} });
  });

  it("still scrubs credential material out of a shape that IS declared", () => {
    // Both layers are needed. A header record is allowed to persist; the bearer token the
    // user typed into it is not. The allowlist decides what may persist, the denylist scrubs
    // what is left.
    const { value, removed } = sanitizeForStorage(
      { org: { name: "Acme", headers: [{ id: "h1", key: "Authorization", value: "Bearer leak" }] } },
      shape,
    );
    expect(JSON.stringify(value)).not.toContain("Bearer leak");
    expect(removed).toContain("org.headers[0].value");
    expect(value).toMatchObject({ org: { headers: [{ key: "Authorization", value: "" }] } });
  });
});

describe("persistedUnion", () => {
  const detection = persistedUnion(persisted, persistedObject({
    detector: persisted,
    backoff: persistedObject({ maxRetries: persisted }),
  }));

  it("keeps a value any one alternative takes whole", () => {
    expect(pickPersistable("off", detection)).toEqual({ value: "off", undeclared: [] });
    expect(pickPersistable(null, detection)).toEqual({ value: null, undeclared: [] });
    expect(pickPersistable({ detector: "runtime", backoff: { maxRetries: 3 } }, detection, "plan"))
      .toEqual({ value: { detector: "runtime", backoff: { maxRetries: 3 } }, undeclared: [] });
  });

  it("keeps only what an alternative declares, and reports the rest as drift", () => {
    expect(pickPersistable({ detector: "runtime", apiKey: "sk-live-secret" }, detection, "plan"))
      .toEqual({ value: { detector: "runtime" }, undeclared: ["plan.apiKey"] });
  });

  it("stores nothing for a value no alternative takes", () => {
    expect(pickPersistable(["off"], detection, "plan")).toEqual({ value: undefined, undeclared: ["plan"] });
  });
});
