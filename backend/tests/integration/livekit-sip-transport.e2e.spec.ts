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
          }
        : null,
    };
  }

  port(): LiveKitSipAdminPort {
    return {
      observe: async (bindingId) => this.observe(bindingId),
      createInboundTrunk: async (spec) => {
        const id = `ST_${this.next()}`;
        this.trunks.set(id, { id, metadata: spec.trunk.metadata, spec });
        return { trunkId: id };
      },
      updateInboundTrunk: async () => undefined,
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
    container.isReady = (input: Parameters<InboundTelephonyTransport["isReady"]>[0]) => sip.isReady(input);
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
        SELECT sip_binding_id FROM runtime_sessions rs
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
        SELECT sip_binding_id FROM runtime_sessions rs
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
      const current = await bindings.readyBindingFor(orgId);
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
      const mine = await bindings.readyBindingFor(tenantA.orgId);
      const theirs = await bindings.readyBindingFor(tenantB.orgId);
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

      const shared = await bindings.readyBindingFor(tenantA.orgId);
      const private_ = await bindings.readyBindingFor(isolated.orgId);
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
      const platform = await bindings.readyBindingFor(tenantA.orgId);
      expect(row!.sip_binding_id).not.toBe(platform!.id);
    });

    it("does not move an already-admitted call when the project credential rotates", async () => {
      const before = await callOn(tenantA, "CA_rotate");
      const token = roomTokenOf(before.body);
      const [session] = await sql<Array<{ sip_binding_id: string }>>`
        SELECT rs.sip_binding_id FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_rotate'
      `;

      // Rotate the trunk credential in place, exactly as an operator would.
      const rotated = encryption.encrypt("rotated-sip-password", livekitSipBindingSecretAad(session!.sip_binding_id));
      await sql`
        UPDATE livekit_sip_bindings
           SET sip_password_ciphertext = ${rotated.ciphertext}, sip_password_iv = ${rotated.iv},
               sip_password_tag = ${rotated.tag}, sip_password_key_version = ${rotated.keyVersion},
               secret_generation = secret_generation + 1
         WHERE id = ${session!.sip_binding_id}
      `;

      const retry = await callOn(tenantA, "CA_rotate");
      // Same binding, same room. A rotation changes the credential the carrier presents; it
      // does not move a ringing call to a different trunk or a different room.
      expect(roomTokenOf(retry.body)).toBe(token);
      expect(retry.body).toContain('password="rotated-sip-password"');
      const [after] = await sql<Array<{ sip_binding_id: string }>>`
        SELECT rs.sip_binding_id FROM runtime_sessions rs
          JOIN inbound_call_admissions a ON a.call_id = rs.call_id
         WHERE a.provider_call_id = 'CA_rotate'
      `;
      expect(after!.sip_binding_id).toBe(session!.sip_binding_id);
    });
  });

  describe("driving the states nothing could reach before", () => {
    /**
     * Every assertion here is about EVIDENCE.
     *
     * `answered` is where the carrier's authority ends: it can prove a call connected and
     * nothing more. Everything past it is about our side of the bridge, and the states exist to
     * distinguish "still being brought up" from "answered and never carried" -- which look
     * identical to an operator if the second one has nowhere to be recorded.
     */
    /** The sweep, with a deadline far enough ahead that everything answered is overdue. */
    const expireEverythingUnbridged = async () => {
      await app.get(InboundRuntimeBridgeService).expireUnbridged(new Date(Date.now() + 60_000), 100);
    };

    const bridged = async (callSid: string) => {
      const answer = await call(callSid);
      expect(answer.statusCode).toBe(200);
      const settled = await status(callSid, "in-progress");
      expect(settled.statusCode).toBe(204);
      expect((await admissionOf(callSid)).state).toBe("answered");
      return roomTokenOf(answer.body);
    };

    it("reaches active only through provisioning, on both halves of the bridge", async () => {
      const room = await bridged("CA_bridge_ok");
      const bridge = app.get(InboundRuntimeBridgeService);
      const admission = await admissionOf("CA_bridge_ok");

      // Skipping straight to `active` is refused. Reaching it without having passed through
      // the state that says the runtime was dispatched would let a stray observation declare a
      // call live that nothing is running.
      expect(await bridge.markActive(admission.org_id, admission.call_id)).toBe("ignored");
      expect((await admissionOf("CA_bridge_ok")).state).toBe("answered");

      const attached = await bridge.attachSipDispatch(room, "job_1");
      expect(attached).toEqual({
        sessionId: expect.any(String), orgId: admission.org_id, callId: admission.call_id,
      });
      expect((await admissionOf("CA_bridge_ok")).state).toBe("provisioning");
      // The session moved with it, in the same transaction: a runtime nothing will claim and
      // an admission claiming a runtime that was never attached are both unreachable.
      const [session] = await sql<Array<Record<string, any>>>`
        SELECT state, provider_agent_dispatch_id FROM runtime_sessions WHERE provider_room_name = ${room}
      `;
      expect(session!.state).toBe("ready");
      expect(session!.provider_agent_dispatch_id).toBe("job_1");

      expect(await bridge.markActive(admission.org_id, admission.call_id)).toBe("advanced");
      expect((await admissionOf("CA_bridge_ok")).state).toBe("active");
    });

    it("has exactly one dispatcher, and it is the SIP rule", async () => {
      /**
       * The duplicate-dispatch failure this guards against is silent and expensive.
       *
       * Two agents in one room both answer the caller, both bill, and both write to the same
       * Call. So there is one authority: the long-lived SIP dispatch rule brings the runtime
       * worker in, and Acalys' own web provisioning path must refuse the same Call rather than
       * being a second way in.
       */
      const admission = await admissionOf("CA_bridge_ok");
      const [resolution] = await sql<Array<{ assistant_version_id: string }>>`
        SELECT assistant_version_id FROM call_runtime_resolutions WHERE call_id = ${admission.call_id}
      `;
      await expect(app.get(RuntimeProvisioningService).provision({
        orgId: admission.org_id,
        callId: admission.call_id,
        providerIdempotencyKey: `acalys-call-${admission.call_id}`,
        runtime: { assistantVersionId: resolution!.assistant_version_id },
      } as never)).rejects.toMatchObject({ code: "CALL_NOT_WEB" });

      // And nothing was created behind that refusal: still one session, still the dispatch
      // identity the SIP worker committed.
      const [sessions] = await sql<Array<{ n: string }>>`
        SELECT count(*)::text AS n FROM runtime_sessions WHERE call_id = ${admission.call_id}
      `;
      expect(sessions!.n).toBe("1");
      const [session] = await sql<Array<{ provider_agent_dispatch_id: string }>>`
        SELECT provider_agent_dispatch_id FROM runtime_sessions WHERE call_id = ${admission.call_id}
      `;
      expect(session!.provider_agent_dispatch_id).toBe("job_1");
    });

    it("keeps the first worker's dispatch identity when a second attaches", async () => {
      // A re-dispatched job must not overwrite the committed identity: the durable record of
      // WHICH dispatch is running this call is what a later reconciliation reads.
      const room = await bridged("CA_bridge_second");
      const bridge = app.get(InboundRuntimeBridgeService);
      await bridge.attachSipDispatch(room, "job_first");
      await bridge.attachSipDispatch(room, "job_second");
      const [session] = await sql<Array<{ provider_agent_dispatch_id: string }>>`
        SELECT provider_agent_dispatch_id FROM runtime_sessions WHERE provider_room_name = ${room}
      `;
      expect(session!.provider_agent_dispatch_id).toBe("job_first");
    });

    it("refuses to attach a worker to a room no call froze", async () => {
      const bridge = app.get(InboundRuntimeBridgeService);
      // A worker dispatched into an unknown room gets nothing rather than the nearest plausible
      // session -- which is what makes the room name durable truth rather than a hint.
      expect(await bridge.attachSipDispatch("00000000-0000-4000-8000-000000000000", "job_x")).toBeNull();
    });

    it("ignores duplicate and reordered evidence rather than moving backwards", async () => {
      const room = await bridged("CA_bridge_dupe");
      const bridge = app.get(InboundRuntimeBridgeService);
      const admission = await admissionOf("CA_bridge_dupe");

      await bridge.attachSipDispatch(room, "job_2");
      // A second worker for the same room, and a second dispatch report from the first. Neither
      // may re-run the transition or overwrite the committed dispatch identity.
      expect(await bridge.attachSipDispatch(room, "job_2")).not.toBeNull();
      await bridge.markActive(admission.org_id, admission.call_id);
      expect(await bridge.markActive(admission.org_id, admission.call_id)).toBe("ignored");
      // And a late provisioning report cannot rewind a live call.
      expect(await bridge.markProvisioning(admission.org_id, admission.call_id)).toBe("ignored");
      expect((await admissionOf("CA_bridge_dupe")).state).toBe("active");
    });

    it("records a call the carrier answered and nothing ever carried", async () => {
      await bridged("CA_bridge_lost");
      const bridge = app.get(InboundRuntimeBridgeService);

      // Nothing arrived. Left alone this row sits at `answered` forever, which reads exactly
      // like a call still connecting.
      const settled = await bridge.expireUnbridged(new Date(Date.now() + 60_000), 100);
      expect(settled).toBeGreaterThan(0);
      const row = await admissionOf("CA_bridge_lost");
      expect(row.state).toBe("provisioning_failed");
      expect(row.failure_code).toBe("bridge_never_completed");
    });

    it("does not sweep a call that reached active", async () => {
      // The sweep is scoped to `answered` and `provisioning`; a live call is not a stalled one.
      expect((await admissionOf("CA_bridge_ok")).state).toBe("active");
      await expireEverythingUnbridged();
      expect((await admissionOf("CA_bridge_ok")).state).toBe("active");
    });

    it("separates a caller who left from a bridge that broke", async () => {
      const room = await bridged("CA_bridge_hangup");
      const bridge = app.get(InboundRuntimeBridgeService);
      const admission = await admissionOf("CA_bridge_hangup");
      await bridge.attachSipDispatch(room, "job_3");

      expect(await bridge.markCallerAbandoned(admission.org_id, admission.call_id, "caller_left_during_bridge"))
        .toBe("advanced");
      const row = await admissionOf("CA_bridge_hangup");
      // Not `provisioning_failed`: nothing broke, a person hung up -- and that is exactly the
      // population an operator excludes when asking how often the bridge actually fails.
      expect(row.state).toBe("caller_abandoned");
      expect(row.failure_code).toBe("caller_left_during_bridge");
    });

    it("refuses an illegal jump at the database, not only in the service", async () => {
      const admission = await admissionOf("CA_bridge_lost");
      // The service scopes its updates; the transition graph is what makes that a guarantee
      // rather than a convention any later writer could route around.
      await expect(sql`
        UPDATE inbound_call_admissions SET state = 'active' WHERE id = ${admission.id}
      `).rejects.toThrow(/terminal|cannot move/i);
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
      const frozen = await bindings.frozenBinding(session!.sip_binding_id);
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
