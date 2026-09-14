import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { Database } from "../../src/common/db/database.js";
import { organizations } from "../../src/common/db/schema.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import { RuntimeToolResolutionService } from "../../src/modules/runtime/runtime-tool-resolution.service.js";
import type {
  EnsureRuntimeAgentDispatchInput, EnsureRuntimeRoomInput, MintRuntimeParticipantInput, RuntimeRoomAdapter,
} from "../../src/modules/runtime/runtime-room-adapter.js";
import type { TransportDispatchInput } from "../../src/modules/calls/call-transport-provider.js";
import { createIntegrationApp, recreateTestDatabase, sessionCookie } from "../helpers/integration-app.js";

/**
 * The execution claim freezes the organization's compliance mode into the admission.
 *
 * The worker decides from it whether the TTS cache may be used at all, and it must never ask the
 * database mid-call. So the mode is read inside the claim transaction: a Call already running
 * keeps what it was claimed under, and the NEXT claim (a recovered execution) reads the new mode.
 */

const PASSWORD = "correct-horse-battery-staple";

function json<T>(response: { body: string }): T { return JSON.parse(response.body) as T; }

class FakeRoomAdapter implements RuntimeRoomAdapter {
  readonly provider = "livekit" as const;
  readonly serverUrl = "wss://runtime.test.invalid";
  private dispatches = 0;
  async ensureRoom(_input: EnsureRuntimeRoomInput): Promise<void> {}
  async ensureAgentDispatch(_input: EnsureRuntimeAgentDispatchInput): Promise<{ dispatchId: string }> {
    this.dispatches += 1;
    return { dispatchId: `AD_compliance_${this.dispatches}` };
  }
  async mintParticipant(_input: MintRuntimeParticipantInput) {
    return { participantToken: "signed-token", expiresAt: new Date("2030-01-01T00:05:00.000Z") };
  }
  async deleteAgentDispatch(): Promise<void> {}
  async deleteRoom(): Promise<void> {}
}

describe.sequential("runtime claim compliance freeze", () => {
  let app: NestFastifyApplication;
  let db: Database;
  let executions: RuntimeExecutionService;
  let provisioning: RuntimeProvisioningService;
  let cookie: string;
  let orgId: string;
  let userId: string;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    db = app.get(Database);
    executions = app.get(RuntimeExecutionService);
    provisioning = new RuntimeProvisioningService(db, new FakeRoomAdapter(), app.get(RuntimeToolResolutionService));
    const signup = await inject({
      method: "POST", url: "/dashboard/v1/auth/signup",
      payload: { email: "compliance-freeze@example.com", password: PASSWORD, organizationName: "Compliance Freeze Org" },
    });
    expect(signup.statusCode).toBe(201);
    cookie = sessionCookie(signup.headers["set-cookie"]);
    orgId = json<any>(signup).organization.id;
    userId = json<any>(signup).user.id;
  }, 180_000);

  afterAll(async () => { await app?.close(); });

  function inject(options: Parameters<NestFastifyApplication["inject"]>[0]) {
    return app.getHttpAdapter().getInstance().inject(options as any);
  }

  async function provisionedCall(label: string) {
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie }, payload: { name: `Compliance ${label}` },
    });
    const assistant = json<any>(created);
    const published = await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistant.id}/publish`,
      headers: { cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    expect(published.statusCode).toBe(200);
    const createdCall = await inject({
      method: "POST", url: "/dashboard/v1/calls", headers: { cookie },
      payload: { transport: { type: "web" }, assistantId: assistant.id },
    });
    expect(createdCall.statusCode).toBe(201);
    const call = json<any>(createdCall);
    const dispatch: TransportDispatchInput = {
      attemptId: `att_${label}`, callId: call.id, orgId,
      providerIdempotencyKey: `acalys-call-${call.id}`,
      runtime: {
        assistantVersionId: call.resolvedAssistantVersionId,
        assistantVersion: call.resolvedAssistantVersion,
        toolVersions: [],
      } as TransportDispatchInput["runtime"],
    };
    return provisioning.provision(dispatch);
  }

  it("freezes the mode at claim time, and a recovered execution reads the new one", async () => {
    const provisioned = await provisionedCall("freeze");
    // A tiny lease, so the execution can be recovered without waiting on wall-clock time.
    const first = await executions.claim(provisioned.id, "w-first", "j-first", { leaseMs: 1 });
    expect(first.admission.complianceMode).toBe("off");

    // Attributed, as every real switch is: the schema refuses an unattributed move away from "off".
    await db.db.update(organizations)
      .set({ complianceMode: "hipaa", complianceModeUpdatedAt: new Date(), complianceModeUpdatedByUserId: userId })
      .where(eq(organizations.id, orgId));
    // The admission already handed to the running execution is a value, not a live view.
    expect(first.admission.complianceMode).toBe("off");

    await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
    const recovered = await executions.claim(provisioned.id, "w-second", "j-second");
    expect(recovered.attempt).toBe(first.attempt + 1);
    expect(recovered.admission.complianceMode).toBe("hipaa");
  });
});
