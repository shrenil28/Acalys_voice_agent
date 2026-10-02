import { z } from "zod";
import {
  JsonValueSchema,
  assertDialableNumber,
  assertSafeJsonObject,
} from "../calls/call.schemas.js";
import { CAMPAIGN_WEEKDAYS, isKnownTimeZone } from "./campaign-call-time-window.js";

/**
 * The public V2 Campaign wire contract.
 *
 * Every enum value here is spelled exactly as the public contract spells it -- hyphens,
 * dots and all -- so the presenter is a projection rather than a translation table. A value
 * that exists only to be renamed on the way out is a value two layers can disagree about.
 *
 * The DASHBOARD schemas live in `campaign-dashboard.schemas.ts`. Keeping them apart is the
 * point: one domain, two presentations. A dashboard field that leaked into this file would
 * silently become public API, and a public field the dashboard happened not to need would
 * silently stop being served.
 */

/* ------------------------------------------------------------------ */
/* Limits                                                              */
/* ------------------------------------------------------------------ */

/** The supported audience ceiling, per campaign, across both phone-number modes. */
export const MAX_CAMPAIGN_CONTACTS = 10_000;
export const DEFAULT_CAMPAIGN_MAX_CONCURRENCY = 10;
export const MIN_CAMPAIGN_MAX_CONCURRENCY = 1;
export const MAX_CAMPAIGN_MAX_CONCURRENCY = 500;

/**
 * How much serialized variable data one contact may carry.
 *
 * A per-contact limit rather than only a whole-request one: ten thousand contacts each just
 * under a generous request budget is still a request nothing can serve, and the operator
 * needs to be told which row is the problem.
 */
export const MAX_CONTACT_VARIABLE_CHARS = 100_000;

/**
 * How long, after a campaign starts, contacts may keep waiting for capacity.
 *
 * This is a WAIT, not a redial: no Call exists for a contact still waiting, so there is
 * nothing being dialed twice. Past this horizon the remaining contacts terminalize rather
 * than queueing forever.
 */
export const CAMPAIGN_CAPACITY_HORIZON_MS = 60 * 60_000;

/* ------------------------------------------------------------------ */
/* Enums                                                               */
/* ------------------------------------------------------------------ */

export const CAMPAIGN_STATUSES = [
  "scheduled", "in-progress", "ended", "cancelled", "archived",
] as const;

export const CAMPAIGN_ENDED_REASONS = [
  "campaign.scheduled.ended-by-user",
  "campaign.in-progress.ended-by-user",
  "campaign.ended.success",
] as const;

/**
 * Declaration order is lifecycle order, and it is load-bearing: `GET /v2/campaign/:id/contacts`
 * with `sortBy=status` sorts by this order, not alphabetically. It matches the PostgreSQL
 * enum's declaration order in migration 0078 exactly, which is what lets the database do the
 * sort without a CASE expression.
 */
export const CAMPAIGN_CONTACT_STATUSES = [
  "contact.pending",
  "contact.dispatched",
  "contact.completed",
  "contact.failed",
  "contact.skipped",
  "contact.predial-failed",
] as const;

/**
 * The complete public serverMessages enum.
 *
 * `campaign.unarchived` and `campaign.job.continued` are here because they are in the
 * current public enum and a selection containing them must be accepted. Neither is emitted:
 * there is no documented V2 unarchive operation to emit the first, and no publicly defined
 * emission semantics for the second. Accepting a type without pretending to produce it is
 * honest; producing one on a guess would be fabricated parity.
 *
 * `campaign.predial` is deliberately ABSENT. It is a blocking decision RPC, not a
 * notification, and listing it here would let a customer "subscribe" to a synchronous gate.
 */
export const CAMPAIGN_SERVER_MESSAGES = [
  "campaign.started",
  "campaign.cancelled",
  "campaign.ended",
  "campaign.archived",
  "campaign.unarchived",
  "contact.dispatched",
  "contact.completed",
  "contact.failed",
  "contact.skipped",
  "contact.predial-failed",
  "campaign.job.continued",
] as const;

/** The subset this platform actually produces. Used by the publisher, never by validation. */
export const EMITTED_CAMPAIGN_SERVER_MESSAGES = [
  "campaign.started",
  "campaign.cancelled",
  "campaign.ended",
  "campaign.archived",
  "contact.dispatched",
  "contact.completed",
  "contact.failed",
  "contact.skipped",
  "contact.predial-failed",
] as const;

