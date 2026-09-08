import { basename, extname } from "node:path";

/**
 * What Acalys is willing to ingest, and how it decides.
 *
 * The client's declared content type is recorded but never trusted for anything: parser
 * selection runs off bytes sniffed server-side after the upload lands, with the filename
 * extension used only to disambiguate formats that are byte-identical (Markdown, CSV and
 * JSON are all "some text"). A file that claims `text/plain` and contains a PDF header is
 * parsed as a PDF; a file that claims `application/pdf` and contains prose is parsed as
 * text. Neither can be steered into the wrong parser by a header.
 */

export type SupportedFormat = "text" | "markdown" | "csv" | "json" | "pdf";

export type FormatDecision =
  | { readonly supported: true; readonly format: SupportedFormat; readonly mimeType: string }
  | { readonly supported: false; readonly code: UnsupportedFormatCode; readonly mimeType: string };

/** Machine-readable and stable: the dashboard renders these, so they are contract. */
export type UnsupportedFormatCode =
  | "unsupported_format"
  | "unsupported_archive_format"
  | "unsupported_office_format"
  | "unsupported_binary_format"
  | "empty_file";

const CANONICAL_MIME: Record<SupportedFormat, string> = {
  text: "text/plain",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  pdf: "application/pdf",
};

/**
 * A display name derived from what the user uploaded, safe to render and to log.
 *
 * Path separators are dropped rather than escaped -- an uploaded name is a label, never a
 * location -- and control characters, which would corrupt a log line or a terminal, are
 * removed. The result is never used to address storage; see `buildStorageKey`.
 */
export function safeDisplayFilename(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // Strip any directory component, including Windows-style, before anything else.
  const withoutPath = basename(raw.replace(/\\/g, "/"));
  const cleaned = Array.from(withoutPath)
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  // `.` and `..` survive the steps above and are traversal segments, not names.
  if (!cleaned || cleaned === "." || cleaned === "..") return null;
  if (cleaned.length > 255) return null;
  return cleaned;
}

const MAGIC_PREFIXES: ReadonlyArray<{ bytes: readonly number[]; code: UnsupportedFormatCode }> = [
  // ZIP container. Covers docx/xlsx/pptx/odt as well as plain archives; both are refused,
  // because supporting them means shipping an unzip path and its bomb surface.
  { bytes: [0x50, 0x4b, 0x03, 0x04], code: "unsupported_archive_format" },
  { bytes: [0x50, 0x4b, 0x05, 0x06], code: "unsupported_archive_format" },
  // Legacy OLE compound file: .doc, .xls, .ppt.
  { bytes: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], code: "unsupported_office_format" },
  { bytes: [0x1f, 0x8b], code: "unsupported_archive_format" },
  { bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], code: "unsupported_archive_format" },
  { bytes: [0x89, 0x50, 0x4e, 0x47], code: "unsupported_binary_format" },
  { bytes: [0xff, 0xd8, 0xff], code: "unsupported_binary_format" },
  { bytes: [0x47, 0x49, 0x46, 0x38], code: "unsupported_binary_format" },
  { bytes: [0x7f, 0x45, 0x4c, 0x46], code: "unsupported_binary_format" },
  { bytes: [0x4d, 0x5a], code: "unsupported_binary_format" },
];

function startsWith(body: Buffer, bytes: readonly number[]): boolean {
  if (body.length < bytes.length) return false;
  return bytes.every((byte, index) => body[index] === byte);
}

/**
 * Whether these bytes are plausibly UTF-8 text.
 *
 * A NUL byte anywhere in the sample is decisive -- no text format Acalys accepts contains
 * one -- and it is also the cheapest guard against a binary blob being chunked into
 * meaningless "text". The replacement-character ratio catches the rest: a mis-declared
 * binary decodes to mostly U+FFFD, real prose to almost none.
 */
function looksLikeUtf8Text(body: Buffer): boolean {
  const sample = body.subarray(0, Math.min(body.length, 65_536));
  if (sample.includes(0x00)) return false;
  const decoded = new TextDecoder("utf-8", { fatal: false }).decode(sample);
  if (decoded.length === 0) return false;
  let replacements = 0;
  for (const character of decoded) if (character === "�") replacements += 1;
  return replacements / decoded.length < 0.02;
}

/** The extension, lowercased and without its dot. Only used to disambiguate text formats. */
export function fileExtension(filename: string): string {
  return extname(filename).replace(/^\./, "").toLowerCase();
}

export function detectFormat(body: Buffer, filename: string): FormatDecision {
  if (body.length === 0) return { supported: false, code: "empty_file", mimeType: "application/octet-stream" };

  if (startsWith(body, [0x25, 0x50, 0x44, 0x46])) {
    return { supported: true, format: "pdf", mimeType: CANONICAL_MIME.pdf };
  }
  for (const magic of MAGIC_PREFIXES) {
    if (startsWith(body, magic.bytes)) {
      return { supported: false, code: magic.code, mimeType: "application/octet-stream" };
    }
  }
  if (!looksLikeUtf8Text(body)) {
    return { supported: false, code: "unsupported_binary_format", mimeType: "application/octet-stream" };
  }

  // From here the bytes ARE text; the extension only decides which text dialect, and an
  // unrecognized extension degrades to plain text rather than being refused.
  const extension = fileExtension(filename);
  if (extension === "md" || extension === "markdown" || extension === "mdx") {
    return { supported: true, format: "markdown", mimeType: CANONICAL_MIME.markdown };
  }
  if (extension === "csv" || extension === "tsv") {
    return { supported: true, format: "csv", mimeType: CANONICAL_MIME.csv };
  }
  if (extension === "json" || extension === "jsonl" || extension === "ndjson") {
    return { supported: true, format: "json", mimeType: CANONICAL_MIME.json };
  }
  return { supported: true, format: "text", mimeType: CANONICAL_MIME.text };
}

export function unsupportedFormatMessage(code: UnsupportedFormatCode): string {
  switch (code) {
    case "empty_file": return "The uploaded file is empty.";
    case "unsupported_archive_format": return "Archives and compressed containers are not supported. Upload the documents inside them.";
    case "unsupported_office_format": return "Office documents are not supported yet. Export to PDF, Markdown or plain text.";
    case "unsupported_binary_format": return "This file is not a supported document. Supported formats are PDF, plain text, Markdown, CSV and JSON.";
    case "unsupported_format": return "This file format is not supported.";
  }
}

/** Declared content types the API accepts at initiate time. Advisory: bytes decide. */
export function isPlausibleDeclaredMimeType(value: string): boolean {
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i.test(value);
}
