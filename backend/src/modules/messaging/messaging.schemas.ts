import { z } from "zod";
import { isEmergencyNumber } from "../telephony/emergency-numbers.js";
import { MESSAGING_PURPOSES } from "./compliance/messaging-purpose.js";

/**
 * The values for a registered template's slots, by slot key. Strings or non-negative integers
 * only; each is validated against its slot by the template's owner, never trusted as written.
 */
const TemplateVariablesSchema = z.record(
  z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, "variable names are lowercase letters, digits and underscores."),
  z.union([z.string().max(500), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)]),
).refine((values) => Object.keys(values).length <= 50, "at most 50 variables.");

const SmsMessageFields = {
  // The sender: one of the organization's numbers, or (SMS phase 4A) any of its messaging endpoints.
  phoneNumberId: z.string().trim().min(1).max(100).optional(),
  endpointId: z.string().trim().min(1).max(100).optional(),
  to: z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "to must be E.164, such as +14155551234.")
    .refine((to) => !isEmergencyNumber(to), "Acalys is not an emergency-calling service and does not text emergency numbers."),
  // 1600 characters is Twilio's own ceiling (ten concatenated segments).
  body: z.string().min(1).max(1600).refine((body) => body.trim() !== "", "body must contain text.").optional(),
  // A registered template and its values (SMS phase 4A), in place of a body: the body is rendered
  // from the registered structure, never written by the caller.
  template: z.object({
    id: z.string().trim().min(1).max(64).regex(/^[a-z]+_[A-Za-z0-9]+$/, "template.id is a template id."),
    variables: TemplateVariablesSchema.default({}),
  }).strict().optional(),
  // Why the text is sent, as the caller states it (SMS phase 2). Context for messaging policy,
  // never a legal classification; absent is `unknown`.
  purpose: z.enum(MESSAGING_PURPOSES as [string, ...string[]]).optional(),
};

const exactlyOne = (value: Record<string, unknown>, keys: readonly [string, string], context: z.RefinementCtx) => {
  const present = keys.filter((key) => value[key] !== undefined);
  if (present.length !== 1) context.addIssue({ code: "custom", path: [keys[0]], message: `Provide exactly one of ${keys.join(" or ")}.` });
};

/** One SMS from one of the organization's senders (T7 slice 4a; templates SMS phase 4A). SMS only: no media. */
export const SendSmsSchema = z.object(SmsMessageFields).strict().superRefine((value, context) => {
  exactlyOne(value, ["phoneNumberId", "endpointId"], context);
  exactlyOne(value, ["body", "template"], context);
});

export const SmsListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: z.string().min(1).max(100).regex(/^[a-z0-9_]+$/).optional(),
  phoneNumberId: z.string().trim().min(1).max(100).optional(),
}).strict();

export type SendSms = z.infer<typeof SendSmsSchema>;

/** The same message, rendered and judged but never sent (SMS phase 4A). */
export const PreviewSmsSchema = SendSmsSchema;
