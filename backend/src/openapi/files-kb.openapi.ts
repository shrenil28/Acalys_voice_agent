import { z } from "zod";
import {
  FileListSchema,
  InitiateFileUploadSchema,
  RenameFileSchema,
} from "../modules/files/file.schemas.js";
import {
  CreateKnowledgeBaseSchema,
  QueryKnowledgeBaseSchema,
  ReplaceKnowledgeBaseFilesSchema,
  UpdateKnowledgeBaseSchema,
} from "../modules/knowledge-bases/knowledge-base.schemas.js";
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
const toolId = { name: "toolId", in: "path", required: true, schema: { type: "string" } };
const idempotency = {
  name: "Idempotency-Key", in: "header", required: true,
  schema: { type: "string", minLength: 1, maxLength: 255 },
};
const fileResponse = (description: string) => ({
  description,
  headers: { ETag: { schema: { type: "string" } } },
  content: { "application/json": { schema: { $ref: "#/components/schemas/AcalysFile" } } },
});
const kbResponse = (description: string) => ({
  description,
  headers: { ETag: { schema: { type: "string" } } },
  content: { "application/json": { schema: { $ref: "#/components/schemas/KnowledgeBase" } } },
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
  "/dashboard/v1/knowledge-bases": {
    get: {
      ...kbTags, summary: "List Knowledge Bases",
      parameters: [
        { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
        { name: "after", in: "query", schema: { type: "string", maxLength: 100 } },
        { name: "search", in: "query", schema: { type: "string", maxLength: 120 } },
      ],
      responses: {
        ...errors,
        "200": {
          description: "Page of Knowledge Bases",
          content: { "application/json": { schema: {
            type: "object", required: ["items", "nextCursor"], additionalProperties: false,
            properties: {
              items: { type: "array", items: { $ref: "#/components/schemas/KnowledgeBase" } },
              nextCursor: { type: ["string", "null"] },
            },
          } } },
        },
      },
    },
    post: {
      ...kbTags,
      summary: "Create a Knowledge Base",
      description:
        "The embedding provider, model and dimensionality are deployment configuration and are frozen onto the Knowledge Base at creation; they cannot be supplied or changed. Every member File must already be ready. Requires knowledge_base:write.",
      parameters: [idempotency],
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/KnowledgeBaseInput" } } } },
      responses: {
        ...errors,
        "201": kbResponse("Created"),
        "400": error("Missing Idempotency-Key"),
        "409": error("Name already taken, a member file is not ready, or idempotency conflict"),
      },
    },
  },
  "/dashboard/v1/knowledge-bases/{id}": {
    get: {
      ...kbTags, summary: "Get a Knowledge Base with its membership", parameters: [id],
      responses: { ...errors, "200": {
        description: "Knowledge Base",
        headers: { ETag: { schema: { type: "string" } } },
        content: { "application/json": { schema: { $ref: "#/components/schemas/KnowledgeBaseWithFiles" } } },
      } },
    },
    patch: {
      ...kbTags, summary: "Update a Knowledge Base", parameters: [id, match],
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/KnowledgeBaseUpdate" } } } },
      responses: {
        ...errors, "200": kbResponse("Updated"), "400": error("Invalid If-Match"),
        "409": error("Name already taken"), "412": error("Stale revision"), "428": error("If-Match required"),
      },
    },
    delete: {
      ...kbTags,
      summary: "Delete a Knowledge Base",
      description:
        "Member Files survive; only the membership is removed. Refused while a Query Tool still references this Knowledge Base, because an Assistant would otherwise silently lose the ability to answer with no signal that anything changed.",
      parameters: [id],
      responses: {
        ...errors,
        "204": { description: "Knowledge Base deleted; member files retained" },
        "409": error("A Query Tool still references this Knowledge Base"),
      },
    },
  },
  "/dashboard/v1/knowledge-bases/{id}/files": {
    put: {
      ...kbTags,
      summary: "Replace the complete file membership",
      description:
        "Exact-set replacement in one transaction: the body is the full list the Knowledge Base will contain afterwards. Every file must belong to the caller's organization and be ready; a request naming one unusable file applies none of it. Replacing membership marks the index stale and queues a re-index.",
      parameters: [id, match],
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/KnowledgeBaseFileSet" } } } },
      responses: {
        ...errors,
        "200": {
          description: "Membership replaced",
          headers: { ETag: { schema: { type: "string" } } },
          content: { "application/json": { schema: { $ref: "#/components/schemas/KnowledgeBaseWithFiles" } } },
        },
        "400": error("Invalid If-Match"),
        "409": error("A named file has not finished processing"),
        "412": error("Stale revision"),
        "428": error("If-Match required"),
      },
    },
  },
  "/dashboard/v1/knowledge-bases/{id}/index": {
    post: {
      ...kbTags,
      summary: "Queue a re-index",
      description:
        "Embeds any member chunks that have no vector for this Knowledge Base's model. Safe to call repeatedly: indexing is incremental and converges on current membership.",
      parameters: [id],
      responses: {
        ...errors,
        "200": kbResponse("Index queued"),
        "409": error("The Knowledge Base has no files to index"),
      },
    },
  },
  "/dashboard/v1/tools/{toolId}/knowledge-bases": {
    get: {
      ...kbTags,
      summary: "List the Knowledge Bases a Query Tool consumes",
      description:
        "The Query Tool is how a Knowledge Base reaches an Assistant: File -> Knowledge Base -> Query Tool -> Assistant. Assistants bind to Tools, never to Knowledge Bases directly.",
      parameters: [toolId],
      responses: {
        ...errors,
        "200": {
          description: "Referenced Knowledge Bases, in order",
          content: { "application/json": { schema: {
            type: "object", required: ["items"], additionalProperties: false,
            properties: { items: { type: "array", items: { $ref: "#/components/schemas/QueryToolKnowledgeBase" } } },
          } } },
        },
        "409": error("The tool is not a Query Tool"),
      },
    },
    put: {
      ...kbTags,
      summary: "Replace the Knowledge Bases a Query Tool consumes",
      description:
        "Exact-set replacement in one transaction. Every Knowledge Base must belong to the caller's organization, enforced by a composite foreign key rather than only by this check. While a Query Tool references a Knowledge Base, that Knowledge Base cannot be deleted.",
      parameters: [toolId],
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/QueryToolKnowledgeBaseSet" } } } },
      responses: {
        ...errors,
        "200": {
          description: "References replaced",
          content: { "application/json": { schema: {
            type: "object", required: ["items"], additionalProperties: false,
            properties: { items: { type: "array", items: { $ref: "#/components/schemas/QueryToolKnowledgeBase" } } },
          } } },
        },
        "409": error("The tool is not a Query Tool"),
      },
    },
  },
  "/dashboard/v1/knowledge-bases/{id}/query": {
    post: {
      ...kbTags,
      summary: "Query a Knowledge Base",
      description:
        "Retrieval preview over the indexed chunks, returning scored chunks with their source file and page provenance. POST rather than GET because the query is customer content that must not appear in a URL, an access log or browser history. Embedding vectors are never returned. An un-indexed Knowledge Base returns an empty result rather than an error.",
      parameters: [id],
      requestBody: { required: true, content: { "application/json": {
        schema: { $ref: "#/components/schemas/KnowledgeBaseQuery" } } } },
      responses: {
        ...errors,
        "200": {
          description: "Scored chunks",
          content: { "application/json": { schema: { $ref: "#/components/schemas/KnowledgeBaseQueryResult" } } },
        },
        "409": error("The Knowledge Base was indexed with a different embedding model than this deployment provides"),
      },
    },
  },
};

const fileProperties = {
  id: { type: "string", example: "file_01..." },
  name: { type: "string" },
  originalFilename: { type: "string" },
  mimeType: { type: "string", description: "Sniffed from the stored bytes, never the declared type." },
  sizeBytes: { type: ["integer", "null"] },
  checksumSha256: { type: ["string", "null"], pattern: "^[0-9a-f]{64}$" },
  status: { type: "string", enum: [...FILE_STATUSES] },
  revision: { type: "integer", minimum: 1 },
  chunkCount: { type: ["integer", "null"] },
  textCharCount: { type: ["integer", "null"] },
  processingVersion: { type: ["integer", "null"] },
  parserId: { type: ["string", "null"] },
  errorCode: { type: ["string", "null"], description: "Stable machine-readable ingestion failure classification." },
  errorMessage: { type: ["string", "null"], description: "Sanitized and length-bounded. Never contains document content." },
  uploadedAt: { type: ["string", "null"], format: "date-time" },
  readyAt: { type: ["string", "null"], format: "date-time" },
  createdAt: { type: "string", format: "date-time" },
  updatedAt: { type: "string", format: "date-time" },
} as const;

const fileRequired = [
  "id", "name", "originalFilename", "mimeType", "sizeBytes", "checksumSha256", "status", "revision",
  "chunkCount", "textCharCount", "processingVersion", "parserId", "errorCode", "errorMessage",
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
        required: ["method", "url", "expiresAt"],
        description:
          "Where to send the content. A relative Acalys path, not a presigned object URL: proxying keeps storage credentials server-side and makes the filesystem and S3 backends behave identically.",
        properties: {
          method: { type: "string", enum: ["PUT"] },
          url: { type: "string" },
          expiresAt: { type: ["string", "null"], format: "date-time" },
        },
      },
    },
  },
  KnowledgeBaseInput: z.toJSONSchema(CreateKnowledgeBaseSchema, { io: "input" }),
  KnowledgeBaseUpdate: { ...z.toJSONSchema(UpdateKnowledgeBaseSchema, { io: "input" }), minProperties: 1 },
  KnowledgeBaseFileSet: z.toJSONSchema(ReplaceKnowledgeBaseFilesSchema, { io: "input" }),
  KnowledgeBaseQuery: z.toJSONSchema(QueryKnowledgeBaseSchema, { io: "input" }),
  KnowledgeBase: {
    type: "object", additionalProperties: false,
    required: knowledgeBaseRequired,
    properties: { ...knowledgeBaseProperties },
  },
  KnowledgeBaseWithFiles: {
    type: "object", additionalProperties: false,
    required: [...knowledgeBaseRequired, "files"],
    properties: {
      ...knowledgeBaseProperties,
      files: { type: "array", items: { $ref: "#/components/schemas/KnowledgeBaseMember" } },
    },
  },
  KnowledgeBaseMember: {
    type: "object", additionalProperties: false,
    required: ["id", "name", "status", "sizeBytes", "mimeType", "chunkCount", "indexStale"],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      status: { type: "string", enum: [...FILE_STATUSES] },
      sizeBytes: { type: ["integer", "null"] },
      mimeType: { type: "string" },
      chunkCount: { type: ["integer", "null"] },
      indexStale: {
        type: "boolean",
        description: "True when the file has been re-ingested since this Knowledge Base last indexed it.",
      },
    },
  },
  KnowledgeBaseQueryResult: {
    type: "object", additionalProperties: false,
    required: ["results", "scannedChunks", "truncated"],
    properties: {
      results: { type: "array", items: { $ref: "#/components/schemas/KnowledgeBaseQueryHit" } },
      scannedChunks: { type: "integer", minimum: 0 },
      truncated: {
        type: "boolean",
        description: "True when the candidate ceiling stopped the scan before the whole corpus was compared.",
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
