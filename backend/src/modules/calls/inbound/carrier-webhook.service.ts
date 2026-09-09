import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
/**
 * Imported as a DEFAULT and destructured, not as a named import.
 *
 * `twilio` is CommonJS. A named import resolves under the test runner's module interop and
 * fails under Node's native ESM in the production build -- `does not provide an export named
 * 'validateRequest'` -- so the built artifact could not boot while every test passed. Reaching
 * through the default export is what both agree on.
 */
import twilioSdk from "twilio";

const { validateRequest } = twilioSdk;
import { EncryptionService } from "../../../common/crypto/encryption.service.js";
import { Database } from "../../../common/db/database.js";
import { phoneNumbers } from "../../../common/db/schema.js";
import { env } from "../../../config/env.js";
import { phoneNumberSecretAad } from "../../phone-numbers/phone-number-secret.js";
import { parseTwilioInboundEvent } from "./twilio-inbound.adapter.js";

/**
 * The security boundary in front of carrier ingress.
 *
 * Everything here happens BEFORE any durable write. An unauthenticated request must leave no
 * trace: no admission row, no Call, no platform event, no audit entry. A forged webhook that
 * merely fails later has still written a record of a call that never happened, and on a system
 * that bills per call that record is the damage.
 *
 * ## The order is the security property
 *
 *   ceilings -> resolve candidate credential -> VERIFY -> parse -> claim -> admit
 *
 * Resolving the credential before verifying is unavoidable -- the signature cannot be checked
 * without the account's token -- so that lookup is held to a strict rule: it reads, it reveals
 * nothing, and it mutates nothing. Whether the number exists is not disclosed, because the
 * response for "no such registration" and "bad signature" are the same.
 */

export type CarrierAuthenticationResult =
  | {
      readonly kind: "authenticated";
      readonly phoneNumberId: string;
      readonly providerCallId: string;
      readonly dialled: string;
      readonly caller: string;
    }
  /** Deliberately one outcome for every failure. The caller learns nothing from which. */
  | { readonly kind: "rejected" };

type TwilioSecret = { accountSid?: string; authToken?: string };

/** This deployment cannot verify carrier signatures at all. Not the caller's failure. */
export class CarrierIngressNotConfiguredError extends Error {
  constructor() {
    super("TELEPHONY_PUBLIC_BASE_URL is not configured, so carrier signatures cannot be verified.");
    this.name = "CarrierIngressNotConfiguredError";
  }
}

@Injectable()
export class CarrierWebhookService {
  constructor(
    private readonly database: Database,
    private readonly encryption: EncryptionService,
  ) {}

  /**
   * The URL a carrier signed, built from deployment configuration and the route.
   *
   * NEVER from request headers. `Host` and the `X-Forwarded-*` family are attacker-controlled
   * on any deployment that does not strip them, and the signed message must not be chosen by
   * the party being authenticated.
   */
  canonicalUrl(routePath: string): string {
    const base = env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/$/, "");
    if (base === "") {
      /**
       * Unconfigured, and it must NOT degrade into verifying a bare path.
       *
       * Doing so makes every signature fail, which presents as though every carrier in the
       * world were forging requests -- an operator would go looking for an attack instead of a
       * missing environment variable. Thrown so the controller answers 503 rather than 403:
       * this is Acalys unable to decide, not a caller failing to authenticate.
       */
      throw new CarrierIngressNotConfiguredError();
    }
    return `${base}${routePath}`;
  }

  /**
   * Prove this request came from the Twilio account that owns the dialled registration.
   *
   * @param phoneNumberId the registration named by the WEBHOOK PATH, not by the request body.
   *   An opaque identifier Acalys itself wrote into the carrier's configuration, so credential
   *   resolution never depends on a field the caller controls.
   */
  async authenticateTwilio(input: {
    phoneNumberId: string;
    routePath: string;
    signature: string;
    params: Readonly<Record<string, string>>;
  }): Promise<CarrierAuthenticationResult> {
    const [registration] = await this.database.db.select({
      id: phoneNumbers.id,
      orgId: phoneNumbers.orgId,
      provider: phoneNumbers.provider,
      number: phoneNumbers.number,
      ciphertext: phoneNumbers.providerSecretCiphertext,
      iv: phoneNumbers.providerSecretIv,
      tag: phoneNumbers.providerSecretTag,
      keyVersion: phoneNumbers.providerSecretKeyVersion,
    }).from(phoneNumbers).where(and(
      eq(phoneNumbers.id, input.phoneNumberId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);

    // Every one of these returns the same thing. "No such registration", "wrong carrier" and
    // "bad signature" must be indistinguishable, or the endpoint becomes an oracle for which
    // numbers this deployment serves.
    if (!registration || registration.provider !== "twilio") return { kind: "rejected" };
    if (!registration.ciphertext || !registration.iv || !registration.tag || registration.keyVersion === null) {
      return { kind: "rejected" };
    }

    let secret: TwilioSecret;
    try {
      secret = JSON.parse(this.encryption.decrypt({
        ciphertext: registration.ciphertext,
        iv: registration.iv,
        tag: registration.tag,
        keyVersion: registration.keyVersion,
      }, phoneNumberSecretAad(registration.orgId, registration.id))) as TwilioSecret;
    } catch {
      // No cause carried. A decrypt failure's message can quote ciphertext, and nothing about
      // this path may reach a log that a carrier request can trigger.
      return { kind: "rejected" };
    }
    if (!secret.authToken) return { kind: "rejected" };

    /**
     * Twilio's own validator, over the COMPLETE parameter set.
     *
     * Not the three fields this deployment happens to parse. Twilio signs everything it sent,
     * and validating a projection would mean a request whose extra parameters were altered
     * still verified -- while also breaking outright the day Twilio adds a field.
     */
    let valid: boolean;
    try {
      valid = validateRequest(
        secret.authToken,
        input.signature,
        this.canonicalUrl(input.routePath),
        input.params as Record<string, string>,
      );
    } catch (error) {
      // A missing base URL is OUR failure and must reach the controller as one. Everything
      // else here is hostile input: the validator runs before anything is trusted, and a throw
      // would be a 500 -- a denial of service on every inbound call, and a signal that
      // distinguishes malformed input from a merely wrong signature. Those are all "rejected".
      if (error instanceof CarrierIngressNotConfiguredError) throw error;
      return { kind: "rejected" };
    }
    if (!valid) return { kind: "rejected" };

    /**
     * A valid signature proves an account, not an entitlement.
     *
     * Twilio account A holding a valid signature must not be able to drive customer B's
     * registration. The account that signed is compared against the account the registration
     * was imported with -- otherwise any Twilio customer could sign a request naming somebody
     * else's number and be believed.
     */
    const claimedAccount = input.params.AccountSid ?? "";
    if (secret.accountSid && claimedAccount !== secret.accountSid) return { kind: "rejected" };

    // Trust established. Only NOW is the body read as meaning anything.
    const event = parseTwilioInboundEvent(input.params);
    if (!event) return { kind: "rejected" };

    // The dialled number is taken from the REGISTRATION, not the body: the path already
    // identified which number this is, and a verified request naming a different `To` should
    // not be able to route itself somewhere else.
    return {
      kind: "authenticated",
      phoneNumberId: registration.id,
      providerCallId: event.providerCallId,
      dialled: registration.number ?? event.to,
      caller: event.from,
    };
  }
}
