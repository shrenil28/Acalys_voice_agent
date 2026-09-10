import { createHmac } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { isSafeHttpFieldValue } from "../../common/security/outbound-http.js";
import { encryptJsonPaths, JsonFieldEncryptionError } from "../../common/security/json-field-encryption.js";
import { CredentialService, type ResolvedServerAuthCredential } from "./credential.service.js";
import { OAUTH_TOKEN_CLIENT, type OAuthTokenClient } from "./oauth-token.client.js";

export const SERVER_AUTH_TIMESTAMP_HEADER = "x-acalys-auth-timestamp";
export const SERVER_AUTH_SIGNATURE_HEADER = "x-acalys-auth-signature";
const TOKEN_TIMEOUT_MS = 10_000;
const MAX_CACHE_ENTRIES = 1_000;

export class ServerAuthError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ServerAuthError";
  }
}

type CachedToken = { authorization: string; expiresAtMs: number };

/** Applies a stored OAuth2, HMAC or Bearer credential at the last responsible moment. */
@Injectable()
export class ServerAuthService {
  private readonly tokenCache = new Map<string, CachedToken>();
  private readonly tokenFlights = new Map<string, Promise<CachedToken>>();

  constructor(
    private readonly credentials: CredentialService,
    @Inject(OAUTH_TOKEN_CLIENT) private readonly oauth: OAuthTokenClient,
  ) {}

  async headers(input: {
    orgId: string;
    credentialId: string | null;
    body: string;
    existingHeaders?: Record<string, string>;
  }): Promise<Record<string, string>> {
    if (!input.credentialId) return {};
    const credential = await this.resolve(input.orgId, input.credentialId);
    return this.headersFor(credential, input.body, input.existingHeaders);
  }

  /**
   * Prepare one authenticated JSON request from one current credential resolution.
   *
   * Encryption and signing deliberately share the resolution: a rotation cannot encrypt with
   * one secret version and sign with the next. The transformed body is returned so callers can
   * apply their platform webhook signature to the exact bytes that will leave the process.
   */
  async prepare(input: {
    orgId: string;
    credentialId: string | null;
    body: string;
    encryptedPaths: readonly string[];
    existingHeaders?: Record<string, string>;
  }): Promise<{ body: string; headers: Record<string, string> }> {
    if (!input.credentialId) {
      if (input.encryptedPaths.length > 0) throw new ServerAuthError("payload_encryption_unavailable");
      return { body: input.body, headers: {} };
    }
    const credential = await this.resolve(input.orgId, input.credentialId);
    let body = input.body;
    if (input.encryptedPaths.length > 0) {
      try {
        const parsed: unknown = JSON.parse(body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new JsonFieldEncryptionError("encrypted_value_invalid");
        }
        body = JSON.stringify(encryptJsonPaths(
          parsed as Record<string, unknown>,
          input.encryptedPaths,
          credential,
        ));
      } catch {
        throw new ServerAuthError("payload_encryption_failed");
      }
    }
    return { body, headers: await this.headersFor(credential, body, input.existingHeaders) };
  }

  private async resolve(orgId: string, credentialId: string): Promise<ResolvedServerAuthCredential> {
    try {
      return await this.credentials.resolveServerAuthCredential(orgId, credentialId);
    } catch {
      throw new ServerAuthError("credential_unavailable");
    }
  }

  private async headersFor(
    credential: ResolvedServerAuthCredential,
    body: string,
    existingHeaders?: Record<string, string>,
  ): Promise<Record<string, string>> {
    const occupied = new Set(Object.keys(existingHeaders ?? {}).map((name) => name.toLowerCase()));
    if (credential.kind === "bearer") {
      if (occupied.has("authorization")) throw new ServerAuthError("credential_header_conflict");
      const value = `Bearer ${credential.secret}`;
      if (!isSafeHttpFieldValue(value)) throw new ServerAuthError("credential_value_invalid");
      return { authorization: value };
    }
    if (credential.kind === "hmac") {
      if (occupied.has(SERVER_AUTH_TIMESTAMP_HEADER) || occupied.has(SERVER_AUTH_SIGNATURE_HEADER)) {
        throw new ServerAuthError("credential_header_conflict");
      }
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const digest = createHmac("sha256", credential.secret)
        .update(`${timestamp}.${body}`)
        .digest("hex");
      return {
        [SERVER_AUTH_TIMESTAMP_HEADER]: timestamp,
        [SERVER_AUTH_SIGNATURE_HEADER]: `sha256=${digest}`,
      };
    }
    if (occupied.has("authorization")) throw new ServerAuthError("credential_header_conflict");
    return { authorization: await this.oauthAuthorization(credential) };
  }

  private async oauthAuthorization(credential: ResolvedServerAuthCredential): Promise<string> {
    const key = `${credential.id}:${credential.secretVersion}`;
    const now = Date.now();
    const cached = this.tokenCache.get(key);
    if (cached && cached.expiresAtMs > now + 5_000) return cached.authorization;
    const existing = this.tokenFlights.get(key);
    if (existing) return (await existing).authorization;

    const flight = this.acquire(credential, now);
    this.tokenFlights.set(key, flight);
    try {
      const token = await flight;
      // Rotation is visible on the next resolve: keep only this credential's current version.
      for (const cacheKey of this.tokenCache.keys()) {
        if (cacheKey.startsWith(`${credential.id}:`) && cacheKey !== key) this.tokenCache.delete(cacheKey);
      }
      if (this.tokenCache.size >= MAX_CACHE_ENTRIES) this.tokenCache.delete(this.tokenCache.keys().next().value!);
      this.tokenCache.set(key, token);
      return token.authorization;
    } finally {
      this.tokenFlights.delete(key);
    }
  }

  private async acquire(credential: ResolvedServerAuthCredential, now: number): Promise<CachedToken> {
    try {
      const token = await this.oauth.acquire({
        tokenUrl: credential.tokenUrl!,
        clientId: credential.clientId!,
        clientSecret: credential.secret,
        scope: credential.scope,
        timeoutMs: TOKEN_TIMEOUT_MS,
      });
      const authorization = `${token.tokenType} ${token.accessToken}`;
      if (!isSafeHttpFieldValue(authorization)) throw new Error("oauth_token_invalid");
      const lifetimeMs = token.expiresInSeconds * 1000;
      const skewMs = Math.min(30_000, Math.max(1_000, Math.floor(lifetimeMs / 10)));
      return { authorization, expiresAtMs: now + Math.max(1_000, lifetimeMs - skewMs) };
    } catch {
      throw new ServerAuthError("oauth_token_unavailable");
    }
  }
}
