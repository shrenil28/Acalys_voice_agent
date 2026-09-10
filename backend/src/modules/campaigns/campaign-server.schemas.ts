import { z } from "zod";
import {
  AUTH_HEADER_NAMES,
  DEFAULT_TIMEOUT_SECONDS,
  HttpHeaderSchema,
  MAX_HEADER_NAME_LENGTH,
  MAX_RUNTIME_SERVER_HEADERS,
  PAYLOAD_ENCRYPTION_SUPPORTED,
  ServerTimeoutSchema,
  ServerUrlSchema,
  StaticEgressSchema,
} from "../assistants/runtime-server.schemas.js";

/**
 * Where a Campaign reports on itself, and where its pre-dial questions go.
 *
 * ## Why this is its own module rather than a reuse of the phone number's
 *
 * A phone number's server configuration is CURRENT configuration for one destination: edit
 * it and the next call reports to the new place. A campaign's is FROZEN configuration for
 * one campaign: it is chosen at launch and must keep meaning what it meant then, because a
 * contact dispatched in hour two has to reach the destination the operator agreed to in
 * hour zero.
 *
 * The stored shapes look similar because the security split is the same one -- and it is
 * imported, not restated, so there is exactly one definition of what a safe outbound header
 * is. What differs is lifecycle, and lifecycle is not something a shared schema can express.
 *
 * ## The secret split, inherited deliberately
 *
 * Non-secret configuration lives in `campaigns.server`:
 *
 *     url, timeoutSeconds, header NAMES, networkPolicy, encryptedPaths, backoffPlan
 *
 * Header VALUES live encrypted in `campaign_server_headers`, and the credential lives in a
 * real column so a composite foreign key can prove same-organization ownership. Neither is
 * ever copied into this document, so a configuration read can describe the integration
 * without decrypting anything and a diff or a log line cannot leak one.
 *
 * The credential itself is a REFERENCE, resolved at delivery time from current secret
 * storage. This is the same choice the Assistant Runtime Server makes and for the same
 * reason: freezing credential plaintext onto a campaign would make revocation
 * unenforceable for exactly the long-running thing that most needs it to work.
 *
 * ## Where this deliberately differs from the reference platform's `Server`
 *
 * 1. `headers` is an ORDERED LIST of `{name}` rather than a `Record<string, unknown>` map.
 *    A map has no defined ordering, and it puts secret values into a structure that gets
 *    diffed and logged. The compatibility presenter converts on the way in and out, so the
 *    public shape is unchanged.
 *
 * 2. An `Authorization` header is REFUSED when a credential is attached, rather than
 *    silently overriding it. Two competing auth sources where the raw one bypasses
 *    rotation, revocation and audit is not a feature.
 *
 * 3. `staticIpAddressesEnabled` and `encryptedPaths` are modelled and refused, because
 *    Acalys operates no fixed egress range and has no payload encryption plan. Storing
 *    them would return a configuration that implies a guarantee we are not providing.
 */

export const MAX_CAMPAIGN_SERVER_HEADERS = MAX_RUNTIME_SERVER_HEADERS;

/**
 * The retry schedule for campaign serverMessage delivery.
 *
 * Named `backoffPlan` on the wire for compatibility. Carries `maxDelaySeconds`, which the
 * reference shape does not: an exponential schedule with no ceiling grows without bound, and
 * a campaign can emit twenty thousand messages.
 */
const BackoffPlanObject = z.object({
  type: z.enum(["fixed", "exponential"]).default("exponential"),
  maxRetries: z.number().int().min(0).max(10).default(5),
  baseDelaySeconds: z.number().int().min(1).max(60).default(1),
  maxDelaySeconds: z.number().int().min(1).max(600).default(300),
}).strict();

const BackoffPlanSchema = BackoffPlanObject.superRefine((plan, ctx) => {
  if (plan.maxDelaySeconds < plan.baseDelaySeconds) {
    ctx.addIssue({
      code: "custom",
      path: ["maxDelaySeconds"],
      message: "maxDelaySeconds must be greater than or equal to baseDelaySeconds.",
    });
  }
});

const NetworkPolicySchema = z.object({ staticEgressEnabled: StaticEgressSchema }).strict();

const EncryptedPathsSchema = z.array(z.string().trim().min(1).max(256)).max(50)
  .refine((paths) => paths.length === 0 || PAYLOAD_ENCRYPTION_SUPPORTED, {
    message: "Request-body encryption is not available yet. Acalys has no payload encryption plan, so these paths would be stored without being applied.",
  });

const CampaignServerObject = z.object({
  url: ServerUrlSchema,
  timeoutSeconds: ServerTimeoutSchema,
  credentialId: z.string().trim().min(1).max(100).nullable(),
  headers: z.array(HttpHeaderSchema).max(MAX_CAMPAIGN_SERVER_HEADERS),
  networkPolicy: NetworkPolicySchema,
  encryptedPaths: EncryptedPathsSchema,
  backoffPlan: BackoffPlanSchema.nullable(),
}).strict();

