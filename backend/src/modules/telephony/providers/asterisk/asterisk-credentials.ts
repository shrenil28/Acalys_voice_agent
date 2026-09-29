import { isIP } from "node:net";
import { z } from "zod";
import { isForbiddenLiteralHost } from "../../../../common/security/outbound-http.js";

/**
 * A customer's own Asterisk (or any PBX speaking SIP), connected as a plain SIP trunk -- the way
 * Vapi, Retell and LiveKit connect Asterisk. Schema version 1.
 *
 * - `host`, `port`, `transport`: where LiveKit sends the organization's outbound calls. A public
 *   DNS name or IPv4 address; nothing internal, since Acalys' media plane dials it.
 * - `signallingAddresses`: the public IPv4 addresses (or ranges no wider than /24) the PBX sends
 *   its SIP from. LiveKit accepts the PBX's calls only from these.
 * - `inboundUsername`/`inboundPassword`: the digest credential the PBX presents to LiveKit, in its
 *   PJSIP `outbound_auth`. Required as well as the addresses: defence in depth.
 * - `outboundUsername`/`outboundPassword`: the digest credential LiveKit presents to the PBX.
 *
 * Both passwords are the customer's choice and held to a strength floor. Strict: an unknown field
 * is refused.
 */
const HOSTNAME = /^(?=.{4,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SIP_USERNAME = /^[A-Za-z0-9_.-]{4,64}$/;

const Password = z.string().min(16).max(128)
  .regex(/^[\x21-\x7e]+$/, "Use printable characters without spaces.")
  .regex(/[a-z]/, "Include a lower-case letter.")
  .regex(/[A-Z]/, "Include an upper-case letter.")
  .regex(/[0-9]/, "Include a digit.");

/** A public IPv4 address, or a public IPv4 range no wider than /24. */
export function isAcceptableSignallingAddress(value: string): boolean {
  const [address = "", prefix, ...rest] = value.split("/");
  if (rest.length > 0 || isIP(address) !== 4 || isForbiddenLiteralHost(address)) return false;
  if (prefix === undefined) return true;
  if (!/^[0-9]{2}$/.test(prefix)) return false;
  const bits = Number(prefix);
  if (bits < 24 || bits > 32) return false;
  // The range must be written by its network address, so what is allowed is what is read.
  const numeric = address.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);
  return numeric % 2 ** (32 - bits) === 0;
}

/** A host LiveKit may dial: a public DNS name or a public IPv4 literal. */
export function isAcceptablePbxHost(value: string): boolean {
  if (isIP(value) === 4) return !isForbiddenLiteralHost(value);
  return HOSTNAME.test(value) && !isForbiddenLiteralHost(value);
}

/** The fields alone; `AsteriskCredentialsV1Schema` adds the cross-field rule. */
export const AsteriskCredentialsV1Fields = z.object({
  host: z.string().refine(isAcceptablePbxHost, "Use a public DNS name or IPv4 address, in lower case."),
  port: z.number().int().min(1).max(65_535),
  transport: z.enum(["udp", "tcp", "tls"]),
  signallingAddresses: z.array(z.string().refine(isAcceptableSignallingAddress, "Use public IPv4 addresses, or ranges no wider than /24."))
    .min(1).max(10)
    .refine((values) => new Set(values).size === values.length, "List each address once."),
  inboundUsername: z.string().regex(SIP_USERNAME, "Use 4-64 letters, digits, dots, dashes or underscores."),
  inboundPassword: Password,
  outboundUsername: z.string().regex(SIP_USERNAME, "Use 4-64 letters, digits, dots, dashes or underscores."),
  outboundPassword: Password,
}).strict();

export const AsteriskCredentialsV1Schema = AsteriskCredentialsV1Fields.refine(
  (value) => value.inboundPassword !== value.outboundPassword,
  { message: "Use a different password in each direction.", path: ["outboundPassword"] },
);

export type AsteriskCredentials = z.infer<typeof AsteriskCredentialsV1Schema>;
