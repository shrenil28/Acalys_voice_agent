import { createHash, randomBytes } from "node:crypto";

/**
 * The provider-neutral object-storage boundary for uploaded File content.
 *
 * Deliberately narrow. Everything the Files domain needs is expressible as put/get/head/
 * delete over an opaque key, and keeping it that way is what lets the filesystem adapter
 * used in development and tests be the same contract as the S3 adapter used in production.
 * No caller may construct a key: {@link buildStorageKey} is the only producer, and the
 * `files_storage_key_tenant_chk` database constraint refuses to store anything else.
 */

export type ObjectMetadata = {
  readonly key: string;
  readonly sizeBytes: number;
  readonly checksumSha256: string;
  readonly contentType: string;
};

export type PutObjectInput = {
  readonly key: string;
  readonly body: Buffer;
  readonly contentType: string;
};

export class ObjectNotFoundError extends Error {
  constructor(key: string) {
    // The key is a server-derived opaque identifier, never customer text.
    super(`Stored object not found: ${key}`);
    this.name = "ObjectNotFoundError";
  }
}

/**
 * A direct-to-storage upload target.
 *
 * Issuing one is explicitly NOT a claim that anything was received: the File stays
 * `awaiting_upload` until the server has read the stored object back and verified its size,
 * checksum, media type and malware verdict. That is the whole reason `finalize` exists as a
 * separate step -- a client saying "I uploaded it" is not evidence.
 */
export type PresignedUpload = {
  readonly url: string;
  readonly method: "PUT";
  /** Headers the client MUST send; they are part of what was signed. */
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
};

export abstract class ObjectStorage {
  abstract readonly provider: "filesystem" | "s3";

  /**
   * A time-limited URL the client may PUT directly to, or `null` where the backend cannot
   * express one.
   *
   * Returning `null` rather than throwing is deliberate: the filesystem adapter genuinely
   * has no such concept, and the Files domain must be able to ask without knowing which
   * backend it has. A `null` answer simply means the proxied path is the only one.
   */
  abstract presignUpload(input: {
    readonly key: string;
    readonly contentType: string;
    readonly maxBytes: number;
    readonly expiresInSeconds: number;
  }): Promise<PresignedUpload | null>;

  /** Writes the object and returns the metadata the store itself observed. */
  abstract put(input: PutObjectInput): Promise<ObjectMetadata>;

  /** Reads the whole object. Callers must already have bounded the size via {@link head}. */
  abstract get(key: string): Promise<Buffer>;

  /** Throws {@link ObjectNotFoundError} when the object is absent. */
  abstract head(key: string): Promise<ObjectMetadata>;

  /** Idempotent: deleting an object that is already gone succeeds. */
  abstract delete(key: string): Promise<void>;
}

/** Segment shape enforced by the database CHECK; kept here so both agree by construction. */
const ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * `org/<orgId>/files/<fileId>/<128 bits of entropy>`.
 *
 * The prefix is what makes the key tenant-safe -- the database constraint recomputes it
 * from the row's own `org_id` and `id`, so a key naming another tenant cannot be stored.
 * The random suffix is what makes it non-guessable: knowing a file id is not enough to
 * address the object, which matters for any storage backend where key knowledge is
 * access (a mis-scoped bucket policy, a presigned URL minted from a leaked id).
 */
export function buildStorageKey(orgId: string, fileId: string): string {
  if (!ID_SEGMENT.test(orgId) || !ID_SEGMENT.test(fileId)) {
    throw new Error("Storage keys are derived only from safe identifier segments.");
  }
  return `org/${orgId}/files/${fileId}/${randomBytes(16).toString("hex")}`;
}

/** The exact prefix a key for this file must carry. Mirrors the database constraint. */
export function storageKeyPrefix(orgId: string, fileId: string): string {
  return `org/${orgId}/files/${fileId}/`;
}

/**
 * Structural validation applied by every adapter before touching a backend.
 *
 * The adapters are given keys that already came from the database, so this is defence in
 * depth rather than the primary control -- but it is the layer that turns a hypothetical
 * "somebody passed a caller-supplied string" bug into a thrown error instead of a path
 * traversal or a cross-prefix read.
 */
const SAFE_KEY = /^org\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/files\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/[0-9a-f]{32}$/;

export function assertSafeStorageKey(key: string): string {
  if (typeof key !== "string" || !SAFE_KEY.test(key)) {
    throw new Error("Refusing to address object storage with a key that is not server-derived.");
  }
  return key;
}

export function sha256Buffer(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}
