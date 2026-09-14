import { createHmac } from "node:crypto";
import type { EncryptedValue } from "../../../common/crypto/encryption.service.js";
import type { RuntimeAudioFrame } from "../runtime-adapters.js";

/**
 * The production TTS cache: audio for one speakable chunk, reused across Calls of ONE organization.
 *
 * Every decision here leans the same way -- the cache may only ever make speech faster, never make
 * it wrong, leak it, or fail it:
 *
 * - The key is an HMAC under a purpose-derived secret. No text, voice id or organization id appears
 *   in Redis in the clear, and the key version is part of the key, so a rotation is a clean miss.
 * - The key covers the organization and the provider ACCOUNT, so no audio is ever shared across
 *   organizations (a cross-org hit would reveal what another organization says) and platform-billed
 *   audio never serves a Call on the organization's own key or the reverse.
 * - The value is AES-256-GCM encrypted with the cache key as associated data, so an entry cannot be
 *   replayed under another key.
 * - A read that errors, times out, fails authentication, names an unknown key version, or yields an
 *   invalid frame is a MISS. A write that errors is dropped. Neither is ever surfaced to the Call.
 * - Only a chunk synthesized completely, without abort, with every frame valid, is written.
 *
 * Whether a Call may use the cache at all (caching enabled on the voice, not HIPAA, not a privacy
 * member, not a voicemail) is decided by the session, not here.
 */

export const TTS_CACHE_FORMAT_VERSION = 1;
export const TTS_CACHE_KEY_PREFIX = "acalys:tts-cache:v1:";
const DERIVED_KEY_LABEL = "tts-cache-key.v1";

export type TtsCacheStore = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
};

export type TtsCacheCrypto = {
  deriveKey(label: string): { key: Buffer; keyVersion: number };
  encrypt(plaintext: string, aad: string): EncryptedValue;
  decrypt(value: EncryptedValue, aad: string): string;
};

/** Everything that changes the audio a provider would produce for this chunk. */
export type TtsCacheIdentity = {
  orgId: string;
  provider: string;
  /** Which account synthesizes: the frozen provider account reference, or "platform". */
  account: string;
  voiceId: string;
  model?: string | undefined;
  speed?: number | undefined;
  stability?: number | undefined;
  similarityBoost?: number | undefined;
  language: string;
  speakable: string;
};

export type TtsCacheOptions = {
  ttlSeconds: number;
  maxEntryBytes: number;
  /** A read slower than this is a miss: the cache must never be slower than just synthesizing. */
  readBudgetMs: number;
  /** Operational signal only (never the customer artifact, never content). */
  onFault?: (operation: "read" | "write", reason: string) => void;
};

const MAX_FRAME_BYTES = 1_048_576;

export function isValidCachedFrame(frame: RuntimeAudioFrame): boolean {
  return frame.data.byteLength > 0
    && frame.data.byteLength <= MAX_FRAME_BYTES
    && Number.isInteger(frame.sampleRateHz)
    && frame.sampleRateHz >= 8_000
    && frame.sampleRateHz <= 192_000
    && (frame.channels === 1 || frame.channels === 2);
}

export class TtsCache {
  constructor(
    private readonly store: TtsCacheStore,
    private readonly crypto: TtsCacheCrypto,
    private readonly options: TtsCacheOptions,
  ) {}

  /** The Redis key for a chunk. Opaque: a hex HMAC plus the key version it was made under. */
  keyFor(identity: TtsCacheIdentity): string {
    const { key, keyVersion } = this.crypto.deriveKey(DERIVED_KEY_LABEL);
    // A JSON array, so no field can be shifted into another by a delimiter inside a value.
    const material = JSON.stringify([
      TTS_CACHE_FORMAT_VERSION, identity.orgId, identity.provider, identity.account, identity.voiceId,
      identity.model ?? null, identity.speed ?? null, identity.stability ?? null, identity.similarityBoost ?? null,
      identity.language, identity.speakable,
    ]);
    return `${TTS_CACHE_KEY_PREFIX}k${keyVersion}:${createHmac("sha256", key).update(material).digest("hex")}`;
  }

  async read(identity: TtsCacheIdentity): Promise<RuntimeAudioFrame[] | null> {
    let cacheKey: string;
    try {
      cacheKey = this.keyFor(identity);
    } catch {
      this.options.onFault?.("read", "key_derivation_failed");
      return null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        this.store.get(cacheKey),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), this.options.readBudgetMs); }),
      ]);
      if (raw === "timeout") {
        this.options.onFault?.("read", "budget_exceeded");
        return null;
      }
      if (raw === null) return null;
      const envelope = JSON.parse(raw) as EncryptedValue;
      const decoded = JSON.parse(this.crypto.decrypt(envelope, cacheKey)) as {
        v?: unknown;
        frames?: Array<{ r: unknown; c: unknown; d: unknown }>;
      };
      if (decoded.v !== TTS_CACHE_FORMAT_VERSION || !Array.isArray(decoded.frames) || decoded.frames.length === 0) {
        this.options.onFault?.("read", "malformed_entry");
        return null;
      }
      const frames: RuntimeAudioFrame[] = [];
      for (const entry of decoded.frames) {
        if (typeof entry.d !== "string" || typeof entry.r !== "number" || typeof entry.c !== "number") {
          this.options.onFault?.("read", "malformed_entry");
          return null;
        }
        const frame: RuntimeAudioFrame = {
          data: new Uint8Array(Buffer.from(entry.d, "base64")),
          sampleRateHz: entry.r,
          channels: entry.c === 2 ? 2 : entry.c === 1 ? 1 : (0 as 1),
        };
        if (!isValidCachedFrame(frame)) {
          this.options.onFault?.("read", "invalid_frame");
          return null;
        }
        frames.push(frame);
      }
      return frames;
    } catch {
      // Unreachable store, tampered or foreign ciphertext, a retired key version, bad JSON: a miss.
      this.options.onFault?.("read", "unreadable_entry");
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Stores a completely synthesized chunk. Never throws. */
  async write(identity: TtsCacheIdentity, frames: readonly RuntimeAudioFrame[]): Promise<void> {
    try {
      if (frames.length === 0 || !frames.every(isValidCachedFrame)) return;
      const bytes = frames.reduce((total, frame) => total + frame.data.byteLength, 0);
      if (bytes > this.options.maxEntryBytes) return;
      const cacheKey = this.keyFor(identity);
      const payload = JSON.stringify({
        v: TTS_CACHE_FORMAT_VERSION,
        frames: frames.map((frame) => ({ r: frame.sampleRateHz, c: frame.channels, d: Buffer.from(frame.data).toString("base64") })),
      });
      await this.store.set(cacheKey, JSON.stringify(this.crypto.encrypt(payload, cacheKey)), this.options.ttlSeconds);
    } catch {
      this.options.onFault?.("write", "store_failed");
    }
  }
}

/** The Redis-backed store. `EX` makes every entry expire; nothing in the cache is kept forever. */
export function redisTtsCacheStore(client: {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>;
}): TtsCacheStore {
  return {
    get: (key) => client.get(key),
    set: async (key, value, ttlSeconds) => { await client.set(key, value, "EX", ttlSeconds); },
  };
}
