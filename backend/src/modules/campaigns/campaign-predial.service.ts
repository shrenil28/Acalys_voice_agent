import { createHmac } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, asc, eq } from "drizzle-orm";
import { EncryptionService } from "../../common/crypto/encryption.service.js";
import { Database } from "../../common/db/database.js";
import { campaignServerHeaders, campaignContacts, campaigns } from "../../common/db/schema.js";
import { isSafeHttpFieldName, isSafeHttpFieldValue } from "../../common/security/outbound-http.js";
import { newId } from "../../common/security/ids.js";
import { organizationSigningSecret } from "../webhooks/webhook-signing.js";
import { ServerAuthError, ServerAuthService } from "../credentials/server-auth.service.js";
import { campaignServerHeaderAad } from "./campaign-secret-aad.js";
import { readStoredCampaignServer } from "./campaign-server.schemas.js";
import {
  PREDIAL_CLIENT,
  type PredialClient,
  type PredialOutcome,
} from "./campaign-predial.client.js";

type CampaignRow = typeof campaigns.$inferSelect;
type CampaignContactRow = typeof campaignContacts.$inferSelect;

/**
 * How many times one pre-dial ATTEMPT identity may be sent.
 *
 * Small on purpose. Every send is a real request to a customer's system, and the budget exists
 * to survive a crash between "the server answered" and "we committed the answer", not to grind
 * through an outage. Exhausting it fails the contact closed.
 */
export const MAX_PREDIAL_ATTEMPTS = 3;

/**
 * The blocking pre-dial gate.
 *
 * ## Where this sits, and why the payload is thinner than the reference shape
 *
 * Pre-dial happens BEFORE a Call exists. That is a real architectural difference, not an
 * omission: in this design a Call is created only once a contact is actually eligible, so at
 * the moment the question is asked there is no call id, no artifact and no chat to report.
 *
 * The public schema marks those fields optional precisely so they can be absent, so they are
 * absent. The alternative -- fabricating a Call to fill the envelope -- would put a Call id in
 * a customer's hands for a call that may never be placed, and would create exactly the
 * "phantom Call" the exactly-once boundary exists to prevent.
 *
 * ## Crash idempotency
 *
 * The dangerous window is: request sent, server answered, process dies before the answer
 * commits. The server has already acted, and a fresh request would let it act again.
 *
 * So the attempt IDENTITY is committed BEFORE the request and reused on retry. The same
 * `predial_attempt_id` goes out as an idempotency header every time, which is what lets a
 * well-behaved server recognise the retry as the same question. The attempt COUNT is
 * incremented too, so the budget is spent even by attempts whose outcome was never recorded --
 * a process that dies repeatedly cannot loop forever.
 */
