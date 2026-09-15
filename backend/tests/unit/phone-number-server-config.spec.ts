import { describe, expect, it } from "vitest";
import {
  DEFAULT_PHONE_NUMBER_SERVER,
  mergePhoneNumberServerPatch,
  phoneNumberServerToInput,
  presentPhoneNumberServer,
  PhoneNumberServerSchema,
  readStoredPhoneNumberServer,
  toStoredPhoneNumberServer,
  type PhoneNumberServerInput,
} from "../../src/modules/phone-numbers/phone-number-server.schemas.js";
import { UpdatePhoneNumberSchema } from "../../src/modules/phone-numbers/phone-number.schemas.js";
import { phoneNumberSecretAad, phoneNumberServerHeaderAad } from "../../src/modules/phone-numbers/phone-number-secret.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { encryptedDomain } from "../../src/common/crypto/encrypted-domain-registry.js";

/**
 * A phone number can now say what answers it, where Acalys reports on the call, and how those
 * requests authenticate. What is asserted here is the part that decides whether that
 * configuration is safe to hold: that a destination cannot be an address the runtime must
 * never be pointed at, that authentication cannot be configured two ways at once, that a
 * write-only header value cannot be blanked by a save that never touched it, and that a
 * modelled-but-unsupported capability cannot be switched on.
 */

const base: PhoneNumberServerInput = {
  url: "https://hooks.example.com/acalys",
  timeoutSeconds: 20,
  credentialId: null,
  headers: [],
  messages: [],
  networkPolicy: { staticEgressEnabled: false },
};

describe("Phone number Server URL configuration", () => {
  it("accepts only a public HTTPS destination", () => {
    expect(PhoneNumberServerSchema.parse(base).url).toBe(base.url);
    // Empty is an explicit, valid state: this number reports nowhere.
    expect(PhoneNumberServerSchema.parse({ ...base, url: "" }).url).toBe("");
    for (const url of [
      "http://hooks.example.com/acalys",
      "https://localhost/acalys",
      "https://127.0.0.1/acalys",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/acalys",
      "ftp://hooks.example.com",
    ]) {
      expect(PhoneNumberServerSchema.safeParse({ ...base, url }).success).toBe(false);
    }
  });

  it("bounds the timeout to whole seconds the runtime can honour", () => {
    expect(PhoneNumberServerSchema.parse({ ...base, timeoutSeconds: 300 }).timeoutSeconds).toBe(300);
    for (const timeoutSeconds of [0, -1, 301, 20.5]) {
      expect(PhoneNumberServerSchema.safeParse({ ...base, timeoutSeconds }).success).toBe(false);
    }
  });

  it("refuses a raw Authorization header while a credential is attached", () => {
    const withCredential = { ...base, credentialId: "cred_1" };
    expect(PhoneNumberServerSchema.safeParse({
      ...withCredential, headers: [{ name: "Authorization", value: "Bearer token" }],
    }).success).toBe(false);
    // Without a credential there is one auth source, so the header is the customer's choice.
    expect(PhoneNumberServerSchema.safeParse({
      ...base, headers: [{ name: "Authorization", value: "Bearer token" }],
    }).success).toBe(true);
  });

  it("refuses duplicate, reserved and malformed header names", () => {
    for (const headers of [
      [{ name: "X-Trace", value: "a" }, { name: "x-trace", value: "b" }],
      [{ name: "Content-Length", value: "5" }],
      [{ name: "Bad Header", value: "a" }],
      [{ name: "X-Trace", value: "line\nbreak" }],
    ]) {
      expect(PhoneNumberServerSchema.safeParse({ ...base, headers }).success).toBe(false);
    }
  });

  it("refuses authentication that has nowhere to go", () => {
    // Storing these against no destination would read as a configured integration that can
    // never fire, and would leave header ciphertext nothing will ever send.
    expect(PhoneNumberServerSchema.safeParse({ ...base, url: "", credentialId: "cred_1" }).success).toBe(false);
    expect(PhoneNumberServerSchema.safeParse({
      ...base, url: "", headers: [{ name: "X-Trace", value: "a" }],
    }).success).toBe(false);
  });

  it("subscribes only to registered runtime messages, and only with somewhere to send them", () => {
    expect(PhoneNumberServerSchema.parse({ ...base, messages: ["runtime.tool.calls.requested"] }).messages)
      .toEqual(["runtime.tool.calls.requested"]);
    // The external wire name is not an Acalys message type.
    expect(PhoneNumberServerSchema.safeParse({ ...base, messages: ["tool-calls"] }).success).toBe(false);
    // A subscription with no destination is a promise nothing can keep.
    expect(PhoneNumberServerSchema.safeParse({ ...base, url: "", messages: ["runtime.tool.calls.requested"] }).success).toBe(false);
  });

  it("stores a subscription in catalog order, so one selection has one representation", () => {
    const stored = toStoredPhoneNumberServer(PhoneNumberServerSchema.parse({
      ...base, messages: ["runtime.tool.calls.requested", "runtime.call.session.started"],
    }));
    expect(stored.messages).toEqual(["runtime.call.session.started", "runtime.tool.calls.requested"]);
  });

  it("refuses a guarantee Acalys does not provide", () => {
    expect(PhoneNumberServerSchema.safeParse({
      ...base, networkPolicy: { staticEgressEnabled: true },
    }).success).toBe(false);
  });

  it("keeps a header name but never echoes its value", () => {
    const stored = toStoredPhoneNumberServer(PhoneNumberServerSchema.parse({
      ...base, headers: [{ name: "X-Trace", value: "s3cret" }],
    }));
    expect(stored).toEqual({
      url: base.url, timeoutSeconds: 20, headerNames: ["X-Trace"], messages: [],
      networkPolicy: { staticEgressEnabled: false },
    });
    expect(JSON.stringify(stored)).not.toContain("s3cret");
    expect(presentPhoneNumberServer(stored, "cred_1").headers).toEqual([{ name: "X-Trace", value: "" }]);
    expect(presentPhoneNumberServer(stored, "cred_1").credentialId).toBe("cred_1");
  });
});

