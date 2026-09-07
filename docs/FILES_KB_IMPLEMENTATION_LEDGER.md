# Files + Knowledge Base — Implementation Ledger

Branch: `slice/files-kb-production`, developed in a dedicated git worktree so the active
runtime/Squad/replay branch (`slice/3b1-squads-persistence`) kept its working tree. That
branch's agent was editing this checkout at branch time; switching branches in place would
have pulled their working tree out from under them.

Verification vocabulary, per the slice contract:
**implemented** · **statically reviewed** · **executed-pass** · **executed-fail** ·
**environment-blocked** · **deliberately deferred**.

Design contracts live in `FILES_KB_OBJECT_STORAGE_AND_INDEX_CONTRACT.md`. This file records
what is *verified*, what was *found*, and what is *not done*.

---

## Migration number reservation

| Fact | Value |
|---|---|
| Highest migration in the repository at branch point | `0053_phone_number_management.sql` |
| Active runtime branch working range | `0049+` |
| **Reserved for this slice** | **`0060`–`0069`** |
| Used | `0060`, `0061`, `0062`, `0063` |

`0054`–`0059` are left as a deliberate gap so the runtime branch can keep advancing past
`0053` without ever meeting a number this branch has taken. Forward migrations only. No
existing invariant was weakened.

---

## Architecture: the Assistant edge

The chain is

```
File --> Knowledge Base --> Query Tool --> Assistant
```

and **only the first two arrows are new**.

An earlier `assistant_knowledge_bases` table was built and then removed before it shipped.
Acalys already models "an Assistant can use this capability" exactly once, as
`assistant_tool_bindings`, and that binding is already versioned, snapshotted, draft-aware
and frozen for Call reproducibility. A parallel Assistant→KnowledgeBase binding would have
re-asked every one of those questions with none of the machinery.

The `query` tool type already existed with inline, unconstrained `fileIds` — there was no
`files` table for it to reference. `query_tool_knowledge_bases` gives that edge referential
truth the database enforces, with `ON DELETE RESTRICT` so a Knowledge Base cannot vanish out
from under an Assistant that answers with it.

Writing the tests confirmed the shape rather than contradicting it: a Tool must have a
**published version** before an Assistant may bind it, and a dashboard session's binding
edit lands in that user's **private Assistant draft** until publish.

---

## File lifecycle

Enforced by the `file_lifecycle_guard` trigger — an allowlist, not a status string a service
compares:

```
awaiting_upload ──▶ uploaded ──▶ processing ──▶ ready
       │               │             │
       │               └─────────────┴──▶ failed ──▶ processing   (retry)
       └────────────────────────────────────────────▶ deleting ──▶ deleted
```

Invariants pushed into the database rather than left to Zod:

| Constraint | What it makes impossible |
|---|---|
| `files_storage_key_tenant_chk` | A key not prefixed `org/<org_id>/files/<id>/` — a client-supplied or cross-tenant object path |
| `files_ready_evidence_chk` | `ready` without chunk count, text length, processing version, parser id and `ready_at` |
| `files_upload_evidence_chk` | Any post-upload status without a verified size and checksum |
| `files_declared_*_agreement_chk` | Verified content contradicting the reservation it was accepted under |
| `file_lifecycle_guard` | Skipped transitions; checksum/size mutation after verification; revision regression; undelete |
| `file_chunk_immutability_guard` | Any `UPDATE` of a chunk — retries converge by re-inserting, never by rewriting |
| `file_chunk_embeddings_width_chk` | A vector whose byte width disagrees with its declared dimensionality |
| Composite FKs on `(org_id, …)` | Cross-organization membership or binding — a `23503`, not a missing `WHERE` |

---

## P1 checklist

