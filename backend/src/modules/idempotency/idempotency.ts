import { sha256 } from "../../common/security/hashing.js";

export type IdempotencyInput = {
  key: string;
  route: string;
  request: unknown;
};

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

export function requestHash(value: unknown): string {
  return sha256(JSON.stringify(canonicalize(value)));
}

export function validateIdempotencyKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length < 1 || trimmed.length > 255) {
    throw new Error("Idempotency-Key must contain between 1 and 255 characters.");
  }
  if (!/^[\x21-\x7E]+$/.test(trimmed)) {
    throw new Error("Idempotency-Key must contain visible ASCII characters only.");
  }
  return trimmed;
}