export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];
export type CampaignEndedReason = (typeof CAMPAIGN_ENDED_REASONS)[number];
export type CampaignContactStatus = (typeof CAMPAIGN_CONTACT_STATUSES)[number];
export type CampaignServerMessage = (typeof CAMPAIGN_SERVER_MESSAGES)[number];

const CampaignStatusSchema = z.enum(CAMPAIGN_STATUSES);
const CampaignContactStatusSchema = z.enum(CAMPAIGN_CONTACT_STATUSES);

/* ------------------------------------------------------------------ */
/* Customer                                                            */
/* ------------------------------------------------------------------ */

const OverridesSchema = z.record(z.string().min(1).max(128), JsonValueSchema);

/**
 * The public customer shape.
 *
 * Wider than a Call's customer -- it carries `sipUri`, `extension` and per-customer
 * overrides -- but "is this number dialable" is answered by the SAME function the Call API
 * uses, imported rather than restated. There is one definition of a valid destination.
 */
export const CampaignCustomerSchema = z.object({
  numberE164CheckEnabled: z.boolean().default(true),
  extension: z.string().trim().min(1).max(64).optional(),
  assistantOverrides: OverridesSchema.optional(),
  squadOverrides: OverridesSchema.optional(),
  number: z.string().trim().min(1).max(80).optional(),
  sipUri: z.string().trim().min(1).max(512).optional(),
  name: z.string().trim().max(200).optional(),
  email: z.string().trim().email().max(320).optional(),
  externalId: z.string().trim().max(256).optional(),
}).strict().superRefine((customer, ctx) => {
  // A contact with neither destination can only ever fail, and it should fail here where the
  // operator can still fix the row -- not at dial time, eight thousand contacts in.
  if (customer.number === undefined && customer.sipUri === undefined) {
    ctx.addIssue({ code: "custom", path: ["number"], message: "A customer requires either number or sipUri." });
  }
  if (customer.number !== undefined) {
    assertDialableNumber(customer.number, customer.numberE164CheckEnabled, ctx);
  }
  if (customer.assistantOverrides) {
    assertSafeJsonObject(customer.assistantOverrides, ctx, "assistantOverrides", 64 * 1024, "Campaign");
    assertContactVariableBudget(customer.assistantOverrides, ctx, "assistantOverrides");
  }
  if (customer.squadOverrides) {
    assertSafeJsonObject(customer.squadOverrides, ctx, "squadOverrides", 64 * 1024, "Campaign");
    assertContactVariableBudget(customer.squadOverrides, ctx, "squadOverrides");
  }
});

export type CampaignCustomerInput = z.infer<typeof CampaignCustomerSchema>;

function assertContactVariableBudget(
  overrides: Record<string, unknown>,
  ctx: z.RefinementCtx,
  field: string,
): void {
  const values = (overrides as { variableValues?: unknown }).variableValues;
  if (values === undefined || values === null) return;
  if (typeof values !== "object" || Array.isArray(values)) {
    ctx.addIssue({ code: "custom", path: [field, "variableValues"], message: "variableValues must be an object." });
    return;
  }
  if (JSON.stringify(values).length > MAX_CONTACT_VARIABLE_CHARS) {
    ctx.addIssue({
      code: "custom",
      path: [field, "variableValues"],
      message: `Serialized variableValues for one contact must be under ${MAX_CONTACT_VARIABLE_CHARS} characters.`,
    });
  }
}

/* ------------------------------------------------------------------ */
/* Dial plan                                                           */
/* ------------------------------------------------------------------ */

/**
 * One phone number and the customers dialed through it.
 *
 * The advanced mode. The dashboard presents the simple one, but the backend supports this
 * fully: a campaign that needs three numbers to spread its volume is a real requirement, and
 * bolting it on later would mean changing how contacts resolve their number after contacts
 * already exist.
 */
export const DialPlanEntrySchema = z.object({
  phoneNumberId: z.string().trim().min(1).max(100),
  customers: z.array(CampaignCustomerSchema).min(1).max(MAX_CAMPAIGN_CONTACTS),
}).strict();

/**
 * A Campaign's calling window: Retell's batch-call `call_time_window`, with `day` named `days`
 * because it is a list. Half-open `[start, end)` minutes since local midnight, never crossing it
 * (two windows express an overnight span); one IANA time zone, required rather than defaulted, so
 * a campaign never dials on a zone nobody chose. Contacts wait outside it; it is the customer's
 * schedule, not a calling-hours law Acalys enforces.
 */
