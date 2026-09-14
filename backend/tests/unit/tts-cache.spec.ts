import { describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { parseKeyring } from "../../src/common/crypto/encryption-keyring.js";
import type { RuntimeAudioFrame } from "../../src/modules/runtime/runtime-adapters.js";
import {
  TTS_CACHE_KEY_PREFIX, TtsCache, redisTtsCacheStore, type TtsCacheIdentity, type TtsCacheStore,
} from "../../src/modules/runtime/speech/tts-cache.js";

const keyA = randomBytes(32).toString("base64");
const keyB = randomBytes(32).toString("base64");
const encryption = (active = 1) => EncryptionService.withKeyring(parseKeyring({ masterKeyBase64: keyA, additional: `2:${keyB}`, activeVersion: active }));

function memoryStore() {
  const entries = new Map<string, { value: string; ttl: number }>();
  const store: TtsCacheStore = {
    get: vi.fn(async (key: string) => entries.get(key)?.value ?? null),
    set: vi.fn(async (key: string, value: string, ttl: number) => { entries.set(key, { value, ttl }); }),
  };
  return { store, entries };
}

const identity: TtsCacheIdentity = {
  orgId: "org_1", provider: "deepgram", account: "platform", voiceId: "thalia", model: "aura-2",
  speed: 1, language: "en-US", speakable: "Your total is forty two dollars.",
};
const frames: RuntimeAudioFrame[] = [
  { data: new Uint8Array([1, 2, 3, 4]), sampleRateHz: 24_000, channels: 1 },
  { data: new Uint8Array([5, 6]), sampleRateHz: 24_000, channels: 1 },
];
const options = { ttlSeconds: 604_800, maxEntryBytes: 1_048_576, readBudgetMs: 50 };

describe("the TTS cache", () => {
  it("returns exactly the frames it stored, with the configured TTL", async () => {
    const { store, entries } = memoryStore();
    const cache = new TtsCache(store, encryption(), options);
    await cache.write(identity, frames);
    expect([...entries.values()][0]!.ttl).toBe(604_800);
    const read = await cache.read(identity);
    expect(read?.map((frame) => [...frame.data])).toEqual([[1, 2, 3, 4], [5, 6]]);
    expect(read?.[0]).toMatchObject({ sampleRateHz: 24_000, channels: 1 });
  });

  it("keeps neither text, voice nor organization readable in Redis", async () => {
    const { store, entries } = memoryStore();
    await new TtsCache(store, encryption(), options).write(identity, frames);
    const [key, entry] = [...entries.entries()][0]!;
    expect(key.startsWith(`${TTS_CACHE_KEY_PREFIX}k1:`)).toBe(true);
    for (const secret of ["org_1", "thalia", "forty two", "deepgram", "platform"]) {
      expect(key).not.toContain(secret);
      expect(entry.value).not.toContain(secret);
    }
    expect(entry.value).not.toContain(Buffer.from([1, 2, 3, 4]).toString("base64"));
  });

  it.each([
    ["another organization", { orgId: "org_2" }],
    ["another provider account", { account: "pacct_org_1" }],
    ["another voice", { voiceId: "orion" }],
    ["another model", { model: "aura" }],
    ["another speed", { speed: 1.1 }],
    ["another language", { language: "en-GB" }],
    ["other text", { speakable: "Your total is forty three dollars." }],
  ])("never serves one chunk's audio for %s", async (_name, change) => {
    const { store } = memoryStore();
    const cache = new TtsCache(store, encryption(), options);
    await cache.write(identity, frames);
    expect(await cache.read({ ...identity, ...change })).toBeNull();
  });

  it("cannot be confused by moving characters between fields", () => {
    const cache = new TtsCache(memoryStore().store, encryption(), options);
    expect(cache.keyFor({ ...identity, voiceId: "a", model: "bc" })).not.toBe(cache.keyFor({ ...identity, voiceId: "ab", model: "c" }));
  });

  it("misses cleanly after a key rotation, never decrypting under the wrong key", async () => {
    const { store } = memoryStore();
    await new TtsCache(store, encryption(1), options).write(identity, frames);
    expect(await new TtsCache(store, encryption(2), options).read(identity)).toBeNull();
  });

  it("treats a tampered or replayed entry as a miss", async () => {
    const { store, entries } = memoryStore();
    const cache = new TtsCache(store, encryption(), options);
    await cache.write(identity, frames);
    await cache.write({ ...identity, speakable: "Something else entirely here." }, frames);
    const [first, second] = [...entries.keys()];
    // Replay: the second chunk's ciphertext under the first chunk's key fails authentication.
    entries.set(first!, { value: entries.get(second!)!.value, ttl: 1 });
    expect(await cache.read(identity)).toBeNull();
    entries.set(first!, { value: "not json", ttl: 1 });
    expect(await cache.read(identity)).toBeNull();
  });

  it("never lets a failing or slow store fail or delay speech", async () => {
    const onFault = vi.fn();
    const broken: TtsCacheStore = { get: async () => { throw new Error("redis down"); }, set: async () => { throw new Error("redis down"); } };
    const cache = new TtsCache(broken, encryption(), { ...options, onFault });
    await expect(cache.write(identity, frames)).resolves.toBeUndefined();
    await expect(cache.read(identity)).resolves.toBeNull();

    // A store that never answers.
    const slow: TtsCacheStore = { get: () => new Promise<string | null>(() => { /* never settles */ }), set: async () => undefined };
    const started = Date.now();
    expect(await new TtsCache(slow, encryption(), { ...options, readBudgetMs: 20, onFault }).read(identity)).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
    expect(onFault).toHaveBeenCalledWith("read", "budget_exceeded");
  });

  it("never stores an oversized, empty or invalid chunk", async () => {
    const { store, entries } = memoryStore();
    const cache = new TtsCache(store, encryption(), { ...options, maxEntryBytes: 5 });
    await cache.write(identity, frames); // 6 bytes > 5
    await cache.write(identity, []);
    await new TtsCache(store, encryption(), options).write(identity, [{ data: new Uint8Array([1]), sampleRateHz: 100, channels: 1 }]);
    expect(entries.size).toBe(0);
  });

  it("stores through Redis with an expiry on every entry", async () => {
    const client = { get: vi.fn(async () => null), set: vi.fn(async () => "OK") };
    await redisTtsCacheStore(client).set("k", "v", 60);
    expect(client.set).toHaveBeenCalledWith("k", "v", "EX", 60);
  });
});

describe("derived keys", () => {
  it("are stable per label, differ between labels, and never equal the master key", () => {
    const service = encryption();
    const a = service.deriveKey("tts-cache-key.v1");
    expect(service.deriveKey("tts-cache-key.v1").key.equals(a.key)).toBe(true);
    expect(service.deriveKey("another-purpose").key.equals(a.key)).toBe(false);
    expect(a.key.equals(Buffer.from(keyA, "base64"))).toBe(false);
    expect(a.keyVersion).toBe(1);
    expect(() => service.deriveKey("Bad Label!")).toThrow();
  });
});
