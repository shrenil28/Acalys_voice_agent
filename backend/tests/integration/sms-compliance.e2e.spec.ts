import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { Database } from "../../src/common/db/database.js";
import { ApiError } from "../../src/common/errors/api-error.js";
import { MessagingService } from "../../src/modules/messaging/messaging.service.js";
import { endpointById } from "../../src/modules/messaging/messaging-endpoints.js";
import { SmsProviderRegistry } from "../../src/modules/messaging/sms-provider-registry.js";
import { deriveConsentState } from "../../src/modules/messaging/compliance/consent-ledger.js";
import { MessagingComplianceService } from "../../src/modules/messaging/compliance/messaging-compliance.service.js";
import { consentEventOf } from "../../src/modules/messaging/compliance/messaging-consent.service.js";
import { MessagingRegistrationService } from "../../src/modules/messaging/compliance/messaging-registration.service.js";
import type { MessagingPurpose } from "../../src/modules/messaging/compliance/messaging-purpose.js";
import { FakeSmsProviderAdapter, FAKE_SMS_PROVIDER } from "../helpers/fake-sms-provider.js";
import { signup } from "../helpers/files-kb-fixtures.js";

/**
 * SMS phase 2 against real Postgres: the consent ledger and its projection, provider-independent
 * suppression, the compliance gate (admission and dispatch), registrations and their tenancy, and
 * the STOP-versus-send race. Driven through the test-only fake provider, so none of it depends on
 * Twilio; one sender is a Twilio endpoint, to prove a provider change cannot get around a STOP.
 */

