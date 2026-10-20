import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { credentialAad } from "../../src/modules/credentials/credential.service.js";
import { phoneNumberSecretAad } from "../../src/modules/phone-numbers/phone-number-secret.js";
import { livekitSipBindingSecretAad } from "../../src/modules/telephony/livekit-sip-binding-aad.js";
import { twilioSignatureBase } from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";
import { LiveKitSipAdminFactory } from "../../src/modules/telephony/livekit-sip-admin.factory.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { LiveKitSipInboundTransport } from "../../src/modules/telephony/livekit-sip-inbound.transport.js";
import { InboundRuntimeBridgeService } from "../../src/modules/calls/inbound/inbound-runtime-bridge.service.js";
import { InboundIngressService } from "../../src/modules/calls/inbound/inbound-ingress.service.js";
import { RuntimeExecutionService } from "../../src/modules/runtime/runtime-execution.service.js";
import { RuntimeProvisioningService } from "../../src/modules/runtime/runtime-provisioning.service.js";
import {
  INBOUND_TELEPHONY_TRANSPORT, type InboundTelephonyTransport,
} from "../../src/modules/calls/inbound/inbound-telephony-transport.js";
import { LiveKitProjectResolver } from "../../src/modules/runtime/livekit-project-resolver.service.js";
import type { LiveKitSipAdminPort } from "../../src/modules/telephony/livekit-sip-admin.port.js";
import type {
  LiveKitSipDesiredSpec, LiveKitSipObservation,
} from "../../src/modules/telephony/livekit-sip-spec.js";
import { ownsSipObject } from "../../src/modules/telephony/livekit-sip-spec.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";
import { CallTransferService } from "../../src/modules/telephony/transfer/call-transfer.service.js";
import { TelephonyMaintenanceConsumer } from "../../src/modules/telephony/telephony-maintenance.consumer.js";
import { SipRoomHandedOffError } from "../../src/modules/calls/inbound/sip-room-refusal.js";
import { MessagingService } from "../../src/modules/messaging/messaging.service.js";
import { TwilioSmsProviderAdapter } from "../../src/modules/messaging/providers/twilio/twilio-sms-provider.adapter.js";
import type { LiveKitOutboundDialPort } from "../../src/modules/telephony/outbound/outbound-dial.port.js";

/**
 * Carrying an admitted call into a LiveKit room.
 *
 * Everything here is about ONE value: the opaque room token. It is chosen and committed before
 * the carrier is answered, it travels as the SIP destination username, and LiveKit's callee
 * dispatch rule names the room after it verbatim -- so it is the only thing making the room the
 * caller lands in the same room the runtime worker will look for.
 *
 * The failures worth testing are the silent ones. A second token minted on a carrier retry
 * would put the caller in one room and the worker in another, with no error on either side. A
 * token derived from the caller's number would put a person's identity in LiveKit's logs. A
 * project change between two deliveries would move a ringing call to a server its trunk was
 * never created on.
 */

const ACCOUNT_SID = "AC00000000000000000000000000000001";
const AUTH_TOKEN = "12345678901234567890123456789012";
const BASE_URL = "https://carrier.acalys.test";
const SIP_PASSWORD_PATTERN = /password="([^"]+)"/;

/** The same fake project the provisioning suite drives, reduced to what this one needs. */
let remoteIdSequence = 0;

class FakeLiveKitProject {
  readonly trunks = new Map<string, { id: string; metadata: string; spec: LiveKitSipDesiredSpec }>();
  readonly rules = new Map<string, { id: string; metadata: string; spec: LiveKitSipDesiredSpec; trunkIds: string[] }>();
  // Globally unique, like LiveKit's own ids. Per-project counters would hand two projects the
  // same trunk id and make a cross-project assertion pass or fail for the wrong reason.
  private next(): number {
    remoteIdSequence += 1;
    return remoteIdSequence;
  }

  observe(bindingId: string): LiveKitSipObservation {
    const trunk = [...this.trunks.values()].find((entry) => ownsSipObject(entry.metadata, bindingId));
    const rule = [...this.rules.values()].find((entry) => ownsSipObject(entry.metadata, bindingId));
    return {
      trunk: trunk
        ? {
            id: trunk.id, name: trunk.spec.trunk.name, metadata: trunk.metadata,
            numbers: [...trunk.spec.trunk.numbers],
            allowedAddresses: [...trunk.spec.trunk.allowedAddresses],
            authUsername: trunk.spec.trunk.authUsername,
          }
        : null,
      dispatchRule: rule
        ? {
            id: rule.id, name: rule.spec.dispatchRule.name, metadata: rule.metadata,
            type: rule.spec.dispatchRule.type,
            roomPrefix: rule.spec.dispatchRule.roomPrefix,
            randomize: rule.spec.dispatchRule.randomize,
            trunkIds: [...rule.trunkIds],
            hidePhoneNumber: rule.spec.dispatchRule.hidePhoneNumber,
            agentName: rule.spec.dispatchRule.agentName,
            agentDeployment: rule.spec.dispatchRule.agentDeployment,
            agentMetadata: rule.spec.dispatchRule.agentMetadata,
          }
        : null,
    };
  }

  /** Every secret the provider has actually accepted, in order. */
  readonly appliedSecrets: string[] = [];
  /** Apply the next update remotely and then lose the response, as a network fault would. */
  loseNextUpdateResponse = false;

  port(): LiveKitSipAdminPort {
    return {
      observe: async (bindingId) => this.observe(bindingId),
      createInboundTrunk: async (spec, password) => {
        const id = `ST_${this.next()}`;
        this.trunks.set(id, { id, metadata: spec.trunk.metadata, spec });
        this.appliedSecrets.push(password);
        return { trunkId: id };
      },
      updateInboundTrunk: async (_trunkId, _spec, password) => {
        // Recorded BEFORE the fault, because the provider really did accept it. That is what
        // makes "the response was lost" different from "the write did not happen".
        this.appliedSecrets.push(password);
        if (this.loseNextUpdateResponse) {
          this.loseNextUpdateResponse = false;
          throw new Error("connection reset before the response arrived");
        }
      },
      deleteInboundTrunk: async (id) => { this.trunks.delete(id); },
      createDispatchRule: async (spec, trunkId) => {
        const id = `SDR_${this.next()}`;
        this.rules.set(id, { id, metadata: spec.dispatchRule.metadata, spec, trunkIds: [trunkId] });
        return { dispatchRuleId: id };
      },
      deleteDispatchRule: async (id) => { this.rules.delete(id); },
    };
  }
}

