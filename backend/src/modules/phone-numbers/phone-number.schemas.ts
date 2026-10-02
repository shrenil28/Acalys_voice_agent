import { z } from "zod";
import type { TelephonyProviderCredentials } from "../telephony/providers/telephony-provider-specs.js";
import { TwilioCredentialsV1Schema } from "../telephony/providers/twilio/twilio-credentials.js";
import { TelnyxCredentialsV1Schema } from "../telephony/providers/telnyx/telnyx-credentials.js";
import { PlivoCredentialsV1Schema } from "../telephony/providers/plivo/plivo-credentials.js";
import { VobizCredentialsV1Schema } from "../telephony/providers/vobiz/vobiz-credentials.js";
import { ExotelCredentialsV1Schema } from "../telephony/providers/exotel/exotel-credentials.js";
import { CloudonixCredentialsV1Schema } from "../telephony/providers/cloudonix/cloudonix-credentials.js";
import { VonageCredentialsV1Schema } from "../telephony/providers/vonage/vonage-credentials.js";
import { AsteriskCredentialsV1Fields } from "../telephony/providers/asterisk/asterisk-credentials.js";
import { PhoneNumberServerPatchSchema } from "./phone-number-server.schemas.js";

const NumberSchema = z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "Use an E.164 number with its country code.");
const SecretSchema = z.string().min(1).max(4096);
const common = {
  number: NumberSchema,
  label: z.string().trim().max(120).default(""),
};

/**
 * A Twilio number authenticates through a telephony provider account: either one named by
 * `providerAccountId`, or the account holding exactly the inline `accountSid`/`authToken`
 * (created when none does). Inline credentials are never stored on the number itself.
 */
const TwilioImportSchema = z.object({
  ...common,
  provider: z.literal("twilio"),
  smsEnabled: z.boolean().default(false),
  providerAccountId: z.string().trim().min(1).max(100).optional(),
  ...TwilioCredentialsV1Schema.partial().shape,
}).strict().superRefine((input, context) => {
  const inline = input.accountSid !== undefined || input.authToken !== undefined;
  if (input.providerAccountId !== undefined && inline) {
    context.addIssue({
      code: "custom",
      path: ["providerAccountId"],
      message: "Provide either providerAccountId or accountSid and authToken, not both.",
    });
    return;
  }
  if (input.providerAccountId !== undefined) return;
  if (input.accountSid === undefined) {
    context.addIssue({ code: "custom", path: ["accountSid"], message: "Provide accountSid or providerAccountId." });
  }
  if (input.authToken === undefined) {
    context.addIssue({ code: "custom", path: ["authToken"], message: "Provide authToken or providerAccountId." });
  }
});

/**
 * A Telnyx number, the same way: a named account, or the account holding exactly this API key
 * and signing public key. Both halves are needed -- the key lets Acalys configure the number,
 * the public key is the only proof that the number's call events come from this account.
 */
const TelnyxImportSchema = z.object({
  ...common,
  provider: z.literal("telnyx"),
  smsEnabled: z.boolean().default(false),
  providerAccountId: z.string().trim().min(1).max(100).optional(),
  ...TelnyxCredentialsV1Schema.partial().shape,
}).strict().superRefine((input, context) => {
  const inline = input.apiKey !== undefined || input.publicKey !== undefined;
  if (input.providerAccountId !== undefined && inline) {
    context.addIssue({
      code: "custom",
      path: ["providerAccountId"],
      message: "Provide either providerAccountId or apiKey and publicKey, not both.",
    });
    return;
  }
  if (input.providerAccountId !== undefined) return;
  if (input.apiKey === undefined) context.addIssue({ code: "custom", path: ["apiKey"], message: "Provide apiKey or providerAccountId." });
  if (input.publicKey === undefined) context.addIssue({ code: "custom", path: ["publicKey"], message: "Provide publicKey or providerAccountId." });
});

