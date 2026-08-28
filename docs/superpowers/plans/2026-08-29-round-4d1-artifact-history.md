# Round 4D.1 — Artifact Message History Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the durable structural primitives that let a Call's artifact history be selected either as complete cross-handoff history (`fullMessageHistoryEnabled=true`) or as the exact final context the model actually held (`false`), without ever resurrecting privacy-suppressed content.

**Architecture:** `callArtifactMessages` stays the single durable content substrate — nothing is copied. Each message gains a `handoff_generation` stamp at commit time. Each handoff durably records a structural boundary (`prepared` → `completed`, fenced by the runtime execution authority) plus an ordered list of *references* to the exact messages `projectContext()` selected, filtered at write time to those that were actually capture-allowed. Final context = last completed snapshot's referenced rows + rows stamped with that snapshot's generation. Full history = all rows for the Call.

**Tech Stack:** TypeScript (NodeNext ESM, `.js` import specifiers), NestJS, Drizzle ORM, PostgreSQL (raw SQL migrations), Vitest.

**Spec:** `docs/superpowers/specs/2026-08-29-round-4d-artifact-history-design.md` — frozen. Read it before Task 1. It is the authority; this plan implements it and does not redesign it.

## Global Constraints

- **Branch:** `slice/3b1-squads-persistence`, continuing from `063298f`. Commit after every task.
- **Migrations are forward-only.** Never edit an applied migration file — **including one you applied only to your own local database.** Two new files this slice, one per task that needs DDL: `migrations/0043_call_artifact_message_generation.sql` (Task 1) and `migrations/0044_call_artifact_context_history.sql` (Task 2). Numbering continues from `0042_call_log_artifacts.sql`. Task 1 applies `0043` before Task 2 is written, so appending Task 2's DDL to `0043` would either violate the forward-only rule or silently never execute.
- **Drizzle schema and SQL migration must agree.** `src/common/db/schema.ts` is hand-maintained alongside the raw SQL; both get updated in the same task.
- **ESM imports:** every relative import ends in `.js` (e.g. `import { x } from "./y.js"`), even for `.ts` sources.
- **Real PostgreSQL for all DB tests.** `npm run test:integration` runs with `--no-file-parallelism`. A test that is written but not executed is NOT done — the repo standard (`docs/ENGINEERING_CONSTITUTION.md`, memory `acalys-production-grade-standard`) is that "typechecked but never executed" does not count.
- **Org isolation is per-slice, not cleanup.** Every new query filters by `org_id`; every new table has an `org_id` column with an FK to `organizations` and a `(org_id, id)` unique constraint for composite FK targets.
- **No conversation content in telemetry.** No message text, Assistant/Tool names, phone numbers, Call IDs, or Org IDs in metric labels or log payloads. New durable structural rows carry member *names* (already an established convention on `call_artifact_messages.member_name`) but never message content.
- **Test-evidence honesty.** When reporting results, distinguish implemented / executed-pass / executed-fail / unverified. Never report PASS for an authored-but-unrun test.
- **`RuntimeConversationMessage` (`src/modules/runtime/runtime-adapters.ts:39`) must not change.** It is the provider-facing wire type. Internal identity never travels to a model provider.
- **Verification command after each task:** `npm run lint && npm run typecheck` at minimum; full `npm run check` before the final commit of the slice.

## File Structure

**Create:**
- `migrations/0043_call_artifact_message_generation.sql` — the generation stamp (Task 1)
- `migrations/0044_call_artifact_context_history.sql` — the three structural tables (Task 2)
- `src/modules/runtime/context-history/context-history-identity.ts` — deterministic IDs for boundaries/snapshots
- `src/modules/runtime/context-history/context-snapshot.service.ts` — prepare/complete structural persistence (write side)
- `src/modules/runtime/context-history/artifact-history-selector.service.ts` — integrity check + the two selectors (read side)
- `src/modules/runtime/context-history/full-message-history-policy.ts` — the `resolveFullMessageHistoryEffective` seam (4D.2 placeholder)
- `tests/unit/context-history-identity.spec.ts`
- `tests/unit/runtime-context-message-envelope.spec.ts`
- `tests/integration/call-artifact-context-history.e2e.spec.ts` — the main adversarial + mutation suite

**Modify:**
- `src/common/db/schema.ts` — add `handoffGeneration` to `callArtifactMessages`; add three tables
- `src/modules/runtime/runtime-adapters.ts` — add `RuntimeContextMessage` type only (leave `RuntimeConversationMessage` untouched)
- `src/modules/runtime/runtime-context-plan.ts` — retype `projectContext()` to operate on envelopes
- `src/modules/runtime/runtime-handoff.ts` — `planHandoff` input/output types follow the envelope change
- `src/modules/runtime/runtime-session.ts` — envelope-typed `messages`, generation stamping in `commitMessage()`, prepare/complete calls in `performHandoff()`
- `src/modules/runtime/transcript/runtime-message-sink.ts` — `CommittedRuntimeMessage` gains `handoffGeneration`
- `src/modules/runtime/transcript/transcript-capture.service.ts` — persist `handoffGeneration`
- `src/modules/runtime/runtime.module.ts` — register the two new services
- `src/bin/runtime-worker.ts` — wire the snapshot service into the session
- `docs/TRANSCRIPT_PRIMITIVE_LEDGER.md`, `docs/LOGGING_PRIMITIVE_LEDGER.md`, `docs/SQUAD_PARITY_LEDGER.md` — ledger updates

---

### Task 1: `handoffGeneration` column + migration scaffold

**Files:**
- Create: `migrations/0043_call_artifact_message_generation.sql`
- Modify: `src/common/db/schema.ts:1156-1196` (`callArtifactMessages`)
- Test: `tests/integration/call-artifact-context-history.e2e.spec.ts`

**Interfaces:**
- Consumes: nothing (first task)
- Produces: `call_artifact_messages.handoff_generation` (integer, NOT NULL, DEFAULT 0, CHECK 0..1000); `UNIQUE (org_id, call_id, id)` on `call_artifact_messages` (the composite-FK target Task 2 needs); Drizzle field `callArtifactMessages.handoffGeneration`

- [ ] **Step 1: Write the failing test**

Create `tests/integration/call-artifact-context-history.e2e.spec.ts`. Model the harness on `tests/integration/call-transcript-artifact.e2e.spec.ts` (copy its `FakeRoomAdapter`, `json()` helper, `PASSWORD`/`GREETING` constants, and its `beforeAll`/`afterAll` app+DB setup verbatim — read that file first and mirror its admission flow exactly).

```ts
it("stamps a default handoff generation of 0 on captured messages", async () => {
  const [row] = await db.db.select().from(callArtifactMessages).limit(1);
  expect(row?.handoffGeneration).toBe(0);
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run test:integration -- call-artifact-context-history`
Expected: FAIL — `handoffGeneration` does not exist on the row type (typecheck error) or is `undefined`.

- [ ] **Step 3: Write the migration**

Create `migrations/0043_call_artifact_message_generation.sql`:

```sql
-- Round 4D.1, part 1: the Squad generation stamp on durable artifact messages.
--
-- The generation exists because a single scalar sequence cutoff cannot classify a handoff
-- correctly: the outgoing member's farewell line is committed AFTER the context projection has
-- already run, so "sequence > boundary" would wrongly attribute it to the arriving member.

ALTER TABLE call_artifact_messages
  ADD COLUMN handoff_generation integer NOT NULL DEFAULT 0;

ALTER TABLE call_artifact_messages
  ADD CONSTRAINT call_artifact_messages_generation_chk
    CHECK (handoff_generation BETWEEN 0 AND 1000);

CREATE INDEX call_artifact_messages_generation_idx
  ON call_artifact_messages (org_id, call_id, handoff_generation, sequence);

-- The composite-FK target that makes cross-Call context membership structurally impossible in
-- the next migration. `UNIQUE (org_id, id)` already exists; this adds the Call to the tuple so
-- a referencing row must name the SAME Call, not merely the same organization.
ALTER TABLE call_artifact_messages
  ADD CONSTRAINT call_artifact_messages_org_call_id_uidx UNIQUE (org_id, call_id, id);

COMMENT ON COLUMN call_artifact_messages.handoff_generation IS
  'Which Squad member segment committed this message. 0 before any handoff; incremented at each applied transfer. Historical rows default to 0, which is correct: they predate Squad handoffs in this substrate.';
```

- [ ] **Step 4: Add the Drizzle column**

In `src/common/db/schema.ts`, inside `callArtifactMessages`, after the `assistantVersionId` field:

```ts
    /**
     * Which Squad member segment committed this. 0 until the first applied handoff.
     *
     * Stamped at commit time from the session's own handoff counter, exactly like `memberName`.
     * This -- not a sequence cutoff -- is what the final-context selector filters on, because
     * the outgoing member's farewell commits after its context projection has already run.
     */
    handoffGeneration: integer("handoff_generation").notNull().default(0),
```

Then add to the table's index list:

```ts
    index("call_artifact_messages_generation_idx").on(table.orgId, table.callId, table.handoffGeneration, table.sequence),
```

- [ ] **Step 5: Migrate and run the test**

