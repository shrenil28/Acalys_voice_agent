import { z } from "zod";
import {
  AUTH_HEADER_NAMES,
  DEFAULT_TIMEOUT_SECONDS,
  HttpHeaderSchema,
  MAX_RUNTIME_SERVER_HEADERS,
  MAX_HEADER_NAME_LENGTH,
  ServerTimeoutSchema,
  ServerUrlSchema,
  StaticEgressSchema,
} from "../assistants/runtime-server.schemas.js";
import {
  RUNTIME_MESSAGE_TYPES,
  isRuntimeMessageType,
  normalizeRuntimeMessageSelection,
  type RuntimeMessageType,
} from "../../common/runtime/runtime-message-catalog.js";

/**
 * Where Acalys reports on a call to this number, and where a call goes when the number's
 * routed target cannot take it.
 *
 * WHICH Assistant or Squad answers is not here: that is `inbound_assistant_id` /
 * `inbound_squad_id` on the registration itself, owned by the inbound-routing slice. This
 * module owns the two things that hang off that decision:
 *
 *   server            the destination for this number's runtime messages, with the
 *                     credential and header names those requests carry, and the messages
 *                     it subscribes to
 *   fallback          the dialable address used when the routed target cannot take the call
 *
 * ## Why this is narrower than the Assistant's Runtime Server
 *
 * `runtime-server.schemas.ts` carries a retry policy and an encryption policy because an
 * Assistant's Runtime Server is versioned behaviour that a Call resolves against a frozen
 * snapshot. A number's configuration is current config for one destination. Modelling the
 * remaining knobs here would store settings nothing reads and imply guarantees Acalys is not
 * making, so the shared pieces -- the URL floor, the timeout bounds, the header rules, the
 * runtime message catalog -- are imported rather than restated, and nothing else is added.
 *
 * ## Subscriptions
 *
 * `messages` names the runtime messages this number's server receives, from the same catalog
 * an Assistant's Runtime Server subscribes from. The first one delivered is
 * `runtime.tool.calls.requested`: a Function Tool with no Server URL of its own, running on a
 * Call through this number, sends its tool calls here when neither the Tool nor the Assistant
 * provides a destination -- and only when this server subscribed. Nothing arrives at a server
 * that did not opt in.
 */

export const MAX_PHONE_NUMBER_SERVER_HEADERS = MAX_RUNTIME_SERVER_HEADERS;

const NetworkPolicySchema = z.object({ staticEgressEnabled: StaticEgressSchema }).strict();

const MessagesSchema = z.array(z.string().refine(isRuntimeMessageType, {
  message: "Unknown runtime message type. Subscriptions must name a type registered in the Acalys runtime message catalog.",
})).max(RUNTIME_MESSAGE_TYPES.length);

const PhoneNumberServerObject = z.object({
  url: ServerUrlSchema,
  timeoutSeconds: ServerTimeoutSchema,
  credentialId: z.string().trim().min(1).max(100).nullable(),
  headers: z.array(HttpHeaderSchema).max(MAX_PHONE_NUMBER_SERVER_HEADERS),
  messages: MessagesSchema,
  networkPolicy: NetworkPolicySchema,
}).strict();

/**
 * The complete configuration, with the cross-field rules.
 *
 * They live on the complete value rather than on the patch because whether an `Authorization`
 * header conflicts depends on whether a credential ends up attached, which a partial patch
 * cannot know. The service merges a patch over stored state and validates the result, so
 * these rules are judged against what would actually be persisted.
 */
export const PhoneNumberServerSchema = PhoneNumberServerObject.superRefine((config, ctx) => {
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

  // Authentication, headers and subscriptions exist to make a request; without a destination
  // there is no request, and storing them would read as a configured integration that can
  // never fire.
  if (config.url === "") {
    if (config.credentialId !== null) {
      ctx.addIssue({ code: "custom", path: ["credentialId"], message: "Set a Server URL before attaching a credential." });
    }
    if (config.headers.length > 0) {
      ctx.addIssue({ code: "custom", path: ["headers"], message: "Set a Server URL before adding request headers." });
    }
    if (config.messages.length > 0) {
      ctx.addIssue({ code: "custom", path: ["messages"], message: "Set a Server URL before subscribing to runtime messages." });
    }
  }
});

export type PhoneNumberServerInput = z.infer<typeof PhoneNumberServerSchema>;

/** A partial patch over stored server configuration; see mergePhoneNumberServerPatch. */
export const PhoneNumberServerPatchSchema = z.object({
  url: PhoneNumberServerObject.shape.url.optional(),
  timeoutSeconds: PhoneNumberServerObject.shape.timeoutSeconds.optional(),
  credentialId: PhoneNumberServerObject.shape.credentialId.optional(),
  headers: PhoneNumberServerObject.shape.headers.optional(),
  messages: PhoneNumberServerObject.shape.messages.optional(),
  networkPolicy: NetworkPolicySchema.partial().optional(),
}).strict();

export type PhoneNumberServerPatch = z.infer<typeof PhoneNumberServerPatchSchema>;

/**
 * Apply a patch section by section.
 *
 * `credentialId` is checked against `undefined` rather than falsiness because `null` is a
 * meaningful value here -- it is how a caller detaches a credential -- and `??` would read
 * that as "unchanged", making detaching impossible through the API.
 */
