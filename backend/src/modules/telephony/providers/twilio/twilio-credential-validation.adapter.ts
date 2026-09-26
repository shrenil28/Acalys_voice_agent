import twilioSdk from "twilio";
import type { CarrierCredentialVerificationOutcome } from "../carrier-credential-verifier.js";
import type { TwilioCredentials } from "./twilio-credentials.js";

const { Twilio } = twilioSdk;
const PROBE_TIMEOUT_MS = 8_000;

export interface CarrierCredentialValidationPort {
  verify(): Promise<CarrierCredentialVerificationOutcome>;
}

/** Only an authoritative authentication refusal marks a secret failed. */
export function classifyTwilioCredentialProbeStatus(status: unknown): CarrierCredentialVerificationOutcome {
  if (status === 401) return { outcome: "rejected", failureCode: "provider_rejected_credentials" };
  if (status === 403) return { outcome: "inconclusive", failureCode: "provider_permission_denied" };
  if (status === 429) return { outcome: "inconclusive", failureCode: "provider_rate_limited" };
  if (typeof status === "number" && status >= 500) {
    return { outcome: "inconclusive", failureCode: "provider_unavailable" };
  }
  return { outcome: "inconclusive", failureCode: "provider_unreachable" };
}

export function classifyTwilioAccountProbe(
  account: { sid?: unknown; status?: unknown },
  expectedAccountSid: string,
): CarrierCredentialVerificationOutcome {
  if (account.sid !== expectedAccountSid) {
    return { outcome: "rejected", failureCode: "provider_account_mismatch" };
  }
  if (account.status === "active") return { outcome: "valid" };
  if (account.status === "suspended" || account.status === "closed") {
    return { outcome: "rejected", failureCode: "provider_account_inactive" };
  }
  return { outcome: "inconclusive", failureCode: "provider_unexpected_response" };
}

/** Read-only Twilio account probe. Provider bodies and error messages are never used. */
export class TwilioCredentialValidationAdapter implements CarrierCredentialValidationPort {
  private readonly client: InstanceType<typeof Twilio>;

  constructor(private readonly credentials: TwilioCredentials) {
    this.client = new Twilio(credentials.accountSid, credentials.authToken, {
      timeout: PROBE_TIMEOUT_MS,
      autoRetry: false,
    });
  }

  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    try {
      const account = await this.client.api.v2010.accounts(this.credentials.accountSid).fetch();
      return classifyTwilioAccountProbe(account, this.credentials.accountSid);
    } catch (error) {
      return classifyTwilioCredentialProbeStatus((error as { status?: unknown }).status);
    }
  }
}
