# Knowledge Base Sources — Website + Direct Text

**Status: PLANNED, not implemented.** This document is the implementation plan for the next
phase. Nothing described here exists yet beyond the File pieces explicitly marked as built.

Written against `slice/files-kb-production` at `dc3d979`, after auditing the code rather
than assuming. Where the specification's premises do not match the repository, that is
called out rather than papered over — four of them do not, and one is a blocker that has to
be decided before any of this can be built.

---

## 1. Target model

```text
Knowledge Base
├── File      (built)
├── Website   (planned)
│   ├── Single page
│   ├── Crawl site/path
│   └── Sitemap
└── Text      (planned)
```

The governing rule, which every decision below serves:

```text
Different ingestion source  ≠  different knowledge system

File ───────┐
Website ────┼──► Canonical Document → Chunks → Embeddings → Retrieval
Text ───────┘
```

---

## 2. Audit: what actually exists

### Reusable as-is — do not rebuild

| Capability | Where | Note |
|---|---|---|
| Durable job engine | `modules/durable-jobs/durable-job.service.ts` | DB-clock leases, hashed lease tokens, attempt budget, backoff, dead-letter, crash recovery |
| **Delayed/scheduled jobs** | `enqueue(..., { availableAt })` → `next_eligible_at` | This is the scheduler. §12's "do not create a second timer subsystem" is satisfied by a self-rescheduling job |
| Ingestion worker process | `bin/files-worker.ts`, `files-worker.module.ts` | Separate deployable; parses untrusted input away from the API |
| Chunker | `modules/files/ingestion/chunker.ts` | Deterministic, bounded, boundary-preferring. Takes a `ParsedDocument`, not a file |
| Embedding port | `knowledge-bases/embeddings/embedding-provider.ts` | Provider-neutral, model-key scoped |
| Vector index port | `knowledge-bases/index/vector-index.ts` | pgvector HNSW + bounded exact fallback |
| Retrieval + filters | `knowledge-base-retrieval.service.ts`, `exact-vector-index.ts` | Allowlisted filters, per-file diversity cap, structural tenancy |
| **Generation/atomic-activation model** | `files.processing_version` + `target_processing_version` (migration `0062`) | Already implements §14 exactly: build N+1 while N serves, single atomic switch |
| **SSRF primitives** | `common/security/outbound-http.ts` | `isForbiddenLiteralHost`, `isPublicHttpsUrl`, `resolvePublicHttpsAddresses` (DNS re-resolution + address pinning) |
| Malware scanning | `modules/files/scanning/` | Port + ClamAV INSTREAM adapter |
| Events / audit / idempotency | `common/events/event-catalog.ts`, `auditEvents`, `idempotency_keys` | Compile-time-gated event catalog |
| Playwright harness | `frontend/playwright.config.ts` | Exists; §48 is therefore achievable |

### The chunker is already source-agnostic

`chunkDocument()` takes `ParsedDocument { parserId, text, pages[], notices[] }`. It has no
idea a file exists. Website and Text converge by producing that same shape — §22 needs no
new abstraction, only new producers.

---

## 3. Four premises in the specification that do not hold

These are not quibbles. Two change the plan's scope materially.

### 3.1 BLOCKER — there is no Knowledge Base resource

The specification assumes `knowledge_base` rows with attached sources. There are none.

Two messages ago we deliberately collapsed the KB to Vapi's inline shape: **a Knowledge Base
is a named set of `fileIds` inside a Query Tool's JSON configuration.** The
`knowledge_bases` and `knowledge_base_files` tables were created and then removed (migration
`0062` in an earlier revision, deleted before merge).

The only KB endpoint that exists is:

```text
POST /dashboard/v1/knowledge-base/query    { fileIds, query, topK, minScore, filters }
```

**Website and Text cannot live in a `fileIds` array.** A crawled site is not a file, and
forcing one to be would recreate exactly the "fake uploaded `.txt`" anti-pattern §18
forbids. So this phase cannot proceed without reintroducing a durable source concept —
which reverses a decision made deliberately.

That is the decision to take before anything else. Options are in §9.

### 3.2 There are no `/v2/knowledge-base/*` endpoints to preserve

§27 says "do not break current Vapi-compatible KB V2 behavior" and lists six endpoints.
**None of them exist.** There is no public API surface for Files or Knowledge Bases at all —
everything is `dashboard/v1/*` behind session auth.

So there is nothing to preserve. Vapi KB V2 compatibility is *new work*, not a constraint,
and it should be scoped explicitly rather than assumed done.

