import { request as httpsRequest } from "node:https";
import { Injectable } from "@nestjs/common";
import { resolvePublicHttpsAddresses } from "../../common/security/outbound-http.js";
import { StaticEgressHttpsAgent } from "../../common/security/static-egress.js";
import { parseStaticEgressConfiguration } from "../../common/security/static-egress.js";
import { env } from "../../config/env.js";

/**
 * The blocking pre-dial eligibility request.
 *
 * ## Why this is not the webhook sender
 *
 * `HttpWebhookSender` deliberately throws the response body away -- a notification only needs
 * a status code, and not reading a body is one fewer thing an attacker controls. Pre-dial is
 * the opposite: the body IS the answer, and placing a call depends on it.
 *
 * So the security primitive is shared and the response handling is not. Destination validation,
 * DNS re-resolution, connection pinning and the hard deadline are the same code path the rest
 * of the platform's outbound HTTP uses; what is added here is a bounded, content-type-checked
 * body read.
 *
 * ## Fail closed, without exception
 *
 * Every ambiguity is a refusal to dial. A missing `eligible`, a non-boolean `eligible`
 * (including the string `"true"`), a malformed body, any non-2xx status, a redirect, an
 * oversized body, a wrong content type, an unreachable host, a DNS failure, a timeout -- all of
 * them produce `failed`, and `failed` never places a call.
 *
 * The reason is asymmetric cost. Wrongly skipping a contact is a call that does not happen.
 * Wrongly dialing one is a call to somebody the customer's own system just said not to call,
 * and no amount of retry logic makes that undoable.
 */

/** A decision body is a few bytes. Anything larger is not an answer to this question. */
const MAX_RESPONSE_BYTES = 64 * 1024;

export type PredialOutcome =
  | { decision: "eligible" }
  | { decision: "ineligible" }
  /** `code` is a classified label, never server text: a response body can contain anything. */
  | { decision: "failed"; code: PredialFailureCode };

export type PredialFailureCode =
  | "unsafe_destination"
  | "dns_failure"
  | "transport_error"
  | "timeout"
  | "redirect"
  | "http_error"
  | "invalid_content_type"
  | "body_too_large"
  | "credential_unavailable"
  | "custom_header_unavailable"
  | "payload_encryption_failed"
  | "malformed_body"
  | "missing_eligible"
  | "non_boolean_eligible";

export type PredialRequest = {
  url: string;
  body: string;
  headers: Record<string, string>;
  timeoutMs: number;
  networkRoute?: "default" | "static-egress";
};

export interface PredialClient {
  ask(input: PredialRequest): Promise<PredialOutcome>;
}

export const PREDIAL_CLIENT = Symbol("PREDIAL_CLIENT");

/**
 * Read the decision out of a response body.
 *
 * Exported and pure so every one of its refusals can be tested without a socket. The rules are
 * exact on purpose: `eligible` must be present and must be a real boolean. JSON has a boolean
 * type, a server that means "yes" can say `true`, and accepting `"true"`, `1` or `"yes"` would
 * mean guessing at intent when the cost of guessing wrong is phoning someone.
 */
export function readPredialDecision(raw: string): PredialOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { decision: "failed", code: "malformed_body" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { decision: "failed", code: "malformed_body" };
  }
  if (!Object.hasOwn(parsed, "eligible")) {
    return { decision: "failed", code: "missing_eligible" };
  }
  const eligible = (parsed as { eligible: unknown }).eligible;
  if (typeof eligible !== "boolean") {
    return { decision: "failed", code: "non_boolean_eligible" };
  }
  return eligible ? { decision: "eligible" } : { decision: "ineligible" };
}

@Injectable()
export class HttpPredialClient implements PredialClient {
  async ask(input: PredialRequest): Promise<PredialOutcome> {
    let resolved;
    try {
      resolved = await resolvePublicHttpsAddresses(input.url);
    } catch (error) {
      // Both the store-time public-destination refusal and a DNS failure land here. They are
      // distinguished because an operator debugging "my campaign skipped everyone" needs to
      // know whether their URL is disallowed or their DNS is broken.
      const message = error instanceof Error ? error.message : "";
      return {
        decision: "failed",
        code: message.includes("DNS resolution") ? "dns_failure" : "unsafe_destination",
      };
    }

    const url = new URL(input.url);
    const pinned = resolved.records[0]!;

    return new Promise<PredialOutcome>((resolve) => {
      const body = Buffer.from(input.body, "utf8");
      let settled = false;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (outcome: PredialOutcome) => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        resolve(outcome);
      };

      const req = httpsRequest({
        hostname: resolved.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        // Pin the TCP connection to the address that was just validated. Node's default would
        // resolve again here, which is precisely the DNS-rebinding window the validation exists
        // to close.
        lookup: (_hostname, _options, callback) => { callback(null, pinned.address, pinned.family); },
        headers: {
          ...input.headers,
          "content-type": "application/json",
          accept: "application/json",
          "content-length": body.length,
        },
        timeout: input.timeoutMs,
      }, (res) => {
        const status = res.statusCode ?? 0;

        // Never followed. A redirect target would need the whole destination validation
        // repeating, and each hop is another rebinding window -- on a request that decides
        // whether to phone somebody, that trade is not worth making.
        if (status >= 300 && status < 400) {
          res.resume();
          return finish({ decision: "failed", code: "redirect" });
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return finish({ decision: "failed", code: "http_error" });
        }

        const contentType = String(res.headers["content-type"] ?? "");
        if (!contentType.toLowerCase().includes("json")) {
          res.resume();
          return finish({ decision: "failed", code: "invalid_content_type" });
        }

        const chunks: Buffer[] = [];
        let length = 0;
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          // Destroyed rather than merely counted: a server streaming gigabytes must not be able
          // to hold a campaign slot open until the lease expires.
          if (length > MAX_RESPONSE_BYTES) {
            res.destroy();
            return finish({ decision: "failed", code: "body_too_large" });
          }
          chunks.push(chunk);
        });
        res.on("end", () => finish(readPredialDecision(Buffer.concat(chunks).toString("utf8"))));
        res.on("error", () => finish({ decision: "failed", code: "transport_error" }));
      });

      // Node's `timeout` is an inactivity timeout, not a wall-clock deadline. Without this a
      // peer trickling one byte at a time keeps the slot held past its lease.
      deadline = setTimeout(() => {
        req.destroy(new Error("predial deadline exceeded"));
        finish({ decision: "failed", code: "timeout" });
      }, input.timeoutMs);
      req.on("timeout", () => {
        req.destroy(new Error("predial timed out"));
        finish({ decision: "failed", code: "timeout" });
      });
      req.on("error", () => finish({ decision: "failed", code: "transport_error" }));
      req.write(body);
      req.end();
    });
  }
}
