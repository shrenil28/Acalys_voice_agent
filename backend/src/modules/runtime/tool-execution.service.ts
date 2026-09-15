import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { calls, toolExecutions } from "../../common/db/schema.js";
import { randomToken, sha256Hex } from "../../common/security/hashing.js";
import { newId } from "../../common/security/ids.js";
import {
  MAX_ASYNC_TOOL_CALL_SECONDS,
  classifyAsyncDispatch,
  type AsyncToolAcceptance,
  type AsyncToolAcceptor,
  type AsyncToolOutcome,
  type AsyncToolRequest,
} from "./async-tool-execution.js";
import { sanitizeLogicalKeyPart } from "./logging/call-artifact-log-events.js";
import { LogCaptureService } from "./logging/log-capture.service.js";
import { MAX_ASYNC_TOOL_TIMEOUT_MS, type RuntimeHttpToolClient } from "./runtime-http-tool-client.js";
import { RuntimeToolResolutionService } from "./runtime-tool-resolution.service.js";
import { attemptFailure, sendToolRequest, type ToolRequestSent } from "./runtime-tools.js";
import { nextRetry } from "./tool-retry.js";
import { toolExecutionRequestAad } from "./tool-execution-aad.js";

/** The pinned HTTP client the executor dispatches with. A token so tests can supply a fake transport. */
export const TOOL_EXECUTION_HTTP_CLIENT = Symbol("TOOL_EXECUTION_HTTP_CLIENT");

/** A stored request is the arguments plus bounded context sections; anything larger is refused at acceptance. */
const MAX_STORED_REQUEST_BYTES = 1024 * 1024;
/** How long past its deadline a dispatching execution's lease runs, so the dispatch can report. */
const LEASE_GRACE_SECONDS = 30;
/** One dispatch plus at most ten retries, mirrored by `tool_executions_attempts_chk` (migration 0093). */
const MAX_DISPATCH_ATTEMPTS = 11;

type ExecutionRow = typeof toolExecutions.$inferSelect;

export type ClaimedToolExecution = { row: ExecutionRow; leaseToken: string };

/** What the live session knows when it accepts: who is accepting, and whether that member logs. */
export type ToolExecutionAcceptContext = {
  orgId: string;
  callId: string;
  loggingEnabled: boolean;
  memberName: string | null;
  assistantVersionId: string | null;
};

/**
 * Durable async Function Tool execution (Function Tool parity P2).
 *
 * Owner decision: once Acalys tells the model an async action was accepted, ending the Call cannot
 * revoke that acceptance. So the live session persists the execution BEFORE the model is told, and
 * the tool-execution worker carries it out -- with no call-owned connection and no call-owned worker.
 *
 *     accepted  ->  dispatching  ->  succeeded | failed | timed_out
 *
 * Safe to run several workers: executions are claimed with `FOR UPDATE SKIP LOCKED` and a hashed
 * lease, and every transition is a compare-and-swap on that lease, against the database's clock.
 * There is exactly one dispatch: a worker that dies before dispatching releases the execution; one
 * that dies after dispatch began is recorded `failed` (`executor_lost`) and never sends again,
 * because the destination may already have acted on it. Retries are a later, explicit policy.
 */
