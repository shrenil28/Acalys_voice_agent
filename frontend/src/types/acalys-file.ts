/**
 * Files uploaded for assistants to search over.
 *
 * PostgreSQL is authoritative. This module holds the shape the dashboard receives and the
 * presentation helpers around it -- there is no client-side store of files any more, and
 * `localStorage` is never consulted for one.
 */

/** Mirrors the server's `files.status`; the lifecycle is enforced there, not here. */
export type AcalysFileStatus =
  | "awaiting_upload"
  | "uploaded"
  | "processing"
  | "ready"
  | "failed"
  | "deleting"
  | "deleted";

export type AcalysFile = {
  id: string;
  name: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number | null;
  checksumSha256: string | null;
  status: AcalysFileStatus;
  revision: number;
  chunkCount: number | null;
  textCharCount: number | null;
  processingVersion: number | null;
  parserId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  uploadedAt: string | null;
  readyAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AcalysFileUploadTarget = AcalysFile & {
  upload: { method: "PUT"; url: string; expiresAt: string | null };
};

/** A file the browser is still sending, which has no server row to render yet. */
export type PendingUpload = {
  clientId: string;
  name: string;
  sizeBytes: number;
  error: string | null;
};

const UNITS = ["B", "KB", "MB", "GB"];

export function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes <= 0) return "—";
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), UNITS.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 10 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${UNITS[exponent]}`;
}

/** The extension, uppercased, for the type column — falls back to the MIME subtype. */
export function fileKind(file: Pick<AcalysFile, "name" | "mimeType">): string {
  const extension = file.name.includes(".") ? file.name.split(".").pop() : "";
  if (extension) return extension.toUpperCase();
  const subtype = file.mimeType.split("/")[1];
  return subtype ? subtype.toUpperCase() : "FILE";
}

/** Whether ingestion is still moving, and the row should keep being polled. */
export function isFileSettling(file: AcalysFile): boolean {
  return file.status === "uploaded" || file.status === "processing" || file.status === "deleting";
}

/** Statuses a person reads, kept separate from the wire values the server owns. */
export const FILE_STATUS_LABELS: Record<AcalysFileStatus, string> = {
  awaiting_upload: "Awaiting upload",
  uploaded: "Queued",
  processing: "Processing",
  ready: "Ready",
  failed: "Failed",
  deleting: "Deleting",
  deleted: "Deleted",
};

/**
 * A short, human explanation for a machine-readable ingestion failure.
 *
 * The server's `errorMessage` is already sanitized and safe to show; this exists so the
 * common cases read as guidance rather than as diagnostics, and it falls through to the
 * server's own message for anything not listed.
 */
export function fileErrorHint(file: AcalysFile): string {
  switch (file.errorCode) {
    case "unsupported_archive_format":
      return "Archives are not supported. Upload the documents inside them.";
    case "unsupported_office_format":
      return "Office documents are not supported yet. Export to PDF, Markdown or plain text.";
    case "unsupported_binary_format":
      return "Not a supported document. Use PDF, plain text, Markdown, CSV or JSON.";
    case "pdf_encrypted":
      return "This PDF is password protected. Upload an unprotected copy.";
    case "pdf_no_extractable_text":
      return "This PDF has no text layer. Scanned pages are not supported.";
    case "no_extractable_text":
    case "empty_file":
      return "No text could be extracted from this file.";
    default:
      return file.errorMessage ?? "Ingestion failed.";
  }
}
