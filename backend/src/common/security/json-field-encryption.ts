import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);
const PATH_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ENCRYPTED_FIELD_BYTES = 256 * 1024;

export type JsonFieldEncryptionCredential = {
  id: string;
  secret: string;
  secretVersion?: number;
  encryptionEnabled: boolean;
};

export class JsonFieldEncryptionError extends Error {
  constructor(readonly code:
    | "encryption_not_enabled"
    | "invalid_encrypted_path"
    | "encrypted_path_missing"
    | "encrypted_value_invalid"
    | "encrypted_value_too_large") {
    super(code);
    this.name = "JsonFieldEncryptionError";
  }
}

/**
 * Normalize Acalys dotted paths and the Vapi-compatible `$.foo.bar` spelling.
 *
 * This is intentionally a bounded JSON-path subset, not a general JSONPath interpreter:
 * wildcards, filters and code-like expressions make it impossible to prove which plaintext
 * fields a configuration will leave behind. Numeric segments address array positions.
 */
export function normalizeEncryptedJsonPath(path: string): string[] {
  const value = path.trim();
  const dotted = value.startsWith("$.") ? value.slice(2) : value;
  const segments = dotted.split(".");
  if (
    segments.length === 0
    || segments.length > 20
    || segments.some((segment) => !PATH_SEGMENT.test(segment) || FORBIDDEN_SEGMENTS.has(segment))
  ) throw new JsonFieldEncryptionError("invalid_encrypted_path");
  return segments;
}

/** Refuse duplicates and parent/child overlaps whose result would depend on array order. */
export function validateEncryptedJsonPaths(paths: readonly string[]): boolean {
  try {
    const normalized = paths.map((path) => normalizeEncryptedJsonPath(path).join("."));
    const unique = new Set(normalized);
    if (unique.size !== normalized.length) return false;
    for (let left = 0; left < normalized.length; left += 1) {
      for (let right = left + 1; right < normalized.length; right += 1) {
        if (
          normalized[left]!.startsWith(`${normalized[right]}.`)
          || normalized[right]!.startsWith(`${normalized[left]}.`)
        ) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Replace selected JSON values with the versioned Acalys AES-256-GCM envelope.
 *
 * The HKDF salt retains the original runtime-Tool value so existing receivers keep decrypting
 * after this primitive became platform-wide. A fresh 96-bit IV is generated for every value;
 * the normalized path is authenticated as AAD so an envelope cannot be moved to another field.
 */
export function encryptJsonPaths(
  input: Record<string, unknown>,
  paths: readonly string[],
  credential: JsonFieldEncryptionCredential,
): Record<string, unknown> {
  if (paths.length === 0) return input;
  if (!credential.encryptionEnabled) throw new JsonFieldEncryptionError("encryption_not_enabled");
  if (!validateEncryptedJsonPaths(paths)) throw new JsonFieldEncryptionError("invalid_encrypted_path");

  const output = structuredClone(input);
  const key = Buffer.from(hkdfSync(
    "sha256",
    Buffer.from(credential.secret, "utf8"),
    Buffer.from("acalys-runtime-tool-field", "utf8"),
    Buffer.from("v1", "utf8"),
    32,
  ));
  for (const configuredPath of paths) {
    const segments = normalizeEncryptedJsonPath(configuredPath);
    const current = readPath(output, segments);
    if (current === MISSING) throw new JsonFieldEncryptionError("encrypted_path_missing");
    let plaintext: string;
    try {
      const serialized = JSON.stringify(current);
      if (serialized === undefined) throw new JsonFieldEncryptionError("encrypted_value_invalid");
      plaintext = serialized;
    } catch (error) {
      if (error instanceof JsonFieldEncryptionError) throw error;
      throw new JsonFieldEncryptionError("encrypted_value_invalid");
    }
    if (Buffer.byteLength(plaintext, "utf8") > MAX_ENCRYPTED_FIELD_BYTES) {
      throw new JsonFieldEncryptionError("encrypted_value_too_large");
    }
    const path = segments.join(".");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(path, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    if (!writePath(output, segments, {
      $acalysEncrypted: {
        version: 1,
        algorithm: "A256GCM",
        keyId: credential.id,
        keyVersion: credential.secretVersion ?? 1,
        iv: iv.toString("base64url"),
        ciphertext: ciphertext.toString("base64url"),
        tag: cipher.getAuthTag().toString("base64url"),
      },
    })) throw new JsonFieldEncryptionError("encrypted_path_missing");
  }
  return output;
}

const MISSING = Symbol("missing-json-field");

function readPath(root: unknown, path: readonly string[]): unknown | typeof MISSING {
  let current = root;
  for (const part of path) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) return MISSING;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function writePath(root: unknown, path: readonly string[], value: unknown): boolean {
  if (path.length === 0) return false;
  let current = root;
  for (const part of path.slice(0, -1)) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) return false;
    current = (current as Record<string, unknown>)[part];
  }
  if (current === null || typeof current !== "object") return false;
  (current as Record<string, unknown>)[path.at(-1)!] = value;
  return true;
}