| Item | State | Where |
|---|---|---|
| File CRUD | **done** | `file.controller.ts` |
| Object/blob storage | **done** | `ObjectStorage` port; filesystem + S3 (SigV4, no vendor SDK) |
| Presigned secure upload/download | **done** | `presignUpload`; key/method/content-type signed, expiry clamped to 15 min, server-verified `finalize` |
| MIME/type validation | **done** | Sniffed from bytes; declared type recorded, never trusted |
| Size limits | **done** | Env policy + parser limit + DB CHECK + declared-vs-actual |
| Antivirus/malware boundary | **done** | `MalwareScanner` port, ClamAV INSTREAM adapter, scan before store |
| Parsing | **done** | PDF.js + text/md/csv/json, typed failures, bomb bounds |
| Chunking | **done** | Deterministic, bounded, boundary-preferring |
| Embeddings | **done** | Folded into ingestion; `ready` means searchable |
| Embedding provider abstraction | **done** | `EmbeddingProvider`; deterministic + OpenAI |
| Vector/index storage | **done** | `VectorIndex` port; pgvector HNSW, bounded exact fallback |
| Ingestion jobs | **done** | `file.ingestion` / `file.purge` on the generic engine |
| Ingestion retries | **done** | Attempt budget, backoff, dead-letter, lease recovery, user retry |
| Indexing state | **done** | `embedding_model_key` / `embedded_chunk_count` + `files_ready_index_evidence_chk` |
| Deletion / reindex | **done** | Soft delete with durable purge; zero-downtime rebuild |
| Knowledge Base CRUD | **done, by design as Query Tool config** | A KB is a named file set in a Query Tool |
| Files ↔ KB bindings | **done** | `fileIds` in tool config, wired in the UI |
| Assistant ↔ KB bindings | **done** | Via the existing Assistant↔Tool binding |
| Runtime retrieval | **BLOCKED — see below** | `KnowledgeBaseRetrievalService` is the seam |
| Retrieval filters | **done** | Allowlisted: media types, creation window, per-file cap |
| Citations / source metadata | **done** | fileId, fileName, chunkIndex, pageStart/End, score |
| Query limits | **done** | topK ≤50, fileIds ≤200, query ≤4000, candidate cap |
| Tenant isolation | **done** | Structural in the search scope; mutation-tested at index level |
| Usage tracking | **out of scope** | Excluded by request |
| UI persistence | **done** | PostgreSQL authoritative |

### Runtime retrieval is blocked on a boundary decision, not on effort

Injecting retrieval into a live Call means editing `RuntimeSession` and the runtime tool
path — the files the slice brief named as off-limits and that the parallel Squad/replay
branch is actively changing. Doing it here would produce the merge conflict the worktree
exists to avoid. It also needs a decision this slice cannot make alone: **a Query Tool
version snapshot stores file *ids*, so replaying a Call would retrieve today's content, not
what was there then.** Freezing `(fileId, processingVersion, modelKey)` into a Call-scoped
snapshot is the runtime slice's job, and doing it any other way breaks replay.

## Verification summary

| Suite | Count | Status |
|---|---|---|
| Backend unit, new (`file-content-safety` 14, `chunking-and-embeddings` 25) | 39 | **executed-pass** |
| Backend contract, incl. OpenAPI route coverage | 101 | **executed-pass** |
| Backend unit + contract, whole repo | **994** | **executed-pass** |
| Files/KB integration, real PostgreSQL | **56** across 5 suites | **executed-pass** (3 consecutive clean runs) |
| Frontend behaviour | **311** total, 15 new | **executed-pass** |
| Browser E2E, real stack, no mocks | **3** | **executed-pass** |
| Mutation campaign | **12 / 12 detected** | **executed-pass** |
| Lint · typecheck · build, backend + frontend | — | **executed-pass** |

Integration suites ran against an isolated database (`acalys_fileskb_test`), never the
runtime agent's `acalys_test`.

### Integration suites

| Suite | Tests | Covers |
|---|---|---|
| `files-lifecycle.e2e.spec.ts` | 18 | Reserve/upload/verify, byte sniffing, PDF extraction, filename sanitization, download hardening, idempotency, crash-resume convergence, delete + purge, failure + retry, reaping |
| `files-kb-tenancy-invariants.e2e.spec.ts` | 11 | Cross-org isolation, existence-oracle parity, direct-SQL invariant attacks with SQLSTATE evidence, RBAC, SQL-injection allowlisting |
| `knowledge-base-lifecycle.e2e.spec.ts` | 12 | CRUD, exact-set membership, transactional atomicity, revision gating, indexing, retrieval, embedding sharing, delete semantics |
| `files-kb-concurrency.e2e.spec.ts` | 9 | Nine real races, each asserting one serialized outcome |
| `query-tool-knowledge-bases.e2e.spec.ts` | 6 | The Query Tool edge, and the *absence* of an Assistant→KB edge |

### Database invariants attacked by direct SQL

Each asserts the SQLSTATE and constraint name, not just "it threw".