export function mergePhoneNumberServerPatch(
  current: PhoneNumberServerInput,
  patch: PhoneNumberServerPatch,
): PhoneNumberServerInput {
  return {
    url: patch.url ?? current.url,
    timeoutSeconds: patch.timeoutSeconds ?? current.timeoutSeconds,
    credentialId: patch.credentialId !== undefined ? patch.credentialId : current.credentialId,
    headers: patch.headers ?? current.headers,
    messages: patch.messages ?? current.messages,
    networkPolicy: { ...current.networkPolicy, ...patch.networkPolicy },
  };
}

/**
 * The stored, non-secret shape written to `phone_numbers.server`.
 *
 * Header VALUES never appear: only names and order. `credentialId` is deliberately absent
 * too -- it lives in its own column so a composite foreign key can prove same-organization
 * ownership and refuse to delete a credential still in use, neither of which a key inside a
 * JSON document can express. Reads recombine the two.
 */
export type PhoneNumberServerStored = {
  url: string;
  timeoutSeconds: number;
  headerNames: string[];
  messages: RuntimeMessageType[];
  networkPolicy: { staticEgressEnabled: boolean };
};

export const DEFAULT_PHONE_NUMBER_SERVER: PhoneNumberServerStored = {
  url: "",
  timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  headerNames: [],
  messages: [],
  networkPolicy: { staticEgressEnabled: false },
};

export function toStoredPhoneNumberServer(input: PhoneNumberServerInput): PhoneNumberServerStored {
  return {
    url: input.url,
    timeoutSeconds: input.timeoutSeconds,
    // Submitted order is kept: it is user-meaningful and it is the order the request sends.
    headerNames: input.headers.map((header) => header.name),
    // Catalog order, so one subscription has exactly one stored representation.
    messages: normalizeRuntimeMessageSelection(input.messages as RuntimeMessageType[]),
    networkPolicy: { staticEgressEnabled: input.networkPolicy.staticEgressEnabled },
  };
}

/**
 * Re-present stored configuration as editable input.
 *
 * Header values come back empty because they are write-only. A caller that PATCHes without
 * resending a value is therefore saying "keep this header", not "blank it"; the service
 * resolves that against the stored ciphertext.
 */
export function phoneNumberServerToInput(
  stored: PhoneNumberServerStored,
  credentialId: string | null,
): PhoneNumberServerInput {
  return {
    url: stored.url,
    timeoutSeconds: stored.timeoutSeconds,
    credentialId,
    headers: stored.headerNames.map((name) => ({ name, value: "" })),
    messages: [...stored.messages],
    networkPolicy: { staticEgressEnabled: stored.networkPolicy.staticEgressEnabled },
  };
}

/** The API representation. Header values are always empty: a read never echoes a secret. */
export type PhoneNumberServerView = Omit<PhoneNumberServerInput, "headers"> & {
  headers: { name: string; value: "" }[];
};

export function presentPhoneNumberServer(
  stored: PhoneNumberServerStored,
  credentialId: string | null,
): PhoneNumberServerView {
  return {
    ...phoneNumberServerToInput(stored, credentialId),
    headers: stored.headerNames.map((name) => ({ name, value: "" as const })),
  };
}

/**
 * Fill a stored document out against the current shape.
 *
 * A row written before a field existed comes back missing it, and a row written by hand can
 * be anything at all. Reads go through here so a malformed document degrades to the safe
 * default -- no destination, no subscription -- rather than reaching the runtime as a
 * half-configuration.
 */
export function readStoredPhoneNumberServer(raw: unknown): PhoneNumberServerStored {
  const value = (raw ?? {}) as Partial<PhoneNumberServerStored>;
  const timeout = typeof value.timeoutSeconds === "number" && Number.isInteger(value.timeoutSeconds)
    ? value.timeoutSeconds
    : DEFAULT_TIMEOUT_SECONDS;
  return {
    url: typeof value.url === "string" ? value.url : "",
    timeoutSeconds: timeout,
    headerNames: Array.isArray(value.headerNames)
      ? value.headerNames.filter((name): name is string => typeof name === "string" && name.length <= MAX_HEADER_NAME_LENGTH)
      : [],
    messages: Array.isArray(value.messages)
      ? normalizeRuntimeMessageSelection(value.messages.filter((type): type is RuntimeMessageType =>
          typeof type === "string" && isRuntimeMessageType(type)))
      : [],
    networkPolicy: { staticEgressEnabled: value.networkPolicy?.staticEgressEnabled === true },
  };
}

/* ------------------------------------------------------------------ */
/* Fallback destination                                                */

/**
 * Where a call goes when the routed target cannot take it.
 *
 * Empty means no fallback, which is a real choice rather than a missing value: without one an
 * unanswerable call is refused, and refusing is better than transferring somewhere nobody
 * chose. Anything else must be dialable, held to the same E.164 shape as the registration's
 * own number so the ingress never hands the carrier a string it will reject.
 */
export const FallbackDestinationSchema = z.union([
  z.literal(""),
  z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "Use an E.164 number with its country code."),
]);
