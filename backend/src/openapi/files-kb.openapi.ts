import { z } from "zod";
import {
  FileListSchema,
  InitiateFileUploadSchema,
  RenameFileSchema,
} from "../modules/files/file.schemas.js";
import { QueryKnowledgeBaseSchema } from "../modules/knowledge-bases/knowledge-base.schemas.js";
import { FILE_STATUSES } from "../common/db/schema.js";

const error = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
});
const errors = {
  "401": error("Authentication required"),
  "403": error("Insufficient permissions"),
  "404": error("Not found in the current organization"),
  "422": error("Validation failed"),
};
const fileTags = { tags: ["Files"], security: [{ DashboardSession: [] }] };
const kbTags = { tags: ["Knowledge Bases"], security: [{ DashboardSession: [] }] };
const id = { name: "id", in: "path", required: true, schema: { type: "string" } };
const match = {
  name: "If-Match", in: "header", required: true,
  schema: { type: "string", pattern: '^"[1-9][0-9]*"$' },
};
const idempotency = {
  name: "Idempotency-Key", in: "header", required: true,
  schema: { type: "string", minLength: 1, maxLength: 255 },
};
const fileResponse = (description: string) => ({
  description,
  headers: { ETag: { schema: { type: "string" } } },
  content: { "application/json": { schema: { $ref: "#/components/schemas/AcalysFile" } } },
});

