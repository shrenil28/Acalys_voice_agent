import { describe, expect, it } from "vitest";
import {
  PROVIDER_FAILURES,
  RUNTIME_EXECUTION_FAILED,
  classifyProviderFailure,
  durableFailureCode,
} from "../../src/modules/runtime/runtime-provider-failures.js";

/**
 * What a Call reports when a provider refuses it.
 *
 * The codes here reach `runtime_sessions.failure_code` and, through it, a customer-visible
 * `endedReason` -- so this file is as much about what must NOT be said as about what is.
 */

const classify = (error: unknown, providerKey = "openai") =>
  classifyProviderFailure(error, { role: "model", providerKey });

describe("classifying a provider failure", () => {
  it.each([
    [401, "provider_credential_rejected", "customer"],
    [403, "provider_permission_denied", "customer"],
    [402, "provider_quota_exhausted", "customer"],
    [429, "provider_rate_limited", "provider"],
    [408, "provider_timed_out", "provider"],
    [504, "provider_timed_out", "provider"],
    [500, "provider_unavailable", "provider"],
    [503, "provider_unavailable", "provider"],
    [400, "provider_rejected_request", "acalys"],
    [404, "provider_rejected_request", "acalys"],
  ])("reads status %i as %s owned by %s", (status, code, owner) => {
    expect(classify({ status })).toMatchObject({ code, owner });
  });

  it("reads the status field whichever way the SDK spelled it", () => {
    // Provider SDKs disagree about the name and agree about nothing else.
    for (const field of ["status", "statusCode", "httpStatus"]) {
      expect(classify({ [field]: 401 }).code).toBe("provider_credential_rejected");
    }
  });

  it("does not treat a rate limit as an exhausted quota", () => {
    // They read alike and have OPPOSITE owners: a 429 is the provider throttling us, and a
    // customer told their credit had run out would go top up an account that is fine.
    expect(classify({ status: 429 }).owner).toBe("provider");
    expect(classify({ status: 402 }).owner).toBe("customer");
  });

  it("classifies transport failures that never reached a status", () => {
    expect(classify({ code: "ETIMEDOUT" }).code).toBe("provider_timed_out");
    expect(classify({ code: "UND_ERR_HEADERS_TIMEOUT" }).code).toBe("provider_timed_out");
    expect(classify({ code: "ECONNREFUSED" }).code).toBe("provider_unavailable");
    expect(classify({ code: "ENOTFOUND" }).code).toBe("provider_unavailable");
  });

  it("blames Acalys, never the customer, for a failure it does not recognize", () => {
    // The most damaging way to be wrong here. Defaulting to `customer` would tell someone
    // their provider account is broken every time this build met something new, and they would
    // re-issue a working key to fix a problem that was ours.
    for (const unknown of [
      new Error("something went wrong"),
      { code: "SOMETHING_ELSE" },
      {},
      null,
      undefined,
      "a string",
    ]) {
      const failure = classifyProviderFailure(unknown, { role: "voice", providerKey: "deepgram" });
      expect(failure.code, String(unknown)).toBe("provider_failed");
      expect(failure.owner, String(unknown)).toBe("acalys");
    }
  });

  it("owns every unexpected status itself, whatever the class", () => {
    // A 4xx nobody enumerated still means the provider refused ACALYS' request, which is an
    // Acalys defect. The code differs from the unclassified one; the owner must not.
    for (let status = 400; status < 600; status += 1) {
      const failure = classify({ status });
      if (failure.owner === "customer") {
        // Only the three statuses that genuinely say something about the customer's account.
        expect([401, 402, 403], String(status)).toContain(status);
      }
    }
    expect(classify({ status: 418 }).owner).toBe("acalys");
  });

  it("never invents a status out of free text", () => {
    // A message scan would classify a provider that merely mentioned the word, and a wrong
    // owner sends the wrong person to fix it.
    expect(classify(new Error("401 Unauthorized: invalid api key")).code).toBe("provider_failed");
    expect(classify(new Error("rate limit exceeded")).code).toBe("provider_failed");
  });

  it("keeps an Acalys refusal raised before the provider was contacted", () => {
    // These already carry a decided meaning from the secret resolver; re-deriving one from a
    // status they do not have would lose it.
    expect(classify({ code: "RUNTIME_PROVIDER_CREDENTIAL_GONE" }).code).toBe("provider_credential_rejected");
    expect(classify({ code: "RUNTIME_PROVIDER_SECRET_UNAVAILABLE" }).owner).toBe("acalys");
  });

  it("records which part of the pipeline was talking, and to whom", () => {
    const failure = classifyProviderFailure({ status: 401 }, { role: "transcriber", providerKey: "deepgram" });
    expect(failure.role).toBe("transcriber");
    expect(failure.providerKey).toBe("deepgram");
  });

  it("names no provider for the realtime transport", () => {
    // LiveKit is Acalys' own infrastructure, not an account the customer holds. Naming a
    // provider here would invent a party.
    const failure = classifyProviderFailure({ status: 500 }, { role: "realtime" });
    expect(failure.providerKey).toBeUndefined();
    expect(failure.role).toBe("realtime");
  });
});

describe("the taxonomy is fit to be stored and shown", () => {
  it("assigns every code an owner and a description", () => {
    for (const [key, definition] of Object.entries(PROVIDER_FAILURES)) {
      expect(definition.code, key).toMatch(/^provider_[a-z_]+$/);
      expect(["customer", "provider", "acalys"], key).toContain(definition.owner);
      expect(definition.description.trim().length, key).toBeGreaterThan(20);
    }
  });

  it("uses a distinct code per entry", () => {
    const codes = Object.values(PROVIDER_FAILURES).map((definition) => definition.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("never puts provider text in a description", () => {
    // These are shown to a customer. They must be Acalys' words about a category, never a
    // quotation of whatever the provider happened to return.
    for (const definition of Object.values(PROVIDER_FAILURES)) {
      expect(definition.description).not.toMatch(/[{}<>]|https?:\/\//);
    }
  });
});

describe("the durable failure code", () => {
  it("falls back to the flat code when no provider was involved", () => {
    expect(durableFailureCode(undefined)).toBe(RUNTIME_EXECUTION_FAILED);
  });

  it("names the provider alongside the class", () => {
    expect(durableFailureCode(classify({ status: 401 }, "openai")))
      .toBe("provider_credential_rejected:openai");
  });

  it("omits the provider when there is none", () => {
    const failure = classifyProviderFailure({ status: 500 }, { role: "realtime" });
    expect(durableFailureCode(failure)).toBe("provider_unavailable");
  });

  it("stays within what the column and the sanitizer accept", () => {
    // `runtime_sessions.failure_code` is surfaced through a path that strips to
    // [A-Za-z0-9._:-] and 128 characters. A code mangled on the way out would be useless for
    // alerting, so it is minted inside those bounds rather than trimmed later.
    const hostile = classifyProviderFailure({ status: 401 }, {
      role: "model",
      providerKey: `${"x".repeat(200)} spaces/and\nnewlines`,
    });
    const code = durableFailureCode(hostile);
    expect(code.length).toBeLessThanOrEqual(128);
    expect(code).toMatch(/^[A-Za-z0-9._:-]+$/);
  });
});
