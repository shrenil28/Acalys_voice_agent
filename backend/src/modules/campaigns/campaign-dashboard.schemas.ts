import { z } from "zod";
import { Errors } from "../../common/errors/api-error.js";
import { parseWith } from "../../common/validation/zod.js";
import { CreateCampaignSchema, type CreateCampaignInput } from "./campaign.schemas.js";

/**
 * Dashboard-only Campaign request fields.
 *
 * Kept out of `campaign.schemas.ts` on purpose: that file is the public V2 contract, and a
 * field added there becomes public API whether anyone meant it to or not. The public create
 * schema is `.strict()`, so a V2 caller sending anything defined here is refused.
 */

/**
 * `duplicatedFromCampaignId`: record which campaign this one was copied from, and nothing else.
 *
 * It is NOT the public `duplicateFromCampaignId`, and the difference is the whole reason it
 * exists. The public field copies configuration: whatever the request leaves out is filled in
 * from the source. That is right for an API caller who wants "the same, but with these
 * customers", and wrong for the wizard. The wizard has already loaded the source, shown every
 * setting to the operator, and sends exactly what they left in place -- which means a setting
 * they switched OFF arrives as an absent field. Under copy semantics that absence would
 * inherit the source's webhook, pre-dial check or event feed straight back, silently.
 *
 * So the dashboard sends a complete campaign and says where it came from. The source is
 * checked to exist in the caller's organization, and its id is stored as lineage. No
 * configuration is read from it.
 */
const DashboardCampaignLineageSchema = z.object({
  duplicatedFromCampaignId: z.string().trim().min(1).max(100).optional(),
}).strict();

export type DashboardCreateCampaign = {
  input: CreateCampaignInput;
  /** Lineage only. Never merged into `input`. */
  duplicatedFromCampaignId?: string;
};

export function parseDashboardCreateCampaign(body: unknown): DashboardCreateCampaign {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { input: parseWith(CreateCampaignSchema, body) };
  }
  const { duplicatedFromCampaignId, ...rest } = body as Record<string, unknown>;
  const input = parseWith(CreateCampaignSchema, rest);
  const lineage = parseWith(
    DashboardCampaignLineageSchema,
    duplicatedFromCampaignId === undefined ? {} : { duplicatedFromCampaignId },
  ).duplicatedFromCampaignId;

  // Two different answers to "what does an omitted field mean" in one request. Neither can
  // be chosen for the caller without silently getting the other one wrong.
  if (lineage !== undefined && input.duplicateFromCampaignId !== undefined) {
    throw Errors.validation({
      duplicatedFromCampaignId:
        "Send either duplicateFromCampaignId (copy the source's configuration) or duplicatedFromCampaignId (record lineage for a fully specified campaign), not both.",
    });
  }
  return lineage === undefined ? { input } : { input, duplicatedFromCampaignId: lineage };
}
