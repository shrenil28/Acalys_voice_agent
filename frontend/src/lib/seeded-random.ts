/**
 * Deterministic randomness for the demo datasets.
 *
 * Every generated record — calls, chats, sessions, webhook deliveries — comes
 * from a fixed seed so the server render and the browser render agree (no
 * hydration mismatch) and so screenshots stay reproducible.
 */

/** Mulberry32: small, fast, and stable across engines. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Picks `items[i]` with probability `weights[i] / sum(weights)`. */
export function pickWeighted<T>(items: readonly T[], weights: readonly number[], r: number): T {
  const total = weights.reduce((sum, w) => sum + w, 0);
  let threshold = r * total;
  for (let i = 0; i < items.length; i += 1) {
    threshold -= weights[i];
    if (threshold <= 0) return items[i];
  }
  return items[items.length - 1];
}

/** 32-bit FNV-1a — turns a record id into a stable number. */
export function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * A stable uuid-shaped id for a record, so the logs table can show
 * `01a0...95fa` the way the live dashboard does.
 */
export function uuidFrom(seed: string): string {
  const rand = mulberry32(hashString(seed));
  const hex = Array.from({ length: 32 }, () => Math.floor(rand() * 16).toString(16)).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `01a0...95fa` — the truncated form the log tables render. */
export function shortenId(id: string): string {
  const flat = id.replace(/-/g, "");
  return `${flat.slice(0, 4)}...${flat.slice(-4)}`;
}
