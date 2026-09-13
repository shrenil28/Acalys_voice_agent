import { Injectable } from "@nestjs/common";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  assistantVersions,
  callStructuredOutputAnalyses,
  callStructuredOutputPins,
  structuredOutputs,
} from "../../common/db/schema.js";
import { snapshotArtifactPlan, type AssistantVersionSnapshot } from "../assistants/assistant-version.schemas.js";

/**
 * The two things the CALL lifecycle has to do about structured outputs.
 *
 * Deliberately tiny, and deliberately free of the extraction stack. Both methods run inside a
 * Call's own transactions -- admission and terminal -- which are latency-critical paths shared
 * by every Call whether or not it has any structured output at all. Making the Call domain
 * depend on model execution to write two rows would put an LLM client in the dependency graph
 * of hanging up a phone call.
 */
@Injectable()
export class StructuredOutputSchedulingService {
  /**
   * Schedule post-call analysis, in the Call's terminal transaction.
   *
   * One INSERT keyed by the Call, so every duplicate terminal event -- a carrier callback
   * racing the runtime, a retried transaction, a reconciliation sweep -- schedules nothing the
   * second time. That is "exactly once" enforced by a primary key rather than by a check two
   * workers could both pass.
   *
   * It does no work: resolving a Squad's final active member and reading a conversation are not
   * things to do while a caller is waiting for the line to drop. A worker expands it.
   */
  async scheduleForCallTx(tx: TransactionLike, orgId: string, callId: string): Promise<void> {
    await tx.insert(callStructuredOutputAnalyses)
      .values({ callId, orgId, state: "pending" })
      .onConflictDoNothing();
  }

  /**
   * Pin which REVISION of each saved structured output this Call runs.
   *
   * Written at admission, alongside every other executable decision a Call freezes. This is
   * what makes a historical result explainable: a Call admitted while an output meant X is
   * still explained by X after an operator edits it to Y.
   *
   * Covers every Assistant version in the Call's frozen universe -- the standalone Assistant,
   * or every Squad member -- because a handoff can make any of them the final active member,
   * and the pin has to exist before anyone knows which one that will be.
   */
  async pinRevisionsForCallTx(
    tx: TransactionLike,
    orgId: string,
    callIds: readonly string[],
    assistantVersionIds: readonly (string | null | undefined)[],
  ): Promise<void> {
    const versionIds = [...new Set(assistantVersionIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
    if (versionIds.length === 0 || callIds.length === 0) return;

    const versions = await tx.select({ snapshot: assistantVersions.snapshot })
      .from(assistantVersions)
      .where(and(eq(assistantVersions.orgId, orgId), inArray(assistantVersions.id, versionIds)));

    const outputIds = new Set<string>();
    for (const version of versions) {
      const plan = snapshotArtifactPlan(version.snapshot as AssistantVersionSnapshot);
      for (const id of plan?.structuredOutputIds ?? []) outputIds.add(id);
    }
    if (outputIds.size === 0) return;

    const rows = await tx.select({
      id: structuredOutputs.id,
      currentRevisionId: structuredOutputs.currentRevisionId,
    }).from(structuredOutputs).where(and(
      eq(structuredOutputs.orgId, orgId),
      inArray(structuredOutputs.id, [...outputIds]),
      isNull(structuredOutputs.deletedAt),
    ));

    const values = rows
      .filter((row: { currentRevisionId: string | null }) => row.currentRevisionId !== null)
      .flatMap((row: { id: string; currentRevisionId: string }) => callIds.map((callId) => ({
        orgId,
        callId,
        structuredOutputId: row.id,
        revisionId: row.currentRevisionId,
        source: "admission" as const,
      })));
    if (values.length === 0) return;

    // A pin is immutable, so a second admission path reaching the same Call must not attempt to
    // rewrite one -- it records the same fact, and the first writer's is as good.
    await tx.insert(callStructuredOutputPins).values(values).onConflictDoNothing();
  }
}

type TransactionLike = any;
