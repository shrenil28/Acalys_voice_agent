import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { signup } from "../helpers/files-kb-fixtures.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { CarrierApplicationService } from "../../src/modules/telephony/carrier-application/carrier-application.service.js";
import type {
  CarrierApplicationDesiredSpec,
  CarrierApplicationPort,
} from "../../src/modules/telephony/carrier-application/carrier-application.port.js";
import {
  OutboundTrunkAmbiguityError,
  OutboundTrunkRefusedError,
  OutboundTrunkUnavailableError,
} from "../../src/modules/telephony/outbound/outbound-trunk.port.js";
import { TelephonyMaintenanceConsumer } from "../../src/modules/telephony/telephony-maintenance.consumer.js";
import { env } from "../../src/config/env.js";

const BASE_URL = "https://acalys.example";

/** An in-memory Telnyx account: applications by id, with drift, lost responses and refusals. */
class FakeTelnyx implements CarrierApplicationPort {
  apps = new Map<string, { name: string; eventsUrl: string; drift: string[] }>();
  log: string[] = [];
  loseResponseOf = new Set<string>();
  refuse = new Set<string>();
  /** Settings the account will not let Acalys change (a restricted key, say). */
  stuckDrift: string[] = [];
  private next = 100;

  private write(name: string): void {
    this.log.push(name);
    if (this.refuse.has(name)) throw new OutboundTrunkRefusedError("carrier_permission_denied");
  }

  private view(id: string, spec: CarrierApplicationDesiredSpec) {
    const app = this.apps.get(id)!;
    const drift = [...app.drift];
    if (app.name !== spec.name) drift.unshift("name");
    if (app.eventsUrl !== spec.eventsUrl) drift.unshift("events_url");
    return { id, drift };
  }

  async find(spec: CarrierApplicationDesiredSpec) {
    const ids = [...this.apps].filter(([, app]) => app.name === spec.name).map(([id]) => id);
    if (ids.length > 1) throw new OutboundTrunkAmbiguityError("carrier_application_duplicated");
    return ids[0] ? this.view(ids[0], spec) : null;
  }

  async get(id: string, spec: CarrierApplicationDesiredSpec) {
    return this.apps.has(id) ? this.view(id, spec) : null;
  }

  async create(spec: CarrierApplicationDesiredSpec) {
    this.write("create");
    const id = String(++this.next);
    this.apps.set(id, { name: spec.name, eventsUrl: spec.eventsUrl, drift: [...this.stuckDrift] });
    if (this.loseResponseOf.delete("create")) throw new OutboundTrunkUnavailableError("carrier");
    return { id };
  }

  async update(id: string, spec: CarrierApplicationDesiredSpec) {
    this.write("update");
    this.apps.set(id, { name: spec.name, eventsUrl: spec.eventsUrl, drift: [...this.stuckDrift] });
  }

  async delete(id: string) {
    this.write("delete");
    this.apps.delete(id);
  }
}

