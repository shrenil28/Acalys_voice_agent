import { describe, expect, it } from "vitest";
import {
  DEFAULT_RUNTIME_SERVER,
  MAX_RUNTIME_SERVER_HEADERS,
  RuntimeServerConfigSchema,
  toStoredRuntimeServerConfig,
  upcastLegacyRuntimeServer,
} from "../../src/modules/assistants/runtime-server.schemas.js";

const URL_OK = "https://runtime.example.com/hooks";

function config(overrides: Record<string, unknown> = {}) {
  return {
    url: URL_OK,
    timeoutSeconds: 20,
    messages: [],
    credentialId: null,
    headers: [],
    retryPolicy: {
      strategy: "fixed",
      maxRetries: 0,
      baseDelaySeconds: 1,
      maxDelaySeconds: 60,
      nonRetryableStatusCodes: [400, 401, 403, 404],
    },
    networkPolicy: { staticEgressEnabled: false },
    encryptionPolicy: { encryptedPaths: [] },
    ...overrides,
  };
}

function parse(overrides: Record<string, unknown> = {}) {
  return RuntimeServerConfigSchema.safeParse(config(overrides));
}

describe("runtime server destination validation", () => {
  it("accepts a public HTTPS destination", () => {
    expect(parse().success).toBe(true);
  });

  it("accepts an empty URL as the explicit not-configured state", () => {
    expect(parse({ url: "" }).success).toBe(true);
  });

  it.each([
    ["plaintext http", "http://runtime.example.com/hooks"],
    ["loopback", "https://127.0.0.1/hooks"],
    ["localhost", "https://localhost/hooks"],
    ["ipv6 loopback", "https://[::1]/hooks"],
    ["link-local metadata", "https://169.254.169.254/latest/meta-data"],
    ["private range", "https://10.0.0.5/hooks"],
    ["private range 192.168", "https://192.168.1.10/hooks"],
    ["userinfo", "https://user:pass@runtime.example.com/hooks"],
    ["not a url", "definitely-not-a-url"],
    ["empty-ish whitespace", "   "],
  ])("rejects %s", (_label, url) => {
    // The legacy `advanced.serverUrl` used a bare z.string().url(), which accepted every
    // one of these. This is the SSRF boundary for a future outbound sender.
    expect(parse({ url }).success).toBe(false);
  });

  it("rejects a URL beyond the length bound", () => {
    expect(parse({ url: `https://runtime.example.com/${"a".repeat(2_100)}` }).success).toBe(false);
  });
});

describe("runtime server timeout validation", () => {
  it.each([0, -1, 301, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects timeout %s", (timeoutSeconds) => {
    expect(parse({ timeoutSeconds }).success).toBe(false);
  });

  it("accepts the documented bounds", () => {
    expect(parse({ timeoutSeconds: 1 }).success).toBe(true);
    expect(parse({ timeoutSeconds: 300 }).success).toBe(true);
  });
});

describe("runtime message subscription validation", () => {
  it("accepts registered runtime message types", () => {
    expect(parse({ messages: ["runtime.call.status.updated"] }).success).toBe(true);
  });

  it("rejects an unregistered type rather than silently dropping it", () => {
    expect(parse({ messages: ["status-update"] }).success).toBe(false);
    expect(parse({ messages: ["totally.made.up"] }).success).toBe(false);
  });

  it("rejects a platform event type, which belongs to the other outbound system", () => {
    expect(parse({ messages: ["assistant.updated"] }).success).toBe(false);
    expect(parse({ messages: ["call.status.updated"] }).success).toBe(false);
  });

  it("rejects a subscription with no destination to deliver to", () => {
    const result = parse({ url: "", messages: ["runtime.call.status.updated"] });
    expect(result.success).toBe(false);
  });

  it("normalizes selection into catalog order so one config has one representation", () => {
    const parsed = RuntimeServerConfigSchema.parse(config({
      messages: ["runtime.call.ended.report", "runtime.call.session.started"],
    }));
    const stored = toStoredRuntimeServerConfig(parsed);
    expect(stored.messages).toEqual(["runtime.call.session.started", "runtime.call.ended.report"]);
  });
});

describe("runtime server header validation", () => {
  it("accepts an ordinary header", () => {
    expect(parse({ headers: [{ name: "X-Trace-Id", value: "abc" }] }).success).toBe(true);
  });

  it.each([
    ["CRLF in value", { name: "X-A", value: "a\r\nX-Injected: 1" }],
    ["newline in value", { name: "X-A", value: "a\nb" }],
    ["CRLF in name", { name: "X-A\r\nX-B", value: "v" }],
    ["space in name", { name: "X A", value: "v" }],
    ["empty name", { name: "", value: "v" }],
    ["colon in name", { name: "X:A", value: "v" }],
  ])("rejects %s", (_label, header) => {
    expect(parse({ headers: [header] }).success).toBe(false);
  });

  it.each(["Host", "content-length", "Connection", "Transfer-Encoding", "Content-Type"])(
    "rejects the transport-owned header %s",
    (name) => {
      expect(parse({ headers: [{ name, value: "v" }] }).success).toBe(false);
    },
  );

  it("rejects duplicate header names rather than applying last-one-wins", () => {
    // Last-one-wins would make the effective request depend on an array order the user
    // cannot see in the dashboard.
    const result = parse({ headers: [{ name: "X-A", value: "1" }, { name: "x-a", value: "2" }] });
    expect(result.success).toBe(false);
  });

  it("rejects an Authorization header while a credential is attached", () => {
    // The reference platform lets this silently shadow the credential, bypassing its
    // rotation and revocation. Acalys fails loudly instead.
    const result = parse({
      credentialId: "cred_1",
      headers: [{ name: "Authorization", value: "Bearer x" }],
    });
    expect(result.success).toBe(false);
  });

  it("allows an Authorization header when no credential is attached", () => {
    expect(parse({ credentialId: null, headers: [{ name: "Authorization", value: "Bearer x" }] }).success).toBe(true);
  });

  it("bounds the header collection size", () => {
    const tooMany = Array.from({ length: MAX_RUNTIME_SERVER_HEADERS + 1 }, (_, i) => ({ name: `X-H${i}`, value: "v" }));
    expect(parse({ headers: tooMany }).success).toBe(false);
  });

  it("bounds header value length", () => {
    expect(parse({ headers: [{ name: "X-A", value: "v".repeat(4_096) }] }).success).toBe(false);
  });

  it("stores only header names, never values", () => {
    const parsed = RuntimeServerConfigSchema.parse(config({ headers: [{ name: "X-Api-Key", value: "super-secret" }] }));
    const stored = toStoredRuntimeServerConfig(parsed);
    expect(stored.headerNames).toEqual(["X-Api-Key"]);
    expect(JSON.stringify(stored)).not.toContain("super-secret");
  });
});

