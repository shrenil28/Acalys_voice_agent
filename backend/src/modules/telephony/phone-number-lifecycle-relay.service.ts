import { Injectable } from "@nestjs/common";
import { asc, inArray, isNull, sql } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { auditEvents, phoneNumberLifecycleTransitions } from "../../common/db/schema.js";
import { emitPlatformEvents } from "../../common/events/outbox-emitter.js";
import { newId } from "../../common/security/ids.js";

/**
 * Turns recorded lifecycle transitions into the customer event and the audit row.
 *
 * The transition itself is written by a database trigger (migration 0139), atomically with the
 * change, whichever service made it and whether or not it ran in a transaction. This relay is the
 * second half: it moves each row, once, into the outbox through the one typed event writer, so the
 * catalog stays the compile-time gate on what may be emitted.
 *
 * Each row is claimed with `SKIP LOCKED` and marked relayed in the same transaction as its event,
 * so replicas never double-emit and a crash emits nothing rather than half. Two replicas may relay
 * one number's transitions in different batches, so every event carries the transition's own
 * `sequence` and time: a consumer orders by those, not by arrival.
 */
@Injectable()
export class PhoneNumberLifecycleRelayService {
  constructor(private readonly database: Database) {}

  async relay(limit = 200): Promise<number> {
    return this.database.db.transaction(async (tx) => {
      const rows = await tx.select().from(phoneNumberLifecycleTransitions)
        .where(isNull(phoneNumberLifecycleTransitions.relayedAt))
        .orderBy(asc(phoneNumberLifecycleTransitions.id))
        .limit(limit)
        .for("update", { skipLocked: true });
      if (rows.length === 0) return 0;

      await tx.insert(auditEvents).values(rows.map((row) => ({
        id: newId("audit"),
        orgId: row.orgId,
        actorType: "system",
        actorId: null,
        action: "phone_number.lifecycle_changed",
        resourceType: "phone_number",
        resourceId: row.phoneNumberId,
        metadata: { from: row.fromState, to: row.toState, code: row.code, sequence: row.id },
        createdAt: row.occurredAt,
      })));
      await emitPlatformEvents(tx, rows.map((row) => ({
        orgId: row.orgId,
        type: "phone_number.lifecycle_changed" as const,
        aggregateId: row.phoneNumberId,
        payload: {
          id: row.phoneNumberId,
          from: row.fromState,
          to: row.toState,
          code: row.code,
          sequence: row.id,
          occurredAt: row.occurredAt.toISOString(),
        },
      })));
      await tx.update(phoneNumberLifecycleTransitions)
        .set({ relayedAt: sql`greatest(clock_timestamp(), ${phoneNumberLifecycleTransitions.occurredAt})` })
        .where(inArray(phoneNumberLifecycleTransitions.id, rows.map((row) => row.id)));
      return rows.length;
    });
  }
}