describe.sequential("Telnyx Call Control application reconciliation", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let service: CarrierApplicationService;
  let telnyx: FakeTelnyx;
  let orgId: string;
  let previousBase: string | undefined;
  const accountId = "telacct_telnyx_application";
  let applicationId: string;

  const row = async () => (await sql<Array<Record<string, any>>>`
    SELECT * FROM telephony_carrier_applications WHERE id = ${applicationId}`)[0]!;

  beforeAll(async () => {
    previousBase = process.env.TELEPHONY_PUBLIC_BASE_URL;
    process.env.TELEPHONY_PUBLIC_BASE_URL = BASE_URL;
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 4, prepare: false });
    service = app.get(CarrierApplicationService);
    const owner = await signup(app, "telnyx-application@example.test", "Telnyx Application");
    orgId = owner.body.organization.id;
    const der = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ apiKey: `KEY${"c".repeat(40)}`, publicKey: der.subarray(der.length - 32).toString("base64") }),
      telephonyProviderAccountSecretAad(orgId, accountId),
    );
    await sql`
      INSERT INTO telephony_provider_accounts (
        id, org_id, provider_key, name, normalized_name,
        secret_ciphertext, secret_iv, secret_tag, encryption_key_version
      ) VALUES (${accountId}, ${orgId}, 'telnyx', 'Telnyx', 'telnyx',
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
  });

  beforeEach(() => {
    telnyx ??= new FakeTelnyx();
    service.applications = () => telnyx;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await app?.close();
    if (previousBase === undefined) delete process.env.TELEPHONY_PUBLIC_BASE_URL;
    else process.env.TELEPHONY_PUBLIC_BASE_URL = previousBase;
  });

  it("records intent and one apply job locally, once per account", async () => {
    const ensured = await service.ensureForAccount(orgId, accountId);
    expect(ensured.created).toBe(true);
    applicationId = ensured.applicationId;
    expect(await service.ensureForAccount(orgId, accountId)).toEqual({ applicationId, created: false });
    expect(telnyx.log).toEqual([]);
    const jobs = await sql`SELECT kind FROM durable_jobs WHERE payload->>'applicationId' = ${applicationId}`;
    expect(jobs.map((job) => job.kind)).toEqual(["telephony.carrier_application.apply"]);
    expect(await row()).toMatchObject({ status: "pending", provider_key: "telnyx", remote_application_id: null });
  });

  it("refuses an account whose carrier needs no application", async () => {
    await sql`INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name)
              VALUES ('telacct_twilio_noapp', ${orgId}, 'twilio', 'Twilio', 'twilio')`.catch(() => undefined);
    await expect(service.ensureForAccount(orgId, "telacct_twilio_noapp")).rejects.toMatchObject({
      code: expect.stringMatching(/TELEPHONY_CARRIER_APPLICATION_UNAVAILABLE|TELEPHONY_PROVIDER_ACCOUNT_NOT_FOUND/),
    });
  });

  it("adopts a create whose response was lost instead of creating a second application", async () => {
    telnyx.loseResponseOf.add("create");
    expect(await service.apply(applicationId)).toMatchObject({ kind: "failed", code: "carrier_unavailable", retryable: true });
    expect(telnyx.apps.size).toBe(1);
    expect(await service.apply(applicationId)).toEqual({ kind: "ready", applicationId });
    expect(telnyx.apps.size).toBe(1);
    expect(telnyx.log.filter((entry) => entry === "create")).toHaveLength(1);
    const ready = await row();
    expect(ready).toMatchObject({ status: "ready", failure_code: null, remote_application_id: [...telnyx.apps.keys()][0] });
    expect(ready.observed_revision).toBe(ready.desired_revision);
    const [remote] = [...telnyx.apps.values()];
    // The deployment's configured base URL (cached per worker process, so read, not assumed).
    expect(remote).toMatchObject({
      name: `acalys-${applicationId}`,
      eventsUrl: `${env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/$/, "")}/carrier/telnyx/events/${applicationId}`,
    });
  });

  it("is a read-only no-op when nothing has drifted", async () => {
    telnyx.log.length = 0;
    expect(await service.apply(applicationId)).toEqual({ kind: "ready", applicationId });
    expect(telnyx.log).toEqual([]);
  });

  it("repairs a setting someone changed in the portal, and reports one it cannot change", async () => {
    const id = (await row()).remote_application_id as string;
    telnyx.apps.get(id)!.drift = ["webhook_api_version"];
    // Ready rows are re-observed; the drift is found and fixed with one update.
    expect(await service.apply(applicationId)).toEqual({ kind: "ready", applicationId });
    expect(telnyx.log).toEqual(["update"]);

    telnyx.stuckDrift = ["failover_url"];
    telnyx.apps.get(id)!.drift = ["failover_url"];
    expect(await service.apply(applicationId)).toEqual({ kind: "degraded", applicationId, code: "drift:failover_url" });
    expect(await row()).toMatchObject({ status: "degraded", failure_code: "drift:failover_url" });
    telnyx.stuckDrift = [];
    expect(await service.apply(applicationId)).toEqual({ kind: "ready", applicationId });
  });

  it("recreates an application deleted at the carrier", async () => {
    const before = (await row()).remote_application_id as string;
    telnyx.apps.delete(before);
    expect(await service.apply(applicationId)).toEqual({ kind: "ready", applicationId });
    const after = (await row()).remote_application_id as string;
    expect(after).not.toBe(before);
    expect(telnyx.apps.has(after)).toBe(true);
  });

  it("stops on two applications claiming the row, and on a refusal, without guessing", async () => {
    const id = (await row()).remote_application_id as string;
    telnyx.apps.delete(id);
    telnyx.apps.set("900", { name: `acalys-${applicationId}`, eventsUrl: "x", drift: [] });
    telnyx.apps.set("901", { name: `acalys-${applicationId}`, eventsUrl: "x", drift: [] });
    expect(await service.apply(applicationId)).toMatchObject({ kind: "failed", code: "carrier_application_ambiguous", retryable: false });
    telnyx.apps.delete("901");

    telnyx.refuse.add("update");
    expect(await service.apply(applicationId)).toMatchObject({ kind: "failed", code: "carrier_permission_denied", retryable: false });
    telnyx.refuse.clear();
    expect(await service.apply(applicationId)).toEqual({ kind: "ready", applicationId });
    expect((await row()).remote_application_id).toBe("900");
  });

  it("holds its invariants in the database", async () => {
    await expect(sql`UPDATE telephony_carrier_applications SET remote_application_id = '777' WHERE id = ${applicationId}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE telephony_carrier_applications SET observed_revision = 'other' WHERE id = ${applicationId}`)
      .rejects.toMatchObject({ code: "23514" });
    await expect(sql`UPDATE telephony_carrier_applications SET telephony_provider_account_id = 'x' WHERE id = ${applicationId}`)
      .rejects.toMatchObject({ code: "23514" });
    // The account cannot be deleted, and its credentials erased, while it owns an application.
    await expect(sql`UPDATE telephony_provider_accounts SET deleted_at = now(),
        secret_ciphertext = NULL, secret_iv = NULL, secret_tag = NULL, encryption_key_version = NULL
      WHERE id = ${accountId}`).rejects.toMatchObject({ code: "23503" });
  });

  it("tears the application down through the worker and confirms it is gone", async () => {
    await service.requestDeprovision(applicationId);
    await service.requestDeprovision(applicationId);
    expect(await row()).toMatchObject({ status: "deprovisioning" });
    const consumer = app.get(TelephonyMaintenanceConsumer);
    await consumer.runOnce("worker-telnyx-app");
    expect(await row()).toMatchObject({ status: "deleted", failure_code: null });
    expect(telnyx.apps.size).toBe(0);
    await expect(sql`UPDATE telephony_carrier_applications SET status = 'ready' WHERE id = ${applicationId}`)
      .rejects.toMatchObject({ code: "23514" });
    // A fresh one may now be created for the same account.
    expect((await service.ensureForAccount(orgId, accountId)).created).toBe(true);
  });
});
