import { Injectable } from "@nestjs/common";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, sql, type SQL } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { Database } from "../../common/db/database.js";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import {
  auditEvents,
  calls,
  campaignContacts,
  campaignServerHeaders,
  campaignServerMessages,
  campaignStateTransitions,
  campaigns,
  idempotencyKeys,
  organizationCredentials,
  squadMembers,
  squads,
} from "../../common/db/schema.js";
import { emitPlatformEvent } from "../../common/events/outbox-emitter.js";
import { ApiError, Errors } from "../../common/errors/api-error.js";
import type { Principal } from "../../common/http/request-context.js";
import { newId } from "../../common/security/ids.js";
import { parseStaticEgressConfiguration } from "../../common/security/static-egress.js";
import { env } from "../../config/env.js";
import { CallService } from "../calls/call.service.js";
import { requestHash, validateIdempotencyKey } from "../idempotency/idempotency.js";
import { campaignServerHeaderAad } from "./campaign-secret-aad.js";
import {
  CampaignServerSchema,
  DEFAULT_CAMPAIGN_SERVER,
  readStoredCampaignServer,
  toStoredCampaignServer,
  type CampaignServerStored,
} from "./campaign-server.schemas.js";
import { assertCampaignTransition, cancellationEndedReason } from "./campaign-state-machine.js";
import {
  CAMPAIGN_CAPACITY_HORIZON_MS,
  DEFAULT_CAMPAIGN_MAX_CONCURRENCY,
  MAX_CAMPAIGN_CONTACTS,
  MAX_CAMPAIGN_MAX_CONCURRENCY,
  type CampaignContactStatus,
  type CampaignListQuery,
  type CampaignContactsQuery,
  type CampaignServerMessage,
  type CampaignServerWire,
  type CampaignCustomerInput,
  type CreateCampaignInput,
} from "./campaign.schemas.js";
import {
  emptyCallCounters,
  emptyContactCounters,
  paginationMeta,
  presentCampaign,
  presentCampaignContact,
  presentCampaignSummary,
  presentDashboardCampaignContact,
  type CampaignCallMetrics,
  type CampaignContactCounters,
  type PublicCampaign,
  type PublicCampaignSummary,
} from "./campaign.presenter.js";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;

/**
 * How many contacts go into one INSERT.
 *
 * PostgreSQL caps a statement at 65,535 bound parameters, and a contact binds roughly twenty
 * columns. Ten thousand contacts in one statement is about 200,000 parameters -- it does not
 * fail slowly or partially, it fails outright, and it would do so only for the largest and
 * most valuable campaigns. A thousand rows a statement stays an order of magnitude clear of
 * the ceiling while keeping the whole audience inside one transaction.
 */
const CONTACT_INSERT_BATCH = 1_000;

class IdempotencyRaceError extends Error {}

type CreateContext = { principal: Principal; requestId?: string };
type CampaignRow = typeof campaigns.$inferSelect;
type CampaignContactRow = typeof campaignContacts.$inferSelect;

/**
 * The most contacts one full-shape response may carry: five maximum-size campaigns.
 *
 * Only the full `Campaign` shape serves audiences, so only it needs a ceiling. Past it a page is
 * refused, never truncated -- see `presentFull`.
 */
export const FULL_CAMPAIGN_AUDIENCE_BUDGET = 5 * MAX_CAMPAIGN_CONTACTS;

/**
 * One ingested contact, after the two phone-number modes have been flattened.
 *
 * Both simple mode and dial-plan mode produce this, which is why the dispatch path never
 * needs to know which mode a campaign used: the number is already resolved onto the row.
 */
type IngestedContact = {
  position: number;
  phoneNumberId: string;
  number: string;
  sipUri: string | null;
  extension: string | null;
  numberE164CheckEnabled: boolean;
  name: string | null;
  email: string | null;
  externalId: string | null;
  assistantOverrides: Record<string, unknown>;
  squadOverrides: Record<string, unknown>;
};

function actor(context: CreateContext) {
  return {
    actorType: context.principal.authType === "session" ? "user" : "api_key",
    actorId: context.principal.actorId,
  };
}

/**
 * The Campaign domain service.
 *
 * Both the public V2 controller and the dashboard controller call THIS, which is what makes
 * "one domain, two presentations" true rather than aspirational. A second implementation
 * behind the dashboard would drift within a release, and the thing it would drift about is
 * how many real phone calls get placed.
 */
