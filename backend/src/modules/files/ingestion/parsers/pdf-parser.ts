import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  DocumentParseError,
  normalizeDocumentText,
  type DocumentParser,
  type ParsedDocument,
  type ParsedPage,
  type ParserLimits,
} from "./document-parser.js";

/**
 * PDF text extraction, on Mozilla's PDF.js.
 *
 * Deliberately not hand-rolled. A structural extractor written against the file format
 * covers the easy documents and quietly fails the rest -- CID fonts with custom CMaps,
 * cross-reference streams, damaged xref tables, incremental updates -- and "quietly fails"
 * on a knowledge base means an Assistant answering from a document it only partly read.
 * PDF.js is the reference implementation for exactly this problem and is already the
 * engine behind every browser's PDF viewer, so its coverage is proven at a scale no
 * bespoke parser here would reach.
 *
 * What this module owns is the *containment* around it, and containment is the price of
 * the dependency: PDF.js allocates on its own terms inside a parse, so bounding pages and
 * characters after the fact is not enough. Hence the wall-clock ceiling below, no network
 * fetches, no font installation, and typed failures so an encrypted or image-only PDF is
 * reported as such rather than as an empty document.
 *
 * Two deployment facts this parser depends on, recorded here because they are the rest of
 * the containment story and live outside this file:
 *
 *  - Ingestion runs in the durable-job worker, never in the API process. A malicious PDF
 *    that defeats the ceilings below takes down a worker whose job the lease returns to the
 *    queue; it does not take down the control plane.
 *  - `@napi-rs/canvas` -- an optional 33 MB native dependency of pdfjs-dist -- is NOT
 *    required. It exists for rasterizing pages, which text extraction never does. Deploy
 *    images should omit it; see docs/FILES_KB_OBJECT_STORAGE_AND_INDEX_CONTRACT.md.
 */

const require = createRequire(import.meta.url);
const PDFJS_ROOT = dirname(require.resolve("pdfjs-dist/package.json"));
/**
 * Bundled resource directories, addressed on disk rather than over the network. PDF.js
 * will fetch these by URL if asked to; pointing it at the installed package means document
 * parsing performs no outbound requests at all, which is what keeps a customer-supplied
 * PDF from being able to originate traffic from inside the control plane.
 */
const STANDARD_FONT_DATA_URL = `${join(PDFJS_ROOT, "standard_fonts")}/`;
const CMAP_URL = `${join(PDFJS_ROOT, "cmaps")}/`;

/**
 * Wall-clock ceiling for one document.
 *
 * The page and character limits bound the OUTPUT; this bounds the WORK. A PDF crafted to
 * make the parser spin -- pathological font programs, adversarial object graphs -- produces
 * little output while consuming a worker indefinitely, and an ingestion lease that never
 * completes is worse than a file that fails: it blocks the retry that would dead-letter it.
 */
const PARSE_DEADLINE_MS = 120_000;

/**
 * PDF.js operator codes, looked up by name from its own `OPS` table rather than hard-coded.
 * The numbers are an internal detail that can be renumbered between releases; the names are
 * the stable contract.
 */
let operatorCodes: { image: ReadonlySet<number>; text: ReadonlySet<number> } | null = null;
function resolveOperatorCodes(pdfjs: PdfJsModule): void {
  const ops = (pdfjs as unknown as { OPS: Record<string, number> }).OPS ?? {};
  const pick = (names: readonly string[]) =>
    new Set(names.map((name) => ops[name]).filter((code): code is number => typeof code === "number"));
  operatorCodes = {
    image: pick(["paintImageXObject", "paintInlineImageXObject", "paintImageMaskXObject",
      "paintImageXObjectRepeat", "paintJpegXObject"]),
    text: pick(["showText", "showSpacedText", "nextLineShowText", "nextLineSetSpacingShowText"]),
  };
}
const IMAGE_PAINT_OPERATORS = { has: (code: number) => operatorCodes?.image.has(code) ?? false };
const TEXT_SHOWING_OPERATORS = { has: (code: number) => operatorCodes?.text.has(code) ?? false };

type PdfJsModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs");

