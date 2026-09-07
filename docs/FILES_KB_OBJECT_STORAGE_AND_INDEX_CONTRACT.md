# Files/KB — object storage, parsing, ingestion and index contracts

Operational reference for the Files + Knowledge Base control plane. Companion to
`FILES_KB_IMPLEMENTATION_LEDGER.md`, which records what is verified.

---

## 1. Object storage contract

`ObjectStorage` (`src/modules/files/storage/object-storage.ts`) is the only way File content
is read or written. Four operations — `put`, `get`, `head`, `delete` — over an opaque key.

### Key derivation

```
org/<org_id>/files/<file_id>/<128 bits of hex entropy>
```

Produced **only** by `buildStorageKey`. Three independent layers keep it honest:

| Layer | What it stops |
|---|---|
| `buildStorageKey` rejects unsafe identifier segments | A key built from anything but ULID-shaped ids |
| `files_storage_key_tenant_chk` recomputes the prefix from the row's own `org_id`/`id` | Storing a key that addresses another tenant's object — even by direct SQL |
| `assertSafeStorageKey` in every adapter | A caller-supplied string reaching a backend at all |

The random suffix matters where key knowledge is a step towards access — a mis-scoped bucket
policy, or a presigned URL minted from a leaked file id. Knowing a file id is not enough.

**The storage key is never returned by any API.** It is absent from `presentFile`, and an
integration test asserts no response body contains it.

### Adapters

| | `FilesystemObjectStorage` | `S3ObjectStorage` |
|---|---|---|
| Use | Development, tests, single-node with durable disk | AWS S3, Cloudflare R2, MinIO, Ceph |
| Atomicity | Write to a per-call temp file, then `rename` | S3 PUT is atomic |
| Integrity | `head` re-reads content and hashes it | `x-amz-content-sha256` on write; `head` hashes what is read back |
| Containment | Resolved path re-checked against the root | Redirects refused; response reads bounded by `FILE_MAX_UPLOAD_BYTES` |

The S3 adapter signs SigV4 over `fetch` rather than pulling a vendor SDK — about a hundred
lines, no vendor client leaking into domain code, and "S3-compatible" stays a configuration
choice rather than a dependency choice.

> **The temp filename must be per call, not derived from the key.** Deriving it from the key
> made two concurrent writes of the same object share one temp file; both wrote it, both
> renamed, and the loser hit `ENOENT`, surfacing as a 500 to a client that had merely retried
> its own upload.

### Upload flow

Proxied, not presigned:

1. `POST /dashboard/v1/files` reserves the row (`awaiting_upload`) and returns the path to
   PUT to. **Issuing it is not a claim that anything was received.**
2. `PUT /dashboard/v1/files/{id}/content` verifies declared size and checksum **before**
   storing, sniffs the media type from bytes, stores, then re-reads the stored object and
   compares it to what arrived. Only then does the File leave `awaiting_upload`.

Presigning was rejected: only one of the two supported backends can produce a presigned URL,
it hands a browser a credential-bearing URL addressed at the bucket, and it moves size and
type verification somewhere Acalys does not control.

Abandoned reservations are reclaimed by `reapAbandonedUploads` after
`FILE_UPLOAD_WINDOW_SECONDS`. A failed commit deletes its own object before returning, so a
crash cannot leave a durable orphan.

---

## 2. Parsing contract

| Format | Parser | Notes |
|---|---|---|
| PDF | `pdf-pdfjs-v1` | Mozilla PDF.js 6.3.289 (Apache-2.0) |
| Plain text / Markdown / CSV | `text-v1:<dialect>` | Strict UTF-8, normalized |
| JSON | `text-v1:json` | Re-indented so chunk breaks land on line boundaries |

**Selection runs on sniffed bytes.** The declared content type is recorded in
`declared_mime_type` and never consulted; the filename extension only disambiguates text
dialects. A PDF named `.txt` parses as a PDF; prose named `.pdf` parses as text.

Refused, with stable machine-readable codes the dashboard renders:
`unsupported_archive_format` (ZIP, and therefore docx/xlsx/pptx), `unsupported_office_format`
(legacy OLE), `unsupported_binary_format`, `empty_file`.

### PDF.js containment

The dependency is paid for with containment, because PDF.js allocates on its own terms:

- **`PARSE_DEADLINE_MS` (120 s)** races both document load and every page read. Page and
  character limits bound the *output*; this bounds the *work*. A PDF crafted to make the
  parser spin produces little output while consuming a worker indefinitely, and an ingestion
  lease that never completes is worse than a file that fails.
- **No network.** `standardFontDataUrl` and `cMapUrl` point at the installed package on
  disk, so parsing a customer document originates no outbound traffic.
- **`disableFontFace`, no eval.** PDF.js 6 removed the eval path that CVE-2024-4367 abused;
  the version pin is part of the mitigation.
- **Worker process only.** A document that defeats these limits kills a worker whose lease
  returns its job to the queue — not the control plane.
- **`@napi-rs/canvas` is not required.** pdfjs-dist declares it as a 33 MB optional native
  dependency for rasterizing pages, which text extraction never does. Extraction is verified
  working with it deleted. **Deploy images should install with it omitted.**

Not covered, and reported rather than silently empty: encrypted PDFs (`pdf_encrypted`),
scans with no text layer (`pdf_no_extractable_text`), unreadable files (`pdf_malformed`).

---

## 3. Ingestion job contract

Reuses `DurableJobService`. No second queue exists.

| Kind | Payload | Max attempts | Purpose |
|---|---|---|---|
| `file.ingestion` | `{ fileId }` | `FILE_INGESTION_MAX_ATTEMPTS` (5) | Parse, chunk, mark ready |
| `file.purge` | `{ fileId }` | 10 | Delete stored content, close the File out |
| `knowledge_base.index` | `{ knowledgeBaseId }` | 5 | Embed member chunks |

Jobs are inserted **inside the caller's transaction**, not through `DurableJobService.enqueue`
(which opens its own): a job that committed while its cause rolled back would process a state
that never existed.

### Convergence

A worker that dies mid-pipeline is the design centre:

- Claiming a File fixes a **processing version**. A resumed attempt keeps the same version,
  so it rewrites its own partial output rather than layering a second copy over it.
- Chunk rows are write-once (`file_chunk_immutability_guard`) and keyed
  `(file, version, ordinal)`. Re-insertion is `ON CONFLICT DO NOTHING`; a trailing delete
  removes ordinals beyond the new count, so a shorter second parse cannot leave the tail of a
  longer first one behind.
- `ready` is written in the same transaction as the chunk count, and the database refuses
  `ready` without it.

**The last retryable attempt must close the File out itself.** `reportFailure` dead-letters
the job when the budget is spent, but the File would still sit in `processing` — the queue
having given up while the resource claims to be working, with nothing left to correct it.
`markExhausted` handles that.

> **The consumer's scheduling timer must not be `unref`'d.** It is the only thing keeping the
> worker process alive: no server socket, and a lazily-connecting database pool. Unref'ing it
> made the worker boot, log that it had started, and `exit(0)` before its first tick — a
> process that looked healthy in every log and ingested nothing.

### Deletion, which cannot be atomic

Database and object store cannot commit together, so the order makes every crash point
recoverable:

1. One transaction: drop KB memberships, delete chunks (embeddings cascade), mark member
   Knowledge Bases stale, set `deleting` + `deleted_at`, queue the purge.
2. Purge job: delete the object, then `deleting → deleted`.

Storage first, then the row, and never the reverse: marking `deleted` while the object
survived would leave a permanent orphan nothing looks for again. A File stuck in `deleting`
is visible through `files_pending_purge_idx`.

---

## 4. Chunking contract

Deterministic by construction — no clock, no randomness, no state outside its arguments.
Boundary preference: paragraph → sentence → whitespace.

`normalizeChunkConfig` **rejects** `overlap * 2 >= target` rather than clamping it: that
configuration stops the cursor advancing and turns a settings value into a million-row insert.

> **A chunk that reaches the end of the document ends the loop.** Overlap means something
> only *between* chunks; applying it after the last one steps back into covered text, and the
> single-character progress guarantee then emits one near-duplicate chunk per character. A
> 170-character document produced 151 chunks that way, and every document got the same
> cascade off its final chunk. `minimumChunkStride` exists so tests can bound the count
> rather than only assert the chunks are individually well-formed.

---

## 5. Index contract

