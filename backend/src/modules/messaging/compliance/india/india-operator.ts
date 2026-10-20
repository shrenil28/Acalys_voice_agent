import { and, eq } from "drizzle-orm";
import type { Database } from "../../../../common/db/database.js";
import {
  auditEvents, indiaContentTemplates, indiaHeaders, indiaMessagingRoutes, indiaTemplateAllowedResources,
} from "../../../../common/db/schema.js";
import { newId } from "../../../../common/security/ids.js";

/**
 * What only an Acalys operator records for India (SMS phase 4A), having checked the DLT platform's
 * or the provider's own record: a route verified ready, a whitelisted resource verified, a Header's
 * or Template's activity on the DLT platform. Each change names the operator and is audited; none
 * is `provider_api` -- that is the provider phase's to report.
 */

export const ROUTE_STATUSES = ["draft", "action_required", "pending", "ready", "blocked"] as const;
export const RESOURCE_VERIFICATIONS = ["declared", "manual_verified", "revoked"] as const;
export const HEADER_ACTIVITY = ["active", "temporarily_deactivated", "suspended", "blacklisted"] as const;
export const TEMPLATE_ACTIVITY = ["active", "temporarily_deactivated", "reactivation_pending", "suspended", "blacklisted"] as const;

async function audit(tx: Parameters<Parameters<Database["db"]["transaction"]>[0]>[0], orgId: string, operator: string, action: string, resourceId: string, metadata: Record<string, unknown>) {
  await tx.insert(auditEvents).values({
    id: newId("audit"), orgId, actorType: "system", actorId: null, action, resourceType: "messaging_india", resourceId, requestId: null,
    metadata: { ...metadata, operator },
  });
}

/** A route's status. `ready` needs a chain (the database refuses otherwise) and stamps the verification. */
export async function setRouteStatus(database: Database, orgId: string, id: string, status: (typeof ROUTE_STATUSES)[number], operator: string) {
  return database.db.transaction(async (tx) => {
    const [row] = await tx.update(indiaMessagingRoutes).set({
      status, statusSource: status === "ready" ? "manual_verified" : "customer", verifiedAt: status === "ready" ? new Date() : null, updatedAt: new Date(),
    }).where(and(eq(indiaMessagingRoutes.orgId, orgId), eq(indiaMessagingRoutes.id, id))).returning();
    if (!row) throw new Error("No such route in this organization.");
    await audit(tx, orgId, operator, "messaging_india.route_status_set", id, { status });
    return row;
  });
}

export async function setResourceVerification(database: Database, orgId: string, id: string, verification: (typeof RESOURCE_VERIFICATIONS)[number], operator: string) {
  return database.db.transaction(async (tx) => {
    const [row] = await tx.update(indiaTemplateAllowedResources).set({ verification, updatedAt: new Date() })
      .where(and(eq(indiaTemplateAllowedResources.orgId, orgId), eq(indiaTemplateAllowedResources.id, id))).returning();
    if (!row) throw new Error("No such resource in this organization.");
    await audit(tx, orgId, operator, "messaging_india.resource_verification_set", id, { kind: row.kind, verification });
    return row;
  });
}

export async function setHeaderActivity(database: Database, orgId: string, id: string, state: (typeof HEADER_ACTIVITY)[number], operator: string) {
  return database.db.transaction(async (tx) => {
    const [row] = await tx.update(indiaHeaders).set({ activityState: state, activityCheckedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(indiaHeaders.orgId, orgId), eq(indiaHeaders.id, id))).returning();
    if (!row) throw new Error("No such Header in this organization.");
    await audit(tx, orgId, operator, "messaging_india.header_activity_set", id, { state });
    return row;
  });
}

export async function setTemplateActivity(database: Database, orgId: string, id: string, state: (typeof TEMPLATE_ACTIVITY)[number], operator: string) {
  return database.db.transaction(async (tx) => {
    const [row] = await tx.update(indiaContentTemplates).set({ activityState: state, activityCheckedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(indiaContentTemplates.orgId, orgId), eq(indiaContentTemplates.id, id))).returning({ id: indiaContentTemplates.id });
    if (!row) throw new Error("No such Content Template in this organization.");
    await audit(tx, orgId, operator, "messaging_india.template_activity_set", id, { state });
    return row;
  });
}
