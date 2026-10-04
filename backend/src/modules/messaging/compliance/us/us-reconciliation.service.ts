import { Injectable, Logger } from "@nestjs/common";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { Database } from "../../../../common/db/database.js";
import {
  messagingEndpointRegistrations, messagingRegistrationOperations, messagingRegistrations, phoneNumbers, usA2pBrands, usA2pCampaigns,
  usMessagingBusinessProfiles, usTollFreeVerifications,
} from "../../../../common/db/schema.js";
import { ApiError } from "../../../../common/errors/api-error.js";
import { endpointById } from "../../messaging-endpoints.js";
import { MessagingRegistrationService } from "../messaging-registration.service.js";
import type { RegistrationStatus } from "../registration-domain.js";
import { serviceName, UsMessagingOnboardingService } from "./us-onboarding.service.js";
import { resolveUnknownOperationTx, type OperationRow } from "./us-registration-operations.js";

type Registration = typeof messagingRegistrations.$inferSelect;

/** A provider record that no longer exists has ended. */
const GONE = { status: "cancelled" as RegistrationStatus, providerStatus: "not_found", errorCodes: [] as string[] };

/**
 * Keeps local registration state in step with the provider (SMS phase 3A), so the send path reads
 * only durable local rows and never asks the provider.
 *
 * Driven by the telephony worker's existing tick (no new scheduler): records due by
 * `next_reconcile_at` -- often while in review, twice a day once approved, so a suspension or a
 * sender removed from its campaign is found -- and operations whose outcome was lost. Claimed with
 * `FOR UPDATE SKIP LOCKED`, so several workers never reconcile one record twice. Until a record is
 * reconciled, it stays as it was: a campaign the provider approved minutes ago is still pending
 * here, and nothing is sent on the strength of an approval Acalys has not read.
 */
@Injectable()
export class UsMessagingReconciliationService {
  private readonly logger = new Logger("UsMessagingReconciliation");

  constructor(
    private readonly database: Database,
    private readonly onboarding: UsMessagingOnboardingService,
    private readonly registrations: MessagingRegistrationService,
  ) {}

  /** One sweep: due records, then lost operations. Returns counts; never throws for one bad record. */
  async sweep(limit = 25): Promise<{ registrations: number; operations: number; failed: number }> {
    const counts = { registrations: 0, operations: 0, failed: 0 };
    const due = await this.database.db.transaction(async (tx) => {
      const rows = await tx.select().from(messagingRegistrations).where(and(
        lt(messagingRegistrations.nextReconcileAt, sql`clock_timestamp()`),
        inArray(messagingRegistrations.registrationType, ["us_business_profile", "us_a2p_brand", "us_a2p_campaign", "us_toll_free"]),
      )).orderBy(messagingRegistrations.nextReconcileAt).limit(limit).for("update", { skipLocked: true });
      // Claimed: pushed out first, so a crash mid-sweep retries in ten minutes, not in a tight loop.
      if (rows.length > 0) {
        await tx.update(messagingRegistrations).set({ nextReconcileAt: sql`clock_timestamp() + interval '10 minutes'` as unknown as Date })
          .where(inArray(messagingRegistrations.id, rows.map((row) => row.id)));
      }
      return rows;
    });
    for (const registration of due) {
      try {
        await this.reconcile(registration);
        counts.registrations += 1;
      } catch (error) {
        counts.failed += 1;
        this.logger.warn({ event: "us_registration_reconcile_failed", registrationId: registration.id, code: error instanceof ApiError ? error.code : "error" });
      }
    }
    const lost = await this.database.db.select().from(messagingRegistrationOperations).where(or(
      and(eq(messagingRegistrationOperations.state, "outcome_unknown"), lt(messagingRegistrationOperations.startedAt, sql`clock_timestamp() - interval '1 minute'`)),
      // A `started` this old was abandoned by a crash between commit and answer.
      and(eq(messagingRegistrationOperations.state, "started"), lt(messagingRegistrationOperations.startedAt, sql`clock_timestamp() - interval '5 minutes'`)),
    )).limit(limit);
    for (const operation of lost) {
      try {
        await this.resolveOperation(operation);
        counts.operations += 1;
      } catch (error) {
        counts.failed += 1;
        this.logger.warn({ event: "us_registration_operation_resolve_failed", operationId: operation.id, code: error instanceof ApiError ? error.code : "error" });
      }
    }
    return counts;
  }

  /** On a customer's request: refresh one record now, at most once a minute. */
  async reconcileNow(orgId: string, registrationId: string): Promise<void> {
    const [registration] = await this.database.db.select().from(messagingRegistrations)
      .where(and(eq(messagingRegistrations.orgId, orgId), eq(messagingRegistrations.id, registrationId))).limit(1);
    if (!registration) throw new ApiError(404, "SMS_REGISTRATION_NOT_FOUND", "No such messaging registration in this organization.");
    if (registration.lastReconciledAt && registration.lastReconciledAt.getTime() > Date.now() - 60_000) return;
    await this.reconcile(registration);
    const [operation] = await this.database.db.select().from(messagingRegistrationOperations).where(and(
      eq(messagingRegistrationOperations.registrationId, registration.id),
      inArray(messagingRegistrationOperations.state, ["outcome_unknown", "started"]),
      lt(messagingRegistrationOperations.startedAt, sql`clock_timestamp() - interval '1 minute'`),
    )).limit(1);
    if (operation) await this.resolveOperation(operation);
  }

