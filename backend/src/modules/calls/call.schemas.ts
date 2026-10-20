import { z } from "zod";
import { AssistantRuntimeVersionLabelSchema } from "../assistants/assistant-runtime.schemas.js";
import { isEmergencyNumber } from "../telephony/emergency-numbers.js";

const JsonPrimitiveSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);
type JsonValue = z.infer<typeof JsonPrimitiveSchema> | JsonValue[] | { [key: string]: JsonValue };
export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  JsonPrimitiveSchema,
  z.array(JsonValueSchema).max(200),
  z.record(z.string().min(1).max(128), JsonValueSchema),
]));

const SensitiveOverrideKey = /(?:secret|password|api[-_]?key|authorization|credential|token)$/i;
const DangerousObjectKeys = new Set(["__proto__", "prototype", "constructor"]);

/**
 * The shared override-safety gate: size, depth, prototype-mutating keys, and keys whose name
 * says they carry a secret.
 *
 * `surface` names the API in the message because the same rules now guard Call overrides and
 * Campaign overrides, and an error telling a Campaign caller about "the Call API" would send
 * them to the wrong documentation.
 */
export function assertSafeJsonObject(value: Record<string, JsonValue>, ctx: z.RefinementCtx, field: string, maxBytes = 64 * 1024, surface = "Call"): void {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    ctx.addIssue({ code: "custom", path: [field], message: `${field} must be ${maxBytes} bytes or smaller.` });
    return;
  }
  const stack: Array<{ value: JsonValue; path: Array<string | number>; depth: number }> = [{ value, path: [field], depth: 0 }];
  while (stack.length) {
    const current = stack.pop()!;
    if (current.depth > 12) {
      ctx.addIssue({ code: "custom", path: current.path, message: `${field} nesting is too deep.` });
      return;
    }
    if (Array.isArray(current.value)) {
      current.value.forEach((child, index) => stack.push({ value: child, path: [...current.path, index], depth: current.depth + 1 }));
      continue;
    }
    if (current.value && typeof current.value === "object") {
      for (const [key, child] of Object.entries(current.value)) {
        if (DangerousObjectKeys.has(key)) {
          ctx.addIssue({ code: "custom", path: [...current.path, key], message: `Prototype-mutating object keys are not accepted by the ${surface} API.` });
          continue;
        }
        if (SensitiveOverrideKey.test(key)) {
          ctx.addIssue({ code: "custom", path: [...current.path, key], message: `Secret-bearing override fields are not accepted by the ${surface} API.` });
        }
        stack.push({ value: child, path: [...current.path, key], depth: current.depth + 1 });
      }
    }
  }
}

/**
 * What makes a customer destination dialable.
 *
 * Exported because Campaigns validate the same thing about ten thousand rows at a time, and
 * a second copy of these rules would be a second thing to forget when one of them changes.
 * The Campaign customer shape carries more fields than a Call's, but "is this number
 * dialable" is one question with one answer, so it is asked here and only here.
 *
 * `path` is a parameter rather than a fixed `["number"]` because a CSV row's error has to
 * point at the row the operator can actually go and fix.
 */
export function assertDialableNumber(
  number: string,
  numberE164CheckEnabled: boolean,
  ctx: z.RefinementCtx,
  path: Array<string | number> = ["number"],
): void {
  if (numberE164CheckEnabled && !/^\+[1-9][0-9]{7,14}$/.test(number)) {
    ctx.addIssue({ code: "custom", path, message: "number must be E.164 unless numberE164CheckEnabled is false." });
  }
  if (!numberE164CheckEnabled && !/^\+?[a-zA-Z0-9]+$/.test(number)) {
    ctx.addIssue({ code: "custom", path, message: "number may contain only an optional leading + and alphanumeric characters when E.164 checking is disabled." });
  }
  if (isEmergencyNumber(number)) {
    ctx.addIssue({ code: "custom", path, message: "Acalys is not an emergency-calling service and does not dial emergency numbers." });
  }
  if (/\r|\n|\0/.test(number)) {
    ctx.addIssue({ code: "custom", path, message: "number contains forbidden control characters." });
  }
}

