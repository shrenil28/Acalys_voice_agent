import { Injectable, Logger } from "@nestjs/common";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import { Database } from "../../../../common/db/database.js";
import {
  messagingEndpointRegistrations, messagingRegistrationOperations, messagingRegistrations, usA2pBrands, usA2pCampaigns,
  usMessagingBusinessProfiles, usTollFreeVerifications,
} from "../../../../common/db/schema.js";
import { ApiError } from "../../../../common/errors/api-error.js";
import { endpointById } from "../../messaging-endpoints.js";
import type { ProviderCampaign, ProviderSender, ProviderTollFreeVerification } from "../compliance-provider.js";
import { MessagingRegistrationService } from "../messaging-registration.service.js";
import type { RegistrationStatus } from "../registration-domain.js";
import { assignmentOutcome, campaignRefOfRow, serviceName, UsMessagingOnboardingService } from "./us-onboarding.service.js";
import { resolveUnknownOperationTx, type OperationRow } from "./us-registration-operations.js";

type Registration = typeof messagingRegistrations.$inferSelect;

/** A provider record that no longer exists has ended. */
const GONE = { status: "cancelled" as RegistrationStatus, providerStatus: "not_found", errorCodes: [] as string[] };

/**
 * How far before an operation started a provider's record of it may be dated and still be it: the
 * provider's clock and Acalys' are not the same clock.
 */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Keeps local registration state in step with the provider (SMS phase 3A; any provider in 3B), so
 * the send path reads only durable local rows and never asks the provider.
 *
 * Driven by the telephony worker's existing tick (no new scheduler): records due by
 * `next_reconcile_at` -- often while in review, twice a day once approved, so a suspension or a
 * sender removed from its campaign is found -- and operations whose outcome was lost. Claimed with
 * `FOR UPDATE SKIP LOCKED`, so several workers never reconcile one record twice. Until a record is
 * reconciled, it stays as it was: a campaign the provider approved minutes ago is still pending
 * here, and nothing is sent on the strength of an approval Acalys has not read. Registration
 * webhooks are not consumed: a provider that does not document signing them gives no evidence, and polling the
 * provider's own records is the only evidence a registration changed.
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
        // A brand drafted here and not submitted yet has nothing on the provider to read.
        if (!brand?.brandRegistrationSid) return;
        const observed = await provider.getBrand(credentials, brand.brandRegistrationSid);
        // A sole proprietor waiting for its PIN: what the provider last said of it.
        const otp = brand.brandType === "SOLE_PROPRIETOR" && observed && observed.status !== "approved" && provider.brandOtpStatus
          ? await provider.brandOtpStatus(credentials, brand.brandRegistrationSid) : null;
        await this.database.db.transaction(async (tx) => {
          await this.registrations.applyProviderStatusTx(tx, registration.id, orgId, observed ?? GONE);
          if (observed) {
            await tx.update(usA2pBrands).set({
              identityStatus: observed.identityStatus, tcrBrandId: observed.tcrBrandId, brandScore: observed.brandScore,
              trustProductSid: observed.trustProductSid, ...(otp ? { otpStatus: otp.deliveryStatus.slice(0, 32) } : {}), updatedAt: new Date(),
            }).where(eq(usA2pBrands.id, brand.id));
          }
        });
        return;
      }
      case "us_a2p_campaign": {
        const [campaign] = await this.database.db.select().from(usA2pCampaigns)
          .where(and(eq(usA2pCampaigns.orgId, orgId), eq(usA2pCampaigns.registrationId, registration.id))).limit(1);
        const ref = campaign ? campaignRefOfRow(campaign) : null;
        if (!campaign || !ref) return;
        const observed = await provider.getCampaign(credentials, ref);
        const service = ref.messagingServiceSid && provider.getMessagingService ? await provider.getMessagingService(credentials, ref.messagingServiceSid) : null;
        const links = await this.database.db.select().from(messagingEndpointRegistrations).where(and(
          eq(messagingEndpointRegistrations.orgId, orgId), eq(messagingEndpointRegistrations.registrationId, registration.id),
        ));
        // Each link's sender, as the provider assigns it now -- and whether it still answers at Acalys' inbound route.
        const observedLinks = new Map<string, { status: "pending" | "confirmed" | "failed" | "removed"; failure: string | null }>();
        for (const link of links) {
          if (!link.assignmentResourceId) continue;
          const endpoint = await endpointById(this.database.db, orgId, link.endpointId);
          if (!endpoint) continue;
          const sender: ProviderSender = { resourceId: link.assignmentResourceId, address: endpoint.address, inboundRouteRef: null };
          const state = await provider.senderAssignment(credentials, ref, sender);
          const expected = await this.onboarding.expectedInboundRoute(endpoint);
          let intact = expected.kind === "route";
          if (intact && expected.kind === "route" && expected.ref !== null) {
            const current = await provider.findSender(credentials, endpoint.address);
            intact = current !== null && current.inboundRouteRef === expected.ref;
          }
          if (ref.messagingServiceSid && !service?.useInboundWebhookOnNumber) intact = false;
          if (state.state === "absent" && link.assignmentStatus === "confirmed") {
            // Taken off the campaign on the provider: no longer registered for it.
            observedLinks.set(link.endpointId, { status: "removed", failure: "sender_left_campaign" });
          } else if (state.state === "absent") {
            observedLinks.set(link.endpointId, { status: link.assignmentStatus === "failed" ? "failed" : "pending", failure: link.assignmentFailureCode });
          } else {
            const [status, failure] = assignmentOutcome(state, intact);
            observedLinks.set(link.endpointId, { status, failure });
          }
        }
        await this.database.db.transaction(async (tx) => {
          await this.registrations.applyProviderStatusTx(tx, registration.id, orgId, observed ? { ...observed, externalId: observed.sid } : GONE);
          await tx.update(usA2pCampaigns).set({
            serviceUsesSenderWebhook: service?.useInboundWebhookOnNumber ?? null, tcrCampaignId: observed?.tcrCampaignId ?? campaign.tcrCampaignId,
            updatedAt: new Date(),
          }).where(eq(usA2pCampaigns.id, campaign.id));
          for (const [endpointId, link] of observedLinks) {
            await this.onboarding.setAssignmentTx(tx, endpointId, registration.id, link.status, link.failure);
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
   * again). When the provider's records cannot say which -- two candidates, or no way to tell --
   * the operation stays unknown for a person. Never re-sent from here.
   */
  async resolveOperation(operation: OperationRow): Promise<void> {
    const orgId = operation.orgId;
    const context = await this.onboarding.accountContext(orgId, operation.telephonyProviderAccountId);
    const { provider, credentials } = context;
    const [campaign] = await this.database.db.select().from(usA2pCampaigns)
      .where(and(eq(usA2pCampaigns.orgId, orgId), eq(usA2pCampaigns.registrationId, operation.registrationId))).limit(1);
    const [verification] = await this.database.db.select().from(usTollFreeVerifications)
      .where(and(eq(usTollFreeVerifications.orgId, orgId), eq(usTollFreeVerifications.registrationId, operation.registrationId))).limit(1);
    const [brand] = await this.database.db.select().from(usA2pBrands)
      .where(and(eq(usA2pBrands.orgId, orgId), eq(usA2pBrands.registrationId, operation.registrationId))).limit(1);
    const since = operation.startedAt.getTime() - CLOCK_SKEW_MS;
    switch (operation.operation) {
      case "create_messaging_service": {
        if (!provider.listMessagingServices) return;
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
        if (!campaign) return;
        let found: ProviderCampaign | null;
        if (provider.capabilities.campaignReference === "reference_id") {
          // Acalys' own reference went with the submission: exactly this campaign, or provably none.
          const [brandRow] = await this.database.db.select().from(usA2pBrands).where(and(eq(usA2pBrands.orgId, orgId), eq(usA2pBrands.id, campaign.brandId))).limit(1);
          if (!brandRow?.brandRegistrationSid) return;
          const listed = await provider.listCampaigns(credentials, { brandSid: brandRow.brandRegistrationSid });
          found = listed.find((candidate) => candidate.referenceId === campaign.id) ?? null;
        } else if (campaign.messagingServiceSid) {
          // One campaign per service: whatever the service carries is the one submitted.
          found = (await provider.listCampaigns(credentials, { messagingServiceSid: campaign.messagingServiceSid }))[0] ?? null;
        } else {
          return;
        }
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, found ? { resourceId: found.sid } : null);
          if (settled && found) await this.onboarding.recordSubmittedCampaignTx(tx, orgId, campaign, found, context);
        });
        return;
      }
      case "attach_sender":
      case "detach_sender": {
        const [link] = operation.endpointId ? await this.database.db.select().from(messagingEndpointRegistrations).where(and(
          eq(messagingEndpointRegistrations.endpointId, operation.endpointId), eq(messagingEndpointRegistrations.registrationId, operation.registrationId),
        )).limit(1) : [];
        const ref = campaign ? campaignRefOfRow(campaign) : null;
        const endpoint = operation.endpointId ? await endpointById(this.database.db, orgId, operation.endpointId) : null;
        let state: "assigned" | "pending" | "failed" | "absent" | "elsewhere" = "absent";
        if (link?.assignmentResourceId && ref && endpoint) {
          state = (await provider.senderAssignment(credentials, ref, { resourceId: link.assignmentResourceId, address: endpoint.address, inboundRouteRef: null })).state;
        }
        const present = state === "assigned" || state === "pending";
        const happened = operation.operation === "attach_sender" ? present : state === "absent" || state === "elsewhere";
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, happened ? { resourceId: link?.assignmentResourceId ?? "unknown" } : null);
          if (!settled || !link) return;
          if (operation.operation === "attach_sender") {
            await this.onboarding.setAssignmentTx(tx, link.endpointId, link.registrationId,
              state === "assigned" ? "confirmed" : state === "pending" ? "pending" : "failed", present ? null : "attach_not_confirmed");
          } else if (happened) {
            await tx.delete(messagingEndpointRegistrations).where(and(
              eq(messagingEndpointRegistrations.endpointId, link.endpointId), eq(messagingEndpointRegistrations.registrationId, link.registrationId),
            ));
          }
        });
        return;
      }
      case "create_toll_free_verification": {
        if (!verification) return;
        let found: ProviderTollFreeVerification | null;
        if (provider.capabilities.tollFreeReference === "external_reference_id") {
          // The reference Acalys sent identifies it exactly; nothing else needs to match.
          const listed = await provider.listTollFreeVerifications(credentials, verification.senderResourceId ? { senderResourceId: verification.senderResourceId } : {});
          found = listed.find((candidate) => candidate.externalReferenceId === verification.id) ?? null;
        } else {
          const listed = await provider.listTollFreeVerifications(credentials, { tollfreeNumber: verification.tollfreeNumber });
          // No reference echoed: one created for this number since the attempt began is it; two is a person's call.
          const candidates = listed.filter((candidate) => candidate.createdAt && candidate.createdAt.getTime() >= since
            && candidate.tollfreeNumber === verification.tollfreeNumber);
          if (candidates.length > 1) return;
          found = candidates[0] ?? null;
        }
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, found ? { resourceId: found.sid } : null);
          if (settled && found) await this.onboarding.recordSubmittedTollFreeTx(tx, orgId, verification, found, context);
        });
        return;
      }
      case "update_toll_free_verification": {
        const found = verification?.verificationSid ? await provider.getTollFreeVerification(credentials, verification.verificationSid) : null;
        // Resubmitted if it is no longer sitting where it was sent back.
        const happened = found !== null && found.status !== "rejected" && found.status !== "action_required";
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, happened ? { resourceId: found!.sid } : null);
          if (settled && happened && verification) await this.onboarding.recordSubmittedTollFreeTx(tx, orgId, verification, found!, context);
        });
        return;
      }
      case "create_brand": {
        if (!brand || brand.brandRegistrationSid) {
          await this.database.db.transaction((tx) => resolveUnknownOperationTx(tx, operation.id, brand?.brandRegistrationSid ? { resourceId: brand.brandRegistrationSid } : null));
          return;
        }
        // No reference is taken on a brand: one with this name and entity type, created since the attempt began, is it.
        const recorded = await this.database.db.select({ sid: usA2pBrands.brandRegistrationSid }).from(usA2pBrands)
          .where(and(eq(usA2pBrands.orgId, orgId), eq(usA2pBrands.telephonyProviderAccountId, operation.telephonyProviderAccountId)));
        // A brand this organization already holds is not the lost one.
        const known = new Set(recorded.map((row) => row.sid).filter((sid): sid is string => sid !== null));
        const candidates = (await provider.listBrands(credentials)).filter((candidate) => !known.has(candidate.sid)
          && candidate.displayName === brand.displayName && candidate.entityType === brand.entityType
          && (candidate.createdAt === null || candidate.createdAt === undefined || candidate.createdAt.getTime() >= since));
        if (candidates.length > 1) return;
        const found = candidates[0] ?? null;
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, found ? { resourceId: found.sid } : null);
          if (settled && found) await this.onboarding.recordSubmittedBrandTx(tx, orgId, brand, found, context);
        });
        return;
      }
      case "request_brand_otp":
      case "verify_brand_otp": {
        if (!brand?.brandRegistrationSid || !provider.brandOtpStatus) return;
        const status = await provider.brandOtpStatus(credentials, brand.brandRegistrationSid);
        const happened = operation.operation === "request_brand_otp"
          ? status !== null && status.requestedAt !== null && status.requestedAt.getTime() >= since
          : status?.verified === true;
        await this.database.db.transaction(async (tx) => {
          const settled = await resolveUnknownOperationTx(tx, operation.id, happened ? { resourceId: brand.brandRegistrationSid! } : null);
          if (settled && happened) {
            await tx.update(usA2pBrands).set({
              ...(operation.operation === "request_brand_otp" ? { otpRequestedAt: status!.requestedAt } : {}),
              otpStatus: status!.deliveryStatus.slice(0, 32), updatedAt: new Date(),
            }).where(eq(usA2pBrands.id, brand.id));
          }
        });
        return;
      }
    }
  }
}
