import { describe, expect, it } from "vitest";
import { S3ObjectStorage } from "../../src/modules/files/storage/s3-object-storage.js";
import { FilesystemObjectStorage } from "../../src/modules/files/storage/filesystem-object-storage.js";
import { buildStorageKey } from "../../src/modules/files/storage/object-storage.js";

const s3 = new S3ObjectStorage({
  endpoint: "https://s3.example.com",
  region: "eu-west-1",
  bucket: "acalys-files",
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "secret-example-key",
  forcePathStyle: true,
  requestTimeoutMs: 20_000,
  maxObjectBytes: 26_214_400,
});

const key = buildStorageKey("org_01abc", "file_01xyz");

describe("presigned upload", () => {
  it("signs a PUT for exactly one object", async () => {
    const presigned = await s3.presignUpload({
      key, contentType: "application/pdf", maxBytes: 10_000_000, expiresInSeconds: 300,
    });

    expect(presigned.method).toBe("PUT");
    const url = new URL(presigned.url);
    // The key is in the path and therefore in the signature: the URL cannot be repointed
    // at another tenant's prefix without invalidating it.
    expect(url.pathname).toContain(encodeURIComponent("org_01abc"));
    expect(url.pathname).toContain(key.split("/").pop());
    expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    // content-type is signed, so the object cannot be stored as something else.
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host");
    expect(presigned.headers["content-type"]).toBe("application/pdf");
  });

  it("clamps the expiry, however long the caller asks for", async () => {
    const long = await s3.presignUpload({
      key, contentType: "text/plain", maxBytes: 1_000, expiresInSeconds: 86_400,
    });
    // A presigned URL is a capability. One that outlives a page session is a liability no
    // product requirement justifies, so the ceiling is not the caller's to raise.
    expect(Number(new URL(long.url).searchParams.get("X-Amz-Expires"))).toBe(900);

    const short = await s3.presignUpload({
      key, contentType: "text/plain", maxBytes: 1_000, expiresInSeconds: 1,
    });
    expect(Number(new URL(short.url).searchParams.get("X-Amz-Expires"))).toBe(60);
  });

  it("produces a different signature for a different key", async () => {
    const first = await s3.presignUpload({ key, contentType: "text/plain", maxBytes: 1_000, expiresInSeconds: 300 });
    const other = await s3.presignUpload({
      key: buildStorageKey("org_01abc", "file_other"), contentType: "text/plain",
      maxBytes: 1_000, expiresInSeconds: 300,
    });
    expect(new URL(first.url).searchParams.get("X-Amz-Signature"))
      .not.toBe(new URL(other.url).searchParams.get("X-Amz-Signature"));
  });

  it("refuses to sign anything that is not a server-derived key", async () => {
    for (const bad of ["../../etc/passwd", "org/o/files/f/", "arbitrary-key"]) {
      await expect(s3.presignUpload({
        key: bad, contentType: "text/plain", maxBytes: 1_000, expiresInSeconds: 300,
      })).rejects.toThrow(/server-derived/);
    }
  });

  it("reports honestly that the filesystem backend cannot presign", async () => {
    // `null`, not a throw: the Files domain must be able to ask without knowing which
    // backend it has, and fall back to the proxied path.
    expect(await new FilesystemObjectStorage("/tmp/acalys-presign-test").presignUpload()).toBeNull();
  });
});