/**
 * A registration that authenticates through a carrier account: one named by `providerAccountId`,
 * or the account holding exactly the inline credentials (every field of the carrier's current
 * credential schema), never both. The shape every carrier added after Twilio and Telnyx uses.
 */
function accountBackedImportSchema<Provider extends string, Shape extends z.ZodRawShape>(
  provider: Provider,
  credentials: z.ZodObject<Shape>,
) {
  const fields = Object.keys(credentials.shape);
  // A field the credential schema itself leaves optional (Vonage's SIP trunk) is never demanded.
  const required = fields.filter((field) => !(credentials.shape[field] as z.ZodType).safeParse(undefined).success);
  return z.object({
    ...common,
    provider: z.literal(provider),
    smsEnabled: z.boolean().default(false),
    providerAccountId: z.string().trim().min(1).max(100).optional(),
    ...credentials.partial().shape,
  }).strict().superRefine((input, context) => {
    const values = input as Record<string, unknown>;
    const inline = fields.some((field) => values[field] !== undefined);
    if (values.providerAccountId !== undefined && inline) {
      context.addIssue({
        code: "custom",
        path: ["providerAccountId"],
        message: `Provide either providerAccountId or ${fields.join(" and ")}, not both.`,
      });
      return;
    }
    if (values.providerAccountId !== undefined) return;
    for (const field of required) {
      if (values[field] === undefined) {
        context.addIssue({ code: "custom", path: [field], message: `Provide ${field} or providerAccountId.` });
      }
    }
  });
}

const PlivoImportSchema = accountBackedImportSchema("plivo", PlivoCredentialsV1Schema);
const VobizImportSchema = accountBackedImportSchema("vobiz", VobizCredentialsV1Schema);
const ExotelImportSchema = accountBackedImportSchema("exotel", ExotelCredentialsV1Schema);
const CloudonixImportSchema = accountBackedImportSchema("cloudonix", CloudonixCredentialsV1Schema);
const VonageImportSchema = accountBackedImportSchema("vonage", VonageCredentialsV1Schema);
// The fields, plus the connection's cross-field rule restated: nothing re-parses inline
// credentials before they are stored as an account.
const AsteriskImportSchema = accountBackedImportSchema("asterisk", AsteriskCredentialsV1Fields).superRefine((input, context) => {
  const values = input as Record<string, unknown>;
  if (values.inboundPassword !== undefined && values.inboundPassword === values.outboundPassword) {
    context.addIssue({ code: "custom", path: ["outboundPassword"], message: "Use a different password in each direction." });
  }
});

export const ImportPhoneNumberSchema = z.discriminatedUnion("provider", [
  TwilioImportSchema,
  VonageImportSchema,
  TelnyxImportSchema,
  PlivoImportSchema,
  VobizImportSchema,
  ExotelImportSchema,
  CloudonixImportSchema,
  AsteriskImportSchema,
]);

/**
 * What answers this number when it rings.
 *
 * A DISCRIMINATED UNION rather than three nullable fields, because that is the shape the
 * database already enforces: `phone_numbers_inbound_target_chk` permits `none` with no ids,
 * `assistant` with only an Assistant, `squad` with only a Squad. Three nullable fields would
 * let a caller submit a kind with nothing attached, or two answerers at once, and the request
 * would then fail as a constraint violation rather than a field-level validation error.
 *
 * Expressing it this way means the impossible states cannot be written down.
 */
export const InboundTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("assistant"), assistantId: z.string().trim().min(1).max(100) }).strict(),
  z.object({ kind: z.literal("squad"), squadId: z.string().trim().min(1).max(100) }).strict(),
]);

