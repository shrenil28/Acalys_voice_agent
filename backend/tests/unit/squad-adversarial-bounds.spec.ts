import { describe, expect, it } from "vitest";
import {
  CreateSquadSchema,
  MAX_HANDOFF_CONDITION_DEPTH,
  MAX_HANDOFF_DESTINATIONS_PER_TOOL,
  MAX_HANDOFF_TOOLS_PER_MEMBER,
  MAX_SQUAD_MEMBERS,
  MAX_SQUAD_OVERRIDE_BYTES,
} from "../../src/modules/squads/squad.schemas.js";
import { PublicCreateSquadSchema } from "../../src/modules/squads/public-squad.schemas.js";

const destination = (index: number) => ({ kind: "member", toMemberName: `member_${index + 1}` });
const tool = (index: number, destinations: unknown[] = []) => ({ name: `handoff_${index}`, destinations });
const member = (index: number, handoffTools: unknown[] = []) => ({
  assistantId: `asst_${index}`,
  memberName: `member_${index}`,
  handoffTools,
});
const squad = (members: unknown[], overrides: Record<string, unknown> = {}) => ({ name: "Bounds", members, overrides });

function objectWithSerializedBytes(bytes: number): Record<string, unknown> {
  const shellBytes = Buffer.byteLength(JSON.stringify({ padding: "" }), "utf8");
  if (bytes < shellBytes) throw new Error("Requested object is smaller than its JSON shell.");
  const value = { padding: "x".repeat(bytes - shellBytes) };
  expect(Buffer.byteLength(JSON.stringify(value), "utf8")).toBe(bytes);
  return value;
}

function nestedCondition(depth: number): unknown {
  return depth === 1
    ? { kind: "template", expression: "true" }
    : { kind: "group", conditions: [nestedCondition(depth - 1)] };
}

describe("Squad adversarial bounds", () => {
  it.each([MAX_SQUAD_MEMBERS - 1, MAX_SQUAD_MEMBERS])("accepts %i members", (count) => {
    expect(CreateSquadSchema.safeParse(squad(Array.from({ length: count }, (_, index) => member(index)))).success).toBe(true);
  });

  it("rejects one member beyond the limit", () => {
    expect(CreateSquadSchema.safeParse(squad(Array.from({ length: MAX_SQUAD_MEMBERS + 1 }, (_, index) => member(index)))).success).toBe(false);
  });

  it.each([MAX_HANDOFF_TOOLS_PER_MEMBER - 1, MAX_HANDOFF_TOOLS_PER_MEMBER])("accepts %i handoff tools on one member", (count) => {
    expect(CreateSquadSchema.safeParse(squad([member(0, Array.from({ length: count }, (_, index) => tool(index)))])).success).toBe(true);
  });

  it("rejects one handoff tool beyond the per-member limit", () => {
    const tools = Array.from({ length: MAX_HANDOFF_TOOLS_PER_MEMBER + 1 }, (_, index) => tool(index));
    expect(CreateSquadSchema.safeParse(squad([member(0, tools)])).success).toBe(false);
  });

  it.each([MAX_HANDOFF_DESTINATIONS_PER_TOOL - 1, MAX_HANDOFF_DESTINATIONS_PER_TOOL])("accepts %i destinations on one handoff tool", (count) => {
    const members = Array.from({ length: count + 1 }, (_, index) => member(index));
    members[0] = member(0, [tool(0, Array.from({ length: count }, (_, index) => destination(index)))]);
    expect(CreateSquadSchema.safeParse(squad(members)).success).toBe(true);
  });

  it("rejects one destination beyond the per-tool limit", () => {
    const count = MAX_HANDOFF_DESTINATIONS_PER_TOOL + 1;
    const members = Array.from({ length: count + 1 }, (_, index) => member(index));
    members[0] = member(0, [tool(0, Array.from({ length: count }, (_, index) => destination(index)))]);
    expect(CreateSquadSchema.safeParse(squad(members)).success).toBe(false);
  });

  it.each([MAX_HANDOFF_CONDITION_DEPTH - 1, MAX_HANDOFF_CONDITION_DEPTH])("accepts condition depth %i", (depth) => {
    const handoff = {
      ...tool(0, [destination(0)]),
      rejectionPlan: { mode: "on-condition", conditions: [nestedCondition(depth)] },
    };
    expect(CreateSquadSchema.safeParse(squad([member(0, [handoff]), member(1)])).success).toBe(true);
  });

  it("rejects condition depth one beyond the limit", () => {
    const handoff = {
      ...tool(0, [destination(0)]),
      rejectionPlan: { mode: "on-condition", conditions: [nestedCondition(MAX_HANDOFF_CONDITION_DEPTH + 1)] },
    };
    expect(CreateSquadSchema.safeParse(squad([member(0, [handoff]), member(1)])).success).toBe(false);
  });

  it.each([MAX_SQUAD_OVERRIDE_BYTES - 1, MAX_SQUAD_OVERRIDE_BYTES])("accepts an override serialized to %i bytes", (bytes) => {
    expect(CreateSquadSchema.safeParse(squad([member(0)], objectWithSerializedBytes(bytes))).success).toBe(true);
  });

  it("rejects an override one byte beyond the limit on both dashboard and public contracts", () => {
    const oversized = objectWithSerializedBytes(MAX_SQUAD_OVERRIDE_BYTES + 1);
    expect(CreateSquadSchema.safeParse(squad([member(0)], oversized)).success).toBe(false);
    expect(PublicCreateSquadSchema.safeParse({ members: [{ assistantId: "asst_0" }], membersOverrides: oversized }).success).toBe(false);
  });
});

describe("public Squad prototype-key boundary", () => {
  it.each(["__proto__", "constructor", "prototype"])("rejects raw nested %s keys before Zod can discard them", (key) => {
    const hostile = JSON.parse(`{"members":[{"assistantId":"asst_0","assistantOverrides":{"${key}":{"polluted":true}}}]}`);
    expect(PublicCreateSquadSchema.safeParse(hostile).success).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
