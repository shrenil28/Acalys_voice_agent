import { Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { callStateTransitions, calls } from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { newId } from "../../common/security/ids.js";
import { StructuredOutputSchedulingService } from "../structured-outputs/structured-output-scheduling.service.js";
import { serializeCall } from "./call.presenter.js";
import { assertCallTransition } from "./call-state-machine.js";
import type { CallEntity, CallStatus, PhoneCallTelephonySnapshot } from "./call.types.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/**
 * The one application boundary for moving a Call through its public lifecycle.
 *
 * Kept deliberately below `CallModule`: carrier callbacks, the telephony maintenance worker,
 * and the media worker all need to terminalize a Call, but none should import HTTP controllers,
 * auth/session machinery, or the dispatcher. Every producer therefore gets the same locked
 * transition, append-only history, structured-output scheduling, and outbox event.
 */
@Injectable()
export class CallLifecycleService {
  constructor(
    private readonly database: Database,
    private readonly structuredOutputScheduling: StructuredOutputSchedulingService,
  ) {}

  async transition(orgId: string, id: string, toStatus: CallStatus, options: CallTransitionOptions): Promise<CallEntity> {
    return this.database.db.transaction((tx) => this.transitionTx(tx, orgId, id, toStatus, options));
  }

  async transitionTx(
    tx: Transaction,
    orgId: string,
    id: string,
    toStatus: CallStatus,
    options: CallTransitionOptions,
  ): Promise<CallEntity> {
    const [row] = await tx.select().from(calls)
      .where(and(eq(calls.orgId, orgId), eq(calls.id, id))).limit(1).for("update");
    if (!row) throw Errors.notFound("call");
    // Carrier and worker terminal evidence is routinely replayed. Returning the locked current
    // row makes every duplicate transition idempotent without appending history or analysis.
    if (row.status === toStatus) return serializeCall(row, undefined, { squadId: row.squadId });
    assertCallTransition(row.status, toStatus);

    if ((options.resolvedAssistantVersionId === undefined) !== (options.resolvedAssistantVersionLabel === undefined)) {
      throw new Error("resolved assistant version id and label must be supplied together");
    }
    if (row.resolvedAssistantVersionId && options.resolvedAssistantVersionId && (
      row.resolvedAssistantVersionId !== options.resolvedAssistantVersionId
      || row.resolvedAssistantVersionLabel !== options.resolvedAssistantVersionLabel
    )) {
      throw new Error("resolved assistant version cannot change after selection");
    }
    if (options.telephonySnapshot && row.type === "webCall") {
      throw new Error("a web Call cannot acquire a telephony snapshot");
    }
    if (row.telephonySnapshotVersion !== null && options.telephonySnapshot) {
      throw new Error("call telephony snapshot cannot change after selection");
    }

    const effectiveResolvedVersionId = row.resolvedAssistantVersionId ?? options.resolvedAssistantVersionId;
    if (["queued", "ringing", "in-progress", "forwarding"].includes(toStatus) && !effectiveResolvedVersionId) {
      throw new ApiError(
        409,
        "CALL_RUNTIME_VERSION_REQUIRED",
        "A Call must resolve an exact published Assistant version before it can enter an executable state.",
        { toStatus },
      );
    }

    const now = options.now ?? new Date();
    const [{ nextSequence = 2 } = { nextSequence: 2 }] = await tx.select({
      nextSequence: sql<number>`coalesce(max(${callStateTransitions.sequence}), 0)::int + 1`,
    }).from(callStateTransitions).where(eq(callStateTransitions.callId, id));
    const [updated] = await tx.update(calls).set({
      status: toStatus,
      ...(options.resolvedAssistantVersionId ? {
        resolvedAssistantVersionId: options.resolvedAssistantVersionId,
        resolvedAssistantVersionLabel: options.resolvedAssistantVersionLabel!,
      } : {}),
      ...(options.telephonySnapshot ? {
        telephonySnapshotVersion: options.telephonySnapshot.snapshotVersion,
        telephonyProvider: options.telephonySnapshot.provider,
        telephonyCredentialSource: options.telephonySnapshot.credentialSource,
        telephonyProviderAccountId: options.telephonySnapshot.providerAccountId,
        telephonyProviderSecretVersion: options.telephonySnapshot.providerSecretVersion,
        callerNumber: options.telephonySnapshot.callerNumber,
        telephonySipBindingId: options.telephonySnapshot.sipBindingId,
      } : {}),
      ...(toStatus === "in-progress" && !row.startedAt ? { startedAt: now } : {}),
      ...(toStatus === "ended"
        ? { endedAt: now, endedReason: options.endedReason ?? row.endedReason ?? "unknown" }
        : {}),
      updatedAt: now,
    }).where(and(eq(calls.orgId, orgId), eq(calls.id, id))).returning();
    if (!updated) throw Errors.notFound("call");

    await tx.insert(callStateTransitions).values({
      id: newId("callTransition"),
      orgId,
      callId: id,
      sequence: nextSequence,
      fromStatus: row.status,
      toStatus,
      reason: options.reason ?? null,
      actorType: options.actorType,
      actorId: options.actorId ?? null,
      metadata: {},
      createdAt: now,
    });

    if (toStatus === "ended") {
      await this.structuredOutputScheduling.scheduleForCallTx(tx, orgId, id);
    }

    await emitPlatformEvent(tx, {
      orgId,
      type: "call.status.updated",
      aggregateId: id,
      routingAssistantId: row.assistantId,
      payload: { callId: id, fromStatus: row.status, toStatus },
      createdAt: now,
    });
    return serializeCall(updated, undefined, { squadId: updated.squadId });
  }
}

export type CallTransitionOptions = {
  reason?: string;
  actorType: string;
  actorId?: string;
  endedReason?: string;
  resolvedAssistantVersionId?: string;
  resolvedAssistantVersionLabel?: string;
  /** Selected once when a scheduled outbound Call becomes executable. */
  telephonySnapshot?: PhoneCallTelephonySnapshot;
  now?: Date;
};
