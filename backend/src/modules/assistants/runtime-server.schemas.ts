import { z } from "zod";
import { isPublicHttpsUrl, isSafeHttpFieldName, isSafeHttpFieldValue } from "../../common/security/outbound-http.js";
import {
  DEFAULT_RUNTIME_MESSAGE_TYPES,
  RUNTIME_MESSAGE_TYPES,
  isRuntimeMessageType,
  normalizeRuntimeMessageSelection,
  type RuntimeMessageType,
} from "../../common/runtime/runtime-message-catalog.js";

/**
 * The canonical Acalys **Runtime Server** configuration for an Assistant.
 *
 * This is the destination the future voice runtime posts live-call runtime messages to. It
 * is NOT the platform-webhook destination (`assistants.platform_webhook_url`), which routes
 * control-plane domain events using CURRENT configuration. Runtime Server configuration is
 * versioned Assistant behaviour: a Call pinned to Assistant v7 must resolve v7's Runtime
 * Server even after the draft has moved on.
 *
 * ## Secret vs versioned split
 *
 * Non-secret configuration is versioned into immutable Assistant snapshots:
 *
 *     url, timeoutSeconds, messages, retryPolicy, networkPolicy,
 *     encryptionPolicy, credentialId, header NAMES
 *
 * Secret material is deliberately NOT copied into version snapshots:
 *
 *     the shared signing secret, header VALUES, credential client secrets
 *
 * Those resolve from current secret storage at delivery time. That is the existing Acalys
 * behaviour for `serverUrlSecret` and it is the correct one: rotating or revoking a secret
 * must take effect immediately, including for a Call pinned to an older Assistant version.
 * The alternative -- freezing secret plaintext into an immutable snapshot -- would make
 * revocation unenforceable and would scatter copies of live credentials across every
 * published version. This split is a deliberate, documented semantic, not an accident.
 *
 * ## Deliberate differences from the reference platform
 *
 * 1. Headers are an ORDERED LIST of `{name}` with values held encrypted outside this
 *    object, not a plain `{name: value}` map. A map has no defined ordering, which makes
 *    snapshot hashing and version diffing non-deterministic, and it puts secret values
 *    directly into a diffable, loggable structure.
 *
 * 2. A header named `Authorization` is REJECTED when a credential is attached. The
 *    reference platform lets a raw `Authorization` header silently override `credentialId`,
 *    which creates two competing auth sources where the raw one bypasses the credential's
 *    rotation, revocation and audit entirely. Acalys fails loudly instead.
 *
 * 3. `retryPolicy` carries `maxDelaySeconds`. Exponential backoff without a ceiling grows
 *    without bound; the reference platform documents no cap.
 *
 * 4. `timeoutSeconds` is an integer. Sub-second precision on an outbound HTTP timeout has
 *    no operational meaning and only widens the validation surface.
 */

/** Reserved headers the caller may never set: they are owned by the transport or by auth. */
const RESERVED_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "content-type",
  "connection",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "expect",
]);

/** Set only by the credential/secret layer, never by a user-supplied header. */
export const AUTH_HEADER_NAMES = new Set(["authorization", "proxy-authorization"]);

export const MAX_RUNTIME_SERVER_HEADERS = 25;
export const MAX_HEADER_NAME_LENGTH = 128;
export const MAX_HEADER_VALUE_LENGTH = 2_048;
export const MIN_TIMEOUT_SECONDS = 1;
export const MAX_TIMEOUT_SECONDS = 300;
export const DEFAULT_TIMEOUT_SECONDS = 20;

/**
 * Capabilities that are modelled but cannot be honoured yet because the owning Acalys
 * subsystem does not exist. Validation rejects enabling them rather than storing a value
 * that would silently do nothing, so the API never returns a configuration implying an
 * operational guarantee Acalys is not providing.
 */
export const STATIC_EGRESS_SUPPORTED = false;
export const PAYLOAD_ENCRYPTION_SUPPORTED = false;

