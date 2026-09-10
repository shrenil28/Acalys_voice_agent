import { createHmac } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { databaseAuthorityNow } from "../../common/db/authority-time.js";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import {
  campaignServerHeaders,
  campaignServerMessageDeliveries,
  campaignServerMessages,
  campaigns,
} from "../../common/db/schema.js";
import { isSafeHttpFieldName, isSafeHttpFieldValue } from "../../common/security/outbound-http.js";
import { newId } from "../../common/security/ids.js";
import { WEBHOOK_SENDER, type WebhookDeliveryResult, type WebhookSender } from "../webhooks/webhook-sender.js";
import { organizationSigningSecret } from "../webhooks/webhook-signing.js";
import { ServerAuthError, ServerAuthService } from "../credentials/server-auth.service.js";
import { campaignServerHeaderAad } from "./campaign-secret-aad.js";
import { readStoredCampaignServer, type CampaignBackoffPlan } from "./campaign-server.schemas.js";

const DELIVERY_LEASE_MS = 60_000;
const MAX_BACKOFF_MS = 300_000;

export function campaignBackoffDelayMs(plan: CampaignBackoffPlan, attempt: number): number {
  const multiplier = plan.type === "exponential" ? 2 ** Math.max(0, attempt - 1) : 1;
  return Math.min(MAX_BACKOFF_MS, plan.baseDelaySeconds * 1000 * multiplier);
}

function serverAuthIsRetryable(error: ServerAuthError): boolean {
  return error.code === "oauth_token_unavailable";
}

/**
 * Delivery for path A: per-campaign serverMessages.
 *
 * ## Why this is not the organization webhook publisher
 *
 * That publisher resolves its destination and its audience from CURRENT organization and
 * Assistant configuration, and from a subscription list. This one resolves neither: a
 * campaign's destination and message selection were frozen onto it at launch, and must keep
 * meaning what they meant then however the org's defaults move afterwards. Routing campaigns
 * through that publisher would mean teaching it a second, contradictory destination policy.
 *
 * What IS shared is everything security-critical: the same hardened sender, the same SSRF
 * validation and connection pinning, the same organization signing secret -- so a customer
 * verifies every request Acalys makes to them exactly one way.
 *
 * ## At-least-once, with stable identity
 *
 * A message row is written in the same commit as the state change it reports, so nothing is
 * lost and nothing is announced for a change that rolled back. Delivery may repeat; the
 * message ID is stable across every attempt so a receiver can deduplicate. State mutation
 * stays exactly-once -- that is the half that is not negotiable.
 */
