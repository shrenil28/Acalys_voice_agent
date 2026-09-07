import { z } from "zod";

const NumberSchema = z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, "Use an E.164 number with its country code.");
const SecretSchema = z.string().min(1).max(4096);
const common = {
  number: NumberSchema,
  label: z.string().trim().max(120).default(""),
};

export const ImportPhoneNumberSchema = z.discriminatedUnion("provider", [
  z.object({ ...common, provider: z.literal("twilio"), smsEnabled: z.boolean().default(false),
    accountSid: z.string().regex(/^AC[0-9a-fA-F]{32}$/), authToken: SecretSchema }).strict(),
  z.object({ ...common, provider: z.literal("vonage"), apiKey: SecretSchema, apiSecret: SecretSchema }).strict(),
  z.object({ ...common, provider: z.literal("telnyx"), apiKey: SecretSchema }).strict(),
]);

export const UpdatePhoneNumberSchema = z.object({
  label: z.string().trim().max(120).optional(),
  smsEnabled: z.boolean().optional(),
}).strict().refine((input) => Object.keys(input).length > 0, "Provide a field to update.");

export const PhoneNumberListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(100),
  after: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  search: z.string().trim().max(120).optional(),
}).strict();

export type ImportPhoneNumber = z.infer<typeof ImportPhoneNumberSchema>;
export type UpdatePhoneNumber = z.infer<typeof UpdatePhoneNumberSchema>;
export type PhoneNumberList = z.infer<typeof PhoneNumberListSchema>;

export function phoneNumberSecret(input: ImportPhoneNumber): Record<string, string> {
  switch (input.provider) {
    case "twilio": return { accountSid: input.accountSid, authToken: input.authToken };
    case "vonage": return { apiKey: input.apiKey, apiSecret: input.apiSecret };
    case "telnyx": return { apiKey: input.apiKey };
  }
}
