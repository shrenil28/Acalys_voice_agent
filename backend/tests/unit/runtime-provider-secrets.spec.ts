import { describe, expect, it } from "vitest";
import { RuntimeProviderSecretsService } from "../../src/modules/runtime/runtime-provider-secrets.service.js";
import { ProviderVoiceAdapter } from "../../src/modules/runtime/adapters/provider-voice-adapter.js";
import type { FrozenProviderAccount } from "../../src/modules/credentials/provider-account-resolver.service.js";

/**
 * Turning a Call's frozen ACCOUNTS into the secrets its adapters drive.
 *
 * The database-backed half (decrypting a real organization credential) is exercised in the
 * integration suite. Everything decided without a database is decided here, including the one
 * case that would otherwise bill the wrong party.
 */

const PLATFORM = { openai: "platform-openai-key", deepgram: "platform-deepgram-key" };

/** A service whose database is never reached, for the paths that must not query. */
function offlineService(): RuntimeProviderSecretsService {
  const database = {
    db: {
      select() { throw new Error("the database must not be queried for a platform-only Call"); },
    },
  };
  return new RuntimeProviderSecretsService(database as never, {} as never);
}

/** A service that decrypts to a fixed plaintext, standing in for a real credential row. */
function decryptingService(plaintext: string, row: Record<string, unknown> = {}): RuntimeProviderSecretsService {
  const database = {
    db: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{
              id: "cred_1",
              clientSecretCiphertext: "Y2lwaGVy",
              clientSecretIv: "aXY=",
              clientSecretTag: "dGFn",
              keyVersion: 1,
              ...row,
            }],
          }),
        }),
      }),
    },
  };
  const encryption = { decrypt: () => plaintext };
  return new RuntimeProviderSecretsService(database as never, encryption as never);
}

const organization = (providerKey: string): FrozenProviderAccount =>
  ({ providerKey, source: "organization", credentialId: "cred_1", secretVersion: 1 });
const platform = (providerKey: string, platformAccount: "openai" | "deepgram"): FrozenProviderAccount =>
  ({ providerKey, source: "platform", platformAccount });