describe.sequential("livekit sip inbound transport", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let encryption: EncryptionService;
  let bindings: LiveKitSipBindingService;
  let orgId: string;
  let assistantId: string;
  let phoneNumberId: string;
  let previousBase: string | undefined;

  const projects = new Map<string, FakeLiveKitProject>();
  const projectFor = (url: string): FakeLiveKitProject => {
    const existing = projects.get(url);
    if (existing) return existing;
    const created = new FakeLiveKitProject();
    projects.set(url, created);
    return created;
  };

  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

  /** One carrier registration, so a second tenant can be driven through the same paths. */
  type Registration = { orgId: string; phoneNumberId: string; number: string; authToken: string };
  let primary: Registration;
  let neighbour: Registration;

  const routePath = () => `/carrier/twilio/voice/${phoneNumberId}`;

  const signFor = (path: string, params: Record<string, string>, token: string) =>
    createHmac("sha1", token)
      .update(Buffer.from(twilioSignatureBase(`${BASE_URL}${path}`, params), "utf8"))
      .digest("base64");

  const sign = (params: Record<string, string>) => signFor(routePath(), params, AUTH_TOKEN);

  const callOn = async (registration: Registration, callSid: string, from = "+14155559999") => {
    const path = `/carrier/twilio/voice/${registration.phoneNumberId}`;
    const params = {
      CallSid: callSid, To: registration.number, From: from, AccountSid: ACCOUNT_SID,
    };
    return inject({
      method: "POST",
      url: path,
      headers: {
        "x-twilio-signature": signFor(path, params, registration.authToken),
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams(params).toString(),
    });
  };

  const call = async (callSid: string, from = "+14155559999") => callOn(primary, callSid, from);

  /** Twilio's status callback for one call, held to the same signature standard. */
  const status = async (callSid: string, callStatus: string, duration = "12") => {
    const path = `/carrier/twilio/status/${phoneNumberId}`;
    // `To` is required: the endpoint resolves which registration's credential verifies the
    // signature from the path, and reads the event from the body, and an event with no dialled
    // number is not one it will act on.
    const params = {
      CallSid: callSid, CallStatus: callStatus, CallDuration: duration,
      AccountSid: ACCOUNT_SID, To: "+14155551000",
    };
    const signature = createHmac("sha1", AUTH_TOKEN)
      .update(Buffer.from(twilioSignatureBase(`${BASE_URL}${path}`, params), "utf8"))
      .digest("base64");
    return inject({
      method: "POST",
      url: path,
      headers: {
        "x-twilio-signature": signature,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams(params).toString(),
    });
  };

  const admissionOf = async (callSid: string) => {
    const [row] = await sql<Array<Record<string, any>>>`
      SELECT * FROM inbound_call_admissions WHERE provider_call_id = ${callSid}
    `;
    return row!;
  };

  /** The SIP destination out of the answering TwiML, which is the room token plus the host. */
  const sipTargetOf = (body: string): string => {
    const match = /<Sip[^>]*>([^<]+)<\/Sip>/.exec(body);
    expect(match, body).toBeTruthy();
    return match![1]!.replace(/&amp;/g, "&");
  };
  const roomTokenOf = (body: string): string => sipTargetOf(body).replace(/^sip:/, "").split("@")[0]!;

  const storeOrganizationProject = async (url: string): Promise<string> =>
    storeOrganizationProjectFor(orgId, url);

  const storeOrganizationProjectFor = async (owner: string, url: string): Promise<string> => {
    // Moving an organization to a different project demotes the previous default, exactly as
    // the credential API does. Without it a second call violates the one-default index and the
    // test fails for a reason that has nothing to do with what it is asserting.
    await sql`
      UPDATE organization_credentials SET is_default = false
       WHERE org_id = ${owner} AND provider_key = 'livekit' AND is_default = true
    `;
    const id = `cred_lk${Math.random().toString(36).slice(2, 10)}`;
    const sealed = encryption.encrypt("project-signing-secret", credentialAad(owner, id));
    await sql`
      INSERT INTO organization_credentials (
        id, org_id, family, provider_key, kind, name, normalized_name, is_default,
        provider_config, client_secret_ciphertext, client_secret_iv, client_secret_tag,
        key_version, secret_version, verification_status
      ) VALUES (
        ${id}, ${owner}, 'provider', 'livekit', 'api_key',
        ${`LiveKit ${id}`}, ${`livekit ${id}`}, true,
        ${sql.json({ url, apiKey: "APIorgkey" })},
        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion},
        1, 'unverified'
      )
    `;
    return id;
  };

  const provisionBinding = async (): Promise<string> => {
    const ensured = await bindings.ensureForOrganization(orgId);
    const applied = await bindings.apply(ensured.bindingId);
    expect(applied.kind).toBe("ready");
    return ensured.bindingId;
  };

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = BASE_URL;

    await recreateTestDatabase();
    app = await createIntegrationApp();
    encryption = app.get(EncryptionService);
    bindings = app.get(LiveKitSipBindingService);
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });

    // Only the transport-level client is faked; the project resolution in front of it is the
    // real one, so a revoked or unserved project still fails here rather than being bypassed.
    const resolver = app.get(LiveKitProjectResolver);
    const adminFactory = app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>;
    adminFactory.forBinding = async (binding: {
      orgId: string | null;
      projectSource: "platform" | "organization";
      projectCredentialId: string | null;
      projectServerUrl: string;
    }) => {
      await resolver.forFrozenProject(binding.orgId ?? "", {
        serverUrl: binding.projectServerUrl,
        source: binding.projectSource,
        credentialId: binding.projectCredentialId,
      });
      return projectFor(binding.projectServerUrl).port();
    };

    /**
     * Install the REAL transport on the container.
     *
     * Not through `INBOUND_TELEPHONY_TRANSPORT=livekit-sip`: the environment is parsed once per
     * process and the parse happens at import time, long before a `beforeAll` could set it.
     * Which arm the factory picks is covered separately and purely by
     * `selectInboundTelephonyTransport`; what this suite exists to exercise is the
     * implementation behind it, so that is what is wired in.
     */
    const sip = app.get(LiveKitSipInboundTransport);
    const container = app.get<Record<string, unknown>>(INBOUND_TELEPHONY_TRANSPORT);
    container.kind = sip.kind;
    container.isInstalled = () => sip.isInstalled();
    container.bindingForNewCall = (input: Parameters<InboundTelephonyTransport["bindingForNewCall"]>[0]) =>
      sip.bindingForNewCall(input);
    container.lockForAdmissionTx = (
      tx: Parameters<InboundTelephonyTransport["lockForAdmissionTx"]>[0],
      bindingId: string,
    ) => sip.lockForAdmissionTx(tx, bindingId);
    container.freezeTx = (
      tx: Parameters<InboundTelephonyTransport["freezeTx"]>[0],
      input: Parameters<InboundTelephonyTransport["freezeTx"]>[1],
    ) => sip.freezeTx(tx, input);
    container.buildAnswer = (target: Parameters<InboundTelephonyTransport["buildAnswer"]>[0]) =>
      sip.buildAnswer(target);

    const owner = await signup(app, "sip-transport@example.com", "SIP Transport Org");
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie },
      payload: { name: "SIP Answerer" },
    });
    assistantId = json<any>(created).id;
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${assistantId}/publish`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    const [owned] = await sql<{ org_id: string }[]>`SELECT org_id FROM assistants WHERE id = ${assistantId}`;
    orgId = owned!.org_id;

    phoneNumberId = `pn_sipx${Date.now()}`;
    const sealed = encryption.encrypt(
      JSON.stringify({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN }),
      phoneNumberSecretAad(orgId, phoneNumberId),
    );
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                 inbound_assistant_id, provider_secret_ciphertext,
                                 provider_secret_iv, provider_secret_tag, provider_secret_key_version)
      VALUES (${phoneNumberId}, ${orgId}, 'twilio', '+14155551000', 'SIP line', 'requires_setup',
              ${assistantId}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    primary = { orgId, phoneNumberId, number: "+14155551000", authToken: AUTH_TOKEN };

    /**
     * A SECOND organization, on the SAME LiveKit project.
     *
     * This is the tenancy shape the accepted architecture actually produces: two tenants of the
     * platform-managed project share its SIP ingress, and every other boundary between them has
     * to hold anyway. A suite with one tenant could not observe any of that.
     */
    neighbour = await registerTenant("sip-neighbour@example.com", "SIP Neighbour Org", "+14155552000", "22345678901234567890123456789012");
  });

  /** A whole second tenant: organization, published Assistant, and a routed Twilio number. */
  const registerTenant = async (
    email: string,
    organizationName: string,
    number: string,
    authToken: string,
  ): Promise<Registration> => {
    const owner = await signup(app, email, organizationName);
    const created = await inject({
      method: "POST", url: "/dashboard/v1/assistants", headers: { cookie: owner.cookie },
      payload: { name: `${organizationName} Answerer` },
    });
    const tenantAssistantId = json<any>(created).id;
    await inject({
      method: "POST", url: `/dashboard/v1/assistants/${tenantAssistantId}/publish`,
      headers: { cookie: owner.cookie, "if-match": created.headers.etag as string }, payload: {},
    });
    const [owned] = await sql<{ org_id: string }[]>`
      SELECT org_id FROM assistants WHERE id = ${tenantAssistantId}
    `;
    const tenantOrgId = owned!.org_id;
    const id = `pn_sipn${Math.random().toString(36).slice(2, 10)}`;
    const sealed = encryption.encrypt(
      JSON.stringify({ accountSid: ACCOUNT_SID, authToken }),
      phoneNumberSecretAad(tenantOrgId, id),
    );
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                 inbound_assistant_id, provider_secret_ciphertext,
                                 provider_secret_iv, provider_secret_tag, provider_secret_key_version)
      VALUES (${id}, ${tenantOrgId}, 'twilio', ${number}, 'Neighbour line', 'requires_setup',
              ${tenantAssistantId}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    return { orgId: tenantOrgId, phoneNumberId: id, number, authToken };
  };

  afterAll(async () => {
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  describe("before a binding exists", () => {
    it("defers the call rather than answering one it cannot carry", async () => {
      const response = await call(`CA_nobinding${Date.now()}`);
      // 503, not a refusal. A refusal would tell the customer their configuration is wrong
      // when in fact our media path is not ready, and Twilio's own retry policy is what gives
      // the call another chance once it is.
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain("<Dial>");
    });

    it("writes nothing at all", async () => {
      // Readiness is asked before admission, so a deployment that cannot carry the call leaves
      // no admission row, no Call, and no runtime session behind.
      const [admissions] = await sql<Array<{ n: string }>>`
        SELECT count(*)::text AS n FROM inbound_call_admissions
      `;
      const [calls] = await sql<Array<{ n: string }>>`SELECT count(*)::text AS n FROM calls`;
      expect(admissions!.n).toBe("0");
      expect(calls!.n).toBe("0");
    });
  });

  describe("answering with a room Acalys chose", () => {
    it("dials a SIP URI whose user part is an opaque room token", async () => {
      await provisionBinding();
      const response = await call("CA_first");
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("<Dial>");

      const token = roomTokenOf(response.body);
      // A UUID and nothing else. This value becomes the LiveKit room name verbatim, and room
      // names reach LiveKit's logs and traces.
      expect(token).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(sipTargetOf(response.body)).toBe(`sip:${token}@platform.sip.livekit.cloud;transport=tcp`);
    });

    it("carries no caller, customer or Assistant identity in the room name", async () => {
      const [row] = await sql<Array<{ provider_room_name: string }>>`
        SELECT provider_room_name FROM runtime_sessions LIMIT 1
      `;
      const room = row!.provider_room_name;
      for (const identity of ["4155559999", "4155551000", phoneNumberId, assistantId, orgId, "SIP Answerer"]) {
        expect(room, identity).not.toContain(identity);
      }
    });

    it("commits the room and the binding before the answer is produced", async () => {
      const [session] = await sql<Array<Record<string, any>>>`
        SELECT rs.*, c.id AS call_id_check
          FROM runtime_sessions rs JOIN calls c ON c.id = rs.call_id
      `;
      expect(session!.provider).toBe("livekit");
      expect(session!.sip_binding_id).toBeTruthy();
      expect(session!.provider_server_url).toBe("wss://platform.livekit.cloud");
      expect(session!.provider_project_source).toBe("platform");
      expect(session!.state).toBe("provisioning");

      // And the admission moved with it, in the same transaction.
      const [admission] = await sql<Array<{ state: string }>>`
        SELECT state FROM inbound_call_admissions WHERE provider_call_id = 'CA_first'
      `;
      expect(admission!.state).toBe("answer_requested");
    });

    it("authenticates to the trunk with the binding's own credential", async () => {
      const response = await call("CA_first");
      const [binding] = await sql<Array<{ sip_username: string }>>`
        SELECT sip_username FROM livekit_sip_bindings WHERE retired_at IS NULL
      `;
      expect(response.body).toContain(`username="${binding!.sip_username}"`);
      expect(SIP_PASSWORD_PATTERN.test(response.body)).toBe(true);
    });
  });

  describe("a carrier that delivers the same call twice", () => {
    it("answers with the SAME room token, never a new one", async () => {
      const first = await call("CA_retry");
      const second = await call("CA_retry");
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      // Two tokens for one ringing phone would put the caller in one room and the runtime
      // worker in another, and neither side would report an error.
      expect(roomTokenOf(second.body)).toBe(roomTokenOf(first.body));

      const [sessions] = await sql<Array<{ n: string }>>`
        SELECT count(*)::text AS n FROM runtime_sessions rs
          JOIN calls c ON c.id = rs.call_id
         WHERE c.id IN (SELECT call_id FROM inbound_call_admissions WHERE provider_call_id = 'CA_retry')
      `;
      expect(sessions!.n).toBe("1");
    });

    it("gives a different caller a different room", async () => {
      const other = await call("CA_second", "+14155558888");
      expect(roomTokenOf(other.body)).not.toBe(roomTokenOf((await call("CA_retry")).body));
    });
  });

  describe("a project change while a call is in flight", () => {
    it("keeps an already-admitted call on the binding it froze", async () => {
      const first = await call("CA_moving");
      const originalToken = roomTokenOf(first.body);
      const originalTarget = sipTargetOf(first.body);
      const [before] = await sql<Array<{ sip_binding_id: string }>>`
        SELECT rs.sip_binding_id FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_moving'
      `;

      // The organization moves to its own LiveKit project, and it is provisioned.
      await storeOrganizationProject("wss://acme.livekit.cloud");
      const movedBindingId = await provisionBinding();
      expect(movedBindingId).not.toBe(before!.sip_binding_id);

      const retry = await call("CA_moving");
      // Same room, same binding, same host. A ringing call cannot be moved to a server its
      // trunk was never created on -- the visible symptom would be a caller who connects to
      // nothing, not an error.
      expect(roomTokenOf(retry.body)).toBe(originalToken);
      expect(sipTargetOf(retry.body)).toBe(originalTarget);

      // A NEW call does use the new project.
      const fresh = await call("CA_afterMove");
      expect(sipTargetOf(fresh.body)).toContain("@acme.sip.livekit.cloud");
      const [after] = await sql<Array<{ sip_binding_id: string }>>`
        SELECT rs.sip_binding_id FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_afterMove'
      `;
      expect(after!.sip_binding_id).toBe(movedBindingId);
    });
  });

  describe("a binding that stops being usable", () => {
    it("defers rather than answering into a trunk that is not ready", async () => {
      // Scoped to THIS organization's own binding. Degrading every binding in the deployment
      // would take down the other tenants' trunks too -- which, on a shared project, is exactly
      // the blast radius the architecture is supposed to bound.
      const current = await bindings.eligibleBindingForNewCall(orgId);
      expect(current).not.toBeNull();
      await sql`
        UPDATE livekit_sip_bindings
           SET status = 'degraded', observed_revision = NULL
         WHERE id = ${current!.id}
      `;
      try {
        const response = await call(`CA_degraded${Date.now()}`);
        expect(response.statusCode).toBe(503);
        expect(response.body).not.toContain("<Sip");
      } finally {
        expect((await bindings.apply(current!.id)).kind).toBe("ready");
      }
    });
  });

  describe("two tenants sharing one LiveKit project", () => {
    /**
     * The accepted architecture, stated honestly and then held to.
     *
     * LiveKit selects an inbound trunk BEFORE authenticating it, and refuses two wildcard
     * trunks in one project whether or not their credentials differ -- reproduced against
     * `livekit/protocol` and recorded in the phase ledger. So the SIP ingress is shared per
     * project, and the LiveKit project is the SIP infrastructure isolation boundary.
     *
     * What must not follow from that is any OTHER boundary weakening. These are the ones that
     * now carry the weight, and every one of them is asserted between two real tenants whose
     * calls genuinely travel the same trunk.
     */
    /**
     * Two tenants this block owns, both on the deployment's project.
     *
     * Deliberately not `primary`: a later test moves that organization to its own LiveKit
     * project, and a shared-project assertion that depended on it would pass or fail according
     * to the order the file happens to run in.
     */
    let tenantA: Registration;
    let tenantB: Registration;

    beforeAll(async () => {
      tenantA = neighbour;
      tenantB = await registerTenant(
        "sip-share-b@example.com", "Shared Project Org B", "+14155554000",
        "42345678901234567890123456789012",
      );
    });

    it("shares one project SIP binding between two organizations", async () => {
      const mine = await bindings.eligibleBindingForNewCall(tenantA.orgId);
      const theirs = await bindings.eligibleBindingForNewCall(tenantB.orgId);
      // Stated as a fact of the architecture rather than discovered: one project, one trunk,
      // one credential. A test asserting the opposite would be asserting something LiveKit
      // refuses to build.
      expect(mine!.id).toBe(theirs!.id);
      expect(mine!.remoteInboundTrunkId).toBe(theirs!.remoteInboundTrunkId);
    });

    it("never lets them share Call or room identity", async () => {
      const mine = await callOn(tenantA, "CA_share_a");
      const theirs = await callOn(tenantB, "CA_share_b");
      expect(mine.statusCode).toBe(200);
      expect(theirs.statusCode).toBe(200);
      expect(roomTokenOf(theirs.body)).not.toBe(roomTokenOf(mine.body));

      const [rows] = [await sql<Array<Record<string, any>>>`
        SELECT a.provider_call_id, c.org_id, rs.provider_room_name
          FROM inbound_call_admissions a
          JOIN calls c ON c.id = a.call_id
          JOIN runtime_sessions rs ON rs.call_id = c.id
         WHERE a.provider_call_id IN ('CA_share_a', 'CA_share_b')
      `];
      expect(rows.length).toBe(2);
      // Different organizations, different Calls, different rooms -- on one trunk.
      expect(new Set(rows.map((r) => r.org_id)).size).toBe(2);
      expect(new Set(rows.map((r) => r.provider_room_name)).size).toBe(2);
    });

    it("exposes no room token on any tenant-visible surface", async () => {
      /**
       * How one tenant would learn another's room if it were possible at all.
       *
       * The room token is the only thing standing between a shared trunk and a stranger in a
       * live call, so the assertion is that NOTHING readable by a customer carries it -- not
       * their own, which means not anyone's.
       */
      const [row] = await sql<Array<{ provider_room_name: string }>>`
        SELECT rs.provider_room_name FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_share_b'
      `;
      const token = row!.provider_room_name;
      const owner = await signup(app, "sip-reader@example.com", "Reader Org");
      for (const url of [
        "/dashboard/v1/calls?limit=50",
        `/dashboard/v1/phone-numbers?limit=50`,
      ]) {
        const response = await inject({ method: "GET", url, headers: { cookie: owner.cookie } });
        expect(response.body, url).not.toContain(token);
      }
      // And not on the owning tenant's own surfaces either: no API returns a room name at all.
      const mineList = await inject({
        method: "GET", url: "/dashboard/v1/calls?limit=50", headers: { cookie: owner.cookie },
      });
      expect(mineList.body).not.toContain(token);
    });

    it("gives every carrier CallSid its own room, and reuses it on a retry", async () => {
      const first = await callOn(tenantA, "CA_share_unique");
      const retry = await callOn(tenantA, "CA_share_unique");
      const other = await callOn(tenantA, "CA_share_unique2");
      expect(roomTokenOf(retry.body)).toBe(roomTokenOf(first.body));
      expect(roomTokenOf(other.body)).not.toBe(roomTokenOf(first.body));
    });

    it("never puts two concurrent calls to one number in one room", async () => {
      /**
       * The failure the per-number-trunk alternative would have caused.
       *
       * A `callee` rule on an E.164 To-user names every call to that number the same room, so
       * two concurrent callers meet each other and one Assistant. Delivered CONCURRENTLY here
       * rather than in sequence, because that is the shape that would collide.
       */
      const [a, b, c] = await Promise.all([
        callOn(tenantA, "CA_conc_1", "+14155551111"),
        callOn(tenantA, "CA_conc_2", "+14155552222"),
        callOn(tenantA, "CA_conc_3", "+14155553333"),
      ]);
      const tokens = [roomTokenOf(a.body), roomTokenOf(b.body), roomTokenOf(c.body)];
      expect(new Set(tokens).size).toBe(3);
    });

    it("gives a private-project tenant a different trunk credential entirely", async () => {
      const isolated = await registerTenant(
        "sip-private@example.com", "Private Project Org", "+14155553000", "32345678901234567890123456789012",
      );
      await storeOrganizationProjectFor(isolated.orgId, "wss://p2.livekit.cloud");
      const ensured = await bindings.ensureForOrganization(isolated.orgId);
      expect((await bindings.apply(ensured.bindingId)).kind).toBe("ready");

      const shared = await bindings.eligibleBindingForNewCall(tenantA.orgId);
      const private_ = await bindings.eligibleBindingForNewCall(isolated.orgId);
      // The boundary a customer buys by bringing their own project: their own trunk, their own
      // credential, their own dispatch rule, their own revocation.
      expect(private_!.id).not.toBe(shared!.id);
      expect(private_!.sipUsername).not.toBe(shared!.sipUsername);
      expect(private_!.sipPassword).not.toBe(shared!.sipPassword);
      expect(private_!.remoteInboundTrunkId).not.toBe(shared!.remoteInboundTrunkId);
      expect(private_!.projectServerUrl).toBe("wss://p2.livekit.cloud");

      const answered = await callOn(isolated, "CA_private_1");
      expect(sipTargetOf(answered.body)).toContain("@p2.sip.livekit.cloud");
      expect(answered.body).toContain(`username="${private_!.sipUsername}"`);
    });

    it("cannot carry a call in one project through another project's binding", async () => {
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT rs.sip_binding_id, b.project_server_url
          FROM runtime_sessions rs
          JOIN livekit_sip_bindings b ON b.id = rs.sip_binding_id
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_private_1'
      `;
      // The frozen binding is the one for the organization's OWN project, and it is what a
      // replay resolves -- never whichever binding the deployment happens to have handy.
      expect(row!.project_server_url).toBe("wss://p2.livekit.cloud");
      const platform = await bindings.eligibleBindingForNewCall(tenantA.orgId);
      expect(row!.sip_binding_id).not.toBe(platform!.id);
    });

  });

  describe("a crash between admitting and answering", () => {
    /**
     * The window this whole freeze-at-admission change exists to close.
     *
     * Readiness passed on P1, the Call committed as `admitted`, and the process died before the
     * answer was produced. The organization then moved to P2. When the carrier retried, nothing
     * had recorded WHICH project the call was admitted against -- so the retry resolved the
     * organization's current one, and a call admitted under P1's configuration was carried
     * through P2. The Call's frozen runtime resolution still named P1's accounts while its
     * media ran in P2, and both halves looked healthy.
     *
     * Reproduced literally: `handle()` is called and `prepareAnswer()` deliberately is not.
     */
    let crashed: Registration;
    let p1BindingId: string;

    const admitWithoutAnswering = async (callSid: string) => {
      const eligible = await app.get(LiveKitSipInboundTransport)
        .bindingForNewCall({ phoneNumberId: crashed.phoneNumberId });
      expect(eligible).not.toBeNull();
      const outcome = await app.get(InboundIngressService).handle({
        provider: "twilio",
        providerCallId: callSid,
        dialled: crashed.number,
        caller: "+14155559999",
        credential: { source: "legacy_phone_number" },
        sipBindingId: eligible!.bindingId,
      });
      expect(outcome.kind).toBe("answer");
      // No `prepareAnswer`. This is the crash: admitted, and no room, no session, no TwiML.
      const [row] = await sql<Array<{ state: string; sip_binding_id: string }>>`
        SELECT state, sip_binding_id FROM inbound_call_admissions WHERE provider_call_id = ${callSid}
      `;
      expect(row!.state).toBe("admitted");
      return row!.sip_binding_id;
    };

    beforeAll(async () => {
      crashed = await registerTenant(
        "sip-crashwindow@example.com", "Crash Window Org", "+14155555000",
        "52345678901234567890123456789012",
      );
      await storeOrganizationProjectFor(crashed.orgId, "wss://p1.livekit.cloud");
      const ensured = await bindings.ensureForOrganization(crashed.orgId);
      expect((await bindings.apply(ensured.bindingId)).kind).toBe("ready");
      p1BindingId = ensured.bindingId;
    });

    /** Point the organization at a project, provisioning it if this is the first time. */
    const moveTo = async (url: string): Promise<string> => {
      await storeOrganizationProjectFor(crashed.orgId, url);
      const ensured = await bindings.ensureForOrganization(crashed.orgId);
      expect((await bindings.apply(ensured.bindingId)).kind).toBe("ready");
      return ensured.bindingId;
    };

    it("carries the admitted call on its ORIGINAL project after the organization moves", async () => {
      const frozen = await admitWithoutAnswering("CA_crash_moved");
      expect(frozen).toBe(p1BindingId);

      // The organization moves to a different project, and that project is made ready.
      const moved = { bindingId: await moveTo("wss://crashed.livekit.cloud") };
      expect(moved.bindingId).not.toBe(p1BindingId);
      // The mutation this test kills: resolving the organization's CURRENT project here would
      // return the new binding, and the assertions below would all pass against the wrong one.
      expect((await bindings.eligibleBindingForNewCall(crashed.orgId))!.id).toBe(moved.bindingId);

      const retry = await callOn(crashed, "CA_crash_moved");
      expect(retry.statusCode).toBe(200);
      const p1 = await bindings.usableForFrozenCall(p1BindingId);
      expect(sipTargetOf(retry.body)).toContain(`@${p1!.sipEndpointHost}`);
      expect(retry.body).toContain(`username="${p1!.sipUsername}"`);

      const [session] = await sql<Array<{ sip_binding_id: string }>>`
        SELECT rs.sip_binding_id FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_crash_moved'
      `;
      expect(session!.sip_binding_id).toBe(p1BindingId);
    });

    it("is not blocked because the organization's NEW project is unready", async () => {
      /**
       * A retry must be judged on what it froze, not on current configuration.
       *
       * The controller consults current-project readiness only for a call that has not been
       * admitted yet. Asking it for a retry would strand a call that was admitted perfectly
       * well against a project the organization has since left.
       */
      // Admitted while the organization is on the project the previous test moved it to.
      const frozen = await admitWithoutAnswering("CA_crash_unready");
      const frozenBinding = await bindings.usableForFrozenCall(frozen);
      expect(frozenBinding).not.toBeNull();

      // It then moves BACK, and that project is broken before the carrier retries.
      const current = await moveTo("wss://p1.livekit.cloud");
      expect(current).not.toBe(frozen);
      await sql`
        UPDATE livekit_sip_bindings SET status = 'degraded', observed_revision = NULL
         WHERE id = ${current}
      `;
      try {
        expect(await bindings.eligibleBindingForNewCall(crashed.orgId)).toBeNull();
        const retry = await callOn(crashed, "CA_crash_unready");
        // The call was admitted perfectly well against a project that is still healthy.
        expect(retry.statusCode).toBe(200);
        expect(sipTargetOf(retry.body)).toContain(`@${frozenBinding!.sipEndpointHost}`);
      } finally {
        expect((await bindings.apply(current)).kind).toBe("ready");
      }
    });

    it("refuses, rather than falling back, when the FROZEN project is the broken one", async () => {
      /**
       * The other half of the same rule.
       *
       * The organization has a perfectly healthy current project, and the binding this call
       * actually froze is broken. Answering through the healthy one would move a ringing call
       * to a trunk it never dialled; answering through the broken one would connect a caller to
       * nothing. Neither is acceptable, so it defers.
       */
      const frozen = await admitWithoutAnswering("CA_crash_broken");

      // The organization moves to a healthy project, and the FROZEN one then breaks.
      const healthyId = await moveTo("wss://crashed.livekit.cloud");
      expect(healthyId).not.toBe(frozen);
      await sql`
        UPDATE livekit_sip_bindings SET status = 'degraded', observed_revision = NULL
         WHERE id = ${frozen}
      `;
      try {
        const healthy = await bindings.eligibleBindingForNewCall(crashed.orgId);
        expect(healthy).not.toBeNull();
        expect(healthy!.id).toBe(healthyId);

        const retry = await callOn(crashed, "CA_crash_broken");
        expect(retry.statusCode).toBe(503);
        expect(retry.body).not.toContain("<Sip");
        expect(retry.body).not.toContain(healthy!.sipUsername);
        // And the frozen identity is preserved rather than rewritten to the healthy one.
        const [row] = await sql<Array<{ state: string; sip_binding_id: string }>>`
          SELECT state, sip_binding_id FROM inbound_call_admissions
           WHERE provider_call_id = 'CA_crash_broken'
        `;
        expect(row!.sip_binding_id).toBe(frozen);
        expect(row!.state).toBe("admitted");
      } finally {
        expect((await bindings.apply(frozen)).kind).toBe("ready");
      }
    });

    it("refuses to re-point an admission's frozen binding at the database", async () => {
      const [row] = await sql<Array<{ id: string }>>`
        SELECT id FROM inbound_call_admissions WHERE provider_call_id = 'CA_crash_moved'
      `;
      const other = await bindings.eligibleBindingForNewCall(crashed.orgId);
      // The service never attempts this; the trigger is what makes that a guarantee rather than
      // a convention some later writer could route around.
      await expect(sql`
        UPDATE inbound_call_admissions SET sip_binding_id = ${other!.id} WHERE id = ${row!.id}
      `).rejects.toThrow(/SIP binding is immutable/i);
    });
  });

  describe("rotating the project SIP credential", () => {
    /**
     * A rotated secret has TWO truths, and only one of them used to be recorded.
     *
     * `secret_generation` says what Acalys wants LiveKit to hold. LiveKit does not return an
     * inbound trunk's password, so no readback can establish what it actually holds -- which
     * meant a binding became answerable with the new secret the instant the local ciphertext
     * changed, while the trunk still expected the old one. Every answering document emitted in
     * that window carried a credential the provider would reject, and the caller would simply
     * never connect.
     *
     * Driven on a project this block owns outright, because rotation is fenced on there being
     * no unsettled call anywhere on the binding.
     */
    let rotating: Registration;
    let bindingId: string;
    let project: FakeLiveKitProject;

    const bindingRow = async () => {
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT * FROM livekit_sip_bindings WHERE id = ${bindingId}
      `;
      return row!;
    };

    /** Terminalise every unsettled admission on this binding, as a real drain would. */
    const drain = async () => {
      // Two updates, because the transition graph permits different terminals from each state
      // -- which is the graph doing its job: an admission that was asked to answer cannot end
      // as though the caller left before it was.
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'caller_abandoned', failure_code = 'drained_for_rotation'
         WHERE sip_binding_id = ${bindingId} AND state = 'admitted'
      `;
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'answer_failed', failure_code = 'drained_for_rotation'
         WHERE sip_binding_id = ${bindingId} AND state = 'answer_requested'
      `;
    };

    beforeAll(async () => {
      rotating = await registerTenant(
        "sip-rotate@example.com", "Rotation Org", "+14155556000",
        "62345678901234567890123456789012",
      );
      await storeOrganizationProjectFor(rotating.orgId, "wss://rotate.livekit.cloud");
      const ensured = await bindings.ensureForOrganization(rotating.orgId);
      expect((await bindings.apply(ensured.bindingId)).kind).toBe("ready");
      bindingId = ensured.bindingId;
      project = projectFor("wss://rotate.livekit.cloud");
    });

    it("is deferred while any call on the binding is unsettled", async () => {
      const answered = await callOn(rotating, "CA_rot_inflight");
      expect(answered.statusCode).toBe(200);
      // One credential serves the whole trunk, and this call's answering document already
      // carries it. Changing what LiveKit expects now would invalidate a credential the carrier
      // is about to present, and the caller would never connect.
      expect(await bindings.rotateSecret(bindingId)).toEqual({ kind: "deferred", liveCalls: 1 });
      expect((await bindingRow()).secret_generation).toBe(1);
    });

    it("stands the binding down for NEW calls the moment a rotation starts", async () => {
      await drain();
      const started = await bindings.rotateSecret(bindingId);
      expect(started).toEqual({ kind: "rotating", generation: 2 });

      const row = await bindingRow();
      expect(row.secret_generation).toBe(2);
      // The provider has not accepted it yet, and the row says so.
      expect(row.remote_secret_generation).toBe(1);
      expect(row.status).not.toBe("ready");
      expect(await bindings.eligibleBindingForNewCall(rotating.orgId)).toBeNull();
    });

    it("cannot emit a password the provider has not accepted", async () => {
      const pending = await callOn(rotating, "CA_rot_pending");
      // Neither a new call nor a replay may be answered while the two generations disagree.
      expect(pending.statusCode).toBe(503);
      expect(pending.body).not.toContain("<Sip");
      expect(await bindings.usableForFrozenCall(bindingId)).toBeNull();
    });

    it("retries the SAME secret after a lost response, never a fresh one", async () => {
      const before = project.appliedSecrets.length;
      project.loseNextUpdateResponse = true;

      const failed = await bindings.apply(bindingId);
      expect(failed.kind).toBe("failed");
      // The provider accepted it; only the response was lost.
      expect(project.appliedSecrets.length).toBe(before + 1);
      expect((await bindingRow()).remote_secret_generation).toBe(1);

      const converged = await bindings.apply(bindingId);
      expect(converged.kind).toBe("ready");
      const applied = project.appliedSecrets.slice(before);
      expect(applied.length).toBe(2);
      // The decisive assertion. Generating a fresh secret on the retry would leave LiveKit
      // holding one nothing recorded, and the next apply would rotate again forever.
      expect(applied[0]).toBe(applied[1]);
    });

    it("converges to exactly one generation, locally and remotely", async () => {
      const row = await bindingRow();
      expect(row.secret_generation).toBe(2);
      expect(row.remote_secret_generation).toBe(2);
      expect(row.status).toBe("ready");
      expect(row.observed_revision).toBe(row.desired_revision);
    });

    it("gives the next call the new password, and moves no earlier call", async () => {
      const [session] = await sql<Array<{ sip_binding_id: string; provider_room_name: string }>>`
        SELECT rs.sip_binding_id, rs.provider_room_name FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_rot_inflight'
      `;

      const fresh = await callOn(rotating, "CA_rot_after");
      expect(fresh.statusCode).toBe(200);
      const password = SIP_PASSWORD_PATTERN.exec(fresh.body)![1]!;
      expect(password).toBe(project.appliedSecrets[project.appliedSecrets.length - 1]);

      // The call that was in flight before the rotation kept its binding and its room. A
      // rotation changes a credential; it does not move media.
      const [after] = await sql<Array<{ sip_binding_id: string; provider_room_name: string }>>`
        SELECT rs.sip_binding_id, rs.provider_room_name FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_rot_inflight'
      `;
      expect(after!.sip_binding_id).toBe(session!.sip_binding_id);
      expect(after!.provider_room_name).toBe(session!.provider_room_name);
    });

    it("refuses `ready` at the database while the provider is behind", async () => {
      // The service never writes this; the CHECK is what makes "no call receives generation
      // N+1 while LiveKit still expects N" structural rather than remembered.
      await expect(sql`
        UPDATE livekit_sip_bindings
           SET remote_secret_generation = secret_generation - 1
         WHERE id = ${bindingId}
      `).rejects.toThrow(/ready_requires_evidence/i);
    });

    it("refuses a remote generation ahead of the local one", async () => {
      /**
       * That would mean LiveKit holds a secret this deployment cannot produce.
       *
       * The status is stood down in the same statement so the readiness rule cannot be what
       * refuses it -- otherwise this would pass without the ordering constraint existing at all.
       */
      await expect(sql`
        UPDATE livekit_sip_bindings
           SET status = 'degraded', observed_revision = NULL,
               remote_secret_generation = secret_generation + 1
         WHERE id = ${bindingId}
      `).rejects.toThrow(/remote_generation_chk/i);
    });

    /**
     * A second connection, so one transaction can be held open while another is observed.
     *
     * Serialization cannot be proven on a single pooled connection: the two statements would
     * simply run in order and nothing would ever block.
     */
    const holder = () => postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });

    /** Whether a promise is still pending. Deterministic: it is asked after a settled tick. */
    const stillPending = async (work: Promise<unknown>): Promise<boolean> => {
      const marker = Symbol("pending");
      const raced = await Promise.race([
        work.then(() => "settled" as const, () => "settled" as const),
        new Promise<typeof marker>((resolve) => { setTimeout(() => resolve(marker), 750); }),
      ]);
      return raced === marker;
    };

    it("blocks a new admission while a rotation holds the binding, and refuses it after", async () => {
      /**
       * ROTATION FIRST.
       *
       * The interleaving is deterministic: the rotation's exclusive lock is taken and HELD
       * before the admission is attempted, so the admission cannot proceed until it commits.
       * Without the shared lock on the admission side, the admission would read the binding as
       * ready, admit, and be answered with a credential the provider is about to replace.
       */
      await drain();
      const held = holder();
      let released: (() => void) | null = null;
      let acquired: (() => void) | null = null;
      // The lock must be PROVEN held before the admission is attempted. Starting them together
      // and hoping would make this a race, and a race that usually passes proves nothing.
      const lockHeld = new Promise<void>((resolve) => { acquired = resolve; });
      const rotationDone = held.begin(async (tx) => {
        await tx`SELECT * FROM livekit_sip_bindings WHERE id = ${bindingId} FOR UPDATE`;
        acquired!();
        await new Promise<void>((resolve) => { released = resolve; });
        // What a rotation does under that lock: stand the binding down for new calls.
        await tx`
          UPDATE livekit_sip_bindings
             SET status = 'provisioning', observed_revision = NULL,
                 secret_generation = secret_generation + 1
           WHERE id = ${bindingId}
        `;
      });

      try {
        await lockHeld;
        const admitting = callOn(rotating, "CA_lock_rotation_first");
        // Still waiting on the row lock: it has not been allowed to read the binding at all.
        expect(await stillPending(admitting)).toBe(true);

        released!();
        await rotationDone;

        const response = await admitting;
        // Revalidated under the lock it finally obtained, and refused. Nothing was written.
        expect(response.statusCode).toBe(503);
        expect(response.body).not.toContain("<Sip");
        const [row] = await sql<Array<{ n: string }>>`
          SELECT count(*)::text AS n FROM inbound_call_admissions
           WHERE provider_call_id = 'CA_lock_rotation_first'
        `;
        // And no stranded `admitting` claim: the rollback took it with everything else, so the
        // carrier's next retry is a fresh decision rather than a permanent replay of a failure.
        expect(row!.n).toBe("0");
      } finally {
        await held.end({ timeout: 5 });
        // Put the binding back where the rest of this block expects it.
        await sql`
          UPDATE livekit_sip_bindings SET remote_secret_generation = secret_generation
           WHERE id = ${bindingId}
        `;
        expect((await bindings.apply(bindingId)).kind).toBe("ready");
      }
    });

    it("blocks a rotation while an admission holds the binding, and defers it after", async () => {
      /**
       * ADMISSION FIRST -- the inverse ordering.
       *
       * A transaction shaped exactly like an admission's: take the shared lock, write an
       * admission naming the binding, and hold. The rotation must not be able to count past it.
       * Without the exclusive lock on the rotation side, the count would run before this
       * commits, see nothing, and rotate a credential out from under a call in flight.
       */
      await drain();
      const generationBefore = (await bindingRow()).secret_generation;
      const held = holder();
      let released: (() => void) | null = null;
      let acquired: (() => void) | null = null;
      const lockHeld = new Promise<void>((resolve) => { acquired = resolve; });
      const admissionDone = held.begin(async (tx) => {
        await tx`SELECT * FROM livekit_sip_bindings WHERE id = ${bindingId} FOR SHARE`;
        await tx`
          INSERT INTO inbound_call_admissions (id, provider, provider_call_id, state)
          VALUES ('inadm_lockorder', 'twilio', 'CA_lock_admission_first', 'admitting')
        `;
        await tx`
          UPDATE inbound_call_admissions
             SET state = 'admitted', org_id = ${rotating.orgId},
                 phone_number_id = ${rotating.phoneNumberId}, call_id = 'call_lockorder',
                 sip_binding_id = ${bindingId}
           WHERE id = 'inadm_lockorder'
        `;
        acquired!();
        await new Promise<void>((resolve) => { released = resolve; });
      });

      try {
        await lockHeld;
        const rotation = bindings.rotateSecret(bindingId);
        expect(await stillPending(rotation)).toBe(true);

        released!();
        await admissionDone;

        // It waited, and then saw the call the admission committed.
        expect(await rotation).toEqual({ kind: "deferred", liveCalls: 1 });
        // Relative, because earlier tests in this block legitimately advance it.
        expect((await bindingRow()).secret_generation).toBe(generationBefore);
      } finally {
        await held.end({ timeout: 5 });
        await sql`
          UPDATE inbound_call_admissions
             SET state = 'caller_abandoned', failure_code = 'drained_for_rotation'
           WHERE id = 'inadm_lockorder'
        `;
      }
    });

    it("does not treat a historical `active` admission as a live call", async () => {
      /**
       * `active` is TERMINAL in the admission state machine.
       *
       * That table records the admission and its bridge outcome; the Call and its runtime
       * session own execution lifetime. So an admission that reached `active` stays there
       * forever, and counting the state alone as "live" meant a single successful production
       * call would defer rotation on that project for good.
       *
       * Liveness comes from the canonical runtime source instead.
       */
      await drain();
      const answered = await callOn(rotating, "CA_live_active");
      expect(answered.statusCode).toBe(200);
      const [session] = await sql<Array<{ id: string; call_id: string }>>`
        SELECT rs.id, rs.call_id FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_live_active'
      `;
      // Walk it to a genuinely live call: admission `active`, session `active`.
      await sql`
        UPDATE inbound_call_admissions SET state = 'answered', answered_at = clock_timestamp()
         WHERE provider_call_id = 'CA_live_active'
      `;
      const bridge = app.get(InboundRuntimeBridgeService);
      const attached = await bridge.attachSipDispatch(
        (await sql<Array<{ provider_room_name: string }>>`
          SELECT provider_room_name FROM runtime_sessions WHERE id = ${session!.id}
        `)[0]!.provider_room_name,
        "job_live",
      );
      expect(attached).not.toBeNull();
      /**
       * Taken live through the REAL execution path, not by hand.
       *
       * `runtime_sessions_dispatch_execution_shape_chk` refuses an `active` session without a
       * worker, a job and a live lease -- which is the constraint doing its job. Hand-writing a
       * row that satisfied it would also be inventing a second definition of "live", and the
       * whole point of this fix is to use the canonical one.
       */
      const executions = app.get(RuntimeExecutionService);
      const claim = await executions.claim(session!.id, "worker-live-test", "job_live");
      expect(await bridge.markActive(rotating.orgId, session!.call_id)).toBe("advanced");

      // Live session -> deferred.
      expect(await bindings.rotateSecret(bindingId)).toEqual({ kind: "deferred", liveCalls: 1 });

      // The very same admission, still `active`, once its session has ended -- ended through
      // the same authority that started it.
      await executions.finish({
        sessionId: session!.id,
        attempt: claim.attempt,
        workerId: "worker-live-test",
        jobId: "job_live",
        leaseToken: claim.leaseToken,
      }, { reason: "stopped" });
      const [admission] = await sql<Array<{ state: string }>>`
        SELECT state FROM inbound_call_admissions WHERE provider_call_id = 'CA_live_active'
      `;
      expect(admission!.state).toBe("active");
      const [terminal] = await sql<Array<{
        status: string; ended_reason: string | null; active_leases: string; terminal_transitions: string;
      }>>`
        SELECT c.status, c.ended_reason,
          (SELECT count(*)::text FROM inbound_call_capacity_leases l
            WHERE l.call_id = c.id AND l.released_at IS NULL) AS active_leases,
          (SELECT count(*)::text FROM call_state_transitions t
            WHERE t.call_id = c.id AND t.to_status = 'ended') AS terminal_transitions
        FROM calls c WHERE c.id = ${session!.call_id}
      `;
      expect(terminal).toEqual({
        status: "ended",
        ended_reason: "runtime_stopped",
        active_leases: "0",
        terminal_transitions: "1",
      });
      // History must not hold a credential hostage.
      const rotated = await bindings.rotateSecret(bindingId);
      expect(rotated.kind).toBe("rotating");

      // Put the binding back for anything that follows.
      expect((await bindings.apply(bindingId)).kind).toBe("ready");
    });

    it("counts many ended calls as none, and one live call as one", async () => {
      const [ended] = await sql<Array<{ call_id: string }>>`
        SELECT call_id FROM inbound_call_admissions WHERE provider_call_id = 'CA_live_active'
      `;
      const endedCall = ended!.call_id;
      // Ninety-nine more historical `active` admissions on this binding, all with sessions that
      // have ended. A count keyed on admission state alone would report 100 live calls.
      await sql`
        INSERT INTO inbound_call_admissions (
          id, provider, provider_call_id, state, org_id, phone_number_id, call_id,
          sip_binding_id, admitted_at, answer_requested_at, answered_at
        )
        SELECT 'inadm_hist' || g, 'twilio', 'CA_hist_' || g, 'active',
               ${rotating.orgId}, ${rotating.phoneNumberId}, ${endedCall},
               ${bindingId}, clock_timestamp(), clock_timestamp(), clock_timestamp()
          FROM generate_series(1, 99) AS g
      `;
      expect((await bindings.rotateSecret(bindingId)).kind).toBe("rotating");
      expect((await bindings.apply(bindingId)).kind).toBe("ready");

      // Now one genuinely live call alongside the ninety-nine.
      const live = await callOn(rotating, "CA_live_alongside");
      expect(live.statusCode).toBe(200);
      expect(await bindings.rotateSecret(bindingId)).toEqual({ kind: "deferred", liveCalls: 1 });
    });
  });

  describe("the number's fallback when nothing carries an answered call (T7 slice 2b)", () => {
    const FALLBACK = "+14155557799";
    const refers: Array<{ roomName: string; participantIdentity: string; transferTo: string }> = [];
    let referOutcome: "transferred" | "rejected" = "transferred";
    const fakePort = {
      dial: async () => { throw new Error("no dial in this test"); },
      observeParticipant: async () => ({ kind: "absent" as const }),
      sipCaller: async () => "sip_caller_leg",
      refer: async (request: { roomName: string; participantIdentity: string; transferTo: string }) => {
        refers.push({ roomName: request.roomName, participantIdentity: request.participantIdentity, transferTo: request.transferTo });
        return referOutcome === "transferred" ? { kind: "transferred" as const } : { kind: "rejected" as const, sipStatusCode: 486 };
      },
    } as unknown as LiveKitOutboundDialPort;

    /** A real answered call: admitted by the webhook, its session frozen, the carrier's answer recorded. */
    const answeredCall = async (callSid: string) => {
      const response = await call(callSid);
      expect(response.statusCode, response.body).toBe(200);
      await sql`UPDATE inbound_call_admissions SET state = 'answered', answered_at = clock_timestamp() - interval '1 minute'
                 WHERE provider_call_id = ${callSid}`;
      const [row] = await sql<Array<{ call_id: string; room: string; session_state: string }>>`
        SELECT a.call_id, rs.provider_room_name AS room, rs.state AS session_state
          FROM inbound_call_admissions a JOIN runtime_sessions rs ON rs.call_id = a.call_id
         WHERE a.provider_call_id = ${callSid}
      `;
      return row!;
    };
    const fallbackRow = async (callId: string) => {
      const rows = await sql<Array<Record<string, any>>>`
        SELECT source, state, target, verb, tool_id, failure_code FROM call_transfers
         WHERE call_id = ${callId} AND source = 'number_fallback'
      `;
      return rows;
    };
    const admissionOf = async (callId: string) => {
      const [row] = await sql<Array<{ state: string; failure_code: string | null }>>`
        SELECT state, failure_code FROM inbound_call_admissions WHERE call_id = ${callId}
      `;
      return row!;
    };
    const sweep = () => (app.get(TelephonyMaintenanceConsumer) as unknown as {
      fallbackWorkerless(waitSeconds: number): Promise<void>;
    }).fallbackWorkerless(15);

    beforeAll(async () => {
      app.get(TelephonyMaintenanceConsumer).fallbackTransfers.ports = async () => fakePort;
      app.get(CallTransferService).ports = async () => fakePort;
      await sql`UPDATE phone_numbers SET fallback_destination = ${FALLBACK}, revision = revision + 1
                 WHERE id = ${primary.phoneNumberId}`;
    });

    const enableOutbound = async () => sql`
      INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, calls_per_minute,
                                                          daily_minutes_cap, updated_by)
      VALUES (${primary.orgId}, true, ARRAY['1'], 100, 1000, 'test')
      ON CONFLICT (org_id) DO UPDATE SET enabled = true
    `;

    it("hands a caller nobody picked up to the fallback, ends the Call, and turns a late worker away", async () => {
      await enableOutbound();
      refers.length = 0;
      const answered = await answeredCall(`CA_fb_sweep${Date.now()}`);
      expect(answered.session_state).toBe("provisioning");

      await sweep();

      expect(refers).toEqual([{ roomName: answered.room, participantIdentity: "sip_caller_leg", transferTo: `tel:${FALLBACK}` }]);
      expect(await fallbackRow(answered.call_id)).toEqual([{
        source: "number_fallback", state: "referred", target: FALLBACK, verb: "refer", tool_id: null, failure_code: null,
      }]);
      expect(await admissionOf(answered.call_id)).toEqual({ state: "provisioning_failed", failure_code: "no_worker_fallback_transferred" });
      const [ended] = await sql<Array<{ status: string }>>`SELECT status FROM calls WHERE id = ${answered.call_id}`;
      expect(ended!.status).toBe("ended");

      // A worker dispatched after the hand-off must not join -- and must not end the room under it.
      await expect(app.get(InboundRuntimeBridgeService).attachSipDispatch(answered.room, "job_late"))
        .rejects.toBeInstanceOf(SipRoomHandedOffError);

      // A second sweep, or the worker's own exit, never transfers twice.
      await sweep();
      expect(refers).toHaveLength(1);
      expect((await app.get(CallTransferService).transferToNumberFallback({
        orgId: primary.orgId, callId: answered.call_id, requireNoWorker: false,
      })).kind).toBe("skipped");
    });

    it("leaves a caller to the worker that attached, and is not triggered by one still within its wait", async () => {
      await enableOutbound();
      refers.length = 0;
      const attached = await answeredCall(`CA_fb_attached${Date.now()}`);
      await app.get(InboundRuntimeBridgeService).attachSipDispatch(attached.room, "job_on_time");
      const fresh = await call(`CA_fb_fresh${Date.now()}`);
      expect(fresh.statusCode).toBe(200);
      await sql`UPDATE inbound_call_admissions SET state = 'answered', answered_at = clock_timestamp()
                 WHERE provider_call_id LIKE 'CA_fb_fresh%' AND state = 'answer_requested'`;

      await sweep();

      expect(refers).toEqual([]);
      expect(await fallbackRow(attached.call_id)).toEqual([]);
      // The race the sweep's query cannot close: a worker attaching between that query and the
      // transfer. Decided again under the session lock, the attached worker wins.
      expect(await app.get(TelephonyMaintenanceConsumer).fallbackTransfers.transferToNumberFallback({
        orgId: primary.orgId, callId: attached.call_id, requireNoWorker: true,
      })).toEqual({ kind: "skipped", code: "fallback_worker_attached" });
      expect(refers).toEqual([]);
    });

    it("records why it could not help, and still ends the call, when the organization may not dial out", async () => {
      await sql`DELETE FROM organization_outbound_calling_policies WHERE org_id = ${primary.orgId}`;
      refers.length = 0;
      const answered = await answeredCall(`CA_fb_policy${Date.now()}`);

      await sweep();

      expect(refers).toEqual([]);
      expect((await fallbackRow(answered.call_id)).map((row) => [row.state, row.failure_code]))
        .toEqual([["failed", "fallback_not_enabled"]]);
      expect(await admissionOf(answered.call_id)).toEqual({ state: "provisioning_failed", failure_code: "no_worker_fallback_failed" });
    });

    it("transfers from a worker that failed while starting, and records a refused REFER", async () => {
      await enableOutbound();
      refers.length = 0;
      const started = await answeredCall(`CA_fb_worker${Date.now()}`);
      await app.get(InboundRuntimeBridgeService).attachSipDispatch(started.room, "job_failing");
      expect((await admissionOf(started.call_id)).state).toBe("provisioning");

      const transfers = app.get(CallTransferService);
      expect(await transfers.transferToNumberFallback({
        orgId: primary.orgId, callId: started.call_id, requireNoWorker: false,
      })).toEqual({ kind: "referred" });
      expect(refers.map((refer) => refer.transferTo)).toEqual([`tel:${FALLBACK}`]);

      referOutcome = "rejected";
      try {
        const rejected = await answeredCall(`CA_fb_busy${Date.now()}`);
        await app.get(InboundRuntimeBridgeService).attachSipDispatch(rejected.room, "job_failing_2");
        expect(await transfers.transferToNumberFallback({
          orgId: primary.orgId, callId: rejected.call_id, requireNoWorker: false,
        })).toEqual({ kind: "failed", code: "fallback_busy" });
        expect((await fallbackRow(rejected.call_id))[0]).toMatchObject({ state: "failed", failure_code: "fallback_busy" });
      } finally {
        referOutcome = "transferred";
      }
    });

    it("keeps a fallback transfer Tool-less, refer-only and one per Call in the database", async () => {
      const [row] = await sql<Array<{ call_id: string; org_id: string; runtime_session_id: string }>>`
        SELECT call_id, org_id, runtime_session_id FROM call_transfers WHERE source = 'number_fallback' LIMIT 1
      `;
      await expect(sql`
        INSERT INTO call_transfers (id, org_id, call_id, runtime_session_id, source, destination_id, destination_kind,
                                    target, mode, verb, state, failure_code, settled_at)
        VALUES ('xfer_dup_fallback', ${row!.org_id}, ${row!.call_id}, ${row!.runtime_session_id}, 'number_fallback',
                'number-fallback', 'phone', '+14155557799', 'blind-transfer', 'refer', 'failed', 'x', clock_timestamp())
      `).rejects.toThrow(/call_transfers_one_number_fallback_idx/);
      await expect(sql`
        INSERT INTO call_transfers (id, org_id, call_id, runtime_session_id, source, tool_id, tool_version_id,
                                    destination_id, destination_kind, target, mode, verb)
        VALUES ('xfer_bad_fallback', ${row!.org_id}, 'call_other', ${row!.runtime_session_id}, 'number_fallback', 'tool_x', 'tv_x',
                'number-fallback', 'phone', '+14155557799', 'blind-transfer', 'refer')
      `).rejects.toThrow(/call_transfers_source_chk/);
      await expect(sql`UPDATE call_transfers SET source = 'tool' WHERE source = 'number_fallback'`).rejects.toThrow();

      // 0144: a transfer to a SIP URI can be recorded at all (0117's pattern did not compile),
      // and the host is still bounded.
      const sipTransfer = (id: string, target: string) => sql`
        INSERT INTO call_transfers (id, org_id, call_id, runtime_session_id, tool_id, tool_version_id,
                                    destination_id, destination_kind, target, mode, verb, state, failure_code, settled_at)
        VALUES (${id}, ${row!.org_id}, ${row!.call_id}, ${row!.runtime_session_id}, 'tool_sip', 'toolv_sip',
                'desk', 'sip', ${target}, 'blind-transfer', 'refer', 'failed', 'transfer_refused', clock_timestamp())
      `;
      await sipTransfer("xfer_sip_ok", "sip:desk@pbx.example.com");
      await expect(sipTransfer("xfer_sip_long", `sip:desk@${"h".repeat(261)}`)).rejects.toThrow(/call_transfers_target_chk/);
      await expect(sipTransfer("xfer_sip_space", "sip:desk@pbx example.com")).rejects.toThrow(/call_transfers_target_chk/);
    });

    afterAll(async () => {
      await sql`DELETE FROM organization_outbound_calling_policies WHERE org_id = ${primary.orgId}`;
      await sql`UPDATE phone_numbers SET fallback_destination = '', revision = revision + 1 WHERE id = ${primary.phoneNumberId}`;
    });
  });

  describe("the SMS Tool's send, decided from the Call (T7 slice 4b)", () => {
    const texts: Array<{ to: string; from: string; body: string }> = [];
    let session: { id: string; call_id: string };
    let leaseToken: string;

    beforeAll(async () => {
      app.get(TwilioSmsProviderAdapter).clients = () => ({
        send: async (input) => {
          texts.push({ to: input.to, from: input.from, body: input.body });
          return { kind: "accepted" as const, sid: `SM${String(texts.length).padStart(32, "0")}`, status: "queued" };
        },
        price: async () => ({ kind: "pending" as const }),
      });
      await sql`UPDATE phone_numbers SET sms_enabled = true, revision = revision + 1 WHERE id = ${primary.phoneNumberId}`;
      // A sender from before US registration enforcement (SMS phase 3A), inside its grace period:
      // these tests are about the Tool's send path. Enforcement on the same path is tested below.
      await sql`UPDATE messaging_endpoints SET compliance_grandfathered_at = clock_timestamp() WHERE phone_number_id = ${primary.phoneNumberId}`;
      await sql`
        INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, updated_by, sms_enabled, sms_daily_cap)
        VALUES (${primary.orgId}, false, ARRAY['1'], 'test', true, 1000)
        ON CONFLICT (org_id) DO UPDATE SET sms_enabled = true, sms_daily_cap = 1000
      `;
      const callSid = `CA_sms_tool${Date.now()}`;
      expect((await call(callSid, "+14155559321")).statusCode).toBe(200);
      await sql`UPDATE inbound_call_admissions SET state = 'answered', answered_at = clock_timestamp() WHERE provider_call_id = ${callSid}`;
      const sessions = await sql<Array<{ id: string; call_id: string }>>`
        SELECT rs.id, rs.call_id FROM runtime_sessions rs JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = ${callSid}`;
      session = sessions[0]!;
      const [room] = await sql<Array<{ provider_room_name: string }>>`SELECT provider_room_name FROM runtime_sessions WHERE id = ${session.id}`;
      await app.get(InboundRuntimeBridgeService).attachSipDispatch(room!.provider_room_name, "job_sms_tool");
      leaseToken = (await app.get(RuntimeExecutionService).claim(session.id, "worker-sms", "job_sms_tool")).leaseToken;
    });

    afterAll(async () => {
      await sql`UPDATE phone_numbers SET sms_enabled = false, revision = revision + 1 WHERE id = ${primary.phoneNumberId}`;
    });

    const sendFor = (toolCallId: string, body = "Here is the address.", token = leaseToken) => app.get(MessagingService).sendForCall(
      primary.orgId, session.call_id, { body, fromNumber: null, toolCallId }, { sessionId: session.id, leaseToken: token },
    );

    it("texts the person on the call from the call's own number, once per tool call, and three times at most", async () => {
      expect(await sendFor("tc_1")).toEqual({ kind: "sent" });
      expect(texts).toEqual([{ to: "+14155559321", from: primary.number, body: "Here is the address." }]);
      expect(await sendFor("tc_1")).toEqual({ kind: "sent" });
      expect(texts).toHaveLength(1);
      const [row] = await sql<Array<{ source: string; call_id: string }>>`
        SELECT source, call_id FROM sms_messages WHERE call_id = ${session.call_id}`;
      expect(row).toEqual({ source: "tool", call_id: session.call_id });
      // The Tool's text went through the same compliance gate as the API, and says which decision let it out.
      const decisions = await sql<Array<{ origin: string; stage: string; allowed: boolean; decision_code: string; message_id: string }>>`
        SELECT d.origin, d.stage, d.allowed, d.decision_code, d.message_id FROM messaging_compliance_decisions d
          JOIN sms_messages m ON m.id = d.message_id WHERE m.call_id = ${session.call_id}`;
      expect(decisions).toEqual([{ origin: "tool", stage: "admission", allowed: true, decision_code: "ALLOW", message_id: expect.any(String) }]);

      expect(await sendFor("tc_2")).toEqual({ kind: "sent" });
      expect(await sendFor("tc_3")).toEqual({ kind: "sent" });
      expect(await sendFor("tc_4")).toEqual({ kind: "failed", code: "sms_call_limit_reached" });
      expect(texts).toHaveLength(3);
    });

    it("texts a custom recipient the Tool or model names, still under the destination rules and the per-call limit", async () => {
      await sql`DELETE FROM sms_messages WHERE call_id = ${session.call_id}`;
      const custom = (toolCallId: string, to: string) => app.get(MessagingService).sendForCall(
        primary.orgId, session.call_id, { body: "Order ready.", to, fromNumber: null, toolCallId }, { sessionId: session.id, leaseToken },
      );
      const before = texts.length;
      expect(await custom("tc_custom", "+14155550199")).toEqual({ kind: "sent" });
      expect(texts.at(-1)).toEqual({ to: "+14155550199", from: primary.number, body: "Order ready." });
      // Outside the allowlist, an emergency number, or the sender itself: nothing is sent.
      expect(await custom("tc_uk", "+447700900123")).toEqual({ kind: "failed", code: "sms_destination_not_allowed" });
      expect(await custom("tc_911", "+19115550100")).toEqual({ kind: "failed", code: "sms_destination_not_allowed" });
      expect(await custom("tc_self", primary.number)).toEqual({ kind: "failed", code: "sms_destination_not_allowed" });
      expect(texts).toHaveLength(before + 1);
    });

    it("texts nobody for a worker without the Call's live lease", async () => {
      const before = texts.length;
      expect(await sendFor("tc_stale", "x", "not-the-lease")).toEqual({ kind: "failed", code: "sms_not_available" });
      expect(texts).toHaveLength(before);
    });

    it("refuses a caller who opted out, without asking the carrier", async () => {
      await sql`DELETE FROM sms_messages WHERE call_id = ${session.call_id}`;
      // A STOP is a ledger fact (SMS phase 2); the opt-out projection follows it by trigger.
      await sql`INSERT INTO messaging_consent_events (id, org_id, recipient, kind, source, actor_type, keyword)
                VALUES ('mcev_tc_after_stop', ${primary.orgId}, '+14155559321', 'revoked', 'inbound_keyword', 'recipient', 'STOP')`;
      const before = texts.length;
      expect(await sendFor("tc_after_stop")).toEqual({ kind: "failed", code: "sms_recipient_opted_out" });
      expect(texts).toHaveLength(before);
      const [refused] = await sql<Array<{ origin: string; decision_code: string; message_id: string | null; reason_codes: string[] }>>`
        SELECT origin, decision_code, message_id, reason_codes FROM messaging_compliance_decisions
         WHERE org_id = ${primary.orgId} AND recipient = '+14155559321' AND NOT allowed ORDER BY evaluated_at DESC LIMIT 1`;
      expect(refused).toEqual({ origin: "tool", decision_code: "RECIPIENT_SUPPRESSED", message_id: null, reason_codes: ["recipient_revoked_all"] });
    });

    it("holds the Tool to US registration like the API: an unregistered new sender texts nobody", async () => {
      // As a sender created after enforcement: no grace, and no registration.
      await sql`UPDATE messaging_endpoints SET compliance_grandfathered_at = NULL WHERE phone_number_id = ${primary.phoneNumberId}`;
      try {
        await sql`DELETE FROM sms_messages WHERE call_id = ${session.call_id}`;
        const before = texts.length;
        expect(await app.get(MessagingService).sendForCall(
          primary.orgId, session.call_id, { body: "Order ready.", to: "+14155550198", fromNumber: null, toolCallId: "tc_unregistered" },
          { sessionId: session.id, leaseToken },
        )).toEqual({ kind: "failed", code: "sms_compliance_blocked" });
        expect(texts).toHaveLength(before);
        const [decision] = await sql<Array<{ origin: string; decision_code: string; policy_id: string; reason_codes: string[] }>>`
          SELECT origin, decision_code, policy_id, reason_codes FROM messaging_compliance_decisions
           WHERE org_id = ${primary.orgId} AND recipient = '+14155550198' ORDER BY evaluated_at DESC LIMIT 1`;
        expect(decision).toEqual({ origin: "tool", decision_code: "REGISTRATION_REQUIRED", policy_id: "us-sms", reason_codes: ["us_a2p_campaign_missing"] });
      } finally {
        await sql`UPDATE messaging_endpoints SET compliance_grandfathered_at = clock_timestamp() WHERE phone_number_id = ${primary.phoneNumberId}`;
      }
    });
  });

  describe("secrets", () => {
    it("keeps the SIP password out of everything except the answering document", async () => {
      const response = await call("CA_retry");
      const password = SIP_PASSWORD_PATTERN.exec(response.body)![1]!;
      // Compared against the binding this call actually froze rather than measured by length:
      // a rotation legitimately changes the secret, and a length heuristic would make this
      // test fail for the one reason that is correct behaviour.
      const [session] = await sql<Array<{ sip_binding_id: string }>>`
        SELECT rs.sip_binding_id FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_retry'
      `;
      const frozen = await bindings.usableForFrozenCall(session!.sip_binding_id);
      expect(password).toBe(frozen!.sipPassword);
      expect(password).not.toBe("");

      // Every durable surface a credential could reach on the answering path: the Call, the
      // admission that produced it, the session that names the room, the outbox a customer's
      // webhook reads, and the audit trail.
      for (const table of [
        "calls", "inbound_call_admissions", "runtime_sessions", "outbox_events", "audit_events",
      ]) {
        const [row] = await sql.unsafe<Array<{ found: string }>>(
          `SELECT coalesce(string_agg(t::text, ' '), '') AS found FROM ${table} t`,
        );
        // The one place a trunk credential may appear is the response handed to the carrier.
        expect(row!.found, table).not.toContain(password);
      }
    });
  });
});
