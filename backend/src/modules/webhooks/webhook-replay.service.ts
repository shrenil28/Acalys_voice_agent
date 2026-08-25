import { Injectable } from "@nestjs/common";
import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import {
  auditEvents,
  idempotencyKeys,
  outboxEvents,
  webhookDeliveries,
  webhookReplayRequests,
} from "../../common/db/schema.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import { requestHash, validateIdempotencyKey } from "../idempotency/idempotency.js";
import { evaluateReplayEligibility } from "./webhook-replay-policy.js";

type ReplayRow = typeof webhookReplayRequests.$inferSelect;

export type WebhookReplayView = {
  id: string;
  outboxEventId: string;
  eventType: string;
  sourceDeliveryId: string | null;
  requestedByUserId: string | null;
  requestReason: string | null;
  state: ReplayRow["state"];
  resultCode: string | null;
  resultDetail: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

const REPLAY_ROUTE = "POST /dashboard/v1/organization/webhook-deliveries/replay";
const IDEMPOTENCY_RESERVATION_MS = 60_000;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;

function serialize(row: ReplayRow, eventType: string): WebhookReplayView {
  return {
    id: row.id,
    outboxEventId: row.outboxEventId,
    eventType,
    sourceDeliveryId: row.sourceDeliveryId,
    requestedByUserId: row.requestedByUserId,
    requestReason: row.requestReason,
    state: row.state,
    resultCode: row.resultCode,
    resultDetail: row.resultDetail,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

@Injectable()
export class WebhookReplayService {
  constructor(private readonly database: Database) {}

  /**
   * Create a durable replay request and queue its execution.
   *
   * The request is persisted BEFORE any delivery is attempted, so a crash between the HTTP
   * response and the network call cannot lose the operator's intent. Execution itself runs
   * through the existing outbox publisher (see migration 0028 for why), which already owns
   * leasing, fencing, retry, backoff and crash recovery.
   *
   * This method never performs a network call.
   */
  async requestReplay(
    orgId: string,
    userId: string | undefined,
    input: { outboxEventId?: string; sourceDeliveryId?: string; reason?: string },
    options: { idempotencyKey?: string; requestId?: string } = {},
  ): Promise<WebhookReplayView> {
    const idempotencyKey = options.idempotencyKey ? validateIdempotencyKey(options.idempotencyKey) : undefined;
    const hash = requestHash({
      outboxEventId: input.outboxEventId ?? null,
      sourceDeliveryId: input.sourceDeliveryId ?? null,
      reason: input.reason ?? null,
    });

    if (idempotencyKey) {
      const replay = await this.findIdempotentReplay(orgId, idempotencyKey, hash);
      if (replay) return replay;
    }

    const replayId = newId("webhookReplay");

    try {
      return await this.database.db.transaction(async (tx) => {
        const now = await databaseAuthorityNow(tx);

        if (idempotencyKey) {
          // Clear an expired reservation first so a key becomes reusable after its TTL,
          // matching the Assistant/Tool create flows.
          await tx.delete(idempotencyKeys).where(and(
            eq(idempotencyKeys.orgId, orgId),
            eq(idempotencyKeys.route, REPLAY_ROUTE),
            eq(idempotencyKeys.key, idempotencyKey),
            sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`,
          ));
          const reserved = await tx.insert(idempotencyKeys).values({
            id: newId("idempotency"),
            orgId,
            key: idempotencyKey,
            route: REPLAY_ROUTE,
            requestHash: hash,
            resourceType: "webhook_replay",
            resourceId: replayId,
            responseStatus: 202,
            lockedUntil: new Date(now.getTime() + IDEMPOTENCY_RESERVATION_MS),
            expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
          }).onConflictDoNothing().returning({ id: idempotencyKeys.id });
          if (!reserved.length) {
            throw new ApiError(409, "IDEMPOTENCY_RACE", "Another request is using this Idempotency-Key.");
          }
        }

        // Resolve the event, either directly or via the delivery the operator started from.
        // Locked for share so it cannot be removed between resolution and linking.
        const { event, sourceDeliveryId } = await this.resolveTargetTx(tx, orgId, input);

        // Refuse up front only what can NEVER be delivered. A currently-undeliverable event
        // (no destination, not subscribed) is still queued, because resolving that is
        // exactly the point of replay.
        const eligibility = evaluateReplayEligibility(event.eventType);
        if (!eligibility.allowed) {
          throw new ApiError(422, "WEBHOOK_REPLAY_NOT_ALLOWED", eligibility.detail, {
            reasonCode: eligibility.reason,
            eventType: event.eventType,
          });
        }

        const [replay] = await tx.insert(webhookReplayRequests).values({
          id: replayId,
          orgId,
          outboxEventId: event.id,
          sourceDeliveryId: sourceDeliveryId ?? null,
          requestedByUserId: userId ?? null,
          requestReason: input.reason ?? null,
          createdAt: now,
        }).returning();
        if (!replay) throw new Error("replay request insert returned no row");

        // Copy the immutable event inside SQL rather than round-tripping it through JS.
        // PostgreSQL timestamptz carries microsecond precision that a JavaScript Date
        // truncates to milliseconds, so re-inserting a read-back value would silently alter
        // the event's occurrence time -- and jsonb round-tripping has the same class of
        // risk. INSERT ... SELECT makes fidelity structural instead of best-effort; the
        // database trigger then verifies it independently.
        await tx.execute(sql`
          INSERT INTO outbox_events (
            id, org_id, event_type, aggregate_type, aggregate_id, payload,
            available_at, created_at, routing_assistant_id, replay_of_event_id, replay_request_id
          )
          SELECT ${newId("event")}, source.org_id, source.event_type, source.aggregate_type,
                 source.aggregate_id, source.payload, clock_timestamp(), source.created_at,
                 -- Carry the routing identity so a replay resolves through the same layer
                 -- the original would today, against CURRENT configuration.
                 source.routing_assistant_id, source.id, ${replay.id}
          FROM outbox_events source
          WHERE source.id = ${event.id}
        `);

        await tx.insert(auditEvents).values({
          id: newId("audit"),
          orgId,
          actorType: "user",
          actorId: userId ?? null,
          action: "organization.webhook_delivery.replayed",
          resourceType: "webhook_replay_request",
          resourceId: replay.id,
          requestId: options.requestId,
          // Identifiers and safe metadata only; never payload bodies or signing material.
          metadata: {
            outboxEventId: event.id,
            eventType: event.eventType,
            sourceDeliveryId: sourceDeliveryId ?? null,
            ...(input.reason ? { reason: input.reason } : {}),
          },
        });

        return serialize(replay, event.eventType);
      });
    } catch (error) {
      // A lost response that retried with the same key must resolve to the same replay,
      // never create a second one.
      if (idempotencyKey && error instanceof ApiError && error.code === "IDEMPOTENCY_RACE") {
        const replay = await this.findIdempotentReplay(orgId, idempotencyKey, hash);
        if (replay) return replay;
        throw Errors.conflict("IDEMPOTENCY_IN_PROGRESS", "A request with this Idempotency-Key is already in progress.");
      }
      throw error;
    }
  }

  async getReplay(orgId: string, replayId: string): Promise<WebhookReplayView> {
    const [row] = await this.database.db
      .select({ replay: webhookReplayRequests, eventType: outboxEvents.eventType })
      .from(webhookReplayRequests)
      .innerJoin(outboxEvents, eq(outboxEvents.id, webhookReplayRequests.outboxEventId))
      .where(and(eq(webhookReplayRequests.orgId, orgId), eq(webhookReplayRequests.id, replayId)))
      .limit(1);
    // A foreign organization's replay is reported as not found, never as forbidden, so the
    // response cannot confirm that the identifier exists.
    if (!row) throw Errors.notFound("webhook_replay_request");
    return serialize(row.replay, row.eventType);
  }

  async listReplays(
    orgId: string,
    query: { cursor?: string; limit: number },
  ): Promise<{ items: WebhookReplayView[]; nextCursor?: string; hasMore: boolean }> {
    const cursor = query.cursor ? decodeReplayCursor(query.cursor) : undefined;
    const rows = await this.database.db
      .select({ replay: webhookReplayRequests, eventType: outboxEvents.eventType })
      .from(webhookReplayRequests)
      .innerJoin(outboxEvents, eq(outboxEvents.id, webhookReplayRequests.outboxEventId))
      .where(and(
        eq(webhookReplayRequests.orgId, orgId),
        ...(cursor
          ? [or(
              lt(webhookReplayRequests.createdAt, new Date(cursor.c)),
              and(eq(webhookReplayRequests.createdAt, new Date(cursor.c)), lt(webhookReplayRequests.id, cursor.i)),
            )!]
          : []),
      ))
      .orderBy(desc(webhookReplayRequests.createdAt), desc(webhookReplayRequests.id))
      .limit(query.limit + 1);

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page.at(-1);
    return {
      items: page.map((row) => serialize(row.replay, row.eventType)),
      ...(hasMore && last ? { nextCursor: encodeReplayCursor(last.replay) } : {}),
      hasMore,
    };
  }

  /**
   * Resolve which event to replay from either an event id or a historical delivery id.
   *
   * A delivery belonging to an earlier replay execution resolves back to the ORIGINAL
   * event, so replaying from any attempt in an event's history always targets the root.
   */
  private async resolveTargetTx(
    tx: any,
    orgId: string,
    input: { outboxEventId?: string; sourceDeliveryId?: string },
  ): Promise<{ event: typeof outboxEvents.$inferSelect; sourceDeliveryId?: string }> {
    if (input.sourceDeliveryId) {
      const [delivery] = await tx.select().from(webhookDeliveries).where(and(
        eq(webhookDeliveries.orgId, orgId),
        eq(webhookDeliveries.id, input.sourceDeliveryId),
      )).limit(1);
      if (!delivery) throw Errors.notFound("webhook_delivery");

      const [executed] = await tx.select().from(outboxEvents)
        .where(eq(outboxEvents.id, delivery.outboxEventId)).limit(1).for("share");
      if (!executed) throw Errors.notFound("outbox_event");

      const rootId = executed.replayOfEventId ?? executed.id;
      const [root] = await tx.select().from(outboxEvents)
        .where(and(eq(outboxEvents.orgId, orgId), eq(outboxEvents.id, rootId))).limit(1).for("share");
      if (!root) throw Errors.notFound("outbox_event");

      if (input.outboxEventId && input.outboxEventId !== root.id) {
        throw Errors.validation({ outboxEventId: "The supplied delivery does not belong to this event." });
      }
      return { event: root, sourceDeliveryId: delivery.id };
    }

    if (!input.outboxEventId) {
      throw Errors.validation({ outboxEventId: "Provide outboxEventId or sourceDeliveryId." });
    }
    const [event] = await tx.select().from(outboxEvents).where(and(
      eq(outboxEvents.orgId, orgId),
      eq(outboxEvents.id, input.outboxEventId),
    )).limit(1).for("share");
    if (!event) throw Errors.notFound("outbox_event");
    if (event.replayOfEventId) {
      // Normalize so replay history stays a flat tree under the original event.
      throw Errors.validation({ outboxEventId: "Replay the original event, not a replay execution." });
    }
    return { event };
  }

  private async findIdempotentReplay(orgId: string, key: string, hash: string): Promise<WebhookReplayView | undefined> {
    const [reservation] = await this.database.db.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.orgId, orgId),
      eq(idempotencyKeys.route, REPLAY_ROUTE),
      eq(idempotencyKeys.key, key),
      sql`${idempotencyKeys.expiresAt} > clock_timestamp()`,
    )).limit(1);
    if (!reservation) return undefined;
    if (reservation.requestHash !== hash) {
      throw Errors.conflict("IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different request.", {
        route: REPLAY_ROUTE,
      });
    }
    if (!reservation.resourceId) return undefined;

    const [row] = await this.database.db
      .select({ replay: webhookReplayRequests, eventType: outboxEvents.eventType })
      .from(webhookReplayRequests)
      .innerJoin(outboxEvents, eq(outboxEvents.id, webhookReplayRequests.outboxEventId))
      .where(and(
        eq(webhookReplayRequests.orgId, orgId),
        eq(webhookReplayRequests.id, reservation.resourceId),
      ))
      .limit(1);
    return row ? serialize(row.replay, row.eventType) : undefined;
  }
}

type ReplayCursor = { c: string; i: string };

function encodeReplayCursor(row: ReplayRow): string {
  return Buffer.from(
    JSON.stringify({ c: row.createdAt.toISOString(), i: row.id } satisfies ReplayCursor),
    "utf8",
  ).toString("base64url");
}

function decodeReplayCursor(raw: string): ReplayCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new ApiError(400, "INVALID_CURSOR", "The pagination cursor is invalid.");
  }
  if (
    !parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || typeof (parsed as any).c !== "string" || Number.isNaN(Date.parse((parsed as any).c))
    || typeof (parsed as any).i !== "string" || (parsed as any).i.length === 0
  ) {
    throw new ApiError(400, "INVALID_CURSOR", "The pagination cursor is invalid.");
  }
  return parsed as ReplayCursor;
}
