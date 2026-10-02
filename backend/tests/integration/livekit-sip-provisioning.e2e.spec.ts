import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { credentialAad } from "../../src/modules/credentials/credential.service.js";
import { phoneNumberSecretAad } from "../../src/modules/phone-numbers/phone-number-secret.js";
import { LiveKitSipAdminFactory } from "../../src/modules/telephony/livekit-sip-admin.factory.js";
import { LiveKitProjectResolver } from "../../src/modules/runtime/livekit-project-resolver.service.js";
import { LiveKitSipBindingService } from "../../src/modules/telephony/livekit-sip-binding.service.js";
import { TelephonyProvisioningService } from "../../src/modules/telephony/telephony-provisioning.service.js";
import { CarrierNumberProvisioningService } from "../../src/modules/telephony/carrier-number-provisioning.service.js";
import type { LiveKitSipAdminPort } from "../../src/modules/telephony/livekit-sip-admin.port.js";
import type {
  LiveKitSipDesiredSpec, LiveKitSipObservation,
} from "../../src/modules/telephony/livekit-sip-spec.js";
import { ownsSipObject } from "../../src/modules/telephony/livekit-sip-spec.js";
import type { CarrierNumberAdminPort } from "../../src/modules/telephony/carrier-number-admin.port.js";
import { CarrierPermissionError } from "../../src/modules/telephony/carrier-number-admin.port.js";
import type {
  CarrierNumberDesiredState, CarrierNumberObservation,
} from "../../src/modules/telephony/carrier-number-spec.js";
import { TelephonyMaintenanceConsumer } from "../../src/modules/telephony/telephony-maintenance.consumer.js";
import { TelephonyDeprovisioningService } from "../../src/modules/telephony/telephony-deprovisioning.service.js";
import { json, signup } from "../helpers/files-kb-fixtures.js";

/**
 * Provisioning the SIP control plane, and proving it converges rather than merely succeeding.
 *
 * The failures worth testing here are not "the API call returned an error". They are the ones
 * that return success and leave the system broken: a trunk created twice because a crash lost
 * the response, a dispatch rule that answers another tenant's calls, a binding marked ready
 * whose rule creation silently failed, a number whose carrier still points somewhere else.
 *
 * The provider is a fake for exactly that reason -- "the process died between
 * CreateSIPInboundTrunk and the local write" is not a scenario a real LiveKit project can be
 * asked to produce.
 */

/**
 * A LiveKit project, as a bag of objects.
 *
 * It enforces the constraint that shapes the whole design: `ValidateTrunksIter` refuses a
 * second wildcard inbound trunk in one project. A test that let two exist would prove the
 * opposite of what production does.
 */
class FakeLiveKitProject {
  readonly trunks = new Map<string, { id: string; metadata: string; spec: LiveKitSipDesiredSpec; password: string }>();
  readonly rules = new Map<string, { id: string; metadata: string; spec: LiveKitSipDesiredSpec; trunkIds: string[] }>();
  /** Every create attempted, including ones whose response was "lost". */
  createdTrunks = 0;
  createdRules = 0;
  /** Set to make the next trunk create succeed remotely and then fail for the caller. */
  loseNextTrunkResponse = false;
  unreachable = false;

  observe(bindingId: string): LiveKitSipObservation {
    if (this.unreachable) throw new Error("project unreachable");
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

  createTrunk(spec: LiveKitSipDesiredSpec, password: string): string {
    if (this.unreachable) throw new Error("project unreachable");
    // LiveKit's own rule: one wildcard trunk per project, refused at creation.
    const wildcards = [...this.trunks.values()].filter((entry) => entry.spec.trunk.numbers.length === 0);
    if (spec.trunk.numbers.length === 0 && wildcards.length > 0) {
      throw new Error("Conflicting inbound SIP Trunks: using the same number(s) without AllowedNumbers set");
    }
    this.createdTrunks += 1;
    const id = `ST_${this.createdTrunks}`;
    this.trunks.set(id, { id, metadata: spec.trunk.metadata, spec, password });
    if (this.loseNextTrunkResponse) {
      this.loseNextTrunkResponse = false;
      // Created remotely, and the caller never learns the id.
      throw new Error("connection reset before the response arrived");
    }
    return id;
  }

  createRule(spec: LiveKitSipDesiredSpec, trunkId: string): string {
    if (this.unreachable) throw new Error("project unreachable");
    const clash = [...this.rules.values()].some((entry) => entry.trunkIds.includes(trunkId));
    if (clash) throw new Error("Dispatch rule for the same trunk already exists");
    this.createdRules += 1;
    const id = `SDR_${this.createdRules}`;
    this.rules.set(id, { id, metadata: spec.dispatchRule.metadata, spec, trunkIds: [trunkId] });
    return id;
  }
}

const adminFor = (project: FakeLiveKitProject): LiveKitSipAdminPort => ({
  observe: async (bindingId) => project.observe(bindingId),
  createInboundTrunk: async (spec, password) => ({ trunkId: project.createTrunk(spec, password) }),
  updateInboundTrunk: async (trunkId, spec, password) => {
    const existing = project.trunks.get(trunkId);
    if (existing) project.trunks.set(trunkId, { ...existing, spec, password, metadata: spec.trunk.metadata });
  },
  deleteInboundTrunk: async (trunkId) => { project.trunks.delete(trunkId); },
  createDispatchRule: async (spec, trunkId) => ({ dispatchRuleId: project.createRule(spec, trunkId) }),
  deleteDispatchRule: async (ruleId) => { project.rules.delete(ruleId); },
});

/** A carrier account, with the two failure modes that matter. */
class FakeCarrier {
  readonly numbers = new Map<string, CarrierNumberObservation>();
  refuse: "none" | "permission" = "none";
  applyCalls = 0;