**pgvector is not available on the target PostgreSQL** (18.6; `pg_available_extensions` lists
only `pgcrypto`, `pg_trgm`, `uuid-ossp`). This is the decisive constraint, and the design
states its consequences rather than hiding them.

- Vectors are stored as `bytea`, Float32 little-endian, with
  `octet_length(embedding) = dimensions * 4` as a database CHECK. That is pgvector's wire
  format, so an ANN backend can adopt them **without re-embedding a single document**.
- Retrieval is an **exact scan** with a bounded top-K, paging candidates so memory is
  O(batch + K) rather than O(corpus). `MAX_CANDIDATE_CHUNKS` (50,000) caps work per query and
  the response reports `truncated` when the cap stopped the scan.
- Results are exact, not approximate. At preview and small-corpus scale that is better than
  an ANN index, not worse. The path to scale is a pgvector adapter behind
  `KnowledgeBaseRetrievalService.query`, which is where the runtime slice will consume it.

Embeddings are keyed `(file, version, ordinal, model_key)` — **not** by Knowledge Base — so
two Knowledge Bases over the same documents and model share one set of vectors and the second
costs nothing to index. `model_key` is `provider:model:dimensions`; a Knowledge Base freezes
it at creation, and querying one indexed under a different model is a 409 rather than
confident nonsense from comparing incompatible vector spaces.

`indexing` is set in the same transaction that commits the job, not when a worker picks it up.
It is a claim about durable state: the work is committed, so it will happen. Leaving the row
`stale` until a worker happened to start made the status describe an instant rather than a
commitment, and a dashboard watching for movement saw none because nothing was moving yet.

### Embedding providers

| | `deterministic` | `openai` |
|---|---|---|
| What | Normalized hashed word-bigram bag | OpenAI-compatible `/embeddings` |
| Real? | **Yes** — retrieval genuinely works and ranks. Lexical, not semantic | Yes |
| Use | Development, tests, air-gapped evaluation | Production |

The deterministic provider exists so development and the test suite exercise the *same*
retrieval path production does, rather than a mock of it.

Outbound embedding calls follow the same egress rules as every other Acalys outbound path:
public HTTPS enforced at construction, bounded timeout, bounded response, redirects refused
(a redirect could send the `Authorization` header to an unvalidated host), and the provider's
error body never read into a message — it can echo the submitted text, which is customer
document content. The endpoint is operator configuration; there is no per-Knowledge-Base
"bring your own URL", so this is not an SSRF primitive.

---

## 6. Operational notes

### Processes

| Process | Command | Carries |
|---|---|---|
| API | `npm start` | HTTP, auth, sessions. **Never parses a document** |
| Ingestion worker | `npm run files:worker:start` | `FilesWorkerModule` only — no controllers, no auth, no Redis |

The worker imports `KnowledgeBaseCoreModule`, not `KnowledgeBaseModule`: the latter declares
controllers and therefore pulls `AuthModule`, session guards and Redis into a process whose
entire safety argument is that it carries none of them. The container refused to boot on an
unresolvable `RedisService` until that split existed — the DI graph rejecting exactly the
coupling being prevented.

Scale by running more workers. Claiming is `FOR UPDATE SKIP LOCKED` with database-clock lease
authority, so instances never need to know about each other.

### Runbook

| Symptom | Where to look | Action |
|---|---|---|
| Files stuck in `uploaded` | Is a worker running? `files_worker_started` in its log | Start a worker |
| Files stuck in `processing` | `durable_jobs` where `kind='file.ingestion'` and `state='leased'` | Expired leases self-recover via `recoverExpired`; a repeatedly failing file dead-letters and the File becomes `failed` |
| Files stuck in `deleting` | `files_pending_purge_idx` | The purge job is retrying; check object-storage reachability |
| Knowledge Base stuck `indexing` | `durable_jobs` where `kind='knowledge_base.index'` | Same; exhaustion marks the KB `failed` with a code |
| `KNOWLEDGE_BASE_MODEL_MISMATCH` on query | `knowledge_bases.model_key` vs `EMBEDDING_*` | The deployment's model changed. Create a new Knowledge Base; vectors are not comparable across model keys |

### Never logged

Document body, chunk text, storage keys, credentials, `Authorization` headers, embedding
provider keys. Diagnostics are sanitized and length-bounded (`sanitizeDiagnosticMessage`);
audit metadata carries identifiers and counts only.