/**
 * The complete configuration with its cross-field rules.
 *
 * They belong on the whole value rather than on any part of it: whether an `Authorization`
 * header conflicts depends on whether a credential ends up attached, and whether headers
 * make sense at all depends on whether a URL does.
 */
export const CampaignServerSchema = CampaignServerObject.superRefine((config, ctx) => {
  const seen = new Set<string>();
  config.headers.forEach((header, index) => {
    const key = header.name.toLowerCase();
    // Last-one-wins on a duplicate would make the effective request depend on array order
    // the customer cannot see.
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", path: ["headers", index, "name"], message: "Duplicate header name." });
    }
    seen.add(key);

    if (AUTH_HEADER_NAMES.has(key) && config.credentialId !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["headers", index, "name"],
        message: "Remove the Authorization header or detach the credential. Acalys will not let a raw header shadow a credential, because that would bypass the credential's rotation and revocation.",
      });
    }
  });

  // Authentication, headers and a retry schedule exist to make a request. Without a
  // destination there is no request, and storing them would read as a configured
  // integration that can never fire.
  if (config.url === "") {
    if (config.credentialId !== null) {
      ctx.addIssue({ code: "custom", path: ["credentialId"], message: "Set a Server URL before attaching a credential." });
    }
    if (config.headers.length > 0) {
      ctx.addIssue({ code: "custom", path: ["headers"], message: "Set a Server URL before adding request headers." });
    }
    if (config.backoffPlan !== null) {
      ctx.addIssue({ code: "custom", path: ["backoffPlan"], message: "Set a Server URL before configuring a backoff plan." });
    }
  }
});

export type CampaignServerInput = z.infer<typeof CampaignServerSchema>;
export type CampaignBackoffPlan = z.infer<typeof BackoffPlanSchema>;

/**
 * The stored, non-secret document written to `campaigns.server`.
 *
 * Header VALUES never appear -- only names, in submitted order, because that is the order
 * the request will send them in and it is user-meaningful. `credentialId` is absent too: it
 * lives in its own column so a composite foreign key can prove same-organization ownership
 * and `ON DELETE RESTRICT` can refuse to delete a credential a campaign still authenticates
 * with. Neither of those is expressible as a key inside a JSON document. Reads recombine
 * the two.
 */
export type CampaignServerStored = {
  url: string;
  timeoutSeconds: number;
  headerNames: string[];
  encryptedPaths: string[];
  networkPolicy: { staticEgressEnabled: boolean };
  backoffPlan: CampaignBackoffPlan | null;
};

export const DEFAULT_CAMPAIGN_SERVER: CampaignServerStored = {
  url: "",
  timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  headerNames: [],
  encryptedPaths: [],
  networkPolicy: { staticEgressEnabled: false },
  backoffPlan: null,
};

export function toStoredCampaignServer(input: CampaignServerInput): CampaignServerStored {
  return {
    url: input.url,
    timeoutSeconds: input.timeoutSeconds,
    headerNames: input.headers.map((header) => header.name),
    encryptedPaths: [...input.encryptedPaths],
    networkPolicy: { staticEgressEnabled: input.networkPolicy.staticEgressEnabled },
    backoffPlan: input.backoffPlan,
  };
}

/**
 * Fill a stored document out against the current shape.
 *
 * A row written before a field existed comes back missing it, and a row written by hand can
 * be anything at all. Every read goes through here so a malformed document degrades to the
 * safe default -- no destination, and therefore no requests -- rather than reaching the
 * delivery path as a half-configuration.
 */
export function readStoredCampaignServer(raw: unknown): CampaignServerStored {
  const value = (raw ?? {}) as Partial<CampaignServerStored>;
  const timeout = typeof value.timeoutSeconds === "number" && Number.isInteger(value.timeoutSeconds)
    ? value.timeoutSeconds
    : DEFAULT_TIMEOUT_SECONDS;
  const backoff = value.backoffPlan;
  return {
    url: typeof value.url === "string" ? value.url : "",
    timeoutSeconds: timeout,
    headerNames: Array.isArray(value.headerNames)
      ? value.headerNames.filter((name): name is string =>
          typeof name === "string" && name.length > 0 && name.length <= MAX_HEADER_NAME_LENGTH)
      : [],
    encryptedPaths: Array.isArray(value.encryptedPaths)
      ? value.encryptedPaths.filter((path): path is string => typeof path === "string")
      : [],
    networkPolicy: { staticEgressEnabled: value.networkPolicy?.staticEgressEnabled === true },
    backoffPlan: backoff && typeof backoff === "object" ? backoff : null,
  };
}

/**
 * Whether this campaign has anywhere to send anything.
 *
 * The single question both the serverMessage publisher and the pre-dial caller ask before
 * doing any work. Written once so the two cannot disagree about what "configured" means.
 */
export function campaignServerIsConfigured(stored: CampaignServerStored): boolean {
  return stored.url !== "";
}
