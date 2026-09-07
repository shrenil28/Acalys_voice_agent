import { createHash, createHmac } from "node:crypto";
import { Injectable } from "@nestjs/common";
import {
  ObjectNotFoundError,
  type PresignedUpload,
  ObjectStorage,
  assertSafeStorageKey,
  sha256Buffer,
  type ObjectMetadata,
  type PutObjectInput,
} from "./object-storage.js";

/**
 * S3-compatible object storage (AWS S3, Cloudflare R2, MinIO, Ceph).
 *
 * Signed here rather than through a vendor SDK on purpose. SigV4 over `fetch` is about a
 * hundred lines, it keeps the Files domain free of a vendor client whose surface would
 * inevitably leak into service code, and it means "S3-compatible" is a configuration
 * choice rather than a dependency choice. The signer below is complete for the four
 * single-object operations this port defines; it is not a general-purpose S3 client.
 */

export type S3StorageConfig = {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  /** Path-style addressing, which MinIO and most self-hosted gateways require. */
  readonly forcePathStyle: boolean;
  readonly requestTimeoutMs: number;
  /** Hard ceiling on a response body, so a hostile or broken gateway cannot exhaust memory. */
  readonly maxObjectBytes: number;
};

const UNSIGNED_HEADERS = new Set(["authorization", "user-agent", "content-length"]);

@Injectable()
export class S3ObjectStorage extends ObjectStorage {
  readonly provider = "s3" as const;

  constructor(private readonly config: S3StorageConfig) {
    super();
  }