/** Empty means "no destination configured", which is a valid, explicit state. */
export const ServerUrlSchema = z.union([
  z.literal(""),
  z.string().trim().min(1).max(2_048).refine(isPublicHttpsUrl, {
    message: "Server URL must be a public HTTPS URL. Private, loopback, link-local and metadata addresses are rejected.",
  }),
]);

export const ServerTimeoutSchema = z.number().int().min(MIN_TIMEOUT_SECONDS).max(MAX_TIMEOUT_SECONDS);

/** Modelled, and refused while this runtime-server surface has no outbound consumer. */
export const StaticEgressSchema = z.boolean().refine((enabled) => !enabled || STATIC_EGRESS_SUPPORTED, {
  message: "Static egress cannot be enabled until this server surface has an outbound runtime consumer.",
});

/**
 * One outbound header, shared with every other Acalys surface that lets a customer add
 * headers to a request Acalys makes on their behalf.
 *
 * Exported rather than copied: the reserved-name list and the field-safety rules are a
 * security boundary, and a second definition of that boundary is a second thing to forget to
 * update when the list changes.
 */
export const HttpHeaderSchema = z.object({
  name: z.string().trim().min(1).max(MAX_HEADER_NAME_LENGTH)
    .refine(isSafeHttpFieldName, { message: "Header name contains characters that are not valid in an HTTP field name." })
    .refine((name) => !RESERVED_HEADER_NAMES.has(name.toLowerCase()), {
      message: "This header is controlled by Acalys and cannot be set here.",
    }),
  /**
   * Write-only. Reads return "" because the stored value is encrypted and never echoed,
   * exactly as `serverUrlSecret` behaves.
   */
  value: z.string().max(MAX_HEADER_VALUE_LENGTH)
    .refine(isSafeHttpFieldValue, { message: "Header value contains characters that are not valid in an HTTP field value." }),
}).strict();

export const RetryPolicyObject = z.object({
  strategy: z.enum(["fixed", "exponential"]),
  maxRetries: z.number().int().min(0).max(10),
  baseDelaySeconds: z.number().int().min(1).max(60),
  /** Acalys addition: an exponential schedule with no ceiling is unbounded. */
  maxDelaySeconds: z.number().int().min(1).max(600),
  nonRetryableStatusCodes: z.array(z.number().int().min(100).max(599)).max(40),
}).strict();

/** The retry policy shape, shared with Function Tools (`fn.retryPolicy`): one retry vocabulary for Acalys. */
export const RetryPolicySchema = RetryPolicyObject.superRefine((policy, ctx) => {
  if (policy.maxDelaySeconds < policy.baseDelaySeconds) {
    ctx.addIssue({
      code: "custom",
      path: ["maxDelaySeconds"],
      message: "maxDelaySeconds must be greater than or equal to baseDelaySeconds.",
    });
  }
});

const NetworkPolicySchema = z.object({
  staticEgressEnabled: StaticEgressSchema,
}).strict();

const EncryptionPolicySchema = z.object({
  encryptedPaths: z.array(z.string().trim().min(1).max(256)).max(50)
    .refine((paths) => paths.length === 0 || PAYLOAD_ENCRYPTION_SUPPORTED, {
      message: "Request-body encryption is not available yet. Acalys has no payload encryption plan, so these paths would be stored without being applied.",
    }),
}).strict();

const RuntimeServerConfigObject = z.object({
  url: ServerUrlSchema,
  timeoutSeconds: ServerTimeoutSchema,
  messages: z.array(z.string().refine(isRuntimeMessageType, {
    message: "Unknown runtime message type. Runtime message subscriptions must name a type registered in the Acalys runtime message catalog.",
  })).max(RUNTIME_MESSAGE_TYPES.length),
  credentialId: z.string().trim().min(1).max(100).nullable(),
  headers: z.array(HttpHeaderSchema).max(MAX_RUNTIME_SERVER_HEADERS),
  retryPolicy: RetryPolicySchema,
  networkPolicy: NetworkPolicySchema,
  encryptionPolicy: EncryptionPolicySchema,
}).strict();