describe("runtime server retry policy validation", () => {
  it("rejects a ceiling below the base delay", () => {
    const result = parse({
      retryPolicy: { ...config().retryPolicy, baseDelaySeconds: 30, maxDelaySeconds: 5 },
    });
    expect(result.success).toBe(false);
  });

  it.each([-1, 11, 1.5])("rejects maxRetries %s", (maxRetries) => {
    expect(parse({ retryPolicy: { ...config().retryPolicy, maxRetries } }).success).toBe(false);
  });

  it.each([0, 601, 99, 600.5])("rejects an out-of-range status code %s", (code) => {
    expect(parse({
      retryPolicy: { ...config().retryPolicy, nonRetryableStatusCodes: [code] },
    }).success).toBe(false);
  });

  it("rejects an unknown backoff strategy", () => {
    expect(parse({ retryPolicy: { ...config().retryPolicy, strategy: "linear" } }).success).toBe(false);
  });

  it("canonicalizes status codes by sorting and de-duplicating", () => {
    const parsed = RuntimeServerConfigSchema.parse(config({
      retryPolicy: { ...config().retryPolicy, nonRetryableStatusCodes: [404, 400, 404, 401] },
    }));
    expect(toStoredRuntimeServerConfig(parsed).retryPolicy.nonRetryableStatusCodes).toEqual([400, 401, 404]);
  });
});

describe("capabilities whose infrastructure does not exist yet", () => {
  it("rejects enabling static egress rather than storing a promise Acalys cannot keep", () => {
    expect(parse({ networkPolicy: { staticEgressEnabled: true } }).success).toBe(false);
  });

  it("accepts static egress left disabled", () => {
    expect(parse({ networkPolicy: { staticEgressEnabled: false } }).success).toBe(true);
  });

  it("rejects encrypted paths rather than storing paths that would never be applied", () => {
    expect(parse({ encryptionPolicy: { encryptedPaths: ["$.customer.number"] } }).success).toBe(false);
  });

  it("accepts an empty encrypted-path list", () => {
    expect(parse({ encryptionPolicy: { encryptedPaths: [] } }).success).toBe(true);
  });
});

describe("schema strictness", () => {
  it("rejects unknown top-level keys", () => {
    expect(parse({ somethingElse: true }).success).toBe(false);
  });

  it("rejects unknown retry policy keys", () => {
    expect(parse({ retryPolicy: { ...config().retryPolicy, jitter: true } }).success).toBe(false);
  });
});

describe("legacy version upcast", () => {
  it("carries a historical serverUrl into the current shape", () => {
    const upcast = upcastLegacyRuntimeServer(URL_OK);
    expect(upcast.url).toBe(URL_OK);
    expect(upcast.timeoutSeconds).toBe(DEFAULT_RUNTIME_SERVER.timeoutSeconds);
    expect(upcast.messages).toEqual([]);
  });

  it("produces a coherent config for a version that predates the field entirely", () => {
    // Old snapshots must stay readable, diffable and restorable forever.
    for (const legacy of [undefined, null, 42, {}, ""]) {
      const upcast = upcastLegacyRuntimeServer(legacy);
      expect(upcast.url).toBe("");
      // The stored shape carries `headerNames` (values live in secret storage, never in a
      // snapshot), so restoring one into an editable draft re-presents names with empty
      // values. That conversion must land back on something the input schema accepts.
      const { headerNames, ...rest } = upcast;
      // credentialId is not part of the stored document -- it lives in its own column so
      // the database can enforce same-org ownership -- so the two are recombined on read.
      const asInput = {
        ...rest,
        credentialId: null,
        headers: headerNames.map((name) => ({ name, value: "" })),
      };
      expect(RuntimeServerConfigSchema.safeParse(asInput).success).toBe(true);
    }
  });

  it("does not share mutable state between upcasts", () => {
    const first = upcastLegacyRuntimeServer("");
    first.retryPolicy.nonRetryableStatusCodes.push(500);
    expect(upcastLegacyRuntimeServer("").retryPolicy.nonRetryableStatusCodes).toEqual([400, 401, 403, 404]);
    expect(DEFAULT_RUNTIME_SERVER.retryPolicy.nonRetryableStatusCodes).toEqual([400, 401, 403, 404]);
  });
});