@Injectable()
export class CampaignPredialService {
  private readonly logger = new Logger(CampaignPredialService.name);

  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
    @Inject(PREDIAL_CLIENT) private readonly client: PredialClient,
    private readonly serverAuth: ServerAuthService,
  ) {}

  /**
   * Whether this campaign asks before dialing.
   *
   * Both conditions matter: a plan without a destination has nobody to ask, and a plan
   * explicitly disabled is configuration a duplicate inherited without wanting the calls.
   */
  isEnabled(campaign: CampaignRow): boolean {
    if (!campaign.predialConfigured || !campaign.predialEnabled) return false;
    return readStoredCampaignServer(campaign.server).url !== "";
  }

  /**
   * Commit the intent to ask, and hand back the identity that will be sent.
   *
   * Runs in its own transaction BEFORE the request, so a crash mid-flight leaves durable
   * evidence that a question may already have reached the customer's server. Returning null
   * means the budget is spent, and the caller must fail the contact closed rather than ask
   * again.
   *
   * An existing attempt id is REUSED rather than replaced. That is the whole mechanism: a
   * retry must be the same question, not a second one.
   */
  async beginAttempt(
    orgId: string,
    contactId: string,
  ): Promise<{ attemptId: string; attempt: number } | null> {
    return this.database.db.transaction(async (tx) => {
      const [contact] = await tx.select().from(campaignContacts)
        .where(and(eq(campaignContacts.orgId, orgId), eq(campaignContacts.id, contactId)))
        .limit(1).for("update");
      if (!contact) return null;
      if (contact.predialAttemptCount >= MAX_PREDIAL_ATTEMPTS) return null;

      const attemptId = contact.predialAttemptId ?? newId("campaignPredialAttempt");
      const attempt = contact.predialAttemptCount + 1;
      await tx.update(campaignContacts).set({
        predialAttemptId: attemptId,
        predialAttemptCount: attempt,
        predialRequestedAt: contact.predialRequestedAt ?? new Date(),
        updatedAt: new Date(),
      }).where(eq(campaignContacts.id, contactId));

      return { attemptId, attempt };
    });
  }

  /**
   * Ask the customer's server whether this contact may be dialed.
   *
   * Never throws. Every failure mode the client can produce is already a `failed` decision, and
   * a thrown exception here would be an ambiguous outcome dressed up as a crash -- which the
   * caller could only treat as a failure anyway.
   */
  async ask(
    campaign: CampaignRow,
    contact: CampaignContactRow,
    attemptId: string,
  ): Promise<PredialOutcome> {
    const stored = readStoredCampaignServer(campaign.server);
    if (stored.url === "") return { decision: "failed", code: "unsafe_destination" };

    const body = JSON.stringify(this.buildPayload(campaign, contact));
    let request: { body: string; headers: Record<string, string> };
    try {
      request = await this.buildRequest(campaign, attemptId, body, stored.encryptedPaths);
    } catch (error) {
      return {
        decision: "failed",
        code: error instanceof ServerAuthError
          && (error.code === "custom_header_unavailable" || error.code === "payload_encryption_failed")
          ? error.code
          : "credential_unavailable",
      };
    }

    // Guarded, because "never throws" has to be enforced here rather than assumed of the
    // client. A throw would propagate out of the dispatch loop and abort the whole worker tick,
    // taking every OTHER campaign down with one campaign's unreachable server -- and it would
    // do it while a capacity slot was held. An exception is an ambiguous answer like any other,
    // and ambiguous answers do not place calls.
    let outcome: PredialOutcome;
    try {
      outcome = await this.client.ask({
        url: stored.url,
        body: request.body,
        headers: request.headers,
        timeoutMs: stored.timeoutSeconds * 1000,
      });
    } catch {
      outcome = { decision: "failed", code: "transport_error" };
    }

    // Ids, a decision and a classified code. Never the destination, the name, the variables or
    // anything the server sent back.
    this.logger.log({
      event: "campaign_predial_result",
      component: "campaign_predial",
      campaignId: campaign.id,
      contactId: contact.id,
      decision: outcome.decision,
      ...(outcome.decision === "failed" ? { failureCode: outcome.code } : {}),
    });
    return outcome;
  }

  /**
   * The `campaign.predial` message body.
   *
   * `contact` carries what identifies the person about to be dialed and what the customer's
   * server needs to recognise them -- including the per-contact overrides, because a server
   * deciding eligibility may legitimately key off the same variables the call will use.
   *
   * Deliberately absent: `call`, `artifact` and `chat`. No Call exists yet, and the schema
   * marks all three optional.
   */
  buildPayload(campaign: CampaignRow, contact: CampaignContactRow) {
    return {
      message: {
        type: "campaign.predial" as const,
        campaignId: campaign.id,
        timestamp: Date.now(),
        contact: {
          id: contact.id,
          campaignId: campaign.id,
          orgId: contact.orgId,
          number: contact.number,
          ...(contact.name ? { name: contact.name } : {}),
          ...(contact.email ? { email: contact.email } : {}),
          ...(contact.externalId ? { externalId: contact.externalId } : {}),
          ...(contact.sipUri ? { sipUri: contact.sipUri } : {}),
          ...(contact.extension ? { extension: contact.extension } : {}),
          ...(Object.keys(contact.assistantOverrides ?? {}).length
            ? { assistantOverrides: contact.assistantOverrides } : {}),
          ...(Object.keys(contact.squadOverrides ?? {}).length
            ? { squadOverrides: contact.squadOverrides } : {}),
          createdAt: contact.createdAt.toISOString(),
        },
        // The number this contact would be dialed FROM. Identity only: provider secrets are
        // never decrypted for a webhook body, and a customer's eligibility rule has no
        // legitimate need for one.
        phoneNumber: { id: contact.phoneNumberId },
        // `null` rather than omitted, matching the public field's documented meaning: this
        // campaign targets a Squad or has not resolved a version, because version resolution
        // belongs to Call admission and no Call exists yet.
        assistantVersion: null,
        ...(campaign.targetKind === "assistant" && campaign.assistantId
          ? { assistant: { id: campaign.assistantId } }
          : {}),
        customer: {
          number: contact.number,
          ...(contact.name ? { name: contact.name } : {}),
          ...(contact.email ? { email: contact.email } : {}),
          ...(contact.externalId ? { externalId: contact.externalId } : {}),
          numberE164CheckEnabled: contact.numberE164CheckEnabled,
        },
      },
    };
  }

  /**
   * The request headers, including the campaign's own configured ones.
   *
   * Header values are decrypted here and nowhere else, held only for the length of one request.
   * Each is re-validated after decryption: a stored value is only as trustworthy as the moment
   * it was written, and a CR or NUL reaching a request line is header injection whether it came
   * from a user or from a row.
   *
   * The signature uses the ORGANIZATION's signing secret -- the same one platform webhooks are
   * signed with -- so a customer verifies every request Acalys makes to them the same way.
   */
  private async buildRequest(
    campaign: CampaignRow,
    attemptId: string,
    body: string,
    encryptedPaths: readonly string[],
  ): Promise<{ body: string; headers: Record<string, string> }> {
    const headers: Record<string, string> = {
      "x-acalys-campaign-id": campaign.id,
      // The retry identity. A server that honours it sees one question however many times a
      // crashing worker has to ask it.
      "x-acalys-idempotency-key": attemptId,
    };

    const rows = await this.database.db.select().from(campaignServerHeaders)
      .where(eq(campaignServerHeaders.campaignId, campaign.id))
      .orderBy(asc(campaignServerHeaders.position));

    for (const row of rows) {
      // Acalys owns the headers above. A configured header must never be able to replace the
      // signature or the retry identity, so ours win.
      if (Object.keys(headers).some((owned) => owned.toLowerCase() === row.name.toLowerCase())) continue;
      let value: string;
      try {
        value = this.encryption.decrypt({
          ciphertext: row.valueCiphertext,
          iv: row.valueIv,
          tag: row.valueTag,
          keyVersion: row.valueKeyVersion,
        }, campaignServerHeaderAad(campaign.orgId, campaign.id));
      } catch {
        // Omitting an authored header can change authentication or routing. Pre-dial must fail
        // closed instead of sending a different request from the one the operator configured.
        this.logger.warn({
          event: "campaign_server_header_undecryptable",
          component: "campaign_predial",
          campaignId: campaign.id,
        });
        throw new ServerAuthError("custom_header_unavailable");
      }
      if (!isSafeHttpFieldName(row.name) || !isSafeHttpFieldValue(value)) {
        throw new ServerAuthError("custom_header_unavailable");
      }
      headers[row.name] = value;
    }
    const prepared = await this.serverAuth.prepare({
      orgId: campaign.orgId,
      credentialId: campaign.serverCredentialId,
      body,
      encryptedPaths,
      existingHeaders: headers,
    });
    const secret = await organizationSigningSecret(this.database, this.encryption, campaign.orgId);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac("sha256", secret).update(`${timestamp}.${prepared.body}`).digest("hex");
    return {
      body: prepared.body,
      headers: {
        ...headers,
        ...prepared.headers,
        "x-acalys-timestamp": timestamp,
        "x-acalys-signature": `t=${timestamp},v1=${signature}`,
      },
    };
  }
}
