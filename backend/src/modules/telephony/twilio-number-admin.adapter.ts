import twilioSdk from "twilio";
import type { CarrierNumberAdminPort } from "./carrier-number-admin.port.js";
import {
  CarrierNumberGoneError, CarrierPermissionError, CarrierUnavailableError,
} from "./carrier-number-admin.port.js";
import type { CarrierNumberDesiredState, CarrierNumberObservation } from "./carrier-number-spec.js";

/**
 * Twilio's phone-number administration, for one account.
 *
 * Imported as the DEFAULT export. `twilio` is CommonJS, and a named import from it transpiles
 * fine under vitest and then fails at runtime under native ESM -- which is how a build that
 * passed every suite could not boot. The gateway smoke test caught it once; the import style
 * here is what stops it happening again.
 */
const { Twilio } = twilioSdk;

export class TwilioNumberAdminAdapter implements CarrierNumberAdminPort {
  private readonly client: InstanceType<typeof Twilio>;

  constructor(accountSid: string, authToken: string) {
    // The token is held for the life of this adapter and never leaves it. Nothing here logs
    // the client, its options, or an error object that could carry the request that built it.
    this.client = new Twilio(accountSid, authToken);
  }

  async observe(number: string): Promise<CarrierNumberObservation | null> {
    const matches = await this.call(() => this.client.incomingPhoneNumbers.list({
      phoneNumber: number,
      limit: 2,
    }));
    // Twilio's list is a filter, not a lookup: an account can legitimately hold the same
    // number in two subaccounts, and picking one would configure whichever happened to come
    // first. That is a decision a person has to make.
    if (matches.length > 1) throw new CarrierPermissionError("the number is ambiguous on this account");
    const found = matches[0];
    if (!found) return null;
    return {
      sid: found.sid,
      voiceUrl: found.voiceUrl ?? "",
      voiceMethod: found.voiceMethod ?? "",
      voiceFallbackUrl: found.voiceFallbackUrl ?? "",
      voiceFallbackMethod: found.voiceFallbackMethod ?? "",
      statusCallback: found.statusCallback ?? "",
      statusCallbackMethod: found.statusCallbackMethod ?? "",
      voiceApplicationSid: found.voiceApplicationSid ?? "",
      trunkSid: found.trunkSid ?? "",
      smsUrl: found.smsUrl ?? "",
    };
  }

  async apply(sid: string, desired: CarrierNumberDesiredState): Promise<void> {
    await this.call(() => this.client.incomingPhoneNumbers(sid).update({
      voiceUrl: desired.voiceUrl,
      voiceMethod: desired.voiceMethod,
      voiceFallbackUrl: desired.voiceFallbackUrl,
      voiceFallbackMethod: desired.voiceFallbackMethod,
      statusCallback: desired.statusCallback,
      statusCallbackMethod: desired.statusCallbackMethod,
      // Sent explicitly as empty. Twilio ignores every voice URL while either is set, so
      // leaving them alone would produce a number that reads back perfectly and still routes
      // its calls to somebody else's application or trunk.
      voiceApplicationSid: desired.voiceApplicationSid,
      trunkSid: desired.trunkSid,
      // Only when Acalys owns the texts' routing (see CarrierNumberDesiredState.smsUrl).
      ...(desired.smsUrl !== undefined ? { smsUrl: desired.smsUrl, smsMethod: "POST" as const } : {}),
    }));
  }

  /**
   * Classify a carrier failure by what someone would have to DO about it.
   *
   * The error is never rethrown as it arrived. Twilio's errors carry the request that produced
   * them, and that request is authenticated -- letting one propagate into a durable failure
   * column or a log line is how an account token ends up somewhere it can be read.
   */
  private async call<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const status = (error as { status?: unknown }).status;
      if (typeof status === "number") {
        if (status === 401 || status === 403) {
          throw new CarrierPermissionError("the credential was refused");
        }
        // The record itself is gone. Reporting success here would leave a number marked
        // provisioned whose carrier row no longer exists.
        if (status === 404) throw new CarrierNumberGoneError();
        if (status >= 500) throw new CarrierUnavailableError();
        // A 4xx that is not an authorisation problem is a request Acalys got wrong, and
        // retrying an identical request cannot fix it.
        throw new CarrierPermissionError("the carrier rejected the request");
      }
      throw new CarrierUnavailableError();
    }
  }
}
