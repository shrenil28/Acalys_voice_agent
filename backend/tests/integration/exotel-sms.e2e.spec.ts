import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { Database } from "../../src/common/db/database.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { TelephonyCarrierCredentialResolver } from "../../src/modules/telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { MessagingComplianceService } from "../../src/modules/messaging/compliance/messaging-compliance.service.js";
import { setResourceVerification, setRouteStatus } from "../../src/modules/messaging/compliance/india/india-operator.js";
import { MessagingRegistrationService } from "../../src/modules/messaging/compliance/messaging-registration.service.js";
import { setSenderTransportVerification } from "../../src/modules/messaging/messaging-sender-transport.js";
import { ExotelMessagingClient } from "../../src/modules/messaging/providers/exotel/exotel-messaging.client.js";
import { ExotelSmsProviderAdapter } from "../../src/modules/messaging/providers/exotel/exotel-sms-provider.adapter.js";
import { SmsDeliveryService } from "../../src/modules/messaging/sms-delivery.service.js";
import { SmsProviderRegistry } from "../../src/modules/messaging/sms-provider-registry.js";
import { reconcileSmsStatuses } from "../../src/modules/messaging/sms-status-reconciliation.js";
import { FakeExotel } from "../helpers/fake-exotel.js";
import { FakeSmsProviderAdapter, FAKE_SMS_PROVIDER } from "../helpers/fake-sms-provider.js";
import { signup } from "../helpers/files-kb-fixtures.js";

/**
 * SMS phase 4B against real Postgres: India domestic DLT texts through Exotel, end to end -- the
 * India policy decides, the Exotel adapter only carries; the DLT identities come from the verified
 * records and nowhere else; the body is the renderer's to the byte; delivery reports are proven by a
 * per-message token and move a message forward only; DND is observed, never a STOP; a DLT failure is
 * final; an unknown outcome is never re-sent; and nothing ever falls back to another provider.
 */