@Injectable()
export class CampaignServerMessagePublisher {
  private readonly logger = new Logger(CampaignServerMessagePublisher.name);

  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    @Inject(WEBHOOK_SENDER) private readonly sender: WebhookSender,
    private readonly serverAuth: ServerAuthService,
  ) {}

  async publishBatch(workerId: string, limit = 50): Promise<{ published: number; failed: number }> {
    const claimed = await this.claim(workerId, limit);
    let published = 0;
    let failed = 0;
    for (const message of claimed) {
      if (await this.deliver(message)) published += 1;
      else failed += 1;
    }
    return { published, failed };
  }

  /**
   * Take ownership of deliverable messages.
   *
   * Claimed inside one transaction with `FOR UPDATE SKIP LOCKED`, then moved to `delivering`
   * with a lease. The lease is what returns a message if this process dies mid-request; the
   * SKIP LOCKED is what lets several workers share the queue without blocking each other.
   */
  private async claim(workerId: string, limit: number) {
    return this.database.db.transaction(async (tx) => {
      const rows = await tx.select().from(campaignServerMessages)
        .where(and(
          inArray(campaignServerMessages.state, ["pending", "failed"]),
          sql`${campaignServerMessages.nextAttemptAt} <= clock_timestamp()`,
          sql`${campaignServerMessages.attempts} < ${campaignServerMessages.maxAttempts}`,
        ))
        .orderBy(asc(campaignServerMessages.nextAttemptAt), asc(campaignServerMessages.id))
        .limit(limit)
        .for("update", { skipLocked: true });

      if (rows.length === 0) return [];
      const now = await databaseAuthorityNow(tx);
      await tx.update(campaignServerMessages).set({
        state: "delivering",
        workerId,
        leaseExpiresAt: new Date(now.getTime() + DELIVERY_LEASE_MS),
        attempts: sql`${campaignServerMessages.attempts} + 1`,
        updatedAt: now,
      }).where(inArray(campaignServerMessages.id, rows.map((row) => row.id)));

      return rows.map((row) => ({ ...row, attempts: row.attempts + 1 }));
    });
  }

  private async deliver(message: typeof campaignServerMessages.$inferSelect): Promise<boolean> {
    const [campaign] = await this.database.db.select().from(campaigns)
      .where(eq(campaigns.id, message.campaignId)).limit(1);
    if (!campaign) return this.finalize(message, "dead_letter", null, "campaign_missing");

    const stored = readStoredCampaignServer(campaign.server);
    if (stored.url === "") return this.finalize(message, "dead_letter", null, "no_destination");

    // The envelope. `id` is stable across every attempt, which is what makes at-least-once
    // delivery deduplicable by the receiver.
    let body = JSON.stringify({
      id: message.id,
      type: message.messageType,
      campaignId: message.campaignId,
      ...(message.contactId ? { contactId: message.contactId } : {}),
      payload: message.payload,
      createdAt: message.createdAt.toISOString(),
    });

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-acalys-message-id": message.id,
      "x-acalys-campaign-id": campaign.id,
    };
    try {
      for (const [name, value] of await this.customHeaders(campaign)) {
        // Acalys owns the headers above: a configured header must never replace the signature.
        if (Object.keys(headers).some((owned) => owned.toLowerCase() === name.toLowerCase())) continue;
        headers[name] = value;
      }
      const prepared = await this.serverAuth.prepare({
        orgId: campaign.orgId,
        credentialId: campaign.serverCredentialId,
        body,
        encryptedPaths: stored.encryptedPaths,
        existingHeaders: headers,
      });
      body = prepared.body;
      Object.assign(headers, prepared.headers);
      const secret = await organizationSigningSecret(this.database, this.encryption, campaign.orgId);
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
      headers["x-acalys-timestamp"] = timestamp;
      headers["x-acalys-signature"] = `t=${timestamp},v1=${signature}`;
    } catch (error) {
      const authError = error instanceof ServerAuthError
        ? error
        : new ServerAuthError("custom_header_unavailable");
      const retryable = serverAuthIsRetryable(authError)
        && stored.backoffPlan !== null
        && message.attempts < message.maxAttempts;
      await this.recordAttempt(message, retryable ? "failed" : "refused", null, authError.code, 0);
      return this.finalize(
        message,
        retryable ? "failed" : "dead_letter",
        null,
        authError.code,
        stored.backoffPlan,
      );
    }

    const started = Date.now();
    const result: WebhookDeliveryResult = await this.sender.send({
      url: stored.url,
      body,
      headers,
      timeoutMs: stored.timeoutSeconds * 1000,
    }).catch((): WebhookDeliveryResult => ({
      outcome: "failed" as const,
      retryable: true,
      reason: "transport error",
      reasonCode: "transport_error" as const,
    }));
    const durationMs = Date.now() - started;

    if (result.outcome === "delivered") {
      await this.recordAttempt(message, "succeeded", result.statusCode, null, durationMs);
      return this.finalize(message, "delivered", result.statusCode, null);
    }

    const securityRefusal = result.reasonCode === "unsafe_destination" || result.reasonCode === "redirect_refused";
    const statusExcluded = result.statusCode !== undefined
      && (stored.backoffPlan?.excludedStatusCodes.includes(result.statusCode) ?? false);
    const retryable = !securityRefusal
      && !statusExcluded
      && stored.backoffPlan !== null
      && message.attempts < message.maxAttempts;
    const reasonCode = securityRefusal
      ? result.reasonCode!
      : statusExcluded
        ? "http_status_excluded"
        : (result.reasonCode ?? "delivery_failed");
    const attemptOutcome = result.reasonCode === "timeout" ? "timeout" : retryable ? "failed" : "refused";
    await this.recordAttempt(message, attemptOutcome, result.statusCode ?? null, reasonCode, durationMs);
    return this.finalize(
      message,
      retryable ? "failed" : "dead_letter",
      result.statusCode ?? null,
      reasonCode,
      stored.backoffPlan,
    );
  }

  private async customHeaders(campaign: typeof campaigns.$inferSelect): Promise<Array<[string, string]>> {
    const rows = await this.database.db.select().from(campaignServerHeaders)
      .where(eq(campaignServerHeaders.campaignId, campaign.id))
      .orderBy(asc(campaignServerHeaders.position));

    const headers: Array<[string, string]> = [];
    for (const row of rows) {
      let value: string;
      try {
        value = this.encryption.decrypt({
          ciphertext: row.valueCiphertext,
          iv: row.valueIv,
          tag: row.valueTag,
          keyVersion: row.valueKeyVersion,
        }, campaignServerHeaderAad(campaign.orgId, campaign.id));
      } catch {
        // Fail closed. Sending the request without a configured header can authenticate as a
        // different principal or change the receiver's routing, so omission is not recovery.
        this.logger.warn({
          event: "campaign_server_header_undecryptable",
          component: "campaign_server_message_publisher",
          campaignId: campaign.id,
        });
        throw new ServerAuthError("custom_header_unavailable");
      }
      // Re-validated after decryption. A stored value is only as trustworthy as the moment it
      // was written, and CR or NUL reaching a request line is header injection wherever it came
      // from.
      if (isSafeHttpFieldName(row.name) && isSafeHttpFieldValue(value)) headers.push([row.name, value]);
    }
    return headers;
  }

  private async recordAttempt(
    message: typeof campaignServerMessages.$inferSelect,
    outcome: "succeeded" | "failed" | "refused" | "timeout",
    statusCode: number | null,
    reasonCode: string | null,
    durationMs: number,
  ): Promise<void> {
    await this.database.db.insert(campaignServerMessageDeliveries).values({
      id: newId("campaignServerMessageDelivery"),
      orgId: message.orgId,
      messageId: message.id,
      attempt: message.attempts,
      outcome,
      statusCode,
      // A classified code only. A customer's error body can contain anything, including their
      // own secrets, so raw response text is never stored.
      reasonCode,
      durationMs,
    }).onConflictDoNothing();
  }

  private async finalize(
    message: typeof campaignServerMessages.$inferSelect,
    state: "delivered" | "failed" | "dead_letter",
    statusCode: number | null,
    errorCode: string | null,
    backoffPlan: CampaignBackoffPlan | null = null,
  ): Promise<boolean> {
    await this.database.db.transaction(async (tx) => {
      const now = await databaseAuthorityNow(tx);
      const backoffMs = backoffPlan ? campaignBackoffDelayMs(backoffPlan, message.attempts) : 0;
      await tx.update(campaignServerMessages).set({
        state,
        workerId: null,
        leaseExpiresAt: null,
        lastStatusCode: statusCode,
        lastErrorCode: errorCode,
        ...(state === "delivered" ? { deliveredAt: now } : {}),
        ...(state === "failed" ? { nextAttemptAt: new Date(now.getTime() + backoffMs) } : {}),
        updatedAt: now,
      }).where(eq(campaignServerMessages.id, message.id));
    });
    return state === "delivered";
  }

  /**
   * Return messages whose worker died mid-delivery.
   *
   * The attempt was already counted at claim time, so a crashing worker spends the budget and
   * cannot loop forever. Whether the peer actually received the bytes is unknowable from here,
   * which is exactly why this contract is at-least-once and carries a stable message id.
   */
  async recoverStalledDeliveries(limit = 100): Promise<{ recovered: number }> {
    return this.database.db.transaction(async (tx) => {
      const stalled = await tx.select({ id: campaignServerMessages.id }).from(campaignServerMessages)
        .where(and(
          eq(campaignServerMessages.state, "delivering"),
          sql`${campaignServerMessages.leaseExpiresAt} <= clock_timestamp()`,
        ))
        .orderBy(asc(campaignServerMessages.leaseExpiresAt), asc(campaignServerMessages.id))
        .limit(limit)
        .for("update", { skipLocked: true });
      if (stalled.length === 0) return { recovered: 0 };

      const now = await databaseAuthorityNow(tx);
      await tx.update(campaignServerMessages).set({
        state: "failed",
        workerId: null,
        leaseExpiresAt: null,
        lastErrorCode: "worker_lease_expired",
        nextAttemptAt: now,
        updatedAt: now,
      }).where(inArray(campaignServerMessages.id, stalled.map((row) => row.id)));
      return { recovered: stalled.length };
    });
  }
}
