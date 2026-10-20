import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { Database } from "../../src/common/db/database.js";
import { ApiError } from "../../src/common/errors/api-error.js";
import { phoneNumberSecretAad } from "../../src/modules/phone-numbers/phone-number-secret.js";
import { MessagingService } from "../../src/modules/messaging/messaging.service.js";
import { endpointById } from "../../src/modules/messaging/messaging-endpoints.js";
import { SmsProviderRegistry } from "../../src/modules/messaging/sms-provider-registry.js";
import { collectSmsPrices } from "../../src/modules/messaging/sms-pricing.js";
import { TelephonyCarrierCredentialResolver } from "../../src/modules/telephony-provider-accounts/telephony-carrier-credential-resolver.js";
import { FakeSmsProviderAdapter, FAKE_SMS_PROVIDER } from "../helpers/fake-sms-provider.js";
import { signup } from "../helpers/files-kb-fixtures.js";

/**
 * SMS foundation phase 1, against real Postgres.
 *
 * The generic core is driven by a second provider that exists only in tests: if the core still
 * assumed Twilio anywhere, these sends, receipts, opt-outs and prices would not work. Then the
 * endpoint model's invariants: what the projection from phone numbers keeps in step, what the
 * schema refuses, and that one organization can never touch another's sender.
 */

const PERSON = "+14155559001";
const OTHER_PERSON = "+14155559002";

