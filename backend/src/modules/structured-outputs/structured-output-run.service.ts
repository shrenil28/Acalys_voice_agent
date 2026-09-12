import { Injectable, Logger } from "@nestjs/common";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import {
  calls,
  callStructuredOutputAnalyses,
  callStructuredOutputPins,
  structuredOutputRevisions,
  structuredOutputRuns,
  structuredOutputs,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { constantTimeEqual, randomToken, sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import { canonicalJson } from "../../common/security/canonical-json.js";
import { computeDurableJobBackoffMs } from "../durable-jobs/durable-job.service.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { snapshotArtifactPlan, type AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";
import { PostCallAnalysisContextService, type PostCallAnalysisContext } from "../post-call/post-call-analysis-context.service.js";
import { ProviderUsageService } from "../usage/provider-usage.service.js";
import { CompliancePolicyService } from "./compliance-policy.service.js";
import { StructuredOutputExecutor, type ExtractionOutcome } from "./structured-output-executor.js";
import { failure } from "./structured-output-failures.js";
import {
  assertDefinitionExecutable,
  inlineToDefinition,
  InlineStructuredOutputSchema,
  type StructuredOutputDefinition,
} from "./structured-output.schemas.js";

/**
 * The durable half of post-call extraction: scheduling it, claiming it, and recording what
 * happened.
 *
 * ## The exactly-once story, stated plainly
 *
 * External model execution CANNOT be exactly once. A worker that dies after a provider answered
 * and before it committed will, on retry, ask the provider again -- and be charged again. What
 * is exactly once is the DATABASE:
 *
 *   scheduling        one analysis row per Call, by primary key
 *   run creation      one automatic run per (Call, plan entry), by partial unique index
 *   result            a terminal run is immutable, so a retry updates the row it claimed
 *
 * So: at-least-once provider execution, exactly-one authoritative result. Both halves are
 * stated because a system that claims the first is lying and one that claims neither is not
 * worth trusting.
 */

type AnalysisRow = typeof callStructuredOutputAnalyses.$inferSelect;
type RunRow = typeof structuredOutputRuns.$inferSelect;
type TransactionLike = any;

/** One entry of a Call's frozen extraction plan. */
type PlanEntry = {
  /** Null for an inline definition. */
  readonly structuredOutputId: string | null;
  readonly revisionId: string;
  readonly planKey: string;
  readonly definition: StructuredOutputDefinition;
};

export type ClaimedRun = {
  readonly run: RunRow;
  readonly leaseToken: string;
};

@Injectable()
export class StructuredOutputRunService {
  private readonly logger = new Logger("StructuredOutputRuns");

  constructor(
    private readonly database: Database,
    private readonly contexts: PostCallAnalysisContextService,
    private readonly executor: StructuredOutputExecutor,
    private readonly compliance: CompliancePolicyService,
    private readonly usage: ProviderUsageService,
  ) {}

  /* ----------------------------------------------------------------------------------- */
  /* Expansion: an analysis becomes runs                                                   */
  /* ----------------------------------------------------------------------------------- */

  /**
   * Claim pending analyses.
   *
   * Ordered oldest-first and bounded. Expansion is cheap database work -- no provider calls --
   * so it does not need the per-organization fairness the run claim below has; what it must not
   * do is let two workers expand the same Call at once, which `FOR UPDATE SKIP LOCKED` and the
   * state transition together prevent.
   */
  async claimAnalyses(workerId: string, limit: number, leaseMs: number): Promise<Array<{ analysis: AnalysisRow; leaseToken: string }>> {
    return this.database.db.transaction(async (tx) => {
      const locked = await tx.execute(sql`
        SELECT call_id FROM call_structured_output_analyses
        WHERE state = 'pending'
          AND attempts < max_attempts
          AND next_eligible_at <= clock_timestamp()
        ORDER BY next_eligible_at ASC, call_id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      `);
      const ids = (locked as unknown as Array<{ call_id: string }>).map((row) => row.call_id);
      if (ids.length === 0) return [];

      const now = await databaseAuthorityNow(tx);
      const claimed: Array<{ analysis: AnalysisRow; leaseToken: string }> = [];
      for (const callId of ids) {
        const leaseToken = randomToken(32);
        const [row] = await tx.update(callStructuredOutputAnalyses).set({
          state: "expanding",
          attempts: sql`${callStructuredOutputAnalyses.attempts} + 1`,
          workerId,
          leaseTokenHash: sha256Hex(leaseToken),
          leaseExpiresAt: new Date(now.getTime() + leaseMs),
          updatedAt: now,
        }).where(eq(callStructuredOutputAnalyses.callId, callId)).returning();
        if (row) claimed.push({ analysis: row, leaseToken });
      }
      return claimed;
    });
  }

  /**
   * Turn one Call's frozen plan into runs.
   *
   * The plan comes from the FINAL ACTIVE MEMBER's admitted version, which is what the reference
   * platform documents for a Squad ("the artifact plan from the assistant or active assistant
   * of squad is used") and what Acalys already does for artifact history. A Call therefore
   * cannot pick up outputs because a Squad member was edited after admission: the member's
   * version is frozen, and its saved outputs are pinned to the revision admitted with it.
   */
  async expand(analysis: AnalysisRow, leaseToken: string): Promise<{ created: number }> {
    let context: PostCallAnalysisContext;
    try {
      context = await this.contexts.build(analysis.orgId, analysis.callId);
    } catch (error) {
      await this.failAnalysis(analysis, leaseToken, error instanceof ApiError ? error.code : "CONTEXT_UNAVAILABLE", error);
      return { created: 0 };
    }

    const plan = snapshotArtifactPlan(context.snapshot);
    const entries = await this.resolvePlanEntries(analysis.orgId, analysis.callId, plan);

    const created = await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      await this.assertOwnership(tx, analysis.callId, leaseToken);

      let inserted = 0;
      for (const entry of entries) {
        const rows = await tx.insert(structuredOutputRuns).values({
          id: newId("structuredOutputRun"),
          orgId: analysis.orgId,
          callId: analysis.callId,
          structuredOutputId: entry.structuredOutputId,
          revisionId: entry.revisionId,
          planKey: entry.planKey,
          origin: "automatic",
          state: "queued",
          outputName: entry.definition.name,
          outputType: entry.definition.type,
          createdAt: now,
          updatedAt: now,
        }).onConflictDoNothing().returning({ id: structuredOutputRuns.id });
        inserted += rows.length;
      }

      await tx.update(callStructuredOutputAnalyses).set({
        state: "expanded",
        plannedRunCount: entries.length,
        workerId: null,
        leaseTokenHash: null,
        leaseExpiresAt: null,
        completedAt: now,
        updatedAt: now,
      }).where(eq(callStructuredOutputAnalyses.callId, analysis.callId));

      return inserted;
    });

    this.logger.log({
      event: "structured_output_analysis_expanded",
      component: "structured_output_runs",
      orgId: analysis.orgId,
      callId: analysis.callId,
      planned: entries.length,
      created,
    });
    return { created };
  }

  /**
   * Resolve a frozen plan into executable entries.
   *
   * Saved outputs resolve through their PIN. A saved output with no pin is the dynamic-Squad
   * case -- it entered the Call's universe after admission -- and the earliest honest pin is
   * now, recorded with `source: 'call_end'` so the record says which it was rather than
   * pretending the Call was admitted with it.
   */
  private async resolvePlanEntries(
    orgId: string,
    callId: string,
    plan: { structuredOutputIds: string[]; structuredOutputs: Record<string, unknown>[] } | null,
  ): Promise<PlanEntry[]> {
    if (!plan) return [];
    const entries: PlanEntry[] = [];

    if (plan.structuredOutputIds.length > 0) {
      const pins = await this.database.db.select().from(callStructuredOutputPins).where(and(
        eq(callStructuredOutputPins.orgId, orgId),
        eq(callStructuredOutputPins.callId, callId),
        inArray(callStructuredOutputPins.structuredOutputId, plan.structuredOutputIds),
      ));
      const pinned = new Map(pins.map((pin) => [pin.structuredOutputId, pin.revisionId]));

      for (const structuredOutputId of plan.structuredOutputIds) {
        const revisionId = pinned.get(structuredOutputId)
          ?? await this.pinAtCallEnd(orgId, callId, structuredOutputId);
        if (!revisionId) {
          // The definition is gone and was never pinned, so there is nothing to run and nothing
          // to explain. Silently skipping is correct here: no run is created, so no result
          // claims to exist.
          this.logger.warn({
            event: "structured_output_plan_entry_unresolvable",
            component: "structured_output_runs",
            orgId,
            callId,
            structuredOutputId,
          });
          continue;
        }
        const definition = await this.definitionForRevision(orgId, revisionId);
        if (!definition) continue;
        entries.push({ structuredOutputId, revisionId, planKey: structuredOutputId, definition });
      }
    }

    for (const inline of plan.structuredOutputs) {
      const parsed = InlineStructuredOutputSchema.safeParse(inline);
      if (!parsed.success) continue;
      const definition = inlineToDefinition(parsed.data);
      const revisionId = await this.mintInlineRevision(orgId, definition);
      entries.push({
        structuredOutputId: null,
        revisionId,
        // Inline results are keyed by name, so they stay under one key as the definition is
        // edited -- which is what a consumer reading the artifact actually needs.
        planKey: `inline:${definition.name}`,
        definition,
      });
    }

    return entries;
  }

  private async pinAtCallEnd(orgId: string, callId: string, structuredOutputId: string): Promise<string | null> {
    const [row] = await this.database.db.select({ currentRevisionId: structuredOutputs.currentRevisionId })
      .from(structuredOutputs)
      .where(and(eq(structuredOutputs.orgId, orgId), eq(structuredOutputs.id, structuredOutputId)))
      .limit(1);
    if (!row?.currentRevisionId) return null;

    await this.database.db.insert(callStructuredOutputPins).values({
      orgId,
      callId,
      structuredOutputId,
      revisionId: row.currentRevisionId,
      source: "call_end",
    }).onConflictDoNothing();
    return row.currentRevisionId;
  }

  /** The executable definition a revision records. */
  private async definitionForRevision(orgId: string, revisionId: string): Promise<StructuredOutputDefinition | null> {
    const [row] = await this.database.db.select({ definition: structuredOutputRevisions.definition })
      .from(structuredOutputRevisions)
      .where(and(eq(structuredOutputRevisions.orgId, orgId), eq(structuredOutputRevisions.id, revisionId)))
      .limit(1);
    return (row?.definition as StructuredOutputDefinition | undefined) ?? null;
  }

  /** An inline definition's immutable identity, deduplicated per organization by content. */
  private async mintInlineRevision(orgId: string, definition: StructuredOutputDefinition): Promise<string> {
    const canonical = {
      name: definition.name,
      description: definition.description,
      type: definition.type,
      schema: definition.schema,
      regex: definition.regex,
      model: definition.model,
      compliancePlan: definition.compliancePlan,
      conditions: definition.conditions,
    };
    const definitionHash = sha256Hex(canonicalJson(canonical));

    const [existing] = await this.database.db.select({ id: structuredOutputRevisions.id })
      .from(structuredOutputRevisions)
      .where(and(
        eq(structuredOutputRevisions.orgId, orgId),
        eq(structuredOutputRevisions.definitionHash, definitionHash),
        isNull(structuredOutputRevisions.structuredOutputId),
      )).limit(1);
    if (existing) return existing.id;

    const id = newId("structuredOutputRevision");
    const [inserted] = await this.database.db.insert(structuredOutputRevisions).values({
      id,
      orgId,
      structuredOutputId: null,
      definition: canonical,
      definitionHash,
      name: definition.name,
      type: definition.type,
    }).onConflictDoNothing().returning({ id: structuredOutputRevisions.id });
    if (inserted) return inserted.id;

    const [raced] = await this.database.db.select({ id: structuredOutputRevisions.id })
      .from(structuredOutputRevisions)
      .where(and(
        eq(structuredOutputRevisions.orgId, orgId),
        eq(structuredOutputRevisions.definitionHash, definitionHash),
        isNull(structuredOutputRevisions.structuredOutputId),
      )).limit(1);
    if (!raced) throw new ApiError(500, "STRUCTURED_OUTPUT_REVISION_UNRESOLVED", "An inline structured output revision could not be established.");
    return raced.id;
  }

  /* ----------------------------------------------------------------------------------- */
  /* Running                                                                               */
  /* ----------------------------------------------------------------------------------- */

  /**
   * Claim runs, round-robin across organizations.
   *
   * The fairness property, and the reason runs are not `durable_jobs`. The window function
   * numbers each organization's eligible runs oldest-first; taking rows in `rn` order means
   * every organization's first run is claimed before anyone's second. An organization that has
   * just ended a thousand calls therefore cannot fill a tick and starve everybody else.
   */
  async claimRuns(
    workerId: string,
    options: { limit: number; perOrg: number; leaseMs: number },
  ): Promise<ClaimedRun[]> {
    return this.database.db.transaction(async (tx) => {
      const candidates = await tx.execute(sql`
        WITH eligible AS (
          SELECT id, org_id, created_at,
                 ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY next_eligible_at ASC, created_at ASC, id ASC) AS rn
            FROM structured_output_runs
           WHERE state = 'queued'
             AND attempts < max_attempts
             AND next_eligible_at <= clock_timestamp()
        )
        SELECT id FROM eligible
         WHERE rn <= ${options.perOrg}
         ORDER BY rn ASC, created_at ASC, id ASC
         LIMIT ${options.limit}
      `);
      const ids = (candidates as unknown as Array<{ id: string }>).map((row) => row.id);
      if (ids.length === 0) return [];

      // Locked in a second statement: a window function cannot be combined with FOR UPDATE,
      // and the lock must be taken in THIS transaction for SKIP LOCKED to distribute work.
      const locked = await tx.execute(sql`
        SELECT id FROM structured_output_runs
         WHERE id IN ${idList(ids)}
           AND state = 'queued'
           AND next_eligible_at <= clock_timestamp()
         FOR UPDATE SKIP LOCKED
      `);
      const lockedIds = (locked as unknown as Array<{ id: string }>).map((row) => row.id);
      if (lockedIds.length === 0) return [];

      const now = await databaseAuthorityNow(tx);
      const claimed: ClaimedRun[] = [];
      for (const id of lockedIds) {
        const leaseToken = randomToken(32);
        const [row] = await tx.update(structuredOutputRuns).set({
          state: "running",
          attempts: sql`${structuredOutputRuns.attempts} + 1`,
          workerId,
          leaseTokenHash: sha256Hex(leaseToken),
          leaseExpiresAt: new Date(now.getTime() + options.leaseMs),
          // The database's clock, not the worker's: `startedAt` is evidence about when work
          // began and must come from the same authority every other lease decision uses. A
          // retry keeps the first attempt's value, so the column means "first started".
          startedAt: sql`coalesce(${structuredOutputRuns.startedAt}, clock_timestamp())`,
          updatedAt: now,
        }).where(and(eq(structuredOutputRuns.id, id), eq(structuredOutputRuns.state, "queued"))).returning();
        if (row) claimed.push({ run: row, leaseToken });
      }
      return claimed;
    });
  }

  /**
   * Execute one claimed run and record what happened.
   *
   * The provider call happens OUTSIDE the transaction that writes the result, which is what
   * makes at-least-once external execution possible in the first place -- and why the result
   * write is a compare-and-swap against the lease rather than a blind update.
   */
  async executeClaimed(claimed: ClaimedRun): Promise<void> {
    const { run, leaseToken } = claimed;
    const definition = await this.definitionForRevision(run.orgId, run.revisionId);
    if (!definition) {
      await this.completeFailed(run, leaseToken, failure("definition_invalid"), undefined);
      return;
    }

    let context: PostCallAnalysisContext;
    try {
      context = await this.contexts.build(run.orgId, run.callId);
    } catch {
      await this.completeFailed(run, leaseToken, failure("context_unavailable"), undefined);
      return;
    }

    let outcome: ExtractionOutcome;
    try {
      outcome = await this.executor.execute(definition, context);
    } catch (error) {
      this.logger.error({
        event: "structured_output_run_unclassified_error",
        component: "structured_output_runs",
        orgId: run.orgId,
        callId: run.callId,
        runId: run.id,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      outcome = { kind: "failed", failure: failure("extraction_failed") };
    }

    await this.persistOutcome(run, leaseToken, definition, outcome);
  }

  /**
   * Write the outcome, decide storage, and account usage -- in one transaction.
   *
   * Usage is recorded in the SAME transaction as the result. A row that outlived a rolled-back
   * result would bill an organization for an extraction that does not exist, and the usage
   * ledger deduplicates by (unit of work, provider, unit) so a retry re-reports safely.
   */
  private async persistOutcome(
    run: RunRow,
    leaseToken: string,
    definition: StructuredOutputDefinition,
    outcome: ExtractionOutcome,
  ): Promise<void> {
    if (outcome.kind === "failed" && outcome.failure.retryable && run.attempts < run.maxAttempts) {
      await this.scheduleRetry(run, leaseToken, outcome);
      return;
    }

    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      await this.assertRunOwnership(tx, run.id, leaseToken);

      if (outcome.kind === "skipped") {
        await tx.update(structuredOutputRuns).set({
          state: "skipped",
          skippedCondition: outcome.unmetCondition,
          workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
          completedAt: now, updatedAt: now,
        }).where(eq(structuredOutputRuns.id, run.id));
        return;
      }

      if (outcome.kind === "failed") {
        await tx.update(structuredOutputRuns).set({
          state: "failed",
          failureCode: outcome.failure.code,
          failureMessage: outcome.detail
            ? `${outcome.failure.description} (${outcome.detail})`.slice(0, 1000)
            : outcome.failure.description,
          ...usageColumns(outcome),
          workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
          completedAt: now, updatedAt: now,
        }).where(eq(structuredOutputRuns.id, run.id));
        await this.recordUsage(tx, run, outcome);
        return;
      }

      /**
       * Storage is decided at the moment of writing, from the organization's CURRENT policy.
       *
       * Read inside this transaction rather than carried from earlier: an organization that
       * turned compliance mode on while this extraction was in flight meant it, and the
       * conservative answer is the one that cannot be undone by deleting a row afterwards.
       */
      const mode = await this.compliance.modeTx(tx, run.orgId);
      const mayStore = CompliancePolicyService.mayPersistResult(mode, definition.compliancePlan);
      const isPreview = run.origin === "preview";
      const storable = mayStore && !isPreview;

      await tx.update(structuredOutputRuns).set({
        state: "succeeded",
        ...(storable
          ? { result: { value: outcome.value ?? null }, resultStored: true }
          : {
            result: null,
            resultStored: false,
            ...(mayStore ? {} : { resultSuppressedReason: "compliance_mode" as const }),
          }),
        contextTruncated: outcome.contextTruncated,
        ...usageColumns(outcome),
        workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
        completedAt: now, updatedAt: now,
      }).where(eq(structuredOutputRuns.id, run.id));

      await this.recordUsage(tx, run, outcome);
      await this.emitCompletionIfFinishedTx(tx, run, now);
    });
  }

  /**
   * Tell the customer when a Call's extraction is FINISHED, once.
   *
   * Emitted in the same transaction as the last run's terminal write, so the event cannot exist
   * for a Call still being extracted and cannot be lost after one that is. A Call with five
   * outputs produces one event, not five: the check is "is anything still outstanding", and only
   * the writer that finds nothing outstanding emits.
   *
   * The payload carries identifiers and counts. Extracted values are read from the Call, which
   * is also what keeps a compliance-suppressed result out of a durable, replayable payload.
   */
  private async emitCompletionIfFinishedTx(tx: TransactionLike, run: RunRow, now: Date): Promise<void> {
    if (run.origin === "preview") return;

    const [outstanding] = await tx.select({ count: sql<number>`count(*)::int` })
      .from(structuredOutputRuns)
      .where(and(
        eq(structuredOutputRuns.orgId, run.orgId),
        eq(structuredOutputRuns.callId, run.callId),
        inArray(structuredOutputRuns.state, ["queued", "running"]),
      ));
    if ((outstanding?.count ?? 0) > 0) return;

    const summary = await tx.select({
      state: structuredOutputRuns.state,
      count: sql<number>`count(*)::int`,
    }).from(structuredOutputRuns)
      .where(and(
        eq(structuredOutputRuns.orgId, run.orgId),
        eq(structuredOutputRuns.callId, run.callId),
      ))
      .groupBy(structuredOutputRuns.state);

    const counts = { succeeded: 0, skipped: 0, failed: 0 };
    for (const row of summary as Array<{ state: keyof typeof counts; count: number }>) {
      if (row.state in counts) counts[row.state] = row.count;
    }

    const [call] = await tx.select({ assistantId: calls.assistantId }).from(calls)
      .where(and(eq(calls.orgId, run.orgId), eq(calls.id, run.callId))).limit(1);
    if (!call) return;

    await emitPlatformEvent(tx, {
      orgId: run.orgId,
      type: "call.structured_outputs.completed",
      aggregateId: run.callId,
      routingAssistantId: call.assistantId,
      payload: { callId: run.callId, ...counts },
      createdAt: now,
    });
  }

  /**
   * Give up the lease and come back later.
   *
   * The run returns to `queued` with a backoff computed by the SAME function durable jobs use,
   * rather than a second backoff implementation that would drift from it.
   */
  private async scheduleRetry(run: RunRow, leaseToken: string, outcome: Extract<ExtractionOutcome, { kind: "failed" }>): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      await this.assertRunOwnership(tx, run.id, leaseToken);
      await tx.update(structuredOutputRuns).set({
        state: "queued",
        nextEligibleAt: new Date(now.getTime() + computeDurableJobBackoffMs(run.attempts)),
        failureCode: null,
        failureMessage: null,
        workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
        updatedAt: now,
      }).where(eq(structuredOutputRuns.id, run.id));
      // Tokens spent on a failed attempt were still spent.
      await this.recordUsage(tx, run, outcome);
    });
  }

  private async completeFailed(
    run: RunRow,
    leaseToken: string,
    definition: ReturnType<typeof failure>,
    detail: string | undefined,
  ): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      await this.assertRunOwnership(tx, run.id, leaseToken);
      await tx.update(structuredOutputRuns).set({
        state: "failed",
        failureCode: definition.code,
        failureMessage: detail ? `${definition.description} (${detail})`.slice(0, 1000) : definition.description,
        workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
        completedAt: now, updatedAt: now,
      }).where(eq(structuredOutputRuns.id, run.id));
    });
  }

  /**
   * Account the tokens one ATTEMPT consumed.
   *
   * Keyed by attempt rather than by run: a retry after a timeout genuinely consumed tokens on
   * the first try, and collapsing them would under-count what the organization used. The
   * ledger's own uniqueness then makes a re-report of the same attempt a no-op.
   */
  private async recordUsage(
    tx: TransactionLike,
    run: RunRow,
    outcome: ExtractionOutcome,
  ): Promise<void> {
    const usage = outcome.kind === "skipped" ? undefined : outcome.usage;
    const provider = outcome.kind === "skipped" ? undefined : outcome.provider;
    if (!usage || !provider) return;
    const total = usage.promptTokens + usage.completionTokens;
    if (total <= 0) return;

    await this.usage.record({
      orgId: run.orgId,
      providerKey: provider,
      unit: "tokens",
      quantity: total,
      // Which ACCOUNT bore it is resolved by the execution boundary; the ledger records the
      // organization's consumption either way, which is what a quota reads.
      account: { kind: "platform" },
      resourceKind: "structured_output_run",
      resourceId: `${run.id}:${run.attempts}`,
    }, tx);
  }

  /* ----------------------------------------------------------------------------------- */
  /* Recovery                                                                              */
  /* ----------------------------------------------------------------------------------- */

  /**
   * Reclaim work whose worker died.
   *
   * A lease that expired means the holder is gone; the row goes back to `queued` with backoff,
   * or fails terminally once its budget is spent. Judged entirely from the database clock after
   * the row is locked, so a worker with a wrong clock cannot hold or steal a lease.
   */
  async recoverExpired(limit = 50): Promise<{ runs: number; analyses: number; deadLettered: number }> {
    return this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      let runs = 0;
      let deadLettered = 0;

      const expiredRuns = await tx.select().from(structuredOutputRuns)
        .where(and(
          eq(structuredOutputRuns.state, "running"),
          sql`${structuredOutputRuns.leaseExpiresAt} <= clock_timestamp()`,
        ))
        .orderBy(structuredOutputRuns.leaseExpiresAt)
        .limit(limit)
        .for("update", { skipLocked: true });

      for (const run of expiredRuns) {
        if (run.attempts >= run.maxAttempts) {
          await tx.update(structuredOutputRuns).set({
            state: "failed",
            failureCode: "extraction_failed",
            failureMessage: "The worker running this extraction stopped responding, and its attempt budget is spent.",
            workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
            completedAt: now, updatedAt: now,
          }).where(eq(structuredOutputRuns.id, run.id));
          deadLettered += 1;
          continue;
        }
        await tx.update(structuredOutputRuns).set({
          state: "queued",
          nextEligibleAt: new Date(now.getTime() + computeDurableJobBackoffMs(run.attempts)),
          workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
          updatedAt: now,
        }).where(eq(structuredOutputRuns.id, run.id));
        runs += 1;
      }

      const expiredAnalyses = await tx.select().from(callStructuredOutputAnalyses)
        .where(and(
          eq(callStructuredOutputAnalyses.state, "expanding"),
          sql`${callStructuredOutputAnalyses.leaseExpiresAt} <= clock_timestamp()`,
        ))
        .orderBy(callStructuredOutputAnalyses.leaseExpiresAt)
        .limit(limit)
        .for("update", { skipLocked: true });

      let analyses = 0;
      for (const analysis of expiredAnalyses) {
        const exhausted = analysis.attempts >= analysis.maxAttempts;
        await tx.update(callStructuredOutputAnalyses).set({
          state: exhausted ? "failed" : "pending",
          ...(exhausted
            ? {
              failureCode: "expansion_abandoned",
              failureMessage: "The worker expanding this call's extraction plan stopped responding.",
              completedAt: now,
            }
            : { nextEligibleAt: new Date(now.getTime() + computeDurableJobBackoffMs(analysis.attempts)) }),
          workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
          updatedAt: now,
        }).where(eq(callStructuredOutputAnalyses.callId, analysis.callId));
        if (exhausted) deadLettered += 1;
        else analyses += 1;
      }

      return { runs, analyses, deadLettered };
    });
  }

  private async failAnalysis(analysis: AnalysisRow, leaseToken: string, code: string, error: unknown): Promise<void> {
    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      await this.assertOwnership(tx, analysis.callId, leaseToken);
      const retryable = analysis.attempts < analysis.maxAttempts && code !== "CALL_NOT_FOUND";
      await tx.update(callStructuredOutputAnalyses).set({
        state: retryable ? "pending" : "failed",
        ...(retryable
          ? { nextEligibleAt: new Date(now.getTime() + computeDurableJobBackoffMs(analysis.attempts)) }
          : {
            failureCode: code.slice(0, 128),
            failureMessage: "This call's extraction plan could not be resolved.",
            completedAt: now,
          }),
        workerId: null, leaseTokenHash: null, leaseExpiresAt: null,
        updatedAt: now,
      }).where(eq(callStructuredOutputAnalyses.callId, analysis.callId));
    });
    this.logger.warn({
      event: "structured_output_analysis_failed",
      component: "structured_output_runs",
      orgId: analysis.orgId,
      callId: analysis.callId,
      code,
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }

  /** The claim is still ours, judged from the database's clock and a constant-time compare. */
  private async assertOwnership(tx: TransactionLike, callId: string, leaseToken: string): Promise<void> {
    const [row] = await tx.select().from(callStructuredOutputAnalyses)
      .where(eq(callStructuredOutputAnalyses.callId, callId)).limit(1).for("update");
    if (!row || row.state !== "expanding" || !row.leaseTokenHash) {
      throw new ApiError(409, "STRUCTURED_OUTPUT_ANALYSIS_LEASE_STALE", "This analysis is no longer claimed by this worker.");
    }
    const now = await databaseAuthorityNow(tx);
    if (!row.leaseExpiresAt || row.leaseExpiresAt <= now) {
      throw new ApiError(409, "STRUCTURED_OUTPUT_ANALYSIS_LEASE_EXPIRED", "This analysis lease has expired.");
    }
    if (!constantTimeEqual(row.leaseTokenHash, sha256Hex(leaseToken))) {
      throw new ApiError(409, "STRUCTURED_OUTPUT_ANALYSIS_LEASE_NOT_OWNED", "This analysis is claimed by another worker.");
    }
  }

  private async assertRunOwnership(tx: TransactionLike, runId: string, leaseToken: string): Promise<void> {
    const [row] = await tx.select().from(structuredOutputRuns)
      .where(eq(structuredOutputRuns.id, runId)).limit(1).for("update");
    if (!row) throw Errors.notFound("structured_output_run");
    if (row.state !== "running" || !row.leaseTokenHash) {
      throw new ApiError(409, "STRUCTURED_OUTPUT_RUN_LEASE_STALE", "This run is no longer claimed by this worker.");
    }
    const now = await databaseAuthorityNow(tx);
    if (!row.leaseExpiresAt || row.leaseExpiresAt <= now) {
      throw new ApiError(409, "STRUCTURED_OUTPUT_RUN_LEASE_EXPIRED", "This run's lease has expired.");
    }
    if (!constantTimeEqual(row.leaseTokenHash, sha256Hex(leaseToken))) {
      throw new ApiError(409, "STRUCTURED_OUTPUT_RUN_LEASE_NOT_OWNED", "This run is claimed by another worker.");
    }
  }

  /**
   * Run one definition against one Call without touching the Call's artifact.
   *
   * The preview path, and the same executor and context the durable path uses -- which is the
   * point: a preview that ran anything else would be a demo rather than a test.
   *
   * Nothing is written. Not a run row, not a result, not a usage record for a value nobody
   * keeps... except the tokens, which were genuinely spent and are accounted below by the
   * caller. A preview that quietly mutated a Call would make the Test tab dangerous.
   */
  async previewOnce(
    orgId: string,
    callId: string,
    definition: StructuredOutputDefinition,
  ): Promise<ExtractionOutcome> {
    assertDefinitionExecutable(definition);
    const context = await this.contexts.build(orgId, callId);
    return this.executor.execute(definition, context);
  }

  /**
   * Schedule a manual rerun of one definition against a batch of Calls.
   *
   * Asynchronous, matching the reference platform, whose non-preview response carries no
   * results at all. It is also the only defensible shape: a hundred Calls is a hundred model
   * requests, and holding an HTTP connection open across them would tie the caller's timeout to
   * a provider's latency and lose the work if either end blinked.
   *
   * Each Call gets its own run with `origin: 'manual_rerun'`, which is deliberately OUTSIDE the
   * automatic uniqueness index: a rerun is new processing the customer asked for, and refusing
   * the second one would make the endpoint work exactly once per Call forever.
   */
  async scheduleRerun(input: {
    orgId: string;
    callIds: readonly string[];
    definition: StructuredOutputDefinition;
    /** The saved output being rerun, or null for a transient definition. */
    structuredOutputId: string | null;
  }): Promise<{ rerunId: string; scheduledRunCount: number }> {
    assertDefinitionExecutable(input.definition);
    const rerunId = newId("structuredOutputRun");

    const scheduled = await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);

      /**
       * Every Call must belong to the caller's organization.
       *
       * Checked in ONE query against the runs' own foreign keys rather than trusted: a rerun
       * that accepted another organization's call id would extract from their conversation and
       * write the result where this organization can read it.
       */
      const owned = await tx.select({ id: calls.id }).from(calls).where(and(
        eq(calls.orgId, input.orgId),
        inArray(calls.id, [...input.callIds]),
      ));
      const found = new Set(owned.map((row: { id: string }) => row.id));
      const missing = input.callIds.filter((callId) => !found.has(callId));
      if (missing.length > 0) {
        throw Errors.validation({ callIds: `Unknown call: ${missing.sort().join(", ")}.` });
      }

      const revisionId = input.structuredOutputId
        ? await this.currentRevisionIdTx(tx, input.orgId, input.structuredOutputId)
        : await this.mintInlineRevision(input.orgId, input.definition);
      if (!revisionId) throw Errors.notFound("structured_output");

      const planKey = input.structuredOutputId ?? `inline:${input.definition.name}`;
      const values = input.callIds.map((callId) => ({
        id: newId("structuredOutputRun"),
        orgId: input.orgId,
        callId,
        structuredOutputId: input.structuredOutputId,
        revisionId,
        planKey,
        origin: "manual_rerun" as const,
        state: "queued" as const,
        outputName: input.definition.name,
        outputType: input.definition.type,
        createdAt: now,
        updatedAt: now,
      }));
      const inserted = await tx.insert(structuredOutputRuns).values(values).returning({ id: structuredOutputRuns.id });
      return inserted.length;
    });

    this.logger.log({
      event: "structured_output_rerun_scheduled",
      component: "structured_output_runs",
      orgId: input.orgId,
      rerunId,
      calls: input.callIds.length,
      scheduled,
    });
    return { rerunId, scheduledRunCount: scheduled };
  }

  /** The revision a rerun executes: the CURRENT saved definition, not the one a Call pinned. */
  private async currentRevisionIdTx(tx: TransactionLike, orgId: string, structuredOutputId: string): Promise<string | null> {
    const [row] = await tx.select({ currentRevisionId: structuredOutputs.currentRevisionId })
      .from(structuredOutputs)
      .where(and(
        eq(structuredOutputs.orgId, orgId),
        eq(structuredOutputs.id, structuredOutputId),
        isNull(structuredOutputs.deletedAt),
      )).limit(1);
    return row?.currentRevisionId ?? null;
  }

  /** The definition a saved output currently means, for a rerun or a preview. */
  async currentDefinition(orgId: string, structuredOutputId: string): Promise<StructuredOutputDefinition> {
    const [row] = await this.database.db.select({ currentRevisionId: structuredOutputs.currentRevisionId })
      .from(structuredOutputs)
      .where(and(
        eq(structuredOutputs.orgId, orgId),
        eq(structuredOutputs.id, structuredOutputId),
        isNull(structuredOutputs.deletedAt),
      )).limit(1);
    if (!row?.currentRevisionId) throw Errors.notFound("structured_output");
    const definition = await this.definitionForRevision(orgId, row.currentRevisionId);
    if (!definition) throw Errors.notFound("structured_output");
    return definition;
  }
}

function usageColumns(outcome: ExtractionOutcome): Record<string, unknown> {
  if (outcome.kind === "skipped") return {};
  const usage = outcome.usage;
  return {
    ...(outcome.provider ? { provider: outcome.provider } : {}),
    ...(outcome.model ? { model: outcome.model } : {}),
    ...(usage
      ? {
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        ...(usage.cachedPromptTokens === undefined ? {} : { cachedPromptTokens: usage.cachedPromptTokens }),
      }
      : {}),
  };
}

/** A SQL id list, parameterised one id at a time so nothing is interpolated as text. */
function idList(ids: readonly string[]) {
  return sql`(${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`;
}
