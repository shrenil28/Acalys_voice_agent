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
