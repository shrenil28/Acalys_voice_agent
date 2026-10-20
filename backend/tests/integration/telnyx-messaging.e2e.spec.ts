import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { env } from "../../src/config/env.js";
import { twilioSignatureBase } from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";
import { MessagingComplianceService } from "../../src/modules/messaging/compliance/messaging-compliance.service.js";
import { MessagingService } from "../../src/modules/messaging/messaging.service.js";
import { UsMessagingReconciliationService } from "../../src/modules/messaging/compliance/us/us-reconciliation.service.js";
import { MessagingProviderBindingService } from "../../src/modules/messaging/messaging-provider-binding.service.js";
import { TelnyxMessagingClient } from "../../src/modules/messaging/providers/telnyx/telnyx-messaging.client.js";
import { TelnyxMessagingComplianceProvider } from "../../src/modules/messaging/providers/telnyx/telnyx-compliance.provider.js";
import { TelnyxMessagingProfilePort } from "../../src/modules/messaging/providers/telnyx/telnyx-messaging-profile.port.js";
import { TelnyxSmsProviderAdapter } from "../../src/modules/messaging/providers/telnyx/telnyx-sms-provider.adapter.js";
import { TwilioSmsProviderAdapter } from "../../src/modules/messaging/providers/twilio/twilio-sms-provider.adapter.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { FakeTelnyxAccounts, telnyxEvent, telnyxKeyPair, telnyxSignature, type FakeTelnyx } from "../helpers/fake-telnyx.js";
import { signup } from "../helpers/files-kb-fixtures.js";

/**
 * SMS phase 3B against real Postgres: Telnyx through the same messaging architecture as Twilio --
 * the real Telnyx adapters talking to a fake of Telnyx's API (no real registration, fee or text).
 *
 * A Telnyx sender sends only once it is provably on the messaging profile Acalys owns; inbound
 * texts and delivery reports are Ed25519-signed by the account and processed once; one consent
 * ledger serves both providers in both directions; the unchanged US policy decides over Telnyx
 * registrations exactly as over Twilio's; brands (and a sole proprietor's PIN), campaigns found
 * again by Acalys' own reference, assignments confirmed only by read-back, toll-free verification
 * with the business's own contact; a lost send is never repeated and delivery never moves back.
 */

const KEY_A1 = `KEY${"a".repeat(40)}`;
const KEY_A2 = `KEY${"c".repeat(40)}`;
const KEY_B1 = `KEY${"d".repeat(40)}`;
const keysA1 = telnyxKeyPair();
const keysA2 = telnyxKeyPair();
const keysB1 = telnyxKeyPair();
const TWILIO_SID = `AC${"5".repeat(32)}`;
const TWILIO_TOKEN = "9".repeat(32);

const LONG = "+14155550201";
const LONG_2 = "+14155550202";
const TOLL_FREE = "+18005550201";
const TWILIO_LONG = "+14155550203";
const OTHER_ORG = "+14155550204";
const PERSON = "+14155559301";
const PERSON_2 = "+14155559302";

