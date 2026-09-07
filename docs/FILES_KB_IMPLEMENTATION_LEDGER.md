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

## Known gaps and deferrals

Stated plainly rather than implied.

1. **Runtime / RAG integration: deliberately deferred.** No file under
   `src/modules/runtime/` is touched. `KnowledgeBaseRetrievalService.query` is the seam the
   later slice consumes — it takes an organization, a Knowledge Base and a query string and
   knows nothing about HTTP, Assistants, Calls or the realtime runtime.

2. **API-key principals are not exercised by tests.** The Files and Knowledge Base
   controllers use `SessionAuthGuard`, so they are dashboard-only surfaces; the scopes
   (`file:read/write`, `knowledge_base:read/write`) exist and `principalHasPermission`
   handles API keys, but no public Bearer route was added and no test covers an API-key
   principal against these endpoints. **Classified: implemented, not verified.**

3. **`assistant_file_bindings` is not migrated onto the new `files` table.** It predates
   this slice, its `file_id` is unconstrained text, and it is read by Assistant versioning
   and draft code shared with the active runtime branch. Adding a composite FK would either
   reject historical rows or need `NOT VALID`. It belongs to a slice that owns the Assistant
   snapshot path.

4. **The Query Tool's inline `configuration.query.knowledgeBases` is not yet derived from
   `query_tool_knowledge_bases`.** The new table is the referential authority and is what
   Knowledge Base deletion consults; the legacy inline array remains as the Tools module
   writes it. Reconciling them means editing the Tool draft/publish machinery, which the
   runtime branch also touches. **Deliberately deferred to avoid the merge conflict.**

5. **Runtime reproducibility freeze is specified, not built.** A Tool version snapshot
   currently captures `configuration`. For a replayed Call to retrieve what it retrieved
   originally, the later slice must freeze the resolved retrieval identity —
   `(knowledge_base_id, revision, model_key, index_version, and each member file's
   processing_version)` — into its own Call-scoped snapshot, as the frozen Squad universe
   does. Migration `0063` records this requirement in SQL comments.

6. **Query-plan evidence not captured.** Indexes were designed for the listed access paths
   (`files_org_live_idx`, `files_org_status_idx`, `knowledge_base_files_org_kb_idx`,
   `file_chunk_embeddings_org_model_idx`, and the partial reaper indexes), but no `EXPLAIN`
   output was collected at realistic cardinality. **Classified: implemented, not verified.**

7. **S3 adapter is statically reviewed, not executed.** No S3-compatible endpoint was
   available. The filesystem adapter is exercised by every test; `S3ObjectStorage`'s SigV4
   signing has not run against a real gateway. **Classified: environment-blocked.**

8. **pgvector is unavailable on the target PostgreSQL 18.6**, so retrieval is an exact
   bounded scan rather than ANN. Vectors are stored in pgvector's wire format so they
   migrate without re-embedding. **Classified: deliberate, documented — a stated scale
   ceiling, not a correctness gap.**

9. **URL / remote-source ingestion was not added**, so no SSRF surface was introduced on the
   ingestion path. The only outbound call is to the operator-configured embedding endpoint,
   which is held to the standard public-HTTPS egress rules.

---

## Confirmation: the runtime spine was not modified

No file under `src/modules/runtime/`, and no Call, Squad, replay, arrival, handoff, telephony
or provider-credential file, appears in this branch's diff.

The only shared files touched are additive: `schema.ts` (new tables appended),
`event-catalog.ts` (new events appended), `permissions.ts` (new scopes appended), `ids.ts`
(two prefixes), `env.ts` (new configuration block), `app.module.ts` (two module imports),
`main.ts` and the integration harness (one shared body-parser registration), and
`run-auth-e2e.sh` (starts the ingestion worker).
