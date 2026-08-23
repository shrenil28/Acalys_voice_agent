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
    } catch (error) {
      return { outcome: "failed", retryable: false, reason: `unsafe destination: ${(error as Error).message}` };
    }
    const url = new URL(input.url);
    const pinned = resolved.records[0]!;

    return new Promise((resolve) => {
      const body = Buffer.from(input.body, "utf8");
      const req = httpsRequest({
        hostname: url.hostname,
        port: 443,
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
          resolve({ outcome: "delivered", statusCode: status });
        } else if (status >= 300 && status < 400) {
          resolve({ outcome: "failed", retryable: false, reason: `redirect response ${status} is not followed` });
        } else if (status >= 500 || status === 429) {
          resolve({ outcome: "failed", retryable: true, reason: `endpoint responded ${status}` });
        } else {
          resolve({ outcome: "failed", retryable: false, reason: `endpoint responded ${status}` });
        }
      });
      req.on("timeout", () => req.destroy(new Error("webhook delivery timed out")));
      req.on("error", (error) => resolve({ outcome: "failed", retryable: true, reason: error.message }));
      req.write(body);
      req.end();
    });
  }
}