export const CallCustomerSchema = z.object({
  number: z.string().trim().min(1).max(80),
  numberE164CheckEnabled: z.boolean().default(true),
  name: z.string().trim().max(200).optional(),
  email: z.string().trim().email().max(320).optional(),
  externalId: z.string().trim().max(256).optional(),
}).strict().superRefine((customer, ctx) => {
  assertDialableNumber(customer.number, customer.numberE164CheckEnabled, ctx);
});

export const CallSchedulePlanSchema = z.object({
  earliestAt: z.string().datetime({ offset: true }),
  latestAt: z.string().datetime({ offset: true }).optional(),
}).strict().superRefine((value, ctx) => {
  const earliest = new Date(value.earliestAt);
  if (value.latestAt && new Date(value.latestAt) < earliest) {
    ctx.addIssue({ code: "custom", path: ["latestAt"], message: "latestAt must be greater than or equal to earliestAt." });
  }
});

export const CallTransportSchema = z.object({ type: z.literal("web") }).strict();
export const CallIdSchema = z.string().trim().regex(/^call_[0-9a-hjkmnp-tv-z]{26}$/, "Invalid Call id.");

export const CreateCallSchema = z.object({
  assistantId: z.string().trim().min(1).max(100).optional(),
  assistantVersion: AssistantRuntimeVersionLabelSchema.optional(),
  assistant: z.record(z.string().min(1).max(128), JsonValueSchema).optional(),
  squadId: z.string().trim().min(1).max(100).optional(),
  squad: z.record(z.string().min(1).max(128), JsonValueSchema).optional(),
  phoneNumberId: z.string().trim().min(1).max(100).optional(),
  phoneNumber: z.record(z.string().min(1).max(128), JsonValueSchema).optional(),
  customer: CallCustomerSchema.optional(),
  customers: z.array(CallCustomerSchema).min(1).max(1000).optional(),
  schedulePlan: CallSchedulePlanSchema.optional(),
  assistantOverrides: z.record(z.string().min(1).max(128), JsonValueSchema).default({}),
  transport: CallTransportSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const targets = [value.assistantId !== undefined, value.assistant !== undefined, value.squadId !== undefined, value.squad !== undefined].filter(Boolean).length;
  if (targets !== 1) ctx.addIssue({ code: "custom", path: ["assistantId"], message: "Exactly one of assistantId, assistant, squadId, or squad must be provided." });
  if (value.assistantVersion !== undefined && value.assistantId === undefined) ctx.addIssue({ code: "custom", path: ["assistantVersion"], message: "assistantVersion is valid only with a saved assistantId." });
  if (value.customer !== undefined && value.customers !== undefined) ctx.addIssue({ code: "custom", path: ["customers"], message: "customer and customers are mutually exclusive." });

  if (value.transport?.type === "web") {
    for (const key of ["phoneNumberId", "phoneNumber", "customer", "customers", "schedulePlan"] as const) {
      if (value[key] !== undefined) ctx.addIssue({ code: "custom", path: [key], message: `${key} is not valid for a web call.` });
    }
  } else {
    if ((value.phoneNumberId !== undefined) === (value.phoneNumber !== undefined)) ctx.addIssue({ code: "custom", path: ["phoneNumberId"], message: "Exactly one of phoneNumberId or phoneNumber is required for an outbound phone call." });
    if ((value.customer !== undefined) === (value.customers !== undefined)) ctx.addIssue({ code: "custom", path: ["customer"], message: "Exactly one of customer or customers is required for an outbound phone call." });
  }

  if (value.assistant) assertSafeJsonObject(value.assistant, ctx, "assistant", 256 * 1024);
  if (value.squad) assertSafeJsonObject(value.squad, ctx, "squad", 256 * 1024);
  if (value.phoneNumber) assertSafeJsonObject(value.phoneNumber, ctx, "phoneNumber", 64 * 1024);
  assertSafeJsonObject(value.assistantOverrides, ctx, "assistantOverrides", 64 * 1024);
});

const OptionalDateTime = z.string().datetime({ offset: true }).optional();

