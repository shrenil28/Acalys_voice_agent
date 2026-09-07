import type { SupportedFormat } from "../../file-content.js";
import {
  DocumentParseError,
  normalizeDocumentText,
  type DocumentParser,
  type ParsedDocument,
  type ParserLimits,
} from "./document-parser.js";

/**
 * Plain text, Markdown, CSV and JSON.
 *
 * They share a parser because they share a job: decode UTF-8 strictly and normalize. What
 * differs is only how much structure is worth preserving, and for retrieval the answer is
 * "the text as written" -- rewriting Markdown into prose or flattening JSON into sentences
 * would make a retrieved chunk stop matching what the customer can see in their document.
 *
 * JSON gets one structural concession: it is re-serialized with indentation, so a chunk
 * boundary lands on a line break rather than mid-token.
 */
export class TextDocumentParser implements DocumentParser {
  /** Includes the dialect, so a stored `parser_id` says exactly what produced the text. */
  readonly id: string;

  constructor(private readonly format: SupportedFormat) {
    this.id = `text-v1:${format}`;
  }

  async parse(body: Buffer, limits: ParserLimits): Promise<ParsedDocument> {
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      throw new DocumentParseError("text_not_utf8", "The file is not valid UTF-8 text.");
    }

    const notices: string[] = [];
    const source = this.format === "json" ? this.reindentJson(decoded, notices) : decoded;

    let text = normalizeDocumentText(source);
    if (text.length === 0) {
      throw new DocumentParseError("no_extractable_text", "The file contains no extractable text.");
    }
    if (text.length > limits.maxCharacters) {
      text = text.slice(0, limits.maxCharacters);
      notices.push(`Document truncated to the ${limits.maxCharacters} character parsing limit.`);
    }

    return { parserId: this.id, text, pages: [], notices };
  }

  /**
   * Pretty-print JSON so chunk boundaries fall between lines.
   *
   * Depth is bounded before serializing: a deeply nested structure is cheap to upload and
   * expensive to walk, and `JSON.stringify` over a 50,000-deep array is a stack overflow
   * that would kill the worker rather than fail the file. Invalid JSON is not an error --
   * a `.json` extension over something else is common, and the text is still ingestible.
   */
  private reindentJson(source: string, notices: string[]): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      notices.push("File was not valid JSON; ingested as plain text.");
      return source;
    }
    if (jsonDepth(parsed, 0, MAX_JSON_DEPTH) > MAX_JSON_DEPTH) {
      notices.push("JSON nesting exceeded the supported depth; ingested as plain text.");
      return source;
    }
    try {
      return JSON.stringify(parsed, null, 2) ?? source;
    } catch {
      notices.push("JSON could not be re-serialized; ingested as plain text.");
      return source;
    }
  }
}

const MAX_JSON_DEPTH = 64;

/** Depth of a parsed JSON value, short-circuiting as soon as `limit` is exceeded. */
export function jsonDepth(value: unknown, depth: number, limit: number): number {
  if (depth > limit) return depth;
  if (Array.isArray(value)) {
    let deepest = depth;
    for (const item of value) {
      deepest = Math.max(deepest, jsonDepth(item, depth + 1, limit));
      if (deepest > limit) return deepest;
    }
    return deepest;
  }
  if (value !== null && typeof value === "object") {
    let deepest = depth;
    for (const item of Object.values(value as Record<string, unknown>)) {
      deepest = Math.max(deepest, jsonDepth(item, depth + 1, limit));
      if (deepest > limit) return deepest;
    }
    return deepest;
  }
  return depth;
}
