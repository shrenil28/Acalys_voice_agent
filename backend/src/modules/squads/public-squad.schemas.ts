import { z } from "zod";
import { MAX_SQUAD_MEMBERS, MAX_SQUAD_OVERRIDE_BYTES, type CreateSquadInput } from "./squad.schemas.js";

const PollutingKeys = new Set(["__proto__", "constructor", "prototype"]);
const JsonObject: z.ZodType<Record<string, unknown>> = z.lazy(() =>
  z.record(z.string().min(1).max(128), JsonValue).superRefine((value, context) => {
    for (const key of Object.keys(value)) {
      if (PollutingKeys.has(key)) context.addIssue({ code: "custom", path: [key], message: `Key "${key}" is not allowed.` });
    }
  }),
);
const JsonValue: z.ZodType<unknown> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(), z.array(JsonValue), JsonObject,
]));
const OverrideObject = JsonObject.superRefine((value, context) => {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_SQUAD_OVERRIDE_BYTES) {
    context.addIssue({ code: "custom", message: `Overrides may not exceed ${MAX_SQUAD_OVERRIDE_BYTES} bytes when serialized.` });
  }
});

function refuseProtoKeysDeep(value: unknown, context: z.RefinementCtx, path: (string | number)[] = []): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => refuseProtoKeysDeep(item, context, [...path, index]));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const key of Object.keys(value)) {
    if (PollutingKeys.has(key)) {
      context.addIssue({ code: "custom", path: [...path, key], message: `Key "${key}" is not allowed.` });
    } else {
      refuseProtoKeysDeep((value as Record<string, unknown>)[key], context, [...path, key]);
    }
  }
}

function withProtoKeyGuard<T extends z.ZodTypeAny>(schema: T) {
  return z.any().superRefine(refuseProtoKeysDeep).pipe(schema);
}
const Id = z.string().trim().min(1).max(160);

const PublicSquadMemberSchema = z.object({
  assistantId: Id,
  assistantOverrides: OverrideObject.default({}),
}).strict();

const PublicSquadBody = z.object({
  members: z.array(PublicSquadMemberSchema).min(1).max(MAX_SQUAD_MEMBERS),
  name: z.string().trim().min(1).max(120).optional(),
  membersOverrides: OverrideObject.optional(),
  /** Compatibility spelling used by the overview guide; responses are canonical. */
  memberOverrides: OverrideObject.optional(),
}).strict().superRefine((value, context) => {
  if (value.membersOverrides !== undefined && value.memberOverrides !== undefined) {
    context.addIssue({ code: "custom", path: ["memberOverrides"], message: "Send only one of membersOverrides or memberOverrides." });
  }
  const seen = new Set<string>();
  value.members.forEach((member, index) => {
    if (seen.has(member.assistantId)) {
      context.addIssue({ code: "custom", path: ["members", index, "assistantId"], message: "A Squad may include an Assistant only once." });
    }
    seen.add(member.assistantId);
  });
});

export const PublicCreateSquadSchema = withProtoKeyGuard(PublicSquadBody);
export const PublicUpdateSquadSchema = withProtoKeyGuard(PublicSquadBody);

const QueryArray = z.preprocess(
  (value) => value === undefined ? undefined : Array.isArray(value) ? value : [value],
  z.array(Id).max(1000).optional(),
);

export const PublicSquadListQuerySchema = z.object({
  idAny: QueryArray,
  limit: z.coerce.number().int().min(0).max(1000).default(100),
  createdAtGt: z.string().datetime().optional(),
  createdAtLt: z.string().datetime().optional(),
  createdAtGe: z.string().datetime().optional(),
  createdAtLe: z.string().datetime().optional(),
  updatedAtGt: z.string().datetime().optional(),
  updatedAtLt: z.string().datetime().optional(),
  updatedAtGe: z.string().datetime().optional(),
  updatedAtLe: z.string().datetime().optional(),
}).strict();

export type PublicSquadInput = z.infer<typeof PublicSquadBody>;
export type PublicSquadListQuery = z.infer<typeof PublicSquadListQuerySchema>;

export function toInternalSquad(input: PublicSquadInput): CreateSquadInput {
  const members = input.members.map((member) => ({
    assistantId: member.assistantId,
    memberName: member.assistantId,
    assistantOverrides: member.assistantOverrides,
    description: "",
    canvasX: 0,
    canvasY: 0,
    handoffTools: [],
  }));
  return {
    name: input.name ?? `Squad ${crypto.randomUUID()}`,
    entryMemberName: members[0]!.memberName,
    overrides: input.membersOverrides ?? input.memberOverrides ?? {},
    variables: [],
    handoffPolicy: {
      maxHandoffsPerCall: 25,
      maxSquadNestingDepth: 5,
      allowTransientSquads: false,
      onLimitReached: "refuse",
    },
    members,
  };
}
