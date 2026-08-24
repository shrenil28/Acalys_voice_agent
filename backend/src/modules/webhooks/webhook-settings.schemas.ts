import { z } from "zod";
import { isPublicHttpsUrl } from "../../common/security/outbound-http.js";

export const UpdateWebhookSettingsSchema = z.object({
  // An explicit empty string clears the destination. Now optional, because the endpoint has
  // a second independently-updatable field and a caller may change either alone.
  defaultServerUrl: z.union([
    z.literal(""),
    z.string().trim().min(1).max(2048).refine(isPublicHttpsUrl, {
      message: "defaultServerUrl must be a public HTTPS URL without embedded credentials or a fragment.",
    }),
  ]).optional(),
  // An empty array means "all customer-visible events", matching the storage semantic.
  // Membership is validated against the catalog in the service so the error can name every
  // offending entry; the bound here mirrors the database constraint.
  subscribedEventTypes: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
}).strict().refine((value) => value.defaultServerUrl !== undefined || value.subscribedEventTypes !== undefined, {
  message: "Provide defaultServerUrl, subscribedEventTypes, or both.",
});

export type UpdateWebhookSettingsInput = z.infer<typeof UpdateWebhookSettingsSchema>;

export const ListWebhookDeliveriesQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

export type ListWebhookDeliveriesQuery = z.infer<typeof ListWebhookDeliveriesQuerySchema>;

/**
 * Replay targets either a historical delivery attempt or the event directly. Supplying both
 * is allowed and cross-checked server-side; supplying neither is rejected.
 */
export const CreateWebhookReplaySchema = z.object({
  outboxEventId: z.string().trim().min(1).max(160).optional(),
  sourceDeliveryId: z.string().trim().min(1).max(160).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict().refine((value) => value.outboxEventId !== undefined || value.sourceDeliveryId !== undefined, {
  message: "Provide outboxEventId or sourceDeliveryId.",
});

export type CreateWebhookReplayInput = z.infer<typeof CreateWebhookReplaySchema>;

export const ListWebhookReplaysQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).strict();

export type ListWebhookReplaysQuery = z.infer<typeof ListWebhookReplaysQuerySchema>;
