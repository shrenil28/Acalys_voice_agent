# Acalys implementation orchestration

This repository is the canonical checkpoint source for the Acalys Vapi-compatible platform.

## Checkpoint model

- `main` = last orchestrator-accepted checkpoint.
- Candidate work = dedicated branch and pull request targeting `main`.
- Preferred branch names: `phase/<slice>` or `checkpoint/<slice>`.
- Candidate identity = PR head commit SHA.
- Acceptance evidence = repository state + diff + required CI/test/runtime evidence.
- ZIP archives are optional release artifacts only. They are not the source of truth when an exact Git commit exists.

## Slice discipline

Roadmap phases are organizational only. Any roadmap phase may be subdivided without limit. Prefer the smallest coherent depth-first slice that can be implemented, tested, inspected, and accepted completely.

Do not advance while the current slice has known gaps in persistence, invariants, domain logic, API contracts, tenant isolation, RBAC, validation, concurrency, failure handling, security, observability, frontend behavior, OpenAPI, tests, clean build, or runtime validation.

## Candidate PR contract

Every candidate PR should state:

- parent roadmap phase;
- exact slice/sub-slice;
- intended externally observable Vapi-compatible behavior;
- migrations/schema changes;
- API/public/dashboard changes;
- frontend/URL/filter/state changes;
- security and tenant-isolation implications;
- concurrency/idempotency/retry/failure semantics;
- tests added/executed;
- validation commands and actual results;
- known limitations (must be empty for slice acceptance unless explicitly deferred by the roadmap).

The implementation agent should work from the current accepted `main`, push the complete candidate to a branch, and open/update one PR for the slice. Intermediate ZIPs are unnecessary.

## Acceptance

The orchestrator must inspect actual code and CI. A narrative such as “done” is insufficient.

As applicable, acceptance requires:

- database migrations and DB-enforced invariants;
- domain/service behavior;
- public/dashboard API contract correctness;
- Vapi-compatible request/response/error semantics;
- authentication/RBAC and strict organization isolation;
- idempotency and optimistic concurrency;
- explicit race handling, leases, retries, crash recovery, dead letters;
- durable jobs/outbox/events;
- immutable/versioned runtime state where required;
- secrets never leaking into snapshots, logs, events, audit, or ordinary reads;
- OpenAPI 3.1 consistency;
- frontend wiring including URL/deep links, every filter/search/sort/pagination behavior, loading/empty/error/retry/deleted-resource states;
- observability;
- unit/property/security/direct-SQL/migration/real-Postgres/E2E/provider/load tests as relevant;
- clean install/build/migrate/boot/health validation.

If any mandatory gate fails or is unverified, remain on the same slice and repair it.

## Verify externally mutating operations, do not trust the exit code

An operation that changes state outside this repository -- a PR body, a label, a release, a
provider resource -- is not confirmed by its command succeeding. Read the state back and assert
it is what was intended.

This is not hypothetical. `gh pr edit --body-file` returned exit code 0 while silently failing
on an unrelated GitHub GraphQL deprecation (`Projects (classic) is being deprecated`), leaving
the PR body completely unchanged. It was caught only because the body was read back and grepped
for a phrase that should have been in it; the fix was to PATCH through the REST API instead. A
report of "PR body updated" would otherwise have been false, and the reviewer would have read a
description of a design that no longer existed.

The rule generalises to every provider write this system makes, which is why the SIP binding
and carrier-number reconcilers already end every apply pass by reading the object back. Apply it
to tooling too:

- after editing a PR body/title, read it back and assert on its content;
- after a merge, assert the resulting state and the merge SHA rather than the command's success;
- after provisioning a provider resource, observe it -- and where the provider cannot report a
  field back (an inbound trunk's password, for instance), record explicit write evidence instead.

## Vapi parity rule

Observable behavior is in scope down to minor controls. Filters, cursor semantics, query parameters, deep links, deleted historical resources, stale conflicts, retry states, and tiny dashboard actions all count as product behavior. Do not leave mock/localStorage behavior behind a UI and call the feature complete.

The existing Acalys frontend visual identity must be preserved. Missing Vapi-compatible UI may be added, but existing screens/components must not be replaced with generic alternatives.