/**
 * PDF.js is ESM-only and pulls in a large amount of code. Loading it on first use keeps it
 * out of the API process's startup path, which never parses anything -- ingestion runs in
 * the worker.
 */
let pdfjsPromise: Promise<PdfJsModule> | null = null;
function loadPdfjs(): Promise<PdfJsModule> {
  pdfjsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs");
  return pdfjsPromise;
}

export class PdfDocumentParser implements DocumentParser {
  readonly id = "pdf-pdfjs-v1";

  async parse(body: Buffer, limits: ParserLimits): Promise<ParsedDocument> {
    const pdfjs = await loadPdfjs();
    if (!operatorCodes) resolveOperatorCodes(pdfjs);
    const task = pdfjs.getDocument({
      // A copy, because PDF.js transfers ownership of the buffer it is given and would
      // otherwise detach the caller's Buffer mid-pipeline.
      data: new Uint8Array(body),
      // No font installation: a PDF is untrusted input and text extraction needs no
      // rendered glyphs. Script evaluation is not disabled here because PDF.js 6 removed
      // the eval path entirely -- the option no longer exists to set.
      disableFontFace: true,
      useSystemFonts: false,
      useWorkerFetch: false,
      standardFontDataUrl: STANDARD_FONT_DATA_URL,
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      // Damaged documents are common and usually still readable. Failing the whole file on
      // the first bad object would reject PDFs that every viewer opens.
      stopAtErrors: false,
      verbosity: 0,
    });

    const deadline = new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new DocumentParseError("pdf_parse_timeout", "The PDF took too long to parse.", false)),
        PARSE_DEADLINE_MS,
      );
      // The worker must be able to exit while a parse is outstanding.
      timer.unref?.();
    });

    try {
      const document = await Promise.race([
        task.promise.catch((error: unknown) => {
          throw classifyPdfError(pdfjs, error);
        }),
        deadline,
      ]);

      const pageCount = document.numPages;
      if (!Number.isInteger(pageCount) || pageCount <= 0) {
        throw new DocumentParseError("pdf_no_pages", "No readable pages were found in this PDF.");
      }

      const readablePages = Math.min(pageCount, limits.maxPdfPages);
      const notices: string[] = [];
      if (pageCount > readablePages) {
        notices.push(`Only the first ${readablePages} of ${pageCount} pages were parsed.`);
      }

      const boundaries: ParsedPage[] = [];
      const segments: string[] = [];
      let offset = 0;
      let emptyPages = 0;
      let truncated = false;

      for (let pageNumber = 1; pageNumber <= readablePages; pageNumber += 1) {
        const pageText = normalizeDocumentText(await Promise.race([this.readPage(document, pageNumber), deadline]));
        if (pageText.length === 0) {
          emptyPages += 1;
          continue;
        }
        const separator = segments.length === 0 ? "" : "\n\n";
        const startOffset = offset + separator.length;
        const endOffset = startOffset + pageText.length;
        if (endOffset > limits.maxCharacters) {
          truncated = true;
          break;
        }
        segments.push(separator + pageText);
        boundaries.push({ pageNumber, startOffset, endOffset });
        offset = endOffset;
      }

      if (truncated) notices.push(`Document truncated to the ${limits.maxCharacters} character parsing limit.`);
      if (emptyPages > 0) notices.push(`${emptyPages} page(s) had no text layer and were skipped.`);

      const text = segments.join("");
      if (text.length === 0) {
        /**
         * Say WHICH kind of unreadable this is, rather than guessing.
         *
         * "Most likely a scan" was a hedge, and a customer who uploaded a real document
         * deserves better than a maybe. A scanned PDF is definitively identifiable -- its
         * pages draw an image and the file declares no fonts -- so the diagnostic below
         * determines it and says so, and only falls back to the vaguer message when the
         * page genuinely is neither.
         */
        throw await this.classifyEmptyExtraction(document, readablePages);
      }

      return { parserId: this.id, text, pages: boundaries, notices };
    } finally {
      // Releases the worker and the document's cached page data. Without this the parsed
      // document stays resident for the life of the worker process.
      await task.destroy().catch(() => {});
    }
  }

  /**
   * Works out why a PDF produced no text, by looking at what its pages actually draw.
   *
   * Only runs when extraction already came back empty, and only over the first few pages,
   * so the operator lists it builds are bounded work on a file that has otherwise failed.
   */
  private async classifyEmptyExtraction(
    document: PdfDocumentProxyLike,
    readablePages: number,
  ): Promise<DocumentParseError> {
    let imageOnlyPages = 0;
    let inspected = 0;
    const sampleSize = Math.min(readablePages, 3);

    for (let pageNumber = 1; pageNumber <= sampleSize; pageNumber += 1) {
      try {
        const page = await document.getPage(pageNumber);
        const operators = await page.getOperatorList?.();
        if (!operators) break;
        inspected += 1;
        // A page whose entire operator list paints images and nothing else has no text to
        // find -- there is no text-showing operator for an extractor to read.
        const paintsImage = operators.fnArray.some((op) => IMAGE_PAINT_OPERATORS.has(op));
        const showsText = operators.fnArray.some((op) => TEXT_SHOWING_OPERATORS.has(op));
        if (paintsImage && !showsText) imageOnlyPages += 1;
        page.cleanup?.();
      } catch {
        break;
      }
    }

    if (inspected > 0 && imageOnlyPages === inspected) {
      return new DocumentParseError(
        "pdf_scanned_no_text_layer",
        `This PDF is a scanned document: its ${readablePages} page(s) contain images rather than text. `
        + "Acalys does not run OCR, so there is nothing to index. Upload a text-based PDF, or run OCR on this one first.",
      );
    }
    return new DocumentParseError(
      "pdf_no_extractable_text",
      "This PDF has no extractable text layer, so there is nothing to index.",
    );
  }

  /**
   * One page's text, with PDF.js's own line breaks preserved.
   *
   * `hasEOL` is the extractor's judgement about where a visual line ended; reconstructing
   * that from item coordinates instead would be a worse copy of work it already did, and
   * line structure is what makes a retrieved chunk readable.
   */
  private async readPage(document: PdfDocumentProxyLike, pageNumber: number): Promise<string> {
    let page: PdfPageProxyLike;
    try {
      page = await document.getPage(pageNumber);
    } catch {
      // One unreadable page in a damaged document contributes nothing; the rest still parse.
      return "";
    }
    try {
      const content = await page.getTextContent();
      let out = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        out += item.str;
        if (item.hasEOL) out += "\n";
      }
      return out;
    } catch {
      return "";
    } finally {
      page.cleanup?.();
    }
  }
}

