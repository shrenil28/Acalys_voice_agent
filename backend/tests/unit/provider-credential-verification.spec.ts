import { describe, expect, it } from "vitest";
import {
  OfflineProviderCredentialVerifier,
  classifyProbeStatus,
} from "../../src/modules/credentials/provider-credential-verifier.js";
import { credentialBearingProviders } from "../../src/modules/provider-catalog/provider-registry.js";

/**
 * The verification policy, exhaustively.
 *
 * The decision under test is which statuses mean the provider POSITIVELY said the key is bad,
 * and which are merely an absence of an answer. Getting it wrong in one direction means a
 * customer cannot add a key while their provider is having an incident; in the other, an
 * unchecked key is presented as a checked one.
 */
describe("probe status classification", () => {
  it.each([200, 201, 204, 299])("treats %i as an authoritative accept", (status) => {
    expect(classifyProbeStatus(status)).toEqual({ outcome: "valid" });
  });

  it("treats 401 and 403 as the only authoritative rejections", () => {
    expect(classifyProbeStatus(401)).toEqual({ outcome: "rejected", failureCode: "provider_rejected_key" });
    // 403 is "this key is valid but not permitted here", which for a read-only probe still
    // means the credential cannot do what Acalys would need it for.
    expect(classifyProbeStatus(403)).toEqual({ outcome: "rejected", failureCode: "provider_forbade_key" });
  });

  it("never rejects on any other status", () => {
    // The exhaustive form on purpose: a future edit that adds a rejection branch has to
    // change this test, and changing it is where someone has to justify refusing to store a
    // key on evidence that does not actually say the key is bad.
    for (let status = 100; status < 600; status += 1) {
      if (status === 401 || status === 403) continue;
      expect(classifyProbeStatus(status).outcome, String(status)).not.toBe("rejected");
    }
  });

  it("treats a rate limit as inconclusive, not as a bad key", () => {
    // 429 says nothing whatsoever about the key. Storing it as failed would have a customer
    // re-issuing a working credential.
    expect(classifyProbeStatus(429)).toEqual({ outcome: "inconclusive", failureCode: "provider_rate_limited" });
  });

  it("treats provider unavailability as inconclusive", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifyProbeStatus(status), String(status))
        .toEqual({ outcome: "inconclusive", failureCode: "provider_unavailable" });
    }
  });

  it("records a redirect rather than following it", () => {
    // Following one would send the customer's key to whatever host the redirect names.
    for (const status of [301, 302, 307, 308]) {
      expect(classifyProbeStatus(status), String(status))
        .toEqual({ outcome: "inconclusive", failureCode: "probe_redirected" });
    }
  });

  it("blames our own probe for an unexpected status", () => {
    // 400/404 means the endpoint this build ships is wrong for that provider. That is our
    // defect, and reporting it as a bad key would have the customer re-issuing a good one.
    for (const status of [400, 404, 405, 418]) {
      expect(classifyProbeStatus(status), String(status))
        .toEqual({ outcome: "inconclusive", failureCode: "probe_unexpected_status" });
    }
  });

  it("treats a missing status as inconclusive", () => {
    expect(classifyProbeStatus(0).outcome).toBe("inconclusive");
  });

  it("emits only failure codes the database will accept", () => {
    // The column has a `^[a-z][a-z0-9_]{0,62}$` CHECK. A code that violated it would turn a
    // provider outage into a constraint violation on the create path.
    const codes = new Set<string>();
    for (let status = 100; status < 600; status += 1) {
      const result = classifyProbeStatus(status);
      if (result.outcome !== "valid") codes.add(result.failureCode);
    }
    for (const code of codes) expect(code, code).toMatch(/^[a-z][a-z0-9_]{0,62}$/);
  });
});

describe("the offline verifier", () => {
  it("answers inconclusive for every provider, because it asked nobody", () => {
    // The truthful answer for a process that reached no network. Returning `valid` would be a
    // double silently vouching for a key.
    const verifier = new OfflineProviderCredentialVerifier();
    return Promise.all(credentialBearingProviders().map(async (entry) => {
      const result = await verifier.verify();
      expect(result, entry.providerKey).toEqual({
        outcome: "inconclusive",
        failureCode: "verification_not_configured",
      });
    }));
  });

  it("uses a failure code the database will accept", () => {
    return new OfflineProviderCredentialVerifier().verify().then((result) => {
      expect(result.outcome === "valid" ? "" : result.failureCode).toMatch(/^[a-z][a-z0-9_]{0,62}$/);
    });
  });
});