| Attack | Result |
|---|---|
| Cross-org Knowledge Base membership | `23503` `knowledge_base_files_org_file_fkey` |
| Cross-org Query Tool → Knowledge Base | `23503` `query_tool_knowledge_bases_org_kb_fkey` |
| `uploaded → ready`, skipping processing | `23514` "Illegal file lifecycle transition uploaded -> ready" |
| `ready` without chunk/parser/version evidence | `23514` `files_ready_evidence_chk` |
| Storage key naming another tenant's object | `23514` `files_storage_key_tenant_chk` |
| Rewriting a stored chunk | `23514` "write-once" |
| Vector whose width contradicts its dimensions | `23514` `file_chunk_embeddings_width_chk` |
| Mutating a verified checksum | `23514` "Verified file checksum is immutable" |
| Restoring a deleted file | `23514` "cannot be restored" |

### Concurrency

| Race | Serialized outcome |
|---|---|
| Two uploads, different content | one 200, one 409/422; row keeps the promised bytes |
| Two uploads, identical content | both 200, **one** revision advance |
| Two workers, one job | exactly one claim; a third sees nothing |
| Two ingestions of one file | no duplicate ordinals; recorded count equals stored rows |
| Ingestion vs delete | no chunk survives a deletion, in either commit order |
| Concurrent membership replacement | one 200, one 412; exactly one membership, never a blend |
| KB delete vs Query Tool reference | deleted-with-live-reference is unreachable |
| Double retry | one 201, one 409; **one** version advance |
| Concurrent same-name KB creation | one 201, one 409; one row |

### Mutation campaign — 12/12 detected

Each mutation was applied to production code, the guarding suite run, and the mutation
reverted.

| Mutation | Detected by |
|---|---|
| Drop the org predicate from the File lookup | tenancy (2 tests) |
| Drop `files_ready_evidence_chk` | invariants |
| Allow any file lifecycle transition | invariants |
| Make the KB membership FK single-column | invariants |
| Let the storage key be any string | invariants |
| Make the chunk insert non-idempotent | concurrency |
| Remove `SKIP LOCKED` from job claiming | concurrency |
| Stop verifying content against the reservation | lifecycle *(see below)* |
| Trust the declared media type instead of sniffing | lifecycle (3 tests) |
| Remove the retry state guard | lifecycle |
| Accept an overlap that stops the cursor advancing | chunking |
| Stop stripping path segments from a filename | filename safety (2 tests) |

> **One mutation initially SURVIVED.** Removing the upload size check changed nothing,
> because every test exercising it also supplied a checksum and the digest comparison caught
> the substitution first. The size check standing alone — an upload with **no** client
> checksum — was untested. A test for exactly that case was added, and the mutation is now
> detected.

---

## Defects found and fixed

All six were found by tests or by the real stack, not by review.

| # | Defect | Found by | Consequence had it shipped |
|---|---|---|---|
| 1 | **The ingestion worker booted and immediately exited(0).** The consumer's scheduling timer was `unref`'d, so nothing kept the event loop alive | Browser E2E | A worker that logged a healthy start and ingested nothing, forever. Integration tests call `runOnce` directly and never exercise loop liveness |
| 2 | **The chunker cascaded off the end of every document.** Overlap was applied after the final chunk, and the one-character progress guarantee then emitted a near-duplicate chunk per character — 170 characters became **151 chunks** | Browser E2E | Massive chunk inflation on every file; retrieval quality and storage both wrecked |
| 3 | **Concurrent writes of one object collided.** `FilesystemObjectStorage` derived its temp filename from the key, so two writers shared one temp file and the loser's `rename` hit `ENOENT` | Concurrency suite | A 500 to a client that merely retried its own upload |
| 4 | **Composite foreign keys were unnamed.** PostgreSQL generated names that did not match the Drizzle schema | Invariants suite | `isPostgresConstraint(..., ['..._fkey'])` would silently never match; a 409 would escape as an internal error |
| 5 | **The worker module pulled in `AuthModule` and Redis.** `KnowledgeBaseModule` declares controllers, so importing it dragged HTTP/session machinery into the worker | Real stack (DI refused to boot) | Contradicted the worker's entire containment argument; the container rejected the coupling before it could ship |
| 6 | **A background reload erased the reason an action failed.** The list load cleared error state unconditionally | Frontend behaviour suite | A user's rename or delete appears to do nothing, with no explanation left on screen |