export const CampaignCallTimeWindowSchema = z.object({
  windows: z.array(z.object({
    start: z.number().int().min(0).max(1_439),
    end: z.number().int().min(1).max(1_440),
  }).strict().refine((range) => range.start < range.end, {
    message: "end must be after start; a window never crosses midnight (use two windows).",
  })).min(1).max(24),
  timezone: z.string().trim().min(1).max(64).refine(isKnownTimeZone, { message: "timezone must be an IANA time zone, such as America/New_York." }),
  days: z.array(z.enum(CAMPAIGN_WEEKDAYS)).min(1).max(7).optional(),
}).strict().transform((window) => ({
  windows: window.windows,
  timezone: window.timezone,
  ...(window.days ? { days: CAMPAIGN_WEEKDAYS.filter((day) => window.days!.includes(day)) } : {}),
}));

export const CampaignSchedulePlanSchema = z.object({
  earliestAt: z.string().datetime({ offset: true }),
  latestAt: z.string().datetime({ offset: true }).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.latestAt && new Date(value.latestAt) < new Date(value.earliestAt)) {
    ctx.addIssue({ code: "custom", path: ["latestAt"], message: "latestAt must be greater than or equal to earliestAt." });
  }
});

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

/**
 * The public `Server` shape, with `headers` as a map because that is what the contract says.
 *
 * Acalys stores headers as an ordered list of `{name}` with values encrypted elsewhere, for
 * reasons recorded in `campaign-server.schemas.ts`. The conversion happens in the presenter,
 * so the public shape is unchanged and the stored shape is still safe to diff and log.
 */
export const CampaignServerWireSchema = z.object({
  timeoutSeconds: z.number().int().min(1).max(300).optional(),
  credentialId: z.string().trim().min(1).max(100).optional(),
  staticIpAddressesEnabled: z.boolean().optional(),
  encryptedPaths: z.array(z.string().trim().min(1).max(256)).max(50).optional(),
  url: z.string().trim().min(1).max(2048).optional(),
  headers: z.record(z.string().min(1).max(128), z.string().max(2048)).optional(),
  backoffPlan: z.object({
    type: z.enum(["fixed", "exponential"]).optional(),
    maxRetries: z.number().int().min(0).max(10).optional(),
    baseDelaySeconds: z.number().int().min(1).max(60).optional(),
    excludedStatusCodes: z.array(z.number().int().min(100).max(599)).max(100).optional(),
  }).strict().optional(),
}).strict();

export type CampaignServerWire = z.infer<typeof CampaignServerWireSchema>;

/**
 * Presence opts the campaign into the blocking pre-dial webhook; `enabled: false` keeps the
 * plan while turning the webhook off. That second state exists so a duplicated campaign can
 * inherit the plan without inheriting the calls.
 */
export const CampaignPredialPlanSchema = z.object({
  enabled: z.boolean().optional(),
}).strict();

/* ------------------------------------------------------------------ */
/* Create                                                              */
/* ------------------------------------------------------------------ */

