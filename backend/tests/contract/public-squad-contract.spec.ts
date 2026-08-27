import { describe, expect, it } from "vitest";
import {
  PublicCreateSquadSchema,
  PublicSquadListQuerySchema,
  toInternalSquad,
} from "../../src/modules/squads/public-squad.schemas.js";
import { presentPublicSquad } from "../../src/modules/squads/public-squad.presenter.js";
import type { SquadEntity } from "../../src/modules/squads/squad.types.js";

describe("public /squad contract", () => {
  it("accepts both documented global override spellings and emits membersOverrides", () => {
    for (const key of ["membersOverrides", "memberOverrides"] as const) {
      const parsed = PublicCreateSquadSchema.parse({
        members: [{ assistantId: "asst_1" }],
        [key]: { "tools:append": [] },
      });
      expect(toInternalSquad(parsed).overrides).toEqual({ "tools:append": [] });
    }
    expect(PublicCreateSquadSchema.safeParse({
      members: [{ assistantId: "asst_1" }], membersOverrides: {}, memberOverrides: {},
    }).success).toBe(false);

    const response = presentPublicSquad({
      id: "squad_1", name: "Support", entryMemberName: "asst_1", overrides: { region: "eu" },
      variables: [], handoffPolicy: {}, createdAt: "2026-08-28T00:00:00.000Z", updatedAt: "2026-08-28T00:00:00.000Z",
      members: [{
        id: "member_1", assistantId: "asst_1", transientAssistant: null, memberName: "asst_1",
        assistantOverrides: {}, description: "", canvasX: 0, canvasY: 0, handoffTools: [],
      }],
    } satisfies SquadEntity, "org_1");
    expect(response).toMatchObject({ orgId: "org_1", membersOverrides: { region: "eu" } });
    expect(response).not.toHaveProperty("memberOverrides");
    expect(response).not.toHaveProperty("entryMemberName");
  });

  it("implements only the verified list query parameters and bounds", () => {
    expect(PublicSquadListQuerySchema.parse({ idAny: ["a", "b"], limit: "1000" }))
      .toMatchObject({ idAny: ["a", "b"], limit: 1000 });
    expect(PublicSquadListQuerySchema.safeParse({ limit: 1001 }).success).toBe(false);
    expect(PublicSquadListQuerySchema.safeParse({ cursor: "guessed" }).success).toBe(false);
  });

  it("does not expose public Squad versions or accept unimplemented nested shapes", () => {
    expect(PublicCreateSquadSchema.safeParse({
      members: [{ assistantId: "asst_1", assistantVersion: "v3" }],
    }).success).toBe(false);
    expect(PublicCreateSquadSchema.safeParse({
      members: [{ assistant: { name: "inline" } }],
    }).success).toBe(false);
  });
});
