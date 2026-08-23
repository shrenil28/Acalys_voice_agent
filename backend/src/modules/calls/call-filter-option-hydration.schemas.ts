import { z } from "zod";

const selectedIds = z.preprocess((value) => {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.flatMap((part) => typeof part === "string" ? part.split(",") : [part]);
  }
  if (typeof value === "string") return value.split(",");
  return value;
}, z.array(z.string().trim().min(1).max(256)).min(1).max(100))
  .transform((values) => [...new Set(values)].sort());

export const DashboardCallSelectedFilterOptionsQuerySchema = z.object({
  kind: z.enum(["assistant", "squad", "phoneNumber", "endedReason"]),
  ids: selectedIds,
}).strict();

export type DashboardCallSelectedFilterOptionsQuery = z.infer<typeof DashboardCallSelectedFilterOptionsQuerySchema>;