export const CreateCampaignSchema = z.object({
  name: z.string().trim().min(1).max(200),

  assistantId: z.string().trim().min(1).max(100).optional(),
  workflowId: z.string().trim().min(1).max(100).optional(),
  squadId: z.string().trim().min(1).max(100).optional(),

  phoneNumberId: z.string().trim().min(1).max(100).optional(),
  dialPlan: z.array(DialPlanEntrySchema).min(1).max(100).optional(),

  schedulePlan: CampaignSchedulePlanSchema.optional(),
  customers: z.array(CampaignCustomerSchema).min(1).max(MAX_CAMPAIGN_CONTACTS).optional(),

  /**
   * Deliberately NOT `.default()`.
   *
   * A schema default would make "the caller omitted this" indistinguishable from "the caller
   * sent 10", and duplication depends on telling those apart: a duplicate of a campaign that
   * runs five at a time must inherit five, not silently become ten because the schema filled
   * the field in before the merge could see it was absent.
   *
   * The default is applied once, in the service, AFTER the duplication overlay -- which is
   * the only place that knows whether a value was supplied.
   */
  maxConcurrency: z.number().int()
    .min(MIN_CAMPAIGN_MAX_CONCURRENCY)
    .max(MAX_CAMPAIGN_MAX_CONCURRENCY)
    .optional(),

  assistantOverrides: OverridesSchema.optional(),
  squadOverrides: OverridesSchema.optional(),

  server: CampaignServerWireSchema.optional(),
  serverMessages: z.array(z.enum(CAMPAIGN_SERVER_MESSAGES)).max(CAMPAIGN_SERVER_MESSAGES.length).optional(),
  predialPlan: CampaignPredialPlanSchema.optional(),
  /** When the campaign may dial, in its own time zone (Retell's batch `call_time_window`). */
  callTimeWindow: CampaignCallTimeWindowSchema.optional(),

  duplicateFromCampaignId: z.string().trim().min(1).max(100).optional(),
}).strict().superRefine((value, ctx) => {
  /* --- target ------------------------------------------------------ */
  const targets = [value.assistantId, value.workflowId, value.squadId].filter((id) => id !== undefined).length;
  // A duplicate may inherit its target from the source, so "none" is only an error when
  // there is no source to inherit from.
  if (targets > 1) {
    ctx.addIssue({ code: "custom", path: ["assistantId"], message: "Exactly one of assistantId, workflowId, or squadId may be provided." });
  }
  if (targets === 0 && value.duplicateFromCampaignId === undefined) {
    ctx.addIssue({ code: "custom", path: ["assistantId"], message: "Exactly one of assistantId, workflowId, or squadId is required." });
  }

  /* --- phone number mode ------------------------------------------- */
  if (value.phoneNumberId !== undefined && value.dialPlan !== undefined) {
    ctx.addIssue({ code: "custom", path: ["dialPlan"], message: "phoneNumberId and dialPlan are mutually exclusive." });
  }
  // Simple mode is a pair. A number with nobody to call, or callers with no number to call
  // them from, is half a campaign either way.
  if (value.phoneNumberId !== undefined && value.customers === undefined && value.duplicateFromCampaignId === undefined) {
    ctx.addIssue({ code: "custom", path: ["customers"], message: "customers is required when phoneNumberId is provided." });
  }
  if (value.customers !== undefined && value.dialPlan !== undefined) {
    ctx.addIssue({ code: "custom", path: ["customers"], message: "customers belongs to phoneNumberId mode; dialPlan carries its own customers." });
  }
  if (value.customers !== undefined && value.phoneNumberId === undefined && value.duplicateFromCampaignId === undefined) {
    ctx.addIssue({ code: "custom", path: ["phoneNumberId"], message: "phoneNumberId is required when customers is provided." });
  }
  if (value.phoneNumberId === undefined && value.dialPlan === undefined && value.duplicateFromCampaignId === undefined) {
    ctx.addIssue({ code: "custom", path: ["phoneNumberId"], message: "Either phoneNumberId with customers, or dialPlan, is required." });
  }

  /* --- audience ceiling -------------------------------------------- */
  // Counted across the WHOLE campaign, not per dial-plan entry: a hundred entries of ten
  // thousand each is a million calls, and each entry passing its own check individually is
  // exactly how that would get through.
  const dialPlanTotal = value.dialPlan?.reduce((sum, entry) => sum + entry.customers.length, 0) ?? 0;
  const audience = (value.customers?.length ?? 0) + dialPlanTotal;
  if (audience > MAX_CAMPAIGN_CONTACTS) {
    ctx.addIssue({
      code: "custom",
      path: value.dialPlan ? ["dialPlan"] : ["customers"],
      message: `A campaign may contain at most ${MAX_CAMPAIGN_CONTACTS} contacts. This request carries ${audience}.`,
    });
  }

  /* --- overrides belong to the target ------------------------------ */
  if (value.assistantOverrides) {
    assertSafeJsonObject(value.assistantOverrides, ctx, "assistantOverrides", 256 * 1024, "Campaign");
  }
  if (value.squadOverrides) {
    assertSafeJsonObject(value.squadOverrides, ctx, "squadOverrides", 256 * 1024, "Campaign");
  }
  if (value.squadOverrides && value.assistantId !== undefined) {
    ctx.addIssue({ code: "custom", path: ["squadOverrides"], message: "squadOverrides applies to a squadId campaign. Use assistantOverrides with assistantId." });
  }
  if (value.assistantOverrides && value.squadId !== undefined) {
    ctx.addIssue({ code: "custom", path: ["assistantOverrides"], message: "assistantOverrides applies to an assistantId campaign. Use squadOverrides with squadId." });
  }

  /* --- server ------------------------------------------------------ */
  // Every one of these is something that can only act through a request. Without a
  // destination they would be stored configuration that can never fire, which reads to the
  // operator as a working integration.
  const hasServerUrl = typeof value.server?.url === "string" && value.server.url.length > 0;
  if (value.predialPlan !== undefined && !hasServerUrl) {
    ctx.addIssue({ code: "custom", path: ["predialPlan"], message: "predialPlan requires server.url. Without a destination there is nobody to ask." });
  }
  if (value.serverMessages !== undefined && value.serverMessages.length > 0 && !hasServerUrl) {
    ctx.addIssue({ code: "custom", path: ["serverMessages"], message: "serverMessages requires server.url." });
  }
  if (value.serverMessages) {
    const seen = new Set<string>();
    for (const [index, message] of value.serverMessages.entries()) {
      if (seen.has(message)) {
        ctx.addIssue({ code: "custom", path: ["serverMessages", index], message: "Duplicate server message type." });
      }
      seen.add(message);
    }
  }
});

