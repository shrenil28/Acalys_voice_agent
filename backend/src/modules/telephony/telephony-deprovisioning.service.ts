import { Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { phoneNumberTelephonyOperationKey, lockTextKeys } from "../../common/db/advisory-lock.js";
import { Database } from "../../common/db/database.js";
import { auditEvents, phoneNumbers } from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { newId } from "../../common/security/ids.js";
import { CarrierNumberProvisioningService } from "./carrier-number-provisioning.service.js";
import { LiveKitSipBindingService } from "./livekit-sip-binding.service.js";

export type NumberDeprovisionOutcome =
  | { readonly kind: "complete"; readonly phoneNumberId: string; readonly sip: "released" | "retained" | "absent" }
  | { readonly kind: "retry"; readonly phoneNumberId: string; readonly code: string }
  | { readonly kind: "blocked"; readonly phoneNumberId: string; readonly code: string };

/**
 * A teardown outcome code in the closed shape migration 0139 accepts. Outcome codes are Acalys'
 * own; some carry a detail after a colon (`carrier_release_not_applied:connection_id`), which is
 * kept by folding it into the code rather than dropped.
 */
export function releaseFailureCode(code: string): string {
  const folded = code.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 64);
  return /^[a-z0-9_]{1,64}$/.test(folded) ? folded : "release_failed";
}

/** Provider teardown authority for a deleted phone-number registration. */
@Injectable()
export class TelephonyDeprovisioningService {
  constructor(
    private readonly database: Database,
    private readonly carriers: CarrierNumberProvisioningService,
    private readonly bindings: LiveKitSipBindingService,
  ) {}

  async deprovisionNumber(orgId: string, phoneNumberId: string): Promise<NumberDeprovisionOutcome> {
    // Held across provider calls intentionally. Provision and teardown are rare control-plane
    // work, and serializing them is what prevents a late provisioning write from restoring the
    // webhook after teardown has already erased the only credential capable of removing it.
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [phoneNumberTelephonyOperationKey(orgId, phoneNumberId)]);
      const [row] = await tx.select().from(phoneNumbers).where(and(
        eq(phoneNumbers.orgId, orgId),
        eq(phoneNumbers.id, phoneNumberId),
      )).limit(1);
      if (!row || row.deprovisionedAt) {
        return { kind: "complete" as const, phoneNumberId, sip: "absent" as const };
      }
      if (!row.deletedAt || !row.deletionRequestedAt) {
        return { kind: "blocked" as const, phoneNumberId, code: "deletion_not_pending" };
      }

      /**
       * Record why this attempt did not finish, on the number itself, before answering the job.
       * The job's dead letter is invisible to the customer; this is what turns a number that
       * silently vanished while its carrier still points here into `releasing` or
       * `release_blocked` with a reason the dashboard can explain.
       */
      const unfinished = async <T extends "retry" | "blocked">(kind: T, code: string) => {
        await tx.update(phoneNumbers).set({
          releaseFailureCode: releaseFailureCode(code),
          releaseFailureRetryable: kind === "retry",
        }).where(and(
          eq(phoneNumbers.orgId, orgId),
          eq(phoneNumbers.id, phoneNumberId),
          sql`${phoneNumbers.deprovisionedAt} IS NULL`,
        ));
        return { kind, phoneNumberId, code };
      };

      const carrier = await this.carriers.release(orgId, phoneNumberId);
      if (carrier.kind === "unavailable") return unfinished("retry", "carrier_release_unavailable");
      if (carrier.kind === "blocked") return unfinished("blocked", carrier.code);

      let sip: "released" | "retained" | "absent" = "absent";
      if (row.telephonySipBindingId) {
        const binding = await this.bindings.releaseIfUnused(row.telephonySipBindingId);
        if (binding.kind === "failed") return unfinished("retry", binding.code);
        sip = binding.kind === "released"
          ? "released"
          : binding.kind === "retained" ? "retained" : "absent";
      }

      const completed = await tx.update(phoneNumbers).set({
        providerSecretCiphertext: null,
        providerSecretIv: null,
        providerSecretTag: null,
        providerSecretKeyVersion: null,
        carrierProvisioningStatus: "not_provisioned",
        carrierDesiredRevision: null,
        carrierObservedRevision: null,
        carrierFailureCode: null,
        carrierReconciledAt: sql`clock_timestamp()`,
        releaseFailureCode: null,
        releaseFailureRetryable: null,
        deprovisionedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      }).where(and(
        eq(phoneNumbers.orgId, orgId),
        eq(phoneNumbers.id, phoneNumberId),
        sql`${phoneNumbers.deprovisionedAt} IS NULL`,
      )).returning({ id: phoneNumbers.id });

      if (completed.length > 0) {
        await tx.insert(auditEvents).values({
          id: newId("audit"),
          orgId,
          actorType: "system",
          actorId: null,
          action: "phone_number.deprovisioned",
          resourceType: "phone_number",
          resourceId: phoneNumberId,
          metadata: { carrier: carrier.kind, sip },
        });
        await emitPlatformEvent(tx, {
          orgId,
          type: "phone_number.deprovisioned",
          aggregateId: phoneNumberId,
          payload: { id: phoneNumberId, carrier: carrier.kind, sip },
        });
      }
      return { kind: "complete" as const, phoneNumberId, sip };
    });
  }
}