export const UpdatePhoneNumberSchema = z.object({
  label: z.string().trim().max(120).optional(),
  smsEnabled: z.boolean().optional(),
  /** Absent leaves the current route alone; `{ kind: "none" }` removes it. */
  inboundTarget: InboundTargetSchema.optional(),
  /**
   * Where Acalys reports on calls to this number. A PARTIAL patch: the service merges it over
   * what is stored and validates the result, because the cross-field rules -- an Authorization
   * header against an attached credential, auth without a destination -- can only be judged on
   * a complete configuration.
   */
  server: PhoneNumberServerPatchSchema.optional(),
  /**
   * Where a call goes when the routed target cannot take it. Empty string means no fallback,
   * matching the column's own "empty means none" rule rather than inventing a second way to
   * say it with `null`.
   */
  fallbackDestination: z.union([
    z.literal(""),
    z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "Provide an E.164 address such as +14155551234."),
  ]).optional(),
}).strict().refine((input) => Object.keys(input).length > 0, "Provide a field to update.");

/**
 * The lifecycles a list may ask for. `released` is not one: a released number is gone, and
 * listing it would keep a deleted number's text in view after its owner removed it.
 */
export const LISTABLE_PHONE_NUMBER_LIFECYCLES = [
  "connecting", "active", "action_required", "failing", "releasing", "release_blocked", "unmanaged",
] as const;

export const PhoneNumberListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(100),
  after: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  search: z.string().trim().max(120).optional(),
  /**
   * Comma-separated lifecycles. Absent keeps the list as it always was: every number not
   * removed. Numbers still being released appear only when asked for by name.
   */
  lifecycle: z.string().max(200)
    .transform((value) => [...new Set(value.split(",").map((part) => part.trim()))])
    .pipe(z.array(z.enum(LISTABLE_PHONE_NUMBER_LIFECYCLES)).min(1).max(LISTABLE_PHONE_NUMBER_LIFECYCLES.length))
    .optional(),
}).strict();

/**
 * The inline carrier credentials a registration carries, in the provider's account shape.
 * Null for a variant that names an account instead, or whose provider holds no accounts.
 */
export function importInlineCredentials(input: ImportPhoneNumber): TelephonyProviderCredentials | null {
  if (input.provider === "twilio" && input.providerAccountId === undefined) {
    return { accountSid: input.accountSid!, authToken: input.authToken! };
  }
  if (input.provider === "telnyx" && input.providerAccountId === undefined) {
    return { apiKey: input.apiKey!, publicKey: input.publicKey! };
  }
  if ((input.provider === "plivo" || input.provider === "vobiz") && input.providerAccountId === undefined) {
    return { authId: input.authId!, authToken: input.authToken! };
  }
  if (input.provider === "exotel" && input.providerAccountId === undefined) {
    return { accountSid: input.accountSid!, apiKey: input.apiKey!, apiToken: input.apiToken!, region: input.region! };
  }
  if (input.provider === "cloudonix" && input.providerAccountId === undefined) {
    return { domain: input.domain!, apiKey: input.apiKey! };
  }
  if (input.provider === "vonage" && input.providerAccountId === undefined) {
    return {
      apiKey: input.apiKey!, apiSecret: input.apiSecret!, signatureSecret: input.signatureSecret!,
      ...(input.sipTrunk === undefined ? {} : { sipTrunk: input.sipTrunk }),
    };
  }
  if (input.provider === "asterisk" && input.providerAccountId === undefined) {
    return {
      host: input.host!, port: input.port!, transport: input.transport!, signallingAddresses: input.signallingAddresses!,
      inboundUsername: input.inboundUsername!, inboundPassword: input.inboundPassword!,
      outboundUsername: input.outboundUsername!, outboundPassword: input.outboundPassword!,
    };
  }
  return null;
}

export type InboundTarget = z.infer<typeof InboundTargetSchema>;
export type ImportPhoneNumber = z.infer<typeof ImportPhoneNumberSchema>;
export type UpdatePhoneNumber = z.infer<typeof UpdatePhoneNumberSchema>;
export type PhoneNumberList = z.infer<typeof PhoneNumberListSchema>;
