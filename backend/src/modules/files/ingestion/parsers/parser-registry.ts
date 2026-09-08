import type { SupportedFormat } from "../../file-content.js";
import type { DocumentParser } from "./document-parser.js";
import { PdfDocumentParser } from "./pdf-parser.js";
import { TextDocumentParser } from "./text-parser.js";

/**
 * Format -> parser. The only place the mapping exists, so parser selection cannot differ
 * between the ingestion consumer and anything that later reasons about a file's parser id.
 *
 * The format argument comes from `detectFormat`, which reads bytes. Nothing here consults a
 * declared content type or an extension, so a header cannot route a document to a parser.
 */
const PDF_PARSER = new PdfDocumentParser();
const TEXT_PARSERS: Record<Exclude<SupportedFormat, "pdf">, DocumentParser> = {
  text: new TextDocumentParser("text"),
  markdown: new TextDocumentParser("markdown"),
  csv: new TextDocumentParser("csv"),
  json: new TextDocumentParser("json"),
};

export function parserForFormat(format: SupportedFormat): DocumentParser {
  return format === "pdf" ? PDF_PARSER : TEXT_PARSERS[format];
}

/** Every parser id this build can produce. Used by the contract test that pins them. */
export function knownParserIds(): readonly string[] {
  return [PDF_PARSER.id, ...Object.values(TEXT_PARSERS).map((parser) => parser.id)];
}
