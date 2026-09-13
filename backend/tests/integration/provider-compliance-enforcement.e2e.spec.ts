import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * HIPAA provider enforcement (M2B), against a real backend and PostgreSQL.
 *
 * Three layers, each proven here through the public dashboard surface:
 * - SAVE refuses a write that selects a non-eligible provider, and only such a write;
 * - PUBLISH refuses a new version carrying one;
 * - ADMISSION refuses a Call whose Assistant, or any Squad member, carries one -- which is the layer
 *   that stops configuration saved before the mode was switched on.
 *
 * The mode is changed through the real compliance endpoint, never by writing the column, so the
 * audited path is the one exercised.
 */

const PASSWORD = "correct-horse-battery-staple";
const NON_ELIGIBLE_VOICE = { provider: "openai", voiceId: "alloy", name: "Alloy" };

function json<T>(response: { body: string }): T {
  return JSON.parse(response.body) as T;
}

describe.sequential("HIPAA provider enforcement", () => {
  let app: NestFastifyApplication;
  let cookie = "";

  const inject = (options: Record<string, unknown>) => app.getHttpAdapter().getInstance().inject(options as never);
  const setMode = async (mode: "off" | "hipaa") => {
    const response = await inject({ method: "PATCH", url: "/dashboard/v1/organization/compliance", headers: { cookie }, payload: { mode } });
    expect(response.statusCode).toBe(200);
  };
  const createAssistant = (payload: Record<string, unknown>) =>
    inject({ method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload });
  const etagOf = async (assistantId: string) =>
    (await inject({ method: "GET", url: `/dashboard/v1/assistants/${assistantId}`, headers: { cookie } })).headers.etag as string;
  const publish = async (assistantId: string) =>
    inject({ method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`, headers: { cookie, "if-match": await etagOf(assistantId) } });
  const expectNotCompliant = (response: { statusCode: number; body: string }, issues: unknown[]) => {
    expect(response.statusCode, response.body).toBe(422);
    expect(json<any>(response).error).toMatchObject({ code: "PROVIDER_NOT_COMPLIANT", details: { mode: "hipaa", issues } });
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "hipaa-providers@example.com", password: PASSWORD, organizationName: "HIPAA Providers" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
  });

  afterAll(async () => {
    await app?.close();
  });

  it("accepts a non-eligible provider while the mode is off", async () => {
    await setMode("off");
    const created = await createAssistant({ name: "Off mode", voice: NON_ELIGIBLE_VOICE });
    expect(created.statusCode).toBe(201);
  });

  describe("save", () => {
    it("refuses to create an Assistant that selects a non-eligible provider, naming the field", async () => {
      await setMode("hipaa");
      try {
        expectNotCompliant(await createAssistant({ name: "Refused", voice: NON_ELIGIBLE_VOICE }), [
          { field: "voice.provider", kind: "voice", provider: "openai" },
        ]);
      } finally {
        await setMode("off");
      }
    });

    it("creates an Assistant on the defaults, which are all eligible", async () => {
      await setMode("hipaa");
      try {
        expect((await createAssistant({ name: "Defaults" })).statusCode).toBe(201);
      } finally {
        await setMode("off");
      }
    });

    it("refuses a write that selects a non-eligible provider or fallback, and allows one that selects none", async () => {
      const legacy = json<any>(await createAssistant({ name: "Before HIPAA", voice: NON_ELIGIBLE_VOICE }));
      await setMode("hipaa");
      try {
        expectNotCompliant(await inject({
          method: "PATCH", url: `/dashboard/v1/assistants/${legacy.id}`,
          headers: { cookie, "if-match": await etagOf(legacy.id) },
          payload: { model: { provider: "groq", model: "llama-3.3-70b-versatile" } },
        }), [{ field: "model.provider", kind: "model", provider: "groq" }]);

        expectNotCompliant(await inject({
          method: "PATCH", url: `/dashboard/v1/assistants/${legacy.id}`,
          headers: { cookie, "if-match": await etagOf(legacy.id) },
          payload: { voice: { fallbackPlan: { voices: [{ provider: "deepgram", voiceId: "aura-2-thalia-en", name: "Thalia" }, { provider: "playht", voiceId: "x", name: "X" }] } } },
        }), [{ field: "voice.fallbackPlan.voices[1].provider", kind: "voice", provider: "playht" }]);

        // Selects no provider: an Assistant saved before the mode was switched on stays editable.
        const speedOnly = await inject({
          method: "PATCH", url: `/dashboard/v1/assistants/${legacy.id}`,
          headers: { cookie, "if-match": await etagOf(legacy.id) },
          payload: { voice: { speed: 1.1 } },
        });
        expect(speedOnly.statusCode, speedOnly.body).toBe(200);
      } finally {
        await setMode("off");
      }
    });

    it("refuses a Squad whose inline member selects a non-eligible provider", async () => {
      const saved = json<any>(await createAssistant({ name: "Squad entry" }));
      await setMode("hipaa");
      try {
        const response = await inject({
          method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
          payload: {
            name: "Inline member",
            entryMemberName: "greeter",
            members: [
              { assistantId: saved.id, memberName: "greeter" },
              { memberName: "helper", transientAssistant: { voice: NON_ELIGIBLE_VOICE } },
            ],
          },
        });
        expectNotCompliant(response, [{ field: "voice.provider", kind: "voice", provider: "openai", member: "helper" }]);
      } finally {
        await setMode("off");
      }
    });
  });

  describe("publish", () => {
    it("refuses to publish a version carrying a non-eligible provider saved before the mode was on", async () => {
      const legacy = json<any>(await createAssistant({ name: "Unpublished before HIPAA", voice: NON_ELIGIBLE_VOICE }));
      await setMode("hipaa");
      try {
        expectNotCompliant(await publish(legacy.id), [{ field: "voice.provider", kind: "voice", provider: "openai" }]);
      } finally {
        await setMode("off");
      }
      // The same configuration publishes once the mode is off, so the refusal was the mode's.
      expect((await publish(legacy.id)).statusCode).toBe(200);
    });
  });

  describe("admission", () => {
    it("refuses a Call to an Assistant published with a non-eligible provider before the mode was on", async () => {
      const legacy = json<any>(await createAssistant({ name: "Published before HIPAA", voice: NON_ELIGIBLE_VOICE }));
      expect((await publish(legacy.id)).statusCode).toBe(200);

      await setMode("hipaa");
      try {
        expectNotCompliant(await inject({
          method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
          payload: { transport: { type: "web" }, assistantId: legacy.id },
        }), [{ field: "voice.provider", kind: "voice", provider: "openai" }]);
      } finally {
        await setMode("off");
      }
    });

    it("refuses a Call whose own assistantOverrides would replace an eligible voice with a non-eligible one", async () => {
      const eligible = json<any>(await createAssistant({ name: "Eligible, overridden" }));
      expect((await publish(eligible.id)).statusCode).toBe(200);
      await setMode("hipaa");
      try {
        expectNotCompliant(await inject({
          method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
          payload: { transport: { type: "web" }, assistantId: eligible.id, assistantOverrides: { voice: NON_ELIGIBLE_VOICE } },
        }), [{ field: "assistantOverrides.voice.provider", kind: "voice", provider: "openai" }]);
      } finally {
        await setMode("off");
      }
    });

    it("refuses a Call whose eligible primary voice has a non-eligible fallback, which an outage would activate", async () => {
      const withFallback = json<any>(await createAssistant({
        name: "Eligible primary, non-eligible fallback",
        voice: { provider: "deepgram", voiceId: "aura-2-thalia-en", name: "Thalia", fallbackPlan: { voices: [NON_ELIGIBLE_VOICE] } },
      }));
      expect((await publish(withFallback.id)).statusCode).toBe(200);
      await setMode("hipaa");
      try {
        expectNotCompliant(await inject({
          method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
          payload: { transport: { type: "web" }, assistantId: withFallback.id },
        }), [{ field: "voice.fallbackPlan.voices[0].provider", kind: "voice", provider: "openai" }]);
      } finally {
        await setMode("off");
      }
    });

    it("refuses a Squad Call when a member override or the Squad-wide override would select a non-eligible provider", async () => {
      const entry = json<any>(await createAssistant({ name: "Override entry" }));
      const second = json<any>(await createAssistant({ name: "Override second" }));
      expect((await publish(entry.id)).statusCode).toBe(200);
      expect((await publish(second.id)).statusCode).toBe(200);
      const squad = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
        payload: {
          name: "Overridden members",
          entryMemberName: "greeter",
          overrides: { voice: NON_ELIGIBLE_VOICE },
          members: [
            { assistantId: entry.id, memberName: "greeter", handoffTools: [{ name: "to_second", destinations: [{ kind: "member", toMemberName: "second" }] }] },
            { assistantId: second.id, memberName: "second", assistantOverrides: { model: { provider: "groq", model: "llama-3.3-70b-versatile" } } },
          ],
        },
      });
      expect(squad.statusCode, squad.body).toBe(201);

      await setMode("hipaa");
      try {
        const refused = await inject({
          method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
          payload: { transport: { type: "web" }, squadId: json<any>(squad).id },
        });
        expectNotCompliant(refused, expect.arrayContaining([
          { field: "squad.overrides.voice.provider", kind: "voice", provider: "openai" },
          { field: "assistantOverrides.model.provider", kind: "model", provider: "groq", member: "second" },
        ]) as never);
      } finally {
        await setMode("off");
      }
    });

    it("refuses a Squad Call when any member, not only the entry, carries a non-eligible provider", async () => {
      const entry = json<any>(await createAssistant({ name: "Eligible entry" }));
      const specialist = json<any>(await createAssistant({ name: "Non-eligible specialist", voice: NON_ELIGIBLE_VOICE }));
      expect((await publish(entry.id)).statusCode).toBe(200);
      expect((await publish(specialist.id)).statusCode).toBe(200);
      const squad = await inject({
        method: "POST", url: "/dashboard/v1/squads", headers: { cookie },
        payload: {
          name: "Mixed eligibility",
          entryMemberName: "greeter",
          members: [
            { assistantId: entry.id, memberName: "greeter", handoffTools: [{ name: "to_specialist", destinations: [{ kind: "member", toMemberName: "specialist" }] }] },
            { assistantId: specialist.id, memberName: "specialist" },
          ],
        },
      });
      expect(squad.statusCode, squad.body).toBe(201);

      await setMode("hipaa");
      try {
        expectNotCompliant(await inject({
          method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
          payload: { transport: { type: "web" }, squadId: json<any>(squad).id },
        }), [{ field: "voice.provider", kind: "voice", provider: "openai", member: "specialist" }]);
      } finally {
        await setMode("off");
      }
    });
  });
});