### 3.3 Retrieval is vector-only, not hybrid

§22 and the audit list mention hybrid retrieval. Retrieval is dense-vector only — cosine
over embeddings, via pgvector HNSW or a bounded exact scan. There is no BM25/lexical arm and
no fusion step.

This matters for Website specifically: crawled pages carry navigation boilerplate and exact
noun matches (product names, error codes, prices) that lexical search handles better than a
256-dimension hashed embedding. Hybrid is worth doing, but it is **its own phase**, not a
line item here.

### 3.4 No `documents` layer, no content fingerprints

Chunks hang directly off `files` via `(file_id, processing_version, chunk_index)`. There is
no document table between them, and no content fingerprint column — only a whole-file
`checksum_sha256` and per-chunk checksums.

A website source produces *many* documents (pages) from *one* source. That is the shape the
current schema cannot express, and §13's incremental indexing depends on a per-document
fingerprint. This is the main schema work.

---

## 4. Schema plan

Migrations **`0063`+**. Main branch is at `0056`; this branch reserved `0060`–`0062` and used
all three, leaving `0057`–`0059` as the deliberate gap. No collision.

### 4.1 `knowledge_sources` — the source of record

```text
id, org_id, knowledge_base_id
type            file | website | text
status          pending | syncing | ready | failed | deleting
display_name
config          jsonb, discriminated by type
active_generation      integer      -- what retrieval reads
target_generation      integer null -- what a sync is building
content_fingerprint
last_sync_at, last_success_at, next_sync_at
last_error_code, last_error_message
created_by_user_id, created_at, updated_at, deleted_at
UNIQUE (org_id, id)                  -- composite FK target
```

Invariants to enforce in SQL, mirroring what `files` already does:

- `target_generation IS NULL OR target_generation > active_generation`
- `status='ready'` requires `active_generation IS NOT NULL`
- lifecycle transitions allowlisted by trigger
- `config` shape validated per `type` by CHECK (website config on a text source is rejected)

### 4.2 `knowledge_documents` — the missing layer

```text
id, org_id, source_id, generation
external_ref        -- canonical URL for website; NULL for text; file id for file
title
content_fingerprint -- sha256 of normalized text; the incremental-indexing key
char_count
metadata            jsonb  (heading path, retrievedAt, content type)
created_at
UNIQUE (source_id, generation, external_ref)
FOREIGN KEY (org_id, source_id) REFERENCES knowledge_sources (org_id, id)
```

One row per page (website), per text source, per file. `content_fingerprint` is what makes
§13's "unchanged → reuse" possible.

### 4.3 Chunk table: extend, do not fork

`file_chunks` gains `document_id` (nullable during migration, then required) and is renamed
in a later phase — **or**, lower risk, a sibling `knowledge_chunks` is introduced and
`file_chunks` becomes a view. Decide at implementation time by measuring: `file_chunks` is
small today, so an additive column plus backfill is likely fine.

**Migration discipline (§46):** additive columns only; `NOT VALID` constraints backfilled
first; no non-concurrent index build on a populated hot table. Migration `0062` already
taught this lesson — it originally added a CHECK before backfilling the columns it required
and could not apply to any database holding a `ready` file. The regression test at
`tests/integration/file-index-state-migration.e2e.spec.ts` is the pattern to copy: rewind the
schema, seed real row shapes, replay the migration's own SQL.

---

## 5. Website source

### 5.1 Modes

Persisted enums: `single_page`, `crawl_path`, `sitemap`. Display labels stay in the UI.

### 5.2 Security model — release-blocking

Reuse `common/security/outbound-http.ts`. Every network destination, **including every
redirect target**, must pass:

```text
scheme ∈ {http, https}
→ literal host not forbidden      (isForbiddenLiteralHost)
→ DNS resolve
→ every resolved address public   (resolvePublicHttpsAddresses)
→ pin the connection to those addresses   ← defeats DNS rebinding
```

**One decision required:** `isPublicHttpsUrl` is HTTPS-only. §7 wants `http` accepted. Either
relax it for the crawler with a separate `isPublicHttpUrl`, or restrict crawling to HTTPS.
Recommendation: **HTTPS-only in production, http permitted only when `NODE_ENV !== production`**,
so the deterministic fixture server in tests can be plain HTTP without loosening production.

Bounds, all enforced in the worker:

| Bound | Purpose |
|---|---|
| connect + response timeout | one slow host cannot hold a worker |
| redirect limit (≤5), each revalidated | redirect-to-metadata is the classic bypass |
| response size cap, enforced while streaming | not after buffering |
| total crawl byte budget | one site cannot exhaust the worker |
| page limit, depth limit | bounded traversal |
| per-source concurrency cap | one crawl cannot starve the queue |
| content-type allowlist | §10: no silent binary download |