/**
 * The full configuration, including the cross-field rules.
 *
 * Cross-field rules live here rather than on the patch schema because they can only be
 * judged on a COMPLETE configuration: whether an Authorization header conflicts depends on
 * whether a credential ends up attached, which a partial patch cannot know. The service
 * merges a patch over stored state and validates the result with this schema, so the rules
 * are enforced against what would actually be persisted.
 */
export const RuntimeServerConfigSchema = RuntimeServerConfigObject.superRefine((config, ctx) => {
  const seen = new Set<string>();
  config.headers.forEach((header, index) => {
    const key = header.name.toLowerCase();
    // Duplicate header names are rejected rather than given last-one-wins semantics, which
    // would make the effective request depend on array order the user cannot see.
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

  // Configuration that only matters when there is somewhere to send to. Rejecting this
  // early stops an Assistant from carrying a subscription that can never fire.
  if (config.url === "" && config.messages.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["messages"],
      message: "Set a Runtime Server URL before subscribing to runtime messages.",
    });
  }
});

export type RuntimeServerConfigInput = z.infer<typeof RuntimeServerConfigSchema>;

/**
 * A partial patch over stored configuration.
 *
 * Zod refuses `.partial()` on a schema carrying refinements, and rightly so: a partial
 * value cannot satisfy a cross-field rule. Nested sections are made partial individually so
 * that `{ retryPolicy: { maxRetries: 3 } }` means "change maxRetries", not "replace the
 * whole retry policy and default everything else" -- the merge is explicit in
 * `mergeRuntimeServerPatch` rather than emerging from object spreading.
 */
export const RuntimeServerConfigPatchSchema = z.object({
  url: RuntimeServerConfigObject.shape.url.optional(),
  timeoutSeconds: RuntimeServerConfigObject.shape.timeoutSeconds.optional(),
  messages: RuntimeServerConfigObject.shape.messages.optional(),
  credentialId: RuntimeServerConfigObject.shape.credentialId.optional(),
  headers: RuntimeServerConfigObject.shape.headers.optional(),
  retryPolicy: RetryPolicyObject.partial().optional(),
  networkPolicy: NetworkPolicySchema.partial().optional(),
  encryptionPolicy: EncryptionPolicySchema.partial().optional(),
}).strict();

export type RuntimeServerConfigPatch = z.infer<typeof RuntimeServerConfigPatchSchema>;

/**
 * Apply a patch to a current configuration, section by section.
 *
 * Every nested section is merged rather than replaced. Spreading the patch over the current
 * value at the top level would silently drop sibling keys inside any nested object the
 * caller touched, which is exactly the kind of accidental PATCH semantics that produces
 * data loss nobody notices until a call is already in flight.
 */
export function mergeRuntimeServerPatch(
  current: RuntimeServerConfigInput,
  patch: RuntimeServerConfigPatch,
): RuntimeServerConfigInput {
  return {
    url: patch.url ?? current.url,
    timeoutSeconds: patch.timeoutSeconds ?? current.timeoutSeconds,
    messages: patch.messages ?? current.messages,
    credentialId: patch.credentialId !== undefined ? patch.credentialId : current.credentialId,
    headers: patch.headers ?? current.headers,
    retryPolicy: { ...current.retryPolicy, ...patch.retryPolicy },
    networkPolicy: { ...current.networkPolicy, ...patch.networkPolicy },
    encryptionPolicy: { ...current.encryptionPolicy, ...patch.encryptionPolicy },
  };
}

/**
 * The stored, non-secret shape. Header values never appear here: only names and order.
 * This is what is written to `assistants.runtime_server` and frozen into version snapshots.
 */
export type RuntimeServerConfigStored = {
  url: string;
  timeoutSeconds: number;
  messages: RuntimeMessageType[];
  /**
   * NOTE: `credentialId` is deliberately absent. It lives in its own column so the database
   * can enforce same-organization ownership with a composite foreign key and refuse to
   * delete a credential still in use -- neither of which a key inside a JSON document can
   * express. Reads recombine the two; see runtimeServerToInput.
   */
  headerNames: string[];
  retryPolicy: {
    strategy: "fixed" | "exponential";
    maxRetries: number;
    baseDelaySeconds: number;
    maxDelaySeconds: number;
    nonRetryableStatusCodes: number[];
  };
  networkPolicy: { staticEgressEnabled: boolean };
  encryptionPolicy: { encryptedPaths: string[] };
};

