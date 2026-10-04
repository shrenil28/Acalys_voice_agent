import { Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import { Database } from "../../../common/db/database.js";
import { isPostgresCode, isPostgresConstraint } from "../../../common/db/postgres-error.js";
import {
  auditEvents, messagingEndpointRegistrations, messagingRegistrations, usA2pBrands, usA2pCampaigns, usTollFreeVerifications,
} from "../../../common/db/schema.js";
import { ApiError, Errors } from "../../../common/errors/api-error.js";
import { newId } from "../../../common/security/ids.js";
import { endpointById, endpointCountry } from "../messaging-endpoints.js";
import {
  nextReconcileDelayMs, REGISTRATION_TYPE_JURISDICTION, registrationTransitionRefusal, registrationUsable, STATUS_TIMESTAMP,
  transitionPath, VERIFIED_SOURCES,
  type RegistrationAuthority, type RegistrationSnapshot, type RegistrationSource, type RegistrationStatus, type RegistrationType,
} from "./registration-domain.js";

type Transaction = Parameters<Parameters<Database["db"]["transaction"]>[0]>[0];
type Reader = Pick<Database["db"], "select">;
type Row = typeof messagingRegistrations.$inferSelect;

/** Who is acting, for the audit record. An operator is named; a provider sync is the system. */
export type RegistrationActor =
  | { readonly kind: "principal"; readonly authType: "session" | "apiKey"; readonly actorId: string; readonly requestId: string | null }
  | { readonly kind: "operator"; readonly operator: string }
  | { readonly kind: "provider" };

export function snapshotOf(row: Row): RegistrationSnapshot {
  return {
    id: row.id,
    type: row.registrationType as RegistrationType,
    jurisdiction: row.jurisdiction,
    status: row.status as RegistrationStatus,
    source: row.source as RegistrationSource,
    provider: row.provider,
    expiresAt: row.expiresAt,
    providerAccountId: row.telephonyProviderAccountId,
  };
}

/** Kinds a sender is linked to directly. A brand or business profile reaches a sender through its campaign. */
const NOT_LINKABLE: ReadonlySet<string> = new Set(["us_business_profile", "us_a2p_brand"]);

export function presentRegistration(row: Row, now = new Date()) {
  const snapshot = snapshotOf(row);
  return {
    id: row.id,
    type: snapshot.type,
    jurisdiction: row.jurisdiction,
    label: row.label,
    provider: row.provider,
    providerAccountId: row.telephonyProviderAccountId,
    externalRegistrationId: row.externalRegistrationId,
    status: snapshot.status,
    statusReasonCode: row.statusReasonCode,
    source: snapshot.source,
    /** Whether `status` comes from a source a send may rely on (a provider, or an Acalys operator's check). */
    verified: VERIFIED_SOURCES.includes(snapshot.source),
    /** Whether a send may rely on it now: approved, verified, not lapsed. Never a legal certification. */
    usable: registrationUsable(snapshot, now),
    evidenceReference: row.evidenceReference,
    submittedAt: row.submittedAt?.toISOString() ?? null,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    rejectedAt: row.rejectedAt?.toISOString() ?? null,
    suspendedAt: row.suspendedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type CreateRegistrationInput = {
  readonly type: RegistrationType;
  readonly label: string;
  readonly provider?: string | undefined;
  readonly providerAccountId?: string | undefined;
  readonly externalRegistrationId?: string | undefined;
  readonly evidenceReference?: string | undefined;
};

export type TransitionInput = {
  readonly to: RegistrationStatus;
  readonly reasonCode?: string | undefined;
  readonly externalRegistrationId?: string | undefined;
  readonly expiresAt?: Date | undefined;
};

function auditActor(actor: RegistrationActor) {
  if (actor.kind === "principal") {
    return { actorType: actor.authType === "session" ? "user" : "api_key", actorId: actor.actorId, requestId: actor.requestId };
  }
  // As every operator CLI records it: the system acted, and the operator is named in metadata.
  if (actor.kind === "operator") return { actorType: "system", actorId: null, requestId: null };
  return { actorType: "system", actorId: null, requestId: null };
}

/**
 * Sender registrations (SMS phase 2B): a local record of each, its lifecycle, and which senders
 * rely on it. Submits nothing to anyone.
 *
 * Tenant safety three ways: every read and write is scoped by organization (another
 * organization's record is indistinguishable from none); the endpoint link's foreign keys name
 * one organization on both sides; and the lifecycle trigger fixes a record's organization.
 *
 * A customer records registrations made elsewhere and can say they submitted, reopen or withdraw
 * one. Only an operator (who checked the regulator's own record: `manual_verified`) or a provider
 * integration (`provider_api`, a later phase) can say what a regulator decided.
 */
@Injectable()
export class MessagingRegistrationService {
  constructor(private readonly database: Database) {}

  async create(orgId: string, input: CreateRegistrationInput, actor: Extract<RegistrationActor, { kind: "principal" }>) {
    if (input.providerAccountId && !input.provider) {
      throw new ApiError(422, "VALIDATION_ERROR", "A provider account needs its provider.", { provider: "Required with providerAccountId." });
    }
    return this.database.db.transaction(async (tx) => {
      let row: Row;
      try {
        [row] = await tx.insert(messagingRegistrations).values({
          id: newId("messagingRegistration"),
          orgId,
          registrationType: input.type,
          jurisdiction: REGISTRATION_TYPE_JURISDICTION[input.type],
          label: input.label,
          provider: input.provider ?? null,
          telephonyProviderAccountId: input.providerAccountId ?? null,
          externalRegistrationId: input.externalRegistrationId ?? null,
          status: "draft",
          // The customer's account of a registration made elsewhere: never a verified source.
          source: "external_portal",
          evidenceReference: input.evidenceReference ?? null,
          createdBy: actor.actorId,
        }).returning() as [Row];
      } catch (error) {
        if (isPostgresConstraint(error, "23503", "messaging_registrations_provider_account_fk")) {
          throw new ApiError(404, "TELEPHONY_PROVIDER_ACCOUNT_NOT_FOUND", "No such provider account in this organization.");
        }
        if (isPostgresConstraint(error, "23505", "messaging_registrations_external_id_idx")) {
          throw new ApiError(409, "SMS_REGISTRATION_CONFLICT", "This organization already has a registration of this type with that external id.");
        }
        throw error;
      }
      await this.auditTx(tx, orgId, actor, "messaging_registration.created", row.id, { type: row.registrationType, status: row.status, source: row.source });
      return presentRegistration(row);
    });
  }

  async list(orgId: string, query: { limit: number; after?: string | undefined; type?: RegistrationType | undefined; status?: RegistrationStatus | undefined }) {
    const filters: SQL[] = [eq(messagingRegistrations.orgId, orgId)];
    if (query.after) filters.push(lt(messagingRegistrations.id, query.after));
    if (query.type) filters.push(eq(messagingRegistrations.registrationType, query.type));
    if (query.status) filters.push(eq(messagingRegistrations.status, query.status));
    const rows = await this.database.db.select().from(messagingRegistrations).where(and(...filters))
      .orderBy(desc(messagingRegistrations.id)).limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    return { items: page.map((row) => presentRegistration(row)), nextCursor: rows.length > query.limit ? page.at(-1)!.id : null };
  }

  async get(orgId: string, id: string) {
    return presentRegistration(await this.rowOrThrow(this.database.db, orgId, id));
  }

  /**
   * Move a registration along its lifecycle. The transition must exist (the database holds the
   * same table) and the actor must have the authority for it. An operator's or provider's
   * approval makes the record's source verified; nothing a customer does ever can.
   */
  async transition(orgId: string, id: string, input: TransitionInput, authority: RegistrationAuthority, actor: RegistrationActor) {
    if (authority === "customer" && actor.kind !== "principal") throw new Error("A customer transition needs a principal.");
    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(messagingRegistrations)
        .where(and(eq(messagingRegistrations.orgId, orgId), eq(messagingRegistrations.id, id))).limit(1).for("update");
      if (!row) throw new ApiError(404, "SMS_REGISTRATION_NOT_FOUND", "No such messaging registration in this organization.");
      const from = row.status as RegistrationStatus;
      const refusal = registrationTransitionRefusal(from, input.to, authority);
      if (refusal === "invalid_transition") {
        throw new ApiError(409, "SMS_REGISTRATION_INVALID_TRANSITION", `A registration cannot move from ${from} to ${input.to}.`, { from, to: input.to });
      }
      if (refusal === "not_authorized") {
        throw new ApiError(403, "SMS_REGISTRATION_TRANSITION_FORBIDDEN",
          "Only Acalys or the provider can record what a regulator decided; you can submit, reopen or cancel.", { to: input.to });
      }
      if (input.externalRegistrationId && row.externalRegistrationId && input.externalRegistrationId !== row.externalRegistrationId) {
        throw new ApiError(409, "SMS_REGISTRATION_EXTERNAL_ID_FIXED", "A registration's external id cannot change once recorded.");
      }
      const stamp = STATUS_TIMESTAMP[input.to];
      const source: RegistrationSource = input.to === "approved"
        ? (authority === "provider" ? "provider_api" : "manual_verified")
        : row.source as RegistrationSource;
      let updated: Row;
      try {
        [updated] = await tx.update(messagingRegistrations).set({
          status: input.to,
          statusReasonCode: input.reasonCode ?? null,
          source,
          ...(input.externalRegistrationId ? { externalRegistrationId: input.externalRegistrationId } : {}),
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
          ...(stamp ? { [stamp]: new Date() } : {}),
        }).where(eq(messagingRegistrations.id, row.id)).returning() as [Row];
      } catch (error) {
        if (isPostgresCode(error, "23514")) {
          throw new ApiError(409, "SMS_REGISTRATION_INVALID_TRANSITION", `A registration cannot move from ${from} to ${input.to}.`, { from, to: input.to });
        }
        throw error;
      }
      await this.auditTx(tx, orgId, actor, "messaging_registration.status_changed", row.id, {
        type: row.registrationType, from, to: input.to, source, reasonCode: input.reasonCode ?? null, authority,
      });
      return presentRegistration(updated);
    });
  }

  /**
   * Record that a sender relies on a registration. Both must be this organization's (the foreign
   * keys refuse otherwise, and the lookups make another organization's indistinguishable from
   * none); the registration's jurisdiction must be the sender's country, and its provider (when it
   * names one) the sender's provider. Linking is how a customer opts a sender into registration
   * gating: from then on the sender sends only while the registration is usable.
   */
  async linkEndpoint(orgId: string, endpointId: string, registrationId: string, actor: Extract<RegistrationActor, { kind: "principal" }>) {
    return this.database.db.transaction(async (tx) => {
      const endpoint = await endpointById(tx, orgId, endpointId);
      if (!endpoint) throw new ApiError(404, "SMS_ENDPOINT_NOT_FOUND", "No such messaging endpoint in this organization.");
      const row = await this.rowOrThrow(tx, orgId, registrationId);
      const country = endpointCountry(endpoint);
      if (country !== null && country !== row.jurisdiction) {
        throw new ApiError(422, "SMS_REGISTRATION_JURISDICTION_MISMATCH", "This registration is for another country than this sender's.", {
          registrationJurisdiction: row.jurisdiction, endpointCountry: country,
        });
      }
      if (row.provider !== null && row.provider !== endpoint.provider) {
        throw new ApiError(422, "SMS_REGISTRATION_PROVIDER_MISMATCH", "This registration is with another provider than this sender's.");
      }
      if (row.status === "cancelled" || row.status === "expired") {
        throw new ApiError(409, "SMS_REGISTRATION_INACTIVE", "A cancelled or expired registration cannot be linked.");
      }
      if (NOT_LINKABLE.has(row.registrationType)) {
        throw new ApiError(422, "SMS_REGISTRATION_NOT_LINKABLE", "A brand or business profile reaches a sender through a campaign; link the campaign.");
      }
      if (row.registrationType === "us_toll_free") {
        // A toll-free verification is for one number: it can be linked to that number's sender only.
        const [verification] = await tx.select({ endpointId: usTollFreeVerifications.endpointId }).from(usTollFreeVerifications)
          .where(and(eq(usTollFreeVerifications.orgId, orgId), eq(usTollFreeVerifications.registrationId, row.id))).limit(1);
        if (verification && verification.endpointId !== endpoint.id) {
          throw new ApiError(422, "SMS_REGISTRATION_SENDER_MISMATCH", "This toll-free verification is for another number.");
        }
      }
      try {
        await tx.insert(messagingEndpointRegistrations).values({
          orgId, endpointId: endpoint.id, registrationId: row.id, registrationType: row.registrationType, createdBy: actor.actorId,
          // Linked is not assigned: a campaign counts for this sender only once the provider shows it there.
          assignmentStatus: row.registrationType === "us_a2p_campaign" ? "unverified" : "not_required",
        });
      } catch (error) {
        if (isPostgresCode(error, "23505")) {
          throw new ApiError(409, "SMS_ENDPOINT_REGISTRATION_CONFLICT", "This sender already has this registration, or another of its kind.");
        }
        throw error;
      }
      await this.auditTx(tx, orgId, actor, "messaging_registration.endpoint_linked", row.id, { endpointId: endpoint.id, type: row.registrationType });
      return { endpointId: endpoint.id, registration: presentRegistration(row) };
    });
  }

  async unlinkEndpoint(orgId: string, endpointId: string, registrationId: string, actor: Extract<RegistrationActor, { kind: "principal" }>) {
    return this.database.db.transaction(async (tx) => {
      const removed = await tx.delete(messagingEndpointRegistrations).where(and(
        eq(messagingEndpointRegistrations.orgId, orgId),
        eq(messagingEndpointRegistrations.endpointId, endpointId),
        eq(messagingEndpointRegistrations.registrationId, registrationId),
      )).returning();
      if (removed.length === 0) throw Errors.notFound("messaging_endpoint_registration");
      await this.auditTx(tx, orgId, actor, "messaging_registration.endpoint_unlinked", registrationId, { endpointId });
    });
  }

  /**
   * The registrations a sender relies on, as compliance evaluation reads them: each linked one with
   * its assignment as observed, the account it lives on and its use cases, plus what it hangs from
   * (a campaign's brand), so a policy can check the whole chain belongs to this sender.
   */
  async snapshotsForEndpointTx(db: Reader, orgId: string, endpointId: string): Promise<RegistrationSnapshot[]> {
    const linked = await db.select({ registration: messagingRegistrations, link: messagingEndpointRegistrations })
      .from(messagingEndpointRegistrations)
      .innerJoin(messagingRegistrations, and(
        eq(messagingRegistrations.orgId, messagingEndpointRegistrations.orgId),
        eq(messagingRegistrations.id, messagingEndpointRegistrations.registrationId),
      ))
      .where(and(eq(messagingEndpointRegistrations.orgId, orgId), eq(messagingEndpointRegistrations.endpointId, endpointId)));
    if (linked.length === 0) return [];
    const ids = linked.map(({ registration }) => registration.id);
    const campaigns = await db.select({ registrationId: usA2pCampaigns.registrationId, useCase: usA2pCampaigns.useCase, brandRegistrationId: usA2pBrands.registrationId })
      .from(usA2pCampaigns)
      .innerJoin(usA2pBrands, and(eq(usA2pBrands.orgId, usA2pCampaigns.orgId), eq(usA2pBrands.id, usA2pCampaigns.brandId)))
      .where(and(eq(usA2pCampaigns.orgId, orgId), inArray(usA2pCampaigns.registrationId, ids)));
    const verifications = await db.select({
      registrationId: usTollFreeVerifications.registrationId, number: usTollFreeVerifications.tollfreeNumber,
      categories: usTollFreeVerifications.useCaseCategories, endpointId: usTollFreeVerifications.endpointId,
    }).from(usTollFreeVerifications).where(and(eq(usTollFreeVerifications.orgId, orgId), inArray(usTollFreeVerifications.registrationId, ids)));

    const snapshots: RegistrationSnapshot[] = linked.map(({ registration, link }) => {
      const campaign = campaigns.find((row) => row.registrationId === registration.id);
      const verification = verifications.find((row) => row.registrationId === registration.id);
      return {
        ...snapshotOf(registration),
        assignment: link.assignmentStatus,
        parentId: campaign?.brandRegistrationId ?? null,
        useCases: campaign ? [campaign.useCase] : verification ? verification.categories : [],
        coversAddress: verification && verification.endpointId === endpointId ? verification.number : null,
      };
    });
    const parentIds = [...new Set(snapshots.flatMap((snapshot) => (snapshot.parentId ? [snapshot.parentId] : [])))]
      .filter((id) => !ids.includes(id));
    if (parentIds.length > 0) {
      const parents = await db.select().from(messagingRegistrations)
        .where(and(eq(messagingRegistrations.orgId, orgId), inArray(messagingRegistrations.id, parentIds)));
      snapshots.push(...parents.map((row) => ({ ...snapshotOf(row), assignment: null })));
    }
    return snapshots;
  }

  async rowsForEndpoint(db: Reader, orgId: string, endpointId: string): Promise<Row[]> {
    const rows = await db.select({ registration: messagingRegistrations }).from(messagingEndpointRegistrations)
      .innerJoin(messagingRegistrations, and(
        eq(messagingRegistrations.orgId, messagingEndpointRegistrations.orgId),
        eq(messagingRegistrations.id, messagingEndpointRegistrations.registrationId),
      ))
      .where(and(eq(messagingEndpointRegistrations.orgId, orgId), eq(messagingEndpointRegistrations.endpointId, endpointId)))
      .orderBy(messagingRegistrations.id);
    return rows.map(({ registration }) => registration);
  }

  /**
   * A registration Acalys learned of from the provider's own API (discovery): created with the
   * status the provider reports and `provider_api` as its source, the one source whose approval a
   * send relies on without an operator.
   */
  async createFromProviderTx(tx: Transaction, input: {
    orgId: string;
    type: RegistrationType;
    label: string;
    provider: string;
    providerAccountId: string;
    externalId: string;
    status: RegistrationStatus;
    providerStatus: string;
    errorCodes: readonly string[];
    createdBy: string;
  }): Promise<Row> {
    const delay = nextReconcileDelayMs(input.status);
    const [row] = await tx.insert(messagingRegistrations).values({
      id: newId("messagingRegistration"),
      orgId: input.orgId,
      registrationType: input.type,
      jurisdiction: REGISTRATION_TYPE_JURISDICTION[input.type],
      label: input.label.slice(0, 120) || input.type,
      provider: input.provider,
      telephonyProviderAccountId: input.providerAccountId,
      externalRegistrationId: input.externalId,
      status: input.status,
      source: "provider_api",
      providerStatus: input.providerStatus,
      providerErrorCodes: [...input.errorCodes],
      lastReconciledAt: sql`clock_timestamp()` as unknown as Date,
      nextReconcileAt: delay === null ? null : sql`clock_timestamp() + ${`${delay} milliseconds`}::interval` as unknown as Date,
      ...(input.status === "approved" ? { approvedAt: sql`clock_timestamp()` as unknown as Date } : {}),
      ...(input.status === "submitted" || input.status === "pending" ? { submittedAt: sql`clock_timestamp()` as unknown as Date } : {}),
      createdBy: input.createdBy,
    }).returning() as [Row];
    return row;
  }

  /**
   * What the provider's API says a registration's status is now, applied through the lifecycle (one
   * allowed step at a time, the database checking each) with the provider's authority. A status the
   * lifecycle cannot reach from here is not forced: the provider's word is recorded, the status kept,
   * and the record returned unchanged for the caller to report.
   */
  async applyProviderStatusTx(tx: Transaction, registrationId: string, orgId: string, observed: {
    status: RegistrationStatus;
    providerStatus: string;
    errorCodes: readonly string[];
    externalId?: string | null;
  }): Promise<{ row: Row; changed: boolean; unreachable: boolean }> {
    const [current] = await tx.select().from(messagingRegistrations)
      .where(and(eq(messagingRegistrations.orgId, orgId), eq(messagingRegistrations.id, registrationId))).limit(1).for("update");
    if (!current) throw new ApiError(404, "SMS_REGISTRATION_NOT_FOUND", "No such messaging registration in this organization.");
    const from = current.status as RegistrationStatus;
    const path = transitionPath(from, observed.status);
    let row = current;
    for (const step of path ?? []) {
      const stamp = STATUS_TIMESTAMP[step];
      [row] = await tx.update(messagingRegistrations).set({
        status: step,
        source: "provider_api",
        statusReasonCode: null,
        ...(stamp ? { [stamp]: new Date() } : {}),
      }).where(eq(messagingRegistrations.id, current.id)).returning() as [Row];
    }
    const delay = nextReconcileDelayMs(row.status as RegistrationStatus);
    [row] = await tx.update(messagingRegistrations).set({
      providerStatus: observed.providerStatus,
      providerErrorCodes: [...observed.errorCodes],
      lastReconciledAt: sql`clock_timestamp()` as unknown as Date,
      nextReconcileAt: delay === null ? null : sql`clock_timestamp() + ${`${delay} milliseconds`}::interval` as unknown as Date,
      ...(observed.externalId && !row.externalRegistrationId ? { externalRegistrationId: observed.externalId } : {}),
      // Whatever the provider reports is the provider's word, approval included.
      ...(path && path.length > 0 ? { source: "provider_api" as const } : {}),
    }).where(eq(messagingRegistrations.id, current.id)).returning() as [Row];
    const changed = (path?.length ?? 0) > 0;
    if (changed) {
      await this.auditTx(tx, orgId, { kind: "provider" }, "messaging_registration.status_changed", current.id, {
        type: current.registrationType, from, to: row.status, source: "provider_api", authority: "provider", providerStatus: observed.providerStatus,
      });
    }
    return { row, changed, unreachable: path === null };
  }

  private async rowOrThrow(db: Reader, orgId: string, id: string): Promise<Row> {
    const [row] = await db.select().from(messagingRegistrations)
      .where(and(eq(messagingRegistrations.orgId, orgId), eq(messagingRegistrations.id, id))).limit(1);
    if (!row) throw new ApiError(404, "SMS_REGISTRATION_NOT_FOUND", "No such messaging registration in this organization.");
    return row;
  }

  private async auditTx(tx: Transaction, orgId: string, actor: RegistrationActor, action: string, resourceId: string, metadata: Record<string, unknown>) {
    await tx.insert(auditEvents).values({
      id: newId("audit"), orgId, ...auditActor(actor), action, resourceType: "messaging_registration", resourceId,
      metadata: actor.kind === "operator" ? { ...metadata, operator: actor.operator } : metadata,
    });
  }
}
