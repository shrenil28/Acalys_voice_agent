import { z } from "zod";
import { isPublicHttpsUrl } from "../../common/security/outbound-http.js";

export const UpdateWebhookSettingsSchema = z.object({
  // An explicit empty string clears the destination -- distinct from omitting the field, which
  // this endpoint doesn't support anyway since it's the only writable field today.
  defaultServerUrl: z.union([
    z.literal(""),
    z.string().trim().min(1).max(2048).refine(isPublicHttpsUrl, {
      message: "defaultServerUrl must be a public HTTPS URL without embedded credentials or a fragment.",
    }),
  ]),
}).strict();

export type UpdateWebhookSettingsInput = z.infer<typeof UpdateWebhookSettingsSchema>;

export const ListWebhookDeliveriesQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

export type ListWebhookDeliveriesQuery = z.infer<typeof ListWebhookDeliveriesQuerySchema>;