/**
 * Structural types for the two PDF.js proxies used above.
 *
 * Declared locally rather than imported: PDF.js ships its public types through the DOM lib,
 * which this backend's `tsconfig` deliberately does not include. These describe exactly the
 * surface consumed here, so a breaking change upstream is a compile error rather than a
 * runtime surprise.
 */
type PdfTextItemLike = { readonly str: string; readonly hasEOL: boolean };
type PdfPageProxyLike = {
  getTextContent(): Promise<{ readonly items: ReadonlyArray<PdfTextItemLike | object> }>;
  /** Present on a real page proxy; optional here so the empty-extraction probe can skip it. */
  getOperatorList?: () => Promise<{ readonly fnArray: ReadonlyArray<number> }>;
  cleanup?: () => void;
};
type PdfDocumentProxyLike = { readonly numPages: number; getPage(n: number): Promise<PdfPageProxyLike> };

/** Turns a PDF.js failure into a stable code the dashboard and the job consumer can act on. */
function classifyPdfError(pdfjs: PdfJsModule, error: unknown): DocumentParseError {
  if (error instanceof pdfjs.PasswordException) {
    return new DocumentParseError("pdf_encrypted", "This PDF is password protected. Upload an unprotected copy.");
  }
  if (error instanceof pdfjs.InvalidPDFException) {
    return new DocumentParseError("pdf_malformed", "This file is not a readable PDF.");
  }
  // Anything else is an extraction fault rather than a property of the document, so it is
  // retryable: a transient allocation failure should not permanently fail a valid file.
  return new DocumentParseError("pdf_parse_failed", "The PDF could not be parsed.", true);
}