/**
 * The immutable-snapshot form: the stored configuration plus the credential identity that
 * was attached when the version was published.
 *
 * `credentialId` appears here even though it is a separate column on the live tables. A
 * snapshot is a historical record rather than a live reference, so it records what was
 * configured; it is deliberately NOT re-attached on restore.
 */
export const RuntimeServerSnapshotSchema = z.object({
  url: z.string().max(2_048),
  timeoutSeconds: z.number().int(),
  messages: z.array(z.string()),
  credentialId: z.string().max(100).nullable(),
  headerNames: z.array(z.string().max(MAX_HEADER_NAME_LENGTH)),
  retryPolicy: RetryPolicyObject,
  networkPolicy: NetworkPolicySchema,
  encryptionPolicy: EncryptionPolicySchema,
}).strict();

export type RuntimeServerSnapshot = z.infer<typeof RuntimeServerSnapshotSchema>;

/**
 * Re-present a frozen snapshot as editable input, so a restore lands on validated current
 * configuration rather than trusting historical bytes.
 *
 * Header values are empty and the credential is dropped: values live in current secret
 * storage, and a credential revoked since publication must not be resurrected by a restore.
 */
export function runtimeServerSnapshotToInput(snapshot: RuntimeServerSnapshot): RuntimeServerConfigInput {
  return {
    url: snapshot.url,
    timeoutSeconds: snapshot.timeoutSeconds,
    // A snapshot may name a type that has since been retired from the catalogue. Dropping
    // it is the deliberate compatibility behaviour: a subscription to a message that can no
    // longer be emitted is dead configuration, and carrying it forward would fail
    // validation and make the whole historical version unrestorable.
    messages: snapshot.messages.filter(isRuntimeMessageType),
    credentialId: null,
    headers: snapshot.headerNames.map((name) => ({ name, value: "" })),
    retryPolicy: { ...snapshot.retryPolicy, nonRetryableStatusCodes: [...snapshot.retryPolicy.nonRetryableStatusCodes] },
    networkPolicy: { ...snapshot.networkPolicy },
    encryptionPolicy: { encryptedPaths: [...snapshot.encryptionPolicy.encryptedPaths] },
  };
}

/**
 * The API representation. Header values are always empty: they are write-only, so a read
 * must never echo them back.
 */
export type RuntimeServerConfigView = Omit<RuntimeServerConfigInput, "headers"> & {
  headers: { name: string; value: "" }[];
};

export function presentRuntimeServer(
  stored: RuntimeServerConfigStored,
  credentialId: string | null,
): RuntimeServerConfigView {
  return {
    ...runtimeServerToInput(stored, credentialId),
    headers: stored.headerNames.map((name) => ({ name, value: "" as const })),
  };
}

/** Freeze live configuration plus its credential reference into the snapshot form. */
export function toRuntimeServerSnapshot(
  stored: RuntimeServerConfigStored,
  credentialId: string | null,
): RuntimeServerSnapshot {
  return {
    url: stored.url,
    timeoutSeconds: stored.timeoutSeconds,
    messages: [...stored.messages],
    credentialId,
    headerNames: [...stored.headerNames],
    retryPolicy: { ...stored.retryPolicy, nonRetryableStatusCodes: [...stored.retryPolicy.nonRetryableStatusCodes] },
    networkPolicy: { ...stored.networkPolicy },
    encryptionPolicy: { encryptedPaths: [...stored.encryptionPolicy.encryptedPaths] },
  };
}

export const DEFAULT_RUNTIME_SERVER: RuntimeServerConfigStored = {
  url: "",
  timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  messages: [],
  headerNames: [],
  retryPolicy: {
    strategy: "fixed",
    maxRetries: 0,
    baseDelaySeconds: 1,
    maxDelaySeconds: 60,
    // The reference platform's documented default. These are client/auth errors that a
    // retry cannot fix, so retrying them only amplifies load against a broken endpoint.
    nonRetryableStatusCodes: [400, 401, 403, 404],
  },
  networkPolicy: { staticEgressEnabled: false },
  encryptionPolicy: { encryptedPaths: [] },
};

