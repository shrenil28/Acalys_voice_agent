import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Injectable } from "@nestjs/common";
import {
  ObjectNotFoundError,
  ObjectStorage,
  assertSafeStorageKey,
  sha256Buffer,
  type ObjectMetadata,
  type PutObjectInput,
} from "./object-storage.js";

/**
 * Filesystem-backed object storage for development, tests and single-node deployments.
 *
 * Two properties matter beyond "it writes a file":
 *
 *  - Writes are atomic. Content lands in a sibling temp file and is renamed into place, so
 *    a crash mid-write can never leave a truncated object that later reads back as a
 *    successful, shorter document. `head` after a crash sees either nothing or the whole
 *    object -- which is exactly what the finalize step's size/checksum verification needs.
 *  - Resolved paths are re-checked against the root. The key regex already forbids `..`,
 *    but the containment check is what holds if that regex is ever loosened.
 */
@Injectable()
export class FilesystemObjectStorage extends ObjectStorage {
  readonly provider = "filesystem" as const;
  private readonly root: string;

  constructor(root: string) {
    super();
    this.root = resolve(root);
  }

  /**
   * The filesystem has no signed-URL concept, so there is nothing honest to return. The
   * Files domain falls back to the proxied upload, which every backend supports.
   */
  async presignUpload(): Promise<null> {
    return null;
  }

  async put(input: PutObjectInput): Promise<ObjectMetadata> {
    const path = this.pathFor(input.key);
    await mkdir(dirname(path), { recursive: true });
    /**
     * A temp name unique to this CALL, not to the key.
     *
     * Deriving it from the key made two concurrent writes of the same object share one temp
     * file: both wrote it, both renamed it, and the second rename hit ENOENT because the
     * first had already moved it away -- surfacing as a 500 on a client that had merely
     * retried its own upload. Per-call entropy makes each writer's rename independently
     * atomic, and identical content means whichever lands last is still correct.
     */
    const temporary = `${path}.${randomBytes(12).toString("hex")}.partial`;
    try {
      await writeFile(temporary, input.body, { flag: "w" });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    await writeFile(`${path}.meta`, JSON.stringify({ contentType: input.contentType }), "utf8");
    return {
      key: input.key,
      sizeBytes: input.body.byteLength,
      checksumSha256: sha256Buffer(input.body),
      contentType: input.contentType,
    };
  }

  async get(key: string): Promise<Buffer> {
    try {
      return await readFile(this.pathFor(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new ObjectNotFoundError(key);
      throw error;
    }
  }

  async head(key: string): Promise<ObjectMetadata> {
    const path = this.pathFor(key);
    let size: number;
    try {
      const stats = await stat(path);
      if (!stats.isFile()) throw new ObjectNotFoundError(key);
      size = stats.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new ObjectNotFoundError(key);
      throw error;
    }
    // The checksum is read from content rather than remembered: `head` exists so finalize
    // can verify what was actually stored, and trusting a sidecar would verify our own
    // earlier claim instead of the bytes.
    const body = await readFile(path);
    let contentType = "application/octet-stream";
    try {
      const meta = JSON.parse(await readFile(`${path}.meta`, "utf8")) as { contentType?: unknown };
      if (typeof meta.contentType === "string") contentType = meta.contentType;
    } catch {
      // A missing or unreadable sidecar is not an integrity problem: the content type is
      // re-sniffed from the bytes at finalize regardless.
    }
    return { key, sizeBytes: size, checksumSha256: sha256Buffer(body), contentType };
  }

  async delete(key: string): Promise<void> {
    const path = this.pathFor(key);
    await rm(path, { force: true });
    await rm(`${path}.meta`, { force: true });
  }

  private pathFor(key: string): string {
    const path = resolve(join(this.root, assertSafeStorageKey(key)));
    if (path !== this.root && !path.startsWith(this.root + sep)) {
      throw new Error("Resolved object path escaped the storage root.");
    }
    return path;
  }
}