describe("resolving a Call's provider secrets", () => {
  it("uses the platform key for a frozen platform account", async () => {
    const secrets = await offlineService().resolve("org_1", [
      platform("openai", "openai"), platform("deepgram", "deepgram"),
    ], PLATFORM);
    expect(secrets.forProvider("openai")).toBe(PLATFORM.openai);
    expect(secrets.forProvider("deepgram")).toBe(PLATFORM.deepgram);
  });

  it("uses the organization's decrypted key for a frozen organization account", async () => {
    const secrets = await decryptingService("sk-live-customer-openai")
      .resolve("org_1", [organization("openai")], PLATFORM);
    expect(secrets.forProvider("openai")).toBe("sk-live-customer-openai");
  });

  it("keeps the managed voice on Acalys' account while the customer's Deepgram key drives theirs", async () => {
    // THE case this file exists for. `acalys` and `deepgram` are both synthesized through
    // Deepgram, and an organization that brought its own Deepgram key must have it used for
    // its own voice and NOT for the managed Acalys voice, which is Acalys' product on Acalys'
    // account. A single `deepgramApiKey` field could not express this; whichever way it was
    // set, one of the two would bill the wrong party.
    const secrets = await decryptingService("sk-live-customer-deepgram")
      .resolve("org_1", [organization("deepgram")], PLATFORM);
    expect(secrets.forProvider("deepgram")).toBe("sk-live-customer-deepgram");
    expect(secrets.forProvider("acalys")).toBe(PLATFORM.deepgram);
  });

  it("runs a Call admitted before accounts were frozen entirely on the platform", async () => {
    // Migration 0058's column defaults to `[]` and the resolutions table is immutable, so
    // historical Calls can never be backfilled. They have to keep working unchanged.
    const secrets = await offlineService().resolve("org_1", [], PLATFORM);
    expect(secrets.forProvider("openai")).toBe(PLATFORM.openai);
    expect(secrets.forProvider("deepgram")).toBe(PLATFORM.deepgram);
    expect(secrets.forProvider("acalys")).toBe(PLATFORM.deepgram);
  });

  it("refuses rather than handing an adapter an empty key", async () => {
    // An adapter built with "" fails later, at the provider, with an authentication error that
    // reads exactly like the customer's key being bad.
    const secrets = await offlineService().resolve("org_1", [], { openai: "", deepgram: "  " });
    expect(() => secrets.forProvider("openai")).toThrowError(/no usable account/i);
    expect(() => secrets.forProvider("deepgram")).toThrowError(/no usable account/i);
  });

  it("refuses a provider no account can back", async () => {
    const secrets = await offlineService().resolve("org_1", [], PLATFORM);
    // ElevenLabs has no platform account: Acalys holds no ElevenLabs subscription.
    expect(() => secrets.forProvider("elevenlabs")).toThrowError(/no usable account/i);
    expect(() => secrets.forProvider("not-a-provider")).toThrowError(/no usable account/i);
  });

  it("names only the provider when it refuses, never anything else", async () => {
    const secrets = await offlineService().resolve("org_1", [], PLATFORM);
    try {
      secrets.forProvider("elevenlabs");
      throw new Error("expected a refusal");
    } catch (error) {
      // This reaches a Call failure reason.
      expect((error as any).details).toEqual({ providerKey: "elevenlabs" });
    }
  });

  it("refuses when the admitted credential was deleted before execution", async () => {
    // Silently falling back to the platform account would mean a customer who revoked a key
    // has Acalys quietly bill its own account for the traffic instead.
    const database = { db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } };
    const service = new RuntimeProviderSecretsService(database as never, {} as never);
    await expect(service.resolve("org_1", [organization("openai")], PLATFORM))
      .rejects.toMatchObject({ code: "RUNTIME_PROVIDER_CREDENTIAL_GONE" });
  });

  it("reports an undecryptable credential without quoting the failure", async () => {
    const database = {
      db: {
        select: () => ({ from: () => ({ where: () => ({ limit: async () => [{
          id: "cred_1", clientSecretCiphertext: "Y2lwaGVy", clientSecretIv: "aXY=",
          clientSecretTag: "dGFn", keyVersion: 1,
        }] }) }) }),
      },
    };
    const encryption = {
      decrypt: () => { throw new Error("Unsupported state or unable to authenticate data: Y2lwaGVy"); },
    };
    const service = new RuntimeProviderSecretsService(database as never, encryption as never);
    const failure = await service.resolve("org_1", [organization("openai")], PLATFORM).catch((error) => error);
    expect(failure.code).toBe("RUNTIME_PROVIDER_CREDENTIAL_UNDECRYPTABLE");
    // A decrypt failure's own message can quote ciphertext, and this value reaches a Call
    // failure reason, so the cause is deliberately dropped.
    expect(JSON.stringify(failure.details) + failure.message).not.toContain("Y2lwaGVy");
  });

  it("exposes no enumerable key material", async () => {
    // A lookup FUNCTION rather than a record of keys, so one `console.log(secrets)` or one
    // spread into a diagnostic cannot disclose a customer's provider account.
    const secrets = await decryptingService("sk-live-should-not-serialize")
      .resolve("org_1", [organization("openai")], PLATFORM);
    expect(JSON.stringify(secrets)).not.toContain("sk-live-should-not-serialize");
    expect(JSON.stringify(secrets)).not.toContain(PLATFORM.openai);
    expect(Object.values(secrets).every((value) => typeof value === "function")).toBe(true);
  });
});

describe("the voice adapter asks for the right account", () => {
  /** Records the provider asked for, then refuses, so no TTS engine is ever constructed. */
  function asking(): { asked: string[]; adapterFor: (provider: "acalys" | "deepgram" | "openai") => ProviderVoiceAdapter } {
    const asked: string[] = [];
    return {
      asked,
      adapterFor: (provider) => new ProviderVoiceAdapter(provider, {
        secretForProvider: (providerKey) => {
          asked.push(providerKey);
          throw new Error("stop before the engine");
        },
        managedVoiceModel: "aura-asteria-en",
      }),
    };
  }

  it.each([
    ["acalys" as const, "acalys"],
    ["deepgram" as const, "deepgram"],
    ["openai" as const, "openai"],
  ])("asks for %s's own account", async (provider, expected) => {
    // `acalys` must ask for `acalys` -- NOT for `deepgram` -- so the resolver can route it to
    // the platform account even when the organization has a Deepgram credential.
    const { asked, adapterFor } = asking();
    // `synthesize` returns an AsyncIterable, so the iterator has to be taken explicitly --
    // esbuild runs `.next()` on it happily and `tsc` is what refuses.
    const stream = adapterFor(provider).synthesize(
      { text: "hello", voiceId: "v" } as never,
      new AbortController().signal,
    );
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow(/stop before the engine/);
    expect(asked).toEqual([expected]);
  });
});
