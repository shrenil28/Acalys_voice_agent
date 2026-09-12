import { request as httpsRequest } from "node:https";
import { Injectable } from "@nestjs/common";
import { resolvePublicHttpsAddresses } from "../../common/security/outbound-http.js";

const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

export type OAuthToken = { accessToken: string; tokenType: string; expiresInSeconds: number };

export interface OAuthTokenClient {
  acquire(input: {
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    scope: string;
    timeoutMs: number;
  }): Promise<OAuthToken>;
}

export const OAUTH_TOKEN_CLIENT = Symbol("OAUTH_TOKEN_CLIENT");

/** OAuth client-credentials transport with the same DNS/redirect/timeout boundaries as webhooks. */
@Injectable()
export class HttpOAuthTokenClient implements OAuthTokenClient {
  async acquire(input: Parameters<OAuthTokenClient["acquire"]>[0]): Promise<OAuthToken> {
    const resolved = await resolvePublicHttpsAddresses(input.tokenUrl);
    const url = new URL(input.tokenUrl);
    const pinned = resolved.records[0]!;
    const form = new URLSearchParams({ grant_type: "client_credentials" });
    if (input.scope !== "") form.set("scope", input.scope);
    const body = Buffer.from(form.toString(), "utf8");
    const basic = Buffer.from(`${input.clientId}:${input.clientSecret}`, "utf8").toString("base64");

    return new Promise((resolve, reject) => {
      let settled = false;
      let deadline: NodeJS.Timeout | undefined;
      const finish = (error?: Error, token?: OAuthToken) => {
        if (settled) return;
        settled = true;
        if (deadline) clearTimeout(deadline);
        if (error) reject(error);
        else resolve(token!);
      };
      const req = httpsRequest({
        hostname: resolved.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
        headers: {
          accept: "application/json",
          authorization: `Basic ${basic}`,
          "content-type": "application/x-www-form-urlencoded",
          "content-length": body.length,
        },
      }, (response) => {
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          response.resume();
          finish(new Error(status >= 300 && status < 400 ? "oauth_redirect_refused" : "oauth_endpoint_rejected"));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_TOKEN_RESPONSE_BYTES) {
            response.destroy(new Error("oauth_response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            const accessToken = value.access_token;
            const tokenType = value.token_type ?? "Bearer";
            const expiresIn = typeof value.expires_in === "string" ? Number(value.expires_in) : value.expires_in;
            if (typeof accessToken !== "string" || accessToken.length < 1 || accessToken.length > 8192) {
              throw new Error("oauth_token_invalid");
            }
            if (typeof tokenType !== "string" || !/^[A-Za-z][A-Za-z0-9+.-]{0,31}$/.test(tokenType)) {
              throw new Error("oauth_token_type_invalid");
            }
            if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
              throw new Error("oauth_expiry_invalid");
            }
            finish(undefined, {
              accessToken,
              tokenType,
              expiresInSeconds: Math.min(Math.floor(expiresIn), 24 * 60 * 60),
            });
          } catch (error) {
            finish(error instanceof Error ? error : new Error("oauth_response_invalid"));
          }
        });
      });
      deadline = setTimeout(() => req.destroy(new Error("oauth_timeout")), input.timeoutMs);
      req.on("error", (error) => finish(error));
      req.write(body);
      req.end();
    });
  }
}