/** Current Vapi-compatible GET /call query surface. Dashboard-only filters intentionally live elsewhere. */
export const PublicCallListQuerySchema = z.object({
  id: z.string().trim().min(1).max(100).optional(),
  assistantId: z.string().trim().min(1).max(100).optional(),
  phoneNumberId: z.string().trim().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(0).max(1000).default(100),
  createdAtGt: OptionalDateTime,
  createdAtGe: OptionalDateTime,
  createdAtLt: OptionalDateTime,
  createdAtLe: OptionalDateTime,
  updatedAtGt: OptionalDateTime,
  updatedAtGe: OptionalDateTime,
  updatedAtLt: OptionalDateTime,
  updatedAtLe: OptionalDateTime,
}).strict();

const csvArray = <T extends z.ZodTypeAny>(item: T, max = 100) => z.preprocess((value) => {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.flatMap((part) => typeof part === "string" ? part.split(",") : [part]);
  if (typeof value === "string") return value.split(",");
  return value;
}, z.array(item).max(max).optional());

const normalizedIdCsvArray = csvArray(z.string().trim().min(1).max(100)).transform((values) =>
  values ? [...new Set(values)].sort() : undefined,
);

const CallStatusSchema = z.enum(["scheduled", "queued", "ringing", "in-progress", "forwarding", "ended"]);
const CallTypeSchema = z.enum(["webCall", "outboundPhoneCall", "inboundPhoneCall"]);

export const DashboardCallListQuerySchema = z.object({
  id: z.string().trim().min(1).max(100).optional(),
  assistantIds: csvArray(z.string().trim().min(1).max(100)),
  squadIds: normalizedIdCsvArray,
  phoneNumberIds: csvArray(z.string().trim().min(1).max(100)),
  statuses: csvArray(CallStatusSchema, 20),
  types: csvArray(CallTypeSchema, 10),
  customerPhone: z.string().trim().min(1).max(80).optional(),
  endedReasons: csvArray(z.string().trim().min(1).max(256), 100),
  createdAtGt: OptionalDateTime,
  createdAtGe: OptionalDateTime,
  createdAtLt: OptionalDateTime,
  createdAtLe: OptionalDateTime,
  startedAtGt: OptionalDateTime,
  startedAtGe: OptionalDateTime,
  startedAtLt: OptionalDateTime,
  startedAtLe: OptionalDateTime,
  durationMin: z.coerce.number().finite().min(0).max(7 * 24 * 60 * 60).optional(),
  durationMax: z.coerce.number().finite().min(0).max(7 * 24 * 60 * 60).optional(),
  costMin: z.coerce.number().finite().min(0).max(1_000_000).optional(),
  costMax: z.coerce.number().finite().min(0).max(1_000_000).optional(),
  sortBy: z.enum(["createdAt", "startedAt", "duration", "cost"]).default("createdAt"),
  sortDir: z.enum(["asc", "desc"]).default("desc"),
  cursor: z.string().trim().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
}).strict().superRefine((value, ctx) => {
  if (value.durationMin !== undefined && value.durationMax !== undefined && value.durationMin > value.durationMax) ctx.addIssue({ code: "custom", path: ["durationMax"], message: "durationMax must be greater than or equal to durationMin." });
  if (value.costMin !== undefined && value.costMax !== undefined && value.costMin > value.costMax) ctx.addIssue({ code: "custom", path: ["costMax"], message: "costMax must be greater than or equal to costMin." });
});

export const DashboardCallFilterOptionsQuerySchema = z.object({
  kind: z.enum(["assistant", "squad", "phoneNumber", "endedReason"]),
  q: z.string().trim().max(200).default(""),
  cursor: z.string().trim().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
}).strict();

export type CreateCallInput = z.infer<typeof CreateCallSchema>;
export type PublicCallListQuery = z.infer<typeof PublicCallListQuerySchema>;
export type DashboardCallListQuery = z.infer<typeof DashboardCallListQuerySchema>;
export type DashboardCallFilterOptionsQuery = z.infer<typeof DashboardCallFilterOptionsQuerySchema>;
export type CallCustomer = z.infer<typeof CallCustomerSchema>;
