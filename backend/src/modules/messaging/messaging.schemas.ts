import { z } from "zod";
import { isEmergencyNumber } from "../telephony/emergency-numbers.js";
import { MESSAGING_PURPOSES } from "./compliance/messaging-purpose.js";

/** One SMS from one of the organization's numbers (T7 slice 4a). SMS only: no media. */
export const SendSmsSchema = z.object({
  phoneNumberId: z.string().trim().min(1).max(100),
  to: z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "to must be E.164, such as +14155551234.")
    .refine((to) => !isEmergencyNumber(to), "Acalys is not an emergency-calling service and does not text emergency numbers."),
  // 1600 characters is Twilio's own ceiling (ten concatenated segments).
  body: z.string().min(1).max(1600).refine((body) => body.trim() !== "", "body must contain text."),
  // Why the text is sent, as the caller states it (SMS phase 2). Context for messaging policy,
  // never a legal classification; absent is `unknown`.
  purpose: z.enum(MESSAGING_PURPOSES as [string, ...string[]]).optional(),
}).strict();

export const SmsListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: z.string().min(1).max(100).regex(/^[a-z0-9_]+$/).optional(),
  phoneNumberId: z.string().trim().min(1).max(100).optional(),
}).strict();

export type SendSms = z.infer<typeof SendSmsSchema>;
