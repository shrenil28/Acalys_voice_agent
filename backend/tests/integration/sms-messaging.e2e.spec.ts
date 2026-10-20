import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { Database } from "../../src/common/db/database.js";
import { phoneNumberSecretAad } from "../../src/modules/phone-numbers/phone-number-secret.js";
import { twilioSignatureBase } from "../../src/modules/calls/inbound/twilio-inbound.adapter.js";
import { MessagingService } from "../../src/modules/messaging/messaging.service.js";
import { purgeSmsBodies } from "../../src/modules/messaging/sms-retention.js";
import { TelephonyMaintenanceConsumer } from "../../src/modules/telephony/telephony-maintenance.consumer.js";
import { TwilioMessagingClient } from "../../src/modules/messaging/providers/twilio/twilio-messaging.client.js";
import { TwilioSmsProviderAdapter } from "../../src/modules/messaging/providers/twilio/twilio-sms-provider.adapter.js";
import { FakeTwilioMessaging } from "../helpers/fake-twilio-messaging.js";
import { env } from "../../src/config/env.js";
import { signup } from "../helpers/files-kb-fixtures.js";

/**
 * SMS on Twilio numbers (T7 slice 4a), through the real HTTP API, the real Twilio adapter and a
 * fake Twilio Messages API. No real text is ever sent.
 *
 * What matters most here is what is NOT sent: to someone who said STOP, past the cap, with SMS off,
 * twice for one request, or again after an answer was lost.
 */

const ACCOUNT_SID = "AC00000000000000000000000000000077";
const AUTH_TOKEN = "77777777777777777777777777777777";
const NUMBER = "+14155550177";
const PERSON = "+14155559001";