describe.sequential("Telnyx messaging", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let telnyx: FakeTelnyxAccounts;
  let a1: FakeTelnyx;
  let a2: FakeTelnyx;
  let b1: FakeTelnyx;
  let bindings: MessagingProviderBindingService;
  let reconciliation: UsMessagingReconciliationService;
  let orgId: string;
  let otherOrgId: string;
  let cookie: string;
  const twilioTexts: Array<{ to: string }> = [];
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const BASE = () => env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/+$/, "");
  let counter = 0;
  const key = () => ({ "idempotency-key": `tx-${++counter}` });
  const us = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    inject({ method, url: `/dashboard/v1/messaging/us${url}`, headers: { cookie, ...headers }, ...(payload === undefined ? {} : { payload }) });
  const send = (phoneNumberId: string, to = PERSON, values: Record<string, unknown> = {}) => inject({
    method: "POST", url: "/dashboard/v1/messages", headers: { cookie, "idempotency-key": `send-${++counter}` },
    payload: { phoneNumberId, to, body: "Your order shipped.", ...values },
  });
  const endpoint = async (phoneNumberId: string) =>
    (await sql<Array<{ id: string; inbound_route_status: string; inbound_route_failure_code: string | null; provider_binding_id: string | null; compliance_grandfathered_at: Date | null }>>`
      SELECT id, inbound_route_status, inbound_route_failure_code, provider_binding_id, compliance_grandfathered_at FROM messaging_endpoints WHERE phone_number_id = ${phoneNumberId}`)[0]!;
  const binding = async (accountId: string) =>
    (await sql<Array<{ id: string; status: string; remote_id: string | null; failure_code: string | null }>>`
      SELECT id, status, remote_id, failure_code FROM messaging_provider_bindings WHERE telephony_provider_account_id = ${accountId} AND deleted_at IS NULL`)[0];
  const dueNow = () => sql`UPDATE messaging_registrations SET next_reconcile_at = clock_timestamp() - interval '1 minute' WHERE next_reconcile_at IS NOT NULL`;
  const ledger = (org: string, recipient: string) => sql<Array<{ kind: string; source: string; keyword: string | null }>>`
    SELECT kind, source, keyword FROM messaging_consent_events WHERE org_id = ${org} AND recipient = ${recipient} ORDER BY recorded_at`;

  /** A signed Telnyx webhook, by the account's key, at a chosen time. */
  const telnyxPost = (path: string, body: string, privateKey = keysA1.privateKey, timestamp = Math.floor(Date.now() / 1000)) => inject({
    method: "POST", url: path, headers: telnyxSignature(privateKey, body, timestamp), payload: body,
  });
  const inboundEvent = (to: string, from: string, text: string, extra: Record<string, unknown> = {}, id?: string) => telnyxEvent("message.received", {
    id: crypto.randomUUID(), direction: "inbound", type: "SMS", text, from: { phone_number: from }, to: [{ phone_number: to, status: "webhook_delivered" }], media: [], ...extra,
  }, id);
  const deliveryEvent = (messageId: string, status: string, type = "message.finalized", errors: unknown[] = [], id?: string) => telnyxEvent(type, {
    id: messageId, direction: "outbound", type: "SMS", to: [{ phone_number: PERSON, status }], errors,
  }, id);

  async function telnyxAccount(id: string, org: string, apiKey: string, publicKey: string) {
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify({ apiKey, publicKey }), telephonyProviderAccountSecretAad(org, id));
    await sql`INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
              VALUES (${id}, ${org}, 'telnyx', ${id}, ${id}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
  }
  async function number(id: string, org: string, provider: string, accountId: string, value: string, extra: { ownedSmsUrl?: string } = {}) {
    await sql`INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, sms_enabled, telephony_provider_account_id, carrier_owned_sms_url)
              VALUES (${id}, ${org}, ${provider}, ${value}, ${id}, 'requires_setup', true, ${accountId}, ${extra.ownedSmsUrl ?? null})`;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!, { max: 4, prepare: false });
    telnyx = new FakeTelnyxAccounts();
    a1 = telnyx.add(KEY_A1);
    a2 = telnyx.add(KEY_A2);
    b1 = telnyx.add(KEY_B1);
    const adapter = app.get(TelnyxSmsProviderAdapter);
    adapter.clients = (apiKey) => new TelnyxMessagingClient(apiKey, { fetch: telnyx.fetch });
    adapter.profiles = (apiKey) => new TelnyxMessagingProfilePort(apiKey, { fetch: telnyx.fetch });
    app.get(TelnyxMessagingComplianceProvider).apiOptions = { fetch: telnyx.fetch };
    app.get(TwilioSmsProviderAdapter).clients = () => ({
      send: async (input) => {
        twilioTexts.push({ to: input.to });
        return { kind: "accepted" as const, sid: `SM${String(twilioTexts.length).padStart(32, "0")}`, status: "queued" };
      },
      price: async () => ({ kind: "pending" as const }),
    });
    bindings = app.get(MessagingProviderBindingService);
    reconciliation = app.get(UsMessagingReconciliationService);
    cookie = (await signup(app, "telnyx-sms@example.com", "Telnyx SMS Org")).cookie;
    await signup(app, "telnyx-sms-other@example.com", "Other Telnyx Org");
    orgId = (await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Telnyx SMS Org'`)[0]!.id;
    otherOrgId = (await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Other Telnyx Org'`)[0]!.id;
    for (const org of [orgId, otherOrgId]) {
      await sql`INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, updated_by, sms_enabled, sms_daily_cap)
                VALUES (${org}, false, ARRAY['1'], 'test', true, 1000)`;
    }
    await telnyxAccount("telacct_tx_a1", orgId, KEY_A1, keysA1.publicKey);
    await telnyxAccount("telacct_tx_a2", orgId, KEY_A2, keysA2.publicKey);
    await telnyxAccount("telacct_tx_b1", otherOrgId, KEY_B1, keysB1.publicKey);
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify({ accountSid: TWILIO_SID, authToken: TWILIO_TOKEN }), telephonyProviderAccountSecretAad(orgId, "telacct_tw"));
    await sql`INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
              VALUES ('telacct_tw', ${orgId}, 'twilio', 'tw', 'tw', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
    await number("pn_tx_long", orgId, "telnyx", "telacct_tx_a1", LONG);
    await number("pn_tx_tf", orgId, "telnyx", "telacct_tx_a1", TOLL_FREE);
    await number("pn_tx_long_2", orgId, "telnyx", "telacct_tx_a2", LONG_2);
    await number("pn_tw_long", orgId, "twilio", "telacct_tw", TWILIO_LONG, { ownedSmsUrl: `https://carrier.acalys.test/carrier/twilio/sms/pn_tw_long` });
    await number("pn_tx_other", otherOrgId, "telnyx", "telacct_tx_b1", OTHER_ORG);
    a1.numbers.push({ id: "100", phone_number: LONG, messaging_profile_id: null }, { id: "101", phone_number: TOLL_FREE, messaging_profile_id: null });
    a2.numbers.push({ id: "200", phone_number: LONG_2, messaging_profile_id: null });
    b1.numbers.push({ id: "300", phone_number: OTHER_ORG, messaging_profile_id: null });
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  describe("the route a Telnyx sender's texts come back on", () => {
    it("refuses to send from a sender not yet provably on Acalys' messaging profile, and asks Telnyx nothing", async () => {
      expect((await endpoint("pn_tx_long")).inbound_route_status).toBe("unverified");
      const refused = await send("pn_tx_long");
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json().error).toMatchObject({ code: "SMS_ENDPOINT_INBOUND_ROUTE_NOT_READY", details: { reasons: ["endpoint_inbound_route_unconfirmed"] } });
      expect(a1.messages).toEqual([]);
      expect(a1.mutations()).toEqual([]);
    });

    it("never treats a new Telnyx sender as one that predates US enforcement", async () => {
      for (const id of ["pn_tx_long", "pn_tx_tf", "pn_tx_long_2"]) expect((await endpoint(id)).compliance_grandfathered_at).toBeNull();
    });

    it("creates the profile Acalys owns, shaped as required, assigns each sender and reads it back", async () => {
      const swept = await bindings.sweep();
      expect(swept.failed).toBe(0);
      const owned = await binding("telacct_tx_a1");
      expect(owned).toMatchObject({ status: "ready" });
      expect(a1.profiles).toHaveLength(1);
      expect(a1.profiles[0]).toMatchObject({
        id: owned!.remote_id, name: `acalys-${owned!.id}`, webhook_url: `${BASE()}/carrier/telnyx/messaging/${owned!.id}`,
        webhook_failover_url: "", webhook_api_version: "2", enabled: true, number_pool_settings: null, whitelisted_destinations: ["CA", "US"],
      });
      expect(a1.numbers.map((number) => number.messaging_profile_id)).toEqual([owned!.remote_id, owned!.remote_id]);
      expect(await endpoint("pn_tx_long")).toMatchObject({ inbound_route_status: "confirmed", provider_binding_id: owned!.id });
      expect(await endpoint("pn_tx_tf")).toMatchObject({ inbound_route_status: "confirmed" });
      // The other organization's account has its own profile, by its own key.
      expect(b1.profiles).toHaveLength(1);
      expect(b1.profiles[0]!.id).not.toBe(owned!.remote_id);
    });

    it("changes nothing on a pass that finds everything as it should be", async () => {
      const before = a1.mutations().length;
      await sql`UPDATE messaging_provider_bindings SET last_reconciled_at = clock_timestamp() - interval '13 hours'`;
      await sql`UPDATE messaging_endpoints SET inbound_route_checked_at = clock_timestamp() - interval '7 hours'`;
      await bindings.sweep();
      expect(a1.mutations()).toHaveLength(before);
      expect(a1.profiles).toHaveLength(1);
    });

    it("puts back a profile someone changed, and confirms only what it read back", async () => {
      a1.profiles[0]!.webhook_url = "https://someone-else.example/hooks";
      a1.profiles[0]!.number_pool_settings = { long_code_weight: 1, toll_free_weight: 0, skip_unhealthy: true };
      await sql`UPDATE messaging_provider_bindings SET last_reconciled_at = clock_timestamp() - interval '13 hours'`;
      await bindings.sweep();
      expect(a1.profiles[0]).toMatchObject({ webhook_url: expect.stringContaining("/carrier/telnyx/messaging/"), number_pool_settings: null });
      expect(await binding("telacct_tx_a1")).toMatchObject({ status: "ready" });
    });

    it("adopts a profile whose create answer was lost, never making a second", async () => {
      const KEY_A3 = `KEY${"e".repeat(40)}`;
      const a3 = telnyx.add(KEY_A3);
      await telnyxAccount("telacct_tx_a3", orgId, KEY_A3, telnyxKeyPair().publicKey);
      await number("pn_tx_long_3", orgId, "telnyx", "telacct_tx_a3", "+14155550205");
      a3.numbers.push({ id: "400", phone_number: "+14155550205", messaging_profile_id: null });
      a3.failNext = { performed: true, kind: "503" };
      await bindings.sweep();
      expect(a3.profiles).toHaveLength(1);
      expect((await endpoint("pn_tx_long_3")).inbound_route_status).not.toBe("confirmed");
      await bindings.sweep();
      expect(a3.profiles).toHaveLength(1);
      expect(await binding("telacct_tx_a3")).toMatchObject({ status: "ready", remote_id: a3.profiles[0]!.id });
      expect((await endpoint("pn_tx_long_3")).inbound_route_status).toBe("confirmed");
    });

    it("does not confirm an assignment Telnyx answered but did not apply", async () => {
      // Moved off Acalys' profile in the Telnyx portal; Acalys puts it back -- and Telnyx drops the write.
      a2.numbers[0]!.messaging_profile_id = null;
      a2.ignoreNumberSettingsWrites = true;
      await bindings.reconcileEndpointNow(orgId, (await endpoint("pn_tx_long_2")).id);
      expect(await endpoint("pn_tx_long_2")).toMatchObject({ inbound_route_status: "failed", inbound_route_failure_code: "assignment_not_applied" });
      expect((await send("pn_tx_long_2")).json().error.code).toBe("SMS_ENDPOINT_INBOUND_ROUTE_NOT_READY");
      a2.ignoreNumberSettingsWrites = false;
      expect(await bindings.reconcileEndpointNow(orgId, (await endpoint("pn_tx_long_2")).id)).toBe("confirmed");
    });

    it("reports bindings and lets a sender's route be read back on request, within the organization only", async () => {
      const listed = await inject({ method: "GET", url: "/dashboard/v1/messaging/provider-bindings", headers: { cookie } });
      expect(listed.json().items).toEqual(expect.arrayContaining([expect.objectContaining({ provider: "telnyx", status: "ready", type: "messaging_profile" })]));
      expect(JSON.stringify(listed.json())).not.toContain(a1.profiles[0]!.id as string);
      const foreign = (await endpoint("pn_tx_other")).id;
      expect((await inject({ method: "POST", url: `/dashboard/v1/messaging/endpoints/${foreign}/inbound-route/reconcile`, headers: { cookie } })).statusCode).toBe(404);
    });
  });

  describe("inbound texts on the profile's webhook", () => {
    const path = async () => `/carrier/telnyx/messaging/${(await binding("telacct_tx_a1"))!.id}`;

    it("records a signed STOP once, and the ledger takes it", async () => {
      const body = inboundEvent(LONG, PERSON, "STOP", { autoresponse_type: "STOP" });
      const received = vi.spyOn(app.get(MessagingService), "receiveInbound");
      const first = await telnyxPost(await path(), body);
      expect(first.statusCode, first.body).toBe(200);
      // Telnyx redelivers: the same signed event is answered from its receipt, never processed again.
      expect((await telnyxPost(await path(), body)).statusCode).toBe(200);
      expect(received).toHaveBeenCalledTimes(1);
      received.mockRestore();
      expect(await sql`SELECT id FROM sms_messages WHERE org_id = ${orgId} AND direction = 'inbound' AND counterpart_number = ${PERSON}`).toHaveLength(1);
      expect(await ledger(orgId, PERSON)).toEqual([{ kind: "revoked", source: "inbound_keyword", keyword: "STOP" }]);
    });

    it("refuses an unsigned, re-signed, stale or foreign-signed text, with one answer for all", async () => {
      const body = inboundEvent(LONG, PERSON_2, "STOP");
      const answers = [
        await telnyxPost(await path(), body, keysA1.privateKey, Math.floor(Date.now() / 1000) - 400),
        await telnyxPost(await path(), body, keysB1.privateKey),
        await telnyxPost(await path(), body, keysA2.privateKey),
        await inject({ method: "POST", url: await path(), headers: { "content-type": "application/json" }, payload: body }),
        await telnyxPost("/carrier/telnyx/messaging/mpb_00000000000000000000000000", body),
        await telnyxPost("/carrier/telnyx/messaging/not-an-id", body),
      ];
      expect(answers.map((answer) => answer.statusCode)).toEqual([403, 403, 403, 403, 403, 403]);
      expect(new Set(answers.map((answer) => answer.body))).toEqual(new Set([""]));
      expect(await ledger(orgId, PERSON_2)).toEqual([]);
    });

    it("takes Telnyx's own opt-out signal as a revocation, and never its opt-in as a resubscription", async () => {
      const custom = "+14155559303";
      await telnyxPost(await path(), inboundEvent(LONG, custom, "XYZZY", { autoresponse_type: "STOP" }));
      expect(await ledger(orgId, custom)).toEqual([{ kind: "revoked", source: "provider", keyword: null }]);
      await telnyxPost(await path(), inboundEvent(LONG, custom, "JOIN", { autoresponse_type: "START" }));
      expect(await ledger(orgId, custom)).toHaveLength(1);
    });

    it("never lets one organization's profile record a text for another organization's number", async () => {
      await telnyxPost(await path(), inboundEvent(OTHER_ORG, "+14155559304", "STOP"));
      expect(await ledger(otherOrgId, "+14155559304")).toEqual([]);
      expect(await ledger(orgId, "+14155559304")).toEqual([]);
    });
  });

  describe("one consent ledger for both providers", () => {
    it("a STOP received over Telnyx stops a text over Twilio", async () => {
      const before = twilioTexts.length;
      const refused = await send("pn_tw_long", PERSON);
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json().error.code).toBe("SMS_RECIPIENT_OPTED_OUT");
      expect(twilioTexts).toHaveLength(before);
    });

    it("a STOP received over Twilio stops a text over Telnyx", async () => {
      const params = { MessageSid: `SM${"7".repeat(32)}`, AccountSid: TWILIO_SID, From: PERSON_2, To: TWILIO_LONG, Body: "STOP" };
      const route = "/carrier/twilio/sms/pn_tw_long";
      const stop = await inject({
        method: "POST", url: route, payload: new URLSearchParams(params).toString(), headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-twilio-signature": createHmac("sha1", TWILIO_TOKEN).update(Buffer.from(twilioSignatureBase(`${BASE()}${route}`, params), "utf8")).digest("base64"),
        },
      });
      expect(stop.statusCode, stop.body).toBe(200);
      const refused = await send("pn_tx_long", PERSON_2);
      expect(refused.statusCode, refused.body).toBe(422);
      expect(refused.json().error.code).toBe("SMS_RECIPIENT_OPTED_OUT");
      expect(a1.messages).toEqual([]);
    });
  });

  describe("the US policy, unchanged, over Telnyx registrations", () => {
    it("refuses a Telnyx 10DLC sender without a campaign, and a toll-free one without verification", async () => {
      const long = await send("pn_tx_long", "+14155559310");
      expect(long.statusCode, long.body).toBe(409);
      expect(long.json().error).toMatchObject({ code: "SMS_REGISTRATION_REQUIRED", details: { requirement: "US_A2P_CAMPAIGN_REQUIRED", policyId: "us-sms" } });
      const tollFree = await send("pn_tx_tf", "+14155559310");
      expect(tollFree.json().error).toMatchObject({ code: "SMS_REGISTRATION_REQUIRED", details: { requirement: "US_TFV_REQUIRED" } });
      expect(a1.messages).toEqual([]);
    });

    it("publishes each provider's shape and requirements, Telnyx's included", async () => {
      const requirements = (await us("GET", "/requirements")).json();
      expect(requirements.providerCapabilities.telnyx).toMatchObject({
        brandRegistration: "api", soleProprietorVerification: "otp", campaignContainer: "none", campaignReference: "reference_id",
        tollFreeBusinessIdentity: "contact_and_address", shortCode: "not_supported",
      });
      expect(requirements.providerCapabilities.twilio).toMatchObject({ campaignContainer: "messaging_service", brandRegistration: "console_only" });
      expect(requirements.providerRequirements.telnyx.tollFree.useCaseCategories.values).toContain("Appointments");
      expect(requirements.policy).toMatchObject({ id: "us-sms", version: "2026-10-03.1" });
    });
  });

  let brandId: string;
  let campaignId: string;

  describe("brands, drafted here and registered through Telnyx", () => {
    const brandDraft = {
      providerAccountId: "telacct_tx_a1", entityType: "PRIVATE_PROFIT", displayName: "Example Clinic", companyName: "Example Clinic LLC",
      vertical: "HEALTHCARE", website: "https://example.com", country: "US", ein: "12-3456789", phone: "+14155550100", email: "ops@example.com",
      street: "1 Main St", city: "Austin", state: "TX", postalCode: "78701",
    };

    it("refuses a brand draft where the provider registers brands in its own console", async () => {
      const refused = await us("POST", "/brands", { ...brandDraft, providerAccountId: "telacct_tw" });
      expect(refused.json().error.code).toBe("US_BRAND_REGISTRATION_NOT_SUPPORTED");
    });

    it("keeps a draft's tax id, contact and address encrypted, and shows them masked", async () => {
      const draft = await us("POST", "/brands", brandDraft);
      expect(draft.statusCode, draft.body).toBe(201);
      brandId = draft.json().id;
      expect(draft.json()).toMatchObject({ status: "draft", origin: "acalys", draft: { displayName: "Example Clinic", einMasked: "••••6789", phoneMasked: "••••0100", streetProvided: true } });
      expect(JSON.stringify(draft.json())).not.toMatch(/3456789|1 Main St|78701/);
      const [raw] = await sql<Array<Record<string, unknown>>>`SELECT * FROM us_a2p_brands WHERE id = ${brandId}`;
      expect(JSON.stringify(raw)).not.toMatch(/3456789|ops@example\.com|1 Main St|4155550100/);
      expect(a1.brands).toEqual([]);
    });

    it("submits only with the fee acknowledged and an Idempotency-Key, once", async () => {
      expect((await us("POST", `/brands/${brandId}/submit`, { acknowledgeFees: true })).json().error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
      expect((await us("POST", `/brands/${brandId}/submit`, { acknowledgeFees: false }, key())).json().error.code).toBe("US_REGISTRATION_FEES_NOT_ACKNOWLEDGED");
      expect(a1.brands).toEqual([]);
      const submitKey = key();
      const submitted = await us("POST", `/brands/${brandId}/submit`, { acknowledgeFees: true }, submitKey);
      expect(submitted.json()).toMatchObject({ status: "pending", brandRegistrationSid: a1.brands[0]!.brandId });
      expect((await us("POST", `/brands/${brandId}/submit`, { acknowledgeFees: true }, submitKey)).json().id).toBe(brandId);
      expect(a1.brands).toHaveLength(1);
      expect(a1.brands[0]).toMatchObject({ ein: "12-3456789", email: "ops@example.com" });
    });

    it("becomes approved only when Telnyx says the identity is verified", async () => {
      a1.brands[0]!.status = "OK";
      await dueNow();
      await reconciliation.sweep();
      expect((await us("GET", `/brands/${brandId}`)).json()).toMatchObject({ status: "pending", identityStatus: "SELF_DECLARED" });
      a1.brands[0]!.identityStatus = "VERIFIED";
      await dueNow();
      await reconciliation.sweep();
      expect((await us("GET", `/brands/${brandId}`)).json()).toMatchObject({ status: "approved", usable: true });
    });

    it("finds a brand whose answer was lost by what it was submitted as, never registering it twice", async () => {
      const draft = (await us("POST", "/brands", { ...brandDraft, displayName: "Example Annex" })).json();
      a1.failNext = { performed: true, kind: "throw" };
      const lost = await us("POST", `/brands/${draft.id}/submit`, { acknowledgeFees: true }, key());
      expect(lost.json()).toMatchObject({ status: "draft", lastOperation: { state: "outcome_unknown" } });
      expect((await us("POST", `/brands/${draft.id}/submit`, { acknowledgeFees: true }, key())).json().error.code).toBe("US_REGISTRATION_OPERATION_IN_PROGRESS");
      await sql`UPDATE messaging_registration_operations SET started_at = clock_timestamp() - interval '2 minutes' WHERE state = 'outcome_unknown'`;
      await reconciliation.sweep();
      expect((await us("GET", `/brands/${draft.id}`)).json()).toMatchObject({ status: "pending", lastOperation: { state: "succeeded" } });
      expect(a1.brands.filter((brand) => brand.displayName === "Example Annex")).toHaveLength(1);
    });

    it("verifies a sole proprietor by the PIN Telnyx texts, and never keeps the PIN", async () => {
      const draft = (await us("POST", "/brands", {
        providerAccountId: "telacct_tx_a1", entityType: "SOLE_PROPRIETOR", displayName: "Jane Smith Consulting", firstName: "Jane", lastName: "Smith",
        vertical: "PROFESSIONAL", country: "US", phone: "+12025551234", mobilePhone: "+12025559876", email: "jane@example.com",
        street: "2 Main St", city: "Austin", state: "TX", postalCode: "78701",
      })).json();
      expect((await us("POST", `/brands/${draft.id}/otp`, undefined, key())).json().error.code).toBe("US_A2P_BRAND_NOT_SUBMITTED");
      await us("POST", `/brands/${draft.id}/submit`, { acknowledgeFees: true }, key());
      expect((await us("POST", `/brands/${draft.id}/otp/verify`, { pin: "123456" }, key())).json().error.code).toBe("US_BRAND_OTP_NOT_REQUESTED");
      expect((await us("POST", `/brands/${draft.id}/otp`, undefined, key())).json()).toMatchObject({ otp: { status: "PENDING" } });
      const wrong = await us("POST", `/brands/${draft.id}/otp/verify`, { pin: "654321" }, key());
      expect(wrong.json().error.code).toBe("US_BRAND_OTP_REJECTED");
      expect((await us("POST", `/brands/${draft.id}/otp/verify`, { pin: "123456" }, key())).json()).toMatchObject({ otp: { status: "VERIFIED" } });
      await dueNow();
      await reconciliation.sweep();
      expect((await us("GET", `/brands/${draft.id}`)).json()).toMatchObject({ status: "approved" });
      for (const table of ["messaging_registration_operations", "audit_events", "us_a2p_brands", "messaging_registrations"]) {
        const rows = await sql.unsafe(`SELECT * FROM ${table} WHERE org_id = $1`, [orgId]);
        expect(JSON.stringify(rows), table).not.toMatch(/123456|654321/);
      }
    });
  });

  describe("campaigns, found again by Acalys' own reference", () => {
    it("drafts a stand-alone campaign, refusing a container Telnyx does not have", async () => {
      expect((await us("POST", "/campaigns", { brandId, useCase: "ACCOUNT_NOTIFICATION", messagingServiceSid: "MG123" })).json().error.code)
        .toBe("US_A2P_SERVICE_NOT_APPLICABLE");
      const draft = await us("POST", "/campaigns", {
        brandId, useCase: "ACCOUNT_NOTIFICATION", description: "Appointment reminders and visit updates for patients of the clinic.",
        messageFlow: "Patients opt in by ticking a box on the clinic's online booking form before they confirm.",
        messageSamples: ["Your appointment is tomorrow at 3pm. Reply STOP to opt out.", "Your test results are ready in the portal. Reply STOP to opt out."],
        hasEmbeddedLinks: false, hasEmbeddedPhone: false, optOutKeywords: ["STOP"],
        privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms",
      });
      expect(draft.statusCode, draft.body).toBe(201);
      expect(draft.json()).toMatchObject({ campaignContainer: "none", messagingServiceSid: null, status: "draft" });
      campaignId = draft.json().id;
    });

    it("submits only with the fees and Telnyx's campaign terms acknowledged, carrying the campaign's own id", async () => {
      expect((await us("POST", `/campaigns/${campaignId}/submit`, { acknowledgeFees: true }, key())).json().error.code).toBe("US_PROVIDER_TERMS_NOT_ACKNOWLEDGED");
      const lostKey = key();
      a1.failNext = { performed: true, kind: "503" };
      const lost = await us("POST", `/campaigns/${campaignId}/submit`, { acknowledgeFees: true, acknowledgeProviderTerms: true }, lostKey);
      expect(lost.json()).toMatchObject({ status: "draft", lastOperation: { state: "outcome_unknown" } });
      await sql`UPDATE messaging_registration_operations SET started_at = clock_timestamp() - interval '2 minutes' WHERE state = 'outcome_unknown'`;
      await reconciliation.sweep();
      expect(a1.campaigns).toHaveLength(1);
      expect(a1.campaigns[0]).toMatchObject({ referenceId: campaignId, termsAndConditions: true, brandId: a1.brands[0]!.brandId });
      expect((await us("GET", `/campaigns/${campaignId}`)).json()).toMatchObject({ status: "submitted", campaignSid: a1.campaigns[0]!.campaignId });
    });

    it("never reads Telnyx's ACTIVE as approval: a campaign under review keeps the sender pending", async () => {
      a1.campaigns[0]!.campaignStatus = "TCR_ACCEPTED";
      await dueNow();
      await reconciliation.sweep();
      expect((await us("GET", `/campaigns/${campaignId}`)).json()).toMatchObject({ status: "pending", providerStatus: "TCR_ACCEPTED" });
      a1.campaigns[0]!.campaignStatus = "MNO_PROVISIONED";
      await dueNow();
      await reconciliation.sweep();
      expect((await us("GET", `/campaigns/${campaignId}`)).json()).toMatchObject({ status: "approved" });
    });

    it("refuses a sender on another Telnyx account than the campaign", async () => {
      const refused = await us("POST", `/campaigns/${campaignId}/senders`, { endpointId: (await endpoint("pn_tx_long_2")).id }, key());
      expect(refused.json().error.code).toBe("US_REGISTRATION_ACCOUNT_MISMATCH");
      expect(a1.assignments).toEqual([]);
    });

    it("confirms an assignment only once Telnyx shows it assigned", async () => {
      a1.assignmentMode = "pending";
      const attached = await us("POST", `/campaigns/${campaignId}/senders`, { endpointId: (await endpoint("pn_tx_long")).id }, key());
      expect(attached.json().senders).toEqual([expect.objectContaining({ assignmentStatus: "pending" })]);
      expect(a1.assignments).toEqual([expect.objectContaining({ phoneNumber: LONG, campaignId: a1.campaigns[0]!.campaignId })]);
      const pending = await send("pn_tx_long", "+14155559320");
      expect(pending.statusCode, pending.body).toBe(409);
      expect(a1.messages).toEqual([]);
      a1.assignments[0]!.assignmentStatus = "ASSIGNED";
      await dueNow();
      await reconciliation.sweep();
      expect((await us("GET", `/campaigns/${campaignId}`)).json().senders).toEqual([expect.objectContaining({ assignmentStatus: "confirmed" })]);
    });
  });

  let messageId: string;

  describe("sending and delivery over Telnyx", () => {
    it("sends once it is registered, naming Acalys' delivery URL", async () => {
      const sent = await send("pn_tx_long", "+14155559320");
      expect(sent.statusCode, sent.body).toBe(201);
      messageId = sent.json().id;
      expect(sent.json()).toMatchObject({ state: "queued" });
      expect(a1.messages).toHaveLength(1);
      expect(a1.messages[0]).toMatchObject({
        from: LONG, text: "Your order shipped.", use_profile_webhooks: false,
        webhook_url: `${BASE()}/carrier/telnyx/sms-status/${(await endpoint("pn_tx_long")).id}/${messageId}`,
      });
    });

    it("moves a message forward on signed reports only, never back, and once per event", async () => {
      const telnyxId = a1.messages[0]!.id as string;
      const route = `/carrier/telnyx/sms-status/${(await endpoint("pn_tx_long")).id}/${messageId}`;
      const delivered = deliveryEvent(telnyxId, "delivered");
      expect((await telnyxPost(route, delivered)).statusCode).toBe(200);
      expect((await telnyxPost(route, deliveryEvent(telnyxId, "sent", "message.sent"))).statusCode).toBe(200);
      expect((await telnyxPost(route, delivered)).statusCode).toBe(200);
      const [row] = await sql<Array<{ state: string; provider_message_id: string }>>`SELECT state, provider_message_id FROM sms_messages WHERE id = ${messageId}`;
      expect(row).toEqual({ state: "delivered", provider_message_id: telnyxId });
      // Another account's signature, or another organization's endpoint in the path: refused.
      expect((await telnyxPost(route, delivered, keysB1.privateKey)).statusCode).toBe(403);
      const foreign = `/carrier/telnyx/sms-status/${(await endpoint("pn_tx_other")).id}/${messageId}`;
      expect((await telnyxPost(foreign, delivered, keysB1.privateKey)).statusCode).toBe(200);
      expect((await sql<Array<{ state: string }>>`SELECT state FROM sms_messages WHERE id = ${messageId}`)[0]!.state).toBe("delivered");
    });

    it("reads a STOP block reported on delivery as the recipient's opt-out", async () => {
      const recipient = "+14155559321";
      const sent = (await send("pn_tx_long", recipient)).json();
      const telnyxId = a1.messages.at(-1)!.id as string;
      const route = `/carrier/telnyx/sms-status/${(await endpoint("pn_tx_long")).id}/${sent.id}`;
      await telnyxPost(route, deliveryEvent(telnyxId, "delivery_failed", "message.finalized", [{ code: "40300", title: "Blocked due to STOP message" }]));
      expect((await sql`SELECT failure_code, provider_error_code FROM sms_messages WHERE id = ${sent.id}`)[0]).toEqual({ failure_code: "recipient_opted_out", provider_error_code: "40300" });
      expect(await ledger(orgId, recipient)).toEqual([{ kind: "revoked", source: "provider", keyword: null }]);
    });

    it("never sends again after an answer that was lost, whatever runs next", async () => {
      const before = a1.messages.length;
      a1.failNext = { performed: true, kind: "503" };
      const lost = await send("pn_tx_long", "+14155559322");
      expect(lost.json()).toMatchObject({ state: "outcome_unknown" });
      expect(a1.messages).toHaveLength(before + 1);
      await bindings.sweep();
      await reconciliation.sweep();
      expect(a1.calls.filter((call) => call.path === "/messages" && call.method === "POST")).toHaveLength(before + 1);
    });

    it("decides again at dispatch: a route lost after admission sends nothing", async () => {
      const compliance = app.get(MessagingComplianceService);
      const original = compliance.evaluateTx.bind(compliance);
      const spy = vi.spyOn(compliance, "evaluateTx").mockImplementation(async (tx, intent, stage) => {
        const verdict = await original(tx, intent, stage);
        if (stage === "admission") await sql`UPDATE messaging_endpoints SET inbound_route_status = 'removed', provider_binding_id = NULL WHERE phone_number_id = 'pn_tx_long'`;
        return verdict;
      });
      const before = a1.messages.length;
      try {
        const message = (await send("pn_tx_long", "+14155559323")).json();
        expect(message).toMatchObject({ state: "failed", failureCode: "compliance_blocked" });
        expect(a1.messages).toHaveLength(before);
      } finally {
        spy.mockRestore();
        await bindings.reconcileEndpointNow(orgId, (await endpoint("pn_tx_long")).id);
      }
      expect((await endpoint("pn_tx_long")).inbound_route_status).toBe("confirmed");
    });
  });

  describe("toll-free verification with the business's own contact", () => {
    let tfvId: string;
    const contact = {
      contactFirstName: "Ada", contactLastName: "Lovelace", contactEmail: "ada@example.com", contactPhone: "+14155550100",
      addressLine1: "1 Main St", city: "Austin", state: "Texas", postalCode: "78701",
    };

    it("takes Telnyx's own enumerations and details, not a business profile", async () => {
      const endpointId = (await endpoint("pn_tx_tf")).id;
      expect((await us("POST", "/toll-free-verifications", { endpointId, businessProfileId: "usbp_x" })).json().error.code).toBe("US_BUSINESS_PROFILE_NOT_APPLICABLE");
      const twilioCategory = await us("POST", "/toll-free-verifications", { endpointId, useCaseCategories: ["ACCOUNT_NOTIFICATIONS"] });
      expect(twilioCategory.json().error).toMatchObject({ code: "US_TFV_VALUE_NOT_OFFERED", details: { problems: [{ field: "useCaseCategories", code: "not_offered_by_provider" }] } });
      const draft = await us("POST", "/toll-free-verifications", {
        endpointId, businessName: "Example Clinic", businessWebsite: "https://example.com", businessType: "PRIVATE_PROFIT",
        businessRegistrationNumber: "12-3456789", businessRegistrationAuthority: "EIN", businessRegistrationCountry: "US",
        useCaseCategories: ["Appointments"], useCaseSummary: "Appointment reminders.", productionMessageSample: "Your appointment is tomorrow at 3pm.",
        optInWorkflow: "Patients opt in on the booking form.", optInImageUrls: ["https://example.com/optin.png"], messageVolume: "1,000",
        privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms", contact,
      });
      expect(draft.statusCode, draft.body).toBe(201);
      tfvId = draft.json().id;
      expect(draft.json()).toMatchObject({ contact: { contactFirstName: "Ada", contactPhoneMasked: "••••0100", addressProvided: true } });
      const [raw] = await sql<Array<Record<string, unknown>>>`SELECT * FROM us_toll_free_verifications WHERE id = ${tfvId}`;
      expect(JSON.stringify(raw)).not.toMatch(/3456789|ada@example\.com|1 Main St|Lovelace/);
    });

    it("refuses an incomplete submission before asking Telnyx", async () => {
      const incomplete = await us("POST", `/toll-free-verifications/${tfvId}/submit`, {}, key());
      expect(incomplete.json().error).toMatchObject({ code: "US_TFV_INCOMPLETE", details: { problems: [{ field: "additionalInformation", code: "required" }] } });
      expect(a1.verifications).toEqual([]);
    });

    it("finds a verification whose answer was lost by its number and time, and approves only on Telnyx's word", async () => {
      await us("PATCH", `/toll-free-verifications/${tfvId}`, { additionalInformation: "Clinic reminders only." });
      a1.failNext = { performed: true, kind: "throw" };
      const lost = await us("POST", `/toll-free-verifications/${tfvId}/submit`, {}, key());
      expect(lost.json()).toMatchObject({ status: "draft", lastOperation: { state: "outcome_unknown" } });
      await sql`UPDATE messaging_registration_operations SET started_at = clock_timestamp() - interval '2 minutes' WHERE state = 'outcome_unknown'`;
      await reconciliation.sweep();
      expect(a1.verifications).toHaveLength(1);
      expect(a1.verifications[0]).toMatchObject({ businessContactEmail: "ada@example.com", useCase: "Appointments", phoneNumbers: [{ phoneNumber: TOLL_FREE }] });
      expect((await us("GET", `/toll-free-verifications/${tfvId}`)).json()).toMatchObject({ status: "pending", lastOperation: { state: "succeeded" } });
      expect((await send("pn_tx_tf", "+14155559330")).json().error.details.requirement).toBe("US_TFV_PENDING");
      // Telnyx sends it back to the business: it may be corrected and resubmitted -- the same verification, never a second.
      a1.verifications[0]!.verificationStatus = "Waiting For Customer";
      await dueNow();
      await reconciliation.sweep();
      expect((await us("GET", `/toll-free-verifications/${tfvId}`)).json()).toMatchObject({ status: "action_required", editAllowed: true });
      const corrected = await us("PATCH", `/toll-free-verifications/${tfvId}`, { useCaseSummary: "Appointment reminders for patients." });
      expect(corrected.statusCode, corrected.body).toBe(200);
      const resubmitted = await us("POST", `/toll-free-verifications/${tfvId}/submit`, {}, key());
      expect(resubmitted.json()).toMatchObject({ status: "pending", lastOperation: { operation: "update_toll_free_verification", state: "succeeded" } });
      expect(a1.verifications).toHaveLength(1);
      expect(a1.verifications[0]).toMatchObject({ useCaseSummary: "Appointment reminders for patients.", verificationStatus: "In Progress" });
      a1.verifications[0]!.verificationStatus = "Verified";
      await dueNow();
      await reconciliation.sweep();
      const sent = await send("pn_tx_tf", "+14155559330");
      expect(sent.statusCode, sent.body).toBe(201);
    });
  });

  describe("turning SMS off, and moving a sender", () => {
    it("takes a sender off Acalys' profile when SMS is turned off, and only Acalys' profile", async () => {
      await sql`UPDATE phone_numbers SET sms_enabled = false, revision = revision + 1 WHERE id = 'pn_tx_long_2'`;
      await bindings.sweep();
      expect(a2.numbers[0]!.messaging_profile_id).toBeNull();
      expect(await endpoint("pn_tx_long_2")).toMatchObject({ inbound_route_status: "removed", provider_binding_id: null });
    });

    it("starts a sender over, and never grandfathers it, when its number adopts a provider account", async () => {
      // A registration from before carrier accounts, holding its own credential envelope -- the one
      // way a number's account can change -- and, as if it predated enforcement, grandfathered.
      await sql`INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, sms_enabled,
                  provider_secret_ciphertext, provider_secret_iv, provider_secret_tag, provider_secret_key_version)
                VALUES ('pn_tx_legacy', ${orgId}, 'telnyx', '+14155550206', 'legacy', 'requires_setup', true, 'c', 'i', 't', 1)`;
      await sql`UPDATE messaging_endpoints SET compliance_grandfathered_at = clock_timestamp() - interval '30 days' WHERE phone_number_id = 'pn_tx_legacy'`;
      await sql`UPDATE phone_numbers SET telephony_provider_account_id = 'telacct_tx_a1', provider_secret_ciphertext = NULL, provider_secret_iv = NULL,
                  provider_secret_tag = NULL, provider_secret_key_version = NULL WHERE id = 'pn_tx_legacy'`;
      expect(await endpoint("pn_tx_legacy")).toMatchObject({ inbound_route_status: "pending", provider_binding_id: null, compliance_grandfathered_at: null });
      expect((await send("pn_tx_legacy", "+14155559340")).json().error.code).toBe("SMS_ENDPOINT_INBOUND_ROUTE_NOT_READY");
    });
  });
});