export const FILES_KB_PATHS: Record<string, any> = {
  "/dashboard/v1/files": {
    get: {
      ...fileTags,
      summary: "List files",
      parameters: [
        { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
        { name: "after", in: "query", schema: { type: "string", maxLength: 100 } },
        { name: "search", in: "query", schema: { type: "string", maxLength: 255 } },
        { name: "status", in: "query", schema: { type: "string", enum: [...FILE_STATUSES] } },
      ],
      responses: {
        ...errors,
        "200": {
          description: "Page of files",
          content: { "application/json": { schema: {
            type: "object", required: ["items", "nextCursor"], additionalProperties: false,
            properties: {
              items: { type: "array", items: { $ref: "#/components/schemas/AcalysFile" } },
              nextCursor: { type: ["string", "null"] },
            },
          } } },
        },
      },
    },
    post: {
      ...fileTags,
      summary: "Initiate a file upload",
      description:
        "Reserves a File and returns where to PUT its content. This does NOT upload anything: the File is created in awaiting_upload and stores no content until the returned upload URL is called. An initiated upload that is never completed expires and is reclaimed. Requires file:write. Replays return the original response for 24 hours.",
      parameters: [idempotency],
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/FileUploadInitiation" } } } },
      responses: {
        ...errors,
        "201": {
          description: "File reserved; send content to the returned upload URL",
          headers: { ETag: { schema: { type: "string" } }, Location: { schema: { type: "string" } } },
          content: { "application/json": { schema: { $ref: "#/components/schemas/AcalysFileUploadTarget" } } },
        },
        "400": error("Missing Idempotency-Key"),
        "409": error("Idempotency key reused for a different request"),
        "413": error("Declared size exceeds the configured upload limit"),
      },
    },
  },
  "/dashboard/v1/files/website": {
    post: {
      ...fileTags,
      summary: "Create a website knowledge source",
      description:
        "Creates a knowledge source from a web page. The URL's SHAPE is validated here; the page is fetched during ingestion, so an outbound request to a customer-named host never happens on the API's request path. Every destination AND every redirect target is re-checked before connecting -- scheme, literal host, DNS resolution, all resolved addresses public -- and the socket is pinned to the address that was validated, so a hostname that resolves differently a moment later cannot be reached. Redirects are never followed automatically. HTTPS-only in production. The page is fetched with no cookies, authorization or customer-supplied headers, so it can never reach something only Acalys could see. Requires file:write. Replays return the original response for 24 hours.",
      parameters: [idempotency],
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/WebsiteKnowledgeSourceInput" } } } },
      responses: {
        ...errors,
        "201": {
          description: "Website source created and queued for its first sync",
          headers: { ETag: { schema: { type: "string" } }, Location: { schema: { type: "string" } } },
          content: { "application/json": { schema: { $ref: "#/components/schemas/AcalysFile" } } },
        },
      },
    },
  },
  "/dashboard/v1/files/text": {
    post: {
      ...fileTags,
      summary: "Create a text knowledge source",
      description:
        "Creates a knowledge source from text supplied directly, for a note or a policy that was never a file. ONE step, unlike an upload: the content arrives with the request, so there is no reservation to hold open and no upload window to expire. The File is created in uploaded with its ingestion already enqueued, and reaches ready once chunked and embedded. A text source is NOT a synthetic upload -- it carries no storage key, MIME type or original filename, and the database refuses to let it claim any, so it stays distinguishable from an uploaded .txt afterwards. It therefore has no download. Requires file:write. Replays return the original response for 24 hours.",
      parameters: [idempotency],
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/TextKnowledgeSourceInput" } } } },
      responses: {
        ...errors,
        "201": {
          description: "Text source created and queued for ingestion",
          headers: { ETag: { schema: { type: "string" } }, Location: { schema: { type: "string" } } },
          content: { "application/json": { schema: { $ref: "#/components/schemas/AcalysFile" } } },
        },
      },
    },
  },
  "/dashboard/v1/files/{id}": {
    get: { ...fileTags, summary: "Get a file", parameters: [id], responses: { ...errors, "200": fileResponse("File") } },
    patch: {
      ...fileTags, summary: "Rename a file", parameters: [id, match],
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/FileRename" } } } },
      responses: {
        ...errors, "200": fileResponse("Renamed"),
        "400": error("Invalid If-Match"), "412": error("Stale revision"), "428": error("If-Match required"),
      },
    },
    delete: {
      ...fileTags,
      summary: "Delete a file",
      description:
        "Removes the File from every Knowledge Base that contains it, discards its chunks and embeddings, and queues the deletion of its stored content. Idempotent. No If-Match: deletion ends the resource rather than competing with concurrent edits of it.",
      parameters: [id],
      responses: { ...errors, "204": { description: "File deleted; stored content purge queued" } },
    },
  },
  "/dashboard/v1/files/{id}/content": {
    put: {
      ...fileTags,
      summary: "Upload file content",
      description:
        "Sends the bytes for a reserved File. The body is verified against the size and checksum the reservation declared, the media type is sniffed from the content (the declared type is recorded but never trusted), and the stored object is read back and re-verified before the File leaves awaiting_upload. Re-sending identical content is idempotent; sending different content to a File that already has some is a conflict.",
      parameters: [id],
      requestBody: { required: true, content: { "application/octet-stream": {
        schema: { type: "string", format: "binary" } } } },
      responses: {
        ...errors,
        "200": fileResponse("Content stored and ingestion queued"),
        "409": error("This file already has stored content"),
        "413": error("Body exceeds the configured upload limit"),
        "415": error("Unsupported file format, or body was not application/octet-stream"),
        "502": error("Stored content failed verification against what was uploaded"),
      },
    },
    get: {
      ...fileTags,
      summary: "Download file content",
      description:
        "Returns the stored bytes, re-verified against the recorded checksum. Always served as an attachment with X-Content-Type-Options: nosniff, because the content is customer-controlled and must never render in the dashboard origin.",
      parameters: [id],
      responses: {
        ...errors,
        "200": {
          description: "File content",
          headers: {
            "Content-Disposition": { schema: { type: "string" } },
            "X-Content-Type-Options": { schema: { type: "string" } },
          },
          content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
        },
        "409": error("This file has no stored content yet"),
        "502": error("Stored content failed its integrity check"),
      },
    },
  },
  "/dashboard/v1/files/{id}/content/finalize": {
    post: {
      ...fileTags,
      summary: "Finalize a direct-to-storage upload",
      description:
        "Completes an upload sent straight to object storage via a presigned URL. The client's claim that it uploaded is not evidence: the server reads the stored object back and applies the same gate the proxied path uses -- declared length, declared checksum, sniffed media type, malware scan -- before the File leaves awaiting_upload. Only meaningful when the initiation returned an upload of mode `direct`.",
      parameters: [id],
      responses: {
        ...errors,
        "200": fileResponse("Content verified and ingestion queued"),
        "409": error("No uploaded content was found, or the file already has content"),
        "415": error("Unsupported file format"),
        "422": error("Content contradicts the reservation, or matched a malware signature"),
        "503": error("Content could not be scanned for malware; retry"),
      },
    },
  },
  "/dashboard/v1/files/{id}/reindex": {
    post: {
      ...fileTags,
      summary: "Rebuild a ready file's chunks and vectors",
      description:
        "Re-parses, re-chunks and re-embeds a file that is already ready -- after a parser improvement, a chunk configuration change, or an embedding model change. The file stays ready and keeps answering from its current processing version while the new one is built; the switch is a single atomic update. Safe to call on a document Assistants are actively using. Idempotent while a rebuild is already in flight. Use ingestion/retry instead for a failed file.",
      parameters: [id],
      responses: {
        ...errors,
        "200": fileResponse("Rebuild queued; the file keeps serving its current version"),
        "409": error("The file is not ready, so there is nothing to rebuild"),
      },
    },
  },
  "/dashboard/v1/files/{id}/ingestion/retry": {
    post: {
      ...fileTags,
      summary: "Retry ingestion for a failed file",
      description:
        "Only a failed File can be retried. The processing version advances, so the new attempt's chunks cannot collide with the partial output of the attempt that failed.",
      parameters: [id],
      responses: {
        ...errors,
        "200": fileResponse("Ingestion re-queued"),
        "409": error("File is not in a retryable state"),
      },
    },
  },
  /**
   * There are deliberately no `/knowledge-bases` CRUD routes.
   *
   * A Knowledge Base is a named set of file ids inside a Query Tool's configuration -- the
   * shape the Tools editor already presents and the one Vapi's Knowledge Base V2 uses. It
   * is not a resource with an id, so there is nothing to create, list, patch or delete
   * here; creating one means adding a Knowledge Base card to a Query Tool, and the files it
   * contains are the durable resources documented above.
   */
  "/dashboard/v1/knowledge-base/query": {
    post: {
      ...kbTags,
      summary: "Query a Knowledge Base",
      description:
        "Retrieval over a set of files -- the same fileIds a Query Tool's Knowledge Base holds -- returning scored chunks with their source file and page provenance. POST rather than GET because the query is customer content that must not appear in a URL, an access log or browser history. Embedding vectors are never returned. Files that are not searchable are reported in unavailableFiles rather than failing the request, and a file belonging to another organization is reported identically to one that does not exist.",
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/KnowledgeBaseQuery" } } } },
      responses: {
        ...errors,
        "200": {
          description: "Scored chunks",
          content: { "application/json": { schema: { $ref: "#/components/schemas/KnowledgeBaseQueryResult" } } },
        },
      },
    },
  },
};

const fileProperties = {
  id: { type: "string", example: "file_01..." },
  name: { type: "string" },
  source: {
    type: "string", enum: ["upload", "text", "website"],
    description: "Where this source's content came from. Only an upload has an original filename, a MIME type or content to download; a text source has none of them and the database refuses to let it claim any.",
  },
  originalFilename: { type: ["string", "null"], description: "Null for a text or website source, neither of which was ever a file." },
  sourceUrl: { type: ["string", "null"], description: "For a website source, the URL the customer asked for. Never rewritten by a redirect." },
  sourceMode: { type: ["string", "null"], enum: ["single_page", null], description: "For a website source, how much of the site it covers." },
  sourceResolvedUrl: { type: ["string", "null"], description: "Where the content actually came from after redirects, so a source that quietly redirects elsewhere is visible rather than implied." },
  sourcePages: { type: ["array", "null"], items: { type: "object", additionalProperties: false, required: ["pageNumber", "url"], properties: { pageNumber: { type: "integer" }, url: { type: "string" } } }, description: "Fetched pages, aligned with the page numbers on retrieval hits so a chunk resolves back to the URL it came from." },
  sourceFetchedAt: { type: ["string", "null"], format: "date-time" },
  mimeType: { type: ["string", "null"], description: "Sniffed from the stored bytes, never the declared type. Null for a text source." },
  sizeBytes: { type: ["integer", "null"] },
  checksumSha256: { type: ["string", "null"], pattern: "^[0-9a-f]{64}$" },
  status: { type: "string", enum: [...FILE_STATUSES] },
  revision: { type: "integer", minimum: 1 },
  chunkCount: { type: ["integer", "null"] },
  textCharCount: { type: ["integer", "null"] },
  processingVersion: { type: ["integer", "null"] },
  parserId: { type: ["string", "null"] },
  embeddingModel: {
    type: ["string", "null"],
    description: "provider:model:dimensions behind this file's vectors. Null until first indexed.",
  },
  reindexing: {
    type: "boolean",
    description: "True while a rebuild is in flight. The file keeps serving its current version throughout.",
  },
  errorCode: { type: ["string", "null"], description: "Stable machine-readable ingestion failure classification." },
  errorMessage: { type: ["string", "null"], description: "Sanitized and length-bounded. Never contains document content." },
  uploadedAt: { type: ["string", "null"], format: "date-time" },
  readyAt: { type: ["string", "null"], format: "date-time" },
  createdAt: { type: "string", format: "date-time" },
  updatedAt: { type: "string", format: "date-time" },
} as const;

const fileRequired = [
  "id", "name", "source", "sourceUrl", "sourceMode", "sourceResolvedUrl", "sourcePages",
  "sourceFetchedAt", "originalFilename", "mimeType", "sizeBytes", "checksumSha256", "status", "revision",
  "chunkCount", "textCharCount", "processingVersion", "parserId", "embeddingModel", "reindexing",
  "errorCode", "errorMessage",
  "uploadedAt", "readyAt", "createdAt", "updatedAt",
];

const knowledgeBaseProperties = {
  id: { type: "string", example: "kb_01..." },
  name: { type: "string" },
  description: { type: "string" },
  status: { type: "string", enum: ["active", "deleted"] },
  revision: { type: "integer", minimum: 1 },
  fileCount: { type: "integer", minimum: 0 },
  indexStatus: { type: "string", enum: ["empty", "stale", "indexing", "ready", "failed"] },
  indexedChunkCount: { type: "integer", minimum: 0 },
  lastIndexedAt: { type: ["string", "null"], format: "date-time" },
  indexErrorCode: { type: ["string", "null"] },
  indexErrorMessage: { type: ["string", "null"] },
  embedding: {
    type: "object", additionalProperties: false,
    required: ["provider", "model", "dimensions"],
    description: "Reported, not settable. Two Knowledge Bases with different values hold incomparable vectors.",
    properties: {
      provider: { type: "string" }, model: { type: "string" },
      dimensions: { type: "integer", minimum: 8, maximum: 8192 },
    },
  },
  createdAt: { type: "string", format: "date-time" },
  updatedAt: { type: "string", format: "date-time" },
} as const;

const knowledgeBaseRequired = [
  "id", "name", "description", "status", "revision", "fileCount", "indexStatus", "indexedChunkCount",
  "lastIndexedAt", "indexErrorCode", "indexErrorMessage", "embedding", "createdAt", "updatedAt",
];

export const FILES_KB_SCHEMAS: Record<string, any> = {
  WebsiteKnowledgeSourceInput: {
    type: "object", required: ["url"], additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1, maxLength: 255, description: "Display name. Defaults to the URL's host and path." },
      url: { type: "string", maxLength: 2048, description: "A public URL with no embedded credentials and no fragment. HTTPS-only in production; plain HTTP is permitted outside production so a local fixture server can be crawled in tests without a certificate authority." },
      mode: { type: "string", enum: ["single_page"], default: "single_page", description: "How much of the site this source covers. One value today: crawl and sitemap modes widen this enum and the database CHECK together, so a mode is never accepted before a crawler honours it." },
    },
  },
  TextKnowledgeSourceInput: {
    type: "object", required: ["name", "content"], additionalProperties: false,
    properties: {
      name: { type: "string", minLength: 1, maxLength: 255, description: "Display name. Required, because unlike an upload there is no filename to fall back on." },
      content: { type: "string", minLength: 1, maxLength: 1000000, description: "The text itself. Bounded far below the extraction limit that governs how much text may be pulled out of a large PDF, because this is text a human pasted into a form. The same limit is enforced by a database CHECK, so a caller bypassing this schema cannot exceed it either." },
    },
  },
  FileUploadInitiation: z.toJSONSchema(InitiateFileUploadSchema, { io: "input" }),
  FileRename: z.toJSONSchema(RenameFileSchema, { io: "input" }),
  FileListQuery: z.toJSONSchema(FileListSchema, { io: "input" }),
  AcalysFile: {
    type: "object", additionalProperties: false,
    required: fileRequired,
    description:
      "A File. The storage key is deliberately absent from every response: it is the object's address, and returning it would turn read access to the row into the ability to name the object.",
    properties: { ...fileProperties },
  },
  AcalysFileUploadTarget: {
    type: "object", additionalProperties: false,
    required: [...fileRequired, "upload"],
    properties: {
      ...fileProperties,
      upload: {
        type: "object", additionalProperties: false,
        required: ["mode", "method", "url", "headers", "expiresAt", "finalizeUrl"],
        description:
          "Where to send the content. `proxied` is a relative Acalys path and is always available: it keeps storage credentials server-side and makes every backend behave identically, at the cost of the bytes transiting the API. `direct` is a short-lived presigned URL addressed at the object store, offered only where the backend supports one and the deployment enables it; the client MUST then call finalizeUrl, and the server verifies the stored object before the File leaves awaiting_upload. Neither mode lets the client decide the upload succeeded.",
        properties: {
          mode: { type: "string", enum: ["proxied", "direct"] },
          method: { type: "string", enum: ["PUT"] },
          url: { type: "string" },
          headers: { type: "object", additionalProperties: { type: "string" } },
          expiresAt: { type: ["string", "null"], format: "date-time" },
          finalizeUrl: { type: ["string", "null"] },
        },
      },
    },
  },
  KnowledgeBaseQuery: z.toJSONSchema(QueryKnowledgeBaseSchema, { io: "input" }),
  KnowledgeBaseQueryResult: {
    type: "object", additionalProperties: false,
    required: ["results", "scannedChunks", "truncated", "index", "unavailableFiles"],
    properties: {
      results: { type: "array", items: { $ref: "#/components/schemas/KnowledgeBaseQueryHit" } },
      scannedChunks: { type: "integer", minimum: 0 },
      truncated: {
        type: "boolean",
        description: "True when a bound stopped the search before the whole set was compared.",
      },
      index: {
        type: "string", enum: ["exact", "pgvector"],
        description: "Which backend answered. pgvector is approximate; exact compares every candidate.",
      },
      unavailableFiles: {
        type: "array",
        description: "Requested files that could not be searched. A foreign file and a nonexistent one both report not_found.",
        items: {
          type: "object", additionalProperties: false, required: ["id", "reason"],
          properties: { id: { type: "string" }, reason: { type: "string" } },
        },
      },
    },
  },
  QueryToolKnowledgeBaseSet: {
    type: "object", additionalProperties: false, required: ["knowledgeBaseIds"],
    properties: {
      knowledgeBaseIds: {
        type: "array", maxItems: 50,
        items: { type: "string", maxLength: 100, pattern: "^[A-Za-z0-9_-]+$" },
        description: "The complete set the Query Tool will reference afterwards, in order.",
      },
    },
  },
  QueryToolKnowledgeBase: {
    type: "object", additionalProperties: false,
    required: ["id", "name", "description", "indexStatus", "fileCount", "indexedChunkCount", "position"],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      description: { type: "string" },
      indexStatus: { type: "string", enum: ["empty", "stale", "indexing", "ready", "failed"] },
      fileCount: { type: "integer", minimum: 0 },
      indexedChunkCount: { type: "integer", minimum: 0 },
      position: { type: "integer", minimum: 0 },
    },
  },
  KnowledgeBaseQueryHit: {
    type: "object", additionalProperties: false,
    required: ["fileId", "fileName", "chunkIndex", "content", "score", "pageStart", "pageEnd"],
    properties: {
      fileId: { type: "string" },
      fileName: { type: "string" },
      chunkIndex: { type: "integer", minimum: 0 },
      content: { type: "string" },
      score: { type: "number", minimum: -1, maximum: 1, description: "Cosine similarity against the query." },
      pageStart: { type: ["integer", "null"] },
      pageEnd: { type: ["integer", "null"] },
    },
  },
};