Run: `npm run db:migrate && npm run test:integration -- call-artifact-context-history`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add migrations/0043_call_artifact_message_generation.sql src/common/db/schema.ts tests/integration/call-artifact-context-history.e2e.spec.ts
git commit -m "feat(4d): add handoff generation stamp to durable artifact messages"
```

---

### Task 2: Structural history tables

**Files:**
- Create: `migrations/0044_call_artifact_context_history.sql` (a NEW file — `0043` was applied in Task 1 and must never be edited)
- Modify: `src/common/db/schema.ts` (after `callArtifactLogEvents`, ~line 1245)
- Test: `tests/integration/call-artifact-context-history.e2e.spec.ts`

**Interfaces:**
- Consumes: `call_artifact_messages.handoff_generation` and `call_artifact_messages_org_call_id_uidx` (Task 1)
- Produces: Drizzle exports `callHandoffBoundaries`, `callArtifactContextSnapshots`, `callArtifactContextSnapshotMessages`

**Cross-Call membership must be impossible in the DATABASE, not just in the service.** Task 9 probes this with direct SQL, so independent FKs on `snapshot_id` and `artifact_message_id` are insufficient — both can be individually valid while belonging to different Calls. `call_artifact_context_snapshot_messages` therefore carries `org_id`/`call_id` and uses composite FKs into both parents, so a mismatched pair cannot be represented at all.

- [ ] **Step 1: Write the failing test**

```ts
it("refuses a snapshot message referencing another Call's message", async () => {
  await expect(db.db.execute(sql`
    INSERT INTO call_artifact_context_snapshot_messages (snapshot_id, artifact_message_id, ordinal)
    VALUES ('cs_nonexistent000000000000', 'cmsg_nonexistent00000000', 1)
  `)).rejects.toThrow();
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run test:integration -- call-artifact-context-history`
Expected: FAIL — relation `call_artifact_context_snapshot_messages` does not exist.

- [ ] **Step 3: Write the second migration**

Create `migrations/0044_call_artifact_context_history.sql`:

```sql
-- Round 4D.1, part 2: structural handoff truth and durable context membership.
--
-- Records WHICH messages the runtime's own context engineering actually selected -- as
-- references, never as copies -- so a final-context artifact can be produced later without
-- recomputing the projection over a privacy-filtered set (which would silently surface
-- messages the model never held).

-- --- Structural handoff truth ---------------------------------------------------------------
--
-- NOT gated by loggingEnabled or transcriptPlan.enabled. A member that keeps its words private
-- still participates in the Call's structure, and disabling a customer artifact must never make
-- the artifact system unable to describe what happened structurally.
--
-- `state` is load-bearing. `prepared` means the durable record was written but the in-memory
-- transfer had not yet been proven to happen; only `completed` is evidence that the runtime
-- transition actually linearized. A deterministic id makes a retry IDEMPOTENT; it does not make
-- a later process AUTHORIZED to promote a prepared row. Nothing in 4D ever promotes one.
CREATE TABLE call_handoff_boundaries (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  state text NOT NULL DEFAULT 'prepared',
  handoff_number integer NOT NULL,
  from_member_name text,
  to_member_name text,
  context_plan_type text NOT NULL,
  context_plan_safe_parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
  outgoing_generation_last_commit_ordinal integer,
  boundary_execution_attempt integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_handoff_boundaries_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT call_handoff_boundaries_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE,
  CONSTRAINT call_handoff_boundaries_number_uidx UNIQUE (call_id, handoff_number),
  CONSTRAINT call_handoff_boundaries_state_chk CHECK (state IN ('prepared', 'completed')),
  CONSTRAINT call_handoff_boundaries_number_chk CHECK (handoff_number BETWEEN 1 AND 1000),
  CONSTRAINT call_handoff_boundaries_attempt_chk CHECK (boundary_execution_attempt BETWEEN 1 AND 1000),
  CONSTRAINT call_handoff_boundaries_member_chk CHECK (
    (from_member_name IS NULL OR length(from_member_name) <= 256)
    AND (to_member_name IS NULL OR length(to_member_name) <= 256)
  ),
  CONSTRAINT call_handoff_boundaries_plan_type_chk
    CHECK (context_plan_type IN ('full', 'none', 'last-n', 'summary', 'user-assistant', 'previous-assistant')),
  CONSTRAINT call_handoff_boundaries_params_chk
    CHECK (jsonb_typeof(context_plan_safe_parameters) = 'object'),
  CONSTRAINT call_handoff_boundaries_sequence_chk
    CHECK (outgoing_generation_last_commit_ordinal IS NULL OR outgoing_generation_last_commit_ordinal BETWEEN 0 AND 1000000)
);

CREATE INDEX call_handoff_boundaries_ordered_idx
  ON call_handoff_boundaries (org_id, call_id, handoff_number);

-- The ONLY legal mutation is prepared -> completed. Everything else about a boundary is frozen
-- the moment it is written: it is a record of a decision that already happened.
CREATE OR REPLACE FUNCTION enforce_call_handoff_boundary_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.org_id <> OLD.org_id OR NEW.call_id <> OLD.call_id
     OR NEW.handoff_number <> OLD.handoff_number
     OR NEW.context_plan_type <> OLD.context_plan_type
     OR NEW.context_plan_safe_parameters <> OLD.context_plan_safe_parameters
     OR NEW.boundary_execution_attempt <> OLD.boundary_execution_attempt
     OR NEW.from_member_name IS DISTINCT FROM OLD.from_member_name
     OR NEW.to_member_name IS DISTINCT FROM OLD.to_member_name
     OR NEW.outgoing_generation_last_commit_ordinal IS DISTINCT FROM OLD.outgoing_generation_last_commit_ordinal THEN
    RAISE EXCEPTION 'A handoff boundary is immutable except for its completion state'
      USING ERRCODE = '23514', CONSTRAINT = 'call_handoff_boundaries_immutable_chk';
  END IF;
  IF OLD.state = 'completed' AND NEW.state <> 'completed' THEN
    RAISE EXCEPTION 'A completed handoff boundary cannot be reopened'
      USING ERRCODE = '23514', CONSTRAINT = 'call_handoff_boundaries_terminal_chk';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER call_handoff_boundaries_transition_trigger
BEFORE UPDATE ON call_handoff_boundaries
FOR EACH ROW EXECUTE FUNCTION enforce_call_handoff_boundary_transition();

COMMENT ON TABLE call_handoff_boundaries IS
  'Durable structural handoff intents/results. Only state = completed is evidence that a runtime transition actually linearized; a surviving prepared row is a degraded state and is never promoted after its owning execution ends.';

-- --- Context membership ---------------------------------------------------------------------
--
-- The exact set of messages projectContext() selected, as REFERENCES. Never copies: one
-- durable content substrate, so a transcript rendering and a final-context rendering cannot
-- drift apart. A message the capture policy suppressed has no row here at all -- not a
-- placeholder, not a tombstone, because a row saying "something was here" would itself
-- disclose the conversational structure the member was configured to keep private.
CREATE TABLE call_artifact_context_snapshots (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  handoff_boundary_id text NOT NULL,
  handoff_generation integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT call_artifact_context_snapshots_org_id_uidx UNIQUE (org_id, id),
  CONSTRAINT call_artifact_context_snapshots_call_org_fk
    FOREIGN KEY (org_id, call_id) REFERENCES calls (org_id, id) ON DELETE CASCADE,
  CONSTRAINT call_artifact_context_snapshots_boundary_org_fk
    FOREIGN KEY (org_id, handoff_boundary_id) REFERENCES call_handoff_boundaries (org_id, id) ON DELETE CASCADE,
  CONSTRAINT call_artifact_context_snapshots_generation_uidx UNIQUE (call_id, handoff_generation),
  CONSTRAINT call_artifact_context_snapshots_boundary_uidx UNIQUE (handoff_boundary_id),
  -- The composite-FK target for membership below.
  CONSTRAINT call_artifact_context_snapshots_org_call_id_uidx UNIQUE (org_id, call_id, id),
  CONSTRAINT call_artifact_context_snapshots_generation_chk CHECK (handoff_generation BETWEEN 1 AND 1000)
);

-- `org_id`/`call_id` are carried here so BOTH parents can be reached by a composite key that
-- includes the Call. With independent single-column FKs, a snapshot from Call X and a message
-- from Call Y would each be individually valid and the pair would be accepted -- exactly the
-- cross-Call contamination the adversarial suite probes with direct SQL. Denormalized, the
-- mismatch is unrepresentable rather than merely rejected by application code.
CREATE TABLE call_artifact_context_snapshot_messages (
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  call_id text NOT NULL,
  snapshot_id text NOT NULL,
  artifact_message_id text NOT NULL,
  ordinal integer NOT NULL,

  CONSTRAINT call_artifact_context_snapshot_messages_pkey PRIMARY KEY (snapshot_id, ordinal),
  CONSTRAINT call_artifact_context_snapshot_messages_message_uidx UNIQUE (snapshot_id, artifact_message_id),
  CONSTRAINT call_artifact_context_snapshot_messages_ordinal_chk CHECK (ordinal BETWEEN 1 AND 1000000),
  CONSTRAINT call_artifact_context_snapshot_messages_snapshot_fk
    FOREIGN KEY (org_id, call_id, snapshot_id)
    REFERENCES call_artifact_context_snapshots (org_id, call_id, id) ON DELETE CASCADE,
  CONSTRAINT call_artifact_context_snapshot_messages_message_fk
    FOREIGN KEY (org_id, call_id, artifact_message_id)
    REFERENCES call_artifact_messages (org_id, call_id, id) ON DELETE RESTRICT
);

CREATE INDEX call_artifact_context_snapshot_messages_message_idx
  ON call_artifact_context_snapshot_messages (artifact_message_id);

-- Membership is a historical record; it is never edited.
CREATE OR REPLACE FUNCTION enforce_context_snapshot_message_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Context snapshot membership is append-only'
    USING ERRCODE = '23514', CONSTRAINT = 'call_artifact_context_snapshot_messages_append_only_chk';
END;
$$;

CREATE TRIGGER call_artifact_context_snapshot_messages_append_only_trigger
BEFORE UPDATE ON call_artifact_context_snapshot_messages
FOR EACH ROW EXECUTE FUNCTION enforce_context_snapshot_message_append_only();

COMMENT ON TABLE call_artifact_context_snapshot_messages IS
  'Ordered references to the exact capture-allowed messages the runtime context projection selected. References only -- never copies -- so there is one durable content substrate and no drift.';
```

- [ ] **Step 4: Add the Drizzle tables**

Append to `src/common/db/schema.ts` after `callArtifactLogEvents`:

```ts
/**
 * Durable structural handoff truth.
 *
 * Independent of every customer artifact toggle: a member may keep its words private and still
 * appear here, because this describes the SHAPE of the Call, not its content. Only
 * `state: "completed"` proves the runtime transition actually linearized.
 */
export const callHandoffBoundaries = pgTable(
  "call_handoff_boundaries",
  {
    /** Deterministic: derived from (orgId, callId, handoffNumber). */
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    state: text("state").$type<"prepared" | "completed">().notNull().default("prepared"),
    handoffNumber: integer("handoff_number").notNull(),
    fromMemberName: text("from_member_name"),
    toMemberName: text("to_member_name"),
    contextPlanType: text("context_plan_type").notNull(),
    contextPlanSafeParameters: jsonb("context_plan_safe_parameters").$type<Record<string, unknown>>().notNull().default({}),
    /**
     * The session's COMMIT ORDINAL when this handoff was prepared -- not a durable row's
     * `sequence`. The two diverge whenever capture was suppressed, because the ordinal advances
     * for every committed message while only permitted ones become rows. Provenance only; the
     * selector uses `handoffGeneration` and never reads this.
     */
    outgoingGenerationLastCommitOrdinal: integer("outgoing_generation_last_commit_ordinal"),
    boundaryExecutionAttempt: integer("boundary_execution_attempt").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique("call_handoff_boundaries_number_uidx").on(table.callId, table.handoffNumber),
    index("call_handoff_boundaries_ordered_idx").on(table.orgId, table.callId, table.handoffNumber),
  ],
);

/** One per handoff boundary, written in the SAME transaction as it. */
export const callArtifactContextSnapshots = pgTable(
  "call_artifact_context_snapshots",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    handoffBoundaryId: text("handoff_boundary_id").notNull(),
    /** The generation this membership feeds INTO. Authoritative for the final-context selector. */
    handoffGeneration: integer("handoff_generation").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    unique("call_artifact_context_snapshots_generation_uidx").on(table.callId, table.handoffGeneration),
    unique("call_artifact_context_snapshots_boundary_uidx").on(table.handoffBoundaryId),
  ],
);

/**
 * Ordered references. Never copies. A suppressed message has no row here at all.
 *
 * `orgId`/`callId` are denormalized so both foreign keys can include the Call: independent
 * single-column FKs would each validate while still letting a snapshot from one Call reference
 * a message from another.
 */
export const callArtifactContextSnapshotMessages = pgTable(
  "call_artifact_context_snapshot_messages",
  {
    orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
    callId: text("call_id").notNull(),
    snapshotId: text("snapshot_id").notNull(),
    artifactMessageId: text("artifact_message_id").notNull(),
    ordinal: integer("ordinal").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.snapshotId, table.ordinal] }),
    unique("call_artifact_context_snapshot_messages_message_uidx").on(table.snapshotId, table.artifactMessageId),
    index("call_artifact_context_snapshot_messages_message_idx").on(table.artifactMessageId),
  ],
);
```

Ensure `primaryKey` is imported from `drizzle-orm/pg-core` at the top of the file (check the existing import list; add it if absent). The composite FKs live in the SQL migration only — Drizzle's `references()` helper does not express multi-column FKs in this codebase's style, and the existing `call_artifact_messages` table has the same split (its `*_call_org_fk` is SQL-only). Add `unique("call_artifact_context_snapshots_org_call_id_uidx").on(table.orgId, table.callId, table.id)` to the snapshots table's index list, and the matching `unique("call_artifact_messages_org_call_id_uidx")` to `callArtifactMessages` in Task 1's Drizzle edit, so both migrations and schema stay in agreement.

- [ ] **Step 5: Migrate and run**

Run: `npm run db:migrate && npm run test:integration -- call-artifact-context-history && npm run typecheck`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add migrations/0044_call_artifact_context_history.sql src/common/db/schema.ts tests/integration/call-artifact-context-history.e2e.spec.ts
git commit -m "feat(4d): add structural handoff boundary and context snapshot tables"
```