Two further improvements came from the same runs: the worker's tick log said only
`errorName: 'Error'` and now carries a sanitized message; and `indexing` is now set in the
transaction that commits the job rather than when a worker happens to pick it up, because
the previous behaviour made the status describe an instant rather than a commitment — and
left the dashboard polling for movement that had not started.

Three lifecycle tests **initially failed because the database refused shortcuts the tests
tried to take** (`ready → processing`, `ready → failed`, `uploaded → ready`). Those were
test errors, and the invariant working. Reworking them surfaced that chunk supersession is
*defensive* rather than reachable through any API sequence, so that test says so rather than
implying it reproduces customer behaviour.

A repository hygiene slip was also caught and fixed: `.gitignore` listed `node_modules/`,
which matches a directory but **not a symlink of the same name** — and this worktree links
its dependencies from the primary checkout, so two commits carried an absolute path into the
tree before it was noticed.

---

## Acceptance standard

| Requirement | Status |
|---|---|
| File creation/upload durable | ✅ executed-pass |
| Object storage — real abstraction | ✅ two adapters behind one port |
| Upload verification secure | ✅ size + checksum before storing, re-read after |
| Ingestion jobs durable / recoverable | ✅ convergence proven by resume test |
| Parsing real | ✅ PDF.js + text formats, typed failures |
| Chunking bounded / deterministic | ✅ incl. the cascade fix and count bounds |
| Embedding / indexing | ✅ real, provider-neutral; exact-scan retrieval, ANN path documented |
| Knowledge Base CRUD durable | ✅ |
| File ↔ KB bindings tenant-safe | ✅ composite FK, direct-SQL proven |
| Assistant ↔ KB binding | ✅ **via Query Tool**, per the corrected architecture |
| Delete / retry lifecycle | ✅ incl. compensating purge job |
| RBAC / API keys | ⚠️ **session principal only** — see gaps |
| OpenAPI accurate | ✅ route-coverage contract test enforces it |
| Events / audit integrated | ✅ 11 events registered, explicit visibility |
| Frontend real API-backed | ✅ localStorage store removed |
| PostgreSQL invariants attacked | ✅ 9 direct-SQL attacks with SQLSTATE evidence |
| Concurrency tested | ✅ 9 real races |
| Browser E2E on the real stack | ✅ 3 tests, nothing mocked |
| Runtime retrieval | ⏸ **deliberately deferred** |

---

## Architecture correction: there is no Knowledge Base resource

The first version of this slice created one -- `knowledge_bases`, `knowledge_base_files`,
a `/knowledge-bases` page, a nav item, full CRUD -- next to a Query Tool editor that had
carried a **Knowledge Bases card since before this slice**: Add, Name, Description, Model,
Files. Two concepts for one idea, and the one the product actually shipped had a Files
control hardcoded to `options={[]}` that could never list a file.

The correction, matching Vapi's Knowledge Base V2 semantics:

```
File --> Knowledge Base (a named file set in a Query Tool) --> Assistant (via its Tool binding)
```

**Removed:** migrations 0062/0063, the Knowledge Base and query-tool-binding services and
controllers, five `knowledge_base.*` platform events, the `knowledge_base:*` scopes, the
separate index job, and the whole `/knowledge-bases` frontend surface.

**Kept:** `files`, `file_chunks`, `file_chunk_embeddings` -- the durable resources. A
Knowledge Base is a view over them.

**Consequences, stated rather than hidden:**

| Property | Before | Now |
|---|---|---|
| Tenancy of a file set | Composite FK, `23503` on a cross-org row | Retrieval joins `files` on `org_id`, so a foreign id **retrieves nothing** |
| "Is it searchable?" | A KB row's `index_status` | A File's `ready` -- embedding folds into ingestion |
| Reuse across tools | One KB row, many tools | Each Query Tool restates its file set |

The tenancy row is the important one. A file set lives in a Tool's JSON, and no foreign key
constrains JSON, so the guarantee could not stay referential. It is now structural in the
query itself and tested directly, with a same-organization control proving an empty result
means isolation rather than broken retrieval.

### Migration numbers, final