  private async reconcile(registration: Registration): Promise<void> {
    const orgId = registration.orgId;
    if (!registration.telephonyProviderAccountId) return;
    const context = await this.onboarding.accountContext(orgId, registration.telephonyProviderAccountId);
    const { provider, credentials } = context;
    switch (registration.registrationType) {
      case "us_business_profile": {
        const [profile] = await this.database.db.select().from(usMessagingBusinessProfiles)
          .where(and(eq(usMessagingBusinessProfiles.orgId, orgId), eq(usMessagingBusinessProfiles.registrationId, registration.id))).limit(1);
        if (!profile) return;
        const observed = await provider.getBusinessProfile(credentials, profile.customerProfileSid);
        await this.database.db.transaction((tx) => this.registrations.applyProviderStatusTx(tx, registration.id, orgId, observed ?? GONE));
        return;
      }
      case "us_a2p_brand": {
        const [brand] = await this.database.db.select().from(usA2pBrands)
          .where(and(eq(usA2pBrands.orgId, orgId), eq(usA2pBrands.registrationId, registration.id))).limit(1);
        if (!brand) return;
        const observed = await provider.getBrand(credentials, brand.brandRegistrationSid);
        await this.database.db.transaction(async (tx) => {
          await this.registrations.applyProviderStatusTx(tx, registration.id, orgId, observed ?? GONE);
          if (observed) {
            await tx.update(usA2pBrands).set({
              identityStatus: observed.identityStatus, tcrBrandId: observed.tcrBrandId, brandScore: observed.brandScore,
              trustProductSid: observed.trustProductSid, updatedAt: new Date(),
            }).where(eq(usA2pBrands.id, brand.id));
          }
        });
        return;
      }
      case "us_a2p_campaign": {
        const [campaign] = await this.database.db.select().from(usA2pCampaigns)
          .where(and(eq(usA2pCampaigns.orgId, orgId), eq(usA2pCampaigns.registrationId, registration.id))).limit(1);
        if (!campaign?.campaignSid || !campaign.messagingServiceSid) return;
        const observed = await provider.getCampaign(credentials, campaign.messagingServiceSid, campaign.campaignSid);
        const service = await provider.getMessagingService(credentials, campaign.messagingServiceSid);
        const pooled = service ? await provider.listServiceSenders(credentials, campaign.messagingServiceSid) : [];
        const links = await this.database.db.select().from(messagingEndpointRegistrations).where(and(
          eq(messagingEndpointRegistrations.orgId, orgId), eq(messagingEndpointRegistrations.registrationId, registration.id),
        ));
        // Each confirmed sender must still be in the service and still answer at Acalys' inbound route.
        const inbound = new Map<string, boolean>();
        for (const link of links) {
          if (!link.assignmentResourceId || !pooled.includes(link.assignmentResourceId)) continue;
          const endpoint = await endpointById(this.database.db, orgId, link.endpointId);
          if (!endpoint?.phoneNumberId) continue;
          const [number] = await this.database.db.select({ owned: phoneNumbers.carrierOwnedSmsUrl }).from(phoneNumbers)
            .where(and(eq(phoneNumbers.orgId, orgId), eq(phoneNumbers.id, endpoint.phoneNumberId))).limit(1);
          if (!number?.owned) continue;
          const sender = await provider.findSender(credentials, endpoint.address);
          inbound.set(link.endpointId, sender !== null && sender.smsApplicationId === null && sender.smsUrl === number.owned);
        }
        await this.database.db.transaction(async (tx) => {
          await this.registrations.applyProviderStatusTx(tx, registration.id, orgId, observed ? { ...observed, externalId: observed.sid } : GONE);
          await tx.update(usA2pCampaigns).set({
            serviceUsesSenderWebhook: service?.useInboundWebhookOnNumber ?? null, tcrCampaignId: observed?.tcrCampaignId ?? campaign.tcrCampaignId,
            updatedAt: new Date(),
          }).where(eq(usA2pCampaigns.id, campaign.id));
          for (const link of links) {
            const present = link.assignmentResourceId !== null && pooled.includes(link.assignmentResourceId);
            let status = link.assignmentStatus;
            let failure: string | null = link.assignmentFailureCode;
            if (present && (!service?.useInboundWebhookOnNumber || inbound.get(link.endpointId) === false)) {
              status = "failed"; failure = "inbound_route_changed";
            } else if (present) {
              status = "confirmed"; failure = null;
            } else if (link.assignmentStatus === "confirmed") {
              // Taken out of the service on the provider: no longer registered for this campaign.
              status = "removed"; failure = "sender_left_service";
            }
            await this.onboarding.setAssignmentTx(tx, link.endpointId, registration.id, status as "confirmed" | "failed" | "removed" | "pending", failure);
          }
        });
        return;
      }
      case "us_toll_free": {
        const [verification] = await this.database.db.select().from(usTollFreeVerifications)
          .where(and(eq(usTollFreeVerifications.orgId, orgId), eq(usTollFreeVerifications.registrationId, registration.id))).limit(1);
        if (!verification?.verificationSid) return;
        const observed = await provider.getTollFreeVerification(credentials, verification.verificationSid);
        await this.database.db.transaction(async (tx) => {
          await this.registrations.applyProviderStatusTx(tx, registration.id, orgId, observed
            ? { status: observed.status, providerStatus: observed.providerStatus, errorCodes: observed.rejectionCodes }
            : GONE);
          if (observed) {
            await tx.update(usTollFreeVerifications).set({ editAllowed: observed.editAllowed, editExpiration: observed.editExpiration, updatedAt: new Date() })
              .where(eq(usTollFreeVerifications.id, verification.id));
          }
        });
        return;
      }
    }
  }