---

### Task 3: Deterministic identity helpers

**Files:**
- Create: `src/modules/runtime/context-history/context-history-identity.ts`
- Test: `tests/unit/context-history-identity.spec.ts`

**Interfaces:**
- Consumes: `deriveArtifactId(prefix, domain, parts)` from `../artifacts/derived-identity.js`
- Produces:
  - `deriveHandoffBoundaryId(input: { orgId: string; callId: string; handoffNumber: number }): string`
  - `deriveContextSnapshotId(input: { orgId: string; callId: string; handoffNumber: number }): string`
  - `assertHandoffNumber(handoffNumber: number): void`

- [ ] **Step 1: Write the failing test**

Create `tests/unit/context-history-identity.spec.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  assertHandoffNumber,
  deriveContextSnapshotId,
  deriveHandoffBoundaryId,
} from "../../src/modules/runtime/context-history/context-history-identity.js";

describe("context history identity", () => {
  const base = { orgId: "org_1", callId: "call_1", handoffNumber: 1 };

  it("is deterministic", () => {
    expect(deriveHandoffBoundaryId(base)).toBe(deriveHandoffBoundaryId(base));
  });

  it("separates boundary and snapshot identities for the same handoff", () => {
    expect(deriveHandoffBoundaryId(base)).not.toBe(deriveContextSnapshotId(base));
  });

  it("separates handoffs within a Call", () => {
    expect(deriveHandoffBoundaryId(base)).not.toBe(deriveHandoffBoundaryId({ ...base, handoffNumber: 2 }));
  });

  it("separates Calls", () => {
    expect(deriveHandoffBoundaryId(base)).not.toBe(deriveHandoffBoundaryId({ ...base, callId: "call_2" }));
  });

  it("rejects a handoff number outside the supported range", () => {
    expect(() => assertHandoffNumber(0)).toThrow();
    expect(() => assertHandoffNumber(1001)).toThrow();
    expect(() => assertHandoffNumber(1.5)).toThrow();
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run test:unit -- context-history-identity`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

Create `src/modules/runtime/context-history/context-history-identity.ts`:

```ts
import { deriveArtifactId } from "../artifacts/derived-identity.js";

/**
 * The logical identity of one structural handoff boundary.
 *
 * Derived rather than minted for the same reason the artifact rows are: an ambiguous write must
 * be retriable without creating a second record of a transfer that happened once. The domain
 * string differs from the snapshot's, so the two rows for one handoff never collide.
 */
export function deriveHandoffBoundaryId(input: {
  orgId: string;
  callId: string;
  handoffNumber: number;
}): string {
  assertHandoffNumber(input.handoffNumber);
  return deriveArtifactId("chb", "acalys.handoff.boundary.v1", [
    input.orgId,
    input.callId,
    String(input.handoffNumber),
  ]);
}

export function deriveContextSnapshotId(input: {
  orgId: string;
  callId: string;
  handoffNumber: number;
}): string {
  assertHandoffNumber(input.handoffNumber);
  return deriveArtifactId("ccs", "acalys.context.snapshot.v1", [
    input.orgId,
    input.callId,
    String(input.handoffNumber),
  ]);
}

export function assertHandoffNumber(handoffNumber: number): void {
  if (!Number.isInteger(handoffNumber) || handoffNumber < 1 || handoffNumber > 1_000) {
    throw new Error("A handoff number must be an integer between 1 and 1000.");
  }
}
```

- [ ] **Step 4: Run the tests**

Run: `npm run test:unit -- context-history-identity`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/modules/runtime/context-history/context-history-identity.ts tests/unit/context-history-identity.spec.ts
git commit -m "feat(4d): add deterministic handoff boundary and context snapshot identities"
```

---

### Task 4: `RuntimeContextMessage` envelope

**Files:**
- Modify: `src/modules/runtime/runtime-adapters.ts` (add type after `RuntimeConversationMessage`, ~line 46)
- Modify: `src/modules/runtime/runtime-context-plan.ts` (whole file — retype)
- Modify: `src/modules/runtime/runtime-handoff.ts:150-219` (`planHandoff` types)
- Modify: `src/modules/runtime/runtime-session.ts` (the `messages` field and every site that reads/writes it)
- Test: `tests/unit/runtime-context-message-envelope.spec.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks
- Produces:
  - `RuntimeContextMessage = { logicalMessageId: string; message: RuntimeConversationMessage }` (exported from `runtime-adapters.ts`)
  - `projectContext(plan, messages: readonly RuntimeContextMessage[], variables, handoverIndex, previousSystemPrompt?): ContextProjection` where `ContextProjection.messages: RuntimeContextMessage[]`

**Critical constraint:** `RuntimeConversationMessage` itself is NOT modified. Wherever a model request is built, unwrap to `.message` first.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/runtime-context-message-envelope.spec.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { RuntimeContextMessage } from "../../src/modules/runtime/runtime-adapters.js";
import { projectContext } from "../../src/modules/runtime/runtime-context-plan.js";

function envelope(id: string, role: "user" | "assistant", content: string): RuntimeContextMessage {
  return { logicalMessageId: id, message: { role, content } };
}