  /**
   * A SigV4 query-signed PUT URL, scoped as tightly as the signature allows.
   *
   * Four constraints are signed into it, and each closes a specific hole:
   *
   *  - **The key.** Server-derived and part of the canonical request, so the URL addresses
   *    exactly one object and cannot be repointed at another tenant's prefix.
   *  - **The method.** `PUT` only. The same URL cannot be used to read or delete.
   *  - **The expiry.** Minutes, not hours. A leaked URL stops being useful quickly.
   *  - **`content-length-range` via `x-amz-decoded-content-length`... is NOT available on a
   *    plain presigned PUT**, so the size ceiling is enforced where it actually can be: the
   *    server re-reads the stored object at finalize and rejects anything that does not
   *    match the declared length. Signing `content-type` at least stops the object being
   *    stored as something other than what was declared.
   *
   * What is deliberately not delegated: the decision that the upload succeeded. The client
   * never tells us it worked -- finalize reads the object back.
   */
  async presignUpload(input: {
    key: string;
    contentType: string;
    maxBytes: number;
    expiresInSeconds: number;
  }): Promise<PresignedUpload> {
    const safeKey = assertSafeStorageKey(input.key);
    const url = new URL(this.urlFor(safeKey));
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${this.config.region}/s3/aws4_request`;
    // Bounded independently of the caller: a long-lived upload URL is a long-lived
    // capability, and no product need justifies one that outlives a page session.
    const expires = Math.max(60, Math.min(input.expiresInSeconds, 900));

    const signedHeaders = "content-type;host";
    url.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
    url.searchParams.set("X-Amz-Credential", `${this.config.accessKeyId}/${scope}`);
    url.searchParams.set("X-Amz-Date", amzDate);
    url.searchParams.set("X-Amz-Expires", String(expires));
    url.searchParams.set("X-Amz-SignedHeaders", signedHeaders);

    // AWS requires the query string sorted by key for the canonical request.
    const canonicalQuery = [...url.searchParams.entries()]
      .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `${key}=${value}`)
      .join("&");

    const canonicalRequest = [
      "PUT",
      url.pathname,
      canonicalQuery,
      `content-type:${input.contentType}\nhost:${url.host}\n`,
      signedHeaders,
      // A presigned URL cannot commit to a body hash it has not seen.
      "UNSIGNED-PAYLOAD",
    ].join("\n");

    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      createHash("sha256").update(canonicalRequest).digest("hex"),
    ].join("\n");

    const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${this.config.secretAccessKey}`, dateStamp), this.config.region), "s3"), "aws4_request");
    const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");

    url.search = `${canonicalQuery}&X-Amz-Signature=${signature}`;
    return {
      url: url.toString(),
      method: "PUT",
      headers: { "content-type": input.contentType },
      expiresAt: new Date(now.getTime() + expires * 1_000).toISOString(),
    };
  }

  async put(input: PutObjectInput): Promise<ObjectMetadata> {
    const checksum = sha256Buffer(input.body);
    await this.send("PUT", input.key, {
      body: input.body,
      headers: {
        "content-type": input.contentType,
        // Server-side integrity: S3 rejects the write if the body does not hash to this.
        "x-amz-content-sha256": checksum,
      },
      payloadHash: checksum,
    });
    return {
      key: input.key,
      sizeBytes: input.body.byteLength,
      checksumSha256: checksum,
      contentType: input.contentType,
    };
  }

  async get(key: string): Promise<Buffer> {
    const response = await this.send("GET", key, {});
    return this.readBounded(response, key);
  }

  async head(key: string): Promise<ObjectMetadata> {
    // HEAD returns no body, so the checksum has to come from the object itself. A single
    // GET is both cheaper than HEAD-then-GET and the only way to verify the stored bytes
    // rather than a header the gateway is free to compute differently.
    const response = await this.send("GET", key, {});
    const body = await this.readBounded(response, key);
    return {
      key,
      sizeBytes: body.byteLength,
      checksumSha256: sha256Buffer(body),
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  async delete(key: string): Promise<void> {
    // S3 DELETE is already idempotent: a missing key returns 204.
    await this.send("DELETE", key, {});
  }

  private async readBounded(response: Response, key: string): Promise<Buffer> {
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > this.config.maxObjectBytes) {
      throw new Error(`Stored object exceeds the configured read ceiling: ${key}`);
    }
    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > this.config.maxObjectBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Stored object exceeds the configured read ceiling: ${key}`);
      }
      parts.push(value);
    }
    return Buffer.concat(parts.map((part) => Buffer.from(part)), total);
  }

  private async send(
    method: "GET" | "PUT" | "HEAD" | "DELETE",
    key: string,
    options: { body?: Buffer; headers?: Record<string, string>; payloadHash?: string },
  ): Promise<Response> {
    const safeKey = assertSafeStorageKey(key);
    const url = this.urlFor(safeKey);
    const payloadHash = options.payloadHash ?? createHash("sha256").update(options.body ?? Buffer.alloc(0)).digest("hex");
    const headers = this.sign(method, url, { ...options.headers, "x-amz-content-sha256": payloadHash }, payloadHash);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: options.body ? new Uint8Array(options.body) : undefined,
        signal: controller.signal,
        redirect: "error",
      });
    } finally {
      clearTimeout(timeout);
    }

    if (response.status === 404) throw new ObjectNotFoundError(safeKey);
    if (!response.ok) {
      // The gateway's XML error body can echo request details; the status and operation are
      // all an operator needs and all that is safe to keep.
      await response.body?.cancel().catch(() => {});
      throw new Error(`Object storage ${method} failed with status ${response.status}.`);
    }
    return response;
  }

  private urlFor(key: string): string {
    const base = new URL(this.config.endpoint);
    const path = key.split("/").map(encodeURIComponent).join("/");
    if (this.config.forcePathStyle) {
      base.pathname = `/${encodeURIComponent(this.config.bucket)}/${path}`;
      return base.toString();
    }
    base.hostname = `${this.config.bucket}.${base.hostname}`;
    base.pathname = `/${path}`;
    return base.toString();
  }

  /** AWS Signature Version 4, single-chunk payload. */
  private sign(
    method: string,
    urlString: string,
    extraHeaders: Record<string, string>,
    payloadHash: string,
  ): Record<string, string> {
    const url = new URL(urlString);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);

    const headers: Record<string, string> = { ...extraHeaders, host: url.host, "x-amz-date": amzDate };
    const signable = Object.entries(headers)
      .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const)
      .filter(([name]) => !UNSIGNED_HEADERS.has(name))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const signedHeaders = signable.map(([name]) => name).join(";");
    const canonicalRequest = [
      method,
      url.pathname,
      url.searchParams.toString(),
      `${signable.map(([name, value]) => `${name}:${value}`).join("\n")}\n`,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const scope = `${dateStamp}/${this.config.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      createHash("sha256").update(canonicalRequest).digest("hex"),
    ].join("\n");

    const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${this.config.secretAccessKey}`, dateStamp), this.config.region), "s3"), "aws4_request");
    const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");

    return {
      ...headers,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }
}

/** RFC 3986 encoding, which AWS canonical query strings require (Node leaves `!*'()` raw). */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
