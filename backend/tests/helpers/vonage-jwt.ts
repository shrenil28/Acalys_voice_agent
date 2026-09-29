import { createHash, createHmac } from "node:crypto";

/**
 * A Vonage signed-callback JWT as Vonage sends it: HS256 over the account's signature secret, with
 * `iss`, `api_key`, `iat`, `jti` and the SHA-256 (hex) of the exact body as `payload_hash`.
 * `mutate` lets a test break exactly one claim.
 */
export function vonageToken(input: {
  secret: string;
  apiKey: string;
  body: string | Buffer;
  iat?: number;
  header?: Record<string, unknown>;
  mutate?: (claims: Record<string, unknown>) => Record<string, unknown>;
}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const claims: Record<string, unknown> = {
    iat: input.iat ?? Math.floor(Date.now() / 1000),
    jti: "0d6f5b1e-5c53-4a4e-9c53-fixture",
    iss: "Vonage",
    api_key: input.apiKey,
    application_id: "fixture-application",
    payload_hash: createHash("sha256").update(input.body).digest("hex"),
  };
  const header = encode(input.header ?? { alg: "HS256", typ: "JWT" });
  const payload = encode(input.mutate ? input.mutate(claims) : claims);
  const signature = createHmac("sha256", input.secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}