describe.sequential("SMS foundation: a provider-neutral core", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let messaging: MessagingService;
  let fake: FakeSmsProviderAdapter;
  let orgId: string;
  let otherOrgId: string;
  let cookie: string;
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  let keyCounter = 0;
  const key = () => `foundation-${++keyCounter}`;

  const endpoint = async (id: string, values: { org?: string; kind: string; address: string; country: string | null; provider?: string; active?: boolean }) => {
    await sql`
      INSERT INTO messaging_endpoints (id, org_id, kind, address, country, provider, sender_class, active)
      VALUES (${id}, ${values.org ?? orgId}, ${values.kind}, ${values.address}, ${values.country}, ${values.provider ?? FAKE_SMS_PROVIDER},
              ${values.kind === "alphanumeric" ? "alphanumeric" : "long_code"}, ${values.active ?? true})`;
  };
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return error instanceof ApiError ? { status: error.statusCode, code: error.code } : { error };
    }
    return null;
  };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    fake = new FakeSmsProviderAdapter();
    app.get(SmsProviderRegistry).register(fake);
    messaging = app.get(MessagingService);
    const owner = await signup(app, "foundation@example.com", "Foundation Org");
    cookie = owner.cookie;
    await signup(app, "foundation-other@example.com", "Other Foundation Org");
    orgId = (await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Foundation Org'`)[0]!.id;
    otherOrgId = (await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Other Foundation Org'`)[0]!.id;
    for (const org of [orgId, otherOrgId]) {
      await sql`
        INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, updated_by, sms_enabled, sms_daily_cap)
        VALUES (${org}, false, ARRAY['1'], 'test', true, 1000)`;
    }
    // XA/XB are the fake's own test territories (see FakeSmsProviderAdapter).
    await endpoint("msep_fake_alpha", { kind: "alphanumeric", address: "ACALYS", country: "XA" });
    await endpoint("msep_fake_long", { kind: "e164", address: "+15005550100", country: "XA" });
    await endpoint("msep_fake_rx_only", { kind: "e164", address: "+15005550101", country: "XB" });
    await endpoint("msep_fake_off", { kind: "alphanumeric", address: "ACALYSOFF", country: "XA", active: false });
    await endpoint("msep_fake_nowhere", { kind: "alphanumeric", address: "NOWHERE", country: "ZZ" });
    await endpoint("msep_unregistered", { kind: "alphanumeric", address: "BANDWIDTH", country: "XA", provider: "bandwidth" });
    await endpoint("msep_other_org", { org: otherOrgId, kind: "alphanumeric", address: "THEIRS", country: "XA" });
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  beforeEach(() => { fake.sends.length = 0; fake.next = null; });

  it("sends from an alphanumeric sender that is no phone number, through the fake provider", async () => {
    const message = await messaging.send(orgId, { endpointId: "msep_fake_alpha", to: PERSON, body: "Your code is 1234" }, { source: "api" }, key());
    expect(message).toMatchObject({ phoneNumberId: null, endpointId: "msep_fake_alpha", from: "ACALYS", to: PERSON, state: "queued", direction: "outbound" });
    expect(fake.sends).toEqual([{
      credentials: null, from: { kind: "alphanumeric", address: "ACALYS", providerResourceId: null },
      to: PERSON, body: "Your code is 1234", statusCallbackUrl: null,
    }]);
    const [row] = await sql<Array<{ provider: string; provider_message_id: string; acalys_number: string }>>`
      SELECT provider, provider_message_id, acalys_number FROM sms_messages WHERE id = ${message.id}`;
    // A non-Twilio provider and a UUID-shaped provider id are stored as they are.
    expect(row).toMatchObject({ provider: "fakesms", acalys_number: "ACALYS" });
    expect(row!.provider_message_id).toMatch(/^0b5e[0-9]{4}-/);
  });

  it("refuses senders by the typed endpoint errors, sending nothing", async () => {
    const send = (endpointId: string) => refusal(messaging.send(orgId, { endpointId, to: PERSON, body: "x" }, { source: "api" }, key()));
    expect(await send("msep_does_not_exist")).toEqual({ status: 404, code: "SMS_ENDPOINT_NOT_FOUND" });
    // Another organization's sender is indistinguishable from none.
    expect(await send("msep_other_org")).toEqual({ status: 404, code: "SMS_ENDPOINT_NOT_FOUND" });
    expect(await send("msep_fake_off")).toEqual({ status: 409, code: "SMS_ENDPOINT_INACTIVE" });
    expect(await send("msep_unregistered")).toEqual({ status: 409, code: "SMS_PROVIDER_NOT_IMPLEMENTED" });
    expect(await send("msep_fake_nowhere")).toEqual({ status: 409, code: "SMS_PROVIDER_UNAVAILABLE" });
    expect(await send("msep_fake_rx_only")).toEqual({ status: 409, code: "SMS_OUTBOUND_UNSUPPORTED" });
    expect(fake.sends).toEqual([]);
    const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM sms_messages WHERE endpoint_id <> 'msep_fake_alpha'`;
    expect(n).toBe(0);
  });

  it("an unknown outcome is recorded, never sent again, and replays by key", async () => {
    fake.next = "throw";
    const first = await messaging.send(orgId, { endpointId: "msep_fake_alpha", to: PERSON, body: "Lost" }, { source: "api" }, "lost-1");
    expect(first.state).toBe("outcome_unknown");
    const again = await messaging.send(orgId, { endpointId: "msep_fake_alpha", to: PERSON, body: "Lost" }, { source: "api" }, "lost-1");
    expect(again.id).toBe(first.id);
    expect(fake.sends).toHaveLength(1);
    // The same key from a different sender is a different request.
    expect(await refusal(messaging.send(orgId, { endpointId: "msep_fake_long", to: PERSON, body: "Lost" }, { source: "api" }, "lost-1")))
      .toEqual({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
  });

  it("a provider's opt-out refusal suppresses the recipient for every sender and provider", async () => {
    fake.next = { type: "refused", failure: { code: "recipient_opted_out", category: "destination_refused", providerCode: "UNSUB-7", retryability: "permanent" } };
    const refused = await messaging.send(orgId, { endpointId: "msep_fake_alpha", to: OTHER_PERSON, body: "Hi" }, { source: "api" }, key());
    expect(refused).toMatchObject({ state: "failed", failureCode: "recipient_opted_out", carrierErrorCode: null, providerErrorCode: "UNSUB-7" });
    expect(await refusal(messaging.send(orgId, { endpointId: "msep_fake_long", to: OTHER_PERSON, body: "Hi" }, { source: "api" }, key())))
      .toEqual({ status: 422, code: "SMS_RECIPIENT_OPTED_OUT" });
    expect(fake.sends).toHaveLength(1);
    // Per organization: another organization may still text them.
    const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM sms_recipient_consents WHERE org_id = ${otherOrgId}`;
    expect(n).toBe(0);
  });

  it("applies normalized delivery events forward only, for the right endpoint and provider", async () => {
    const message = await messaging.send(orgId, { endpointId: "msep_fake_long", to: PERSON, body: "Track me" }, { source: "api" }, key());
    const [{ provider_message_id: id }] = await sql<[{ provider_message_id: string }]>`SELECT provider_message_id FROM sms_messages WHERE id = ${message.id}`;
    const event = (state: "sent" | "delivered" | "queued", provider = FAKE_SMS_PROVIDER, providerMessageId = id) =>
      ({ provider, providerMessageId, state, occurredAt: new Date() });
    const apply = (endpointId: string, e: ReturnType<typeof event>, org = orgId) =>
      messaging.applyDeliveryEvent({ orgId: org, endpointId, messageId: message.id, event: e });
    expect(await apply("msep_fake_alpha", event("delivered"))).toBe("ignored");
    expect(await apply("msep_fake_long", event("delivered", "twilio"))).toBe("ignored");
    expect(await apply("msep_fake_long", event("delivered", FAKE_SMS_PROVIDER, "another-id"))).toBe("ignored");
    expect(await apply("msep_fake_long", event("delivered"), otherOrgId)).toBe("ignored");
    expect(await apply("msep_fake_long", event("delivered"))).toBe("applied");
    expect(await apply("msep_fake_long", event("sent"))).toBe("ignored");
    expect((await messaging.get(orgId, message.id)).state).toBe("delivered");
  });

  it("records inbound texts once, honours STOP, and ignores endpoints that cannot receive", async () => {
    const db = app.get(Database).db;
    const long = (await endpointById(db, orgId, "msep_fake_long"))!;
    const alpha = (await endpointById(db, orgId, "msep_fake_alpha"))!;
    const text = (id: string, body: string, to = "+15005550100") =>
      ({ channel: "sms" as const, provider: FAKE_SMS_PROVIDER, providerMessageId: id, from: "+14155559003", to, text: body, media: [], receivedAt: new Date() });
    expect(await messaging.receiveInbound(long, text("in-1", "STOP"))).toBe("recorded");
    expect(await messaging.receiveInbound(long, text("in-1", "STOP"))).toBe("duplicate");
    expect(await messaging.receiveInbound(long, text("in-2", "hi", "+15005550199"))).toBe("ignored");
    expect(await messaging.receiveInbound(alpha, text("in-3", "hi", "ACALYS"))).toBe("ignored");
    expect(await messaging.receiveInbound(long, { ...text("in-4", "hi"), provider: "twilio" })).toBe("ignored");
    expect(await refusal(messaging.send(orgId, { endpointId: "msep_fake_long", to: "+14155559003", body: "x" }, { source: "api" }, key())))
      .toEqual({ status: 422, code: "SMS_RECIPIENT_OPTED_OUT" });
    const [row] = await sql<Array<{ phone_number_id: string | null; endpoint_id: string }>>`
      SELECT phone_number_id, endpoint_id FROM sms_messages WHERE provider = 'fakesms' AND provider_message_id = 'in-1'`;
    expect(row).toEqual({ phone_number_id: null, endpoint_id: "msep_fake_long" });
  });

  it("prices through the message's own provider", async () => {
    await sql`
      INSERT INTO sms_messages (id, org_id, endpoint_id, direction, provider, provider_message_id, acalys_number, counterpart_number,
                                body, state, source, created_at)
      VALUES ('smsm_fakeprice00000000000000', ${orgId}, 'msep_fake_long', 'inbound', 'fakesms', 'price-me', '+15005550100', ${PERSON},
              'x', 'received', 'inbound', clock_timestamp() - interval '10 minutes')`;
    fake.price = { status: "known", amountMicros: 4_200, currency: "EUR" };
    await collectSmsPrices(app.get(Database).db, app.get(TelephonyCarrierCredentialResolver), app.get(SmsProviderRegistry));
    expect(fake.priced).toContain("price-me");
    expect((await messaging.get(orgId, "smsm_fakeprice00000000000000")).price).toEqual({ state: "priced", micros: 4200, currency: "EUR" });
  });

  describe("the endpoint model", () => {
    let numberId: string;

    beforeAll(async () => {
      numberId = "pn_foundation";
      const sealed = app.get(EncryptionService).encrypt(
        JSON.stringify({ accountSid: `AC${"0".repeat(32)}`, authToken: "0".repeat(32) }), phoneNumberSecretAad(orgId, numberId),
      );
      await sql`
        INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, sms_enabled,
                                   provider_secret_ciphertext, provider_secret_iv, provider_secret_tag, provider_secret_key_version)
        VALUES (${numberId}, ${orgId}, 'twilio', '+18005550188', 'Toll-free', 'requires_setup', false,
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion}),
               ('pn_foundation_vonage', ${orgId}, 'vonage', '+14155550189', 'Vonage', 'requires_setup', false,
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion}),
               ('pn_foundation_plain', ${orgId}, 'twilio', '+14155550191', 'Plain', 'requires_setup', false,
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion}),
               ('pn_foundation_gone', ${orgId}, 'twilio', '+14155550190', 'Removed', 'requires_setup', true,
                ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
    });

    const projected = () => sql<Array<{ active: boolean; kind: string; address: string; provider: string; sender_class: string }>>`
      SELECT active, kind, address, provider, sender_class FROM messaging_endpoints WHERE phone_number_id = ${numberId}`;

    it("projects a number's SMS switch into one endpoint, kept and never duplicated", async () => {
      expect(await projected()).toEqual([]);
      await sql`UPDATE phone_numbers SET sms_enabled = true, revision = revision + 1 WHERE id = ${numberId}`;
      expect(await projected()).toEqual([{ active: true, kind: "e164", address: "+18005550188", provider: "twilio", sender_class: "toll_free" }]);
      await sql`UPDATE phone_numbers SET sms_enabled = false, revision = revision + 1 WHERE id = ${numberId}`;
      expect(await projected()).toEqual([expect.objectContaining({ active: false })]);
      await sql`UPDATE phone_numbers SET sms_enabled = true, revision = revision + 1 WHERE id = ${numberId}`;
      expect(await projected()).toEqual([expect.objectContaining({ active: true })]);
      await sql`UPDATE phone_numbers SET sms_enabled = false, revision = revision + 1 WHERE id = ${numberId}`;
      // Removing a number with SMS on turns its endpoint off; the row stays for its messages.
      const gone = () => sql<Array<{ active: boolean }>>`SELECT active FROM messaging_endpoints WHERE phone_number_id = 'pn_foundation_gone'`;
      expect(await gone()).toEqual([{ active: true }]);
      await sql`UPDATE phone_numbers SET deleted_at = clock_timestamp(), revision = revision + 1 WHERE id = 'pn_foundation_gone'`;
      expect(await gone()).toEqual([{ active: false }]);
    });

    it("shows what SMS can do on a number, and refuses SMS where nothing is implemented", async () => {
      const shown = await inject({ method: "GET", url: `/dashboard/v1/phone-numbers/${numberId}`, headers: { cookie } });
      expect(shown.statusCode, shown.body).toBe(200);
      expect(shown.json().smsCapability).toEqual({
        available: true, inbound: true, outbound: true, deliveryReceipts: true, country: "US",
        senderClass: "toll_free", registrationType: "toll_free_verification", certification: "fake_tested",
      });
      const vonage = await inject({ method: "GET", url: "/dashboard/v1/phone-numbers/pn_foundation_vonage", headers: { cookie } });
      expect(vonage.json().smsCapability).toMatchObject({ available: false, outbound: false, registrationType: "none" });
      const turnOn = await inject({
        method: "PATCH", url: "/dashboard/v1/phone-numbers/pn_foundation_vonage",
        headers: { cookie, "if-match": `"${vonage.json().revision}"` }, payload: { smsEnabled: true },
      });
      expect(turnOn.statusCode).toBe(409);
      expect(turnOn.json().error.code).toBe("PHONE_NUMBER_CAPABILITY_UNAVAILABLE");
      // The database no longer names Twilio: the refusal above is the capability engine's.
      await sql`UPDATE phone_numbers SET sms_enabled = true, revision = revision + 1 WHERE id = 'pn_foundation_vonage'`;
      await sql`UPDATE phone_numbers SET sms_enabled = false, revision = revision + 1 WHERE id = 'pn_foundation_vonage'`;
    });

    it("represents short codes and alphanumeric senders, and refuses what is not a sender", async () => {
      await endpoint("msep_short", { kind: "short_code", address: "12345", country: "US" });
      await expect(endpoint("msep_bad_short", { kind: "short_code", address: "12", country: "US" })).rejects.toThrow(/address_shape/);
      await expect(endpoint("msep_bad_alpha", { kind: "alphanumeric", address: "TOOLONGSENDER", country: "XA" })).rejects.toThrow(/address_shape/);
      await expect(endpoint("msep_digits_alpha", { kind: "alphanumeric", address: "12345", country: "XA" })).rejects.toThrow(/address_shape/);
      await expect(endpoint("msep_no_country", { kind: "alphanumeric", address: "NOCOUNTRY", country: null })).rejects.toThrow(/country_chk/);
      await expect(endpoint("msep_bad_provider", { kind: "alphanumeric", address: "BADPROV", country: "XA", provider: "Bad Provider" })).rejects.toThrow(/provider/);
      // One live identity per address per provider in an organization.
      await expect(endpoint("msep_dupe", { kind: "alphanumeric", address: "ACALYS", country: "XA" })).rejects.toThrow(/active_address/);
      // Only a number can be a phone number.
      await expect(sql`
        INSERT INTO messaging_endpoints (id, org_id, kind, address, country, provider, sender_class, phone_number_id)
        VALUES ('msep_alpha_phone', ${orgId}, 'alphanumeric', 'PHONE', 'XA', 'fakesms', 'alphanumeric', ${numberId})`).rejects.toThrow(/phone_link/);
    });

    it("never links one organization's endpoint or message to another's number", async () => {
      await expect(sql`
        INSERT INTO messaging_endpoints (id, org_id, kind, address, provider, sender_class, phone_number_id)
        VALUES ('msep_cross', ${otherOrgId}, 'e164', '+14155550191', 'twilio', 'long_code', 'pn_foundation_plain')`).rejects.toThrow(/phone_number_fk/);
      await expect(sql`
        INSERT INTO sms_messages (id, org_id, endpoint_id, direction, provider, provider_message_id, acalys_number, counterpart_number, body, state, source)
        VALUES ('smsm_cross0000000000000000000', ${otherOrgId}, 'msep_fake_long', 'inbound', 'fakesms', 'cross-1', '+15005550100', ${PERSON}, 'x', 'received', 'inbound')`)
        .rejects.toThrow(/endpoint_fk/);
    });

    it("fills a message's endpoint from its number, requires a sender, and never moves it", async () => {
      await sql`UPDATE phone_numbers SET sms_enabled = true, revision = revision + 1 WHERE id = ${numberId}`;
      // A writer from before phase 1 names only the number.
      await sql`
        INSERT INTO sms_messages (id, org_id, phone_number_id, direction, provider, provider_message_id, acalys_number, counterpart_number, body, state, source)
        VALUES ('smsm_legacywriter00000000000', ${orgId}, ${numberId}, 'inbound', 'twilio', ${`SM${"9".repeat(32)}`}, '+18005550188', ${PERSON}, 'x', 'received', 'inbound')`;
      const [row] = await sql<[{ endpoint_id: string }]>`SELECT endpoint_id FROM sms_messages WHERE id = 'smsm_legacywriter00000000000'`;
      const [{ id }] = await sql<[{ id: string }]>`SELECT id FROM messaging_endpoints WHERE phone_number_id = ${numberId}`;
      expect(row.endpoint_id).toBe(id);
      await expect(sql`UPDATE sms_messages SET endpoint_id = 'msep_fake_long' WHERE id = 'smsm_legacywriter00000000000'`).rejects.toThrow(/immutable/);
      await expect(sql`
        INSERT INTO sms_messages (id, org_id, direction, provider, provider_message_id, acalys_number, counterpart_number, body, state, source)
        VALUES ('smsm_nosender000000000000000', ${orgId}, 'inbound', 'fakesms', 'no-sender', '+18005550188', ${PERSON}, 'x', 'received', 'inbound')`)
        .rejects.toThrow(/sender_chk/);
    });
  });
});
