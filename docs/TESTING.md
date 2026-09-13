# Testing Strategy

Acalys does not treat authored tests as executed tests. Test results must state what actually ran.

## Required layers

- Unit tests for pure business rules.
- Contract tests for OpenAPI/request/response behavior.
- Real PostgreSQL integration tests for transactions, constraints, races and lock semantics.
- Property tests for state machines, ordering, idempotency and version behavior where useful.
- Fault-injection tests around transaction/external-side-effect boundaries.
- Mutation tests for high-risk auth, permissions, money, state-machine and retry logic.
- Frontend component tests.
- Playwright end-to-end tests for complete dashboard workflows.
- Provider adapter contract suites.
- Load/latency benchmarks for API and realtime paths.

## Backend

```bash
cd backend
npm ci
npm run typecheck
npm run test:unit
npm run test:contract
npm run build
```

Integration tests require a disposable real PostgreSQL database:

```bash
cd backend
docker compose up -d postgres
TEST_DATABASE_URL=postgres://acalys:acalys@127.0.0.1:5432/acalys npm run test:integration
```

The integration harness recreates the public schema; never point it at shared or production data.

### The second database, and why it exists

`pgvector-index.e2e.spec.ts` needs a SECOND PostgreSQL that ships the `vector` extension, on
port 5544. Start both with:

```bash
cd backend
npm run test:infra:up      # postgres, redis, and the pgvector database
npm run test:infra:down    # stops them and removes the volumes
```

The main database is deliberately left as STOCK postgres. `VECTOR_INDEX=auto` probes for the
extension and falls back to an exact (linear) index when it is absent, and that fallback is what
a deployment without pgvector actually runs. Installing the extension into the main image would
make `auto` choose pgvector everywhere and silently stop exercising the fallback, so the two
databases are what keeps both paths covered -- not duplication to be tidied away.

The pgvector service sits behind Compose's `test` profile, so ordinary
`docker compose up -d postgres redis` does not start it and nothing about it reaches a
deployment. If it is not running, the suite fails with the missing dependency named and the
command to start it, rather than with a bare `ECONNREFUSED 127.0.0.1:5544`.

#### If your Postgres volume predates this setup

`acalys_test` and `acalys_local` are created by `docker/initdb`, which PostgreSQL runs ONLY when
it initialises an empty data directory. That is deliberate -- an init script that ran on every
start would be a standing risk to a database somebody cares about -- but it means a volume
created before this existed will not have them, and the suite fails with
`database "acalys_test" does not exist`. Create it once:

```bash
docker compose exec postgres psql -U acalys -d postgres -c 'CREATE DATABASE acalys_test'
```

Or discard the volume and let it initialise from scratch, which destroys every local database
in that volume including any development data:

```bash
docker compose down -v && npm run test:infra:up
```

Backend suites are transformed by SWC (`unplugin-swc` in `vitest.config.ts`), not by Vitest's
default esbuild. Nest resolves a constructor parameter typed as a class from the
`design:paramtypes` metadata that `emitDecoratorMetadata` emits, and esbuild does not implement
that option -- it drops the metadata silently, so the container fails to build and Nest's
`abortOnError` turns that into a bare "Worker exited unexpectedly" with no message. Removing the
SWC plugin makes every suite that boots the application fail that way.

## Frontend

Current baseline gate:

```bash
cd frontend
npm ci
npm run lint
npm run typecheck
npm run build
```

Repository-structure tests run without application dependencies and protect packaging, import resolution, asset paths and the same-origin dashboard gateway. Component tests and Playwright end-to-end coverage are still pending; until those suites execute, frontend interaction behavior is not considered fully regression-protected.

```bash
cd frontend
npm run test:structure
```

## Clean-build rule

Every checkpoint intended for handoff must be verifiable from an empty dependency directory using committed lockfiles. Existing local `node_modules`, `.next`, `dist`, coverage or TypeScript build-info files must not be packaged as evidence of correctness.

---

## Mutation harness policy — mandatory, project-wide

Adopted 3 September 2026 after a sweep produced **false confidence**: a tangled heredoc leaked
shell fragments that mutated a source file *before* the sweep took its backups. The backup
preserved the mutation, the baseline was already failing 8 tests, and almost every mutation
therefore looked like it discriminated. It was caught only because a mutation that had previously
produced 1 failure suddenly produced 9.

Every mutation sweep MUST satisfy all three, in order:

```
before each mutation   the baseline suite is GREEN
after the mutation     the expected discriminator FAILS
after restore          the baseline is GREEN again
```

A sweep that cannot prove its baseline is green reports nothing of value, and a sweep that does
not re-prove it afterwards cannot claim the tree is clean. Both checks are cheap; the failure
mode they prevent is a mutation table that looks rigorous and means nothing.

Two corollaries already learned the hard way:

- **A mutation must be verified to have applied.** An anchor that no longer matches produces a
  silently unmutated run, which is indistinguishable from a passing invariant.
- **Zero failures is a result, not a pass.** It means the mutation was wrong, unreachable, or the
  discriminator is missing — and which one it was must be established and recorded. See Round
  4D.2's `NOT_REACHABLE` entry and C.1's destination-surface escape.
