import dns from "node:dns";
import { isIP } from "node:net";
import { isForbiddenLiteralHost } from "../../../../common/security/outbound-http.js";
import type { CarrierCredentialVerificationOutcome } from "../credential-probe.js";
import type { CarrierCredentialValidationPort } from "../twilio/twilio-credential-validation.adapter.js";
import type { AsteriskCredentials } from "./asterisk-credentials.js";

export type AsteriskHostResolver = (hostname: string) => Promise<ReadonlyArray<{ address: string }>>;

const defaultResolver: AsteriskHostResolver = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

/**
 * What can be verified about a PBX without an API to ask: that the host Acalys' media plane will
 * dial resolves, and only to public addresses. A name that resolves inward -- to a private,
 * loopback, link-local or metadata address -- would turn LiveKit into a way to reach networks it
 * should never reach, so it is an authoritative rejection. A name that does not resolve right now
 * is inconclusive: DNS says nothing about the credential.
 *
 * The digest credentials cannot be tested from here (only a call can); certification covers them.
 */
export class AsteriskCredentialValidationAdapter implements CarrierCredentialValidationPort {
  constructor(
    private readonly credentials: AsteriskCredentials,
    private readonly resolve: AsteriskHostResolver = defaultResolver,
  ) {}

  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    const host = this.credentials.host;
    if (isIP(host) === 4) {
      return isForbiddenLiteralHost(host) ? { outcome: "rejected", failureCode: "provider_host_not_public" } : { outcome: "valid" };
    }
    let records: ReadonlyArray<{ address: string }>;
    try {
      records = await this.resolve(host);
    } catch {
      return { outcome: "inconclusive", failureCode: "provider_host_unresolvable" };
    }
    if (records.length === 0) return { outcome: "inconclusive", failureCode: "provider_host_unresolvable" };
    if (records.some((record) => isForbiddenLiteralHost(record.address))) {
      return { outcome: "rejected", failureCode: "provider_host_not_public" };
    }
    return { outcome: "valid" };
  }
}