### 5.3 Crawl semantics

- Canonicalize before dedupe: lowercase host, strip default port, strip fragment, sort query,
  **drop tracking params** (`utm_*`, `gclid`, `fbclid`) so variants are one document.
- Scope: a `crawl_path` source rooted at `/docs/product/` must not escape to `/blog/`.
  Enforce as a prefix test on the canonicalized path, plus same-registrable-domain.
- Cycle prevention via a visited set keyed on canonical URL.
- Include/exclude as anchored glob patterns compiled once, never user-supplied regex
  (catastrophic backtracking is a DoS on the worker).

### 5.4 robots.txt

Respected by default. A disallowed crawl produces `status=failed` with
`error_code=robots_disallowed` — **never a silently empty successful KB** (§9). Sitemap
discovery from robots is allowed only when the source's mode is `sitemap`; a `single_page`
source must not turn into a domain crawl because robots mentioned a sitemap.

### 5.5 Incremental sync

```text
for each discovered URL in generation N+1:
  canonical URL seen in N with same content_fingerprint  → reuse chunks + vectors, no re-embed
  fingerprint differs                                    → new document, chunk, embed
  URL absent from N                                      → new document
  URL in N, absent from N+1, AND crawl completed cleanly  → tombstone
  URL in N, absent from N+1, AND crawl was partial        → RETAIN  ← §15
```

The last line is the one that matters. A transient 502 on one page must never be read as
deletion. The crawl must record a `completeness` verdict (`complete` | `partial`) and
tombstoning is gated on `complete`.

### 5.6 Atomic activation

Reuse the `active_generation` / `target_generation` pattern from `files`. Build N+1 fully;
switch in one statement; N stays queryable until it does. A failed sync leaves N active and
records the error — the KB never goes dark (§14).

### 5.7 Fencing (§32)

Every publish re-reads `target_generation` under a row lock and aborts if it no longer owns
it. A slow crawl whose source was deleted, edited, or re-synced must fail closed rather than
resurrect stale content. Same discipline the durable-job lease already uses.

---

## 6. Text source

Deliberately **not** a synthetic `.txt` file.

```text
Create → normalize → fingerprint → chunk → embed → activate generation 1
Edit   → normalize → fingerprint
         ├── unchanged → NO-OP: no rechunk, no re-embed, no generation bump   (§20)
         └── changed   → build generation N+1 → atomic activation
Delete → tombstone chunks; source row retained for audit
```

`sourceId` is stable across edits (§19). Limits (§21) enforced at both the request schema
and the worker boundary: title ≤200 chars, content 1–1,000,000 chars, payload cap at the
Fastify parser. Stable domain error codes, not a frontend counter.

Normalization reuses `normalizeDocumentText()` from `parsers/document-parser.ts` — the same
function file parsing uses, so identical prose produces identical chunks regardless of how it
arrived.

---

## 7. Retrieval, provenance, citations

**No new retrieval path.** `KnowledgeBaseRetrievalService.query` changes its input from
`fileIds[]` to a source/document scope and otherwise stays as it is. `VectorIndex` gains no
new method.

Provenance travels on the chunk's document row, so a hit can answer "where did this come
from?" structurally rather than by asking the model to guess:

| Source | Citation carries |
|---|---|
| File | fileId, fileName, page range *(unchanged)* |
| Website | sourceId, canonical URL, page title, heading path |
| Text | sourceId, source title |

Metadata filters extend the existing allowlist with `sourceType`, `sourceId`, `url` prefix —
still typed columns, still parameterized, still no free-form expression.

---

## 8. New dependencies — decide deliberately

None of these are installed: `cheerio`, `parse5`, `htmlparser2`, `robots-parser`,
`fast-xml-parser`, `jsdom`.

The pdfjs lesson applies: it arrived with a **33 MB native `@napi-rs/canvas`** that turned
out to be entirely unnecessary. Before installing anything, check its transitive tree and
prove what is actually needed.

| Need | Candidate | Why |
|---|---|---|
| HTML → structured text | `parse5` or `htmlparser2` | Spec-compliant, no DOM emulation. **Avoid `jsdom`** — a full DOM implementation running untrusted markup is a large attack surface for text extraction |
| robots.txt | `robots-parser` (tiny) or hand-rolled | The grammar is small; hand-rolling is defensible and dependency-free |
| Sitemap XML | `fast-xml-parser` | Must be configured with entity expansion **disabled** — a sitemap is untrusted input and XXE/billion-laughs is the obvious attack |

