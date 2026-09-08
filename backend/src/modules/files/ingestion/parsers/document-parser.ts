/**
 * The parser boundary: bytes in, one canonical document out.
 *
 * Every format collapses to the same representation -- normalized text plus optional page
 * boundaries -- so chunking, embedding and retrieval never learn what a file originally
 * was. Adding a format is a new {@link DocumentParser}; nothing downstream changes.
 */

export type ParsedPage = {
  /** 1-based, as a reader would count it. */
  readonly pageNumber: number;
  /** Character offsets into the parsed text, so a chunk can be attributed to a page. */
  readonly startOffset: number;
  readonly endOffset: number;
};

export type ParsedDocument = {
  readonly parserId: string;
  readonly text: string;
  readonly pages: readonly ParsedPage[];
  /** Non-fatal observations worth surfacing (truncation, partially extractable pages). */
  readonly notices: readonly string[];
};

export type ParserLimits = {
  readonly maxCharacters: number;
  readonly maxPdfPages: number;
};

/**
 * A failure the parser can describe precisely. `retryable` separates "this document will
 * never parse" from "this attempt failed for a reason that may not recur", which is what
 * the ingestion consumer uses to decide between dead-lettering and backing off.
 */
export class DocumentParseError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "DocumentParseError";
  }
}

/**
 * Asynchronous because the PDF parser is: PDF.js is an async API, and forcing it to look
 * synchronous here would mean blocking the worker's event loop for the whole extraction.
 */
export interface DocumentParser {
  readonly id: string;
  parse(body: Buffer, limits: ParserLimits): Promise<ParsedDocument>;
}

/**
 * Control characters that cannot survive into a `text` column, or that would corrupt a log
 * line. Tab and newline are deliberately absent: they are document structure.
 *
 * Built from escapes rather than written as a literal so the source file itself stays free
 * of the bytes it exists to remove.
 */
const STRIPPED_CONTROL_CHARACTERS = new RegExp(
  "[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]",
  "g",
);

/**
 * Normalization applied to every parser's output, so two formats carrying the same prose
 * produce the same chunks.
 *
 * Line endings collapse to `\n`; control characters are dropped here rather than at insert
 * time, because failing a `text` insert at the very end of an expensive pipeline turns a
 * malformed byte into a retry loop; runs of blank lines collapse to one, which keeps a
 * chunk budget from being spent on whitespace.
 */
export function normalizeDocumentText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(STRIPPED_CONTROL_CHARACTERS, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