describe("Patching phone number server configuration", () => {
  const current = phoneNumberServerToInput(
    {
      url: "https://hooks.example.com/a", timeoutSeconds: 30, headerNames: ["X-Trace"],
      messages: ["runtime.tool.calls.requested"], networkPolicy: { staticEgressEnabled: false },
    },
    "cred_1",
  );

  it("leaves untouched sections alone", () => {
    const merged = mergePhoneNumberServerPatch(current, { timeoutSeconds: 45 });
    expect(merged).toMatchObject({ url: "https://hooks.example.com/a", credentialId: "cred_1", timeoutSeconds: 45 });
    expect(merged.headers).toEqual([{ name: "X-Trace", value: "" }]);
  });

  it("keeps a subscription a patch does not mention, and replaces one it does", () => {
    expect(mergePhoneNumberServerPatch(current, { timeoutSeconds: 45 }).messages).toEqual(["runtime.tool.calls.requested"]);
    expect(mergePhoneNumberServerPatch(current, { messages: [] }).messages).toEqual([]);
  });

  it("distinguishes detaching a credential from not mentioning one", () => {
    // `??` would read null as "unchanged" and make detaching impossible through the API.
    expect(mergePhoneNumberServerPatch(current, { credentialId: null }).credentialId).toBeNull();
    expect(mergePhoneNumberServerPatch(current, {}).credentialId).toBe("cred_1");
  });
});

