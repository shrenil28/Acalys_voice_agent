import { z } from "zod";
import type { CreateSquadInput } from "./squad.schemas.js";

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
const Id = z.string().trim().min(1).max(160);

const PublicSquadMemberSchema = z.object({
  assistantId: Id,
  assistantOverrides: JsonObject.default({}),
}).strict();

const PublicSquadBody = z.object({
  members: z.array(PublicSquadMemberSchema).min(1).max(100),
  name: z.string().trim().min(1).max(120).optional(),
  membersOverrides: JsonObject.optional(),
  /** Compatibility spelling used by the overview guide; responses are canonical. */
  memberOverrides: JsonObject.optional(),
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

export const PublicCreateSquadSchema = PublicSquadBody;
export const PublicUpdateSquadSchema = PublicSquadBody;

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