describe.sequential("SMS messaging", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let cookie: string;
  let orgId: string;
  let numberId: string;
  // The deployment's own public base URL, as the test environment configures it.
  const BASE_URL = () => env().TELEPHONY_PUBLIC_BASE_URL.replace(/\/+$/, "");
  const twilio = new FakeTwilioMessaging(ACCOUNT_SID, AUTH_TOKEN);
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);

  const send = (body: Record<string, unknown>, key = `key-${Math.random().toString(36).slice(2)}`) => inject({
    method: "POST", url: "/dashboard/v1/messages", headers: { cookie, "idempotency-key": key }, payload: body,
  });
  const signedPost = (path: string, params: Record<string, string>, token = AUTH_TOKEN) => inject({
    method: "POST", url: path,
    headers: {
      "x-twilio-signature": createHmac("sha1", token).update(Buffer.from(twilioSignatureBase(`${BASE_URL()}${path}`, params), "utf8")).digest("base64"),
      "content-type": "application/x-www-form-urlencoded",
    },
    payload: new URLSearchParams(params).toString(),
  });
  const status = (messageId: string, sid: string, messageStatus: string, errorCode?: string) => signedPost(
    `/carrier/twilio/sms-status/${numberId}/${messageId}`,
    { MessageSid: sid, AccountSid: ACCOUNT_SID, MessageStatus: messageStatus, ...(errorCode ? { ErrorCode: errorCode } : {}) },
  );
  const inbound = (from: string, body: string, sid = `SM${Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32)}`) =>
    signedPost(`/carrier/twilio/sms/${numberId}`, { MessageSid: sid, AccountSid: ACCOUNT_SID, From: from, To: NUMBER, Body: body });
  const setPolicy = (smsEnabled: boolean, cap = 1000) => sql`
    INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, updated_by, sms_enabled, sms_daily_cap)
    VALUES (${orgId}, false, ARRAY['1'], 'test', ${smsEnabled}, ${cap})
    ON CONFLICT (org_id) DO UPDATE SET sms_enabled = EXCLUDED.sms_enabled, sms_daily_cap = EXCLUDED.sms_daily_cap
  `;

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
    // The real adapter, pointed at the fake Messages API.
    app.get(TwilioSmsProviderAdapter).clients = (accountSid, authToken) =>
      new TwilioMessagingClient(accountSid, authToken, { fetch: twilio.fetch as never });
    const owner = await signup(app, "sms-owner@example.com", "SMS Org");
    cookie = owner.cookie;
    const [org] = await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'SMS Org'`;
    orgId = org!.id;
    numberId = "pn_sms_main";
    const sealed = app.get(EncryptionService).encrypt(
      JSON.stringify({ accountSid: ACCOUNT_SID, authToken: AUTH_TOKEN }), phoneNumberSecretAad(orgId, numberId),
    );
    await sql`
      INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, sms_enabled,
                                 provider_secret_ciphertext, provider_secret_iv, provider_secret_tag, provider_secret_key_version)
      VALUES (${numberId}, ${orgId}, 'twilio', ${NUMBER}, 'Texts', 'requires_setup', true,
              ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion}),
             ('pn_sms_voice', ${orgId}, 'twilio', '+14155550178', 'Voice only', 'requires_setup', false,
              ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})
    `;
    // A sender from before US registration enforcement (SMS phase 3A), inside its grace period: this
    // suite is about Twilio transport. Registration enforcement is tested in us-messaging-registration.
    await sql`UPDATE messaging_endpoints SET compliance_grandfathered_at = clock_timestamp() WHERE org_id = ${orgId}`;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  beforeEach(() => { twilio.sends.length = 0; twilio.next = null; });

  it("sends nothing while the organization's SMS is off, or from a number without SMS", async () => {
    const off = await send({ phoneNumberId: numberId, to: PERSON, body: "Hello" });
    expect(off.statusCode).toBe(403);
    expect(off.json().error.code).toBe("SMS_NOT_ENABLED");
    await setPolicy(true);
    const voiceOnly = await send({ phoneNumberId: "pn_sms_voice", to: PERSON, body: "Hello" });
    expect(voiceOnly.statusCode).toBe(409);
    expect(voiceOnly.json().error.code).toBe("SMS_NOT_ENABLED_ON_NUMBER");
    const emergency = await send({ phoneNumberId: numberId, to: "+19115550100", body: "Hello" });
    expect(emergency.statusCode).toBe(422);
    expect(twilio.sends).toEqual([]);
    const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM sms_messages`;
    expect(n).toBe(0);
  });

  it("sends once per key, with a callback naming its own row, and replays without sending again", async () => {
    const first = await send({ phoneNumberId: numberId, to: PERSON, body: "Your appointment is at 3pm." }, "appt-1");
    expect(first.statusCode, first.body).toBe(201);
    const message = first.json();
    expect(message).toMatchObject({ direction: "outbound", from: NUMBER, to: PERSON, state: "queued", source: "api" });
    expect(twilio.sends).toEqual([expect.objectContaining({
      to: PERSON, from: NUMBER, body: "Your appointment is at 3pm.",
      statusCallback: `${BASE_URL()}/carrier/twilio/sms-status/${numberId}/${message.id}`,
    })]);

    const replay = await send({ phoneNumberId: numberId, to: PERSON, body: "Your appointment is at 3pm." }, "appt-1");
    expect(replay.json().id).toBe(message.id);
    const conflict = await send({ phoneNumberId: numberId, to: PERSON, body: "Something else" }, "appt-1");
    expect(conflict.statusCode).toBe(409);
    expect(twilio.sends).toHaveLength(1);

    // Delivery reports move it forward only; a forged one changes nothing.
    const sid = twilio.sends[0]!.sid!;
    expect((await status(message.id, sid, "sent")).statusCode).toBe(204);
    expect((await status(message.id, sid, "delivered")).statusCode).toBe(204);
    expect((await status(message.id, sid, "sent")).statusCode).toBe(204);
    const forged = await signedPost(`/carrier/twilio/sms-status/${numberId}/${message.id}`,
      { MessageSid: sid, AccountSid: ACCOUNT_SID, MessageStatus: "failed", ErrorCode: "30007" }, "wrong-token-wrong-token-wrong-to");
    expect(forged.statusCode).toBe(403);
    const after = await inject({ method: "GET", url: `/dashboard/v1/messages/${message.id}`, headers: { cookie } });
    expect(after.json()).toMatchObject({ state: "delivered", failureCode: null });
    expect(after.json().deliveredAt).not.toBeNull();
  });

  it("never re-sends a text whose answer was lost, and lets the delivery report settle it", async () => {
    twilio.next = "network_error";
    const lost = await send({ phoneNumberId: numberId, to: PERSON, body: "Did this send?" }, "lost-1");
    expect(lost.json()).toMatchObject({ state: "outcome_unknown" });
    const again = await send({ phoneNumberId: numberId, to: PERSON, body: "Did this send?" }, "lost-1");
    expect(again.json()).toMatchObject({ id: lost.json().id, state: "outcome_unknown" });
    expect(twilio.sends).toHaveLength(1);

    const sid = `SM${"c".repeat(32)}`;
    expect((await status(lost.json().id, sid, "delivered")).statusCode).toBe(204);
    const [row] = await sql<Array<{ state: string; provider_message_id: string }>>`
      SELECT state, provider_message_id FROM sms_messages WHERE id = ${lost.json().id}`;
    expect(row).toEqual({ state: "delivered", provider_message_id: sid });
  });

  it("stops texting someone Twilio says unsubscribed, before ever asking Twilio again", async () => {
    const recipient = "+14155559002";
    twilio.unsubscribed.add(recipient);
    const refused = await send({ phoneNumberId: numberId, to: recipient, body: "Hi" });
    expect(refused.json()).toMatchObject({ state: "failed", failureCode: "recipient_opted_out", carrierErrorCode: 21610 });
    const again = await send({ phoneNumberId: numberId, to: recipient, body: "Hi again" });
    expect(again.statusCode).toBe(422);
    expect(again.json().error.code).toBe("SMS_RECIPIENT_OPTED_OUT");
    expect(twilio.sends).toHaveLength(1);
  });

  it("honours STOP and START sent to the number, records each text once, and replies nothing", async () => {
    const person = "+14155559003";
    const sid = `SM${"d".repeat(32)}`;
    const stop = await inbound(person, "Stop", sid);
    expect(stop.statusCode).toBe(200);
    expect(stop.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response/>');
    expect((await inbound(person, "Stop", sid)).statusCode).toBe(200);
    const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM sms_messages WHERE provider_message_id = ${sid}`;
    expect(n).toBe(1);

    const blocked = await send({ phoneNumberId: numberId, to: person, body: "Offer" });
    expect(blocked.json().error.code).toBe("SMS_RECIPIENT_OPTED_OUT");
    expect(twilio.sends).toEqual([]);

    await inbound(person, "START");
    expect((await send({ phoneNumberId: numberId, to: person, body: "Welcome back" })).json().state).toBe("queued");

    // Words that merely contain STOP are not an opt-out.
    await inbound("+14155559004", "please don't stop calling me");
    const [consent] = await sql`SELECT status FROM sms_recipient_consents WHERE org_id = ${orgId} AND recipient = '+14155559004'`;
    expect(consent).toBeUndefined();

    // Forged, or to a number that is not this one's: nothing recorded.
    expect((await signedPost(`/carrier/twilio/sms/${numberId}`,
      { MessageSid: `SM${"e".repeat(32)}`, AccountSid: ACCOUNT_SID, From: person, To: NUMBER, Body: "STOP" }, "x".repeat(32))).statusCode).toBe(403);
    expect((await signedPost(`/carrier/twilio/sms/pn_missing`,
      { MessageSid: `SM${"f".repeat(32)}`, AccountSid: ACCOUNT_SID, From: person, To: NUMBER, Body: "STOP" })).statusCode).toBe(403);
    const [{ forged }] = await sql<[{ forged: number }]>`
      SELECT count(*)::int AS forged FROM sms_messages WHERE provider_message_id IN (${`SM${"e".repeat(32)}`}, ${`SM${"f".repeat(32)}`})`;
    expect(forged).toBe(0);
  });

  it("emits events with no number and no text", async () => {
    const events = await sql<Array<{ payload: Record<string, unknown> }>>`
      SELECT payload FROM outbox_events WHERE event_type IN ('sms_message.status_changed', 'sms_message.received')`;
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      const text = JSON.stringify(event.payload);
      expect(text).not.toContain("+1415");
      expect(text).not.toContain("appointment");
    }
  });

  it("stops at the daily cap, and clears bodies past retention while keeping the record", async () => {
    const [{ sent }] = await sql<[{ sent: number }]>`SELECT count(*)::int AS sent FROM sms_messages WHERE direction = 'outbound'`;
    await setPolicy(true, sent);
    const capped = await send({ phoneNumberId: numberId, to: PERSON, body: "One more" });
    expect(capped.statusCode).toBe(429);
    expect(capped.json().error.code).toBe("SMS_DAILY_CAP_REACHED");
    expect(twilio.sends).toEqual([]);

    await sql`
      INSERT INTO sms_messages (id, org_id, phone_number_id, direction, provider, provider_message_id, acalys_number,
                                counterpart_number, body, state, source, created_at)
      VALUES ('smsm_old00000000000000000000000', ${orgId}, ${numberId}, 'inbound', 'twilio', ${`SM${"9".repeat(32)}`}, ${NUMBER},
              ${PERSON}, 'old text', 'received', 'inbound', clock_timestamp() - interval '91 days')`;
    expect(await purgeSmsBodies(app.get(Database).db, 90)).toBe(1);
    const old = await inject({ method: "GET", url: "/dashboard/v1/messages/smsm_old00000000000000000000000", headers: { cookie } });
    expect(old.json()).toMatchObject({ body: null, bodyPurged: true, state: "received" });
    await expect(sql`UPDATE sms_messages SET body = 'restored' WHERE id = 'smsm_old00000000000000000000000'`).rejects.toThrow();
  });

  it("records what each settled text cost from Twilio's record, retries what is not priced yet, and never guesses", async () => {
    const insert = (id: string, sid: string, state: string) => sql`
      INSERT INTO sms_messages (id, org_id, phone_number_id, direction, provider, provider_message_id, acalys_number,
                                counterpart_number, body, state, source, created_at)
      VALUES (${id}, ${orgId}, ${numberId}, 'inbound', 'twilio', ${sid}, ${NUMBER}, ${PERSON}, 'x', ${state}, 'inbound',
              clock_timestamp() - interval '10 minutes')`;
    const priced = `SM${"1".repeat(32)}`;
    const later = `SM${"2".repeat(32)}`;
    const gone = `SM${"3".repeat(32)}`;
    await insert("smsm_price_a000000000000000000", priced, "received");
    await insert("smsm_price_b000000000000000000", later, "received");
    await insert("smsm_price_c000000000000000000", gone, "received");
    const consumer = app.get(TelephonyMaintenanceConsumer);
    const looked: string[] = [];
    const adapter = app.get(TwilioSmsProviderAdapter);
    const realClients = adapter.clients;
    adapter.clients = () => ({
      send: async () => { throw new Error("pricing never sends"); },
      price: async (sid: string) => {
        looked.push(sid);
        if (sid === priced) return { kind: "priced" as const, micros: 7_900, currency: "USD" };
        if (sid === gone) return { kind: "absent" as const };
        return { kind: "pending" as const };
      },
    });
    await (consumer as unknown as { priceSms(): Promise<void> }).priceSms();
    expect(looked).toEqual(expect.arrayContaining([priced, later, gone]));
    const rows = await sql<Array<{ id: string; price_state: string; price_micros: number | null; price_currency: string | null; price_attempts: number }>>`
      SELECT id, price_state, price_micros::int AS price_micros, price_currency, price_attempts FROM sms_messages
       WHERE id LIKE 'smsm_price_%' ORDER BY id`;
    expect(rows).toEqual([
      { id: "smsm_price_a000000000000000000", price_state: "priced", price_micros: 7900, price_currency: "USD", price_attempts: 1 },
      { id: "smsm_price_b000000000000000000", price_state: "pending", price_micros: null, price_currency: null, price_attempts: 1 },
      { id: "smsm_price_c000000000000000000", price_state: "unavailable", price_micros: null, price_currency: null, price_attempts: 1 },
    ]);
    // Not due again yet, so a second pass asks Twilio nothing about the pending one.
    looked.length = 0;
    await (consumer as unknown as { priceSms(): Promise<void> }).priceSms();
    expect(looked).not.toContain(later);
    const shown = await inject({ method: "GET", url: "/dashboard/v1/messages/smsm_price_a000000000000000000", headers: { cookie } });
    expect(shown.json().price).toEqual({ state: "priced", micros: 7900, currency: "USD" });
    await expect(sql`UPDATE sms_messages SET price_micros = 1 WHERE id = 'smsm_price_a000000000000000000'`).rejects.toThrow(/final/);
    adapter.clients = realClients;
  });
});