@Injectable()
export class CampaignService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    /**
     * Campaigns depend on Calls; Calls know nothing about Campaigns. The dependency points
     * this way deliberately -- a Call created by a campaign must be an ordinary Call in every
     * respect, and the surest way to guarantee that is for the Call domain to be unable to
     * tell the difference.
     */
    private readonly callService: CallService,
  ) {}

  /* ---------------------------------------------------------------- */
  /* Create                                                            */
  /* ---------------------------------------------------------------- */

  /**
   * Create a Campaign and its complete audience in one transaction.
   *
   * There is no draft and no partial campaign. Either the campaign, every contact and the
   * execution intent are all durable, or none of them are -- a campaign that exists with
   * eight thousand of its ten thousand contacts is not a smaller campaign, it is a wrong one,
   * and nothing downstream could tell.
   *
   * Idempotency is not optional politeness here. This request can turn into ten thousand
   * phone calls, so a double-click, a gateway retry or a client reconnect must never produce
   * two campaigns. The existing `idempotency_keys` machinery is used exactly as `POST /call`
   * uses it, including the reserve-then-replay race handling.
   */
  async create(
    orgId: string,
    input: CreateCampaignInput,
    context: CreateContext,
    rawIdempotencyKey?: string,
    idempotencyRoute = "POST /v2/campaign",
    /**
     * Dashboard-only: the campaign this one was copied from, recorded as lineage and nothing
     * more. Unlike `input.duplicateFromCampaignId` it copies no configuration -- see
     * `campaign-dashboard.schemas.ts` for why the wizard needs the difference.
     */
    options: { lineageFromCampaignId?: string } = {},
  ): Promise<PublicCampaignSummary> {
    this.assertSupportedTarget(input);
    const idempotencyKey = rawIdempotencyKey ? this.parseIdempotencyKey(rawIdempotencyKey) : undefined;
    // The audience participates in the hash because it participates in the request: two
    // campaigns with the same name and different contact lists are different campaigns, and
    // replaying one as the other would silently call the wrong people. Lineage participates
    // too, but only when present, so every request without it hashes exactly as before.
    const hash = requestHash(options.lineageFromCampaignId
      ? { ...input, duplicatedFromCampaignId: options.lineageFromCampaignId }
      : input);
    if (idempotencyKey) {
      const replay = await this.readIdempotencyReplay(orgId, idempotencyRoute, idempotencyKey, hash);
      if (replay) return replay;
    }

    try {
      return await this.database.db.transaction(async (tx) => {
        const now = await databaseAuthorityNow(tx);

        if (idempotencyKey) {
          await tx.delete(idempotencyKeys).where(and(
            eq(idempotencyKeys.orgId, orgId),
            eq(idempotencyKeys.route, idempotencyRoute),
            eq(idempotencyKeys.key, idempotencyKey),
            sql`${idempotencyKeys.expiresAt} <= clock_timestamp()`,
          ));
          const reserved = await tx.insert(idempotencyKeys).values({
            id: newId("idempotency"),
            orgId,
            key: idempotencyKey,
            route: idempotencyRoute,
            requestHash: hash,
            resourceType: "campaign",
            expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
          }).onConflictDoNothing().returning({ id: idempotencyKeys.id });
          if (!reserved.length) throw new IdempotencyRaceError();
        }

        const resolved = await this.resolveCreateInputTx(tx, orgId, input, context.principal);
        if (options.lineageFromCampaignId) {
          // Tenant-scoped existence check: lineage may only name a campaign this organization
          // owns. Nothing is read from the row beyond the fact that it is there.
          const lineage = await this.loadDuplicationSourceTx(tx, orgId, options.lineageFromCampaignId);
          resolved.duplicatedFromCampaignId = lineage.row.id;
        }
        return await this.insertCampaignTx(tx, orgId, resolved, context, now, idempotencyKey, idempotencyRoute);
      });
    } catch (error) {
      if (error instanceof IdempotencyRaceError && idempotencyKey) {
        const replay = await this.readIdempotencyReplay(orgId, idempotencyRoute, idempotencyKey, hash, true);
        if (replay) return replay;
      }
      throw error;
    }
  }

  /**
   * Refuse targets this platform cannot execute, before anything else happens.
   *
   * `workflowId` is a real field of the public contract and Acalys has no Workflow execution
   * domain: no workflow resource, no runtime resolver, no way for a Call to run one. The
   * options were to fake it, to accept it and fail later, or to refuse it here.
   *
   * Faking it -- quietly treating a workflow as an Assistant or a Squad -- would run a
   * campaign the caller did not ask for, against contacts who would really be phoned.
   * Accepting and failing later would report success for a campaign that can never dial.
   * Refusing at create time with a stable capability code is the only one of the three that
   * tells the truth at the moment the caller can still do something about it.
   */
  private assertSupportedTarget(input: CreateCampaignInput): void {
    if (input.workflowId !== undefined) {
      throw new ApiError(
        422,
        "CAMPAIGN_WORKFLOW_TARGET_UNAVAILABLE",
        "Workflow campaigns are not available. Acalys has no Workflow execution domain, so a workflowId campaign could never place a call. Target an assistantId or a squadId instead.",
        { workflowId: input.workflowId },
      );
    }
  }

  /**
   * Turn a validated request into exactly the rows that will be written.
   *
   * Every external check lives here and happens inside the create transaction: the target
   * exists and the principal may use it, every referenced phone number is this
   * organization's and can place a call, the server credential is usable, and the
   * concurrency the caller asked for is one the organization could actually run.
   */
  private async resolveCreateInputTx(
    tx: any,
    orgId: string,
    input: CreateCampaignInput,
    principal: Principal,
  ) {
    const source = input.duplicateFromCampaignId
      ? await this.loadDuplicationSourceTx(tx, orgId, input.duplicateFromCampaignId)
      : null;

    const merged = source ? this.mergeDuplicateInput(input, source.row) : input;
    // A duplicate that inherits the source's server has to inherit what that server SENDS, not
    // only what it is called. `mergeDuplicateInput` can only see the campaign row, which holds
    // header names; the values live encrypted in their own table, bound to the SOURCE campaign
    // id. They are read here, inside the create transaction, and handed to the ordinary write
    // path, which re-validates and re-encrypts them for the new campaign. A caller that
    // supplies `server` gets exactly what it supplied: inheritance is all or nothing.
    const effective = source && input.server === undefined && merged.server !== undefined
      ? { ...merged, server: await this.withInheritedServerHeadersTx(tx, orgId, source.row.id, merged.server) }
      : merged;
    this.assertSupportedTarget(effective as CreateCampaignInput);

    /* --- target --------------------------------------------------- */
    const targetKind: "assistant" | "squad" = effective.squadId ? "squad" : "assistant";
    let assistantId: string | null = null;
    let squadId: string | null = null;
    /** The Assistant a contact's Call would run first: the target, or a Squad's entry member. */
    let entryAssistantId: string;

    if (targetKind === "assistant") {
      if (!effective.assistantId) {
        throw Errors.validation({ assistantId: "A campaign requires an assistantId or a squadId." });
      }
      // A restricted API key must not reach an Assistant outside its allowlist by pointing a
      // campaign at it. The allowlist is the same one the Call API enforces.
      this.assertAssistantAllowlist(principal, effective.assistantId, "assistant");
      await this.assertAssistantUsableTx(tx, orgId, effective.assistantId);
      assistantId = effective.assistantId;
      entryAssistantId = effective.assistantId;
    } else {
      const squad = await this.assertSquadUsableTx(tx, orgId, effective.squadId!, principal);
      squadId = squad.id;
      entryAssistantId = squad.entryAssistantId;
    }

    /* --- audience and phone numbers -------------------------------- */
    // Provided contacts REPLACE the source's; they never merge with them. A caller supplying
    // an audience means "call these people", not "call these people as well as last time's".
    const suppliedAudience = input.customers !== undefined || input.dialPlan !== undefined;
    const inheritsAudience = source !== null && !suppliedAudience;
    const contacts = inheritsAudience
      ? await this.loadDuplicationContactsTx(tx, orgId, source.row.id)
      : this.ingestAudience(effective);
    if (contacts.length === 0) {
      throw Errors.validation({ customers: "A campaign requires at least one contact." });
    }
    if (contacts.length > MAX_CAMPAIGN_CONTACTS) {
      throw Errors.validation({
        customers: `A campaign may contain at most ${MAX_CAMPAIGN_CONTACTS} contacts.`,
      });
    }

    // Validated once per DISTINCT number rather than once per contact: a 10,000-contact
    // campaign on one number would otherwise take 10,000 row locks to learn one fact.
    const phoneNumberIds = [...new Set(contacts.map((contact) => contact.phoneNumberId))];
    for (const phoneNumberId of phoneNumberIds) {
      await this.callService.assertPhoneNumberTx(tx, orgId, phoneNumberId);
    }

    /* --- concurrency ----------------------------------------------- */
    const limits = await this.callService.readSubscriptionLimitsTx(tx, orgId);
    const requested = effective.maxConcurrency ?? DEFAULT_CAMPAIGN_MAX_CONCURRENCY;
    if (requested > limits.concurrencyLimit) {
      throw new ApiError(
        422,
        "CAMPAIGN_CONCURRENCY_ABOVE_ORGANIZATION_LIMIT",
        `maxConcurrency ${requested} exceeds this organization's concurrency limit of ${limits.concurrencyLimit}.`,
        { requested, organizationLimit: limits.concurrencyLimit, maximum: MAX_CAMPAIGN_MAX_CONCURRENCY },
      );
    }

    /* --- server ---------------------------------------------------- */
    const server = await this.resolveServerTx(tx, orgId, effective.server);

    /* --- schedule -------------------------------------------------- */
    const schedule = this.resolveSchedule(effective.schedulePlan);

    return {
      name: effective.name,
      targetKind,
      assistantId,
      squadId,
      entryAssistantId,
      // An inherited audience keeps the source's mode. The contacts already carry their own
      // resolved numbers, so a duplicated dial-plan campaign stays a dial-plan campaign rather
      // than collapsing into simple mode with somebody else's number on the row.
      phoneNumberMode: inheritsAudience
        ? source.row.phoneNumberMode
        : (effective.dialPlan ? ("dial_plan" as const) : ("single" as const)),
      phoneNumberId: inheritsAudience
        ? source.row.phoneNumberId
        : (effective.dialPlan ? null : effective.phoneNumberId!),
      contacts,
      maxConcurrency: requested,
      assistantOverrides: effective.assistantOverrides ?? {},
      squadOverrides: effective.squadOverrides ?? {},
      server,
      serverMessages: effective.serverMessages,
      predialPlan: effective.predialPlan,
      callTimeWindow: effective.callTimeWindow ?? null,
      schedule,
      duplicatedFromCampaignId: source?.row.id ?? null,
    };
  }

  /**
   * Flatten both phone-number modes into one ordered audience.
   *
   * `position` is assigned here, once, and is never recomputed. In dial-plan mode entries are
   * laid out in the order given, so the audience reads the way the caller wrote it rather
   * than grouped by some internal notion of number.
   */
  private ingestAudience(input: {
    phoneNumberId?: string;
    customers?: CampaignCustomerInput[];
    dialPlan?: Array<{ phoneNumberId: string; customers: CampaignCustomerInput[] }>;
  }): IngestedContact[] {
    const contacts: IngestedContact[] = [];
    let position = 0;

    const push = (phoneNumberId: string, customer: CampaignCustomerInput) => {
      contacts.push({
        position,
        phoneNumberId,
        // The database requires a non-empty `number`, and a SIP-only destination has none.
        // Storing "" keeps `number` a plain string everywhere downstream while `sipUri`
        // carries the real destination; the CHECK in 0078 accepts exactly this shape.
        number: customer.number ?? "",
        sipUri: customer.sipUri ?? null,
        extension: customer.extension ?? null,
        numberE164CheckEnabled: customer.numberE164CheckEnabled,
        name: customer.name ?? null,
        email: customer.email ?? null,
        externalId: customer.externalId ?? null,
        assistantOverrides: customer.assistantOverrides ?? {},
        squadOverrides: customer.squadOverrides ?? {},
      });
      position += 1;
    };

    if (input.dialPlan) {
      for (const entry of input.dialPlan) {
        for (const customer of entry.customers) push(entry.phoneNumberId, customer);
      }
      return contacts;
    }
    for (const customer of input.customers ?? []) push(input.phoneNumberId!, customer);
    return contacts;
  }

  /**
   * When the campaign may start, and when it must stop trying.
   *
   * A campaign with no schedule starts now. One with a future `earliestAt` waits. A past
   * `earliestAt` is refused rather than silently treated as "now", exactly as the Call API
   * refuses one -- a caller who computed a time in the past has a bug, and starting anyway
   * would hide it behind ten thousand phone calls.
   */
  private resolveSchedule(plan?: { earliestAt: string; latestAt?: string }) {
    if (!plan) return { earliestAt: null, latestAt: null, immediate: true } as const;
    return {
      earliestAt: new Date(plan.earliestAt),
      latestAt: plan.latestAt ? new Date(plan.latestAt) : null,
      immediate: false,
    } as const;
  }

  /**
   * The instant after which this campaign may create no further Calls.
   *
   * `started_at + one hour`, brought forward by `latestAt` when that is sooner. Computed once
   * at activation and stored, so the claim query compares one indexed column against the
   * database clock instead of evaluating an expression over three nullable columns for every
   * candidate contact in a ten-thousand-row audience.
   */
  private dispatchDeadline(startedAt: Date, latestAt: Date | null): Date {
    const horizon = new Date(startedAt.getTime() + CAMPAIGN_CAPACITY_HORIZON_MS);
    if (latestAt && latestAt < horizon) return latestAt;
    return horizon;
  }

  private async insertCampaignTx(
    tx: any,
    orgId: string,
    resolved: Awaited<ReturnType<CampaignService["resolveCreateInputTx"]>>,
    context: CreateContext,
    now: Date,
    idempotencyKey: string | undefined,
    idempotencyRoute: string,
  ): Promise<PublicCampaignSummary> {
    if (!resolved.schedule.immediate && resolved.schedule.earliestAt! <= now) {
      throw Errors.validation({ schedulePlan: "schedulePlan.earliestAt must be in the future." });
    }
    // A campaign that starts NOW is refused here if its target cannot run -- an unexecutable
    // Tool, a provider this deployment has no adapter for. Otherwise every contact would be
    // admitted as a Call only to be refused at provisioning, one by one, across the whole
    // audience. It is Call admission's own judgment, asked early, so the answer cannot differ.
    //
    // A SCHEDULED campaign is not judged here, exactly as a scheduled Call is not: contacts
    // resolve the Assistant when they dispatch, and the operator may publish the version that
    // will run between now and then. Refusing on tonight's draft would be refusing the wrong thing.
    if (resolved.schedule.immediate) {
      // Judged through every number the campaign dials: a Tool that inherits a phone number's
      // server must be routable for each contact's Call, not just the first.
      await this.callService.assertTargetExecutableTx(
        tx, orgId, resolved.entryAssistantId,
        [...new Set(resolved.contacts.map((contact) => contact.phoneNumberId))],
      );
    }

    const campaignId = newId("campaign");
    const actorIdentity = actor(context);
    const immediate = resolved.schedule.immediate;
    const status = immediate ? ("in-progress" as const) : ("scheduled" as const);
    const startedAt = immediate ? now : null;

    const [row] = await tx.insert(campaigns).values({
      id: campaignId,
      orgId,
      name: resolved.name,
      targetKind: resolved.targetKind,
      assistantId: resolved.assistantId,
      squadId: resolved.squadId,
      phoneNumberMode: resolved.phoneNumberMode,
      phoneNumberId: resolved.phoneNumberId,
      scheduleEarliestAt: resolved.schedule.earliestAt,
      scheduleLatestAt: resolved.schedule.latestAt,
      maxConcurrency: resolved.maxConcurrency,
      assistantOverrides: resolved.assistantOverrides,
      squadOverrides: resolved.squadOverrides,
      server: resolved.server.stored,
      serverCredentialId: resolved.server.credentialId,
      serverMessages: resolved.serverMessages ?? [],
      serverMessagesSelected: resolved.serverMessages !== undefined,
      // Presence is the opt-in; `enabled:false` keeps the plan without running the webhook,
      // which is what lets a duplicated campaign inherit the plan and not the calls.
      predialConfigured: resolved.predialPlan !== undefined,
      predialEnabled: resolved.predialPlan !== undefined && resolved.predialPlan.enabled !== false,
      callTimeWindow: resolved.callTimeWindow,
      status,
      startedAt,
      dispatchDeadlineAt: startedAt ? this.dispatchDeadline(startedAt, resolved.schedule.latestAt) : null,
      duplicatedFromCampaignId: resolved.duplicatedFromCampaignId,
      createdByActorType: actorIdentity.actorType,
      createdByActorId: actorIdentity.actorId,
      createdAt: now,
      updatedAt: now,
    }).returning();
    if (!row) throw new Error("Campaign insert returned no row.");

    await this.writeServerHeadersTx(tx, orgId, campaignId, resolved.server.headers);

    // Batched, but still one transaction: the audience is part of what the campaign IS, so a
    // committed campaign with a partial audience must not be a reachable state.
    for (let offset = 0; offset < resolved.contacts.length; offset += CONTACT_INSERT_BATCH) {
      const slice = resolved.contacts.slice(offset, offset + CONTACT_INSERT_BATCH);
      await tx.insert(campaignContacts).values(slice.map((contact) => ({
        id: newId("campaignContact"),
        orgId,
        campaignId,
        position: contact.position,
        phoneNumberId: contact.phoneNumberId,
        number: contact.number,
        sipUri: contact.sipUri,
        extension: contact.extension,
        numberE164CheckEnabled: contact.numberE164CheckEnabled,
        name: contact.name,
        email: contact.email,
        externalId: contact.externalId,
        assistantOverrides: contact.assistantOverrides,
        squadOverrides: contact.squadOverrides,
        status: "contact.pending" as const,
        createdAt: now,
        updatedAt: now,
      })));
    }

    await tx.insert(campaignStateTransitions).values({
      id: newId("campaignTransition"),
      orgId,
      campaignId,
      sequence: 1,
      fromStatus: null,
      toStatus: status,
      reason: immediate ? "campaign.started" : "campaign.scheduled",
      actorType: actorIdentity.actorType,
      actorId: actorIdentity.actorId,
      // Counts and identifiers only. An audience never appears in durable metadata.
      metadata: { contactCount: resolved.contacts.length, targetKind: resolved.targetKind },
      createdAt: now,
    });

    await emitPlatformEvent(tx, {
      orgId,
      type: "campaign.created",
      aggregateId: campaignId,
      payload: {
        campaignId,
        targetKind: resolved.targetKind,
        phoneNumberMode: resolved.phoneNumberMode,
        contactCount: resolved.contacts.length,
        status,
      },
      createdAt: now,
    });

    if (immediate) {
      await emitPlatformEvent(tx, {
        orgId,
        type: "campaign.started",
        aggregateId: campaignId,
        payload: { campaignId, contactCount: resolved.contacts.length },
        createdAt: now,
      });
      // Written in the SAME commit as the transition it reports, so there is no window in
      // which the campaign started and the notification was lost -- nor one in which a
      // notification went out for a start that then rolled back.
      await this.enqueueServerMessageTx(tx, row, "campaign.started", null, {
        campaignId,
        status,
        contactCount: resolved.contacts.length,
      }, now);
    }

    await tx.insert(auditEvents).values({
      id: newId("audit"),
      orgId,
      actorType: actorIdentity.actorType,
      actorId: actorIdentity.actorId,
      action: "campaign.create",
      resourceType: "campaign",
      resourceId: campaignId,
      requestId: context.requestId,
      // Contact numbers, names and variable values are deliberately absent: an audit row is
      // durable, is read by support, and is exported.
      metadata: {
        targetKind: resolved.targetKind,
        phoneNumberMode: resolved.phoneNumberMode,
        contactCount: resolved.contacts.length,
        maxConcurrency: resolved.maxConcurrency,
        scheduled: !immediate,
        ...(resolved.duplicatedFromCampaignId ? { duplicatedFrom: resolved.duplicatedFromCampaignId } : {}),
      },
      createdAt: now,
    });

    const summary = presentCampaignSummary(row);
    if (idempotencyKey) {
      await tx.update(idempotencyKeys).set({
        resourceId: campaignId,
        responseStatus: 201,
        responseBody: summary,
      }).where(and(
        eq(idempotencyKeys.orgId, orgId),
        eq(idempotencyKeys.route, idempotencyRoute),
        eq(idempotencyKeys.key, idempotencyKey),
      ));
    }
    return summary;
  }

  /* ---------------------------------------------------------------- */
  /* Duplication                                                       */
  /* ---------------------------------------------------------------- */

  private async loadDuplicationSourceTx(tx: any, orgId: string, sourceId: string) {
    const [row] = await tx.select().from(campaigns)
      .where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, sourceId))).limit(1);
    if (!row) throw Errors.notFound("campaign");
    return { row: row as CampaignRow };
  }

  /**
   * Copy the source's audience as fresh contacts.
   *
   * Read straight into the ingested shape rather than round-tripped back through
   * `CampaignCustomerSchema`. Two reasons, and the second is the important one:
   *
   * 1. Positions and per-contact phone numbers are already resolved on these rows, so
   *    dial-plan structure survives a duplicate without being reconstructed.
   * 2. Re-validating stored contacts would let a rule tightened AFTER the source was created
   *    make an existing campaign un-duplicatable. These rows were validated when they were
   *    written, and the columns are immutable, so re-checking can only produce false refusals.
   *
   * What is deliberately NOT copied: contact ids, statuses, Call links, dispatch timestamps
   * and pre-dial outcomes. A duplicate is a fresh campaign, not a resumed one.
   */
  private async loadDuplicationContactsTx(
    tx: any,
    orgId: string,
    sourceId: string,
  ): Promise<IngestedContact[]> {
    const rows = await tx.select({
      position: campaignContacts.position,
      phoneNumberId: campaignContacts.phoneNumberId,
      number: campaignContacts.number,
      sipUri: campaignContacts.sipUri,
      extension: campaignContacts.extension,
      numberE164CheckEnabled: campaignContacts.numberE164CheckEnabled,
      name: campaignContacts.name,
      email: campaignContacts.email,
      externalId: campaignContacts.externalId,
      assistantOverrides: campaignContacts.assistantOverrides,
      squadOverrides: campaignContacts.squadOverrides,
    }).from(campaignContacts)
      .where(and(eq(campaignContacts.orgId, orgId), eq(campaignContacts.campaignId, sourceId)))
      .orderBy(asc(campaignContacts.position));

    return rows.map((row: IngestedContact) => ({ ...row }));
  }

  /**
   * Overlay the request onto the source campaign.
   *
   * Provided fields override copied ones, and `customers`/`dialPlan` REPLACE rather than
   * merge -- a caller supplying a new audience means "call these people", not "call these
   * people as well as the four thousand from last time".
   *
   * A duplicate is a new campaign in every respect that matters: new id, new contact ids,
   * fresh lifecycle, and none of the source's Call links, outcomes, dispatch timestamps or
   * pre-dial results. Only configuration is copied, which is why this function reads
   * configuration columns and nothing else.
   */
  private mergeDuplicateInput(input: CreateCampaignInput, source: CampaignRow): CreateCampaignInput {
    const suppliedTarget = input.assistantId !== undefined || input.squadId !== undefined || input.workflowId !== undefined;
    const suppliedAudience = input.customers !== undefined || input.dialPlan !== undefined;
    const storedServer = readStoredCampaignServer(source.server);

    return {
      ...input,
      name: input.name,
      ...(suppliedTarget
        ? {}
        : {
            ...(source.targetKind === "assistant" && source.assistantId ? { assistantId: source.assistantId } : {}),
            ...(source.targetKind === "squad" && source.squadId ? { squadId: source.squadId } : {}),
          }),
      ...(suppliedAudience || input.phoneNumberId !== undefined
        ? {}
        : source.phoneNumberId
          ? { phoneNumberId: source.phoneNumberId }
          : {}),
      maxConcurrency: input.maxConcurrency ?? source.maxConcurrency,
      // Cast rather than re-validate: these were held to `assertSafeJsonObject` when the
      // SOURCE campaign was created, and the column is immutable afterwards. Re-parsing
      // stored overrides would let a tightened rule make an existing campaign
      // un-duplicatable, which is a worse failure than the one it would prevent.
      assistantOverrides: input.assistantOverrides
        ?? (Object.keys(source.assistantOverrides ?? {}).length
          ? source.assistantOverrides as CreateCampaignInput["assistantOverrides"]
          : undefined),
      squadOverrides: input.squadOverrides
        ?? (Object.keys(source.squadOverrides ?? {}).length
          ? source.squadOverrides as CreateCampaignInput["squadOverrides"]
          : undefined),
      server: input.server ?? this.storedServerToWire(storedServer, source.serverCredentialId),
      serverMessages: input.serverMessages ?? (source.serverMessagesSelected ? source.serverMessages as CampaignServerMessage[] : undefined),
      predialPlan: input.predialPlan ?? (source.predialConfigured ? { enabled: source.predialEnabled } : undefined),
      // Inherited, unlike the schedule: a calling window recurs every day rather than naming an
      // instant, so the source's is still meaningful. Cast rather than re-validated, like the
      // overrides, so a tightened rule cannot make an existing campaign un-duplicatable.
      ...(input.callTimeWindow ?? source.callTimeWindow
        ? { callTimeWindow: (input.callTimeWindow ?? source.callTimeWindow) as CreateCampaignInput["callTimeWindow"] }
        : {}),
      // The source's window is NOT inherited. It is an absolute instant that has almost
      // certainly passed, and reusing it would either be refused as a past schedule or --
      // worse -- silently produce a campaign whose dispatch deadline expired before it began.
      // A duplicate that should be scheduled says so in its own request.
      ...(input.schedulePlan ? { schedulePlan: input.schedulePlan } : {}),
    };
  }

  /**
   * The source campaign's webhook headers, decrypted, in place of the names-only map
   * `storedServerToWire` produced.
   *
   * The ciphertext cannot simply be copied: its AAD is `campaignServerHeaderAad(org, campaign)`,
   * so a row moved to another campaign id would fail authentication at delivery -- which is the
   * correct behaviour for a ciphertext that has been moved, and exactly why this goes through
   * plaintext instead. The plaintext exists only in this object, only for the length of the
   * transaction; it is never presented, logged, audited, or part of the idempotency hash.
   *
   * The header set is rebuilt from the rows that exist, not from the row's `headerNames`. A
   * name with no stored value is a header the source never sent (an empty value is dropped at
   * write), and the copy should send what the source sent -- not advertise one more header it
   * will not deliver.
   *
   * A value that cannot be decrypted refuses the duplicate. Creating the copy without it would
   * be the silent credential loss this exists to prevent.
   */
  private async withInheritedServerHeadersTx(
    tx: any,
    orgId: string,
    sourceId: string,
    server: CampaignServerWire,
  ): Promise<CampaignServerWire> {
    const rows = await tx.select().from(campaignServerHeaders)
      .where(and(eq(campaignServerHeaders.orgId, orgId), eq(campaignServerHeaders.campaignId, sourceId)))
      .orderBy(asc(campaignServerHeaders.position));

    const headers: Record<string, string> = {};
    for (const row of rows) {
      try {
        headers[row.name] = this.encryption.decrypt({
          ciphertext: row.valueCiphertext,
          iv: row.valueIv,
          tag: row.valueTag,
          keyVersion: row.valueKeyVersion,
        }, campaignServerHeaderAad(orgId, sourceId));
      } catch {
        throw new ApiError(
          409,
          "CAMPAIGN_DUPLICATE_SERVER_HEADER_UNAVAILABLE",
          "A webhook header on the source campaign could not be read, so its server configuration cannot be copied. Supply server explicitly on the duplicate.",
          { duplicateFromCampaignId: sourceId, header: row.name },
        );
      }
    }

    const { headers: _namesOnly, ...rest } = server;
    return Object.keys(headers).length ? { ...rest, headers } : rest;
  }

  /**
   * Re-present stored server configuration as create input.
   *
   * Header VALUES are not on the row -- they are encrypted in their own table and never
   * echoed -- so this yields header NAMES with empty values, and `withInheritedServerHeadersTx`
   * replaces them with the source's decrypted values before the copy is written.
   */
  private storedServerToWire(stored: CampaignServerStored, credentialId: string | null): CampaignServerWire | undefined {
    if (stored.url === "") return undefined;
    const headers: Record<string, string> = {};
    for (const name of stored.headerNames) headers[name] = "";
    return {
      url: stored.url,
      timeoutSeconds: stored.timeoutSeconds,
      ...(credentialId ? { credentialId } : {}),
      staticIpAddressesEnabled: stored.networkPolicy.staticEgressEnabled,
      ...(stored.encryptedPaths.length ? { encryptedPaths: [...stored.encryptedPaths] } : {}),
      ...(stored.headerNames.length ? { headers } : {}),
      ...(stored.backoffPlan ? { backoffPlan: stored.backoffPlan } : {}),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Server configuration                                              */
  /* ---------------------------------------------------------------- */

  /**
   * Validate the public `Server` object and split it into what gets stored where.
   *
   * The public shape carries headers as a map; Acalys stores an ordered list of names with
   * values encrypted in their own table. The conversion happens here so the domain keeps an
   * order the map cannot express, and so a header value never reaches the campaign row.
   */
  private async resolveServerTx(tx: any, orgId: string, wire: CampaignServerWire | undefined) {
    if (!wire || !wire.url) {
      return { stored: DEFAULT_CAMPAIGN_SERVER, credentialId: null, headers: [] as Array<{ name: string; value: string }> };
    }

    const headers = Object.entries(wire.headers ?? {}).map(([name, value]) => ({
      name,
      value: typeof value === "string" ? value : String(value ?? ""),
    }));

    const config = CampaignServerSchema.parse({
      url: wire.url,
      timeoutSeconds: wire.timeoutSeconds ?? 20,
      credentialId: wire.credentialId ?? null,
      headers,
      networkPolicy: { staticEgressEnabled: wire.staticIpAddressesEnabled ?? false },
      encryptedPaths: wire.encryptedPaths ?? [],
      backoffPlan: wire.backoffPlan
        ? {
            type: wire.backoffPlan.type ?? "fixed",
            maxRetries: wire.backoffPlan.maxRetries ?? 0,
            baseDelaySeconds: wire.backoffPlan.baseDelaySeconds ?? 1,
            excludedStatusCodes: wire.backoffPlan.excludedStatusCodes ?? [],
          }
        : null,
    });

    if (config.networkPolicy.staticEgressEnabled) {
      const deployment = env();
      const staticEgress = parseStaticEgressConfiguration({
        proxyUrl: deployment.OUTBOUND_STATIC_EGRESS_PROXY_URL,
        advertisedPublicAddresses: deployment.OUTBOUND_STATIC_EGRESS_PUBLIC_ADDRESSES,
      });
      if (!staticEgress) {
        throw new ApiError(
          503,
          "STATIC_EGRESS_UNAVAILABLE",
          "Static egress is not configured on this Acalys deployment.",
        );
      }
    }

    if (config.credentialId) {
      await this.assertServerCredentialUsableTx(
        tx,
        orgId,
        config.credentialId,
        config.encryptedPaths.length > 0,
      );
    }

    return {
      stored: toStoredCampaignServer(config),
      credentialId: config.credentialId,
      headers: config.headers,
    };
  }

  private async writeServerHeadersTx(
    tx: any,
    orgId: string,
    campaignId: string,
    headers: Array<{ name: string; value: string }>,
  ): Promise<void> {
    // A header with no value is a name with nothing behind it. On a campaign -- which is
    // immutable and has no later PATCH to fill it in -- storing one would guarantee a request
    // that sends an empty header forever.
    const usable = headers.filter((header) => header.value !== "");
    if (usable.length === 0) return;
    await tx.insert(campaignServerHeaders).values(usable.map((header, position) => {
      const encrypted = this.encryption.encrypt(header.value, campaignServerHeaderAad(orgId, campaignId));
      return {
        id: newId("campaignServerHeader"),
        orgId,
        campaignId,
        position,
        name: header.name,
        valueCiphertext: encrypted.ciphertext,
        valueIv: encrypted.iv,
        valueTag: encrypted.tag,
        valueKeyVersion: encrypted.keyVersion,
      };
    }));
  }

  private async assertServerCredentialUsableTx(
    tx: any,
    orgId: string,
    credentialId: string,
    encryptionRequired: boolean,
  ): Promise<void> {
    const [row] = await tx.select({
      id: organizationCredentials.id,
      family: organizationCredentials.family,
      kind: organizationCredentials.kind,
      encryptionEnabled: organizationCredentials.encryptionEnabled,
    })
      .from(organizationCredentials)
      .where(and(
        eq(organizationCredentials.orgId, orgId),
        eq(organizationCredentials.id, credentialId),
        isNull(organizationCredentials.deletedAt),
      )).limit(1).for("share");
    if (!row) throw Errors.notFound("credential");
    if (row.family !== "server_auth" || !["oauth2", "hmac", "bearer"].includes(row.kind)) {
      throw Errors.validation({ credentialId: "Credential cannot authenticate a customer server." });
    }
    if (encryptionRequired && !row.encryptionEnabled) {
      throw Errors.validation({
        encryptedPaths: "The selected credential does not have request encryption enabled.",
      });
    }
  }

  /* ---------------------------------------------------------------- */
  /* Target eligibility                                                */
  /* ---------------------------------------------------------------- */

  /**
   * The Assistant exists, belongs here, and is not deleted.
   *
   * Deliberately NOT a runtime resolution. Resolving the executable version is Call
   * admission's job and happens per contact at dispatch, which is what lets a campaign
   * scheduled for tomorrow pick up an Assistant published tonight. Freezing a version here
   * would make a campaign run configuration nobody chose for it.
   *
   * What this does catch is the campaign that could never work at all -- a deleted Assistant,
   * or one belonging to somebody else -- at the moment the operator can still fix it.
   */
  private async assertAssistantUsableTx(tx: any, orgId: string, assistantId: string): Promise<void> {
    const [row] = await tx.select({ id: sql<string>`id` })
      .from(sql`assistants`)
      .where(sql`org_id = ${orgId} AND id = ${assistantId} AND deleted_at IS NULL`)
      .limit(1);
    if (!row) throw Errors.notFound("assistant");
  }

  private async assertSquadUsableTx(tx: any, orgId: string, squadId: string, principal: Principal) {
    const [squad] = await tx.select({ id: squads.id, entryAssistantId: squads.entryAssistantId })
      .from(squads)
      .where(and(eq(squads.orgId, orgId), eq(squads.id, squadId), isNull(squads.deletedAt)))
      .limit(1).for("share");
    if (!squad) throw Errors.notFound("squad");

    // A restricted key must not reach an Assistant outside its allowlist by targeting a Squad
    // that contains one. Every member is checked, exactly as Call admission checks them.
    const members = await tx.select({ assistantId: squadMembers.assistantId })
      .from(squadMembers)
      .where(and(eq(squadMembers.orgId, orgId), eq(squadMembers.squadId, squad.id)));
    for (const member of members) {
      if (member.assistantId) this.assertAssistantAllowlist(principal, member.assistantId, "squad");
    }
    return squad as { id: string; entryAssistantId: string };
  }

  private assertAssistantAllowlist(
    principal: Principal,
    assistantId: string,
    hiddenResource: "assistant" | "squad",
  ): void {
    if (principal.authType !== "apiKey") return;
    const allowed = principal.allowedAssistants ?? [];
    // notFound rather than forbidden: a restricted key learning that an Assistant exists but
    // is off-limits is a membership oracle.
    if (allowed.length > 0 && !allowed.includes(assistantId)) throw Errors.notFound(hiddenResource);
  }

  /* ---------------------------------------------------------------- */
  /* Reads                                                             */
  /* ---------------------------------------------------------------- */

  async get(orgId: string, id: string, options: { includeCounters?: boolean } = {}): Promise<PublicCampaignSummary> {
    const [row] = await this.database.db.select().from(campaigns)
      .where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, id))).limit(1);
    if (!row) throw Errors.notFound("campaign");
    if (!options.includeCounters) return presentCampaignSummary(row);

    const counters = await this.contactCounters([row.id]);
    const metrics = await this.callMetrics([row.id]);
    return presentCampaignSummary(row, {
      contactCounters: counters.get(row.id) ?? emptyContactCounters(),
      callMetrics: metrics.get(row.id) ?? { dialed: 0, connected: 0, voicemail: 0 },
    });
  }

  async list(orgId: string, query: CampaignListQuery) {
    const { rows, total } = await this.listPage(orgId, query);

    if (!query.includeCounters) {
      return {
        results: rows.map((row) => presentCampaignSummary(row)),
        metadata: paginationMeta({ itemsPerPage: query.limit, totalItems: total, currentPage: query.page }),
      };
    }

    // Batched across the whole page: two aggregate queries per request, not two per campaign.
    const ids = rows.map((row) => row.id);
    const counters = await this.contactCounters(ids);
    const metrics = await this.callMetrics(ids);
    return {
      results: rows.map((row) => presentCampaignSummary(row, {
        contactCounters: counters.get(row.id) ?? emptyContactCounters(),
        callMetrics: metrics.get(row.id) ?? { dialed: 0, connected: 0, voicemail: 0 },
      })),
      metadata: paginationMeta({ itemsPerPage: query.limit, totalItems: total, currentPage: query.page }),
    };
  }

  /**
   * The legacy `/campaign` list: the same page, each campaign in the full `Campaign` shape.
   *
   * Shares `listPage` with the V2 list, so the two cannot filter, sort or paginate differently.
   */
  async listFull(orgId: string, query: Omit<CampaignListQuery, "includeCounters">) {
    const { rows, total } = await this.listPage(orgId, query);
    return {
      results: await this.presentFull(orgId, rows),
      metadata: paginationMeta({ itemsPerPage: query.limit, totalItems: total, currentPage: query.page }),
    };
  }

  /** One campaign in the full `Campaign` shape. */
  async getFull(orgId: string, id: string): Promise<PublicCampaign> {
    const [row] = await this.database.db.select().from(campaigns)
      .where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, id))).limit(1);
    if (!row) throw Errors.notFound("campaign");
    const [full] = await this.presentFull(orgId, [row]);
    return full!;
  }

  /**
   * Full-shape presentation for a page of campaigns, in two queries however large the page.
   *
   * The full shape carries every campaign's AUDIENCE, so a page of one hundred ten-thousand
   * contact campaigns is a million customers in one response. Rather than truncate -- which
   * would hand a caller a campaign that looks complete and is not -- a page whose total audience
   * exceeds the budget is refused with a reason that says how to ask for less.
   */
  private async presentFull(orgId: string, rows: readonly CampaignRow[]): Promise<PublicCampaign[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);

    const [{ audience = 0 } = { audience: 0 }] = await this.database.db
      .select({ audience: sql<number>`count(*)::int` }).from(campaignContacts)
      .where(and(eq(campaignContacts.orgId, orgId), inArray(campaignContacts.campaignId, ids)));
    if (audience > FULL_CAMPAIGN_AUDIENCE_BUDGET) {
      throw new ApiError(
        422,
        "CAMPAIGN_RESPONSE_AUDIENCE_TOO_LARGE",
        `This page would return ${audience} contacts, more than the ${FULL_CAMPAIGN_AUDIENCE_BUDGET} one response may carry. `
          + "Request fewer campaigns with `limit`, or use GET /v2/campaign, which reports counters instead of audiences.",
        { audience, budget: FULL_CAMPAIGN_AUDIENCE_BUDGET },
      );
    }

    const contactRows = await this.database.db.select().from(campaignContacts)
      .where(and(eq(campaignContacts.orgId, orgId), inArray(campaignContacts.campaignId, ids)))
      .orderBy(asc(campaignContacts.campaignId), asc(campaignContacts.position));
    const contactsByCampaign = new Map<string, CampaignContactRow[]>();
    for (const contact of contactRows) {
      const list = contactsByCampaign.get(contact.campaignId);
      if (list) list.push(contact);
      else contactsByCampaign.set(contact.campaignId, [contact]);
    }

    const counterRows = await this.database.db.select({
      campaignId: campaignContacts.campaignId,
      scheduled: sql<number>`count(*) FILTER (WHERE ${calls.status} = 'scheduled')::int`,
      queued: sql<number>`count(*) FILTER (WHERE ${calls.status} = 'queued')::int`,
      inProgress: sql<number>`count(*) FILTER (WHERE ${calls.status} IN ('ringing', 'in-progress', 'forwarding'))::int`,
      ended: sql<number>`count(*) FILTER (WHERE ${calls.status} = 'ended')::int`,
      endedVoicemail: sql<number>`count(*) FILTER (WHERE ${calls.status} = 'ended' AND ${calls.answerKind} = 'machine')::int`,
    }).from(campaignContacts)
      .innerJoin(calls, eq(calls.id, campaignContacts.callId))
      .where(and(eq(campaignContacts.orgId, orgId), inArray(campaignContacts.campaignId, ids)))
      .groupBy(campaignContacts.campaignId);
    const countersByCampaign = new Map(counterRows.map((row) => [row.campaignId, {
      callsCounterScheduled: row.scheduled,
      callsCounterQueued: row.queued,
      callsCounterInProgress: row.inProgress,
      callsCounterEndedVoicemail: row.endedVoicemail,
      callsCounterEnded: row.ended,
    }]));

    return rows.map((row) => presentCampaign(
      row,
      contactsByCampaign.get(row.id) ?? [],
      countersByCampaign.get(row.id) ?? emptyCallCounters(),
    ));
  }

  /** The filtered, ordered page both list shapes present. */
  private async listPage(orgId: string, query: Omit<CampaignListQuery, "includeCounters">) {
    const conditions: SQL<unknown>[] = [eq(campaigns.orgId, orgId)];
    if (query.id) conditions.push(eq(campaigns.id, query.id));
    if (query.status) conditions.push(eq(campaigns.status, query.status));
    if (query.createdAtGt) conditions.push(gt(campaigns.createdAt, new Date(query.createdAtGt)));
    if (query.createdAtGe) conditions.push(gte(campaigns.createdAt, new Date(query.createdAtGe)));
    if (query.createdAtLt) conditions.push(lt(campaigns.createdAt, new Date(query.createdAtLt)));
    if (query.createdAtLe) conditions.push(lte(campaigns.createdAt, new Date(query.createdAtLe)));
    if (query.updatedAtGt) conditions.push(gt(campaigns.updatedAt, new Date(query.updatedAtGt)));
    if (query.updatedAtGe) conditions.push(gte(campaigns.updatedAt, new Date(query.updatedAtGe)));
    if (query.updatedAtLt) conditions.push(lt(campaigns.updatedAt, new Date(query.updatedAtLt)));
    if (query.updatedAtLe) conditions.push(lte(campaigns.updatedAt, new Date(query.updatedAtLe)));

    const where = and(...conditions);
    const [{ total = 0 } = { total: 0 }] = await this.database.db
      .select({ total: sql<number>`count(*)::int` }).from(campaigns).where(where);

    // `duration` and `cost` are Call-level facts, so ordering by them means rolling up each
    // candidate campaign's Calls. Both are correlated aggregates rather than a join-and-group,
    // because a campaign with no Calls must still sort (as zero) instead of dropping off the
    // page -- an outer join would do that too, but it would also multiply the row set before
    // LIMIT. `campaign_contacts_call_rollup_idx` (migration 0082) keeps the contacts side
    // index-only and the Calls side a primary-key probe.
    //
    // Duration is summed in milliseconds and cost in micros, the units the Call already stores,
    // so no rounding happens before the comparison. A campaign that has dialed nothing sums to
    // zero rather than NULL, which is what puts it at the bottom of a DESC page rather than
    // wherever the database happens to sort NULLs.
    const rollup = (column: typeof calls.durationMs | typeof calls.costMicros) => sql`(
      SELECT coalesce(sum(${column}), 0)
      FROM ${campaignContacts}
      INNER JOIN ${calls} ON ${calls.id} = ${campaignContacts.callId}
      WHERE ${campaignContacts.campaignId} = ${campaigns.id}
    )`;
    const sortExpression = query.sortBy === "duration"
      ? rollup(calls.durationMs)
      : query.sortBy === "cost"
        ? rollup(calls.costMicros)
        : campaigns.createdAt;
    const direction = query.sortOrder === "ASC" ? asc : desc;
    const rows = await this.database.db.select().from(campaigns)
      .where(where)
      // `id` is the tiebreak in every ordering, so a page boundary cannot repeat or skip a
      // campaign when many of them share a duration, a cost, or a creation instant.
      .orderBy(direction(sortExpression), direction(campaigns.id))
      .limit(query.limit)
      .offset((query.page - 1) * query.limit);
    return { rows, total };
  }

  /**
   * One page of a campaign's audience.
   *
   * `includeVariables` is the dashboard's only extra, and it exists for duplication: rebuilding
   * a campaign in the wizard has to restore the variables the operator uploaded, because an
   * audience stripped of them is a different audience. The public projection never carries
   * them, so this stays a dashboard capability rather than becoming public contract by
   * accident.
   */
  async listContacts(
    orgId: string,
    campaignId: string,
    query: CampaignContactsQuery,
    options: { includeVariables?: boolean } = {},
  ) {
    const [campaign] = await this.database.db
      .select({ id: campaigns.id, targetKind: campaigns.targetKind }).from(campaigns)
      .where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, campaignId))).limit(1);
    if (!campaign) throw Errors.notFound("campaign");

    const conditions: SQL<unknown>[] = [
      eq(campaignContacts.orgId, orgId),
      eq(campaignContacts.campaignId, campaignId),
    ];
    if (query.status?.length) {
      conditions.push(inArray(campaignContacts.status, query.status as CampaignContactStatus[]));
    }
    const where = and(...conditions);

    const [{ total = 0 } = { total: 0 }] = await this.database.db
      .select({ total: sql<number>`count(*)::int` }).from(campaignContacts).where(where);

    // Sorting by status uses the PostgreSQL enum's declaration order, which migration 0078
    // declares in lifecycle order precisely so this is a plain ORDER BY rather than a CASE.
    // `position` is the tiebreak in both cases, so a page boundary is stable.
    const rows = await this.database.db.select().from(campaignContacts)
      .where(where)
      .orderBy(
        ...(query.sortBy === "status"
          ? [asc(campaignContacts.status), asc(campaignContacts.position)]
          : [asc(campaignContacts.position)]),
      )
      .limit(query.limit)
      .offset((query.page - 1) * query.limit);

    return {
      results: options.includeVariables
        ? rows.map((row) => presentDashboardCampaignContact(row, campaign.targetKind))
        : rows.map(presentCampaignContact),
      metadata: paginationMeta({ itemsPerPage: query.limit, totalItems: total, currentPage: query.page }),
    };
  }

  /**
   * Per-status contact counts for a page of campaigns, in one query.
   *
   * Index-only against `campaign_contacts (campaign_id, status)`. The alternative -- a count
   * per campaign per status -- is thirty round trips for a five-campaign page, which is why
   * `includeCounters` would otherwise have had to stay off.
   */
  async contactCounters(campaignIds: string[]): Promise<Map<string, CampaignContactCounters>> {
    const result = new Map<string, CampaignContactCounters>();
    if (campaignIds.length === 0) return result;

    const rows = await this.database.db.select({
      campaignId: campaignContacts.campaignId,
      status: campaignContacts.status,
      total: sql<number>`count(*)::int`,
    }).from(campaignContacts)
      .where(inArray(campaignContacts.campaignId, campaignIds))
      .groupBy(campaignContacts.campaignId, campaignContacts.status);

    for (const id of campaignIds) result.set(id, emptyContactCounters());
    for (const row of rows) {
      const counters = result.get(row.campaignId);
      if (!counters) continue;
      switch (row.status) {
        case "contact.pending": counters.pending = row.total; break;
        case "contact.dispatched": counters.dispatched = row.total; break;
        case "contact.completed": counters.completed = row.total; break;
        case "contact.failed": counters.failed = row.total; break;
        case "contact.skipped": counters.skipped = row.total; break;
        case "contact.predial-failed": counters.predialFailed = row.total; break;
      }
    }
    return result;
  }

  /**
   * Dialed and connected, for a page of campaigns, in one query.
   *
   * `dialed` counts contacts that produced a Call -- a Call existing is exactly what "we
   * actually dialed this person" means, and it is why skipped and pre-dial-failed contacts
   * cannot be counted however they are later interpreted.
   *
   * `connected` counts the ones a HUMAN answered. It is derived from the Call's own
   * `startedAt` -- set when a Call reaches in-progress, which happens on answer -- minus the
   * ones whose ended reason says a machine took it. Voicemail is a completed dialed call and
   * is deliberately not a connection: counting it would inflate every pickup rate on the
   * platform, and pickup rate is a number people make spending decisions with.
   */
  async callMetrics(campaignIds: string[]): Promise<Map<string, CampaignCallMetrics>> {
    const result = new Map<string, CampaignCallMetrics>();
    if (campaignIds.length === 0) return result;
    for (const id of campaignIds) result.set(id, { dialed: 0, connected: 0, voicemail: 0 });

    // Both counters read the Call's OBSERVED answer classification (migration 0083), never its
    // ended reason. The ended reason is prose the platform renames freely; deriving analytics
    // from a substring search over it meant a rename could silently move a customer's numbers.
    //
    // `connected` is an answered call that was not observed to be a machine. A call nobody ran
    // detection on still counts, because "answered" is authoritative on its own and refusing to
    // count it would report zero pick-ups on every deployment without AMD. What it will never
    // do is count a call something positively identified as a machine.
    //
    // `voicemail` is only ever a positive machine observation. It stays at zero where no
    // detector runs rather than guessing, which is the honest reading of "we did not look".
    const rows = await this.database.db.select({
      campaignId: campaignContacts.campaignId,
      dialed: sql<number>`count(*)::int`,
      connected: sql<number>`count(*) FILTER (
        WHERE ${calls.startedAt} IS NOT NULL
          AND ${calls.answerKind} IS DISTINCT FROM 'machine'
      )::int`,
      voicemail: sql<number>`count(*) FILTER (
        WHERE ${calls.answerKind} = 'machine'
      )::int`,
    }).from(campaignContacts)
      .innerJoin(calls, eq(calls.id, campaignContacts.callId))
      .where(inArray(campaignContacts.campaignId, campaignIds))
      .groupBy(campaignContacts.campaignId);

    for (const row of rows) {
      result.set(row.campaignId, { dialed: row.dialed, connected: row.connected, voicemail: row.voicemail });
    }
    return result;
  }

  /* ---------------------------------------------------------------- */
  /* Cancel and archive                                                */
  /* ---------------------------------------------------------------- */

  /**
   * Cancel a campaign. Final, and deliberately narrow in what it stops.
   *
   * Contacts that have not crossed the Call-creation boundary will never produce one: the
   * dispatch path re-reads and re-locks the campaign inside the same transaction as the Call
   * insert, so a committed cancellation is visible to every dispatch that has not already
   * committed. That is what makes the race have exactly two outcomes -- cancel wins and no
   * Call exists, or the Call commit wins and that contact has exactly one Call -- with no
   * third.
   *
   * Calls already placed CONTINUE. Cancelling a campaign is a statement about future dialing,
   * not an instruction to hang up on people who are mid-conversation.
   */
  async cancel(orgId: string, id: string, context: CreateContext): Promise<PublicCampaignSummary> {
    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(campaigns)
        .where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, id))).limit(1).for("update");
      if (!row) throw Errors.notFound("campaign");

      // Idempotent: cancelling an already-cancelled campaign is the caller getting what they
      // asked for, not a conflict.
      if (row.status === "cancelled") return presentCampaignSummary(row);
      assertCampaignTransition(row.status, "cancelled");

      const now = await databaseAuthorityNow(tx);
      const endedReason = cancellationEndedReason(row.status);
      const [updated] = await tx.update(campaigns).set({
        status: "cancelled",
        endedReason,
        cancelledAt: now,
        endedAt: now,
        updatedAt: now,
      }).where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, id))).returning();
      if (!updated) throw Errors.notFound("campaign");

      await this.recordTransitionTx(tx, orgId, id, row.status, "cancelled", "campaign.cancelled", context, now, {});
      await emitPlatformEvent(tx, {
        orgId,
        type: "campaign.cancelled",
        aggregateId: id,
        payload: { campaignId: id, fromStatus: row.status, endedReason },
        createdAt: now,
      });
      await this.enqueueServerMessageTx(tx, updated, "campaign.cancelled", null, {
        campaignId: id,
        status: "cancelled",
        endedReason,
      }, now);
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: actor(context).actorType,
        actorId: actor(context).actorId,
        action: "campaign.cancel",
        resourceType: "campaign",
        resourceId: id,
        requestId: context.requestId,
        metadata: { fromStatus: row.status, endedReason },
        createdAt: now,
      });
      return presentCampaignSummary(updated);
    });
  }

  /**
   * Soft-archive. `DELETE /v2/campaign/:id` never deletes anything.
   *
   * Contacts, Call links, transitions, events and the data the metrics are computed from all
   * survive: a campaign is the record of ten thousand real phone calls, and a customer
   * tidying their list must not destroy the evidence of what was said to whom.
   *
   * An active campaign is cancelled first, in the SAME transaction, so there is no instant in
   * which a campaign is archived and still dispatching.
   */
  async archive(orgId: string, id: string, context: CreateContext): Promise<PublicCampaignSummary> {
    return this.database.db.transaction(async (tx) => {
      const [row] = await tx.select().from(campaigns)
        .where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, id))).limit(1).for("update");
      if (!row) throw Errors.notFound("campaign");
      if (row.status === "archived") return presentCampaignSummary(row);

      const now = await databaseAuthorityNow(tx);
      const active = row.status === "scheduled" || row.status === "in-progress";
      const endedReason = active ? cancellationEndedReason(row.status) : row.endedReason;

      const [updated] = await tx.update(campaigns).set({
        status: "archived",
        archivedAt: now,
        ...(active
          ? { endedReason, cancelledAt: now, endedAt: row.endedAt ?? now }
          : {}),
        updatedAt: now,
      }).where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, id))).returning();
      if (!updated) throw Errors.notFound("campaign");

      if (active) {
        await emitPlatformEvent(tx, {
          orgId,
          type: "campaign.cancelled",
          aggregateId: id,
          payload: { campaignId: id, fromStatus: row.status, endedReason, viaArchive: true },
          createdAt: now,
        });
        await this.enqueueServerMessageTx(tx, updated, "campaign.cancelled", null, {
          campaignId: id, status: "cancelled", endedReason,
        }, now);
      }

      await this.recordTransitionTx(tx, orgId, id, row.status, "archived", "campaign.archived", context, now, {});
      await emitPlatformEvent(tx, {
        orgId,
        type: "campaign.archived",
        aggregateId: id,
        payload: { campaignId: id, fromStatus: row.status },
        createdAt: now,
      });
      await this.enqueueServerMessageTx(tx, updated, "campaign.archived", null, {
        campaignId: id, status: "archived",
      }, now);
      await tx.insert(auditEvents).values({
        id: newId("audit"),
        orgId,
        actorType: actor(context).actorType,
        actorId: actor(context).actorId,
        action: "campaign.archive",
        resourceType: "campaign",
        resourceId: id,
        requestId: context.requestId,
        metadata: { fromStatus: row.status, cancelledFirst: active },
        createdAt: now,
      });
      return presentCampaignSummary(updated);
    });
  }

  /* ---------------------------------------------------------------- */
  /* Shared writes                                                     */
  /* ---------------------------------------------------------------- */

  private async recordTransitionTx(
    tx: any,
    orgId: string,
    campaignId: string,
    from: CampaignRow["status"],
    to: CampaignRow["status"],
    reason: string,
    context: CreateContext,
    now: Date,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const [{ nextSequence = 2 } = { nextSequence: 2 }] = await tx.select({
      nextSequence: sql<number>`coalesce(max(${campaignStateTransitions.sequence}), 0)::int + 1`,
    }).from(campaignStateTransitions).where(eq(campaignStateTransitions.campaignId, campaignId));

    await tx.insert(campaignStateTransitions).values({
      id: newId("campaignTransition"),
      orgId,
      campaignId,
      sequence: nextSequence,
      fromStatus: from,
      toStatus: to,
      reason,
      actorType: actor(context).actorType,
      actorId: actor(context).actorId,
      metadata,
      createdAt: now,
    });
  }

  /**
   * Queue one campaign serverMessage, in the caller's transaction.
   *
   * A campaign that did not select this type, or that has no destination, still gets a row --
   * marked `suppressed`. Recording the decision rather than dropping it silently is what
   * makes "why did I not receive contact.skipped" answerable from data instead of from
   * absence.
   *
   * The selection is read from the campaign ROW, which is frozen configuration, so a message
   * emitted hours after launch uses the selection made at launch rather than whatever a
   * global default has become.
   */
  async enqueueServerMessageTx(
    tx: any,
    campaign: CampaignRow,
    messageType: CampaignServerMessage,
    contactId: string | null,
    payload: Record<string, unknown>,
    now: Date,
  ): Promise<void> {
    const stored = readStoredCampaignServer(campaign.server);
    const selected = campaign.serverMessagesSelected
      && (campaign.serverMessages as string[]).includes(messageType);
    const deliverable = stored.url !== "" && selected;

    await tx.insert(campaignServerMessages).values({
      id: newId("campaignServerMessage"),
      orgId: campaign.orgId,
      campaignId: campaign.id,
      messageType,
      contactId,
      payload: { ...payload, timestamp: now.getTime() },
      state: deliverable ? ("pending" as const) : ("suppressed" as const),
      // maxRetries counts retries after the first request; the outbox stores total attempts.
      maxAttempts: 1 + (stored.backoffPlan?.maxRetries ?? 0),
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    });
  }

  /* ---------------------------------------------------------------- */
  /* Idempotency                                                       */
  /* ---------------------------------------------------------------- */

  private parseIdempotencyKey(raw: string): string {
    try {
      return validateIdempotencyKey(raw);
    } catch (cause) {
      throw Errors.validation({
        idempotencyKey: cause instanceof Error ? cause.message : "Invalid Idempotency-Key.",
      });
    }
  }

  private async readIdempotencyReplay(
    orgId: string,
    route: string,
    key: string,
    hash: string,
    race = false,
  ): Promise<PublicCampaignSummary | undefined> {
    const [row] = await this.database.db.select().from(idempotencyKeys).where(and(
      eq(idempotencyKeys.orgId, orgId),
      eq(idempotencyKeys.route, route),
      eq(idempotencyKeys.key, key),
      sql`${idempotencyKeys.expiresAt} > clock_timestamp()`,
    )).limit(1);
    if (!row) return undefined;
    if (row.requestHash !== hash) {
      throw Errors.conflict(
        "IDEMPOTENCY_KEY_REUSED",
        "Idempotency-Key was already used with a different Campaign request.",
      );
    }
    if (row.responseStatus === 201 && row.responseBody) {
      return row.responseBody as PublicCampaignSummary;
    }
    throw Errors.conflict(
      race ? "IDEMPOTENCY_REQUEST_IN_PROGRESS" : "IDEMPOTENCY_REQUEST_IN_PROGRESS",
      race
        ? "A request with this Idempotency-Key is still being committed. Retry the same request."
        : "A request with this Idempotency-Key is already in progress.",
    );
  }
}