describe.sequential("SMS consent and compliance", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let messaging: MessagingService;
  let registrations: MessagingRegistrationService;
  let fake: FakeSmsProviderAdapter;
  let orgId: string;
  let otherOrgId: string;
  let cookie: string;
  let otherCookie: string;
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  let keyCounter = 0;
  const key = () => `compliance-${++keyCounter}`;
  let inboundCounter = 0;

  const send = (to: string, values: { endpointId?: string; purpose?: MessagingPurpose; org?: string; idempotencyKey?: string } = {}) =>
    messaging.send(values.org ?? orgId, { endpointId: values.endpointId ?? "msep_us_a", to, body: "Your appointment is at 3pm.", purpose: values.purpose },
      { source: "api" }, values.idempotencyKey ?? key());
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      return error instanceof ApiError ? { status: error.statusCode, code: error.code, details: error.details as Record<string, unknown> } : { error };
    }
    return null;
  };
  const code = async (promise: Promise<unknown>) => (await refusal(promise) as { code?: string } | null)?.code ?? null;
  const inbound = async (from: string, text: string, endpointId = "msep_us_a", providerMessageId = `in-${++inboundCounter}`) => {
    const endpoint = (await endpointById(app.get(Database).db, orgId, endpointId))!;
    return messaging.receiveInbound(endpoint, {
      channel: "sms", provider: FAKE_SMS_PROVIDER, providerMessageId, from, to: endpoint.address, text, media: [], receivedAt: new Date(),
    });
  };
  const events = (recipient: string, org = orgId) => sql<Array<{ id: string; kind: string; source: string; actor_type: string; purpose: string | null; keyword: string | null; metadata: Record<string, unknown> }>>`
    SELECT id, kind, source, actor_type, purpose, keyword, metadata FROM messaging_consent_events
     WHERE org_id = ${org} AND recipient = ${recipient} ORDER BY recorded_at, id`;
  const projection = async (recipient: string, org = orgId) =>
    (await sql<Array<{ status: string; last_event_id: string; source: string }>>`
      SELECT status, last_event_id, source FROM sms_recipient_consents WHERE org_id = ${org} AND recipient = ${recipient}`)[0] ?? null;
  const api = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}, as = cookie) =>
    inject({ method, url, headers: { cookie: as, ...headers }, ...(payload === undefined ? {} : { payload }) });

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!, { max: 4, prepare: false });
    fake = new FakeSmsProviderAdapter();
    app.get(SmsProviderRegistry).register(fake);
    messaging = app.get(MessagingService);
    registrations = app.get(MessagingRegistrationService);
    cookie = (await signup(app, "compliance@example.com", "Compliance Org")).cookie;
    otherCookie = (await signup(app, "compliance-other@example.com", "Other Compliance Org")).cookie;
    orgId = (await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Compliance Org'`)[0]!.id;
    otherOrgId = (await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Other Compliance Org'`)[0]!.id;
    for (const org of [orgId, otherOrgId]) {
      await sql`
        INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, updated_by, sms_enabled, sms_daily_cap)
        VALUES (${org}, false, ARRAY['1'], 'test', true, 1000)`;
    }
    const endpoint = (id: string, org: string, address: string, provider = FAKE_SMS_PROVIDER) => sql`
      INSERT INTO messaging_endpoints (id, org_id, kind, address, country, provider, sender_class, active)
      VALUES (${id}, ${org}, 'e164', ${address}, 'US', ${provider}, 'long_code', true)`;
    await endpoint("msep_us_a", orgId, "+15005550200");
    await endpoint("msep_us_b", orgId, "+15005550201");
    // A Twilio sender with no credentials: anything the gate allows fails at the provider, so a
    // refusal here can only have come from the gate.
    await endpoint("msep_twilio_us", orgId, "+15005550202", "twilio");
    await endpoint("msep_other_org", otherOrgId, "+15005550203");
    // This suite is about consent and the gate's mechanics: its senders predate US registration
    // enforcement (phase 3A) and are inside their grace period. `msep_us_new` does not, for the
    // registration tests; US registration itself is tested in us-messaging-registration.e2e.
    await sql`UPDATE messaging_endpoints SET compliance_grandfathered_at = clock_timestamp()`;
    await endpoint("msep_us_new", orgId, "+15005550204");
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  beforeEach(() => { fake.sends.length = 0; fake.next = null; });

  describe("the consent ledger", () => {
    const PERSON = "+14155558001";

    it("records STOP as the recipient's revocation, once, and projects it", async () => {
      expect(await inbound(PERSON, "STOP", "msep_us_a", "stop-1")).toBe("recorded");
      expect(await inbound(PERSON, "STOP", "msep_us_a", "stop-1")).toBe("duplicate");
      const ledger = await events(PERSON);
      expect(ledger).toEqual([{ id: expect.stringMatching(/^mcev_/), kind: "revoked", source: "inbound_keyword", actor_type: "recipient", purpose: null, keyword: "STOP", metadata: {} }]);
      expect(await projection(PERSON)).toEqual({ status: "opted_out", last_event_id: ledger[0]!.id, source: "inbound_keyword" });
    });

    it("blocks the recipient from every sender and every provider, sending nothing", async () => {
      expect(await code(send(PERSON))).toBe("SMS_RECIPIENT_OPTED_OUT");
      expect(await code(send(PERSON, { endpointId: "msep_us_b" }))).toBe("SMS_RECIPIENT_OPTED_OUT");
      expect(await code(send(PERSON, { endpointId: "msep_twilio_us" }))).toBe("SMS_RECIPIENT_OPTED_OUT");
      expect(await code(send(PERSON, { purpose: "transactional" }))).toBe("SMS_RECIPIENT_OPTED_OUT");
      expect(fake.sends).toEqual([]);
      // Moving the sender to another provider and account changes nothing: suppression has no provider in its key.
      await sql`UPDATE messaging_endpoints SET provider = 'twilio' WHERE id = 'msep_us_b'`;
      expect(await code(send(PERSON, { endpointId: "msep_us_b" }))).toBe("SMS_RECIPIENT_OPTED_OUT");
      await sql`UPDATE messaging_endpoints SET provider = ${FAKE_SMS_PROVIDER} WHERE id = 'msep_us_b'`;
      const refused = await sql<Array<{ endpoint_id: string; decision_code: string; message_id: string | null; policy_id: string; reason_codes: string[]; request_key_hash: string | null }>>`
        SELECT endpoint_id, decision_code, message_id, policy_id, reason_codes, request_key_hash FROM messaging_compliance_decisions
         WHERE org_id = ${orgId} AND recipient = ${PERSON} ORDER BY evaluated_at`;
      expect(refused).toHaveLength(5);
      for (const row of refused) {
        expect(row).toMatchObject({ decision_code: "RECIPIENT_SUPPRESSED", message_id: null, policy_id: "acalys-platform", reason_codes: ["recipient_revoked_all"] });
        expect(row.request_key_hash).toMatch(/^[0-9a-f]{64}$/);
      }
      const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM sms_messages WHERE org_id = ${orgId} AND counterpart_number = ${PERSON} AND direction = 'outbound'`;
      expect(n).toBe(0);
    });

    it("records START as a resubscription after the revocation, never replacing it, and grants nothing", async () => {
      expect(await inbound(PERSON, "start", "msep_us_b")).toBe("recorded");
      const ledger = await events(PERSON);
      expect(ledger.map((row) => [row.kind, row.source, row.keyword])).toEqual([["revoked", "inbound_keyword", "STOP"], ["resubscribed", "inbound_keyword", "START"]]);
      expect(await projection(PERSON)).toMatchObject({ status: "opted_in", last_event_id: ledger[1]!.id });
      const state = await api("GET", `/dashboard/v1/messaging/recipients/${encodeURIComponent(PERSON)}/consent?purpose=marketing`);
      expect(state.statusCode, state.body).toBe(200);
      expect(state.json()).toMatchObject({ status: "active", globallySuppressed: false, granted: false, grantScope: null, lastEventId: ledger[1]!.id, certainty: "known" });
      const history = await api("GET", `/dashboard/v1/messaging/recipients/${encodeURIComponent(PERSON)}/consent/events`);
      expect(history.json().items.map((item: { event: string }) => item.event)).toEqual(["resubscribed", "revoked"]);

      const message = await send(PERSON);
      expect(message.state).toBe("queued");
      const [decision] = await sql<Array<Record<string, unknown>>>`
        SELECT stage, origin, allowed, decision_code, policy_id, policy_version, policies_evaluated, reason_codes, consent_event_id, consent_certainty, jurisdiction, purpose
          FROM messaging_compliance_decisions WHERE message_id = ${message.id}`;
      expect(decision).toEqual({
        // A sender inside its pre-enforcement grace period: allowed, and the decision says what it lacks.
        stage: "admission", origin: "api", allowed: true, decision_code: "ALLOW", policy_id: "us-sms", policy_version: "2026-10-03.1",
        policies_evaluated: ["acalys-platform@2026-10-03", "us-sms@2026-10-03.1"], reason_codes: ["us_registration_grace", "us_a2p_campaign_missing"],
        consent_event_id: ledger[1]!.id, consent_certainty: "known", jurisdiction: "US", purpose: "unknown",
      });
    });

    it("honours a plain-words revocation, and acts on nothing that is not plainly one", async () => {
      const WORDS = "+14155558002";
      expect(await inbound(WORDS, "Please stop texting me.")).toBe("recorded");
      expect(await events(WORDS)).toEqual([expect.objectContaining({ kind: "revoked", source: "inbound_free_text", actor_type: "recipient", keyword: null, metadata: { rule: "stop_texting_me", detector: "conservative-en@1" } })]);
      expect(await code(send(WORDS))).toBe("SMS_RECIPIENT_OPTED_OUT");

      const CHATTY = "+14155558003";
      expect(await inbound(CHATTY, "my bus stop changed")).toBe("recorded");
      expect(await inbound(CHATTY, "please stop by tomorrow")).toBe("recorded");
      expect(await inbound(CHATTY, "what happens if I text STOP?")).toBe("recorded");
      expect(await events(CHATTY)).toEqual([]);
      const outbox = await sql<Array<{ event_type: string; payload: Record<string, unknown> }>>`
        SELECT o.event_type, o.payload FROM outbox_events o JOIN sms_messages m ON m.id = o.aggregate_id
         WHERE m.counterpart_number = ${CHATTY} ORDER BY o.created_at, o.id`;
      expect(outbox.filter((row) => row.event_type === "sms_message.revocation_uncertain").map((row) => row.payload.rule)).toEqual(["mentions_keyword_stop"]);
      // Nothing in any event carries the number or the text.
      for (const row of outbox) expect(JSON.stringify(row.payload)).not.toMatch(/4155558003|bus|tomorrow|happens/);
      expect((await send(CHATTY)).state).toBe("queued");
    });

    it("honours a STOP that reaches a sender turned off, records nothing else, and never a START", async () => {
      const LATE_STOP = "+14155558006";
      await sql`UPDATE messaging_endpoints SET active = false WHERE id = 'msep_us_b'`;
      try {
        expect(await inbound(LATE_STOP, "hello", "msep_us_b")).toBe("ignored");
        expect(await inbound(LATE_STOP, "STOP", "msep_us_b", "off-stop-1")).toBe("ignored");
        expect(await inbound(LATE_STOP, "STOP", "msep_us_b", "off-stop-1")).toBe("ignored");
        expect(await events(LATE_STOP)).toEqual([expect.objectContaining({ kind: "revoked", source: "inbound_keyword", keyword: "STOP", metadata: { endpointInactive: true } })]);
        expect(await inbound(LATE_STOP, "START", "msep_us_b")).toBe("ignored");
        expect(await events(LATE_STOP)).toHaveLength(1);
        const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM sms_messages WHERE counterpart_number = ${LATE_STOP}`;
        expect(n).toBe(0);
      } finally {
        await sql`UPDATE messaging_endpoints SET active = true WHERE id = 'msep_us_b'`;
      }
      expect(await code(send(LATE_STOP))).toBe("SMS_RECIPIENT_OPTED_OUT");
    });

    it("reports HELP without replying or changing consent", async () => {
      const HELPER = "+14155558004";
      expect(await inbound(HELPER, "HELP")).toBe("recorded");
      expect(await events(HELPER)).toEqual([]);
      expect(fake.sends).toEqual([]);
      const [received] = await sql<Array<{ payload: Record<string, unknown> }>>`
        SELECT o.payload FROM outbox_events o JOIN sms_messages m ON m.id = o.aggregate_id
         WHERE m.counterpart_number = ${HELPER} AND o.event_type = 'sms_message.received'`;
      expect(received!.payload).toMatchObject({ keyword: "help", consent: null });
    });

    it("keeps history immutable, and lets only the ledger write the projection", async () => {
      const [first] = await events(PERSON);
      await expect(sql`UPDATE messaging_consent_events SET kind = 'resubscribed' WHERE id = ${first!.id}`).rejects.toThrow(/append-only/);
      await expect(sql`DELETE FROM messaging_consent_events WHERE id = ${first!.id}`).rejects.toThrow(/append-only/);
      await expect(sql`UPDATE sms_recipient_consents SET status = 'opted_in' WHERE org_id = ${orgId} AND recipient = '+14155558002'`).rejects.toThrow(/projected from messaging_consent_events/);
      await expect(sql`INSERT INTO sms_recipient_consents (org_id, recipient, status, keyword, source, last_event_id)
                       VALUES (${orgId}, '+14155558999', 'opted_in', 'START', 'inbound_keyword', ${first!.id})`).rejects.toThrow(/projected from messaging_consent_events/);
      // A STOP can never be recorded as if the organization, or anyone but the recipient, had said it.
      await expect(sql`INSERT INTO messaging_consent_events (id, org_id, recipient, kind, source, actor_type)
                       VALUES ('mcev_forged', ${orgId}, '+14155558999', 'resubscribed', 'inbound_keyword', 'organization_user')`).rejects.toThrow(/messaging_consent_events_actor_chk/);
    });

    it("is per organization: another organization's STOP suppresses nobody here", async () => {
      expect((await send(PERSON, { org: otherOrgId, endpointId: "msep_other_org" })).state).toBe("queued");
      const theirs = await api("GET", `/dashboard/v1/messaging/recipients/${encodeURIComponent("+14155558002")}/consent`, undefined, {}, otherCookie);
      expect(theirs.json()).toMatchObject({ status: "active", lastEventId: null, certainty: "unknown" });
      const history = await api("GET", `/dashboard/v1/messaging/recipients/${encodeURIComponent("+14155558002")}/consent/events`, undefined, {}, otherCookie);
      expect(history.json().items).toEqual([]);
    });

    it("deletes an organization's ledger only with the organization", async () => {
      await signup(app, "compliance-gone@example.com", "Gone Org");
      const [{ id: goneOrgId }] = await sql<[{ id: string }]>`SELECT id FROM organizations WHERE name = 'Gone Org'`;
      await sql`INSERT INTO messaging_consent_events (id, org_id, recipient, kind, source, actor_type, keyword)
                VALUES ('mcev_gone', ${goneOrgId}, '+14155558005', 'revoked', 'inbound_keyword', 'recipient', 'STOP')`;
      await sql`DELETE FROM organizations WHERE id = ${goneOrgId}`;
      const [{ n }] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM messaging_consent_events WHERE org_id = ${goneOrgId}`;
      expect(n).toBe(0);
    });
  });

  describe("provider opt-out refusals", () => {
    it("normalize into the same ledger, once per message however often reported", async () => {
      const REFUSER = "+14155558010";
      fake.next = { type: "refused", failure: { code: "recipient_opted_out", category: "destination_refused", providerCode: "UNSUB", retryability: "permanent" } };
      const refused = await send(REFUSER);
      expect(refused).toMatchObject({ state: "failed", failureCode: "recipient_opted_out" });
      await messaging.applyDeliveryEvent({
        orgId, endpointId: "msep_us_a", messageId: refused.id,
        event: { provider: FAKE_SMS_PROVIDER, providerMessageId: "x-1", state: "failed", occurredAt: new Date(), failure: { code: "recipient_opted_out", category: "destination_refused", retryability: "permanent" } },
      });
      expect(await events(REFUSER)).toEqual([expect.objectContaining({ kind: "revoked", source: "provider", actor_type: "provider", keyword: null })]);
      expect(await projection(REFUSER)).toMatchObject({ status: "opted_out", source: "carrier_refusal" });
      expect(await code(send(REFUSER, { endpointId: "msep_twilio_us" }))).toBe("SMS_RECIPIENT_OPTED_OUT");
    });
  });

  describe("organization-recorded consent", () => {
    const post = (recipient: string, payload: unknown, headers: Record<string, string> = {}) =>
      api("POST", `/dashboard/v1/messaging/recipients/${encodeURIComponent(recipient)}/consent/events`, payload, headers);

    it("needs evidence for a grant, and never takes a source only Acalys observes", async () => {
      const response = await post("+14155558020", { event: "granted", purpose: "marketing", source: "web_form" });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe("SMS_CONSENT_EVIDENCE_REQUIRED");
      for (const source of ["inbound_keyword", "inbound_free_text", "provider", "system"]) {
        expect((await post("+14155558020", { event: "revoked", source })).statusCode, source).toBe(422);
      }
      expect(await events("+14155558020")).toEqual([]);
    });

    it("cannot lift or correct a revocation the recipient made", async () => {
      const PERSON = "+14155558001";
      await inbound(PERSON, "STOP");
      const lift = await post(PERSON, { event: "granted", purpose: null, source: "web_form", evidenceType: "web_form", evidenceReference: "form-7" });
      expect(lift.statusCode).toBe(409);
      expect(lift.json().error.code).toBe("SMS_RECIPIENT_REVOCATION_RECIPIENT_OWNED");
      const latest = (await events(PERSON)).at(-1)!;
      const correct = await post(PERSON, { event: "superseded", source: "dashboard", supersedesEventId: latest.id });
      expect(correct.statusCode).toBe(409);
      expect(correct.json().error.code).toBe("SMS_CONSENT_EVENT_NOT_CORRECTABLE");
      // And the database refuses it from any writer.
      await expect(sql`INSERT INTO messaging_consent_events (id, org_id, recipient, kind, source, actor_type, supersedes_event_id)
                       VALUES ('mcev_erase_stop', ${orgId}, ${PERSON}, 'superseded', 'dashboard', 'organization_user', ${latest.id})`)
        .rejects.toThrow(/can never be superseded/);
      expect(await code(send(PERSON))).toBe("SMS_RECIPIENT_OPTED_OUT");
    });

    it("scopes a revocation to a purpose; an unstated purpose honours it; a correction lifts it", async () => {
      const PERSON = "+14155558021";
      const revoked = await post(PERSON, { event: "revoked", purpose: "marketing", source: "dashboard" });
      expect(revoked.statusCode, revoked.body).toBe(201);
      expect(revoked.json()).toMatchObject({ event: "revoked", purpose: "marketing", actorType: "organization_user", source: "dashboard" });
      const blocked = await refusal(send(PERSON, { purpose: "marketing" }));
      expect(blocked).toMatchObject({ status: 422, code: "SMS_RECIPIENT_SUPPRESSED", details: { decision: "RECIPIENT_SUPPRESSED", reasons: ["recipient_revoked_purpose"], policyId: "us-sms" } });
      expect(await refusal(send(PERSON))).toMatchObject({ code: "SMS_RECIPIENT_SUPPRESSED", details: { remediation: ["set_purpose"] } });
      expect((await send(PERSON, { purpose: "transactional" })).state).toBe("queued");
      // Not the all-purpose projection: that is for revocations of everything.
      expect(await projection(PERSON)).toBeNull();

      expect((await post(PERSON, { event: "superseded", source: "dashboard", supersedesEventId: revoked.json().id })).statusCode).toBe(201);
      // The revocation no longer applies; the US rule for marketing (a recorded grant) is what decides now.
      expect(await refusal(send(PERSON, { purpose: "marketing" }))).toMatchObject({ code: "SMS_CONSENT_REQUIRED", details: { reasons: ["us_marketing_consent_required"] } });
      expect((await post(PERSON, { event: "granted", purpose: "marketing", source: "web_form", evidenceType: "web_form", evidenceReference: "form-12" })).statusCode).toBe(201);
      expect((await send(PERSON, { purpose: "marketing" })).state).toBe("queued");
      const [audit] = await sql<Array<{ action: string; metadata: Record<string, unknown> }>>`
        SELECT action, metadata FROM audit_events WHERE org_id = ${orgId} AND resource_id = ${revoked.json().id}`;
      expect(audit).toEqual({ action: "messaging_consent.revoked", metadata: { purpose: "marketing", source: "dashboard", supersedesEventId: null } });
    });

    it("lets the organization lift a suppression only it recorded", async () => {
      const PERSON = "+14155558022";
      expect((await post(PERSON, { event: "revoked", source: "dashboard" })).statusCode).toBe(201);
      expect(await projection(PERSON)).toMatchObject({ status: "opted_out", source: "dashboard" });
      expect(await code(send(PERSON))).toBe("SMS_RECIPIENT_OPTED_OUT");
      const grant = await post(PERSON, { event: "granted", purpose: null, source: "web_form", evidenceType: "web_form", evidenceReference: "form-9", disclosureVersion: "v3" });
      expect(grant.statusCode, grant.body).toBe(201);
      expect(await projection(PERSON)).toMatchObject({ status: "opted_in", last_event_id: grant.json().id });
      expect((await send(PERSON)).state).toBe("queued");
    });

    it("replays by Idempotency-Key, and refuses the key for a different event", async () => {
      const PERSON = "+14155558023";
      const body = { event: "granted", purpose: "otp", source: "account_signup", evidenceType: "signup", evidenceReference: "acct-1" };
      const first = await post(PERSON, body, { "idempotency-key": "consent-k1" });
      const again = await post(PERSON, body, { "idempotency-key": "consent-k1" });
      expect(again.json().id).toBe(first.json().id);
      expect((await events(PERSON))).toHaveLength(1);
      const other = await post(PERSON, { ...body, purpose: "marketing" }, { "idempotency-key": "consent-k1" });
      expect(other.statusCode).toBe(409);
      expect(other.json().error.code).toBe("IDEMPOTENCY_CONFLICT");
    });

    it("keeps the projection equal to what the ledger derives, for every recipient", async () => {
      const recipients = await sql<Array<{ recipient: string }>>`SELECT DISTINCT recipient FROM messaging_consent_events WHERE org_id = ${orgId}`;
      expect(recipients.length).toBeGreaterThan(5);
      const [{ now }] = await sql<[{ now: Date }]>`SELECT clock_timestamp() AS now`;
      for (const { recipient } of recipients) {
        const rows = await sql<Array<Record<string, unknown>>>`SELECT * FROM messaging_consent_events WHERE org_id = ${orgId} AND recipient = ${recipient}`;
        const ledger = rows.map((row) => consentEventOf({
          id: row.id, orgId: row.org_id, recipient: row.recipient, channel: row.channel, purpose: row.purpose, kind: row.kind, source: row.source,
          actorType: row.actor_type, actorId: row.actor_id, endpointId: row.endpoint_id, campaignId: row.campaign_id, sourceMessageId: row.source_message_id,
          keyword: row.keyword, evidenceType: row.evidence_type, evidenceReference: row.evidence_reference, disclosureVersion: row.disclosure_version,
          supersedesEventId: row.supersedes_event_id, dedupeKey: row.dedupe_key, occurredAt: row.occurred_at, effectiveAt: row.effective_at,
          expiresAt: row.expires_at, recordedAt: row.recorded_at, metadata: row.metadata,
        } as never));
        const derived = deriveConsentState(ledger, { purpose: null, now });
        const row = await projection(recipient);
        if (derived.lastEventId === null) {
          expect(row, recipient).toBeNull();
        } else {
          expect(row, recipient).toMatchObject({ status: derived.globallySuppressed ? "opted_out" : "opted_in", last_event_id: derived.lastEventId });
        }
      }
    });
  });

  describe("registrations", () => {
    let campaignId: string;

    it("records a registration made elsewhere as an unverified draft", async () => {
      const created = await api("POST", "/dashboard/v1/messaging/registrations", { type: "us_a2p_campaign", label: "Appointment reminders" });
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json()).toMatchObject({ type: "us_a2p_campaign", jurisdiction: "US", status: "draft", source: "external_portal", verified: false, usable: false, externalRegistrationId: null });
      campaignId = created.json().id;
    });

    it("lets the customer submit, never approve", async () => {
      const transition = (to: string) => api("POST", `/dashboard/v1/messaging/registrations/${campaignId}/transitions`, { to });
      // Nothing jumps from draft to approved, whoever asks.
      const skip = await transition("approved");
      expect(skip.statusCode).toBe(409);
      expect(skip.json().error.code).toBe("SMS_REGISTRATION_INVALID_TRANSITION");
      const submitted = await transition("submitted");
      expect(submitted.statusCode, submitted.body).toBe(200);
      expect(submitted.json()).toMatchObject({ status: "submitted", submittedAt: expect.any(String), source: "external_portal" });
      for (const to of ["approved", "pending", "rejected", "action_required"]) {
        const decided = await transition(to);
        expect(decided.statusCode, to).toBe(403);
        expect(decided.json().error.code).toBe("SMS_REGISTRATION_TRANSITION_FORBIDDEN");
      }
      // Not even the database lets an unverified record be approved.
      await expect(sql`UPDATE messaging_registrations SET status = 'approved', approved_at = clock_timestamp() WHERE id = ${campaignId}`)
        .rejects.toThrow(/messaging_registrations_approved_chk|cannot move/);
    });

    it("links to a sender, and a bare record -- even approved by an operator -- never makes a US sender ready", async () => {
      const PERSON = "+14155558030";
      // A sender created after US enforcement (phase 3A): no grace.
      const linked = await api("POST", "/dashboard/v1/messaging/endpoints/msep_us_new/registrations", { registrationId: campaignId });
      expect(linked.statusCode, linked.body).toBe(201);
      const readiness = async () => (await api("GET", "/dashboard/v1/messaging/endpoints/msep_us_new")).json().messagingCompliance;
      expect(await readiness()).toMatchObject({ status: "action_required", route: "10dlc", registrations: [campaignId], suppressionPolicy: "organization_recipient" });

      const refused = await refusal(send(PERSON, { endpointId: "msep_us_new" }));
      // No provider account, no brand chain: the record cannot be this sender's registration.
      expect(refused).toMatchObject({ status: 409, code: "SMS_REGISTRATION_REQUIRED", details: { policyId: "us-sms", decisionId: expect.stringMatching(/^mcd_/) } });
      const [decision] = await sql<Array<{ registration_ids: string[]; allowed: boolean }>>`
        SELECT registration_ids, allowed FROM messaging_compliance_decisions WHERE id = ${(refused as unknown as { details: { decisionId: string } }).details.decisionId}`;
      expect(decision).toEqual({ registration_ids: [campaignId], allowed: false });
      // A sender that predates enforcement keeps sending, inside its grace period.
      expect((await api("GET", "/dashboard/v1/messaging/endpoints/msep_us_b")).json().messagingCompliance).toMatchObject({ status: "action_required", grace: true });
      expect((await send(PERSON, { endpointId: "msep_us_b" })).state).toBe("queued");

      const approved = await registrations.transition(orgId, campaignId, { to: "approved", externalRegistrationId: "CQ1234567" }, "operator", { kind: "operator", operator: "ops@acalys.example" });
      expect(approved).toMatchObject({ status: "approved", source: "manual_verified", verified: true, usable: true, externalRegistrationId: "CQ1234567" });
      expect(await code(send(PERSON, { endpointId: "msep_us_new" }))).toBe("SMS_REGISTRATION_REQUIRED");
      const [audit] = await sql<Array<{ actor_type: string; metadata: Record<string, unknown> }>>`
        SELECT actor_type, metadata FROM audit_events WHERE resource_id = ${campaignId} AND action = 'messaging_registration.status_changed' AND metadata->>'to' = 'approved'`;
      expect(audit).toMatchObject({ actor_type: "system", metadata: { operator: "ops@acalys.example", from: "submitted", to: "approved", source: "manual_verified", authority: "operator" } });
    });

    it("keeps the external id once learned", async () => {
      const change = await refusal(registrations.transition(orgId, campaignId, { to: "suspended", externalRegistrationId: "CQ0000000" }, "operator", { kind: "operator", operator: "ops" }));
      expect(change).toMatchObject({ code: "SMS_REGISTRATION_EXTERNAL_ID_FIXED" });
      await expect(sql`UPDATE messaging_registrations SET external_registration_id = 'CQ9' WHERE id = ${campaignId}`).rejects.toThrow(/identity is immutable/);
    });

    it("suspends, reinstates and expires by the lifecycle, and never revives an expired record", async () => {
      await registrations.transition(orgId, campaignId, { to: "suspended", reasonCode: "carrier_audit" }, "operator", { kind: "operator", operator: "ops" });
      await registrations.transition(orgId, campaignId, { to: "approved" }, "operator", { kind: "operator", operator: "ops" });
      await registrations.transition(orgId, campaignId, { to: "expired" }, "operator", { kind: "operator", operator: "ops" });
      expect(await refusal(registrations.transition(orgId, campaignId, { to: "approved" }, "operator", { kind: "operator", operator: "ops" })))
        .toMatchObject({ status: 409, code: "SMS_REGISTRATION_INVALID_TRANSITION" });
      await expect(sql`UPDATE messaging_registrations SET status = 'approved' WHERE id = ${campaignId}`).rejects.toThrow(/cannot move from expired to approved/);
      const unlinked = await api("DELETE", `/dashboard/v1/messaging/endpoints/msep_us_new/registrations/${campaignId}`);
      expect(unlinked.statusCode).toBe(204);
    });

    it("never crosses organizations, or countries", async () => {
      const theirs = await api("POST", "/dashboard/v1/messaging/registrations", { type: "us_a2p_brand", label: "Their brand" }, {}, otherCookie);
      const theirId = theirs.json().id as string;
      expect((await api("GET", `/dashboard/v1/messaging/registrations/${theirId}`)).statusCode).toBe(404);
      const link = await api("POST", "/dashboard/v1/messaging/endpoints/msep_us_a/registrations", { registrationId: theirId });
      expect(link.statusCode).toBe(404);
      expect(link.json().error.code).toBe("SMS_REGISTRATION_NOT_FOUND");
      expect((await api("POST", "/dashboard/v1/messaging/endpoints/msep_other_org/registrations", { registrationId: campaignId })).statusCode).toBe(404);
      expect((await api("POST", `/dashboard/v1/messaging/registrations/${theirId}/transitions`, { to: "submitted" })).statusCode).toBe(404);
      // The database refuses a cross-organization link from any writer.
      await expect(sql`INSERT INTO messaging_endpoint_registrations (org_id, endpoint_id, registration_id, registration_type, created_by)
                       VALUES (${orgId}, 'msep_us_a', ${theirId}, 'us_a2p_brand', 'test')`).rejects.toThrow(/messaging_endpoint_registrations_registration_fk/);
      await expect(sql`INSERT INTO messaging_endpoint_registrations (org_id, endpoint_id, registration_id, registration_type, created_by)
                       VALUES (${otherOrgId}, 'msep_us_a', ${theirId}, 'us_a2p_brand', 'test')`).rejects.toThrow(/messaging_endpoint_registrations_endpoint_fk/);

      const header = await api("POST", "/dashboard/v1/messaging/registrations", { type: "india_header", label: "ACALYS header" });
      expect(header.json()).toMatchObject({ jurisdiction: "IN" });
      const wrongCountry = await api("POST", "/dashboard/v1/messaging/endpoints/msep_us_a/registrations", { registrationId: header.json().id });
      expect(wrongCountry.statusCode).toBe(422);
      expect(wrongCountry.json().error.code).toBe("SMS_REGISTRATION_JURISDICTION_MISMATCH");
      const list = await api("GET", "/dashboard/v1/messaging/registrations");
      expect(list.json().items.map((item: { id: string }) => item.id)).not.toContain(theirId);
    });
  });

  describe("decisions and races", () => {
    it("keeps decisions immutable", async () => {
      const [row] = await sql<Array<{ id: string }>>`SELECT id FROM messaging_compliance_decisions WHERE org_id = ${orgId} LIMIT 1`;
      await expect(sql`UPDATE messaging_compliance_decisions SET allowed = true, decision_code = 'ALLOW' WHERE id = ${row!.id}`).rejects.toThrow(/immutable/);
    });

    it("orders a STOP and a send: a send waiting on a STOP sees it, and sends nothing", async () => {
      const RACER = "+14155558040";
      const stop = await sql.reserve();
      try {
        await stop`BEGIN`;
        await stop`INSERT INTO messaging_consent_events (id, org_id, recipient, kind, source, actor_type, keyword)
                   VALUES ('mcev_race_stop', ${orgId}, ${RACER}, 'revoked', 'inbound_keyword', 'recipient', 'STOP')`;
        let settled = false;
        const sending = refusal(send(RACER)).finally(() => { settled = true; });
        await new Promise((resolve) => { setTimeout(resolve, 400); });
        // The send is waiting for the STOP's transaction, not reading around it.
        expect(settled).toBe(false);
        await stop`COMMIT`;
        expect(await sending).toMatchObject({ code: "SMS_RECIPIENT_OPTED_OUT" });
      } finally {
        stop.release();
      }
      expect(fake.sends).toEqual([]);
    });

    it("decides again at dispatch: a STOP after admission stops the text before the provider", async () => {
      const LATE = "+14155558041";
      const compliance = app.get(MessagingComplianceService);
      const original = compliance.evaluateTx.bind(compliance);
      const spy = vi.spyOn(compliance, "evaluateTx").mockImplementation(async (tx, intent, stage) => {
        if (stage === "dispatch" && intent.recipient === LATE) {
          await sql`INSERT INTO messaging_consent_events (id, org_id, recipient, kind, source, actor_type, keyword)
                    VALUES ('mcev_late_stop', ${orgId}, ${LATE}, 'revoked', 'inbound_keyword', 'recipient', 'STOP')`;
        }
        return original(tx, intent, stage);
      });
      try {
        const message = await send(LATE);
        expect(message).toMatchObject({ state: "failed", failureCode: "recipient_opted_out" });
        expect(fake.sends).toEqual([]);
        const decisions = await sql<Array<{ stage: string; allowed: boolean; decision_code: string }>>`
          SELECT stage, allowed, decision_code FROM messaging_compliance_decisions WHERE message_id = ${message.id} ORDER BY evaluated_at`;
        expect(decisions).toEqual([
          { stage: "admission", allowed: true, decision_code: "ALLOW" },
          { stage: "dispatch", allowed: false, decision_code: "RECIPIENT_SUPPRESSED" },
        ]);
      } finally {
        spy.mockRestore();
      }
    });

    it("decides again at dispatch: a sender turned off after admission sends nothing", async () => {
      const compliance = app.get(MessagingComplianceService);
      const original = compliance.evaluateTx.bind(compliance);
      // Turned off after the admission decision, before the dispatch one reads the endpoint again.
      const spy = vi.spyOn(compliance, "evaluateTx").mockImplementation(async (tx, intent, stage) => {
        const verdict = await original(tx, intent, stage);
        if (stage === "admission") await sql`UPDATE messaging_endpoints SET active = false WHERE id = 'msep_us_b'`;
        return verdict;
      });
      try {
        const message = await send("+14155558042", { endpointId: "msep_us_b" });
        expect(message).toMatchObject({ state: "failed", failureCode: "compliance_blocked" });
        expect(fake.sends).toEqual([]);
      } finally {
        spy.mockRestore();
        await sql`UPDATE messaging_endpoints SET active = true WHERE id = 'msep_us_b'`;
      }
    });

    it("never repeats a send on replay, whatever the gate would say now", async () => {
      const REPLAY = "+14155558043";
      const first = await send(REPLAY, { idempotencyKey: "replay-1" });
      await inbound(REPLAY, "STOP");
      const again = await send(REPLAY, { idempotencyKey: "replay-1" });
      expect(again.id).toBe(first.id);
      expect(fake.sends).toHaveLength(1);
    });
  });
});