  port(): CarrierNumberAdminPort {
    return {
      observe: async (number) => {
        if (this.refuse === "permission") throw new CarrierPermissionError("the credential was refused");
        return this.numbers.get(number) ?? null;
      },
      apply: async (sid: string, desired: CarrierNumberDesiredState) => {
        if (this.refuse === "permission") throw new CarrierPermissionError("the credential was refused");
        this.applyCalls += 1;
        for (const [number, record] of this.numbers) {
          if (record.sid !== sid) continue;
          this.numbers.set(number, {
            sid,
            voiceUrl: desired.voiceUrl,
            voiceMethod: desired.voiceMethod,
            voiceFallbackUrl: desired.voiceFallbackUrl,
            voiceFallbackMethod: desired.voiceFallbackMethod,
            statusCallback: desired.statusCallback,
            statusCallbackMethod: desired.statusCallbackMethod,
            voiceApplicationSid: desired.voiceApplicationSid,
            trunkSid: desired.trunkSid,
            // Twilio keeps a field the update does not name.
            smsUrl: desired.smsUrl !== undefined ? desired.smsUrl : record.smsUrl ?? "",
          });
        }
      },
    };
  }
}

/** The identity the real factory resolves an admin client from. */
type SipBindingIdentity = {
  orgId: string | null;
  projectSource: "platform" | "organization";
  projectCredentialId: string | null;
  projectServerUrl: string;
};

describe.sequential("livekit sip provisioning", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let encryption: EncryptionService;
  let bindings: LiveKitSipBindingService;
  let provisioning: TelephonyProvisioningService;
  let deprovisioning: TelephonyDeprovisioningService;
  let carriers: CarrierNumberProvisioningService;

  /** One fake project per LiveKit server url, so cross-project isolation is observable. */
  const projects = new Map<string, FakeLiveKitProject>();
  const carrier = new FakeCarrier();
  let resolveProjectThenFake: (binding: SipBindingIdentity) => Promise<LiveKitSipAdminPort>;

  let platformOrgId: string;
  let platformNumberId: string;
  let platformCookie: string;

  const projectFor = (url: string): FakeLiveKitProject => {
    const existing = projects.get(url);
    if (existing) return existing;
    const created = new FakeLiveKitProject();
    projects.set(url, created);
    return created;
  };

  const storeOrganizationProject = async (orgId: string, url: string): Promise<string> => {
    const id = `cred_sip${Math.random().toString(36).slice(2, 10)}`;
    const sealed = encryption.encrypt("project-signing-secret", credentialAad(orgId, id));
    await sql`
      INSERT INTO organization_credentials (
        id, org_id, family, provider_key, kind, name, normalized_name, is_default,
        provider_config, client_secret_ciphertext, client_secret_iv, client_secret_tag,
        key_version, secret_version, verification_status
      ) VALUES (
        ${id}, ${orgId}, 'provider', 'livekit', 'api_key',
        ${`LiveKit ${id}`}, ${`livekit ${id}`}, true,
        ${sql.json({ url, apiKey: "APIorgkey" })},
        ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion},
        1, 'unverified'
      )
    `;
    return id;
  };

  const registerNumber = async (orgId: string, e164: string): Promise<string> => {
    const id = `pn_sip${Math.random().toString(36).slice(2, 10)}`;
    const sealed = encryption.encrypt(
      JSON.stringify({ accountSid: "AC00000000000000000000000000000001", authToken: "12345678901234567890123456789012" }),
      phoneNumberSecretAad(orgId, id),
    );
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status,
                                 provider_secret_ciphertext, provider_secret_iv,
                                 provider_secret_tag, provider_secret_key_version)
      VALUES (${id}, ${orgId}, 'twilio', ${e164}, 'Line', 'requires_setup',
              ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    carrier.numbers.set(e164, {
      sid: `PN${id}`,
      // The state an imported number arrives in: pointing at whoever configured it last.
      voiceUrl: "https://previous-vendor.example/voice",
      voiceMethod: "POST",
      voiceFallbackUrl: "",
      voiceFallbackMethod: "POST",
      statusCallback: "",
      statusCallbackMethod: "POST",
      voiceApplicationSid: "",
      trunkSid: "",
    });
    return id;
  };

  const bindingRow = async (id: string) => {
    const [row] = await sql<Array<Record<string, any>>>`
      SELECT * FROM livekit_sip_bindings WHERE id = ${id}
    `;
    return row;
  };

  /** The deployment project's binding, which every admission fixture here freezes. */
  const platformBindingId = async (): Promise<string> => {
    const [row] = await sql<Array<{ id: string }>>`
      SELECT id FROM livekit_sip_bindings
       WHERE project_source = 'platform' AND retired_at IS NULL
    `;
    return row!.id;
  };

  const liveBindingForOrg = async (orgId: string) => {
    const [row] = await sql<Array<Record<string, any>>>`
      SELECT * FROM livekit_sip_bindings WHERE org_id = ${orgId} AND retired_at IS NULL
    `;
    return row;
  };

  /** Bindings are keyed by SERVER, so this -- not the organization -- is the identity. */
  const liveBindingForUrl = async (url: string) => {
    const [row] = await sql<Array<Record<string, any>>>`
      SELECT * FROM livekit_sip_bindings WHERE project_server_url = ${url} AND retired_at IS NULL
    `;
    return row;
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    encryption = app.get(EncryptionService);
    bindings = app.get(LiveKitSipBindingService);
    provisioning = app.get(TelephonyProvisioningService);
    deprovisioning = app.get(TelephonyDeprovisioningService);
    carriers = app.get(CarrierNumberProvisioningService);

    /**
     * Only the transport-level client is replaced, never the resolution in front of it.
     *
     * The stub still runs `forFrozenProject` first, exactly as the real factory does, so every
     * way an account can become unusable -- deleted, revoked, undecryptable, moved, unserved --
     * still fails here rather than being bypassed by the fake. A stub that skipped it would
     * have made the whole class of "silently fell back to another project" bugs untestable.
     *
     * The fake project is keyed by server url, so a binding provisioned into P1 physically
     * cannot appear in P2 -- the isolation claim itself, not an assertion about it.
     */
    const resolver = app.get(LiveKitProjectResolver);
    resolveProjectThenFake = async (binding) => {
      await resolver.forFrozenProject(binding.orgId ?? "", {
        serverUrl: binding.projectServerUrl,
        source: binding.projectSource,
        credentialId: binding.projectCredentialId,
      });
      return adminFor(projectFor(binding.projectServerUrl));
    };
    const adminFactory = app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>;
    adminFactory.forBinding = (binding: SipBindingIdentity) => resolveProjectThenFake(binding);
    carriers.admins = () => carrier.port();

    const owner = await signup(app, "sip-owner@example.com", "SIP Org");
    const [org] = await sql<{ id: string }[]>`SELECT id FROM organizations ORDER BY created_at LIMIT 1`;
    platformOrgId = org!.id;
    expect(owner.cookie).toBeTruthy();
    platformCookie = owner.cookie;
    platformNumberId = await registerNumber(platformOrgId, "+14155551001");
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  beforeEach(() => {
    carrier.refuse = "none";
  });

  describe("one trunk and one rule per project, created once", () => {
    it("provisions a binding and marks it ready only with both remote objects", async () => {
      const outcome = await provisioning.provisionNumber(platformOrgId, platformNumberId);
      expect(outcome.sip).toBe("ready");
      expect(outcome.carrier).toBe("ready");
      expect(outcome.ready).toBe(true);

      const project = projectFor("wss://platform.livekit.cloud");
      expect(project.trunks.size).toBe(1);
      expect(project.rules.size).toBe(1);

      const [row] = await sql<Array<Record<string, any>>>`
        SELECT * FROM livekit_sip_bindings WHERE project_source = 'platform' AND retired_at IS NULL
      `;
      expect(row!.status).toBe("ready");
      expect(row!.remote_inbound_trunk_id).toBeTruthy();
      expect(row!.remote_dispatch_rule_id).toBeTruthy();
      // `ready` is evidence, not intent: the database refuses the row unless the observation
      // equals what was wanted.
      expect(row!.observed_revision).toBe(row!.desired_revision);
    });

    it("reuses the same trunk and rule for a second number on the same project", async () => {
      const second = await registerNumber(platformOrgId, "+14155551002");
      const outcome = await provisioning.provisionNumber(platformOrgId, second);
      expect(outcome.ready).toBe(true);

      const project = projectFor("wss://platform.livekit.cloud");
      // The whole point. A trunk or a rule per call -- or per number -- is what LiveKit warns
      // against, and a second wildcard trunk would break every inbound call in the project.
      expect(project.trunks.size).toBe(1);
      expect(project.rules.size).toBe(1);
      expect(project.createdTrunks).toBe(1);
      expect(project.createdRules).toBe(1);
    });

    it("scopes the dispatch rule to exactly this binding's trunk", async () => {
      const project = projectFor("wss://platform.livekit.cloud");
      const rule = [...project.rules.values()][0]!;
      const trunk = [...project.trunks.values()][0]!;
      // An unscoped rule is a project-wide wildcard: it would answer calls arriving on another
      // tenant's trunk.
      expect(rule.trunkIds).toEqual([trunk.id]);
    });

    it("asks for a wildcard trunk and a deterministic callee rule", async () => {
      const project = projectFor("wss://platform.livekit.cloud");
      const trunk = [...project.trunks.values()][0]!;
      const rule = [...project.rules.values()][0]!;
      expect(trunk.spec.trunk.numbers).toEqual([]);
      expect(rule.spec.dispatchRule.type).toBe("callee");
      expect(rule.spec.dispatchRule.roomPrefix).toBe("");
      expect(rule.spec.dispatchRule.randomize).toBe(false);
    });
  });

  describe("recovering from a crash between creating a trunk and recording it", () => {
    it("adopts the trunk it already created instead of creating a second", async () => {
      const owner = await signup(app, "sip-crash@example.com", "Crash Org");
      expect(owner.cookie).toBeTruthy();
      const [org] = await sql<{ id: string }[]>`
        SELECT id FROM organizations WHERE name = 'Crash Org' LIMIT 1
      `;
      const orgId = org!.id;
      await storeOrganizationProject(orgId, "wss://p1.livekit.cloud");
      const numberId = await registerNumber(orgId, "+14155551010");

      const project = projectFor("wss://p1.livekit.cloud");
      project.loseNextTrunkResponse = true;

      const first = await provisioning.provisionNumber(orgId, numberId);
      expect(first.ready).toBe(true);

      // One trunk exists and one create was issued. Without adoption by ownership metadata the
      // retry would have created a second, which the project refuses -- and if it did not,
      // every inbound call would fail with "Multiple default SIP Trunks matched".
      expect(project.trunks.size).toBe(1);
      expect(project.createdTrunks).toBe(1);
    });

    it("reconstructs entirely from PostgreSQL and provider truth on a later pass", async () => {
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT * FROM livekit_sip_bindings WHERE project_server_url = 'wss://p1.livekit.cloud'
      `;
      const project = projectFor("wss://p1.livekit.cloud");
      const trunksBefore = project.trunks.size;
      const rulesBefore = project.rules.size;

      // Forget the remote ids entirely, as a restart mid-provision would.
      await sql`
        UPDATE livekit_sip_bindings
           SET remote_inbound_trunk_id = NULL, remote_dispatch_rule_id = NULL,
               observed_revision = NULL, status = 'pending'
         WHERE id = ${row!.id}
      `;

      const applied = await bindings.apply(row!.id);
      expect(applied.kind).toBe("ready");
      expect(project.trunks.size).toBe(trunksBefore);
      expect(project.rules.size).toBe(rulesBefore);

      const after = await bindingRow(row!.id);
      expect(after!.remote_inbound_trunk_id).toBeTruthy();
      expect(after!.remote_dispatch_rule_id).toBeTruthy();
    });
  });

  describe("tenancy", () => {
    it("never provisions a number's project into a different project", async () => {
      const owner = await signup(app, "sip-p2@example.com", "P2 Org");
      expect(owner.cookie).toBeTruthy();
      const [org] = await sql<{ id: string }[]>`
        SELECT id FROM organizations WHERE name = 'P2 Org' LIMIT 1
      `;
      const orgId = org!.id;
      await storeOrganizationProject(orgId, "wss://p2.livekit.cloud");
      const numberId = await registerNumber(orgId, "+14155551020");

      const before = projectFor("wss://p1.livekit.cloud").trunks.size;
      const outcome = await provisioning.provisionNumber(orgId, numberId);
      expect(outcome.ready).toBe(true);

      expect(projectFor("wss://p2.livekit.cloud").trunks.size).toBe(1);
      // P1 is untouched. A factory keyed on anything but the binding's own project identity
      // would have created this organization's trunk in somebody else's project.
      expect(projectFor("wss://p1.livekit.cloud").trunks.size).toBe(before);

      const binding = await liveBindingForOrg(orgId);
      expect(binding!.project_server_url).toBe("wss://p2.livekit.cloud");
    });

    it("gives two organizations different bindings and different SIP credentials", async () => {
      const [rows] = [await sql<Array<Record<string, any>>>`
        SELECT id, sip_username, sip_password_ciphertext, project_server_url
          FROM livekit_sip_bindings WHERE retired_at IS NULL
      `];
      expect(rows.length).toBeGreaterThanOrEqual(3);
      const usernames = new Set(rows.map((row) => row.sip_username));
      const ciphertexts = new Set(rows.map((row) => row.sip_password_ciphertext));
      // Neither is derived from the other, so one tenant's binding can never present another's
      // credential -- and a leaked one is scoped to its own project.
      expect(usernames.size).toBe(rows.length);
      expect(ciphertexts.size).toBe(rows.length);
    });

    it("refuses a second live binding for one project", async () => {
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT * FROM livekit_sip_bindings WHERE project_source = 'platform' AND retired_at IS NULL
      `;
      // The structural expression of LiveKit's own constraint. Two live bindings for one
      // project mean two wildcard trunks, which fails every inbound call in it.
      await expect(sql`
        INSERT INTO livekit_sip_bindings (
          id, org_id, project_source, project_credential_id, project_server_url,
          sip_endpoint_host, sip_username, sip_password_ciphertext, sip_password_iv,
          sip_password_tag, sip_password_key_version, desired_revision, status
        ) VALUES (
          'lksip_duplicate', NULL, 'platform', NULL, ${row!.project_server_url},
          'platform.sip.livekit.cloud', 'acalys-duplicate', 'c', 'i', 't', 1, 'rev', 'pending'
        )
      `).rejects.toThrow();
    });
  });

  describe("a project a call already froze", () => {
    it("stops choosing the previous binding, and keeps it resolvable by id", async () => {
      const owner = await signup(app, "sip-move@example.com", "Move Org");
      expect(owner.cookie).toBeTruthy();
      const [org] = await sql<{ id: string }[]>`
        SELECT id FROM organizations WHERE name = 'Move Org' LIMIT 1
      `;
      const orgId = org!.id;
      const firstCredential = await storeOrganizationProject(orgId, "wss://acme.livekit.cloud");
      const numberId = await registerNumber(orgId, "+14155551030");
      await provisioning.provisionNumber(orgId, numberId);
      const original = await liveBindingForOrg(orgId);
      expect(original!.status).toBe("ready");

      // The organization moves to a different project.
      await sql`UPDATE organization_credentials SET is_default = false WHERE id = ${firstCredential}`;
      await storeOrganizationProject(orgId, "wss://shared.livekit.cloud");
      await provisioning.provisionNumber(orgId, numberId);

      // The organization's NEW calls resolve the new project's binding.
      const current = await bindings.eligibleBindingForNewCall(orgId);
      expect(current!.id).not.toBe(original!.id);
      expect(current!.projectServerUrl).toBe("wss://shared.livekit.cloud");

      /**
       * The old binding is untouched -- not retired, not deleted.
       *
       * Bindings are keyed by LiveKit server, so this one may still be carrying another
       * organization's calls on the same project. Standing it down because THIS tenant moved
       * would take that tenant's trunk with it. It simply stops being chosen, which is all the
       * move requires.
       */
      const previous = await bindingRow(original!.id);
      expect(previous).toBeTruthy();
      expect(previous!.retired_at).toBeNull();

      // A call that froze it still resolves it by id, with its own credential and its own
      // project -- never the organization's new one.
      const frozen = await bindings.usableForFrozenCall(original!.id);
      expect(frozen!.projectServerUrl).toBe("wss://acme.livekit.cloud");
      expect(frozen!.sipUsername).toBe(original!.sip_username);
    });

    it("never provisions a revoked binding's project into somebody else's", async () => {
      const owner = await signup(app, "sip-revoked@example.com", "Revoked Org");
      expect(owner.cookie).toBeTruthy();
      const [org] = await sql<{ id: string }[]>`
        SELECT id FROM organizations WHERE name = 'Revoked Org' LIMIT 1
      `;
      const orgId = org!.id;
      // A project no other test provisions into: bindings are keyed by SERVER, so revoking a
      // credential on a shared URL would stand down a binding another test still depends on.
      const credential = await storeOrganizationProject(orgId, "wss://revoked.livekit.cloud");
      const numberId = await registerNumber(orgId, "+14155551040");
      await provisioning.provisionNumber(orgId, numberId);
      const binding = await liveBindingForUrl("wss://revoked.livekit.cloud");
      expect(binding!.org_id).toBe(orgId);

      const platform = projectFor("wss://platform.livekit.cloud");
      const platformTrunksBefore = platform.trunks.size;
      const platformCreatesBefore = platform.createdTrunks;

      // The credential that administers this binding is revoked.
      await sql`UPDATE organization_credentials SET deleted_at = clock_timestamp() WHERE id = ${credential}`;

      /**
       * The binding fails. It does NOT quietly provision itself into the deployment's project.
       *
       * That is the whole guarantee: a trunk created in the wrong project would be signed with
       * a key that has no authority over this organization's calls, and the visible symptom
       * would be a caller who connects to nothing rather than an error anyone can read.
       */
      const applied = await bindings.apply(binding!.id);
      expect(applied.kind).toBe("failed");
      expect(platform.trunks.size).toBe(platformTrunksBefore);
      expect(platform.createdTrunks).toBe(platformCreatesBefore);

      /**
       * And a call that froze it is now refused outright, rather than carried anywhere.
       *
       * This is the fail-closed half of the same rule. The binding's administering credential
       * is gone, so it cannot carry a call -- and the one thing that must never happen is
       * answering through whatever project the organization has moved to since. `null` is the
       * only correct answer; a fallback would put a caller in a room signed by a key with no
       * authority over it, and the visible symptom would be silence rather than an error.
       */
      expect(await bindings.usableForFrozenCall(binding!.id)).toBeNull();

      /**
       * New calls for this organization do move to the deployment's project, and that is
       * correct rather than a fallback: an organization with no LiveKit credential has always
       * used the deployment's project, for web Calls as much as for phone ones. What must
       * never happen is the FROZEN binding above resolving there, and it does not.
       */
      const current = await bindings.eligibleBindingForNewCall(orgId);
      expect(current!.projectSource).toBe("platform");
      expect(current!.id).not.toBe(binding!.id);
    });
  });

  describe("drift on the provider", () => {
    it("repairs a dispatch rule that lost its trunk scoping, and only then reports ready", async () => {
      const project = projectFor("wss://platform.livekit.cloud");
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT * FROM livekit_sip_bindings WHERE project_source = 'platform' AND retired_at IS NULL
      `;
      const rule = [...project.rules.values()][0]!;
      project.rules.set(rule.id, { ...rule, trunkIds: [] });

      const applied = await bindings.apply(row!.id);
      expect(applied.kind).toBe("ready");
      const repaired = [...project.rules.values()][0]!;
      expect(repaired.trunkIds).toEqual([[...project.trunks.values()][0]!.id]);
    });

    it("never stands a healthy binding down while it is being re-observed", async () => {
      /**
       * The reconciler runs on a timer and almost always finds nothing wrong.
       *
       * An earlier version marked the binding `provisioning` BEFORE looking, and because
       * `isReady()` reads that column, every routine sweep refused inbound calls with 503 for
       * the duration of two LiveKit round trips. A healthy deployment would have dropped calls
       * on a schedule, and nothing in a test that only checked the final state would have
       * noticed. So the status is sampled from INSIDE the pass.
       */
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT * FROM livekit_sip_bindings WHERE project_source = 'platform' AND retired_at IS NULL
      `;
      expect(row!.status).toBe("ready");

      const seen: string[] = [];
      const adminFactory = app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>;
      const original = adminFactory.forBinding;
      adminFactory.forBinding = async (binding: SipBindingIdentity) => {
        const port = await resolveProjectThenFake(binding);
        return {
          ...port,
          observe: async (bindingId: string) => {
            const [current] = await sql<Array<Record<string, any>>>`
              SELECT status FROM livekit_sip_bindings WHERE id = ${bindingId}
            `;
            seen.push(current!.status);
            return port.observe(bindingId);
          },
        };
      };
      try {
        expect((await bindings.apply(row!.id)).kind).toBe("ready");
      } finally {
        adminFactory.forBinding = original;
      }

      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((status) => status === "ready")).toBe(true);
      // And a caller could have been answered at any point during it.
      expect(await bindings.eligibleBindingForNewCall(platformOrgId)).not.toBeNull();
    });

    it("records a binding as degraded, never ready, when it cannot be repaired", async () => {
      const project = projectFor("wss://platform.livekit.cloud");
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT * FROM livekit_sip_bindings WHERE project_source = 'platform' AND retired_at IS NULL
      `;
      // Break the rule first, so a repair is actually attempted...
      const drifted = [...project.rules.values()][0]!;
      project.rules.set(drifted.id, { ...drifted, trunkIds: [] });

      // ...and make every replacement come back wrong, so the repair cannot converge.
      const adminFactory = app.get(LiveKitSipAdminFactory) as unknown as Record<string, unknown>;
      const original = adminFactory.forBinding;
      adminFactory.forBinding = async (binding: SipBindingIdentity) => {
        const port = await resolveProjectThenFake(binding);
        return {
          ...port,
          createDispatchRule: async (spec: LiveKitSipDesiredSpec, trunkId: string) => {
            const id = project.createRule(spec, trunkId);
            const stored = project.rules.get(id)!;
            project.rules.set(id, { ...stored, trunkIds: ["ST_somebody_else"] });
            return { dispatchRuleId: id };
          },
        };
      };
      try {
        const applied = await bindings.apply(row!.id);
        expect(applied.kind).toBe("degraded");
        const after = await bindingRow(row!.id);
        expect(after!.status).toBe("degraded");
        expect(after!.observed_revision).toBeNull();
        expect(after!.failure_message).toContain("rule_trunk_scope");
        // And nothing can read it as ready.
        expect(await bindings.eligibleBindingForNewCall(platformOrgId)).toBeNull();
      } finally {
        adminFactory.forBinding = original;
      }
      // Left repairable: the next pass rebuilds the rule correctly.
      project.rules.clear();
      expect((await bindings.apply(row!.id)).kind).toBe("ready");
    });

    it("marks a binding failed rather than ready when the project cannot be reached", async () => {
      const project = projectFor("wss://platform.livekit.cloud");
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT * FROM livekit_sip_bindings WHERE project_source = 'platform' AND retired_at IS NULL
      `;
      project.unreachable = true;
      try {
        const applied = await bindings.apply(row!.id);
        expect(applied.kind).toBe("failed");
        const after = await bindingRow(row!.id);
        expect(after!.status).toBe("failed");
        expect(after!.observed_revision).toBeNull();
      } finally {
        project.unreachable = false;
      }
      expect((await bindings.apply(row!.id)).kind).toBe("ready");
    });
  });

  describe("the carrier half of readiness", () => {
    it("never sends a historical unsupported carrier row through the Twilio adapter", async () => {
      // Vonage and Telnyx: supported now, but only through a carrier account -- a legacy
      // per-number envelope has no reader, so it cannot be used for anything.
      for (const [provider, number, code] of [
        ["vonage", "+14155551049", "carrier_credentials_undecryptable"],
        ["telnyx", "+14155551048", "carrier_credentials_undecryptable"],
      ] as const) {
        const id = "pn_legacy_carrier_" + Math.random().toString(36).slice(2, 8);
        const sealed = encryption.encrypt(
          JSON.stringify({ apiKey: `historical-${provider}-key` }),
          phoneNumberSecretAad(platformOrgId, id),
        );
        await sql`
          INSERT INTO phone_numbers (
            id, org_id, provider, number, name, registration_status,
            provider_secret_ciphertext, provider_secret_iv, provider_secret_tag,
            provider_secret_key_version
          ) VALUES (
            ${id}, ${platformOrgId}, ${provider}, ${number}, 'Historical carrier',
            'requires_setup', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag},
            ${sealed.keyVersion}
          )
        `;
        let adapterBuilt = false;
        const originalAdmins = carriers.admins;
        const originalApplicationNumbers = carriers.applicationNumbers;
        carriers.admins = () => {
          adapterBuilt = true;
          return carrier.port();
        };
        carriers.applicationNumbers = () => {
          adapterBuilt = true;
          throw new Error("no adapter may be built for an unreadable credential");
        };
        try {
          expect(await carriers.provision(platformOrgId, id), provider).toEqual({ kind: "failed", phoneNumberId: id, code });
          expect(adapterBuilt, provider).toBe(false);
        } finally {
          carriers.admins = originalAdmins;
          carriers.applicationNumbers = originalApplicationNumbers;
        }
      }
    });

    it("rewrites a number that still points at a previous vendor", async () => {
      const record = carrier.numbers.get("+14155551001")!;
      expect(record.voiceUrl).toContain("carrier.acalys.test/carrier/twilio/voice/");
      expect(record.statusCallback).toContain("carrier.acalys.test/carrier/twilio/status/");
      // Without this the 503 readiness boundary defers nothing: Twilio's default retry policy
      // is connection failures only.
      expect(record.voiceUrl).toContain("rp=5xx");
      expect(await carriers.isCarrierReady(platformOrgId, platformNumberId)).toBe(true);
    });

    it("reports requires_setup, not ready, when the credential cannot configure the number", async () => {
      const owner = await signup(app, "sip-denied@example.com", "Denied Org");
      expect(owner.cookie).toBeTruthy();
      const [org] = await sql<{ id: string }[]>`
        SELECT id FROM organizations WHERE name = 'Denied Org' LIMIT 1
      `;
      const orgId = org!.id;
      const numberId = await registerNumber(orgId, "+14155551050");
      carrier.refuse = "permission";

      const outcome = await provisioning.provisionNumber(orgId, numberId);
      // The LiveKit half succeeded and the number is still not usable. Readiness is a
      // conjunction, and reporting the SIP half as the answer would tell a customer their line
      // is live while the carrier delivers their calls somewhere else.
      expect(outcome.sip).toBe("ready");
      expect(outcome.carrier).toBe("requires_setup");
      expect(outcome.ready).toBe(false);
      // Not retryable: the next identical attempt is refused identically.
      expect(outcome.retryable).toBe(false);

      const [row] = await sql<Array<Record<string, any>>>`
        SELECT carrier_provisioning_status, carrier_failure_code, carrier_observed_revision
          FROM phone_numbers WHERE id = ${numberId}
      `;
      expect(row!.carrier_provisioning_status).toBe("requires_setup");
      expect(row!.carrier_failure_code).toBe("carrier_permission_denied");
      expect(row!.carrier_observed_revision).toBeNull();
      expect(await carriers.isCarrierReady(orgId, numberId)).toBe(false);
    });

    it("refuses to call a number ready while an application or trunk overrides its voice URL", async () => {
      const owner = await signup(app, "sip-app@example.com", "App Org");
      expect(owner.cookie).toBeTruthy();
      const [org] = await sql<{ id: string }[]>`
        SELECT id FROM organizations WHERE name = 'App Org' LIMIT 1
      `;
      const orgId = org!.id;
      const numberId = await registerNumber(orgId, "+14155551060");
      // The number reads back with a perfectly correct voice URL and still never calls it.
      const record = carrier.numbers.get("+14155551060")!;
      carrier.numbers.set("+14155551060", { ...record, voiceApplicationSid: "AP123" });

      const adminWithStickyApplication: CarrierNumberAdminPort = {
        observe: async (number) => carrier.numbers.get(number) ?? null,
        apply: async (sid, desired) => {
          for (const [number, current] of carrier.numbers) {
            if (current.sid !== sid) continue;
            // The account cannot clear the application: the write succeeds and the field stays.
            carrier.numbers.set(number, {
              ...current,
              voiceUrl: desired.voiceUrl,
              statusCallback: desired.statusCallback,
              voiceApplicationSid: "AP123",
            });
          }
        },
      };
      const originalAdmins = carriers.admins;
      carriers.admins = () => adminWithStickyApplication;
      try {
        const outcome = await provisioning.provisionNumber(orgId, numberId);
        expect(outcome.carrier).toBe("requires_setup");
        expect(outcome.code).toContain("voice_application_overrides_url");
      } finally {
        carriers.admins = originalAdmins;
      }
      expect(await carriers.isCarrierReady(orgId, numberId)).toBe(false);
    });

    it("stops calling a number ready once its observation is for a different webhook", async () => {
      /**
       * What a moved deployment leaves behind.
       *
       * The row still says `ready`, and its stored revision was measured against a webhook URL
       * this deployment no longer claims. `isCarrierReady` RECOMPUTES the revision it expects
       * rather than trusting the status column, so a stale observation cannot vouch for a
       * number whose carrier is now calling somewhere else. Written directly because the
       * environment is read once per process; the row is the state the move produces.
       */
      const [before] = await sql<Array<Record<string, any>>>`
        SELECT carrier_desired_revision, carrier_observed_revision
          FROM phone_numbers WHERE id = ${platformNumberId}
      `;
      const stale = "0".repeat(64);
      await sql`
        UPDATE phone_numbers
           SET carrier_desired_revision = ${stale}, carrier_observed_revision = ${stale}
         WHERE id = ${platformNumberId}
      `;
      try {
        expect(await carriers.isCarrierReady(platformOrgId, platformNumberId)).toBe(false);
      } finally {
        await sql`
          UPDATE phone_numbers
             SET carrier_desired_revision = ${before!.carrier_desired_revision},
                 carrier_observed_revision = ${before!.carrier_observed_revision}
           WHERE id = ${platformNumberId}
        `;
      }
      expect(await carriers.isCarrierReady(platformOrgId, platformNumberId)).toBe(true);
    });
  });

  describe("durable teardown before credential erasure", () => {
    const requestDelete = (cookie: string, phoneNumberId: string) => app.getHttpAdapter().getInstance().inject({
      method: "DELETE",
      url: `/dashboard/v1/phone-numbers/${phoneNumberId}`,
      headers: { cookie, "if-match": '"1"' },
    });

    it("does not clear a previous vendor when a number is deleted before provisioning", async () => {
      const numberId = await registerNumber(platformOrgId, "+14155551079");
      const before = { ...carrier.numbers.get("+14155551079")! };
      expect((await requestDelete(platformCookie, numberId)).statusCode).toBe(204);

      await app.get(TelephonyMaintenanceConsumer).runOnce("telephony-delete-unprovisioned");

      expect(carrier.numbers.get("+14155551079")).toEqual(before);
      const [done] = await sql<Array<Record<string, any>>>`
        SELECT provider_secret_ciphertext, deprovisioned_at FROM phone_numbers WHERE id = ${numberId}
      `;
      expect(done!.provider_secret_ciphertext).toBeNull();
      expect(done!.deprovisioned_at).not.toBeNull();
    });

    it("uses frozen route ownership after the deployment public URL changes", async () => {
      const numberId = await registerNumber(platformOrgId, "+14155551083");
      expect((await provisioning.provisionNumber(platformOrgId, numberId)).ready).toBe(true);
      const oldVoice = `https://old-deployment.example/carrier/twilio/voice/${numberId}#rp=5xx,ct,rt&rc=2&ct=5000&rt=15000`;
      const oldStatus = `https://old-deployment.example/carrier/twilio/status/${numberId}#rp=5xx,ct,rt&rc=2&ct=5000&rt=15000`;
      const observed = carrier.numbers.get("+14155551083")!;
      carrier.numbers.set("+14155551083", {
        ...observed,
        voiceUrl: oldVoice,
        statusCallback: oldStatus,
      });
      // Simulate a number that the previous deployment read back before the configured public
      // base URL rotated. The exact frozen URLs, not today's environment, prove ownership.
      await sql`
        UPDATE phone_numbers
           SET carrier_owned_voice_url = ${oldVoice},
               carrier_owned_status_callback = ${oldStatus}
         WHERE id = ${numberId}
      `;

      expect((await requestDelete(platformCookie, numberId)).statusCode).toBe(204);
      await app.get(TelephonyMaintenanceConsumer).runOnce("telephony-delete-old-base-url");

      expect(carrier.numbers.get("+14155551083")).toMatchObject({
        voiceUrl: "",
        statusCallback: "",
      });
      const [done] = await sql<Array<Record<string, any>>>`
        SELECT provider_secret_ciphertext, deprovisioned_at FROM phone_numbers WHERE id = ${numberId}
      `;
      expect(done).toMatchObject({ provider_secret_ciphertext: null });
      expect(done!.deprovisioned_at).not.toBeNull();
    });

    it("clears carrier routing but retains a LiveKit binding another number still uses", async () => {
      const numberId = await registerNumber(platformOrgId, "+14155551080");
      expect((await provisioning.provisionNumber(platformOrgId, numberId)).ready).toBe(true);
      const bindingId = await platformBindingId();
      const response = await requestDelete(platformCookie, numberId);
      expect(response.statusCode, response.body).toBe(204);

      const [pending] = await sql<Array<Record<string, any>>>`
        SELECT provider_secret_ciphertext, deletion_requested_at, deprovisioned_at
          FROM phone_numbers WHERE id = ${numberId}
      `;
      expect(pending!.provider_secret_ciphertext).toBeTruthy();
      expect(pending!.deletion_requested_at).not.toBeNull();
      expect(pending!.deprovisioned_at).toBeNull();

      await app.get(TelephonyMaintenanceConsumer).runOnce("telephony-delete-shared");

      const released = carrier.numbers.get("+14155551080")!;
      expect(released).toMatchObject({ voiceUrl: "", statusCallback: "", voiceApplicationSid: "", trunkSid: "" });
      const [done] = await sql<Array<Record<string, any>>>`
        SELECT provider_secret_ciphertext, deprovisioned_at FROM phone_numbers WHERE id = ${numberId}
      `;
      expect(done!.provider_secret_ciphertext).toBeNull();
      expect(done!.deprovisioned_at).not.toBeNull();
      const binding = await bindingRow(bindingId);
      expect(binding!.status).toBe("ready");
      expect(projectFor("wss://platform.livekit.cloud").trunks.size).toBe(1);
      expect(projectFor("wss://platform.livekit.cloud").rules.size).toBe(1);
    });

    it("deletes the rule then trunk when the final number leaves an isolated project", async () => {
      const owner = await signup(app, "sip-delete-last@example.com", "Delete Last Org");
      const [org] = await sql<{ id: string }[]>`
        SELECT id FROM organizations WHERE name = 'Delete Last Org' LIMIT 1
      `;
      const orgId = org!.id;
      const projectUrl = "wss://rotate.livekit.cloud";
      await storeOrganizationProject(orgId, projectUrl);
      const numberId = await registerNumber(orgId, "+14155551081");
      const provisioned = await provisioning.provisionNumber(orgId, numberId);
      expect(provisioned.ready, JSON.stringify(provisioned)).toBe(true);
      const binding = await liveBindingForOrg(orgId);
      expect(binding).toBeTruthy();

      const response = await requestDelete(owner.cookie, numberId);
      expect(response.statusCode, response.body).toBe(204);
      await app.get(TelephonyMaintenanceConsumer).runOnce("telephony-delete-last");

      expect(projectFor(projectUrl).rules.size).toBe(0);
      expect(projectFor(projectUrl).trunks.size).toBe(0);
      const retired = await bindingRow(binding!.id);
      expect(retired).toMatchObject({ status: "deleted", remote_inbound_trunk_id: null, remote_dispatch_rule_id: null });
      expect(retired!.retired_at).not.toBeNull();
      const [number] = await sql<Array<Record<string, any>>>`
        SELECT provider_secret_ciphertext, deprovisioned_at FROM phone_numbers WHERE id = ${numberId}
      `;
      expect(number!.provider_secret_ciphertext).toBeNull();
      expect(number!.deprovisioned_at).not.toBeNull();
    });

    it("retires a final binding during a live call and the sweep deletes it after drain", async () => {
      const owner = await signup(app, "sip-delete-after-drain@example.com", "Delete After Drain Org");
      const [org] = await sql<{ id: string }[]>`
        SELECT id FROM organizations WHERE name = 'Delete After Drain Org' LIMIT 1
      `;
      const orgId = org!.id;
      const projectUrl = "wss://crashed.livekit.cloud";
      await storeOrganizationProject(orgId, projectUrl);
      const numberId = await registerNumber(orgId, "+14155551084");
      expect((await provisioning.provisionNumber(orgId, numberId)).ready).toBe(true);
      const binding = await liveBindingForOrg(orgId);
      expect(binding).toBeTruthy();
      await sql`
        INSERT INTO inbound_call_admissions (
          id, provider, provider_call_id, state, org_id, phone_number_id, call_id,
          sip_binding_id, admitted_at
        )
        VALUES (
          'inadm_delete_drain', 'twilio', 'CA_delete_drain', 'admitted',
          ${orgId}, ${numberId}, 'call_delete_drain', ${binding!.id}, clock_timestamp()
        )
      `;

      expect((await requestDelete(owner.cookie, numberId)).statusCode).toBe(204);
      await app.get(TelephonyMaintenanceConsumer).runOnce("telephony-delete-during-call");

      const retained = await bindingRow(binding!.id);
      expect(retained).toMatchObject({ status: "delete_pending" });
      expect(retained!.retired_at).not.toBeNull();
      expect(projectFor(projectUrl).trunks.size).toBe(1);
      expect(projectFor(projectUrl).rules.size).toBe(1);

      await sql`
        UPDATE inbound_call_admissions
           SET state = 'answer_requested',
               answer_requested_at = clock_timestamp(),
               updated_at = clock_timestamp()
         WHERE id = 'inadm_delete_drain'
      `;
      await sql`
        UPDATE inbound_call_admissions
           SET state = 'answer_failed',
               failure_code = 'test_call_drained',
               updated_at = clock_timestamp()
         WHERE id = 'inadm_delete_drain'
      `;
      await sql`
        UPDATE livekit_sip_bindings
           SET last_reconciled_at = NULL
         WHERE id = ${binding!.id}
      `;
      await app.get(TelephonyMaintenanceConsumer).runOnce("telephony-delete-after-call");

      expect(projectFor(projectUrl).rules.size).toBe(0);
      expect(projectFor(projectUrl).trunks.size).toBe(0);
      expect(await bindingRow(binding!.id)).toMatchObject({ status: "deleted" });
    });

    it("retains the credential when the carrier refuses teardown", async () => {
      const owner = await signup(app, "sip-delete-denied@example.com", "Delete Denied Org");
      const [org] = await sql<{ id: string }[]>`
        SELECT id FROM organizations WHERE name = 'Delete Denied Org' LIMIT 1
      `;
      const numberId = await registerNumber(org!.id, "+14155551082");
      expect((await provisioning.provisionNumber(org!.id, numberId)).ready).toBe(true);
      expect((await requestDelete(owner.cookie, numberId)).statusCode).toBe(204);

      carrier.refuse = "permission";
      await app.get(TelephonyMaintenanceConsumer).runOnce("telephony-delete-denied");
      const [blocked] = await sql<Array<Record<string, any>>>`
        SELECT provider_secret_ciphertext, deprovisioned_at FROM phone_numbers WHERE id = ${numberId}
      `;
      expect(blocked!.provider_secret_ciphertext).toBeTruthy();
      expect(blocked!.deprovisioned_at).toBeNull();
      const [job] = await sql<Array<Record<string, any>>>`
        SELECT state, last_error_code FROM durable_jobs
         WHERE kind = 'telephony.number.deprovision' AND payload->>'phoneNumberId' = ${numberId}
      `;
      expect(job).toMatchObject({ state: "dead_letter", last_error_code: "carrier_release_permission_denied" });

      carrier.refuse = "none";
      expect((await deprovisioning.deprovisionNumber(org!.id, numberId)).kind).toBe("complete");
    });
  });

  describe("the number lifecycle (0139)", () => {
    const http = () => app.getHttpAdapter().getInstance();
    const lifecycleOf = async (id: string) => {
      const [row] = await sql<Array<{ lifecycle: string; release_failure_code: string | null }>>`
        SELECT lifecycle, release_failure_code FROM phone_numbers WHERE id = ${id}
      `;
      return row!;
    };
    const transitions = async (id: string) => sql<Array<Record<string, any>>>`
      SELECT from_state, to_state, code, relayed_at FROM phone_number_lifecycle_transitions
       WHERE phone_number_id = ${id} ORDER BY id
    `;

    it("names every state from registration to release, records each change once, and relays it", async () => {
      const owner = await signup(app, "lifecycle-owner@example.com", "Lifecycle Org");
      const [org] = await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Lifecycle Org' LIMIT 1`;
      const orgId = org!.id;
      const numberId = await registerNumber(orgId, "+14155551091");
      expect((await lifecycleOf(numberId)).lifecycle).toBe("connecting");

      expect((await provisioning.provisionNumber(orgId, numberId)).ready).toBe(true);
      expect((await lifecycleOf(numberId)).lifecycle).toBe("active");

      const deleted = await http().inject({ method: "DELETE", url: `/dashboard/v1/phone-numbers/${numberId}`,
        headers: { cookie: owner.cookie, "if-match": '"1"' } });
      expect(deleted.statusCode).toBe(204);
      expect((await lifecycleOf(numberId)).lifecycle).toBe("releasing");

      // The carrier refuses: the release cannot finish, and the number says why.
      carrier.refuse = "permission";
      await app.get(TelephonyMaintenanceConsumer).runOnce("lifecycle-blocked");
      expect(await lifecycleOf(numberId)).toEqual({
        lifecycle: "release_blocked", release_failure_code: "carrier_release_permission_denied",
      });

      // Removed numbers stay out of the ordinary list, and appear only when asked for by name.
      const plain = json<{ items: Array<{ id: string }> }>(await http().inject({ method: "GET",
        url: "/dashboard/v1/phone-numbers", headers: { cookie: owner.cookie } }));
      expect(plain.items.map((item) => item.id)).not.toContain(numberId);
      const releasing = await http().inject({ method: "GET",
        url: "/dashboard/v1/phone-numbers?lifecycle=releasing,release_blocked", headers: { cookie: owner.cookie } });
      expect(releasing.statusCode).toBe(200);
      const listed = json<{ items: Array<Record<string, any>> }>(releasing).items.find((item) => item.id === numberId);
      expect(listed).toMatchObject({
        lifecycle: "release_blocked",
        release: { failureCode: "carrier_release_permission_denied", retryable: false },
      });
      expect(JSON.stringify(listed)).not.toContain("12345678901234567890123456789012");
      expect((await http().inject({ method: "GET", url: "/dashboard/v1/phone-numbers?lifecycle=released",
        headers: { cookie: owner.cookie } })).statusCode).toBe(422);

      // The owner fixes the cause and asks again: back to releasing, one new job, then released.
      carrier.refuse = "none";
      const retried = await http().inject({ method: "POST", url: `/dashboard/v1/phone-numbers/${numberId}/release-retry`,
        headers: { cookie: owner.cookie } });
      expect(retried.statusCode).toBe(202);
      expect(json<Record<string, any>>(retried)).toMatchObject({ lifecycle: "releasing", release: null });
      const again = await http().inject({ method: "POST", url: `/dashboard/v1/phone-numbers/${numberId}/release-retry`,
        headers: { cookie: owner.cookie } });
      expect(again.statusCode).toBe(409);
      expect(json<{ error: { code: string } }>(again).error.code).toBe("PHONE_NUMBER_RELEASE_NOT_BLOCKED");
      const [{ count }] = await sql<[{ count: number }]>`
        SELECT count(*)::int AS count FROM durable_jobs
         WHERE kind = 'telephony.number.deprovision' AND payload->>'phoneNumberId' = ${numberId}
           AND state = 'pending'
      `;
      expect(count).toBe(1);

      await app.get(TelephonyMaintenanceConsumer).runOnce("lifecycle-released");
      expect(await lifecycleOf(numberId)).toEqual({ lifecycle: "released", release_failure_code: null });

      const history = await transitions(numberId);
      const path = history.map((row) => `${row.from_state ?? "-"}>${row.to_state}`);
      expect(path[0]).toBe("->connecting");
      expect(path.slice(-4)).toEqual([
        "active>releasing", "releasing>release_blocked", "release_blocked>releasing", "releasing>released",
      ]);
      expect(path).toEqual(expect.arrayContaining(["connecting>active", "active>releasing",
        "releasing>release_blocked", "release_blocked>releasing", "releasing>released"]));
      expect(path.indexOf("releasing>release_blocked")).toBeLessThan(path.indexOf("release_blocked>releasing"));
      expect(path.at(-1)).toBe("releasing>released");
      expect(history.find((row) => row.to_state === "release_blocked")!.code).toBe("carrier_release_permission_denied");

      // Relay: one customer event and one audit row per transition, identifiers and codes only.
      await app.get(TelephonyMaintenanceConsumer).runOnce("lifecycle-relay");
      expect((await transitions(numberId)).every((row) => row.relayed_at !== null)).toBe(true);
      const events = await sql<Array<{ payload: Record<string, unknown> }>>`
        SELECT payload FROM outbox_events
         WHERE event_type = 'phone_number.lifecycle_changed' AND aggregate_id = ${numberId}
         ORDER BY (payload->>'sequence')::bigint
      `;
      expect(events.map((event) => `${event.payload.from ?? "-"}>${event.payload.to}`)).toEqual(path);
      for (const event of events) {
        expect(Object.keys(event.payload).sort()).toEqual(["code", "from", "id", "occurredAt", "sequence", "to"]);
        expect(JSON.stringify(event.payload)).not.toContain("+14155551091");
      }
      const [{ audits }] = await sql<[{ audits: number }]>`
        SELECT count(*)::int AS audits FROM audit_events
         WHERE action = 'phone_number.lifecycle_changed' AND resource_id = ${numberId}
      `;
      expect(audits).toBe(path.length);
      // Relaying twice emits nothing new.
      await app.get(TelephonyMaintenanceConsumer).runOnce("lifecycle-relay-again");
      const [{ total }] = await sql<[{ total: number }]>`
        SELECT count(*)::int AS total FROM outbox_events
         WHERE event_type = 'phone_number.lifecycle_changed' AND aggregate_id = ${numberId}
      `;
      expect(total).toBe(path.length);
    });

    it("refuses to retry a release that is not blocked, or a number of another organization", async () => {
      const owner = await signup(app, "lifecycle-other@example.com", "Lifecycle Other Org");
      const [org] = await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Lifecycle Other Org' LIMIT 1`;
      const live = await registerNumber(org!.id, "+14155551092");
      const foreign = await registerNumber(platformOrgId, "+14155551093");
      for (const id of [live, foreign, "pn_missing"]) {
        const response = await http().inject({ method: "POST", url: `/dashboard/v1/phone-numbers/${id}/release-retry`,
          headers: { cookie: owner.cookie } });
        expect(response.statusCode).toBe(404);
      }
    });

    it("holds the lifecycle invariants in the database itself", async () => {
      const numberId = await registerNumber(platformOrgId, "+14155551094");
      // Generated: no writer can set it.
      await expect(sql`UPDATE phone_numbers SET lifecycle = 'active' WHERE id = ${numberId}`).rejects.toThrow();
      // A release failure belongs only to an unfinished release.
      await expect(sql`
        UPDATE phone_numbers SET release_failure_code = 'x', release_failure_retryable = false WHERE id = ${numberId}
      `).rejects.toThrow(/phone_numbers_release_failure_chk/);
      await expect(sql`
        INSERT INTO phone_number_lifecycle_transitions (org_id, phone_number_id, from_state, to_state)
        VALUES (${platformOrgId}, ${numberId}, 'active', 'active')
      `).rejects.toThrow(/phone_number_lifecycle_transitions_states_chk/);
      // A released number stays released whatever else is written to it.
      await sql`UPDATE phone_numbers SET deleted_at = clock_timestamp(), deletion_requested_at = clock_timestamp(),
                 revision = revision + 1 WHERE id = ${numberId}`;
      await sql`UPDATE phone_numbers SET deprovisioned_at = clock_timestamp(), provider_secret_ciphertext = NULL,
                 provider_secret_iv = NULL, provider_secret_tag = NULL, provider_secret_key_version = NULL WHERE id = ${numberId}`;
      await sql`UPDATE phone_numbers SET carrier_provisioning_status = 'failed' WHERE id = ${numberId}`;
      expect((await lifecycleOf(numberId)).lifecycle).toBe("released");
      expect((await transitions(numberId)).map((row) => row.to_state)).toEqual(["connecting", "releasing", "released"]);
    });
  });

  describe("the number's SMS route (T7 slice 4a)", () => {
    const base = () => process.env.TELEPHONY_PUBLIC_BASE_URL!.replace(/\/+$/, "");
    const ours = (id: string) => `${base()}/carrier/twilio/sms/${id}`;
    const vendor = "https://previous-vendor.example/sms";
    const evidence = async (id: string) => {
      const [row] = await sql<Array<{ carrier_owned_sms_url: string | null; carrier_provisioning_status: string }>>`
        SELECT carrier_owned_sms_url, carrier_provisioning_status FROM phone_numbers WHERE id = ${id}`;
      return row!;
    };

    it("leaves a voice-only number's texts where they were", async () => {
      const id = await registerNumber(platformOrgId, "+14155551201");
      carrier.numbers.set("+14155551201", { ...carrier.numbers.get("+14155551201")!, smsUrl: vendor });
      expect((await provisioning.provisionNumber(platformOrgId, id)).ready).toBe(true);
      expect(carrier.numbers.get("+14155551201")!.smsUrl).toBe(vendor);
      expect((await evidence(id)).carrier_owned_sms_url).toBeNull();
    });

    it("takes a number's texts when SMS is on, gives back only its own when off, and calls stay ready throughout", async () => {
      const id = await registerNumber(platformOrgId, "+14155551202");
      await sql`UPDATE phone_numbers SET sms_enabled = true, revision = revision + 1 WHERE id = ${id}`;
      expect((await provisioning.provisionNumber(platformOrgId, id)).ready).toBe(true);
      expect(carrier.numbers.get("+14155551202")!.smsUrl).toBe(ours(id));
      expect(await evidence(id)).toEqual({ carrier_owned_sms_url: ours(id), carrier_provisioning_status: "ready" });
      // Voice readiness is judged by the voice revision alone: texts never make calls not-ready.
      expect(await carriers.isCarrierReady(platformOrgId, id)).toBe(true);

      await sql`UPDATE phone_numbers SET sms_enabled = false, revision = revision + 1 WHERE id = ${id}`;
      expect((await provisioning.provisionNumber(platformOrgId, id)).ready).toBe(true);
      expect(carrier.numbers.get("+14155551202")!.smsUrl).toBe("");
      expect((await evidence(id)).carrier_owned_sms_url).toBeNull();

      // Repointed elsewhere by its owner while SMS is off: never cleared again.
      carrier.numbers.set("+14155551202", { ...carrier.numbers.get("+14155551202")!, smsUrl: vendor });
      expect((await provisioning.provisionNumber(platformOrgId, id)).ready).toBe(true);
      expect(carrier.numbers.get("+14155551202")!.smsUrl).toBe(vendor);
    });

    it("clears its own SMS route at release, and nobody else's", async () => {
      const owner = await signup(app, "sms-release@example.com", "SMS Release Org");
      const [org] = await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'SMS Release Org' LIMIT 1`;
      const ownId = await registerNumber(org!.id, "+14155551203");
      await sql`UPDATE phone_numbers SET sms_enabled = true, revision = revision + 1 WHERE id = ${ownId}`;
      expect((await provisioning.provisionNumber(org!.id, ownId)).ready).toBe(true);
      const vendorId = await registerNumber(org!.id, "+14155551204");
      carrier.numbers.set("+14155551204", { ...carrier.numbers.get("+14155551204")!, smsUrl: vendor });
      expect((await provisioning.provisionNumber(org!.id, vendorId)).ready).toBe(true);

      for (const [id, revision] of [[ownId, 2], [vendorId, 1]] as const) {
        const removed = await app.getHttpAdapter().getInstance().inject({
          method: "DELETE", url: `/dashboard/v1/phone-numbers/${id}`, headers: { cookie: owner.cookie, "if-match": `"${revision}"` },
        });
        expect(removed.statusCode, removed.body).toBe(204);
      }
      await app.get(TelephonyMaintenanceConsumer).runOnce("sms-release");
      expect(carrier.numbers.get("+14155551203")!.smsUrl).toBe("");
      expect(carrier.numbers.get("+14155551204")!.smsUrl).toBe(vendor);
    });
  });

  describe("the worker that keeps all of this true", () => {
    it("enqueues provisioning atomically when a number is registered", async () => {
      const owner = await signup(app, "sip-worker@example.com", "Worker Org");
      const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
      const registered = await inject({
        method: "POST",
        url: "/dashboard/v1/phone-numbers",
        headers: { cookie: owner.cookie, "idempotency-key": `sip-worker-${Date.now()}` },
        payload: {
          provider: "twilio",
          number: "+14155551070",
          label: "Worker line",
          accountSid: "AC00000000000000000000000000000002",
          authToken: "22345678901234567890123456789012",
        },
      });
      expect(registered.statusCode).toBe(201);
      const numberId = json<any>(registered).id;

      // `pending` says provisioning was ASKED for. Without it, `not_provisioned` would mean
      // both "never asked" and "asked, not started", and nobody could tell them apart.
      expect(json<any>(registered).telephony.status).toBe("pending");

      const [job] = await sql<Array<Record<string, any>>>`
        SELECT * FROM durable_jobs
         WHERE kind = 'telephony.number.provision'
           AND payload->>'phoneNumberId' = ${numberId}
      `;
      // Written in the registration's own transaction. A job naming a number that does not
      // exist dead-letters for a reason nobody can act on.
      expect(job).toBeTruthy();
      expect(job!.state).toBe("pending");
    });

    it("claims that job on a tick and drives the number to ready", async () => {
      const consumer = app.get(TelephonyMaintenanceConsumer);
      carrier.numbers.set("+14155551070", {
        sid: "PNworker",
        voiceUrl: "https://previous-vendor.example/voice",
        voiceMethod: "POST",
        voiceFallbackUrl: "",
        voiceFallbackMethod: "POST",
        statusCallback: "",
        statusCallbackMethod: "POST",
        voiceApplicationSid: "",
        trunkSid: "",
      });

      await consumer.runOnce("telephony-test-worker");

      const [row] = await sql<Array<Record<string, any>>>`
        SELECT carrier_provisioning_status FROM phone_numbers WHERE number = '+14155551070'
      `;
      expect(row!.carrier_provisioning_status).toBe("ready");
      const [job] = await sql<Array<Record<string, any>>>`
        SELECT state FROM durable_jobs WHERE kind = 'telephony.number.provision'
           AND payload->>'phoneNumberId' = (SELECT id FROM phone_numbers WHERE number = '+14155551070')
      `;
      expect(job!.state).toBe("succeeded");
    });

    it("settles an admission the carrier never came back about", async () => {
      /**
       * The sweep that was tested and never scheduled.
       *
       * A crash between committing `answer_requested` and the response leaving means the
       * carrier may never have been asked, so no callback is coming and the row sits forever --
       * indistinguishable from a call still connecting. This is the tick that ends it, and the
       * assertion is that the WORKER runs it, not that the method works.
       */
      // Past `admitted` a row must name what it admitted, so the fixture names it. The
      // constraint is doing its job: a state claiming a live call with nothing attached is
      // one nothing could act on.
      await sql`
        INSERT INTO inbound_call_admissions (
          id, provider, provider_call_id, state, org_id, phone_number_id, call_id, sip_binding_id,
          admitted_at, answer_requested_at
        )
        VALUES (
          'inadm_stuck', 'twilio', 'CAstuck', 'answer_requested',
          ${platformOrgId}, ${platformNumberId}, 'call_stuck_fixture', ${await platformBindingId()},
          clock_timestamp() - interval '2 hours', clock_timestamp() - interval '2 hours'
        )
      `;

      await app.get(TelephonyMaintenanceConsumer).runOnce("telephony-test-worker");

      const [row] = await sql<Array<Record<string, any>>>`
        SELECT state, failure_code FROM inbound_call_admissions WHERE id = 'inadm_stuck'
      `;
      // Settled as NOT answered on purpose: assuming a call connected because we asked for it
      // would record connected calls that never happened, and on a per-minute product that
      // means charging for them.
      expect(row!.state).toBe("answer_failed");
      expect(row!.failure_code).toBe("answer_never_confirmed");
    });

    it("hands one binding to only one reconciliation claim", async () => {
      // Two replicas take a tick at the same moment. `FOR UPDATE SKIP LOCKED` plus stamping
      // `last_reconciled_at` inside the claim is what makes running ten workers do each piece
      // of work once -- without any of them knowing about the others.
      await sql`UPDATE livekit_sip_bindings SET last_reconciled_at = NULL`;
      const first = await provisioning.claimBindingsForReconciliation(100, 0);
      const second = await provisioning.claimBindingsForReconciliation(100, 60_000);
      expect(first.length).toBeGreaterThan(0);
      expect(second).toEqual([]);
      expect(new Set(first).size).toBe(first.length);
    });
  });

  describe("secrets", () => {
    it("keeps the SIP password out of every readable surface", async () => {
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT * FROM livekit_sip_bindings WHERE project_source = 'platform' AND retired_at IS NULL
      `;
      const project = projectFor("wss://platform.livekit.cloud");
      const password = [...project.trunks.values()][0]!.password;
      expect(password.length).toBeGreaterThan(20);

      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain(password);
      // Nor in the revision, which is a stored column: the credential is represented by a
      // generation counter, never by its value or a hash of it.
      expect(row!.desired_revision).not.toContain(password);
      expect(row!.observed_revision).not.toContain(password);
      expect(row!.failure_message ?? "").not.toContain(password);

      // Nor anywhere in the Call/telephony truth the rest of the system reads.
      const [phone] = await sql<Array<Record<string, any>>>`
        SELECT * FROM phone_numbers WHERE id = ${platformNumberId}
      `;
      expect(JSON.stringify(phone)).not.toContain(password);
    });

    it("keeps the carrier auth token out of the number's provisioning state", async () => {
      const [row] = await sql<Array<Record<string, any>>>`
        SELECT carrier_desired_revision, carrier_observed_revision, carrier_failure_code
          FROM phone_numbers WHERE id = ${platformNumberId}
      `;
      expect(JSON.stringify(row)).not.toContain("12345678901234567890123456789012");
    });
  });
});
