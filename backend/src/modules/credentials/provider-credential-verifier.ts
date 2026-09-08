import { request as httpsRequest } from "node:https";
import { Injectable } from "@nestjs/common";
import { resolvePublicHttpsAddresses, isSafeHttpFieldValue } from "../../common/security/outbound-http.js";
import { providerEntry } from "../provider-catalog/provider-registry.js";

export const PROVIDER_CREDENTIAL_VERIFIER = Symbol("PROVIDER_CREDENTIAL_VERIFIER");

/**
 * The outcome of asking a provider whether a key works.
 *
 * Three outcomes, not two, because "the provider says this key is bad" and "we could not get
 * an answer" are different facts and collapsing them loses the one that matters:
 *
 *   valid       the provider accepted the key ON THIS PROBE. That proves AUTHENTICATION, not
 *               entitlement: a verified OpenAI key is not thereby entitled to every model or
 *               voice the account might be asked for. Capability and permission failures at
 *               execution time are Round 3's problem, and are not knowable from here.
 *   rejected    the provider positively refused it -- an AUTHORITATIVE negative
 *   inconclusive  no answer: timeout, DNS failure, 5xx, rate limit, a permission failure that
 *                 says nothing about the key, or a status our probe did not expect (which
 *                 means our probe is wrong, not their key)
 *
 * Only `rejected` refuses a write. Treating `inconclusive` as a rejection would mean a
 * customer cannot add a key while their provider is having an incident; treating it as valid
 * would present an unchecked key as a checked one.
 */
export type ProviderVerificationOutcome =
  | { readonly outcome: "valid" }
  | { readonly outcome: "rejected"; readonly failureCode: string }
  | { readonly outcome: "inconclusive"; readonly failureCode: string };

export interface ProviderCredentialVerifier {
  verify(input: {
    providerKey: string;
    secret: string;
    config: Readonly<Record<string, string>>;
  }): Promise<ProviderVerificationOutcome>;
}

/** Long enough for a slow provider, short enough that a create request stays interactive. */
const VERIFICATION_TIMEOUT_MS = 8_000;

/**
 * The whole verification policy, as a pure function of an HTTP status.
 *
 * Extracted from the request handler so the policy can be tested exhaustively without a
 * network, a TLS certificate or a provider being up. The decision this encodes is the one the
 * round turns on: which statuses are the provider POSITIVELY saying the key is bad, and which
 * are merely an absence of an answer.
 */
export function classifyProbeStatus(
  status: number,
  /**
   * What a 403 from this provider's probe proves. Declared per provider in the registry,
   * because it genuinely differs and guessing it wrong tells a customer their working key is
   * broken. No default: the caller must pass the provider's own declaration.
   */
  forbidden: "authoritative" | "inconclusive",
): ProviderVerificationOutcome {
  if (status >= 200 && status < 300) return { outcome: "valid" };
  // 401 is the one near-universal authoritative negative: the credential is not valid.
  if (status === 401) return { outcome: "rejected", failureCode: "provider_rejected_key" };
  // 403 is not. It routinely means a VALID key that lacks permission for this particular
  // read-only endpoint -- Anthropic documents it as exactly that, and Deepgram documents it
  // for "when a project isn't found", which is the endpoint this build probes. A key entitled
  // to run inference but not to list account resources is an ordinary configuration, and
  // rejecting it would have the customer re-issuing a credential that was never the problem.
  if (status === 403) {
    return forbidden === "authoritative"
      ? { outcome: "rejected", failureCode: "provider_forbade_key" }
      : { outcome: "inconclusive", failureCode: "provider_permission_denied" };
  }
  if (status === 429) return { outcome: "inconclusive", failureCode: "provider_rate_limited" };
  if (status >= 500) return { outcome: "inconclusive", failureCode: "provider_unavailable" };
  // Never followed. Chasing one would send the customer's key to whatever host it names.
  if (status >= 300 && status < 400) return { outcome: "inconclusive", failureCode: "probe_redirected" };
  // 400, 404 and friends mean the probe this build ships is wrong for this provider -- our
  // defect. Reporting it as a bad key would have the customer re-issuing a perfectly good one.
  return { outcome: "inconclusive", failureCode: "probe_unexpected_status" };
}

