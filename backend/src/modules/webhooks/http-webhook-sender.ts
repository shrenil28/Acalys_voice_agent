import { request as httpsRequest } from "node:https";
import { Injectable } from "@nestjs/common";
import { resolvePublicHttpsAddresses } from "../../common/security/outbound-http.js";
import type { WebhookDeliveryResult, WebhookSender } from "./webhook-sender.js";

@Injectable()
export class HttpWebhookSender implements WebhookSender {
  async send(input: { url: string; body: string; headers: Record<string, string>; timeoutMs: number }): Promise<WebhookDeliveryResult> {
    let resolved;
    try {
      resolved = await resolvePublicHttpsAddresses(input.url);
    } catch {
      return { outcome: "failed", retryable: false, reason: "unsafe destination", reasonCode: "unsafe_destination" };
    }
    const url = new URL(input.url);
    const pinned = resolved.records[0]!;

    return new Promise((resolve) => {
      const body = Buffer.from(input.body, "utf8");
      let settled = false;
      let timedOut = false;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (result: WebhookDeliveryResult) => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        resolve(result);
      };

      const req = httpsRequest({
        hostname: resolved.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        // Pin the actual TCP connection to the address validated above. A fresh DNS lookup here
        // (the default behavior) could resolve to a different, unsafe address a moment later.
        lookup: (_hostname, _options, callback) => { callback(null, pinned.address, pinned.family); },
        headers: { ...input.headers, "content-length": body.length },
        timeout: input.timeoutMs,
      }, (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          finish({ outcome: "delivered", statusCode: status });
        } else if (status >= 300 && status < 400) {
          finish({ outcome: "failed", retryable: false, reason: "redirect response is not followed", statusCode: status, reasonCode: "redirect_refused" });
        } else if (status >= 500 || status === 429) {
          finish({ outcome: "failed", retryable: true, reason: "endpoint returned non-success status", statusCode: status, reasonCode: "http_status" });
        } else {
          finish({ outcome: "failed", retryable: false, reason: "endpoint returned non-success status", statusCode: status, reasonCode: "http_status" });
        }
      });
      // Node's request timeout is an inactivity timeout, not a hard wall-clock deadline. A peer
      // can otherwise keep a connection alive long enough to outlive the ownership lease.
      deadline = setTimeout(() => {
        timedOut = true;
        req.destroy(new Error("webhook delivery deadline exceeded"));
      }, input.timeoutMs);
      req.on("timeout", () => {
        timedOut = true;
        req.destroy(new Error("webhook delivery timed out"));
      });
      req.on("error", () => finish({
        outcome: "failed",
        retryable: true,
        reason: timedOut ? "delivery timed out" : "transport error",
        reasonCode: timedOut ? "timeout" : "transport_error",
      }));
      req.write(body);
      req.end();
    });
  }
}