describe("Reading a stored server document", () => {
  it("degrades a malformed row to no destination rather than a half-configuration", () => {
    expect(readStoredPhoneNumberServer(null)).toEqual(DEFAULT_PHONE_NUMBER_SERVER);
    expect(readStoredPhoneNumberServer({ url: 42, timeoutSeconds: "soon", headerNames: "X-Trace" }))
      .toEqual(DEFAULT_PHONE_NUMBER_SERVER);
    expect(readStoredPhoneNumberServer({ headerNames: ["X-Trace", 7, null] }).headerNames).toEqual(["X-Trace"]);
    // A row written before subscriptions existed subscribes to nothing; an unknown type is dropped.
    expect(readStoredPhoneNumberServer({ url: "https://hooks.example.com/a" }).messages).toEqual([]);
    expect(readStoredPhoneNumberServer({ messages: ["tool-calls", "runtime.tool.calls.requested", 3] }).messages)
      .toEqual(["runtime.tool.calls.requested"]);
    // Anything other than an explicit `true` is off, so a missing policy cannot read as enabled.
    expect(readStoredPhoneNumberServer({ networkPolicy: {} }).networkPolicy.staticEgressEnabled).toBe(false);
  });
});

describe("Phone number update boundary", () => {
  it("accepts one answerer at a time and nothing else", () => {
    expect(UpdatePhoneNumberSchema.parse({ inboundTarget: { kind: "none" } }).inboundTarget).toEqual({ kind: "none" });
    expect(UpdatePhoneNumberSchema.safeParse({ inboundTarget: { kind: "assistant", assistantId: "asst_1" } }).success).toBe(true);
    for (const inboundTarget of [
      { kind: "assistant" },
      { kind: "assistant", assistantId: "asst_1", squadId: "squad_1" },
      { kind: "squad", assistantId: "asst_1" },
      { kind: "both", assistantId: "asst_1" },
      { kind: "none", assistantId: "asst_1" },
    ]) {
      expect(UpdatePhoneNumberSchema.safeParse({ inboundTarget }).success).toBe(false);
    }
  });

  it("requires a dialable fallback or none at all", () => {
    expect(UpdatePhoneNumberSchema.parse({ fallbackDestination: "" }).fallbackDestination).toBe("");
    expect(UpdatePhoneNumberSchema.parse({ fallbackDestination: "+14155551234" }).fallbackDestination).toBe("+14155551234");
    for (const fallbackDestination of ["4155551234", "+0155551234", "extension 12", "+1", null]) {
      expect(UpdatePhoneNumberSchema.safeParse({ fallbackDestination }).success).toBe(false);
    }
  });

  it("carries a partial server patch and refuses unknown fields", () => {
    expect(UpdatePhoneNumberSchema.safeParse({ server: { timeoutSeconds: 45 } }).success).toBe(true);
    expect(UpdatePhoneNumberSchema.safeParse({ server: { retryPolicy: { maxRetries: 3 } } }).success).toBe(false);
    expect(UpdatePhoneNumberSchema.safeParse({ inboundAssistantId: "asst_1" }).success).toBe(false);
    expect(UpdatePhoneNumberSchema.safeParse({}).success).toBe(false);
  });
});

describe("Header value encryption", () => {
  it("binds a header value to its tenant and its number", () => {
    const service = new EncryptionService();
    const encrypted = service.encrypt("Bearer s3cret", phoneNumberServerHeaderAad("org_a", "pn_a"));
    expect(service.decrypt(encrypted, phoneNumberServerHeaderAad("org_a", "pn_a"))).toBe("Bearer s3cret");
    expect(() => service.decrypt(encrypted, phoneNumberServerHeaderAad("org_b", "pn_a"))).toThrow();
    expect(() => service.decrypt(encrypted, phoneNumberServerHeaderAad("org_a", "pn_b"))).toThrow();
    // A header value must not be readable as the number's carrier credentials, or vice versa.
    expect(() => service.decrypt(encrypted, phoneNumberSecretAad("org_a", "pn_a"))).toThrow();
  });

  it("is enumerated for key rotation, with the AAD rotation must reproduce", () => {
    // A new encrypted column missing from the registry is how a rotation reports "nothing left
    // on the old key" while a domain nobody enumerated still holds some.
    const domain = encryptedDomain("phone_number_server_headers");
    expect(domain.table).toBe("phone_number_server_headers");
    expect(domain.identityColumns).toEqual(["phone_number_id", "name"]);
    expect(domain.aad({ org_id: "org_a", phone_number_id: "pn_a", name: "X-Trace" }))
      .toBe(phoneNumberServerHeaderAad("org_a", "pn_a"));
  });
});
