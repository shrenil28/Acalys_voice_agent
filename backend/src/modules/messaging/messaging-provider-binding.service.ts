import { createHash } from "node:crypto";
import { Injectable, Logger } from "@nestjs/common";
import { and, eq, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { lockTextKeys, messagingEndpointRouteOperationKey, messagingProviderBindingOperationKey } from "../../common/db/advisory-lock.js";
import { Database } from "../../common/db/database.js";
import { isPostgresConstraint } from "../../common/db/postgres-error.js";
import { messagingEndpoints, messagingProviderBindings } from "../../common/db/schema.js";
import { ApiError } from "../../common/errors/api-error.js";
import { newId } from "../../common/security/ids.js";
import { env } from "../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import {
  MessagingBindingAmbiguousError, MessagingBindingRefusedError, MessagingBindingUnavailableError, messagingBindingName,
  type MessagingBindingPort, type MessagingBindingSpec,
} from "./messaging-binding.port.js";
import { endpointCapabilities, endpointRef } from "./messaging-endpoints.js";
import type { MessagingEndpointRef } from "./sms-domain.js";
import type { SmsProviderAdapter } from "./sms-provider-adapter.js";
import { SmsProviderRegistry } from "./sms-provider-registry.js";

type BindingRow = typeof messagingProviderBindings.$inferSelect;
type Insert = typeof messagingProviderBindings.$inferInsert;
type Changes = { [Column in keyof Insert]?: Insert[Column] | SQL };

/**
 * Where a binding lets outbound texts go: the countries Acalys implements a sender's policy for over
 * a provider that routes by binding (the United States, and Canada, which US toll-free senders
 * reach). A provider-side guard under Acalys' own destination and compliance checks, never instead
 * of them.
 */
export const MESSAGING_BINDING_DESTINATIONS: readonly string[] = ["CA", "US"];

/** How long a confirmed assignment is trusted before it is read back again. */
const ROUTE_RECHECK_MS = 6 * 60 * 60_000;
/** How long a ready binding is trusted before it is read back again. */
const BINDING_RECHECK_MS = 12 * 60 * 60_000;

export type BindingOutcome =
  | { readonly kind: "ready"; readonly bindingId: string }
  | { readonly kind: "degraded"; readonly bindingId: string; readonly code: string }
  | { readonly kind: "failed"; readonly bindingId: string; readonly code: string; readonly retryable: boolean }
  | { readonly kind: "absent" };

export type RouteOutcome = "confirmed" | "pending" | "failed" | "removed" | "unchanged" | "not_applicable";

class PassFailure extends Error {
  constructor(public readonly code: string, public readonly retryable: boolean) {
    super(code);
  }
}

function classify(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof PassFailure) return { code: error.code, retryable: error.retryable };
  if (error instanceof MessagingBindingUnavailableError) return { code: "provider_unavailable", retryable: true };
  if (error instanceof MessagingBindingAmbiguousError) return { code: "binding_ambiguous", retryable: false };
  if (error instanceof MessagingBindingRefusedError) return { code: error.code, retryable: false };
  return { code: "binding_reconcile_failed", retryable: true };
}

/**
 * The messaging bindings Acalys owns in provider accounts, and every sender's assignment to its
 * account's binding (SMS phase 3B; today a provider's messaging profile). Generic: what a binding is,
 * and how a sender is assigned, is the adapter's (`SmsProviderAdapter.bindings`); which providers
 * need one is their capability (`inboundRouting: "provider_binding"`).
 *
 * The carrier application's discipline: every pass OBSERVES first (by the adopted id, else by the
 * owned name) and creates only what it has just seen to be absent, so a create whose answer was
 * lost is adopted on the next pass and never duplicated; two with the owned name stop for a person.
 * Settings and assignments are read back after every write: `ready` and `confirmed` are written
 * only on evidence. A provider that cannot be asked changes nothing -- a confirmed sender stays
 * confirmed until a read-back says otherwise, and an unconfirmed one stays unable to send.
 */