const BASE = "https://carrier.acalys.test";
const PE_DLT = "1101234567890123456";
const TEMPLATE_DLT = "1107160000000000001";
const UNICODE_DLT = "1107160000000000002";
const RECIPIENT = "+919876543210";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe.sequential("Exotel India DLT transport (SMS phase 4B)", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let database: Database;
  let registrations: MessagingRegistrationService;
  let exotel: FakeExotel;
  let otherExotel: FakeExotel;
  let us: FakeSmsProviderAdapter;
  let orgId: string;
  let otherOrgId: string;
  let cookie: string;
  let otherCookie: string;
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const api = (method: string, url: string, payload?: unknown, as = cookie, headers: Record<string, string> = {}) =>
    inject({ method, url: `/dashboard/v1${url}`, headers: { cookie: as, ...headers }, ...(payload === undefined ? {} : { payload }) });
  let keys = 0;
  const send = (payload: Record<string, unknown>, as = cookie) => api("POST", "/messages", payload, as, { "idempotency-key": `exotel-${++keys}` });
  const operator = { kind: "operator" as const, operator: "test-operator" };
  const approve = async (registrationId: string, org = orgId) => {
    const [row] = await sql<[{ status: string }]>`SELECT status FROM messaging_registrations WHERE id = ${registrationId}`;
    if (row.status === "draft") await registrations.transition(org, registrationId, { to: "submitted" }, "operator", operator);
    await registrations.transition(org, registrationId, { to: "approved" }, "operator", operator);
  };
  const accountOf = (org: string) => `telacct_ex_${org.slice(-6)}`;
  const ids = {} as { pe: string; header: string; template: string; unicodeTemplate: string; chain: string; endpoint: string; route: string; otherHeader: string; otherTemplate: string; otherEndpoint: string };
  const VARIABLES = { name: "Priya", otp: "482913", link: "https://shop.example.in/o/1" };
  const RENDERED = "Dear Priya, your OTP is 482913. Do not share it. Track: https://shop.example.in/o/1";
  const templated = (variables: Record<string, unknown> = VARIABLES, purpose = "otp") =>
    ({ endpointId: ids.endpoint, to: RECIPIENT, template: { id: ids.template, variables }, purpose });
  const callbackPath = (url: string) => new URL(url).pathname;
  const report = (path: string, fields: Record<string, string>) => inject({
    method: "POST", url: path, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(fields).toString(),
  });
  const message = async (id: string) => (await sql`SELECT * FROM sms_messages WHERE id = ${id}`)[0]!;
  const sealAccount = async (org: string, apiToken: string) => {
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ accountSid: org === orgId ? "acmeindia1" : "otherindia1", apiKey: "exotel-key-fixture", apiToken, region: "mumbai" }),
      telephonyProviderAccountSecretAad(org, accountOf(org)),
    );
    return sealed;
  };
  const useFake = (fake: FakeExotel, other: FakeExotel = otherExotel) => {
    app.get(ExotelSmsProviderAdapter).clients = (credentials) =>
      new ExotelMessagingClient(credentials, { fetch: credentials.accountSid === "acmeindia1" ? fake.fetch : other.fetch });
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!, { max: 4, prepare: false });
    database = app.get(Database);
    registrations = app.get(MessagingRegistrationService);
    us = new FakeSmsProviderAdapter();
    app.get(SmsProviderRegistry).register(us);
    const owner = await signup(app, "exotel-sms@example.test", "Exotel SMS Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    const other = await signup(app, "exotel-sms-other@example.test", "Other Exotel Org");
    otherCookie = other.cookie;
    otherOrgId = other.body.organization.id;
    exotel = new FakeExotel("acmeindia1", "exotel-key-fixture", "exotel-token-fixture");
    otherExotel = new FakeExotel("otherindia1", "exotel-key-fixture", "exotel-token-other");
    useFake(exotel);
    for (const org of [orgId, otherOrgId]) {
      await sql`
        INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, updated_by, sms_enabled, sms_daily_cap)
        VALUES (${org}, false, ARRAY['1', '91'], 'test', true, 1000)`;
      // The organization's existing Exotel connection -- the one its voice integration uses.
      const sealed = await sealAccount(org, org === orgId ? "exotel-token-fixture" : "exotel-token-other");
      await sql`
        INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
        VALUES (${accountOf(org)}, ${org}, 'exotel', 'Exotel', 'exotel', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
    }
    // A US sender on another, implemented provider: present, and never a fallback.
    await sql`
      INSERT INTO messaging_endpoints (id, org_id, kind, address, country, provider, sender_class, active, compliance_grandfathered_at)
      VALUES ('msep_us_exofallback', ${orgId}, 'e164', '+15005550301', 'US', ${FAKE_SMS_PROVIDER}, 'long_code', true, clock_timestamp())`;

    // The DLT records, registered and verified (phase 4A's own API and operator path).
    ids.pe = (await api("POST", "/messaging/india/principal-entities", { legalName: "Acme India Pvt Ltd", principalEntityId: PE_DLT })).json().id;
    ids.header = (await api("POST", "/messaging/india/headers", { principalEntityId: ids.pe, header: "ACMEIN", category: "transactional" })).json().id;
    ids.template = (await api("POST", "/messaging/india/templates", {
      headerId: ids.header, category: "transactional", dltTemplateId: TEMPLATE_DLT,
      segments: [{ type: "fixed", value: "Dear " }, { type: "variable", key: "name" }, { type: "fixed", value: ", your OTP is " }, { type: "variable", key: "otp" }, { type: "fixed", value: ". Do not share it. Track: " }, { type: "variable", key: "link" }],
      variables: [{ key: "name", tag: "alphanumeric", maxLength: 30 }, { key: "otp", tag: "numeric", maxLength: 8 }, { key: "link", tag: "url", maxLength: 30 }],
    })).json().id;
    ids.unicodeTemplate = (await api("POST", "/messaging/india/templates", {
      headerId: ids.header, category: "transactional", dltTemplateId: UNICODE_DLT,
      segments: [{ type: "fixed", value: "प्रिय " }, { type: "variable", key: "name" }, { type: "fixed", value: ", आपका ओटीपी " }, { type: "variable", key: "otp" }, { type: "fixed", value: " है। इसे साझा न करें।" }],
      variables: [{ key: "name", tag: "alphanumeric", maxLength: 30 }, { key: "otp", tag: "numeric", maxLength: 8 }],
    })).json().id;
    ids.chain = (await api("POST", "/messaging/india/telemarketer-chains", { principalEntityId: ids.pe, hops: [{ function: "delivery", telemarketerName: "Delivery TM" }] })).json().id;
    // The Header becomes a sender on the organization's EXISTING Exotel account: no second connection.
    ids.endpoint = (await api("POST", `/messaging/india/headers/${ids.header}/delivery`, { telephonyProviderAccountId: accountOf(orgId) })).json().endpointId;
    ids.route = (await api("POST", "/messaging/india/routes", { headerId: ids.header, telemarketerChainId: ids.chain })).json().id;
    // A second Header of the same PE, with its own template, never approved.
    ids.otherHeader = (await api("POST", "/messaging/india/headers", { principalEntityId: ids.pe, header: "ACMEOT", category: "transactional" })).json().id;
    ids.otherTemplate = (await api("POST", "/messaging/india/templates", {
      headerId: ids.otherHeader, category: "transactional", dltTemplateId: "1107160000000000009", segments: [{ type: "fixed", value: "Hello " }, { type: "variable", key: "otp" }], variables: [{ key: "otp", tag: "numeric", maxLength: 8 }],
    })).json().id;
    const read = async (path: string) => (await api("GET", path)).json();
    await approve((await read(`/messaging/india/principal-entities/${ids.pe}`)).registration.id);
    await approve((await read(`/messaging/india/headers/${ids.header}`)).registration.id);
    await approve((await read(`/messaging/india/templates/${ids.template}`)).registration.id);
    await approve((await read(`/messaging/india/templates/${ids.unicodeTemplate}`)).registration.id);
    const chain = (await read("/messaging/india/telemarketer-chains")).items.find((item: { id: string }) => item.id === ids.chain);
    await approve(chain.registration.id);
    await setRouteStatus(database, orgId, ids.route, "ready", "test-operator");
    const resource = await api("POST", `/messaging/india/principal-entities/${ids.pe}/resources`, { kind: "url_domain", value: "shop.example.in" });
    await setResourceVerification(database, orgId, resource.json().id, "manual_verified", "test-operator");
    exotel.smsSenderIds.add("ACMEIN");
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  beforeEach(() => { us.sends.length = 0; us.next = null; });

  describe("before the Exotel sender is verified", () => {
    it("lists Exotel as India's delivery provider, outbound only, and the policy version in effect", async () => {
      const requirements = (await api("GET", "/messaging/india/requirements")).json();
      expect(requirements.deliveryProviders).toEqual([{ provider: "exotel", outbound: true, inbound: false, twoWay: false, deliveryReceipts: true, certification: "fake_tested" }]);
      expect(requirements.policy).toMatchObject({ id: "in-sms", enforcement: "enforced" });
      expect(requirements.policy.version).toMatch(/^2026-10-(21|29)\.1$/);
      expect(requirements.inbound).toBe("not_supported");
    });

    it("is policy ready, not messaging ready: the sender's Exotel configuration is what remains", async () => {
      const readiness = (await api("GET", "/messaging/india/readiness")).json();
      const item = readiness.items.find((entry: { headerId: string }) => entry.headerId === ids.header);
      expect(item).toMatchObject({
        status: "action_required", policyReady: true, reasons: ["sender_transport_unverified", "provider_account_messaging_unknown"],
        transport: { available: false, code: "SMS_SENDER_TRANSPORT_NOT_READY", provider: "exotel", outbound: true, inbound: false, twoWay: false, deliveryReceipts: true, certification: "fake_tested" },
        deliveryAccount: { id: accountOf(orgId), provider: "exotel", name: "Exotel" },
      });
    });

    it("judges the send in full, then refuses it for the unverified transport: nothing written, Exotel never asked", async () => {
      const before = await sql`SELECT count(*)::int AS n FROM sms_messages WHERE org_id = ${orgId}`;
      const refused = await send(templated());
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatchObject({ code: "SMS_SENDER_TRANSPORT_NOT_READY", details: { provider: "exotel" } });
      expect((await sql`SELECT count(*)::int AS n FROM sms_messages WHERE org_id = ${orgId}`)[0]!.n).toBe(before[0]!.n);
      expect(exotel.smsSent).toEqual([]);
    });

    it("never lets the customer claim verification; only the owner's on/off switch is theirs", async () => {
      const patched = await api("PATCH", `/messaging/endpoints/${ids.endpoint}/transport`, { enabled: true, senderStatus: "manual_verified" });
      expect(patched.statusCode).toBe(422);
      expect((await api("PATCH", `/messaging/endpoints/${ids.endpoint}/transport`, { enabled: true })).json()).toMatchObject({ status: "action_required", enabled: true });
      expect((await api("PATCH", `/messaging/endpoints/${ids.endpoint}/transport`, { enabled: false }, otherCookie)).statusCode).toBe(404);
    });

    it("lets an operator verify only a sender of the organization named", async () => {
      await expect(setSenderTransportVerification(database, otherOrgId, ids.endpoint, { verified: true, accountMessaging: "enabled" }, "test-operator")).rejects.toThrow();
      const state = await setSenderTransportVerification(database, orgId, ids.endpoint, { verified: true, accountMessaging: "enabled" }, "test-operator");
      expect(state.status).toBe("ready");
    });

    it("then reaches Messaging ready, still outbound only", async () => {
      const item = (await api("GET", "/messaging/india/readiness")).json().items.find((entry: { headerId: string }) => entry.headerId === ids.header);
      expect(item).toMatchObject({ status: "ready", policyReady: true, transport: { available: true, code: null, inbound: false, twoWay: false, sender: { status: "ready", verification: "manual_verified" } } });
    });

    it("diagnoses the transport without a secret: the existing account, its region, token-authenticated callbacks", async () => {
      const diagnostics = await api("GET", `/messaging/endpoints/${ids.endpoint}/transport`);
      expect(diagnostics.statusCode).toBe(200);
      expect(diagnostics.json()).toMatchObject({
        provider: "exotel", country: "IN", senderClass: "dlt_header",
        capabilities: { outbound: true, inbound: false, twoWay: false, deliveryReceipts: true, certification: "fake_tested" },
        account: { id: accountOf(orgId), credentialsReadable: true, region: "mumbai" },
        sender: { status: "ready" }, deliveryCallbacks: { configured: true, authentication: "message_token" },
        readiness: { status: "ready", policyReady: true },
      });
      expect(diagnostics.body).not.toMatch(/exotel-token-fixture|exotel-key-fixture|acmeindia1/);
      expect((await api("GET", `/messaging/endpoints/${ids.endpoint}/transport`, undefined, otherCookie)).statusCode).toBe(404);
    });
  });

  describe("Scenario A: a fully compliant India text through Exotel", () => {
    let sent: { id: string; state: string };
    it("sends exactly the rendered body, with the DLT ids of the verified PE and template and the Header as From", async () => {
      const response = await send(templated());
      expect(response.statusCode).toBe(201);
      sent = response.json();
      expect(sent).toMatchObject({ state: "queued", endpointId: ids.endpoint, body: RENDERED });
      expect(exotel.smsSent).toHaveLength(1);
      const form = exotel.smsSent[0]!;
      expect(form).toMatchObject({
        From: "ACMEIN", To: RECIPIENT, Body: RENDERED, EncodingType: "plain", SmsType: "transactional", DltEntityId: PE_DLT, DltTemplateId: TEMPLATE_DLT,
      });
      expect(form.StatusCallback).toMatch(new RegExp(`^${BASE}/carrier/exotel/sms-status/${ids.endpoint}/${sent.id}/[A-Za-z0-9_-]{43}$`));
      const row = await message(sent.id);
      expect(row).toMatchObject({ provider: "exotel", state: "queued", provider_message_id: [...exotel.smsRecords.keys()][0] });
      // Only the token's hash is kept, never the token.
      const token = form.StatusCallback!.split("/").at(-1)!;
      expect(row.delivery_token_sha256).toBe(sha256(token));
      expect(JSON.stringify(row)).not.toContain(token);
    });

    it("applies Exotel's report once, forward only: duplicates and late reports change nothing", async () => {
      const path = callbackPath(exotel.smsSent[0]!.StatusCallback!);
      const sid = [...exotel.smsRecords.keys()][0]!;
      const delivered = { SmsSid: sid, To: RECIPIENT, Status: "sent", DetailedStatus: "DELIVERED_TO_HANDSET", DetailedStatusCode: "20005", SmsUnits: "1" };
      expect((await report(path, delivered)).statusCode).toBe(200);
      expect(await message(sent.id)).toMatchObject({ state: "delivered", provider_units: 1 });
      const events = async () => (await sql`SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = ${sent.id}`)[0]!.n;
      const before = await events();
      expect((await report(path, delivered)).statusCode).toBe(200);
      expect((await report(path, { ...delivered, Status: "submitted", DetailedStatusCode: "21020" })).statusCode).toBe(200);
      expect(await message(sent.id)).toMatchObject({ state: "delivered" });
      expect(await events()).toBe(before);
    });

    it("prices nothing it cannot know: Exotel's price has no currency", async () => {
      expect((await message(sent.id)).price_state).toBe("pending");
      expect(await app.get(ExotelSmsProviderAdapter).fetchPrice()).toEqual({ status: "unavailable" });
    });
  });

  describe("delivery report authentication (a per-message capability, not a signature)", () => {
    let path: string;
    let sid: string;
    let id: string;
    beforeAll(async () => {
      const response = await send(templated());
      id = response.json().id;
      path = callbackPath(exotel.smsSent.at(-1)!.StatusCallback!);
      sid = [...exotel.smsRecords.keys()].at(-1)!;
    });
    const fields = () => ({ SmsSid: sid, To: RECIPIENT, Status: "sent", DetailedStatusCode: "20005" });

    it.each([
      ["a wrong token", () => path.replace(/[^/]+$/, "A".repeat(43))],
      ["a malformed token", () => path.replace(/[^/]+$/, "short")],
      ["another endpoint's path", () => path.replace(ids.endpoint, "msep_00000000000000000000000000")],
      ["another message's id", () => path.replace(id, "smsm_00000000000000000000000000")],
    ])("refuses %s, and changes nothing", async (_name, build) => {
      expect((await report(build(), fields())).statusCode).toBe(403);
      expect((await message(id)).state).toBe("queued");
    });

    it("has no unauthenticated route: without the token there is nothing to post to", async () => {
      expect((await report(path.replace(/\/[^/]+$/, ""), fields())).statusCode).toBe(404);
    });

    it("refuses a report naming another Exotel account, and an oversized one", async () => {
      expect((await report(path, { ...fields(), AccountSid: "otherindia1" })).statusCode).toBe(403);
      expect((await report(path, { ...fields(), Padding: "x".repeat(9000) })).statusCode).toBe(403);
      expect((await message(id)).state).toBe("queued");
    });

    it("ignores a report about another SID or another recipient, even with the right token", async () => {
      expect((await report(path, { ...fields(), SmsSid: "ffff0000000000000000000000000000" })).statusCode).toBe(200);
      expect((await report(path, { ...fields(), To: "+919811111111" })).statusCode).toBe(200);
      expect((await message(id)).state).toBe("queued");
    });

    it("lets one organization's token never touch another's message", async () => {
      const foreign = path.replace(ids.endpoint, ids.endpoint).replace(id, (await sql`SELECT id FROM sms_messages WHERE org_id = ${otherOrgId} LIMIT 1`)[0]?.id ?? "smsm_00000000000000000000000001");
      expect((await report(foreign, fields())).statusCode).toBe(403);
    });

    it("never logs the token", async () => {
      const { loggableUrl } = await import("../../src/common/http/log-redaction.js");
      expect(loggableUrl(path)).not.toContain(path.split("/").at(-1));
    });
  });

  describe("Scenario F: a DND refusal is observed, never a STOP", () => {
    it("fails the message, records an expiring observation, and writes no consent event", async () => {
      const consentBefore = (await sql`SELECT count(*)::int AS n FROM messaging_consent_events WHERE org_id = ${orgId}`)[0]!.n;
      const sent = (await send(templated())).json();
      const path = callbackPath(exotel.smsSent.at(-1)!.StatusCallback!);
      const sid = [...exotel.smsRecords.keys()].at(-1)!;
      const dnd = { SmsSid: sid, To: RECIPIENT, Status: "failed-dnd", DetailedStatus: "FAILED_REJECTED_DND", DetailedStatusCode: "23005" };
      expect((await report(path, dnd)).statusCode).toBe(200);
      expect((await report(path, dnd)).statusCode).toBe(200);
      expect(await message(sent.id)).toMatchObject({ state: "failed", failure_code: "recipient_preference_blocked", provider_error_code: "23005" });
      const observations = await sql`SELECT * FROM messaging_preference_observations WHERE source_message_id = ${sent.id}`;
      expect(observations).toHaveLength(1);
      expect(observations[0]).toMatchObject({ recipient: RECIPIENT, jurisdiction: "IN", observation: "preference_blocked", category: "transactional", provider: "exotel", provider_code: "23005" });
      const lifetime = (observations[0]!.expires_at as Date).getTime() - (observations[0]!.observed_at as Date).getTime();
      expect(lifetime).toBe(7 * 86_400_000);
      expect((await sql`SELECT count(*)::int AS n FROM messaging_consent_events WHERE org_id = ${orgId}`)[0]!.n).toBe(consentBefore);
      expect((await sql`SELECT count(*)::int AS n FROM sms_recipient_consents WHERE org_id = ${orgId} AND recipient = ${RECIPIENT}`)[0]!.n).toBe(0);
      // A transactional text is never held back by it.
      expect((await send(templated())).statusCode).toBe(201);
    });
  });

  describe("Scenario E: DLT failures are final and actionable", () => {
    it("fails a template mismatch permanently, never re-sends it, and never substitutes another template", async () => {
      const sent = (await send(templated())).json();
      const count = exotel.smsSent.length;
      const path = callbackPath(exotel.smsSent.at(-1)!.StatusCallback!);
      const sid = [...exotel.smsRecords.keys()].at(-1)!;
      await report(path, { SmsSid: sid, To: RECIPIENT, Status: "failed", DetailedStatus: "DLT_TEMPLATE_DOES_NOT_MATCH", DetailedStatusCode: "23185" });
      expect(await message(sent.id)).toMatchObject({ state: "failed", failure_code: "dlt_template_mismatch", provider_error_code: "23185" });
      await reconcileSmsStatuses(database.db, app.get(TelephonyCarrierCredentialResolver), app.get(SmsProviderRegistry), app.get(SmsDeliveryService));
      expect(exotel.smsSent).toHaveLength(count);
      // A template problem is not the transport's: the sender stays ready.
      expect((await api("GET", `/messaging/endpoints/${ids.endpoint}/transport`)).json().sender.status).toBe("ready");
    });

    it("marks the transport action-required when Exotel proves the Sender ID wrong; sends stop until re-verified", async () => {
      await send(templated());
      const path = callbackPath(exotel.smsSent.at(-1)!.StatusCallback!);
      const sid = [...exotel.smsRecords.keys()].at(-1)!;
      await report(path, { SmsSid: sid, To: RECIPIENT, Status: "failed", DetailedStatus: "SENDER_BLOCKED_BY_DLT", DetailedStatusCode: "23080" });
      const transport = (await api("GET", `/messaging/endpoints/${ids.endpoint}/transport`)).json();
      expect(transport.sender).toMatchObject({ status: "action_required", actionCode: "dlt_sender_rejected" });
      // The registration itself is untouched: a provider mismatch is not a regulatory rejection.
      const header = (await api("GET", `/messaging/india/headers/${ids.header}`)).json();
      expect(header.registration.status).toBe("approved");
      const count = exotel.smsSent.length;
      expect((await send(templated())).json().error.code).toBe("SMS_SENDER_TRANSPORT_NOT_READY");
      expect(exotel.smsSent).toHaveLength(count);
      await setSenderTransportVerification(database, orgId, ids.endpoint, { verified: true, accountMessaging: "enabled" }, "test-operator");
      expect((await send(templated())).statusCode).toBe(201);
    });
  });

  describe("Scenario G: an outcome Exotel never told us", () => {
    it("records outcome_unknown on a lost answer, sends once, and settles from the report that names it", async () => {
      const count = exotel.smsSent.length;
      exotel.loseResponseOf.add("POST /v1/Accounts/acmeindia1/Sms/send.json");
      const response = await send(templated());
      expect(response.json().state).toBe("outcome_unknown");
      expect(exotel.smsSent).toHaveLength(count + 1);
      // Never looked up (there is no SID to look up) and never re-sent, however overdue.
      await reconcileSmsStatuses(database.db, app.get(TelephonyCarrierCredentialResolver), app.get(SmsProviderRegistry), app.get(SmsDeliveryService), { firstCheckAfterMinutes: 0 });
      expect(exotel.smsSent).toHaveLength(count + 1);
      expect((await message(response.json().id)).state).toBe("outcome_unknown");
      // Exotel's report for it carries the SID: the message learns it and settles.
      const path = callbackPath(exotel.smsSent.at(-1)!.StatusCallback!);
      const sid = [...exotel.smsRecords.keys()].at(-1)!;
      await report(path, { SmsSid: sid, To: RECIPIENT, Status: "sent", DetailedStatusCode: "20005" });
      expect(await message(response.json().id)).toMatchObject({ state: "delivered", provider_message_id: sid });
    });

    it("a dropped connection is unknown too, and a retry with the same key replays it instead of sending again", async () => {
      const count = exotel.smsSent.length;
      exotel.dropConnectionOf.add("POST /v1/Accounts/acmeindia1/Sms/send.json");
      const key = { "idempotency-key": "exotel-drop-1" };
      const first = await api("POST", "/messages", templated(), cookie, key);
      expect(first.json().state).toBe("outcome_unknown");
      const again = await api("POST", "/messages", templated(), cookie, key);
      expect(again.json()).toMatchObject({ id: first.json().id, state: "outcome_unknown" });
      expect(exotel.smsSent).toHaveLength(count + 1);
    });

    it("recovers a missing report from Exotel's SMS Details, conservatively", async () => {
      const response = (await send(templated())).json();
      const sid = [...exotel.smsRecords.keys()].at(-1)!;
      exotel.settleSms(sid, "sent", 20005, "DELIVERED_TO_HANDSET", 1);
      const sweep = () => reconcileSmsStatuses(database.db, app.get(TelephonyCarrierCredentialResolver), app.get(SmsProviderRegistry), app.get(SmsDeliveryService));
      // Too young to look up: a report may be on its way.
      await sweep();
      expect((await message(response.id)).state).toBe("queued");
      const overdue = () => reconcileSmsStatuses(database.db, app.get(TelephonyCarrierCredentialResolver), app.get(SmsProviderRegistry), app.get(SmsDeliveryService), { firstCheckAfterMinutes: 0 });
      expect(await overdue()).toMatchObject({ settled: 1 });
      expect(await message(response.id)).toMatchObject({ state: "delivered", status_check_attempts: 1 });
    });
  });

  describe("nothing reaches Exotel that the India policy did not allow", () => {
    const quiet = async (promise: Promise<{ json: () => any }>) => {
      const count = exotel.smsSent.length;
      const result = (await promise).json();
      expect(exotel.smsSent).toHaveLength(count);
      expect(us.sends).toEqual([]);
      return result;
    };

    it("Scenario C: free-form text from a Header", async () => {
      expect((await quiet(send({ endpointId: ids.endpoint, to: RECIPIENT, body: "Your OTP is 482913" }))).error.details.requirement).toBe("INDIA_FREEFORM_SMS_NOT_ALLOWED");
    });

    it("Scenario D: a link nobody whitelisted", async () => {
      expect((await quiet(send(templated({ ...VARIABLES, link: "https://evil.example/x" })))).error.details.requirement).toBe("INDIA_TEMPLATE_RESOURCE_NOT_WHITELISTED");
    });

    it("Scenario I: a recipient outside India", async () => {
      expect((await quiet(send({ ...templated(), to: "+14155550123" }))).error.details.requirement).toBe("INDIA_ROUTE_REQUIRED");
    });

    it("another Header's template from this Header", async () => {
      const result = await quiet(send({ endpointId: ids.endpoint, to: RECIPIENT, template: { id: ids.otherTemplate, variables: { otp: "1234" } }, purpose: "otp" }));
      expect(result.error.code).not.toBe(undefined);
      expect(JSON.stringify(result)).not.toContain("1107160000000000009");
    });

    it("a caller-supplied DLT id, sender or provider: refused as unknown fields", async () => {
      for (const extra of [{ dltEntityId: "1109999999999999999" }, { dltTemplateId: "1107999999999999999" }, { from: "OTHERS" }, { provider: "twilio" }]) {
        const response = await send({ ...templated(), ...extra });
        expect(response.statusCode, JSON.stringify(extra)).toBe(422);
      }
      expect(exotel.smsSent.every((form) => form.DltEntityId === PE_DLT)).toBe(true);
    });

    it("Scenario J: a blocked India route never falls back to another provider", async () => {
      await setRouteStatus(database, orgId, ids.route, "blocked", "test-operator");
      expect((await quiet(send(templated()))).error.details.requirement).toBe("INDIA_ROUTE_NOT_READY");
      await setRouteStatus(database, orgId, ids.route, "ready", "test-operator");
    });

    it("an Exotel outage fails the text; nothing is sent by anyone else", async () => {
      exotel.nextSmsRefusal = { status: 403, code: 40002 };
      const response = await send(templated());
      expect(response.json()).toMatchObject({ state: "failed", failureCode: "carrier_account_inactive" });
      expect(us.sends).toEqual([]);
      await setSenderTransportVerification(database, orgId, ids.endpoint, { verified: true, accountMessaging: "enabled" }, "test-operator");
    });
  });

  describe("dispatch re-checks, after admission and before Exotel", () => {
    const betweenAdmissionAndDispatch = (change: () => Promise<unknown>) => {
      const compliance = app.get(MessagingComplianceService);
      const original = compliance.evaluateTx.bind(compliance);
      compliance.evaluateTx = (async (tx: any, intent: any, stage: any) => {
        if (stage === "dispatch") {
          compliance.evaluateTx = original;
          await change();
        }
        return original(tx, intent, stage);
      }) as typeof compliance.evaluateTx;
    };

    it.each([
      ["the transport switched off", () => sql`UPDATE messaging_sender_transports SET enabled = false WHERE endpoint_id = ${ids.endpoint}`, "sender_transport_not_ready",
        () => sql`UPDATE messaging_sender_transports SET enabled = true WHERE endpoint_id = ${ids.endpoint}`],
      ["the route blocked", () => sql`UPDATE india_messaging_routes SET status = 'blocked', status_source = 'customer', verified_at = NULL WHERE id = ${ids.route}`, "compliance_blocked",
        () => setRouteStatus(database, orgId, ids.route, "ready", "test-operator")],
      ["the template's DLT id cleared", () => sql`UPDATE india_content_templates SET dlt_template_id = NULL WHERE id = ${ids.template}`, "sender_registration_incomplete",
        () => sql`UPDATE india_content_templates SET dlt_template_id = ${TEMPLATE_DLT} WHERE id = ${ids.template}`],
    ])("stops a text when %s, unsent", async (_name, change, failureCode, restore) => {
      const count = exotel.smsSent.length;
      betweenAdmissionAndDispatch(change);
      const response = await send(templated());
      expect(response.json()).toMatchObject({ state: "failed", failureCode });
      expect(exotel.smsSent).toHaveLength(count);
      await restore();
    });
  });

  describe("Unicode, end to end", () => {
    it("renders, persists and sends Hindi exactly, as EncodingType unicode", async () => {
      const response = await send({ endpointId: ids.endpoint, to: RECIPIENT, template: { id: ids.unicodeTemplate, variables: { name: "प्रिया", otp: "482913" } }, purpose: "otp" });
      expect(response.statusCode).toBe(201);
      const body = "प्रिय प्रिया, आपका ओटीपी 482913 है। इसे साझा न करें।";
      expect(response.json().body).toBe(body);
      expect(exotel.smsSent.at(-1)).toMatchObject({ Body: body, EncodingType: "unicode", DltTemplateId: UNICODE_DLT });
      expect((await message(response.json().id)).body).toBe(body);
    });
  });

  describe("credentials", () => {
    it("sends with the account's current credential after a rotation, never a cached one", async () => {
      await setSenderTransportVerification(database, orgId, ids.endpoint, { verified: true, accountMessaging: "enabled" }, "test-operator");
      const rotated = new FakeExotel("acmeindia1", "exotel-key-fixture", "exotel-token-rotated");
      rotated.smsSenderIds.add("ACMEIN");
      useFake(rotated);
      expect((await send(templated())).json()).toMatchObject({ state: "failed", failureCode: "carrier_credentials_rejected" });
      const sealed = await sealAccount(orgId, "exotel-token-rotated");
      await sql`UPDATE telephony_provider_accounts SET secret_ciphertext = ${sealed.ciphertext}, secret_iv = ${sealed.iv}, secret_tag = ${sealed.tag},
                secret_version = secret_version + 1, secret_rotated_at = clock_timestamp() WHERE id = ${accountOf(orgId)}`;
      expect((await send(templated())).statusCode).toBe(201);
      expect(rotated.smsSent).toHaveLength(1);
      const restored = await sealAccount(orgId, "exotel-token-fixture");
      await sql`UPDATE telephony_provider_accounts SET secret_ciphertext = ${restored.ciphertext}, secret_iv = ${restored.iv}, secret_tag = ${restored.tag},
                secret_version = secret_version + 1, secret_rotated_at = clock_timestamp() WHERE id = ${accountOf(orgId)}`;
      useFake(exotel);
    });

    it("an accepted send whose provider id another message holds is outcome_unknown, never a server error or a re-send", async () => {
      // Exotel documents no uniqueness of its SIDs across accounts; Acalys' index is per provider.
      exotel.nextSmsSid = [...exotel.smsRecords.keys()][0]!;
      const count = exotel.smsSent.length;
      const response = await send(templated());
      expect(response.statusCode).toBe(201);
      expect(response.json().state).toBe("outcome_unknown");
      expect(exotel.smsSent).toHaveLength(count + 1);
    });
  });
});
