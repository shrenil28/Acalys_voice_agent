import { Injectable } from "@nestjs/common";
import { and, eq, isNull } from "drizzle-orm";
import { Database } from "../../common/db/database.js";
import { phoneNumbers } from "../../common/db/schema.js";
import { env } from "../../config/env.js";
import { TelephonyCarrierCredentialResolver } from "../telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { telephonySupports, twilioCredentials } from "../telephony/providers/telephony-provider-specs.js";
import { verifyTwilioSignature } from "../calls/inbound/twilio-inbound.adapter.js";

export class MessagingIngressNotConfiguredError extends Error {
  constructor() {
    super("TELEPHONY_PUBLIC_BASE_URL is not configured.");
    this.name = "MessagingIngressNotConfiguredError";
  }
}

export type AuthenticatedSmsRegistration = { orgId: string; phoneNumberId: string; number: string; smsEnabled: boolean };

/**
 * Prove a Twilio MESSAGING request (an inbound text or a delivery report) came from the account
 * that owns the named registration (T7 slice 4a).
 *
 * The voice routes' standard, applied to messaging: the registration comes from the PATH (an id
 * Acalys wrote into Twilio's configuration), the credential from the registration, the signed URL
 * from this deployment's configuration and never from request headers, the signature is compared
 * in constant time, and the signing account must be the registration's own. Every failure is the
 * same `null`, so the route is no oracle for which numbers exist.
 */
@Injectable()
export class TwilioMessagingAuthService {
  constructor(
    private readonly database: Database,
    private readonly credentials: TelephonyCarrierCredentialResolver,
  ) {}

  canonicalUrl(routePath: string): string {
    const base = env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/+$/, "");
    if (base === "") throw new MessagingIngressNotConfiguredError();
    return `${base}${routePath}`;
  }

  async authenticate(input: {
    phoneNumberId: string;
    routePath: string;
    signature: string;
    params: Readonly<Record<string, string>>;
  }): Promise<AuthenticatedSmsRegistration | null> {
    const url = this.canonicalUrl(input.routePath);
    if (!telephonySupports("twilio", "sms")) return null;
    const [registration] = await this.database.db.select().from(phoneNumbers).where(and(
      eq(phoneNumbers.id, input.phoneNumberId),
      isNull(phoneNumbers.deletedAt),
    )).limit(1);
    if (!registration || registration.provider !== "twilio" || !registration.number) return null;
    const resolved = await this.credentials.resolve(registration);
    if (!resolved) return null;
    let accountSid: string;
    let authToken: string;
    try {
      ({ accountSid, authToken } = twilioCredentials(resolved.credentials));
    } catch {
      return null;
    }
    if (!verifyTwilioSignature({ url, params: input.params, signature: input.signature, authToken })) return null;
    // A valid signature proves an account, not an entitlement to this registration.
    if (input.params.AccountSid !== accountSid) return null;
    return { orgId: registration.orgId, phoneNumberId: registration.id, number: registration.number, smsEnabled: registration.smsEnabled };
  }
}
