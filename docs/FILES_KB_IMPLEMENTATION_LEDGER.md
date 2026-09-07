# Files + Knowledge Base — Implementation Ledger

Branch: `slice/files-kb-production`, developed in a dedicated git worktree so the active
runtime/Squad/replay branch (`slice/3b1-squads-persistence`) keeps its working tree.

Verification vocabulary used throughout, per the slice contract:
**implemented** · **statically reviewed** · **executed-pass** · **executed-fail** ·
**environment-blocked** · **deliberately deferred**.

---

## Migration number reservation

| Fact | Value |
|---|---|
| Highest migration in the repository at branch point | `0053_phone_number_management.sql` |
| Active runtime branch working range | `0049+` (runtime arrivals, universe nodes, truth version) |
| **Reserved for this slice** | **`0060`–`0069`** |
| Used so far | `0060`, `0061`, `0062`, `0063` |

`0054`–`0059` are left unclaimed as a deliberate gap, so the runtime branch can keep
advancing past `0053` without ever meeting a number this branch has taken. Forward
migrations only; no existing invariant was weakened.

---

## Boundary A — audit (executed-pass)

Findings that shaped the design:

- **`assistant_file_bindings` already exists** (`assistant_id`, `file_id`, `name_snapshot`,
  `size_snapshot`) with `file_id` as unconstrained text — there was no `files` table for it
  to reference. It is read by `assistant.service.ts`, `assistant-version.service.ts` and
  `assistant-draft.service.ts`. Left untouched by this slice; see "Known gaps".
- **Frontend Files page is localStorage-backed** (`frontend/src/features/files/use-files.ts`,
  key `acalys.files.v1`), metadata only. No Knowledge Base UI exists yet.
- **`DurableJobService` is a complete generic queue** — DB-clock lease authority, hashed
  lease tokens, attempt budget, backoff, dead-letter, crash recovery. This slice reuses it
  rather than building a second queue.
- **pgvector is NOT available** on the target PostgreSQL 18.6 (`pg_available_extensions`
  lists `pgcrypto`, `pg_trgm`, `uuid-ossp` only). This is the decisive constraint on the
  index design — see Boundary H.

## Boundary B — schema and File lifecycle (executed-pass: migrations apply)

`0060_files_domain.sql`, `0061_file_ingestion_artifacts.sql`, `0062_knowledge_bases.sql`,
`0063_assistant_knowledge_bases.sql`.

File state machine, enforced by the `file_lifecycle_guard` trigger (allowlisted transitions,
not string comparison in a service):

```
awaiting_upload ──▶ uploaded ──▶ processing ──▶ ready
       │               │             │
       │               └─────────────┴──▶ failed ──▶ processing   (retry)
       └────────────────────────────────────────────▶ deleting ──▶ deleted
```

Invariants pushed into the database rather than left to Zod:

| Constraint | What it makes impossible |
|---|---|
| `files_storage_key_tenant_chk` | Storing a key not prefixed `org/<org_id>/files/<id>/` — a client-supplied or cross-tenant object path |
| `files_ready_evidence_chk` | `status='ready'` without chunk count, text length, processing version, parser id and `ready_at` |
| `files_upload_evidence_chk` | Any post-upload status without a verified size and checksum |
| `file_lifecycle_guard` | `uploaded → ready` (and every other skipped transition); checksum/size mutation after verification; revision regression; undelete |
| `file_chunk_immutability_guard` | Any `UPDATE` of a chunk — retries converge by re-inserting identical rows, never by rewriting |
| `file_chunk_embeddings_width_chk` | A vector whose byte width disagrees with its declared dimensionality |
| Composite FKs on `(org_id, …)` | Cross-organization File↔KB, Assistant↔KB membership — a `23503`, not a missing `WHERE` |

## Boundary C — object storage (implemented)

`ObjectStorage` port with `put`/`get`/`head`/`delete`. Two adapters:
`FilesystemObjectStorage` (atomic temp-file rename, root containment) and `S3ObjectStorage`
(SigV4 signed over `fetch`, no vendor SDK, bounded response reads, redirect-refusing).
Keys are produced only by `buildStorageKey`, mirrored by the database CHECK above.

## Boundary F — parsing (implemented)

Formats: PDF, plain text, Markdown, CSV, JSON. Selection runs on **sniffed bytes**, never on
the declared content type; the extension only disambiguates text dialects. Archives, Office
containers and binaries are refused with typed, dashboard-renderable codes.

**PDF: `pdfjs-dist@6.3.289` (Mozilla PDF.js, Apache-2.0).** Chosen over a hand-rolled
structural extractor after building one: the bespoke version covered simple documents and
silently half-read the rest (CID fonts, cross-reference streams, damaged xref tables), and
partial extraction in a knowledge base means an Assistant answering from a document it only
partly read.

The dependency's costs, and what pays for them:

| Cost | Mitigation |
|---|---|
| Large untrusted-input parser in-process | Ingestion runs only in the durable-job worker, never the API process |
| PDF.js allocates on its own terms | `PARSE_DEADLINE_MS` wall-clock ceiling races both document load and every page read |
| RCE history (CVE-2024-4367, font eval) | Pinned to v6, which removed the eval path entirely; `disableFontFace`, no network fetches, on-disk cmaps/fonts |
| `@napi-rs/canvas`, 33 MB optional native dep | **Proven unnecessary** — extraction verified with it deleted. Deploy images must omit it |

## Boundary G — chunking (implemented)

Deterministic by construction: no clock, no randomness, no external state. Boundary
preference is paragraph → sentence → whitespace. `normalizeChunkConfig` **rejects**
`overlap * 2 >= target` rather than clamping it — that configuration makes the cursor fail
to advance, turning a settings value into a million-row insert.

---

## Known gaps and deferrals

- **Realtime runtime / RAG integration: deliberately deferred.** No file under
  `src/modules/runtime/` is touched by this branch.
- **`assistant_file_bindings` is not migrated onto the new `files` table.** It is read by
  Assistant versioning and draft code shared with the active runtime branch; adding a
  composite FK would either reject historical rows or need `NOT VALID`, and the change
  belongs in a slice that owns the Assistant snapshot path.
