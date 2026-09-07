import { api } from "./client";
import type { AcalysFile, AcalysFileUploadTarget } from "@/types/acalys-file";

/**
 * Files API.
 *
 * Upload is two requests because the server's contract is two steps: reserve the File,
 * then send the bytes. The reservation carries the declared size, and the server refuses
 * content that does not match it -- which is what makes a truncated transfer a failure
 * rather than a shorter document nobody notices.
 */

async function sha256Hex(file: File): Promise<string | undefined> {
  // Only available over HTTPS and on localhost. Where it is missing the server still
  // verifies the declared length, so the upload is checked either way -- the digest is an
  // additional guarantee, never the only one.
  if (!globalThis.crypto?.subtle) return undefined;
  try {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}

export const filesApi = {
  async list(signal?: AbortSignal): Promise<AcalysFile[]> {
    const files: AcalysFile[] = [];
    let after: string | null = null;
    const cursors = new Set<string>();
    const seen = new Set<string>();
    do {
      const page: { items: AcalysFile[]; nextCursor: string | null } = await api.get(
        `/files?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`, { signal },
      );
      for (const row of page.items) {
        if (!seen.has(row.id)) { files.push(row); seen.add(row.id); }
      }
      // A cursor that repeats would loop forever; fail loudly instead of hanging the page.
      if (page.nextCursor && cursors.has(page.nextCursor)) throw new Error("File pagination did not advance.");
      after = page.nextCursor;
      if (after) cursors.add(after);
    } while (after);
    return files;
  },

  get: (id: string, signal?: AbortSignal) =>
    api.get<AcalysFile>(`/files/${encodeURIComponent(id)}`, { signal }),

  /** Reserve, then send. Resolves once the bytes are stored and ingestion is queued. */
  async upload(file: File, idempotencyKey: string): Promise<AcalysFile> {
    const checksumSha256 = await sha256Hex(file);
    const reserved = await api.postIdempotent<AcalysFileUploadTarget>("/files", {
      filename: file.name,
      contentType: file.type || "application/octet-stream",
      sizeBytes: file.size,
      ...(checksumSha256 ? { checksumSha256 } : {}),
    }, idempotencyKey);

    // The server told us where to send them; it is a path on this API, not a bucket URL.
    return api.putBinary<AcalysFile>(reserved.upload.url.replace(/^\/dashboard\/v1/, ""), file);
  },

  retry: (file: AcalysFile) =>
    api.post<AcalysFile>(`/files/${encodeURIComponent(file.id)}/ingestion/retry`),

  rename: (file: AcalysFile, name: string) =>
    api.patch<AcalysFile>(`/files/${encodeURIComponent(file.id)}`, { name }, `"${file.revision}"`),

  remove: (file: AcalysFile) => api.delete(`/files/${encodeURIComponent(file.id)}`),

  downloadUrl: (file: AcalysFile) => api.rawUrl(`/files/${encodeURIComponent(file.id)}/content`),
};
