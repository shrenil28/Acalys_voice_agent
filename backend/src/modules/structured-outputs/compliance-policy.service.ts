import { Injectable } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { auditEvents, organizations } from "../../common/db/schema.js";
import { Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";

/**
 * Whether an organization's extracted results may be stored, and who decides.
 *
 * The reference platform makes HIPAA an organization-wide switch with no per-assistant
 * equivalent, and a structured output's `compliancePlan.forceStoreOnHipaaEnabled` is an
 * override of it. This service owns the switch and the one question the worker asks of it.
 *
 * ## This is a storage decision, not a compliance claim
 *
 * Enabling the mode changes exactly one behaviour: a structured output's extracted value is
 * computed and delivered but not persisted, unless that output opts in. It does not make a
 * deployment compliant with anything, and no message in this file says otherwise.
 */

export const UpdateComplianceModeSchema = z.object({
  mode: z.enum(["off", "hipaa"]),
}).strict();

export type ComplianceModeInput = z.infer<typeof UpdateComplianceModeSchema>;

export type ComplianceSettings = {
  mode: "off" | "hipaa";
  updatedAt: string | null;
  /**
   * What the mode means, in the platform's own words, so a dashboard never has to invent
   * reassuring copy for a security setting.
   */
  description: string;
};

const DESCRIPTIONS: Record<"off" | "hipaa", string> = {
  off: "Structured output results are stored normally and are available in call logs, the API and insights.",
  hipaa:
    "Structured output results are extracted and delivered but NOT stored, unless an individual output sets compliancePlan.forceStoreOnHipaaEnabled. This controls storage behaviour only and is not a compliance certification.",
};

@Injectable()
export class CompliancePolicyService {
  constructor(private readonly database: Database) {}

  async get(orgId: string): Promise<ComplianceSettings> {
    const mode = await this.mode(orgId);
    const [row] = await this.database.db
      .select({ updatedAt: organizations.complianceModeUpdatedAt })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    return { mode, updatedAt: row?.updatedAt?.toISOString() ?? null, description: DESCRIPTIONS[mode] };
  }

  /** The organization's current mode. The single read the storage decision depends on. */
  async mode(orgId: string): Promise<"off" | "hipaa"> {
    const [row] = await this.database.db
      .select({ complianceMode: organizations.complianceMode })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    if (!row) throw Errors.notFound("organization");
    return row.complianceMode;
  }

  /** The same read inside a transaction, for a worker deciding storage as it commits. */
  async modeTx(tx: TransactionLike, orgId: string): Promise<"off" | "hipaa"> {
    return readComplianceModeTx(tx, orgId);
  }

  async update(orgId: string, input: ComplianceModeInput, principal: Principal, requestId?: string): Promise<ComplianceSettings> {
    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const [current] = await tx.select({ complianceMode: organizations.complianceMode })
        .from(organizations).where(eq(organizations.id, orgId)).limit(1).for("update");
      if (!current) throw Errors.notFound("organization");
      if (current.complianceMode === input.mode) return;

      await tx.update(organizations).set({
        complianceMode: input.mode,
        complianceModeUpdatedAt: now,
        complianceModeUpdatedByUserId: principal.userId ?? null,
        updatedAt: now,
      }).where(eq(organizations.id, orgId));

      /**
       * Audited, always.
       *
       * Turning this off makes the platform start storing extracted call content that it was
       * deliberately not storing before. That is exactly the kind of change somebody has to be
       * able to attribute afterwards.
       */
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: principal.authType === "session" ? "user" : "api_key",
        actorId: principal.actorId,
        action: "organization.compliance_mode.updated",
        resourceType: "organization",
        resourceId: orgId,
        requestId,
        metadata: { fromMode: current.complianceMode, toMode: input.mode },
      });
    });
    return this.get(orgId);
  }

  /**
   * Whether one output's result may be persisted.
   *
   * The single decision the whole compliance feature reduces to, in one place so no caller can
   * implement it slightly differently. `forceStoreOnHipaaEnabled` is an opt-in for outputs that
   * the customer states extract nothing sensitive; it is never inferred.
   */
  static mayPersistResult(
    mode: "off" | "hipaa",
    compliancePlan: { forceStoreOnHipaaEnabled?: boolean } | null | undefined,
  ): boolean {
    if (mode === "off") return true;
    return compliancePlan?.forceStoreOnHipaaEnabled === true;
  }
}

type TransactionLike = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];

/**
 * An organization's compliance mode, read inside the caller's transaction.
 *
 * A plain function as well as the service method, so Call admission and Assistant and Squad writes
 * can judge providers in the transaction they already hold without wiring this module into theirs.
 */
export async function readComplianceModeTx(tx: TransactionLike, orgId: string): Promise<"off" | "hipaa"> {
  const [row] = await tx.select({ complianceMode: organizations.complianceMode })
    .from(organizations).where(eq(organizations.id, orgId)).limit(1);
  if (!row) throw Errors.notFound("organization");
  return row.complianceMode as "off" | "hipaa";
}

/** Kept as a named export too, so the worker can decide storage without a DI container. */
export const mayPersistResult = CompliancePolicyService.mayPersistResult;