/**
 * Verifies a provider credential against the provider's own API.
 *
 * ## What makes this safe to point at a customer-supplied secret
 *
 * The probe URL comes from `provider-registry.ts` and NOTHING in the request can influence it.
 * A customer-supplied verification target would be an SSRF primitive that helpfully
 * authenticates with the customer's own key on the way out -- point it at an internal address
 * and the response tells you what is there, with a valid credential already attached.
 *
 * The registry constant is still not treated as trusted: `resolvePublicHttpsAddresses`
 * re-resolves DNS, rejects any private or reserved address, and the connection is pinned to
 * the address that was validated. A hostile resolver answering `api.openai.com` with an
 * internal address is exactly the case that layer exists for, and a constant URL does not
 * protect against it.
 *
 * Redirects are never followed. A 3xx is recorded as inconclusive rather than chased, because
 * following one would send the customer's key to whatever host the redirect names.
 */
@Injectable()
export class HttpProviderCredentialVerifier implements ProviderCredentialVerifier {
  async verify(input: {
    providerKey: string;
    secret: string;
    config: Readonly<Record<string, string>>;
  }): Promise<ProviderVerificationOutcome> {
    const entry = providerEntry(input.providerKey);
    if (!entry || !entry.credential.supported) {
      // Reachable only if the registry and the service disagree. Inconclusive rather than an
      // exception: the credential path has already validated the provider, so this is an
      // internal inconsistency that must not present as "your key is bad".
      return { outcome: "inconclusive", failureCode: "provider_not_verifiable" };
    }
    const probe = entry.credential.probe;
    if (!probe) {
      // A credential this deployment stores but cannot probe -- the registry says why. Reported
      // as inconclusive rather than verified: claiming a key was checked when nothing checked
      // it would put a green tick next to a credential nobody has tested.
      return { outcome: "inconclusive", failureCode: "provider_not_verifiable" };
    }

    const headers = probe.headers(input.secret, input.config);
    // A secret carrying CR/LF would split the request and could forge additional headers. It
    // is refused before any connection rather than sanitized, because a key containing a
    // newline is not a key with a formatting problem -- it is not the customer's key.
    for (const value of Object.values(headers)) {
      if (!isSafeHttpFieldValue(value)) return { outcome: "rejected", failureCode: "secret_not_transmittable" };
    }

    let resolved;
    try {
      resolved = await resolvePublicHttpsAddresses(probe.url);
    } catch {
      // Deliberately no cause detail: this string is stored and returned to the customer, and
      // a resolver error can echo a hostname we would rather not repeat back verbatim.
      return { outcome: "inconclusive", failureCode: "probe_destination_unresolvable" };
    }

    const url = new URL(probe.url);
    const pinned = resolved.records[0]!;

    return new Promise<ProviderVerificationOutcome>((resolve) => {
      let settled = false;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (result: ProviderVerificationOutcome) => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        resolve(result);
      };

      const req = httpsRequest({
        hostname: resolved.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: probe.method,
        // Pin the TCP connection to the address validated above. Node's default would resolve
        // again here, and a rebinding answer between the two lookups is the whole attack.
        lookup: (_hostname, _options, callback) => { callback(null, pinned.address, pinned.family); },
        headers: { ...headers, accept: "application/json", "user-agent": "Acalys/1.0 (credential-verification)" },
        timeout: VERIFICATION_TIMEOUT_MS,
      }, (res) => {
        // The body is never read. It cannot make the answer more correct than the status
        // already does, and a provider error page can contain anything -- including the key
        // that was just sent to it, echoed back into whatever reads this.
        res.resume();
        finish(classifyProbeStatus(res.statusCode ?? 0, probe.forbidden));
      });

      // Node's `timeout` is an inactivity timeout rather than a wall-clock deadline, so a peer
      // that dribbles bytes could hold an inbound API request open indefinitely.
      deadline = setTimeout(() => req.destroy(new Error("verification deadline exceeded")), VERIFICATION_TIMEOUT_MS);
      req.on("timeout", () => req.destroy(new Error("verification timed out")));
      // No error detail either: a TLS or socket error message can carry the resolved address.
      req.on("error", () => finish({ outcome: "inconclusive", failureCode: "provider_unreachable" }));
      req.end();
    });
  }
}

/**
 * A verifier that reaches no network.
 *
 * Every outcome is inconclusive, which is the truthful answer for a process that never asked
 * anyone. It exists so tests and offline development can exercise the whole credential path,
 * and `CredentialService` refuses to start against it in production -- the same guard
 * `CallDispatchOrchestratorService` applies to `StubCallTransportProvider`, and for the same
 * reason: a double that silently substitutes for the real thing in production is worse than
 * no implementation at all.
 */
@Injectable()
export class OfflineProviderCredentialVerifier implements ProviderCredentialVerifier {
  async verify(): Promise<ProviderVerificationOutcome> {
    return { outcome: "inconclusive", failureCode: "verification_not_configured" };
  }
}