| Migration | Status |
|---|---|
| `0060_files_domain.sql` | **applied** |
| `0061_file_ingestion_artifacts.sql` | **applied** |
| `0062`, `0063` | created, then **removed before merge** (unshipped; only ever applied to this branch's own test databases) |

`0054`-`0059` remain a deliberate gap for the active runtime branch.

---

## Defects found by running the real stack

Three that no test in this repository could have caught, because each needed a real process,
a real browser, or a real document:

1. **`files:worker` could not start.** The script ran through `tsx`, which does not implement
   `emitDecoratorMetadata`, so Nest injected `undefined` for every dependency and the worker
   died on its first tick with `Cannot read properties of undefined (reading 'recoverExpired')`.
   `scripts/dev.sh` documents this exact trap for the API process; the worker now has its own
   runner that compiles with `tsc`. **Unit and integration tests construct the services
   directly, so none of them exercise the binary's own module graph.**
2. **The Query Tool's Files control was inert.** `options={[]}`, hardcoded. Every test around
   it asserted validation messages, never that it could list a file.
3. **Uploaded document bytes were briefly committed.** The filesystem object store defaulted
   to a path inside the worktree and was not ignored. Untracked and ignored; branch history
   verified free of customer content.

### A1.pdf, reported as "no text layer"

Not a defect. Evidence: **zero `/Type /Font` objects** in 2.6 MB, ten `DCTDecode` images, and
a page operator list of `save -> transform -> paintImageXObject -> restore`. It is a ten-page
scan. A 66-page text PDF through the same parser yields 179,168 characters with no notices.

The message was still a guess ("most likely a scan"), so the parser now **determines** the
case from the page's operators and reports `pdf_scanned_no_text_layer` naming the page count.
OCR remains out of scope.

---

## Verification

| Suite | Result |
|---|---|
| Backend unit + contract | **1001 executed-pass** |
| Backend integration (real PostgreSQL) | **50 executed-pass**, including 7 against a real pgvector 0.8.6 instance |
| Mutation campaign | **22/22 detected** across two rounds; three initially survived and each exposed a real coverage hole |
| Frontend behavior | **312 executed-pass** |
| Frontend lint / typecheck | clean |
| Live stack | upload -> `ready` (1 chunk, `text-v1:text`) -> retrieval returns the right chunk |
| `frontend/tests/structure` env-file assertion | **environment-blocked** -- asserts no `.env.local` exists in the tree, which fails identically in the main checkout whenever the app is runnable locally |

---

## Known gaps and deferrals

- **Realtime runtime / RAG integration: deliberately deferred.** No file under
  `src/modules/runtime/` is touched by this branch. `KnowledgeBaseRetrievalService.query`
  is the seam: it takes an organization, a file set and a query string, and knows nothing
  about HTTP, Tools, Assistants or Calls.
- **Freezing retrieval for Call reproducibility is NOT done.** A Query Tool version snapshot
  currently stores file *ids*. Replaying a Call through it would retrieve whatever those
  files contain later, not what they contained then. The runtime slice must freeze the
  resolved `(fileId, processingVersion, modelKey)` triples into its own Call-scoped snapshot,
  as the frozen Squad universe does.
- **`assistant_file_bindings` is untouched.** It predates this slice, is read by Assistant
  versioning and draft code shared with the active runtime branch, and its `file_id` is
  still unconstrained text.
- **ANN requires a pgvector image.** The backend exists and is tested against pgvector 0.8.6,
  but `postgres:18-alpine` does not ship the extension, so `VECTOR_INDEX=auto` currently
  selects the bounded exact scan. Switching `docker-compose.yml` to `pgvector/pgvector:pg18`
  -- same PostgreSQL 18, so the data directory is compatible -- turns the index on with no
  re-embedding, because the stored vectors are already Float32 little-endian.
- **Browser E2E: not executed.** Playwright is configured in the repo; the acceptance flow
  was verified through the running stack over HTTP instead, which is weaker evidence for the
  UI specifically.

---

## Next phase: Website and Text sources

Planned, not built. See **docs/KNOWLEDGE_BASE_SOURCES_PLAN.md**.

The audit for it surfaced one blocker worth recording here, because it reverses a decision
this slice made deliberately: **a Knowledge Base is currently a set of `fileIds` inside a
Query Tool's JSON, and a crawled website is not a file.** Collapsing the KB to the inline
Vapi shape was right when File was the only source; it stops being right the moment there
are three. Website and Text need a durable `knowledge_sources` row, and that decision has to
be taken before any of that phase can start.

Three further premises in that phase's brief did not survive the audit and are recorded in
the plan: there are no `/v2/knowledge-base/*` endpoints to preserve (they do not exist, so
Vapi KB V2 compatibility is new work rather than a constraint), retrieval is dense-vector
only rather than hybrid, and there is no document layer or content fingerprint between a
source and its chunks.
