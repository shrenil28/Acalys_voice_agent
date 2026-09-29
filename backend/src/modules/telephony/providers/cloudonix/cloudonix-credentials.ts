import { z } from "zod";

/**
 * Cloudonix account credentials, schema version 1.
 *
 * - `domain` is the Cloudonix domain's full name (`acme.cloudonix.net`, or a customer's own
 *   hostname). It names the domain in every API path and is what Cloudonix puts in its requests'
 *   `Domain`, so it is held to a lower-case DNS name.
 * - `apiKey` is a domain API key, sent as a bearer token.
 *
 * Strict: an unknown field is refused.
 */
export const CLOUDONIX_DOMAIN_PATTERN = /^(?=.{4,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export const CloudonixCredentialsV1Schema = z.object({
  domain: z.string().regex(CLOUDONIX_DOMAIN_PATTERN, "Use the Cloudonix domain name, such as acme.cloudonix.net."),
  apiKey: z.string().regex(/^[\x21-\x7e]{16,512}$/, "Use a Cloudonix domain API key."),
}).strict();

export type CloudonixCredentials = z.infer<typeof CloudonixCredentialsV1Schema>;