/**
 * The subscription a newly created Assistant starts with, applied only once a URL exists.
 * A new Assistant has no URL, so it starts with an empty selection; the defaults are what
 * the dashboard offers the moment a destination is first configured.
 */
export const DEFAULT_RUNTIME_SERVER_MESSAGES = DEFAULT_RUNTIME_MESSAGE_TYPES;

/**
 * Reduce validated input to its canonical stored form.
 *
 * Message order is normalized to catalog order so that one configuration has exactly one
 * representation -- version snapshots are hashed, so `["a","b"]` and `["b","a"]` must not
 * read as different configurations. Header names keep their submitted order because that
 * order is user-meaningful and is what the request will send.
 */
export function toStoredRuntimeServerConfig(input: RuntimeServerConfigInput): RuntimeServerConfigStored {
  return {
    url: input.url,
    timeoutSeconds: input.timeoutSeconds,
    messages: normalizeRuntimeMessageSelection(input.messages as RuntimeMessageType[]),
    headerNames: input.headers.map((header) => header.name),
    retryPolicy: {
      strategy: input.retryPolicy.strategy,
      maxRetries: input.retryPolicy.maxRetries,
      baseDelaySeconds: input.retryPolicy.baseDelaySeconds,
      maxDelaySeconds: input.retryPolicy.maxDelaySeconds,
      // Sorted and de-duplicated for the same canonical-representation reason as messages.
      nonRetryableStatusCodes: [...new Set(input.retryPolicy.nonRetryableStatusCodes)].sort((a, b) => a - b),
    },
    networkPolicy: { staticEgressEnabled: input.networkPolicy.staticEgressEnabled },
    encryptionPolicy: { encryptedPaths: [...input.encryptionPolicy.encryptedPaths] },
  };
}

/**
 * Re-present a stored configuration as editable input.
 *
 * Header values are deliberately empty: they live encrypted in secret storage and are never
 * echoed back, exactly as `serverUrlSecret` behaves. A caller that PATCHes without resending
 * values is therefore saying "keep these header names", not "blank these values" -- the
 * service resolves that against the stored ciphertext.
 */
export function runtimeServerToInput(
  stored: RuntimeServerConfigStored,
  credentialId: string | null,
): RuntimeServerConfigInput {
  return {
    url: stored.url,
    timeoutSeconds: stored.timeoutSeconds,
    messages: [...stored.messages],
    credentialId,
    headers: stored.headerNames.map((name) => ({ name, value: "" })),
    retryPolicy: {
      strategy: stored.retryPolicy.strategy,
      maxRetries: stored.retryPolicy.maxRetries,
      baseDelaySeconds: stored.retryPolicy.baseDelaySeconds,
      maxDelaySeconds: stored.retryPolicy.maxDelaySeconds,
      nonRetryableStatusCodes: [...stored.retryPolicy.nonRetryableStatusCodes],
    },
    networkPolicy: { staticEgressEnabled: stored.networkPolicy.staticEgressEnabled },
    encryptionPolicy: { encryptedPaths: [...stored.encryptionPolicy.encryptedPaths] },
  };
}

/**
 * Upcast whatever a historical Assistant version snapshot holds into the current shape.
 *
 * Snapshots published before the Runtime Server model existed carry the destination as
 * `advanced.serverUrl` and nothing else. Those versions must stay readable, diffable and
 * restorable forever, so this fills the rest from defaults rather than failing. Returning a
 * coherent config here is what lets `restore` on an old version produce a working draft.
 */
export function upcastLegacyRuntimeServer(legacyServerUrl: unknown): RuntimeServerConfigStored {
  const url = typeof legacyServerUrl === "string" ? legacyServerUrl : "";
  return { ...structuredClone(DEFAULT_RUNTIME_SERVER), url };
}