const PLAN = { includePreviousSystemPrompt: false, variableMode: "all" as const };

describe("projectContext over identity envelopes", () => {
  const history: RuntimeContextMessage[] = [
    envelope("m1", "user", "one"),
    envelope("m2", "assistant", "two"),
    envelope("m3", "user", "three"),
  ];

  it("preserves logical identity through a last-n projection", () => {
    const result = projectContext({ ...PLAN, historyMode: "last-n", lastMessageCount: 2 }, history, {}, 0);
    expect(result.messages.map((entry) => entry.logicalMessageId)).toEqual(["m2", "m3"]);
  });

  it("preserves logical identity through a full projection", () => {
    const result = projectContext({ ...PLAN, historyMode: "full" }, history, {}, 0);
    expect(result.messages.map((entry) => entry.logicalMessageId)).toEqual(["m1", "m2", "m3"]);
  });

  it("carries nothing for none", () => {
    const result = projectContext({ ...PLAN, historyMode: "none" }, history, {}, 0);
    expect(result.messages).toEqual([]);
  });

  it("drops the outgoing member's own turns for previous-assistant", () => {
    const result = projectContext({ ...PLAN, historyMode: "previous-assistant" }, history, {}, 1);
    expect(result.messages.map((entry) => entry.logicalMessageId)).toEqual(["m1"]);
  });
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run test:unit -- runtime-context-message-envelope`
Expected: FAIL — `RuntimeContextMessage` is not exported.

- [ ] **Step 3: Add the envelope type**

In `src/modules/runtime/runtime-adapters.ts`, immediately after the `RuntimeConversationMessage` type (leave that type unchanged):

```ts
/**
 * A conversation message plus its durable logical identity.
 *
 * The identity is INTERNAL. `RuntimeConversationMessage` above is what a provider sees, and it
 * deliberately stays free of Acalys persistence identifiers -- sending our row ids to an LLM
 * would leak internal structure into a third party's logs for no benefit.
 *
 * Kept as one envelope rather than a parallel id array because two arrays that must stay in
 * lockstep eventually will not, and the failure would silently mis-attribute conversation.
 */
export type RuntimeContextMessage = {
  readonly logicalMessageId: string;
  readonly message: RuntimeConversationMessage;
};
```

- [ ] **Step 4: Retype `projectContext`**

In `src/modules/runtime/runtime-context-plan.ts`: change the import to bring in `RuntimeContextMessage`, change `ContextProjection.messages` to `RuntimeContextMessage[]`, change `spokenOnly` and `projectContext` signatures to take/return `RuntimeContextMessage`. The only body changes are the role/toolCalls accesses moving one level down:

```ts
function spokenOnly(messages: readonly RuntimeContextMessage[]): RuntimeContextMessage[] {
  return messages.filter(
    (entry) => (entry.message.role === "user" || entry.message.role === "assistant")
      && !entry.message.toolCalls?.length,
  );
}
```

and the final map becoming a shallow copy that preserves identity:

```ts
    messages: carried.map((entry) => ({
      logicalMessageId: entry.logicalMessageId,
      message: { ...entry.message },
    })),
```

Leave the `switch` on `historyMode` otherwise untouched — `slice`, `filter`, and the spread all work identically on envelopes.

- [ ] **Step 5: Propagate through handoff and session**

In `src/modules/runtime/runtime-handoff.ts`, change `PlanHandoffInput.messages` and the `HandoffOutcome`'s `context` to use `RuntimeContextMessage`.

In `src/modules/runtime/runtime-session.ts`:
- change the `messages` field to `private readonly messages: RuntimeContextMessage[] = [];`
- in `history()`, return the unwrapped conversation messages so existing consumers (variable extraction, the graph directory's `messages()` callback) are unaffected: `return this.messages.map((entry) => ({ ...entry.message }));`
- wherever a `RuntimeModelRequest` is built, map `this.messages` to `entry.message` before passing it
- `applyTransfer` keeps pushing `context.messages` (now envelopes) — no logic change

Follow the compiler: `npm run typecheck` will list every site that needs the `.message` hop.

- [ ] **Step 6: Run the tests**

Run: `npm run test:unit -- runtime-context-message-envelope && npm run typecheck`
Expected: PASS

- [ ] **Step 7: Run the full existing suite to catch regressions**

Run: `npm run test:unit && npm run test:integration`
Expected: PASS — especially the existing transcript and variable-extraction tests, which must be unaffected.

- [ ] **Step 8: Commit**

```bash
git add src/modules/runtime/runtime-adapters.ts src/modules/runtime/runtime-context-plan.ts src/modules/runtime/runtime-handoff.ts src/modules/runtime/runtime-session.ts tests/unit/runtime-context-message-envelope.spec.ts
git commit -m "feat(4d): carry logical message identity through context projection"
```

---

### Task 5: Stamp generation and identity at the commit boundary

**Files:**
- Modify: `src/modules/runtime/runtime-session.ts:390-434` (`commitMessage`)
- Modify: `src/modules/runtime/transcript/runtime-message-sink.ts` (`CommittedRuntimeMessage`)
- Modify: `src/modules/runtime/transcript/transcript-capture.service.ts:88-133` (`capture`)
- Test: `tests/integration/call-artifact-context-history.e2e.spec.ts`

**Interfaces:**
- Consumes: `RuntimeContextMessage` (Task 4), `handoffGeneration` column (Task 1), `deriveArtifactMessageId` (existing)
- Produces: `CommittedRuntimeMessage.handoffGeneration: number`; every captured row carries the generation active at its commit

- [ ] **Step 1: Write the failing test**

Add to the integration suite. Build an A→B Squad Call (mirror the existing Squad handoff test setup in `tests/integration/call-transcript-artifact.e2e.spec.ts` — reuse its Squad creation helpers verbatim):

```ts
it("stamps the outgoing generation on the farewell and the arriving generation after transfer", async () => {
  const rows = await db.db.select().from(callArtifactMessages)
    .where(eq(callArtifactMessages.callId, callId))
    .orderBy(asc(callArtifactMessages.sequence));
  const generations = rows.map((row) => row.handoffGeneration);
  // Monotonic, starts at 0, and increments exactly once for one handoff.
  expect(generations[0]).toBe(0);
  expect(Math.max(...generations)).toBe(1);
  expect([...generations].sort((a, b) => a - b)).toEqual(generations);
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run test:integration -- call-artifact-context-history`
Expected: FAIL — every row is generation 0.

- [ ] **Step 3: Extend `CommittedRuntimeMessage`**

In `src/modules/runtime/transcript/runtime-message-sink.ts`, add to the type:

```ts
  /**
   * The Squad member segment active at commit time.
   *
   * Read here rather than derived later for the same reason `plan` is: a handoff that happens
   * afterwards must not retroactively reassign what was already said to the member that
   * followed.
   */
  readonly handoffGeneration: number;
```

- [ ] **Step 4: Stamp it in `commitMessage`**

In `src/modules/runtime/runtime-session.ts`, `commitMessage` currently pushes a bare message. Change the push to build an envelope, and pass the generation to the sink:

```ts
    const ordinal = this.commitOrdinal + 1;
    const logicalMessageId = deriveArtifactMessageId({
      orgId: this.admission.orgId,
      callId: this.admission.callId,
      executionAttempt: this.executionAttempt,
      ordinal,
    });
    this.messages.push({ logicalMessageId, message });
    this.commitOrdinal = ordinal;
```

and in the `messageSink.capture({...})` call add:

```ts
        handoffGeneration: this.handoffState.handoffsSoFar,
```

**`RuntimeSession` does not currently know its execution attempt** — verified: the worker binds `claim.attempt` into the *sink context* (`runtime-worker.ts`, `transcripts.createSink({ ..., executionAttempt: claim.attempt })`), not into the session. Add it as a new constructor parameter, after `artifactLog`:

```ts
    /**
     * Which execution attempt this session is. Part of every committed message's logical
     * identity, so the session must know it rather than leaving it to the sink -- the id has to
     * exist in memory the moment a message is committed, not only when it is persisted.
     *
     * Defaulted for the unit tests, which retain nothing and so cannot produce a conflicting
     * identity. A session that DOES retain is checked in the constructor: see below.
     */
    private readonly executionAttempt: number = 1,
```

The default keeps existing unit-test call sites compiling, but a silent `1` in a session that actually persists would mint message identities that disagree with the sink's own `executionAttempt` — two records of one utterance, or a collision across attempts. So add a constructor guard that makes the inconsistent composition impossible rather than merely unlikely:

```ts
    // A session that retains anything must agree with its producers about which attempt it is.
    // Defaulting silently here would mint logical identities under attempt 1 while the sink
    // wrote rows under attempt 2 -- the same utterance recorded twice, or a collision.
    if (this.messageSink && !Number.isInteger(executionAttempt)) {
      throw new Error("A RuntimeSession with a message sink requires its real execution attempt.");
    }
```

The worker passes `claim.attempt` (Task 7 wires it). Confirm with `npm run typecheck`.

- [ ] **Step 5: Persist it**

In `transcript-capture.service.ts`'s `capture`, add to the insert values:

```ts
        handoffGeneration: message.handoffGeneration,
```

- [ ] **Step 6: Run the tests**

Run: `npm run test:integration -- call-artifact-context-history && npm run test:integration -- call-transcript-artifact`
Expected: PASS, including all existing transcript assertions.

- [ ] **Step 7: Commit**

```bash
git add src/modules/runtime/runtime-session.ts src/modules/runtime/transcript/runtime-message-sink.ts src/modules/runtime/transcript/transcript-capture.service.ts tests/integration/call-artifact-context-history.e2e.spec.ts
git commit -m "feat(4d): stamp handoff generation and logical identity at the commit boundary"
```

---

### Task 6: Structural persistence service (prepare/complete, fenced)

**Files:**
- Create: `src/modules/runtime/context-history/context-snapshot.service.ts`
- Modify: `src/modules/runtime/runtime.module.ts`
- Test: `tests/integration/call-artifact-context-history.e2e.spec.ts`

**Interfaces:**
- Consumes: `deriveHandoffBoundaryId`/`deriveContextSnapshotId` (Task 3), `RuntimeContextMessage` (Task 4), `validateExecutionAuthority`/`RuntimeExecutionAuthority` from `../runtime-execution-fence.js`, the three tables (Task 2)
- Produces:
  - `ContextSnapshotService.prepare(input: PrepareHandoffStructureInput): Promise<{ boundaryId: string } | null>`
  - `ContextSnapshotService.complete(input: { authority: RuntimeExecutionAuthority; orgId: string; callId: string; handoffNumber: number }): Promise<void>`
  - `type PrepareHandoffStructureInput = { authority: RuntimeExecutionAuthority; orgId: string; callId: string; handoffNumber: number; executionAttempt: number; fromMemberName: string | null; toMemberName: string | null; contextPlanType: string; contextPlanSafeParameters: Record<string, unknown>; outgoingGenerationLastCommitOrdinal: number | null; projectedMessageIds: readonly string[] }`

- [ ] **Step 1: Write the failing test**

```ts
it("writes only capture-allowed messages into snapshot membership", async () => {
  // A→B where A's messages were captured. Prepare a snapshot whose projection references one
  // real captured message id and one id that was never captured (privacy-suppressed).
  const result = await snapshots.prepare({
    authority, orgId, callId, handoffNumber: 1, executionAttempt: 1,
    fromMemberName: "A", toMemberName: "B",
    contextPlanType: "full", contextPlanSafeParameters: {},
    outgoingGenerationLastCommitOrdinal: 2,
    projectedMessageIds: [capturedId, "cmsg_neverpersisted000000"],
  });
  expect(result).not.toBeNull();
  const rows = await db.db.select().from(callArtifactContextSnapshotMessages);
  expect(rows.map((row) => row.artifactMessageId)).toEqual([capturedId]);
  expect(rows[0]?.ordinal).toBe(1);
});

it("leaves a prepared boundary prepared until completion is proven", async () => {
  const [boundary] = await db.db.select().from(callHandoffBoundaries)
    .where(eq(callHandoffBoundaries.callId, callId));
  expect(boundary?.state).toBe("prepared");
});

it("rejects preparation from a stale execution authority", async () => {
  await expect(snapshots.prepare({ ...validInput, authority: staleAuthority })).rejects.toThrow();
});

it("is idempotent for an identical retry", async () => {
  await snapshots.prepare(validInput);
  await snapshots.prepare(validInput);
  const rows = await db.db.select().from(callArtifactContextSnapshotMessages);
  expect(rows.length).toBe(expectedMembershipCount);
});

it("refuses a retry that carries a different handoff", async () => {
  await snapshots.prepare(validInput);
  await expect(snapshots.prepare({ ...validInput, toMemberName: "SomeoneElse" }))
    .rejects.toThrow(/HANDOFF_BOUNDARY_CONFLICT/);
});

it("never extends the membership of an already-recorded snapshot", async () => {
  await snapshots.prepare(validInput);
  const before = await db.db.select().from(callArtifactContextSnapshotMessages);
  // A late retry carrying MORE projected messages must not append them at higher ordinals.
  await snapshots.prepare({ ...validInput, projectedMessageIds: [...validInput.projectedMessageIds, extraCapturedId] });
  const after = await db.db.select().from(callArtifactContextSnapshotMessages);
  expect(after.length).toBe(before.length);
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run test:integration -- call-artifact-context-history`
Expected: FAIL — `ContextSnapshotService` does not exist.

- [ ] **Step 3: Implement the service**

Create `src/modules/runtime/context-history/context-snapshot.service.ts`:

```ts
import { Injectable } from "@nestjs/common";
import { and, eq, inArray } from "drizzle-orm";
import { databaseAuthorityNow } from "../../../common/db/authority-time.js";
import { Database } from "../../../common/db/database.js";
import {
  callArtifactContextSnapshotMessages,
  callArtifactContextSnapshots,
  callArtifactMessages,
  callHandoffBoundaries,
} from "../../../common/db/schema.js";
import { validateExecutionAuthority, type RuntimeExecutionAuthority } from "../runtime-execution-fence.js";
import { deriveContextSnapshotId, deriveHandoffBoundaryId } from "./context-history-identity.js";

export type PrepareHandoffStructureInput = {
  authority: RuntimeExecutionAuthority;
  orgId: string;
  callId: string;
  handoffNumber: number;
  executionAttempt: number;
  fromMemberName: string | null;
  toMemberName: string | null;
  contextPlanType: string;
  contextPlanSafeParameters: Record<string, unknown>;
  outgoingGenerationLastCommitOrdinal: number | null;
  /** The literal output of projectContext(), in order, as logical message identities. */
  projectedMessageIds: readonly string[];
};

/**
 * Durable structural truth for one handoff.
 *
 * Two phases, and the split is the whole point. `prepare` records what the context projection
 * selected, before the in-memory transfer happens. `complete` records that the transfer
 * actually happened. A process that dies in between leaves a `prepared` row, which reads as
 * degraded rather than as a handoff -- because the database genuinely cannot tell, on its own,
 * whether the live session ever switched members.
 *
 * A deterministic id makes a retry IDEMPOTENT. It does not make a later process AUTHORIZED to
 * promote a prepared row, so nothing here ever promotes one outside the owning execution.
 */
@Injectable()
export class ContextSnapshotService {
  constructor(private readonly database: Database) {}

  async prepare(input: PrepareHandoffStructureInput): Promise<{ boundaryId: string } | null> {
    validateExecutionAuthority(input.authority);
    const boundaryId = deriveHandoffBoundaryId(input);
    const snapshotId = deriveContextSnapshotId(input);

    return this.database.db.transaction(async (tx) => {
      /**
       * A retry must reproduce the SAME record, not extend it.
       *
       * A deterministic id makes the insert idempotent, but idempotent is not the same as
       * immutable: a second call carrying a different projection would skip the conflicting
       * header rows and then happily append extra membership at higher ordinals, quietly
       * rewriting what the destination member was shown. So an existing boundary is compared
       * against this request and a genuine difference is refused rather than merged.
       */
      const [existing] = await tx.select().from(callHandoffBoundaries)
        .where(eq(callHandoffBoundaries.id, boundaryId)).limit(1).for("update");

      if (existing) {
        const identical = existing.orgId === input.orgId
          && existing.callId === input.callId
          && existing.handoffNumber === input.handoffNumber
          && existing.contextPlanType === input.contextPlanType
          && existing.boundaryExecutionAttempt === input.executionAttempt
          && (existing.fromMemberName ?? null) === input.fromMemberName
          && (existing.toMemberName ?? null) === input.toMemberName;
        if (!identical) {
          throw Errors.conflict(
            "HANDOFF_BOUNDARY_CONFLICT",
            "A different handoff was already recorded for this Call and handoff number.",
          );
        }
        // Already recorded, including its membership. Nothing to add -- and a completed
        // boundary must never gain new membership from a late retry.
        return { boundaryId };
      }

      await tx.insert(callHandoffBoundaries).values({
        id: boundaryId,
        orgId: input.orgId,
        callId: input.callId,
        state: "prepared",
        handoffNumber: input.handoffNumber,
        fromMemberName: input.fromMemberName,
        toMemberName: input.toMemberName,
        contextPlanType: input.contextPlanType,
        contextPlanSafeParameters: input.contextPlanSafeParameters,
        outgoingGenerationLastCommitOrdinal: input.outgoingGenerationLastCommitOrdinal,
        boundaryExecutionAttempt: input.executionAttempt,
      });

      await tx.insert(callArtifactContextSnapshots).values({
        id: snapshotId,
        orgId: input.orgId,
        callId: input.callId,
        handoffBoundaryId: boundaryId,
        handoffGeneration: input.handoffNumber,
      });

      // THE privacy filter, applied at write time rather than at render time. A projected
      // message that policy never allowed to be captured has no durable row, so it gets no
      // reference here either -- not a placeholder, not a tombstone. A membership row saying
      // "something was here" would disclose the structure the member kept private.
      const available = input.projectedMessageIds.length > 0
        ? await tx.select({ id: callArtifactMessages.id }).from(callArtifactMessages).where(and(
            eq(callArtifactMessages.orgId, input.orgId),
            eq(callArtifactMessages.callId, input.callId),
            inArray(callArtifactMessages.id, [...input.projectedMessageIds]),
          ))
        : [];
      const availableIds = new Set(available.map((row) => row.id));

      // Ordinals number the RETAINED references contiguously from 1. This is position among
      // what survived capture policy, which is deliberately not the position in the live
      // projection: a suppressed message leaves no gap here, because a gap would itself
      // disclose that something was removed.
      const rows = input.projectedMessageIds
        .filter((id) => availableIds.has(id))
        .map((id, index) => ({
          orgId: input.orgId,
          callId: input.callId,
          snapshotId,
          artifactMessageId: id,
          ordinal: index + 1,
        }));
      if (rows.length > 0) await tx.insert(callArtifactContextSnapshotMessages).values(rows);
      return { boundaryId };
    });
  }

  /**
   * Promote to `completed`. Callable ONLY by the execution that prepared it, after its own
   * `applyTransfer` returned -- that live execution is the only thing that actually knows the
   * transition linearized. Nothing reconciles a prepared row later.
   */
  async complete(input: {
    authority: RuntimeExecutionAuthority;
    orgId: string;
    callId: string;
    handoffNumber: number;
  }): Promise<void> {
    validateExecutionAuthority(input.authority);
    const boundaryId = deriveHandoffBoundaryId(input);
    const now = await databaseAuthorityNow(this.database.db);
    await this.database.db.update(callHandoffBoundaries)
      .set({ state: "completed", updatedAt: now })
      .where(and(
        eq(callHandoffBoundaries.orgId, input.orgId),
        eq(callHandoffBoundaries.id, boundaryId),
        eq(callHandoffBoundaries.state, "prepared"),
      ));
  }
}
```

- [ ] **Step 4: Register in the module**

In `src/modules/runtime/runtime.module.ts`, add `ContextSnapshotService` to both `providers` and `exports` (follow how `TranscriptCaptureService` is registered).

- [ ] **Step 5: Run the tests**

Run: `npm run test:integration -- call-artifact-context-history && npm run typecheck`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/modules/runtime/context-history/context-snapshot.service.ts src/modules/runtime/runtime.module.ts tests/integration/call-artifact-context-history.e2e.spec.ts
git commit -m "feat(4d): add fenced prepare/complete structural handoff persistence"
```

---

### Task 7: Wire the snapshot into the live handoff

**Files:**
- Modify: `src/modules/runtime/runtime-session.ts:708-825` (`performHandoff`)
- Modify: `src/bin/runtime-worker.ts:125-230`
- Test: `tests/integration/call-artifact-context-history.e2e.spec.ts`

**Interfaces:**
- Consumes: `ContextSnapshotService` (Task 6), envelope-typed projection (Task 4)
- Produces: a real A→B Call leaves exactly one `completed` boundary with correct membership

**Ordering is load-bearing** (spec, "Transactional semantics"): prepare → `applyTransfer()` → complete. Prepare must be non-blocking on failure; a database problem must never strand a caller with the wrong Assistant.

- [ ] **Step 1: Write the failing test**

```ts
it("records a completed boundary and exact membership for a real handoff", async () => {
  const [boundary] = await db.db.select().from(callHandoffBoundaries)
    .where(eq(callHandoffBoundaries.callId, callId));
  expect(boundary?.state).toBe("completed");
  expect(boundary?.handoffNumber).toBe(1);
  expect(boundary?.contextPlanType).toBe("full");

  const membership = await db.db.select().from(callArtifactContextSnapshotMessages)
    .orderBy(asc(callArtifactContextSnapshotMessages.ordinal));
  expect(membership.length).toBeGreaterThan(0);
});

it("does not fail the handoff when structural persistence fails", async () => {
  // Point the session at a snapshot service whose prepare() always rejects; the caller must
  // still reach member B.
  expect(session.activeMember()).toBe("B");
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm run test:integration -- call-artifact-context-history`
Expected: FAIL — no boundary rows are written.

- [ ] **Step 3: Add the two new dependencies to the session**

`RuntimeSession`'s constructor already takes optional collaborators (`messageSink`, `artifactLog`). Add two more parameters after the `executionAttempt` one from Task 5. First the sink interface — declared in `context-snapshot.service.ts` and imported, an interface rather than the concrete service so the session stays testable without a database, exactly as `RuntimeMessageSink` does:

```ts
export type RuntimeContextHistorySink = {
  prepare(input: PrepareHandoffStructureInput): Promise<{ boundaryId: string } | null>;
  complete(input: { authority: RuntimeExecutionAuthority; orgId: string; callId: string; handoffNumber: number }): Promise<void>;
};
```

Then the constructor parameters:

```ts
    /** Where structural handoff truth goes. Absent in unit tests, which retain nothing. */
    private readonly contextHistory?: RuntimeContextHistorySink,
    /**
     * This execution's fencing authority.
     *
     * `RuntimeSession` does not currently hold one -- the worker owns it and uses it for
     * heartbeat/finish. Structural handoff writes need it for the same reason those do: a
     * worker that has lost its lease must not be able to write this Call's history.
     */
    private readonly executionAuthority?: RuntimeExecutionAuthority,
```

Both optional, so every existing `new RuntimeSession(...)` call site in the unit tests keeps compiling unchanged. The guard in Step 4 (`if (this.contextHistory && this.executionAuthority)`) is what makes a session without them behave exactly as it does today.

But "both absent" and "both present" are the only coherent compositions — a `contextHistory` with no authority would silently record nothing, which looks identical to a Call that had no handoffs and is exactly the ambiguity the `prepared`/`completed` split exists to eliminate. Extend the Task 5 constructor guard so the half-wired case fails at construction rather than at read time:

```ts
    // Half-wired is worse than unwired: structural writes would be skipped silently, and the
    // read side cannot tell "never configured" apart from "configured and lost".
    if (this.contextHistory && !this.executionAuthority) {
      throw new Error("A RuntimeSession with a context history sink requires an execution authority.");
    }
```

- [ ] **Step 4: Call prepare before the transfer, complete after**

In `performHandoff`, between the `extractVariables` call and `applyTransfer`:

```ts
    const handoffNumber = this.handoffState.handoffsSoFar + 1;
    // Structural truth is written BEFORE the in-memory swap, and its failure never blocks the
    // swap: a live conversation outranks its artifact, exactly as transcript capture does.
    let prepared = false;
    if (this.contextHistory && this.executionAuthority) {
      try {
        await this.contextHistory.prepare({
          authority: this.executionAuthority,
          orgId: this.admission.orgId,
          callId: this.admission.callId,
          handoffNumber,
          executionAttempt: this.executionAttempt,
          fromMemberName: fromMember,
          toMemberName: resolved.memberName,
          contextPlanType: outcome.contextPlanType,
          contextPlanSafeParameters: outcome.contextPlanSafeParameters,
          outgoingGenerationLastCommitOrdinal: this.commitOrdinal,
          projectedMessageIds: outcome.context.messages.map((entry) => entry.logicalMessageId),
        });
        prepared = true;
      } catch {
        // Recorded as a degraded artifact by the read-side integrity check, never as a turn
        // failure that would drop a live caller.
      }
    }

    await this.applyTransfer(resolved, { ...outcome.context, variables: extracted });

    // Only now is the transition proven. This session is the only thing that knows it.
    if (prepared && this.contextHistory && this.executionAuthority) {
      try {
        await this.contextHistory.complete({
          authority: this.executionAuthority,
          orgId: this.admission.orgId,
          callId: this.admission.callId,
          handoffNumber,
        });
      } catch {
        // Leaves the boundary `prepared`. Correct: nothing may promote it later.
      }
    }
```

`outcome.contextPlanType` and `outcome.contextPlanSafeParameters` must be surfaced by `planHandoff` — add them to `HandoffOutcome` for the `transfer` decision, populated from the resolved `ContextPlan` (`historyMode` and a sanitized subset: `lastMessageCount`, `variableMode`, `includePreviousSystemPrompt` only — never `selectedVariables` values or any content).

- [ ] **Step 5: Wire the worker**

In `src/bin/runtime-worker.ts`, after the log artifact wiring (~line 180) and before `runtime = new RuntimeSession(...)` (~line 221), resolve the service:

```ts
const contextHistory = application.get(ContextSnapshotService);
```

Then extend the `new RuntimeSession(...)` call with the three new trailing arguments, in constructor order — `executionAttempt` (Task 5), then `contextHistory`, then the authority. The worker already builds an execution authority for its heartbeat/finish calls; pass that same value rather than constructing a second one, so a lost lease invalidates structural writes and the heartbeat together:

```ts
    claim.attempt,
    contextHistory,
    executionAuthority,
```

If the worker holds the authority's parts (`sessionId`, `workerId`, `jobId`, `leaseToken`, `attempt`) rather than an assembled object, assemble it once above and reuse it for both — do not duplicate the literal.

- [ ] **Step 6: Run the tests**

Run: `npm run test:integration -- call-artifact-context-history && npm run typecheck`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add src/modules/runtime/runtime-session.ts src/modules/runtime/runtime-handoff.ts src/bin/runtime-worker.ts tests/integration/call-artifact-context-history.e2e.spec.ts
git commit -m "feat(4d): persist structural handoff truth around the live transfer"
```

---

### Task 8: Integrity checker and the two selectors

**Files:**
- Create: `src/modules/runtime/context-history/artifact-history-selector.service.ts`
- Create: `src/modules/runtime/context-history/full-message-history-policy.ts`
- Modify: `src/modules/runtime/runtime.module.ts`
- Test: `tests/integration/call-artifact-context-history.e2e.spec.ts`

**Interfaces:**
- Consumes: all three tables, `handoffGeneration`
- Produces:
  - `ArtifactHistorySelectorService.checkIntegrity(input: { orgId: string; callId: string }): Promise<{ valid: true } | { valid: false; reason: HistoryIntegrityFailure }>`
  - `ArtifactHistorySelectorService.selectFullHistory(input: { orgId: string; callId: string }): Promise<ArtifactMessageRow[]>`
  - `ArtifactHistorySelectorService.selectFinalContext(input: { orgId: string; callId: string }): Promise<ArtifactMessageRow[]>` — throws `HistoryDegradedError` when integrity fails
  - `type HistoryIntegrityFailure = "prepared_boundary" | "boundary_gap" | "missing_snapshot" | "snapshot_mismatch" | "generation_overrun"`
  - `type FullMessageHistoryInputs = { entryMemberValue: boolean | undefined; visitedMemberValues: readonly (boolean | undefined)[]; squadOverrideValue: boolean | undefined }`
  - `resolveFullMessageHistoryEffective(inputs: FullMessageHistoryInputs): boolean` — **throws** until 4D.2 resolves the precedence; `FULL_MESSAGE_HISTORY_DEFAULT` is the callable constant

- [ ] **Step 1: Write the failing tests**

```ts
it("returns all captured messages for full history", async () => {
  const rows = await selector.selectFullHistory({ orgId, callId });
  expect(rows.map((row) => row.content)).toEqual(allCapturedContentsInOrder);
});

it("returns snapshot membership plus the final generation for final context", async () => {
  const rows = await selector.selectFinalContext({ orgId, callId });
  expect(rows.map((row) => row.id)).toEqual([...snapshotMemberIds, ...finalGenerationIds]);
});

it("uses the snapshot's generation when the final member captured nothing", async () => {
  // B is fully suppressed: generation 1 has zero rows. The suffix must be empty, NOT
  // generation 0's rows.
  const rows = await selector.selectFinalContext({ orgId, callId });
  expect(rows.map((row) => row.id)).toEqual(snapshotMemberIds);
});

it("fails closed on a surviving prepared boundary", async () => {
  await expect(selector.selectFinalContext({ orgId, callId })).rejects.toThrow(HistoryDegradedError);
});

it("fails closed on a non-contiguous completed boundary sequence", async () => {
  // handoff 1 missing entirely, handoff 2 completed: MAX comparison alone would pass.
  const result = await selector.checkIntegrity({ orgId, callId });
  expect(result).toEqual({ valid: false, reason: "boundary_gap" });
});

it("fails closed when a completed boundary has lost its snapshot", async () => {
  await db.db.execute(sql`DELETE FROM call_artifact_context_snapshots WHERE handoff_boundary_id = ${boundaryId}`);
  const result = await selector.checkIntegrity({ orgId, callId });
  expect(result).toEqual({ valid: false, reason: "missing_snapshot" });
  // And critically, it must not degrade into returning FULL history.
  await expect(selector.selectFinalContext({ orgId, callId })).rejects.toThrow(HistoryDegradedError);
});

it("returns everything for a Call with no handoff", async () => {
  const rows = await selector.selectFinalContext({ orgId, callId });
  expect(rows).toEqual(await selector.selectFullHistory({ orgId, callId }));
});

it("never returns another organization's rows", async () => {
  const rows = await selector.selectFullHistory({ orgId: otherOrgId, callId });
  expect(rows).toEqual([]);
});
```

- [ ] **Step 2: Run and confirm they fail**

Run: `npm run test:integration -- call-artifact-context-history`
Expected: FAIL — service does not exist.

- [ ] **Step 3: Implement the selector**

Create `src/modules/runtime/context-history/artifact-history-selector.service.ts`:

```ts
import { Injectable } from "@nestjs/common";
import { and, asc, eq, inArray } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import {
  callArtifactContextSnapshotMessages,
  callArtifactContextSnapshots,
  callArtifactMessages,
  callHandoffBoundaries,
} from "../../../common/db/schema.js";

export type HistoryIntegrityFailure =
  | "prepared_boundary"
  | "boundary_gap"
  | "missing_snapshot"
  | "snapshot_mismatch"
  | "generation_overrun";

/**
 * Raised instead of returning a plausible-looking answer.
 *
 * Falling back to full history when the structural record is incomplete would silently turn a
 * customer's `fullMessageHistoryEnabled=false` into full history -- the wrong failure direction,
 * and one nobody would notice.
 */
export class HistoryDegradedError extends Error {
  constructor(readonly reason: HistoryIntegrityFailure) {
    super("The Call's structural handoff record is incomplete; a final-context artifact cannot be produced.");
    this.name = "HistoryDegradedError";
  }
}

@Injectable()
export class ArtifactHistorySelectorService {
  constructor(private readonly database: Database) {}

  async checkIntegrity(input: { orgId: string; callId: string }): Promise<{ valid: true } | { valid: false; reason: HistoryIntegrityFailure }> {
    const boundaries = await this.database.db.select().from(callHandoffBoundaries).where(and(
      eq(callHandoffBoundaries.orgId, input.orgId),
      eq(callHandoffBoundaries.callId, input.callId),
    )).orderBy(asc(callHandoffBoundaries.handoffNumber));

    // A prepared row means the durable record was written but the transfer was never proven.
    // It is ambiguous by construction and nothing may resolve it after the fact.
    if (boundaries.some((row) => row.state === "prepared")) return { valid: false, reason: "prepared_boundary" };

    // Contiguity, not endpoints. A missing EARLIER handoff leaves both MAXes agreeing, so an
    // endpoint comparison alone would not notice it.
    const completed = boundaries.filter((row) => row.state === "completed");
    const contiguous = completed.every((row, index) => row.handoffNumber === index + 1);
    if (!contiguous) return { valid: false, reason: "boundary_gap" };

    /**
     * Every completed boundary must still have exactly its own snapshot.
     *
     * Written in one transaction, so this cannot drift on its own -- but without the check, a
     * deleted or corrupted snapshot would make `selectFinalContext` find no snapshot and take
     * the no-handoff branch, silently returning FULL history for a Call that demonstrably had
     * handoffs. That is the exact failure direction this design exists to prevent, so it is
     * verified rather than assumed.
     */
    const snapshots = await this.database.db.select().from(callArtifactContextSnapshots).where(and(
      eq(callArtifactContextSnapshots.orgId, input.orgId),
      eq(callArtifactContextSnapshots.callId, input.callId),
    ));
    const byBoundary = new Map(snapshots.map((row) => [row.handoffBoundaryId, row]));
    for (const boundary of completed) {
      const snapshot = byBoundary.get(boundary.id);
      if (!snapshot) return { valid: false, reason: "missing_snapshot" };
      // The snapshot's generation is what the selector filters on, so a boundary whose snapshot
      // names a different generation would silently select the wrong segment.
      if (snapshot.handoffGeneration !== boundary.handoffNumber) {
        return { valid: false, reason: "snapshot_mismatch" };
      }
    }

    const messages = await this.database.db.select({ generation: callArtifactMessages.handoffGeneration })
      .from(callArtifactMessages).where(and(
        eq(callArtifactMessages.orgId, input.orgId),
        eq(callArtifactMessages.callId, input.callId),
      ));
    const highestGeneration = messages.reduce((highest, row) => Math.max(highest, row.generation), 0);
    if (highestGeneration > completed.length) return { valid: false, reason: "generation_overrun" };

    return { valid: true };
  }

  /** Everything the capture policy permitted, in Call order. No membership or generation filter. */
  async selectFullHistory(input: { orgId: string; callId: string }) {
    return this.database.db.select().from(callArtifactMessages).where(and(
      eq(callArtifactMessages.orgId, input.orgId),
      eq(callArtifactMessages.callId, input.callId),
    )).orderBy(asc(callArtifactMessages.executionAttempt), asc(callArtifactMessages.sequence));
  }

  /**
   * The context the final member actually held, minus anything policy forbade retaining.
   *
   * The carried prefix is READ from what the projection selected, never recomputed over the
   * durable rows: recomputing `last-n` against a privacy-filtered set would reach further back
   * and surface a message that was never in the model's context.
   */
  async selectFinalContext(input: { orgId: string; callId: string }) {
    const integrity = await this.checkIntegrity(input);
    if (!integrity.valid) throw new HistoryDegradedError(integrity.reason);

    const [snapshot] = await this.database.db.select().from(callArtifactContextSnapshots).where(and(
      eq(callArtifactContextSnapshots.orgId, input.orgId),
      eq(callArtifactContextSnapshots.callId, input.callId),
    )).orderBy(desc(callArtifactContextSnapshots.handoffGeneration)).limit(1);

    if (!snapshot) return this.selectFullHistory(input);

    const membership = await this.database.db.select({ messageId: callArtifactContextSnapshotMessages.artifactMessageId })
      .from(callArtifactContextSnapshotMessages)
      .where(eq(callArtifactContextSnapshotMessages.snapshotId, snapshot.id))
      .orderBy(asc(callArtifactContextSnapshotMessages.ordinal));

    const prefix = membership.length > 0
      ? await this.database.db.select().from(callArtifactMessages).where(and(
          eq(callArtifactMessages.orgId, input.orgId),
          inArray(callArtifactMessages.id, membership.map((row) => row.messageId)),
        ))
      : [];
    // Restore projection order; the IN query does not preserve it.
    const byId = new Map(prefix.map((row) => [row.id, row]));
    const ordered = membership.map((row) => byId.get(row.messageId)).filter((row) => row !== undefined);

    // The SNAPSHOT's generation, never the last durable row's: a fully suppressed final member
    // has zero rows of its own, and inferring from content would resolve to the PREVIOUS
    // generation and drag that whole segment in.
    const suffix = await this.database.db.select().from(callArtifactMessages).where(and(
      eq(callArtifactMessages.orgId, input.orgId),
      eq(callArtifactMessages.callId, input.callId),
      eq(callArtifactMessages.handoffGeneration, snapshot.handoffGeneration),
    )).orderBy(asc(callArtifactMessages.executionAttempt), asc(callArtifactMessages.sequence));

    return [...ordered, ...suffix];
  }
}
```

Import `desc` from `drizzle-orm` alongside `asc`.

- [ ] **Step 4: Add the 4D.2 seam**

Create `src/modules/runtime/context-history/full-message-history-policy.ts`:

```ts
/**
 * Which effective `fullMessageHistoryEnabled` governs a Squad Call's artifact.
 *
 * DELIBERATELY UNRESOLVED. Vapi documents that `false` uses the final context and `true`
 * preserves history across handoffs, and it documents member `assistantOverrides` followed by
 * a Squad-wide `membersOverrides`. What current public material does NOT establish is which
 * member's value wins when members disagree over one Call.
 *
 * This function is the single place that answer will land, so resolving it later is a one-file
 * change rather than an archaeology exercise. Until then it returns the documented default and
 * says so; 4D.2 must not be reported as parity-complete on the strength of a guess.
 *
 * See docs/superpowers/specs/2026-08-29-round-4d-artifact-history-design.md, "Open decision".
 */
export const FULL_MESSAGE_HISTORY_DEFAULT = false;

/**
 * The inputs the real precedence rule will need, declared now.
 *
 * Defining the shape up front is the point of the seam: whichever answer the Vapi research
 * lands on -- entry member, final member, any member, or a Call-level resolution -- it is
 * expressible from these, so resolving it is a change to one function body rather than a new
 * plumbing exercise across the runtime.
 */
export type FullMessageHistoryInputs = {
  /** The value on the ADMITTED entry member's frozen snapshot, if it carried one. */
  readonly entryMemberValue: boolean | undefined;
  /** Per-member values in the order the Call actually visited them, entry member first. */
  readonly visitedMemberValues: readonly (boolean | undefined)[];
  /** A Squad-wide override, if the admitted resolution carried one. */
  readonly squadOverrideValue: boolean | undefined;
};

/**
 * NOT CALLABLE YET, deliberately.
 *
 * Every possible precedence rule is a guess until the Vapi behaviour is established, and a
 * function that quietly returns `false` would let 4D.2 ship looking finished while actually
 * ignoring every per-member value a customer set. Throwing makes the unresolved decision
 * impossible to consume by accident; the constant above is available for anything that
 * legitimately needs only the documented default.
 */
export function resolveFullMessageHistoryEffective(_inputs: FullMessageHistoryInputs): boolean {
  throw new Error(
    "fullMessageHistoryEnabled precedence across Squad members is not yet established; see the 4D design doc's Open decision.",
  );
}
```

- [ ] **Step 5: Register and run**

Add `ArtifactHistorySelectorService` to `runtime.module.ts` providers/exports.

Run: `npm run test:integration -- call-artifact-context-history && npm run typecheck`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/modules/runtime/context-history/ src/modules/runtime/runtime.module.ts tests/integration/call-artifact-context-history.e2e.spec.ts
git commit -m "feat(4d): add artifact history integrity check and history selectors"
```

---

### Task 9: Adversarial and mutation coverage

**Files:**
- Modify: `tests/integration/call-artifact-context-history.e2e.spec.ts`

**Interfaces:**
- Consumes: everything from Tasks 1-8
- Produces: executed evidence for all 24 mutations in the spec

- [ ] **Step 1: Add the remaining behavioural cases**

Add tests for each case the spec's DoD item 5 lists that is not yet covered: A→B→C, each `historyMode` (`full`, `none`, `last-n`, `user-assistant`, `previous-assistant`, and `summary` asserted to behave identically to `none`), a privacy-suppressed *middle* member, A→B→A repeated member (assert the second A visit is a distinct generation), an empty Call, a one-message Call, and rapid A→B→C where B commits nothing.

- [ ] **Step 2: Add the direct-SQL adversarial cases**

```ts
it("refuses a snapshot message from another Call", async () => {
  await expect(db.db.execute(sql`
    INSERT INTO call_artifact_context_snapshot_messages (snapshot_id, artifact_message_id, ordinal)
    VALUES (${snapshotId}, ${otherCallMessageId}, 99)
  `)).rejects.toThrow();
});

it("refuses a duplicate ordinal within a snapshot", async () => {
  await expect(db.db.execute(sql`
    INSERT INTO call_artifact_context_snapshot_messages (snapshot_id, artifact_message_id, ordinal)
    VALUES (${snapshotId}, ${someMessageId}, 1)
  `)).rejects.toThrow();
});

it("refuses to reopen a completed boundary", async () => {
  await expect(db.db.execute(sql`
    UPDATE call_handoff_boundaries SET state = 'prepared' WHERE id = ${boundaryId}
  `)).rejects.toThrow(/cannot be reopened/);
});

it("refuses to rewrite a boundary's frozen provenance", async () => {
  await expect(db.db.execute(sql`
    UPDATE call_handoff_boundaries SET context_plan_type = 'none' WHERE id = ${boundaryId}
  `)).rejects.toThrow(/immutable/);
});

it("refuses an unknown context plan type", async () => {
  await expect(db.db.execute(sql`
    INSERT INTO call_handoff_boundaries (id, org_id, call_id, handoff_number, context_plan_type, boundary_execution_attempt)
    VALUES ('chb_bogus0000000000000000', ${orgId}, ${callId}, 9, 'invented-mode', 1)
  `)).rejects.toThrow();
});

it("refuses membership whose call_id disagrees with its snapshot", async () => {
  // The composite FK, not the service, is what must reject this.
  await expect(db.db.execute(sql`
    INSERT INTO call_artifact_context_snapshot_messages (org_id, call_id, snapshot_id, artifact_message_id, ordinal)
    VALUES (${orgId}, ${otherCallId}, ${snapshotId}, ${someMessageId}, 50)
  `)).rejects.toThrow();
});

it("refuses to edit membership once written", async () => {
  await expect(db.db.execute(sql`
    UPDATE call_artifact_context_snapshot_messages SET ordinal = 99 WHERE snapshot_id = ${snapshotId}
  `)).rejects.toThrow(/append-only/);
});
```

- [ ] **Step 3: Run everything**

Run: `npm run test:integration -- call-artifact-context-history`
Expected: PASS

- [ ] **Step 4: Execute the mutation suite**

For each of the spec's 24 mutations, apply the bad implementation by hand, run the suite, record which tests fail, then revert. Record results in a table (mutation → number of failing tests → which). **Any mutation that produces zero failures is a gap in the tests, not a pass** — write a discriminating test for it before moving on (this is exactly how 4B found its own gap: mutation #3 initially passed).

The highest-value ones to verify carefully, because they distinguish this architecture from the rejected alternatives:
- #1/#2 (recompute/backfill): change `selectFinalContext` to recompute `last-n` over durable rows instead of reading membership
- #15 (generation source): change the suffix filter to use the last durable row's generation
- #18/#21 (prepared authority): treat `prepared` as `completed`; promote a prepared row from a new execution
- #19 (contiguity): replace the contiguity check with a `MAX` comparison

- [ ] **Step 5: Commit**

```bash
git add tests/integration/call-artifact-context-history.e2e.spec.ts
git commit -m "test(4d): add adversarial and mutation coverage for artifact history selection"
```

---

### Task 10: Ledgers and full verification

**Files:**
- Modify: `docs/TRANSCRIPT_PRIMITIVE_LEDGER.md`, `docs/LOGGING_PRIMITIVE_LEDGER.md`, `docs/SQUAD_PARITY_LEDGER.md`
- Create: `docs/CONTEXT_HISTORY_PRIMITIVE_LEDGER.md`

- [ ] **Step 1: Write the new ledger**

Create `docs/CONTEXT_HISTORY_PRIMITIVE_LEDGER.md` following the structure of `docs/TRANSCRIPT_PRIMITIVE_LEDGER.md`: a status table (PASS / NOT_POSSIBLE / UNVERIFIED per item), the audit findings that shaped the slice, what was executed against real PostgreSQL, the mutation results table from Task 9, and a "What is NOT proven" section. That last section must state honestly:
- `fullMessageHistoryEnabled` member precedence is `UNKNOWN`; 4D.2 is NOT parity-complete
- the Case C blind spot (structural write fails *and* that generation is fully suppressed → no durable trace either way)
- no live provider E2E

- [ ] **Step 2: Update the existing ledgers**

In `docs/TRANSCRIPT_PRIMITIVE_LEDGER.md` and `docs/LOGGING_PRIMITIVE_LEDGER.md`, change the `4D` rows in their "Round 4 ordering" blocks from `OPEN`/`NEXT` to `4D.1 PASS / 4D.2 OPEN (precedence UNKNOWN)` and add a line pointing at the spec and the new ledger.

In `docs/SQUAD_PARITY_LEDGER.md`, record the `historyMode: "summary"` finding exactly as the spec states it: current Vapi Handoff docs document five context modes and `summary` is not among them (verified by direct fetch 2026-08-29); Acalys accepts it and it behaves identically to `none` because `summaryRequired` has no consumers; resolution (implement / deprecate / remove) is out of scope for 4D and needs a Vapi API-schema check first.

- [ ] **Step 3: Full verification**

Run: `npm run check`
Expected: lint clean, typecheck clean, all tests pass, build succeeds.

Then run the integration suite specifically, since `npm run test` may not include it with the same flags:

Run: `npm run test:integration`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git add docs/
git commit -m "docs(4d): ledger the artifact context history primitive and its open questions"
```

---

## 4D.2 — not in this plan

4D.2 (wiring `fullMessageHistoryEnabled` through the Assistant contract, persistence, versioning, frozen resolution, OpenAPI, and the frontend toggle) is deliberately excluded. It is blocked on a question this plan does not answer: **which member's `fullMessageHistoryEnabled` governs a Squad Call's artifact when members disagree.**

Before 4D.2 starts, resolve that against current Vapi — API reference/OpenAPI schema first, then a compatibility probe if the docs stay silent. `resolveFullMessageHistoryEffective()` in `full-message-history-policy.ts` is the single place the answer lands. Do not ship 4D.2 claiming Vapi parity on a guessed precedence; if it must ship before the answer exists, label the rule `ACALYS_POLICY` explicitly.
