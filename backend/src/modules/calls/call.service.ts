import { Injectable } from "@nestjs/common";
import { and, eq, gt, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import {
  auditEvents,
  callConcurrencyLeases,
  callDispatchJobs,
  callRuntimeResolutions,
  calls,
  callStateTransitions,
  idempotencyKeys,
  organizationConcurrencyLimits,
  outboxEvents,
  phoneNumbers,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";
import { requestHash, validateIdempotencyKey } from "../idempotency/idempotency.js";
import { AssistantRuntimeResolver } from "../assistants/assistant-runtime-resolver.service.js";
import type { AssistantRuntimeConfiguration } from "../assistants/assistant-runtime.types.js";
import { callSquadTargets, squads } from "../squads/squad.schema.js";
import { assertCallTransition } from "./call-state-machine.js";
import { serializeCall } from "./call.presenter.js";
import type { CreateCallInput } from "./call.schemas.js";
import type { CallEntity, CallStatus, SubscriptionLimits } from "./call.types.js";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_DISPATCH_ATTEMPTS = 8;

class IdempotencyRaceError extends Error {}

type CreateContext = { principal: Principal; requestId?: string };
type CallRow = typeof calls.$inferSelect;
type ResolvedCallTarget = {
  targetKind: "assistant" | "squad";
  assistantId: string;
  squadId?: string;
};

function actor(context: CreateContext) {
  return { actorType: context.principal.authType === "session" ? "user" : "api_key", actorId: context.principal.actorId };
}

@Injectable()
export class CallService {
  constructor(
    private readonly database: Database,
    private readonly assistantRuntime: AssistantRuntimeResolver,
  ) {}

  async create(
    orgId: string,
    input: CreateCallInput,
    context: CreateContext,
    rawIdempotencyKey?: string,
    idempotencyRoute = "POST /call",
  ): Promise<CallEntity | CallEntity[]> {
    this.assertSupportedTarget(input);

    const idempotencyKey = rawIdempotencyKey ? this.parseIdempotencyKey(rawIdempotencyKey) : undefined;
    const hash = requestHash(input);
    if (idempotencyKey) {
      const replay = await this.readIdempotencyReplay(orgId, idempotencyRoute, idempotencyKey, hash);
      if (replay) return replay;
    }

    const now = new Date();
    const isWeb = input.transport?.type === "web";
    const customers = isWeb ? [undefined] : (input.customers ?? [input.customer!]);
    const batchId = customers.length > 1 ? newId("callBatch") : null;

    if (input.schedulePlan) {
      const earliest = new Date(input.schedulePlan.earliestAt);
      if (earliest <= now) throw Errors.validation({ schedulePlan: "schedulePlan.earliestAt must be in the future." });
    }

    try {
      return await this.database.db.transaction(async (tx) => {
        if (idempotencyKey) {
          await tx.delete(idempotencyKeys).where(and(
            eq(idempotencyKeys.orgId, orgId),
            eq(idempotencyKeys.route, idempotencyRoute),
            eq(idempotencyKeys.key, idempotencyKey),
            lt(idempotencyKeys.expiresAt, now),
          ));
          const reserved = await tx.insert(idempotencyKeys).values({
            id: newId("idempotency"), orgId, key: idempotencyKey, route: idempotencyRoute,
            requestHash: hash, resourceType: customers.length > 1 ? "call_batch" : "call",
            expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
          }).onConflictDoNothing().returning({ id: idempotencyKeys.id });
          if (!reserved.length) throw new IdempotencyRaceError();
        }

        if (!isWeb) await this.assertPhoneNumberTx(tx, orgId, input.phoneNumberId!);
        const target = await this.resolveTargetTx(tx, orgId, input, context.principal);
        const assistantId = target.assistantId;

        let runtime: AssistantRuntimeConfiguration | undefined;
        if (!input.schedulePlan) {
          runtime = await this.assistantRuntime.resolveTx(tx, orgId, assistantId, {
            source: isWeb ? "web" : "outbound",
            ...(input.assistantVersion ? { assistantVersion: input.assistantVersion } : {}),
          });
        } else {
          // Scheduled Calls deliberately do not resolve current runtime dependencies here.
          // "current" may be unpublished today and become valid before execution eligibility; an
          // explicit pin only validates that its immutable published Assistant version exists.
          await this.assistantRuntime.assertSchedulableTx(tx, orgId, assistantId, input.assistantVersion);
        }

        const initialStatus: CallStatus = input.schedulePlan ? "scheduled" : "queued";
        const actorIdentity = actor(context);
        const plans = customers.map((customer) => ({ callId: newId("call"), customer }));
        const insertedRows = await tx.insert(calls).values(plans.map(({ callId, customer }) => ({
          id: callId,
          orgId,
          batchId,
          createdByActorType: actorIdentity.actorType,
          createdByActorId: actorIdentity.actorId,
          type: isWeb ? "webCall" as const : "outboundPhoneCall" as const,
          status: initialStatus,
          assistantId,
          assistantVersionRequested: input.assistantVersion ?? null,
          resolvedAssistantVersionId: runtime?.assistantVersionId ?? null,
          resolvedAssistantVersionLabel: runtime?.assistantVersion ?? null,
          phoneNumberId: isWeb ? null : input.phoneNumberId!,
          customer: customer ?? null,
          assistantOverrides: input.assistantOverrides,
          scheduleEarliestAt: input.schedulePlan ? new Date(input.schedulePlan.earliestAt) : null,
          scheduleLatestAt: input.schedulePlan?.latestAt ? new Date(input.schedulePlan.latestAt) : null,
          createdAt: now,
          updatedAt: now,
        }))).returning();
        if (insertedRows.length !== plans.length) throw new Error("Call batch insert returned an unexpected row count.");

        if (target.targetKind === "squad") {
          const callIds = plans.map(({ callId }) => callId);
          const bound = await tx.update(callSquadTargets).set({
            targetKind: "squad",
            squadId: target.squadId!,
          }).where(and(eq(callSquadTargets.orgId, orgId), inArray(callSquadTargets.id, callIds)))
            .returning({ id: callSquadTargets.id });
          if (bound.length !== plans.length) throw new Error("Call Squad target binding returned an unexpected row count.");
        }

        if (runtime) {
          await tx.insert(callRuntimeResolutions).values(plans.map(({ callId }) => this.runtimeResolutionValues(callId, runtime!, now)));
        }

        await tx.insert(callDispatchJobs).values(plans.map(({ callId }) => ({
          id: newId("callDispatchJob"),
          orgId,
          callId,
          state: "pending" as const,
          nextEligibleAt: input.schedulePlan ? new Date(input.schedulePlan.earliestAt) : now,
          attemptCount: 0,
          maxAttempts: DEFAULT_MAX_DISPATCH_ATTEMPTS,
          activeAttemptId: null,
          providerIdempotencyKey: `acalys-call-${callId}`,
          createdAt: now,
          updatedAt: now,
        })));

        await tx.insert(callStateTransitions).values(plans.map(({ callId }) => ({
          id: newId("callTransition"), orgId, callId, sequence: 1, fromStatus: null, toStatus: initialStatus,
          reason: input.schedulePlan ? "call.scheduled" : "call.created", actorType: actorIdentity.actorType,
          actorId: actorIdentity.actorId, metadata: {}, createdAt: now,
        })));
        await tx.insert(outboxEvents).values(plans.map(({ callId }) => ({
          id: newId("event"), orgId, eventType: input.schedulePlan ? "call.scheduled" : "call.queued",
          aggregateType: "call", aggregateId: callId,
          payload: {
            callId,
            targetKind: target.targetKind,
            assistantId,
            ...(target.squadId ? { squadId: target.squadId } : {}),
            status: initialStatus,
          },
          createdAt: now,
        })));
        await tx.insert(auditEvents).values(plans.map(({ callId }) => ({
          id: newId("audit"), orgId, actorType: actorIdentity.actorType, actorId: actorIdentity.actorId,
          action: "call.created", resourceType: "call", resourceId: callId, requestId: context.requestId,
          metadata: {
            type: isWeb ? "webCall" : "outboundPhoneCall",
            targetKind: target.targetKind,
            assistantId,
            ...(target.squadId ? { squadId: target.squadId } : {}),
            ...(input.assistantVersion ? { assistantVersion: input.assistantVersion } : {}),
            scheduled: Boolean(input.schedulePlan),
            batch: customers.length > 1,
          },
          createdAt: now,
        })));

        const subscriptionLimits = await this.readSubscriptionLimitsTx(tx, orgId);
        const insertedById = new Map(insertedRows.map((row) => [row.id, row]));
        const created: CallRow[] = plans.map(({ callId }) => {
          const row = insertedById.get(callId);
          if (!row) throw new Error(`Call insert result is missing ${callId}.`);
          return row;
        });
        const response = created.map((row) => serializeCall(row, subscriptionLimits, { squadId: target.squadId }));
        const result: CallEntity | CallEntity[] = response.length === 1 ? response[0]! : response;
        if (idempotencyKey) {
          await tx.update(idempotencyKeys).set({
            resourceId: created.length === 1 ? created[0]!.id : batchId,
            responseStatus: 201,
            responseBody: result,
          }).where(and(eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, idempotencyRoute), eq(idempotencyKeys.key, idempotencyKey)));
        }
        return result;
      });
    } catch (error) {
      if (error instanceof IdempotencyRaceError && idempotencyKey) {
        const replay = await this.readIdempotencyReplay(orgId, idempotencyRoute, idempotencyKey, hash, true);
        if (replay) return replay;
      }
      throw error;
    }
  }

  async get(orgId: string, id: string, principal?: Principal): Promise<CallEntity> {
    const conditions: SQL<unknown>[] = [eq(calls.id, id), eq(calls.orgId, orgId)];
    if (principal?.authType === "apiKey" && principal.allowedAssistants?.length) conditions.push(inArray(calls.assistantId, [...principal.allowedAssistants]));
    const [row] = await this.database.db.select().from(calls).where(and(...conditions)).limit(1);
    if (!row) throw Errors.notFound("call");
    const [target] = await this.database.db.select({ squadId: callSquadTargets.squadId })
      .from(callSquadTargets).where(and(eq(callSquadTargets.id, id), eq(callSquadTargets.orgId, orgId))).limit(1);
    return serializeCall(row, undefined, { squadId: target?.squadId });
  }

  async transition(orgId: string, id: string, toStatus: CallStatus, options: {
    reason?: string;
    actorType: string;
    actorId?: string;
    endedReason?: string;
    resolvedAssistantVersionId?: string;
    resolvedAssistantVersionLabel?: string;
  }): Promise<CallEntity> {
    return this.database.db.transaction((tx) => this.transitionTx(tx, orgId, id, toStatus, options));
  }

  /** Internal transaction-aware transition used by the dispatcher so Call state/history/outbox
   * can commit atomically with job/attempt/lease ownership changes. Call must always be locked
   * before its dispatch job on paths that may terminate it. */
  async transitionTx(tx: any, orgId: string, id: string, toStatus: CallStatus, options: {
    reason?: string;
    actorType: string;
    actorId?: string;
    endedReason?: string;
    resolvedAssistantVersionId?: string;
    resolvedAssistantVersionLabel?: string;
    now?: Date;
  }): Promise<CallEntity> {
    const [row] = await tx.select().from(calls).where(and(eq(calls.orgId, orgId), eq(calls.id, id))).limit(1).for("update");
    if (!row) throw Errors.notFound("call");
    const [target] = await tx.select({ squadId: callSquadTargets.squadId }).from(callSquadTargets)
      .where(and(eq(callSquadTargets.orgId, orgId), eq(callSquadTargets.id, id))).limit(1);
    if (row.status === toStatus) return serializeCall(row, undefined, { squadId: target?.squadId });
    assertCallTransition(row.status, toStatus);

    if ((options.resolvedAssistantVersionId === undefined) !== (options.resolvedAssistantVersionLabel === undefined)) {
      throw new Error("resolved assistant version id and label must be supplied together");
    }
    if (row.resolvedAssistantVersionId && options.resolvedAssistantVersionId && (
      row.resolvedAssistantVersionId !== options.resolvedAssistantVersionId
      || row.resolvedAssistantVersionLabel !== options.resolvedAssistantVersionLabel
    )) throw new Error("resolved assistant version cannot change after selection");

    const effectiveResolvedVersionId = row.resolvedAssistantVersionId ?? options.resolvedAssistantVersionId;
    if (["queued", "ringing", "in-progress", "forwarding"].includes(toStatus) && !effectiveResolvedVersionId) {
      throw new ApiError(409, "CALL_RUNTIME_VERSION_REQUIRED", "A Call must resolve an exact published Assistant version before it can enter an executable state.", { toStatus });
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
      ...(toStatus === "in-progress" && !row.startedAt ? { startedAt: now } : {}),
      ...(toStatus === "ended" ? { endedAt: now, endedReason: options.endedReason ?? row.endedReason ?? "unknown" } : {}),
      updatedAt: now,
    }).where(and(eq(calls.orgId, orgId), eq(calls.id, id))).returning();
    if (!updated) throw Errors.notFound("call");

    await tx.insert(callStateTransitions).values({
      id: newId("callTransition"), orgId, callId: id, sequence: nextSequence,
      fromStatus: row.status, toStatus, reason: options.reason ?? null,
      actorType: options.actorType, actorId: options.actorId ?? null, metadata: {}, createdAt: now,
    });
    await tx.insert(outboxEvents).values({
      id: newId("event"), orgId, eventType: "call.status.updated", aggregateType: "call", aggregateId: id,
      payload: { callId: id, fromStatus: row.status, toStatus }, createdAt: now,
    });
    return serializeCall(updated, undefined, { squadId: target?.squadId });
  }

  runtimeResolutionValues(callId: string, runtime: AssistantRuntimeConfiguration, now = new Date()) {
    return {
      id: newId("callRuntimeResolution"),
      orgId: runtime.orgId,
      callId,
      assistantId: runtime.assistantId,
      assistantVersionId: runtime.assistantVersionId,
      assistantVersionLabel: runtime.assistantVersion,
      selectedBy: runtime.selectedBy,
      toolVersions: runtime.reusableTools.map((tool) => ({
        toolId: tool.toolId,
        toolVersionId: tool.versionId,
        toolVersion: tool.versionLabel,
      })),
      warnings: runtime.warnings.map((warning) => ({ code: warning.code, message: warning.message })),
      resolvedAt: now,
      createdAt: now,
    };
  }

  private assertSupportedTarget(input: CreateCallInput): void {
    if (input.assistant || input.squad) {
      throw new ApiError(422, "CALL_TARGET_MODE_UNAVAILABLE", "This phase supports saved assistantId and saved squadId Call targets. Transient Assistant and Squad configurations require their future runtime resolvers.", {});
    }
    if (!input.assistantId && !input.squadId) {
      throw new ApiError(422, "CALL_TARGET_MODE_UNAVAILABLE", "A saved assistantId or saved squadId Call target is required.", {});
    }
    if (input.phoneNumber) throw new ApiError(422, "TRANSIENT_PHONE_NUMBER_UNAVAILABLE", "This phase requires a saved organization phoneNumberId for outbound phone calls.", {});
  }

  private async resolveTargetTx(tx: any, orgId: string, input: CreateCallInput, principal: Principal): Promise<ResolvedCallTarget> {
    if (input.assistantId) {
      this.assertAssistantAllowlist(principal, input.assistantId, "assistant");
      return { targetKind: "assistant", assistantId: input.assistantId };
    }

    const [squad] = await tx.select({
      id: squads.id,
      entryAssistantId: squads.entryAssistantId,
    }).from(squads).where(and(
      eq(squads.orgId, orgId),
      eq(squads.id, input.squadId!),
      isNull(squads.deletedAt),
    )).limit(1).for("update");
    if (!squad) throw Errors.notFound("squad");

    // API-key Assistant allowlists remain authoritative for Squad-backed Calls. The allowed
    // Assistant is derived from the locked Squad record, never from caller-supplied metadata.
    this.assertAssistantAllowlist(principal, squad.entryAssistantId, "squad");
    return { targetKind: "squad", assistantId: squad.entryAssistantId, squadId: squad.id };
  }

  private assertAssistantAllowlist(principal: Principal, assistantId: string, hiddenResource: "assistant" | "squad"): void {
    if (principal.authType !== "apiKey") return;
    const allowed = principal.allowedAssistants ?? [];
    if (allowed.length > 0 && !allowed.includes(assistantId)) throw Errors.notFound(hiddenResource);
  }

  private async assertPhoneNumberTx(tx: any, orgId: string, phoneNumberId: string): Promise<void> {
    const [row] = await tx.select({ id: phoneNumbers.id }).from(phoneNumbers).where(and(
      eq(phoneNumbers.id, phoneNumberId), eq(phoneNumbers.orgId, orgId), isNull(phoneNumbers.deletedAt),
    )).limit(1).for("share");
    if (!row) throw Errors.notFound("phone_number");
  }

  private async readSubscriptionLimitsTx(tx: any, orgId: string): Promise<SubscriptionLimits> {
    await tx.insert(organizationConcurrencyLimits).values({ orgId, concurrencyLimit: 10 }).onConflictDoNothing();
    const [allocation] = await tx.select({ concurrencyLimit: organizationConcurrencyLimits.concurrencyLimit })
      .from(organizationConcurrencyLimits).where(eq(organizationConcurrencyLimits.orgId, orgId)).limit(1);
    if (!allocation) throw new Error("Organization concurrency allocation is missing.");
    const [usage] = await tx.select({ count: sql<number>`count(*)::int` }).from(callConcurrencyLeases).where(and(
      eq(callConcurrencyLeases.orgId, orgId), isNull(callConcurrencyLeases.releasedAt),
    ));
    const active = usage?.count ?? 0;
    const remaining = Math.max(0, allocation.concurrencyLimit - active);
    return {
      concurrencyBlocked: remaining === 0,
      concurrencyLimit: allocation.concurrencyLimit,
      remainingConcurrentCalls: remaining,
    };
  }

  private parseIdempotencyKey(raw: string): string {
    try { return validateIdempotencyKey(raw); }
    catch (cause) { throw Errors.validation({ idempotencyKey: cause instanceof Error ? cause.message : "Invalid Idempotency-Key." }); }
  }

  private async readIdempotencyReplay(orgId: string, route: string, key: string, hash: string, race = false): Promise<CallEntity | CallEntity[] | undefined> {
    const now = new Date();
    const [row] = await this.database.db.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.route, route), eq(idempotencyKeys.key, key), gt(idempotencyKeys.expiresAt, now),
    )).limit(1);
    if (!row) return undefined;
    if (row.requestHash !== hash) throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was already used with a different Call request.");
    if (row.responseStatus === 201 && row.responseBody) return row.responseBody as CallEntity | CallEntity[];
    if (race) throw Errors.conflict("IDEMPOTENCY_REQUEST_IN_PROGRESS", "A request with this Idempotency-Key is still being committed. Retry the same request.");
    throw Errors.conflict("IDEMPOTENCY_REQUEST_IN_PROGRESS", "A request with this Idempotency-Key is already in progress.");
  }
}
