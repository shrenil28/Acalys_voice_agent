import { and, eq, isNull } from "drizzle-orm";
import { assistants, organizations } from "../../common/db/schema.js";
import { isAssistantScopedEvent } from "../../common/events/event-catalog.js";

/**
 * Resolves which configured destination a platform event should be delivered to.
 *
 * This is the single owner of destination policy. The publisher and replay both call it, so
 * routing can never drift between "normal delivery" and "re-delivery" -- which is exactly
 * what makes "configure an override, then replay" behave the way an operator expects.
 *
 * Layer order active in this phase:
 *
 *   Assistant override  ->  organization default
 *
 * A Phone Number layer slots between them in 2C.3B by adding one branch here and nothing
 * else. Tool-level routing and the Vapi runtime serverMessages precedence stack are a
 * separate contract and deliberately not modelled here.
 *
 * Routing is decided from the event's authoritative `routingAssistantId` column, never by
 * reading an id out of the event payload -- a payload is data supplied by the emitting
 * domain, whereas the routing column is written by the typed central emitter and is
 * validated same-organization by the database.
 */

export type WebhookDestinationSource = "assistant" | "organization";

export type WebhookDestinationResolution =
  | {
      readonly kind: "resolved";
      readonly url: string;
      readonly source: WebhookDestinationSource;
      /** The Assistant or Organization whose configuration supplied the URL. */
      readonly sourceResourceId: string;
    }
  | { readonly kind: "no_destination" };

export type WebhookRoutingContext = {
  readonly orgId: string;
  readonly eventType: string;
  /** Authoritative Assistant identity from the event row; null for organization-scoped events. */
  readonly routingAssistantId: string | null;
};

/**
 * The organization/assistant configuration a resolution is computed from.
 *
 * Passed in rather than fetched per event so the publisher can read routing configuration
 * once per batch instead of once per event, keeping the delivery hot path free of an
 * avoidable query per row.
 */
export type RoutingConfiguration = {
  readonly organizationUrl: string;
  /** Present only when the Assistant still exists, is not deleted, and set an override. */
  readonly assistantOverrides: ReadonlyMap<string, string>;
};

export function resolveWebhookDestination(
  context: WebhookRoutingContext,
  configuration: RoutingConfiguration,
): WebhookDestinationResolution {
  // Only an event the catalog declares Assistant-scoped may consult an Assistant override.
  // An unrecognized type is not Assistant-scoped, so it falls back rather than guessing.
  if (context.routingAssistantId && isAssistantScopedEvent(context.eventType)) {
    const override = configuration.assistantOverrides.get(context.routingAssistantId);
    if (override) {
      return {
        kind: "resolved",
        url: override,
        source: "assistant",
        sourceResourceId: context.routingAssistantId,
      };
    }
  }

  if (configuration.organizationUrl) {
    return {
      kind: "resolved",
      url: configuration.organizationUrl,
      source: "organization",
      sourceResourceId: context.orgId,
    };
  }

  return { kind: "no_destination" };
}

/**
 * Load the routing configuration for one organization and a set of Assistant identities.
 *
 * Soft-deleted Assistants are excluded, so a deleted Assistant's override stops applying and
 * delivery falls back to the organization default. The event keeps its routing identity
 * either way -- deletion changes where an event goes, never whether its history is valid.
 */
export async function loadRoutingConfiguration(
  db: any,
  orgId: string,
  assistantIds: readonly string[],
): Promise<RoutingConfiguration> {
  const [org] = await db.select({ defaultServerUrl: organizations.defaultServerUrl })
    .from(organizations).where(eq(organizations.id, orgId)).limit(1);

  const unique = [...new Set(assistantIds.filter((id): id is string => Boolean(id)))];
  const overrides = new Map<string, string>();
  if (unique.length > 0) {
    // One indexed query for the whole batch rather than a lookup per event.
    const rows = await db.select({ id: assistants.id, platformWebhookUrl: assistants.platformWebhookUrl })
      .from(assistants)
      .where(and(eq(assistants.orgId, orgId), isNull(assistants.deletedAt)));
    for (const row of rows) {
      if (unique.includes(row.id) && row.platformWebhookUrl) overrides.set(row.id, row.platformWebhookUrl);
    }
  }

  return { organizationUrl: org?.defaultServerUrl ?? "", assistantOverrides: overrides };
}

/** Convenience for the single-event delivery path. */
export async function resolveDestinationForEvent(
  db: any,
  context: WebhookRoutingContext,
): Promise<WebhookDestinationResolution> {
  const configuration = await loadRoutingConfiguration(
    db,
    context.orgId,
    context.routingAssistantId ? [context.routingAssistantId] : [],
  );
  return resolveWebhookDestination(context, configuration);
}
