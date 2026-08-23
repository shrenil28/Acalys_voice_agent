/**
 * Files uploaded for assistants to search over.
 *
 * Only metadata lives in the store — the browser's `File` contents are never
 * represented as client metadata until the object-storage upload flow is connected
 * and localStorage is the wrong place for document bytes.
 */

export type AcalysFileDraft = {
  name: string;
  /** Bytes, as reported by the browser. */
  size: number;
  mimeType: string;
};

export type AcalysFile = AcalysFileDraft & {
  id: string;
  uploadedAt: string;
};

const UNITS = ["B", "KB", "MB", "GB"];

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), UNITS.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 10 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${UNITS[exponent]}`;
}

/** The extension, uppercased, for the type column — falls back to the MIME subtype. */
export function fileKind(file: AcalysFile): string {
  const extension = file.name.includes(".") ? file.name.split(".").pop() : "";
  if (extension) return extension.toUpperCase();
  const subtype = file.mimeType.split("/")[1];
  return subtype ? subtype.toUpperCase() : "FILE";
}