HTTP fetching uses Node's built-in `fetch` with a pinned `lookup`, as
`resolvePublicHttpsAddresses` already supports. No HTTP client dependency needed.

---

## 8A. Decisions taken — 8 September 2026

The four §9 questions were put to the maintainer. Three are answered; the fourth keeps the
plan's recommendation.

### 8A.1 KB model — keep it INLINE (§9.1 option b, not the plan's recommended a)

> "currently use same, we will add a link field and text like that for website and text
> sources in the tool section of the Query Tool itself"

No `knowledge_sources` resource. The Query Tool's `knowledgeBases[]` entries gain `websites[]`
and `texts[]` beside `fileIds[]`, authored in the same place a customer already picks files.

**The cost, stated plainly because the plan argued against this option:** each new source type
adds another array, which is the parallel-model shape the earlier collapse removed. Accepted
deliberately in exchange for no breaking migration of existing Query Tool configuration and no
reversal of a decision taken two rounds ago.

### 8A.2 Where ingested content lives — `files`, widened by source

This is the question the inline decision does NOT answer: a crawled page and a pasted text
still need durable storage with generations, and chunks currently hang off `files`.

The answer is already in the schema. `files` carries:

```sql
source text NOT NULL DEFAULT 'upload',
CONSTRAINT files_source_chk CHECK (source IN ('upload')),
```

One admitted value, deliberately narrow, with a discriminator column that exists for no other
reason than to admit more later. Widening it to `('upload', 'text', 'website')` reuses
chunking, embedding, the vector index, generations (`processing_version` /
`target_processing_version`), tenancy and retrieval **wholesale** — none of which has anything
to do with a file having been uploaded.

The upload-specific columns (`storage_provider`, `storage_key`, `mime_type`,
`declared_mime_type`, `original_filename`, and the `declared_*` pair) become conditionally
required BY SOURCE rather than unconditionally:

```text
source='upload'    requires storage and mime columns, exactly as today
source='text'      requires them ABSENT -- there is no object and no transfer to verify
source='website'   requires them ABSENT; the URL is the provenance
```

That is the same move migration `0031` made for `organization_credentials`, where "this
credential has a token endpoint" moved from the column to the kind. It is what keeps this from
being the fake-uploaded-`.txt` anti-pattern §18 forbids: a text source does not pretend to have
been uploaded, it declares that it was not.

**One source of truth.** The Query Tool config entry carries the row id plus display fields
(the URL, the name); the CONTENT lives in the row. Storing text in both would make "which one
is authoritative after an edit" unanswerable.

### 8A.3 Crawl scheme — HTTPS-only in production (§9.3)

`http` permitted only when `NODE_ENV !== production`, so the deterministic fixture server in
tests can be plain HTTP without loosening anything real. Every destination and every redirect
target still passes the full chain unchanged: literal-host check, DNS resolution, all resolved
addresses public, connection pinned to the validated address.

### 8A.4 Public API — dashboard-only for this phase (§9.2)

Vapi KB V2 compatibility is new work, not a constraint (§3.2). Pinning a public contract to a
source shape that has not been exercised would mean versioning or breaking it almost at once.

### 8A.5 Hybrid retrieval — separate phase (§9.4, unchanged)

Keeps the plan's recommendation.

---

## 8B. What shipped — text and website sources

Both source kinds land on the widened `files` table (§8A.2). No parallel model, no
`knowledge_sources` table: `files.source` carries the discriminator and a CHECK constraint per
kind refuses any row that mixes shapes.

| Migration | What it adds |
| --- | --- |
| `0063_text_knowledge_sources.sql` | `source='text'`; `files_source_shape_chk`; retenants `files_storage_key_tenant_chk` |
| `0064_website_knowledge_sources.sql` | `source='website'`; `source_url`, `source_mode`, `source_pages`, `source_resolved_url`, `source_fetched_at`; `files_source_mode_chk`; splits upload evidence from generated-content evidence |

### 8B.1 The shapes the database refuses

An upload has a `storage_key` and no `source_url`. A text source has `text_content` and neither.
A website source has `source_url` and `source_mode` and no storage object. None of the three can
borrow a column from another, so a "file" that is really a URL — the fake-file shape this design
exists to avoid — cannot be written even by a bug.

### 8B.2 Fetching a customer-named page

`WebsiteFetcher` is the only outbound path whose destination an untrusted party chooses, so the
URL is never trusted for having passed a check once:

```text
scheme permitted -> literal host not forbidden -> DNS resolved
  -> EVERY resolved address public -> socket pinned to those addresses
  -> redirect? the target re-enters this chain from the top
```

Redirects are never followed automatically; each `Location` is re-validated as if the customer
had typed it. The request carries no cookies, no authorization and no customer-supplied headers,
so a crawled page cannot reach something only Acalys could see. Failures are stored as bounded
codes (`website_not_found`, `website_page_too_large`, …) and rendered from Acalys' own strings —
an upstream body is third-party text and never becomes a customer-facing message.

### 8B.3 Provenance

`source_url` is what the customer asked for and is never rewritten. `source_resolved_url` is
where the bytes actually came from. Keeping them apart is what makes a source that quietly
redirects elsewhere visible rather than implied.

### 8B.4 Deferred, deliberately

`crawl_path` and `sitemap` modes are **not** accepted — `files_source_mode_chk` permits only
`single_page`. Storing a mode no crawler honours would be configuration nothing acts on. §5.3
through §5.5 (crawl semantics, robots.txt, incremental sync) stay as written for that phase.

---

## 9. Decisions required before implementation starts

> **All answered — see §8A above.** Kept for the reasoning behind each option.

1. **Reintroduce a KB resource?** (§3.1 blocker.) Website and Text need a durable home.
   Options: (a) full `knowledge_sources` model above — correct, but reverses the recent
   collapse and changes the Query Tool's config shape from `fileIds[]` to `sourceIds[]`;
   (b) keep KB inline and add `websiteIds[]`/`textIds[]` alongside `fileIds[]` — smaller
   change, but three parallel arrays is the parallel-model smell we just removed.
   **Recommendation: (a).** The collapse was right when File was the only source; it stops
   being right the moment there are three.
2. **Public Vapi KB V2 API** — build now, or keep this dashboard-only for one more phase?
   It is genuinely new work (§3.2), not a compatibility constraint.
3. **HTTP or HTTPS-only crawling** in production (§5.2).
4. **Hybrid retrieval** — separate phase, or folded in? Recommendation: separate.

---

## 10. Sequencing

Depth-first, each step green and committed before the next.

| Step | Content | Gate |
|---|---|---|
| A | Decisions in §9 | — |
| B | `knowledge_sources` + `knowledge_documents` migrations, backfill File into them | Migration replay test against populated table |
| C | Retrieval reads through documents; File behaviour unchanged | §41 File regression suite green |
| D | Text source end-to-end | §43 tests |
| E | URL policy + fetcher + fixture server | §42 SSRF tests — **release-blocking** |
| F | Single page → crawl → sitemap | §42 crawl tests |
| G | Incremental sync, partial-failure retention, fencing | §42 refresh + concurrency |
| H | Scheduled refresh on the durable-job engine | Durability across restart |
| I | Frontend: unified source list, Website form, Text form | Behaviour tests |
| J | Playwright journey | §48 |
| K | Events, audit, metrics | Catalog registration |

**Step E gates F.** No crawler code merges before the URL policy and its tests are green.

---

## 11. Testing

All website tests run against a **deterministic fixture HTTP server owned by the test
process** (§49) — never the public internet. Fixtures needed: redirect chains,
redirect-to-private, crawl cycles, sitemap + sitemap index, robots allow/deny, oversized
response, slow response, malformed HTML, non-HTML content type.

Mutation testing is the acceptance bar, as in the current suites. The mutations that must be
detected:

```text
remove the redirect revalidation          → SSRF test fails
remove scope prefix check                 → crawl escapes, test fails
tombstone on a partial crawl              → retention test fails
publish without a generation fence        → stale-worker test fails
skip the fingerprint comparison           → no-op re-embed test fails
drop the org predicate on source lookup   → tenancy test fails
```

A mutation that survives is a coverage hole, not a pass — that rule has already found three
real holes in this slice.

---

## 12. Explicitly out of scope

- **Hybrid (lexical + vector) retrieval** — §3.3. Worth doing, own phase.
- **Runtime RAG injection** — still deferred; `RuntimeSession` remains untouched.
- **Freezing retrieval for Call reproducibility** — a Query Tool version snapshot stores ids,
  so a replay would retrieve today's content. Belongs to the runtime slice.
- **Usage metering** — excluded by standing instruction.
- **Linked-binary discovery during crawl** — §10; File remains the mechanism for files.
- **OCR** — unchanged; a scanned PDF reports `pdf_scanned_no_text_layer`.
