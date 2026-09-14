import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { Redis } from "ioredis";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { parseKeyring } from "../../src/common/crypto/encryption-keyring.js";
import type { RuntimeAudioFrame } from "../../src/modules/runtime/runtime-adapters.js";
import { TtsCache, redisTtsCacheStore, type TtsCacheIdentity } from "../../src/modules/runtime/speech/tts-cache.js";

/**
 * The TTS cache against a real Redis.
 *
 * Cleans up only the keys it wrote (never FLUSHDB: the same Redis holds sessions and rate limits),
 * and uses a fresh organization id per run so nothing collides with another run's entries.
 */
const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", { maxRetriesPerRequest: 1, connectTimeout: 2_000 });
const written = new Set<string>();
const run = randomBytes(6).toString("hex");
const keyA = randomBytes(32).toString("base64");
const keyB = randomBytes(32).toString("base64");
const encryption = (active: number) =>
  EncryptionService.withKeyring(parseKeyring({ masterKeyBase64: keyA, additional: `2:${keyB}`, activeVersion: active }));
const options = { ttlSeconds: 120, maxEntryBytes: 1_048_576, readBudgetMs: 1_000 };

function cache(active = 1) {
  const store = redisTtsCacheStore(redis);
  return new TtsCache({
    get: store.get,
    set: async (key, value, ttl) => { written.add(key); await store.set(key, value, ttl); },
  }, encryption(active), options);
}

const identity = (over: Partial<TtsCacheIdentity> = {}): TtsCacheIdentity => ({
  orgId: `org_tts_${run}`, provider: "deepgram", account: "platform", voiceId: "thalia", model: "aura-2",
  language: "en-US", speakable: "Your appointment is confirmed for tomorrow morning.", ...over,
});
const frames: RuntimeAudioFrame[] = [
  { data: new Uint8Array(randomBytes(480)), sampleRateHz: 24_000, channels: 1 },
  { data: new Uint8Array(randomBytes(480)), sampleRateHz: 24_000, channels: 1 },
];

afterAll(async () => {
  if (written.size > 0) await redis.del(...written);
  await redis.quit();
});

describe("the TTS cache on Redis", () => {
  it("round-trips a chunk byte for byte, with an expiry on the entry", async () => {
    const tts = cache();
    await tts.write(identity(), frames);
    const read = await tts.read(identity());
    expect(read?.map((frame) => Buffer.from(frame.data).toString("hex"))).toEqual(frames.map((frame) => Buffer.from(frame.data).toString("hex")));
    const ttl = await redis.ttl(tts.keyFor(identity()));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(120);
  });

  it("stores nothing readable: no text, voice, organization or raw audio", async () => {
    const tts = cache();
    await tts.write(identity({ speakable: "Your card ending 4242 was charged." }), frames);
    const key = tts.keyFor(identity({ speakable: "Your card ending 4242 was charged." }));
    const raw = await redis.get(key);
    expect(raw).not.toBeNull();
    for (const secret of ["4242", "charged", "thalia", `org_tts_${run}`, Buffer.from(frames[0]!.data).toString("base64")]) {
      expect(key).not.toContain(secret);
      expect(raw).not.toContain(secret);
    }
  });

  it("never serves one organization's audio to another", async () => {
    const tts = cache();
    await tts.write(identity({ speakable: "Welcome back to the clinic." }), frames);
    expect(await tts.read(identity({ speakable: "Welcome back to the clinic.", orgId: `org_other_${run}` }))).toBeNull();
  });

  it("misses cleanly after a key rotation", async () => {
    await cache(1).write(identity({ speakable: "Rotation check sentence here." }), frames);
    expect(await cache(2).read(identity({ speakable: "Rotation check sentence here." }))).toBeNull();
  });
});