export type CreateCampaignInput = z.infer<typeof CreateCampaignSchema>;

/* ------------------------------------------------------------------ */
/* Update -- status-only cancellation                                  */
/* ------------------------------------------------------------------ */

/**
 * Canonical V2 PATCH.
 *
 * The generated SDK still wires this route to the shared legacy DTO, which advertises
 * `name`, `assistantId`, `workflowId`, `squadId`, `phoneNumberId`, `dialPlan` and
 * `schedulePlan` as editable. Current V2 lifecycle documentation says the opposite --
 * configuration is immutable after creation and PATCH performs status-only cancellation --
 * and this follows the documented lifecycle semantics.
 *
 * `.strict()` is doing real work here: a caller who sends `name` gets told their edit was
 * refused, rather than getting a 200 and believing it landed.
 *
 * `ended` is accepted as the documented V1 alias for cancellation and is translated at this
 * edge. The domain has one cancellation verb and never learns about the alias.
 */
export const UpdateCampaignSchema = z.object({
  status: z.enum(["cancelled", "ended"]),
}).strict();

export type UpdateCampaignInput = z.infer<typeof UpdateCampaignSchema>;

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

const OptionalDateTime = z.string().datetime({ offset: true }).optional();

/**
 * `includeCounters` defaults to false, and that default is load-bearing rather than
 * conservative: the counters are aggregates over the contact table, and a list endpoint that
 * paid for them unconditionally would make every campaign page cost proportional to every
 * audience it can see.
 */
/**
 * A boolean query parameter, spelled the only two ways it may be.
 *
 * `z.coerce.boolean()` is `Boolean(value)`, and every non-empty string is truthy -- so
 * `?includeCounters=false` used to switch counters ON. An option accepted and then honoured
 * backwards is worse than one refused, so anything but `true` / `false` is a validation error.
 */
const QueryBoolean = z.preprocess(
  (value) => (value === "true" ? true : value === "false" ? false : value),
  z.boolean(),
);

export const CampaignListQuerySchema = z.object({
  id: z.string().trim().min(1).max(100).optional(),
  status: CampaignStatusSchema.optional(),
  includeCounters: QueryBoolean.default(false),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
  sortOrder: z.enum(["ASC", "DESC"]).default("DESC"),
  sortBy: z.enum(["createdAt", "duration", "cost"]).default("createdAt"),
  createdAtGt: OptionalDateTime,
  createdAtLt: OptionalDateTime,
  createdAtGe: OptionalDateTime,
  createdAtLe: OptionalDateTime,
  updatedAtGt: OptionalDateTime,
  updatedAtLt: OptionalDateTime,
  updatedAtGe: OptionalDateTime,
  updatedAtLe: OptionalDateTime,
}).strict();

export type CampaignListQuery = z.infer<typeof CampaignListQuerySchema>;

/** The legacy `/campaign` list: V2's query without `includeCounters`, which it never had. */
export const LegacyCampaignListQuerySchema = CampaignListQuerySchema.omit({ includeCounters: true }).strict();

export const CampaignGetQuerySchema = z.object({
  includeCounters: QueryBoolean.default(false),
}).strict();

/**
 * `status` accepts one value or several, because the contract says "pass once or multiple
 * times". Fastify hands a repeated query parameter over as an array and a single one as a
 * string, so both are normalized here rather than at three call sites.
 */
export const CampaignContactsQuerySchema = z.object({
  status: z.preprocess(
    (value) => {
      if (value === undefined) return undefined;
      return Array.isArray(value) ? value : [value];
    },
    z.array(CampaignContactStatusSchema).min(1).max(CAMPAIGN_CONTACT_STATUSES.length).optional(),
  ),
  limit: z.coerce.number().int().min(1).max(1000).default(50),
  /**
   * Only columns on the contact itself are sortable. Call-level values such as cost or
   * duration are attached after this query runs, so sorting by them here would reorder the
   * current page and nothing else -- an answer that looks right and is not.
   */
  sortBy: z.enum(["position", "status"]).default("position"),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
}).strict();

export type CampaignContactsQuery = z.infer<typeof CampaignContactsQuerySchema>;

export const CampaignIdSchema = z.string().trim()
  .regex(/^camp_[0-9a-hjkmnp-tv-z]{26}$/, "Invalid Campaign id.");
