import { outboxEvents } from "../db/schema.js";
import { newId } from "../security/ids.js";
import {
  type AssistantScopedEventType,
  type OrganizationScopedEventType,
  type PlatformEventType,
  platformEvent,
} from "./event-catalog.js";

/**
 * The single writer for `outbox_events`.
 *
 * Routing every emission through here is what makes {@link PlatformEventType} a real
 * compile-time gate: an unregistered event type cannot be emitted because it cannot be
 * typed. A direct `tx.insert(outboxEvents)` elsewhere would silently reopen that hole, so
 * a unit test asserts this module is the only file that performs one.
 *
 * `aggregateType` is resolved from the catalog rather than passed in, so two call sites
 * can no longer disagree about the aggregate for the same event type.
 */
type PlatformEventBase = {
  readonly orgId: string;
  readonly aggregateId: string;
  /**
   * Identifiers, enums and safe codes only. This payload is durable, is replayed, and for
   * customer-visible events leaves the platform over a webhook -- never put secret
   * material, lease tokens or raw provider error text in it.
   */
  readonly payload: Record<string, unknown>;
  /** Defaults to the column default. Pass the transaction's authority time when one is in scope. */
  readonly createdAt?: Date;
};

/**
 * Emission input, discriminated on the event's routing scope.
 *
 * An Assistant-scoped event CANNOT be emitted without authoritative Assistant routing
 * context -- it is a type error, not a runtime check. That is what keeps webhook routing
 * from ever being derived by parsing an event payload: the routing identity is supplied by
 * the emitting domain code, stored in its own column, and validated same-organization by
 * the database.
 *
 * Organization-scoped events may not supply one at all, so an unrelated Assistant can never
 * be attached to an event that has no legitimate Assistant context.
 */
export type PlatformEventInput =
  | (PlatformEventBase & {
      readonly type: AssistantScopedEventType;
      readonly routingAssistantId: string;
    })
  | (PlatformEventBase & {
      readonly type: OrganizationScopedEventType;
      readonly routingAssistantId?: never;
    });

function toRow(input: PlatformEventInput) {
  return {
    id: newId("event"),
    orgId: input.orgId,
    eventType: input.type as PlatformEventType,
    aggregateType: platformEvent(input.type as PlatformEventType).aggregateType,
    aggregateId: input.aggregateId,
    payload: input.payload,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    ...("routingAssistantId" in input && input.routingAssistantId
      ? { routingAssistantId: input.routingAssistantId }
      : {}),
  };
}

/** Emit one platform event inside the caller's transaction. */
export async function emitPlatformEvent(tx: any, input: PlatformEventInput): Promise<void> {
  await tx.insert(outboxEvents).values(toRow(input));
}

/**
 * Emit several platform events in one statement. A no-op on an empty list, because
 * Drizzle rejects a values() call with no rows.
 */
export async function emitPlatformEvents(tx: any, inputs: readonly PlatformEventInput[]): Promise<void> {
  if (inputs.length === 0) return;
  await tx.insert(outboxEvents).values(inputs.map(toRow));
}