@Injectable()
export class ToolExecutionService {
  private readonly logger = new Logger("ToolExecution");

  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    private readonly toolResolution: RuntimeToolResolutionService,
    private readonly logs: LogCaptureService,
    @Inject(TOOL_EXECUTION_HTTP_CLIENT) private readonly client: RuntimeHttpToolClient,
  ) {}

  /** Waits between retries. Replaceable so a test can drive a retry schedule without real time passing. */
  sleep: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

  /**
   * The acceptor a live session hands its Tool set. `context` is read at acceptance, so the member
   * active at that moment decides whether the eventual outcome is logged.
   */
  acceptorFor(context: () => ToolExecutionAcceptContext): AsyncToolAcceptor {
    return { accept: (input) => this.accept(context(), input) };
  }

  /**
   * Persists one accepted execution. The request is encrypted under an AAD binding the organization,
   * Call and execution; the deadline is the database's clock plus the Tool's budget, never more than
   * 300 seconds. A repeated model call id is the same execution, never a second one.
   */
  async accept(
    context: ToolExecutionAcceptContext,
    input: AsyncToolAcceptance,
  ): Promise<{ ok: true; executionId: string } | { ok: false; reason: string }> {
    if (!input.toolCallId || input.toolCallId.length > 256 || !input.toolName || input.toolName.length > 128) {
      return { ok: false, reason: "the tool call could not be identified" };
    }
    const plaintext = JSON.stringify(input.request);
    if (Buffer.byteLength(plaintext, "utf8") > MAX_STORED_REQUEST_BYTES) {
      return { ok: false, reason: "the request is too large to run in the background" };
    }
    const id = newId("toolExecution");
    const seconds = Math.min(Math.max(Math.ceil(input.timeoutSeconds), 1), MAX_ASYNC_TOOL_CALL_SECONDS);
    try {
      const envelope = this.encryption.encrypt(plaintext, toolExecutionRequestAad(context.orgId, context.callId, id));
      const inserted = await this.database.db.insert(toolExecutions).values({
        id,
        orgId: context.orgId,
        callId: context.callId,
        toolId: input.toolId,
        toolVersionId: input.toolVersionId,
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        // One transaction timestamp for both, so the deadline is exactly the budget after acceptance.
        acceptedAt: sql`now()`,
        deadlineAt: sql`now() + make_interval(secs => ${seconds})`,
        loggingEnabled: context.loggingEnabled,
        memberName: context.memberName,
        assistantVersionId: context.assistantVersionId,
        requestCiphertext: envelope.ciphertext,
        requestIv: envelope.iv,
        requestTag: envelope.tag,
        requestKeyVersion: envelope.keyVersion,
      }).onConflictDoNothing({ target: [toolExecutions.callId, toolExecutions.toolCallId] })
        .returning({ id: toolExecutions.id });
      if (inserted[0]) return { ok: true, executionId: inserted[0].id };

      const [existing] = await this.database.db.select({ id: toolExecutions.id, toolVersionId: toolExecutions.toolVersionId })
        .from(toolExecutions)
        .where(and(eq(toolExecutions.callId, context.callId), eq(toolExecutions.toolCallId, input.toolCallId)))
        .limit(1);
      // The model repeated a call id for the same Tool: the first acceptance stands and nothing runs twice.
      return existing?.toolVersionId === input.toolVersionId
        ? { ok: true, executionId: existing.id }
        : { ok: false, reason: "the tool call id was already used" };
    } catch (error) {
      this.logger.error({
        event: "tool_execution_accept_failed",
        component: "tool_execution",
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return { ok: false, reason: "background execution is unavailable" };
    }
  }

  /** Claims up to `limit` accepted executions whose budget is not yet spent. */
  async claim(workerId: string, options: { limit: number; leaseMs: number }): Promise<ClaimedToolExecution[]> {
    return this.database.db.transaction(async (tx) => {
      const locked = await tx.execute(sql`
        SELECT id FROM tool_executions
         WHERE state = 'accepted' AND deadline_at > clock_timestamp()
         ORDER BY accepted_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT ${options.limit}
      `);
      const ids = (locked as unknown as Array<{ id: string }>).map((row) => row.id);
      const claimed: ClaimedToolExecution[] = [];
      for (const id of ids) {
        const leaseToken = randomToken(32);
        const [row] = await tx.update(toolExecutions).set({
          state: "dispatching",
          workerId,
          leaseTokenHash: sha256Hex(leaseToken),
          leaseExpiresAt: sql`clock_timestamp() + make_interval(secs => ${Math.ceil(options.leaseMs / 1_000)})`,
          updatedAt: sql`clock_timestamp()`,
        }).where(and(eq(toolExecutions.id, id), eq(toolExecutions.state, "accepted"))).returning();
        if (row) claimed.push({ row, leaseToken });
      }
      return claimed;
    });
  }

  /**
   * Carries out one claimed execution: read the request, resolve the Tool again (the P1b route,
   * subscription and URL-hash revalidation and destination-scoped authentication all apply), dispatch
   * once within what is left of the budget, and record the terminal outcome.
   */
  async execute(claimed: ClaimedToolExecution): Promise<void> {
    const { row, leaseToken } = claimed;
    let request: AsyncToolRequest;
    try {
      request = this.readRequest(row);
    } catch {
      await this.complete(row, leaseToken, { state: "failed", code: "request_unreadable" }, null);
      return;
    }

    let tool;
    try {
      const resolution = await this.toolResolution.resolve(row.orgId, row.callId);
      tool = resolution.executable.find((candidate) => candidate.versionId === row.toolVersionId && candidate.toolId === row.toolId);
    } catch {
      tool = undefined;
    }
    if (!tool || !tool.async) {
      await this.complete(row, leaseToken, { state: "failed", code: "destination_unresolvable" }, null);
      return;
    }

    const dispatch = await this.markDispatched(row, leaseToken);
    if (!dispatch) return;

    const startedAt = Date.now();
    const budgetEndsAt = startedAt + dispatch.remainingMs;
    // Never shared across executions: a token is cached only for the lifetime of this dispatch.
    const oauthTokens = new Map<string, { value: string; expiresAt: number }>();
    let retries = 0;
    let sent: ToolRequestSent;
    for (;;) {
      sent = await sendToolRequest(tool, {
        toolName: row.toolName,
        toolCallId: row.toolCallId,
        arguments: request.arguments,
        client: this.client,
        oauthTokens,
        callId: row.callId,
        // Identity only. The sections decided at acceptance are passed explicitly; nothing here would
        // permit sharing more, because an unknown compliance mode never permits disclosure.
        context: {
          callId: row.callId,
          callType: request.identity.callType,
          assistant: request.identity.assistant,
          complianceMode: undefined,
          privacyMode: true,
          customer: null,
          phoneNumber: null,
          conversation: [],
          variables: {},
        },
        sections: request.sections,
        timeoutMs: Math.max(1, budgetEndsAt - Date.now()),
        maxTimeoutMs: MAX_ASYNC_TOOL_TIMEOUT_MS,
      });
      // Retried only when the failure provably did not act; an unknown outcome is never re-sent.
      const failure = attemptFailure(sent);
      if (!failure || retries + 1 >= MAX_DISPATCH_ATTEMPTS) break;
      const decision = nextRetry({ policy: tool.retryPolicy, retriesSoFar: retries, failure, remainingMs: budgetEndsAt - Date.now() });
      if (!decision.retry) break;
      await this.sleep(decision.delayMs);
      // Only a worker still holding the lease may send again; a lost lease stops here, unsent.
      if (!(await this.recordRetry(row, leaseToken, retries + 2))) return;
      retries += 1;
    }
    const durationMs = Date.now() - startedAt;

    const outcome: AsyncToolOutcome = sent.kind === "refused"
      ? { state: "failed", code: "destination_unresolvable" }
      : classifyAsyncDispatch({
          transport: sent.result.outcome === "ok"
            ? { outcome: "ok", statusCode: sent.result.statusCode, bodyBytes: Buffer.byteLength(sent.result.body, "utf8") }
            : { outcome: "error", timedOut: sent.result.timedOut === true },
          ...(sent.decoded ? { envelope: { kind: sent.decoded.kind } } : {}),
        });
    await this.complete(row, leaseToken, outcome, durationMs);
  }

  /**
   * Releases work whose worker vanished. Nothing was sent: the execution returns to `accepted` for
   * another worker. Dispatch had begun: it is `failed` (`executor_lost`) and is never sent again.
   */
  async recoverExpired(limit = 50): Promise<{ released: number; lost: number }> {
    return this.database.db.transaction(async (tx) => {
      const rows = await tx.select().from(toolExecutions)
        .where(and(eq(toolExecutions.state, "dispatching"), sql`${toolExecutions.leaseExpiresAt} <= clock_timestamp()`))
        .orderBy(asc(toolExecutions.leaseExpiresAt), asc(toolExecutions.id))
        .limit(limit)
        .for("update", { skipLocked: true });
      let released = 0;
      let lost = 0;
      for (const row of rows) {
        if (!row.dispatchedAt) {
          await tx.update(toolExecutions).set({
            state: "accepted", workerId: null, leaseTokenHash: null, leaseExpiresAt: null, updatedAt: sql`clock_timestamp()`,
          }).where(and(eq(toolExecutions.id, row.id), eq(toolExecutions.state, "dispatching"), isNull(toolExecutions.dispatchedAt)));
          released += 1;
          continue;
        }
        const [done] = await tx.update(toolExecutions).set(terminal({ state: "failed", code: "executor_lost" }, null))
          .where(and(eq(toolExecutions.id, row.id), eq(toolExecutions.state, "dispatching"))).returning();
        if (done) {
          await this.recordTerminalTx(tx, done);
          lost += 1;
        }
      }
      return { released, lost };
    });
  }

  /** Accepted executions whose budget ran out before any worker dispatched them. */
  async expireOverdue(limit = 50): Promise<number> {
    return this.database.db.transaction(async (tx) => {
      const rows = await tx.select().from(toolExecutions)
        .where(and(eq(toolExecutions.state, "accepted"), sql`${toolExecutions.deadlineAt} <= clock_timestamp()`))
        .orderBy(asc(toolExecutions.deadlineAt), asc(toolExecutions.id))
        .limit(limit)
        .for("update", { skipLocked: true });
      let expired = 0;
      for (const row of rows) {
        const [done] = await tx.update(toolExecutions).set(terminal({ state: "timed_out", code: "deadline_exceeded" }, null))
          .where(and(eq(toolExecutions.id, row.id), eq(toolExecutions.state, "accepted"))).returning();
        if (done) {
          await this.recordTerminalTx(tx, done);
          expired += 1;
        }
      }
      return expired;
    });
  }

  private readRequest(row: ExecutionRow): AsyncToolRequest {
    if (!row.requestCiphertext || !row.requestIv || !row.requestTag || row.requestKeyVersion === null) {
      throw new Error("tool execution request is missing");
    }
    const parsed = JSON.parse(this.encryption.decrypt({
      ciphertext: row.requestCiphertext,
      iv: row.requestIv,
      tag: row.requestTag,
      keyVersion: row.requestKeyVersion,
    }, toolExecutionRequestAad(row.orgId, row.callId, row.id))) as AsyncToolRequest;
    if (
      parsed?.version !== 1
      || !parsed.arguments || typeof parsed.arguments !== "object" || Array.isArray(parsed.arguments)
      || !parsed.sections || typeof parsed.sections !== "object"
      || !parsed.identity || typeof parsed.identity !== "object"
    ) {
      throw new Error("tool execution request is malformed");
    }
    return parsed;
  }

  /**
   * Marks the one dispatch as begun, holding the lease past the deadline so the dispatch can report.
   * Returns what is left of the budget, or null when the lease was lost or the budget is spent --
   * in which case nothing is sent.
   */
  private async markDispatched(row: ExecutionRow, leaseToken: string): Promise<{ remainingMs: number } | null> {
    const [started] = await this.database.db.update(toolExecutions).set({
      dispatchedAt: sql`clock_timestamp()`,
      attempts: 1,
      leaseExpiresAt: sql`greatest(${toolExecutions.leaseExpiresAt}, ${toolExecutions.deadlineAt} + make_interval(secs => ${LEASE_GRACE_SECONDS}))`,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(toolExecutions.id, row.id),
      eq(toolExecutions.state, "dispatching"),
      eq(toolExecutions.leaseTokenHash, sha256Hex(leaseToken)),
      isNull(toolExecutions.dispatchedAt),
      sql`${toolExecutions.leaseExpiresAt} > clock_timestamp()`,
      sql`${toolExecutions.deadlineAt} > clock_timestamp()`,
    )).returning({
      remainingMs: sql<number>`floor(extract(epoch from (${toolExecutions.deadlineAt} - clock_timestamp())) * 1000)`,
    });
    if (started) return { remainingMs: Math.max(1, Number(started.remainingMs)) };
    // A lost lease makes this a no-op (the compare-and-swap fails); a held lease with a spent budget
    // ends the execution without sending.
    await this.complete(row, leaseToken, { state: "timed_out", code: "deadline_exceeded" }, null);
    return null;
  }

  /** Records that attempt `attempt` is about to be sent, only while this worker still holds a live lease. */
  private async recordRetry(row: ExecutionRow, leaseToken: string, attempt: number): Promise<boolean> {
    const [updated] = await this.database.db.update(toolExecutions).set({
      attempts: attempt,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(toolExecutions.id, row.id),
      eq(toolExecutions.state, "dispatching"),
      eq(toolExecutions.leaseTokenHash, sha256Hex(leaseToken)),
      sql`${toolExecutions.leaseExpiresAt} > clock_timestamp()`,
      sql`${toolExecutions.deadlineAt} > clock_timestamp()`,
    )).returning({ id: toolExecutions.id });
    return Boolean(updated);
  }

  /** The terminal compare-and-swap: purges the request, releases the lease, and logs -- atomically. */
  private async complete(row: ExecutionRow, leaseToken: string, outcome: AsyncToolOutcome, durationMs: number | null): Promise<boolean> {
    return this.database.db.transaction(async (tx) => {
      const [done] = await tx.update(toolExecutions).set(terminal(outcome, durationMs)).where(and(
        eq(toolExecutions.id, row.id),
        eq(toolExecutions.state, "dispatching"),
        eq(toolExecutions.leaseTokenHash, sha256Hex(leaseToken)),
      )).returning();
      if (!done) return false;
      await this.recordTerminalTx(tx, done);
      return true;
    });
  }

  /** The terminal Call log event, under the reserved detached attempt, only if the accepting member logged. */
  private async recordTerminalTx(tx: any, row: ExecutionRow): Promise<void> {
    const [call] = await tx.select({ startedAt: calls.startedAt, createdAt: calls.createdAt }).from(calls)
      .where(and(eq(calls.orgId, row.orgId), eq(calls.id, row.callId))).limit(1);
    const origin: Date = call?.startedAt ?? call?.createdAt ?? row.acceptedAt;
    const phase = row.state === "succeeded" ? "completed" : row.state;
    await this.logs.appendDetachedTx(tx, {
      orgId: row.orgId,
      callId: row.callId,
      enabled: row.loggingEnabled,
      event: {
        type: row.state === "succeeded"
          ? "tool.execution.completed"
          : row.state === "timed_out" ? "tool.execution.timed_out" : "tool.execution.failed",
        logicalKey: `tool.call:${sanitizeLogicalKeyPart(row.toolCallId)}:${phase}`,
        outcome: row.state === "succeeded" ? "success" : "failed",
        ...(row.state === "succeeded" || !row.outcomeCode ? {} : { errorCode: row.outcomeCode }),
        ...(row.durationMs !== null ? { durationMs: row.durationMs } : {}),
        // The Tool's name only. Like every other Tool event, the result itself is never recorded.
        payload: { toolName: row.toolName },
        memberName: row.memberName,
        assistantVersionId: row.assistantVersionId,
        msFromStart: Math.max(0, (row.completedAt ?? new Date()).getTime() - origin.getTime()),
      },
    });
  }
}

/** The columns every terminal transition writes: outcome, measurements, request purged, lease released. */
function terminal(outcome: AsyncToolOutcome, durationMs: number | null) {
  return {
    state: outcome.state,
    outcomeCode: outcome.code,
    statusCode: outcome.statusCode ?? null,
    responseBytes: outcome.responseBytes ?? null,
    durationMs,
    completedAt: sql`clock_timestamp()`,
    requestCiphertext: null,
    requestIv: null,
    requestTag: null,
    requestKeyVersion: null,
    workerId: null,
    leaseTokenHash: null,
    leaseExpiresAt: null,
    updatedAt: sql`clock_timestamp()`,
  };
}