  /**
   * An operation whose answer was lost: what does the provider show? The resource is there
   * (adopted, `succeeded`), or it provably is not (`verified_absent`, and the action may be tried
   * again). Never re-sent from here.
   */
  async resolveOperation(operation: OperationRow): Promise<void> {
    const orgId = operation.orgId;
    const context = await this.onboarding.accountContext(orgId, operation.telephonyProviderAccountId);
    const { provider, credentials } = context;
    const [campaign] = await this.database.db.select().from(usA2pCampaigns)
      .where(and(eq(usA2pCampaigns.orgId, orgId), eq(usA2pCampaigns.registrationId, operation.registrationId))).limit(1);
    const [verification] = await this.database.db.select().from(usTollFreeVerifications)
      .where(and(eq(usTollFreeVerifications.orgId, orgId), eq(usTollFreeVerifications.registrationId, operation.registrationId))).limit(1);
    switch (operation.operation) {
      case "create_messaging_service": {
        const services = await provider.listMessagingServices(credentials);
        const found = services.find((service) => service.friendlyName === serviceName(operation.registrationId)) ?? null;
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, found ? { resourceId: found.sid } : null);
          if (settled && found && campaign && !campaign.messagingServiceSid) {
            await tx.update(usA2pCampaigns).set({ messagingServiceSid: found.sid, serviceUsesSenderWebhook: found.useInboundWebhookOnNumber, updatedAt: new Date() })
              .where(eq(usA2pCampaigns.id, campaign.id));
          }
        });
        return;
      }
      case "create_campaign": {
        const found = campaign?.messagingServiceSid ? (await provider.listCampaigns(credentials, campaign.messagingServiceSid))[0] ?? null : null;
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, found ? { resourceId: found.sid } : null);
          if (settled && found && campaign) await this.onboarding.recordSubmittedCampaignTx(tx, orgId, campaign, found, context);
        });
        return;
      }
      case "attach_sender":
      case "detach_sender": {
        const [link] = operation.endpointId ? await this.database.db.select().from(messagingEndpointRegistrations).where(and(
          eq(messagingEndpointRegistrations.endpointId, operation.endpointId), eq(messagingEndpointRegistrations.registrationId, operation.registrationId),
        )).limit(1) : [];
        const pooled = campaign?.messagingServiceSid ? await provider.listServiceSenders(credentials, campaign.messagingServiceSid) : [];
        const present = !!link?.assignmentResourceId && pooled.includes(link.assignmentResourceId);
        const happened = operation.operation === "attach_sender" ? present : !present;
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, happened ? { resourceId: link?.assignmentResourceId ?? "unknown" } : null);
          if (!settled || !link) return;
          if (operation.operation === "attach_sender") {
            await this.onboarding.setAssignmentTx(tx, link.endpointId, link.registrationId, present ? "confirmed" : "failed", present ? null : "attach_not_confirmed");
          } else if (!present) {
            await tx.delete(messagingEndpointRegistrations).where(and(
              eq(messagingEndpointRegistrations.endpointId, link.endpointId), eq(messagingEndpointRegistrations.registrationId, link.registrationId),
            ));
          }
        });
        return;
      }
      case "create_toll_free_verification": {
        const found = verification?.senderResourceId || verification
          ? (await provider.listTollFreeVerifications(credentials, verification?.senderResourceId ? { senderResourceId: verification.senderResourceId } : {}))
            .find((candidate) => candidate.externalReferenceId === verification!.id) ?? null
          : null;
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, found ? { resourceId: found.sid } : null);
          if (settled && found && verification) await this.onboarding.recordSubmittedTollFreeTx(tx, orgId, verification, found, context);
        });
        return;
      }
      case "update_toll_free_verification": {
        const found = verification?.verificationSid ? await provider.getTollFreeVerification(credentials, verification.verificationSid) : null;
        // Resubmitted if it is no longer sitting rejected.
        const happened = found !== null && found.status !== "rejected";
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, happened ? { resourceId: found!.sid } : null);
          if (settled && happened && verification) await this.onboarding.recordSubmittedTollFreeTx(tx, orgId, verification, found!, context);
        });
        return;
      }
    }
  }
}