@Injectable()
export class MessagingProviderBindingService {
  private readonly logger = new Logger("MessagingProviderBinding");

  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
    private readonly providers: SmsProviderRegistry,
  ) {}

  /** The adapter of a provider that routes inbound texts through a binding, or null. */
  private bindingAdapter(provider: string): SmsProviderAdapter | null {
    if (!this.providers.has(provider)) return null;
    const adapter = this.providers.get(provider);
    return adapter.bindings && adapter.bindingWebhookPath && adapter.bindingSettingsVersion ? adapter : null;
  }

  /** Whether this endpoint's provider (for its country and class) routes inbound texts by binding. */
  routesByBinding(endpoint: MessagingEndpointRef): boolean {
    return this.bindingAdapter(endpoint.provider) !== null
      && endpointCapabilities(this.providers, endpoint).inboundRouting === "provider_binding";
  }

  /** The account's live binding, created locally (nothing on the provider yet) when absent. */
  async ensureForAccount(orgId: string, provider: string, accountId: string): Promise<BindingRow> {
    const live = await this.live(accountId);
    if (live) return live;
    const id = newId("messagingProviderBinding");
    try {
      const [row] = await this.database.db.insert(messagingProviderBindings).values({
        id, orgId, provider, telephonyProviderAccountId: accountId, bindingType: "messaging_profile", desiredRevision: "unresolved",
      }).returning();
      return row!;
    } catch (error) {
      if (isPostgresConstraint(error, "23505", "messaging_provider_bindings_live_idx")) {
        const winner = await this.live(accountId);
        if (winner) return winner;
      }
      throw error;
    }
  }

  /** The binding a webhook path names, while it exists. */
  async bindingById(bindingId: string): Promise<BindingRow | null> {
    if (!/^mpb_[0-9a-z]{26}$/.test(bindingId)) return null;
    const [row] = await this.database.db.select().from(messagingProviderBindings)
      .where(and(eq(messagingProviderBindings.id, bindingId), isNull(messagingProviderBindings.deletedAt))).limit(1);
    return row ?? null;
  }

  /** Converge one binding: observe, create or correct what is missing, read back. */
  async converge(bindingId: string): Promise<BindingOutcome> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [messagingProviderBindingOperationKey(bindingId)]);
      const [row] = await this.database.db.select().from(messagingProviderBindings).where(eq(messagingProviderBindings.id, bindingId)).limit(1);
      if (!row || row.deletedAt) return { kind: "absent" as const };
      try {
        const adapter = this.bindingAdapter(row.provider);
        if (!adapter) throw new PassFailure("binding_adapter_unavailable", false);
        const spec = this.spec(row, adapter);
        const revision = this.revision(row.provider, adapter, spec);
        if (revision !== row.desiredRevision) {
          await this.update(row.id, { desiredRevision: revision, ...(row.status === "ready" ? { status: "provisioning" as const } : {}) });
        }
        const port = await this.port(row, adapter);

        let observed = await this.observe(port, row, spec);
        if (observed && observed.drift.length === 0 && row.status === "ready" && row.observedRevision === revision) {
          await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
          return { kind: "ready" as const, bindingId: row.id };
        }
        await this.update(row.id, { status: "provisioning", failureCode: null });
        if (!observed) {
          const { remoteId } = await port.create(spec);
          // Recorded before anything else can fail, so a later failure cannot orphan it.
          await this.update(row.id, { remoteId });
          observed = await port.get(remoteId, spec);
          if (!observed) throw new PassFailure("binding_not_observable", true);
        } else {
          if (row.remoteId !== observed.remoteId) await this.update(row.id, { remoteId: observed.remoteId });
          if (observed.drift.length > 0) {
            await port.update(observed.remoteId, spec);
            observed = await port.get(observed.remoteId, spec);
            if (!observed) throw new PassFailure("binding_not_observable", true);
          }
        }
        if (observed.drift.length > 0) {
          const code = `drift:${observed.drift[0]}`;
          await this.update(row.id, { status: "degraded", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
          return { kind: "degraded" as const, bindingId: row.id, code };
        }
        await this.update(row.id, { status: "ready", observedRevision: revision, failureCode: null, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "ready" as const, bindingId: row.id };
      } catch (error) {
        const { code, retryable } = classify(error);
        // Unreachable says nothing about the binding: a ready one stays ready.
        if (code === "provider_unavailable" && row.status === "ready") {
          await this.update(row.id, { lastReconciledAt: sql`clock_timestamp()` });
          return { kind: "failed" as const, bindingId: row.id, code, retryable };
        }
        await this.update(row.id, { status: "failed", failureCode: code, lastReconciledAt: sql`clock_timestamp()` });
        return { kind: "failed" as const, bindingId: row.id, code, retryable };
      }
    });
  }

  /**
   * Put an active sender on its account's binding and confirm it by read-back; or, for a sender
   * that was turned off, take it off Acalys' binding (only Acalys' -- a binding someone else put it
   * on stays). Serialized per endpoint.
   */
  async convergeEndpoint(endpointId: string): Promise<RouteOutcome> {
    return this.database.db.transaction(async (tx) => {
      await lockTextKeys(tx, [messagingEndpointRouteOperationKey(endpointId)]);
      const [row] = await this.database.db.select().from(messagingEndpoints).where(eq(messagingEndpoints.id, endpointId)).limit(1);
      if (!row) return "not_applicable" as const;
      const endpoint = endpointRef(row);
      if (endpoint.kind !== "e164" || !this.bindingAdapter(endpoint.provider)) return "not_applicable" as const;
      return endpoint.active ? this.assign(endpoint) : this.release(endpoint);
    });
  }

  private async assign(endpoint: MessagingEndpointRef): Promise<RouteOutcome> {
    if (!this.routesByBinding(endpoint)) return "not_applicable";
    const fail = (code: string) => this.setRoute(endpoint, { status: "failed", failureCode: code });
    if (!endpoint.providerAccountId) {
      await fail("provider_account_required");
      return "failed";
    }
    const adapter = this.bindingAdapter(endpoint.provider)!;
    const binding = await this.ensureForAccount(endpoint.orgId, endpoint.provider, endpoint.providerAccountId);
    if (binding.orgId !== endpoint.orgId) {
      await fail("binding_account_mismatch");
      return "failed";
    }
    if (!(await this.bindingReady(binding, adapter))) {
      const outcome = await this.converge(binding.id);
      if (outcome.kind !== "ready") {
        if (endpoint.inboundRouteStatus !== "confirmed") await this.setRoute(endpoint, { status: "pending", failureCode: "binding_not_ready" });
        return endpoint.inboundRouteStatus === "confirmed" ? "unchanged" : "pending";
      }
    }
    const [ready] = await this.database.db.select().from(messagingProviderBindings).where(eq(messagingProviderBindings.id, binding.id)).limit(1);
    if (!ready?.remoteId) return "pending";
    try {
      const port = await this.port(ready, adapter);
      let sender = await port.observeSender(endpoint.address);
      if (!sender) {
        await fail("sender_not_in_account");
        return "failed";
      }
      if (sender.bindingRemoteId !== ready.remoteId) {
        await port.assignSender(sender.resourceId, ready.remoteId);
        // Read back: a write that "succeeded" is not evidence.
        sender = await port.observeSender(endpoint.address);
      }
      if (!sender || sender.bindingRemoteId !== ready.remoteId) {
        await fail("assignment_not_applied");
        return "failed";
      }
      const changed = await this.setRoute(endpoint, {
        status: "confirmed", failureCode: null, bindingId: ready.id, resourceId: sender.resourceId,
      });
      return changed ? "confirmed" : "unchanged";
    } catch (error) {
      const { code } = classify(error);
      // Unreachable: nothing is known. A confirmed sender stays confirmed; an unconfirmed one stays unable to send.
      if (code === "provider_unavailable") {
        await this.touchRoute(endpoint);
        return "unchanged";
      }
      await fail(code);
      return "failed";
    }
  }

  private async release(endpoint: MessagingEndpointRef): Promise<RouteOutcome> {
    if (endpoint.inboundRouteStatus !== "confirmed" || !endpoint.providerBindingId || !endpoint.providerAccountId) return "unchanged";
    const adapter = this.bindingAdapter(endpoint.provider)!;
    const [binding] = await this.database.db.select().from(messagingProviderBindings)
      .where(eq(messagingProviderBindings.id, endpoint.providerBindingId)).limit(1);
    try {
      if (binding?.remoteId) {
        const port = await this.port(binding, adapter);
        const sender = await port.observeSender(endpoint.address);
        if (sender && sender.bindingRemoteId === binding.remoteId) {
          await port.assignSender(sender.resourceId, null);
          const after = await port.observeSender(endpoint.address);
          if (after && after.bindingRemoteId === binding.remoteId) {
            await this.touchRoute(endpoint);
            return "unchanged";
          }
        }
      }
      await this.database.db.update(messagingEndpoints).set({
        inboundRouteStatus: "removed", inboundRouteFailureCode: null, providerBindingId: null,
        inboundRouteCheckedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()`,
      }).where(and(eq(messagingEndpoints.id, endpoint.id), eq(messagingEndpoints.active, false)));
      return "removed";
    } catch {
      await this.touchRoute(endpoint);
      return "unchanged";
    }
  }

  /**
   * One sweep on the telephony worker's tick: bindings that are due or not ready, then senders
   * whose assignment is unconfirmed or due a read-back, then senders turned off whose route is
   * still Acalys'. Never throws for one bad row.
   */
  async sweep(limit = 25): Promise<{ bindings: number; endpoints: number; failed: number }> {
    const counts = { bindings: 0, endpoints: 0, failed: 0 };
    const providers = this.providers.list().filter((adapter) => this.bindingAdapter(adapter.provider)).map((adapter) => adapter.provider);
    if (providers.length === 0 || env().TELEPHONY_PUBLIC_BASE_URL === "") return counts;
    const bindings = await this.database.db.select({ id: messagingProviderBindings.id }).from(messagingProviderBindings).where(and(
      isNull(messagingProviderBindings.deletedAt),
      or(
        ne(messagingProviderBindings.status, "ready"),
        isNull(messagingProviderBindings.lastReconciledAt),
        lt(messagingProviderBindings.lastReconciledAt, sql`clock_timestamp() - make_interval(secs => ${BINDING_RECHECK_MS / 1000})`),
      ),
    )).orderBy(sql`${messagingProviderBindings.lastReconciledAt} ASC NULLS FIRST`).limit(limit);
    for (const binding of bindings) {
      const outcome = await this.converge(binding.id).catch(() => null);
      if (outcome && outcome.kind !== "failed") counts.bindings += 1;
      else counts.failed += 1;
    }
    const endpoints = await this.database.db.select({ id: messagingEndpoints.id }).from(messagingEndpoints).where(and(
      inArray(messagingEndpoints.provider, providers),
      eq(messagingEndpoints.kind, "e164"),
      or(
        and(eq(messagingEndpoints.active, true), or(
          ne(messagingEndpoints.inboundRouteStatus, "confirmed"),
          isNull(messagingEndpoints.inboundRouteCheckedAt),
          lt(messagingEndpoints.inboundRouteCheckedAt, sql`clock_timestamp() - make_interval(secs => ${ROUTE_RECHECK_MS / 1000})`),
        )),
        and(eq(messagingEndpoints.active, false), eq(messagingEndpoints.inboundRouteStatus, "confirmed"), isNotNull(messagingEndpoints.providerBindingId)),
      ),
      // A sender that failed for a reason a person must fix is retried, but not on every tick.
      or(
        ne(messagingEndpoints.inboundRouteStatus, "failed"),
        isNull(messagingEndpoints.inboundRouteCheckedAt),
        lt(messagingEndpoints.inboundRouteCheckedAt, sql`clock_timestamp() - interval '30 minutes'`),
      ),
    )).orderBy(sql`${messagingEndpoints.inboundRouteCheckedAt} ASC NULLS FIRST`).limit(limit);
    for (const endpoint of endpoints) {
      try {
        await this.convergeEndpoint(endpoint.id);
        counts.endpoints += 1;
      } catch (error) {
        counts.failed += 1;
        this.logger.warn({ event: "messaging_route_converge_failed", endpointId: endpoint.id, code: error instanceof ApiError ? error.code : "error" });
      }
    }
    return counts;
  }

  /** On a customer's request: read one sender's route back now. */
  async reconcileEndpointNow(orgId: string, endpointId: string): Promise<RouteOutcome> {
    const [row] = await this.database.db.select({ id: messagingEndpoints.id }).from(messagingEndpoints)
      .where(and(eq(messagingEndpoints.orgId, orgId), eq(messagingEndpoints.id, endpointId))).limit(1);
    if (!row) throw new ApiError(404, "SMS_ENDPOINT_NOT_FOUND", "No such messaging endpoint in this organization.");
    return this.convergeEndpoint(row.id);
  }

  /** The organization's bindings, for the API: identity and state, never the provider's settings. */
  async listForOrg(orgId: string) {
    const rows = await this.database.db.select().from(messagingProviderBindings)
      .where(and(eq(messagingProviderBindings.orgId, orgId), isNull(messagingProviderBindings.deletedAt))).limit(100);
    return {
      items: rows.map((row) => ({
        id: row.id, provider: row.provider, providerAccountId: row.telephonyProviderAccountId, type: row.bindingType,
        status: row.status, failureCode: row.failureCode, lastReconciledAt: row.lastReconciledAt?.toISOString() ?? null,
      })),
    };
  }

  // ---------------------------------------------------------------------------------------------

  private spec(row: Pick<BindingRow, "id">, adapter: SmsProviderAdapter): MessagingBindingSpec {
    const base = env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/+$/, "");
    if (base === "") throw new PassFailure("telephony_public_base_url_unset", false);
    return {
      name: messagingBindingName(row.id),
      webhookUrl: `${base}${adapter.bindingWebhookPath!(row.id)}`,
      allowedDestinations: MESSAGING_BINDING_DESTINATIONS,
    };
  }

  private revision(provider: string, adapter: SmsProviderAdapter, spec: MessagingBindingSpec): string {
    return createHash("sha256").update(JSON.stringify([
      "messaging-binding.v1", provider, adapter.bindingSettingsVersion, spec.name, spec.webhookUrl, spec.allowedDestinations,
    ]), "utf8").digest("hex");
  }

  /** Ready for THIS deployment now: recomputed from the current URL, never trusted. */
  private async bindingReady(row: BindingRow, adapter: SmsProviderAdapter): Promise<boolean> {
    if (row.status !== "ready" || !row.remoteId) return false;
    try {
      return row.observedRevision === this.revision(row.provider, adapter, this.spec(row, adapter));
    } catch {
      return false;
    }
  }

  /** By the adopted id first; an id that no longer resolves leaves the owned name as the only claim. */
  private async observe(port: MessagingBindingPort, row: BindingRow, spec: MessagingBindingSpec) {
    if (row.remoteId) {
      const byId = await port.get(row.remoteId, spec);
      if (byId) return byId;
      await this.update(row.id, { remoteId: null, ...(row.status === "ready" || row.status === "degraded" ? { status: "provisioning" as const } : {}) });
    }
    return port.find(spec);
  }

  private async port(row: Pick<BindingRow, "orgId" | "provider" | "telephonyProviderAccountId">, adapter: SmsProviderAdapter): Promise<MessagingBindingPort> {
    const resolved = await this.credentials.resolveAccount(row.orgId, row.provider, row.telephonyProviderAccountId).catch(() => null);
    if (!resolved) throw new PassFailure("provider_credentials_unavailable", false);
    return adapter.bindings!(resolved.credentials);
  }

  private async live(accountId: string): Promise<BindingRow | undefined> {
    const [row] = await this.database.db.select().from(messagingProviderBindings).where(and(
      eq(messagingProviderBindings.telephonyProviderAccountId, accountId),
      isNull(messagingProviderBindings.deletedAt),
      isNull(messagingProviderBindings.deprovisionRequestedAt),
    )).limit(1);
    return row;
  }

  private async update(bindingId: string, values: Changes): Promise<void> {
    await this.database.db.update(messagingProviderBindings).set({ ...values, updatedAt: sql`clock_timestamp()` })
      .where(eq(messagingProviderBindings.id, bindingId));
  }

  /**
   * Record what was read back -- only while the endpoint is still the sender it was when the pass
   * began (same provider, account and address, still on). A sender re-pointed meanwhile is a
   * different sender, and its route starts over.
   */
  private async setRoute(endpoint: MessagingEndpointRef, route: {
    status: "pending" | "confirmed" | "failed"; failureCode: string | null; bindingId?: string; resourceId?: string;
  }): Promise<boolean> {
    const updated = await this.database.db.update(messagingEndpoints).set({
      inboundRouteStatus: route.status,
      inboundRouteFailureCode: route.failureCode,
      ...(route.status === "confirmed" ? { providerBindingId: route.bindingId!, inboundRouteResourceId: route.resourceId! } : {}),
      ...(route.status === "failed" ? { providerBindingId: null } : {}),
      inboundRouteCheckedAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    }).where(and(
      eq(messagingEndpoints.id, endpoint.id),
      eq(messagingEndpoints.active, true),
      eq(messagingEndpoints.provider, endpoint.provider),
      eq(messagingEndpoints.address, endpoint.address),
      endpoint.providerAccountId ? eq(messagingEndpoints.telephonyProviderAccountId, endpoint.providerAccountId) : isNull(messagingEndpoints.telephonyProviderAccountId),
    )).returning({ id: messagingEndpoints.id });
    return updated.length > 0 && endpoint.inboundRouteStatus !== route.status;
  }

  private async touchRoute(endpoint: MessagingEndpointRef): Promise<void> {
    await this.database.db.update(messagingEndpoints).set({ inboundRouteCheckedAt: sql`clock_timestamp()` })
      .where(eq(messagingEndpoints.id, endpoint.id));
  }
}
