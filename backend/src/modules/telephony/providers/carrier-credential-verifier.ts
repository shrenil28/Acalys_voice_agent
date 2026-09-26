import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { env } from "../../../config/env.js";
import { ApiError } from "../../../common/errors/api-error.js";
import type { TelephonyProviderCredentials } from "./telephony-provider-specs.js";
import { carrierCredentialValidationFactory } from "./telephony-provider-adapters.js";

export const CARRIER_CREDENTIAL_VERIFIER = Symbol("CARRIER_CREDENTIAL_VERIFIER");

export type CarrierCredentialVerificationOutcome =
  | { readonly outcome: "valid" }
  | { readonly outcome: "rejected"; readonly failureCode: string }
  | { readonly outcome: "inconclusive"; readonly failureCode: string };

export interface CarrierCredentialVerifier {
  verify(input: {
    provider: string;
    credentials: TelephonyProviderCredentials;
  }): Promise<CarrierCredentialVerificationOutcome>;
}

@Injectable()
export class RegistryCarrierCredentialVerifier implements CarrierCredentialVerifier {
  async verify(input: {
    provider: string;
    credentials: TelephonyProviderCredentials;
  }): Promise<CarrierCredentialVerificationOutcome> {
    const factory = carrierCredentialValidationFactory(input.provider);
    if (!factory) return { outcome: "inconclusive", failureCode: "provider_not_verifiable" };
    return factory(input.credentials).verify();
  }
}

/** Network-free test boundary. It never claims credentials were checked. */
@Injectable()
export class OfflineCarrierCredentialVerifier implements CarrierCredentialVerifier {
  async verify(): Promise<CarrierCredentialVerificationOutcome> {
    return { outcome: "inconclusive", failureCode: "verification_not_configured" };
  }
}

export function assertCarrierVerifierIsReal(verifier: CarrierCredentialVerifier): void {
  if (env().NODE_ENV === "production" && verifier instanceof OfflineCarrierCredentialVerifier) {
    throw new ApiError(
      503,
      "TELEPHONY_CREDENTIAL_VERIFICATION_UNAVAILABLE",
      "Carrier credential verification is not configured on this deployment.",
    );
  }
}

/** Database columns that make a verdict inseparable from the credential version it checked. */
export function carrierVerificationColumns(outcome: CarrierCredentialVerificationOutcome) {
  if (outcome.outcome === "valid") {
    return {
      verificationStatus: "verified" as const,
      verifiedAt: sql`clock_timestamp()`,
      verificationCheckedAt: sql`clock_timestamp()`,
      verificationFailureCode: null,
    };
  }
  return {
    verificationStatus: outcome.outcome === "rejected" ? "failed" as const : "unverified" as const,
    verifiedAt: null,
    verificationCheckedAt: sql`clock_timestamp()`,
    verificationFailureCode: outcome.failureCode,
  };
}
