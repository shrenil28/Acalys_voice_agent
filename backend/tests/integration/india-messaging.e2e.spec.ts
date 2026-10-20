import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { Database } from "../../src/common/db/database.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { endpointById } from "../../src/modules/messaging/messaging-endpoints.js";
import { MessagingService } from "../../src/modules/messaging/messaging.service.js";
import { SmsProviderRegistry } from "../../src/modules/messaging/sms-provider-registry.js";
import { setResourceVerification, setRouteStatus, setTemplateActivity } from "../../src/modules/messaging/compliance/india/india-operator.js";
import { MessagingRegistrationService } from "../../src/modules/messaging/compliance/messaging-registration.service.js";
import { FakeSmsProviderAdapter, FAKE_SMS_PROVIDER } from "../helpers/fake-sms-provider.js";
import { signup } from "../helpers/files-kb-fixtures.js";

/**
 * SMS phase 4A against real Postgres: India's DLT records through the API, their tenancy and
 * relational coherence, the template engine on the send path, the policy in full, and the end of
 * the road -- an allowed India send refused for the missing delivery provider, with nothing written
 * and nothing sent by anyone else.
 */

describe.sequential("India messaging (DLT domain, no provider)", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let database: Database;
  let messaging: MessagingService;
  let registrations: MessagingRegistrationService;
  let fake: FakeSmsProviderAdapter;
  let orgId: string;
  let otherOrgId: string;
  let cookie: string;
  let otherCookie: string;
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const api = (method: string, url: string, payload?: unknown, as = cookie, headers: Record<string, string> = {}) =>
    inject({ method, url: `/dashboard/v1${url}`, headers: { cookie: as, ...headers }, ...(payload === undefined ? {} : { payload }) });
  let keys = 0;
  const send = (payload: Record<string, unknown>, as = cookie) => api("POST", "/messages", payload, as, { "idempotency-key": `india-${++keys}` });
  const operator = { kind: "operator" as const, operator: "test-operator" };
  const approve = async (registrationId: string, org = orgId) => {
    const [row] = await sql<[{ status: string }]>`SELECT status FROM messaging_registrations WHERE id = ${registrationId}`;
    if (row.status === "draft") await registrations.transition(org, registrationId, { to: "submitted" }, "operator", operator);
    await registrations.transition(org, registrationId, { to: "approved" }, "operator", operator);
  };
  const counts = async () => {
    const [messages] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM sms_messages WHERE org_id = ${orgId}`;
    const [decisions] = await sql<[{ n: number }]>`SELECT count(*)::int AS n FROM messaging_compliance_decisions WHERE org_id = ${orgId}`;
    return { messages: messages.n, decisions: decisions.n };
  };

  const RECIPIENT = "+919876543210";
  const ids = {} as { pe: string; header: string; template: string; chain: string; endpoint: string; route: string; resource: string };

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!, { max: 4, prepare: false });
    fake = new FakeSmsProviderAdapter();
    app.get(SmsProviderRegistry).register(fake);
    database = app.get(Database);
    messaging = app.get(MessagingService);
    registrations = app.get(MessagingRegistrationService);
    const owner = await signup(app, "india@example.test", "India Org");
    cookie = owner.cookie;
    orgId = owner.body.organization.id;
    const other = await signup(app, "india-other@example.test", "Other India Org");
    otherCookie = other.cookie;
    otherOrgId = other.body.organization.id;
    for (const org of [orgId, otherOrgId]) {
      await sql`
        INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, updated_by, sms_enabled, sms_daily_cap)
        VALUES (${org}, false, ARRAY['1', '91'], 'test', true, 1000)`;
      // A delivery account on a provider Acalys has no India SMS adapter for (Plivo: no domestic DLT, SMS
      // phase 4B): the "no delivery provider" road. Exotel's India transport has its own suite.
      const accountId = `telacct_in_${org.slice(-6)}`;
      const sealed = app.get(EncryptionService).encrypt(
        JSON.stringify({ authId: "MAFIXTUREAUTHID00000", authToken: "plivo-token-fixture-000000000000000000" }),
        telephonyProviderAccountSecretAad(org, accountId),
      );
      await sql`
        INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
        VALUES (${accountId}, ${org}, 'plivo', 'India delivery', 'india delivery', ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
    }
    // A US sender on the fake (implemented) provider, to prove no fallback from India to it.
    await sql`
      INSERT INTO messaging_endpoints (id, org_id, kind, address, country, provider, sender_class, active, compliance_grandfathered_at)
      VALUES ('msep_us_fallback', ${orgId}, 'e164', '+15005550300', 'US', ${FAKE_SMS_PROVIDER}, 'long_code', true, clock_timestamp())`;
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  beforeEach(() => { fake.sends.length = 0; fake.next = null; });

  describe("setting up the DLT records", () => {
    it("creates a Principal Entity, a Header, a template and a chain as drafts; Acalys invents no DLT id", async () => {
      const pe = await api("POST", "/messaging/india/principal-entities", { legalName: "Acme India Pvt Ltd" });
      expect(pe.statusCode).toBe(201);
      expect(pe.json()).toMatchObject({ principalEntityId: null, registration: { type: "india_principal_entity", status: "draft", jurisdiction: "IN", usable: false } });
      ids.pe = pe.json().id;

      const header = await api("POST", "/messaging/india/headers", { principalEntityId: ids.pe, header: "ACMEIN", category: "transactional" });
      expect(header.statusCode).toBe(201);
      expect(header.json()).toMatchObject({ header: "ACMEIN", dltHeaderId: null, endpointId: null, direction: "outbound_only" });
      ids.header = header.json().id;

      const template = await api("POST", "/messaging/india/templates", {
        headerId: ids.header, category: "transactional",
        segments: [{ type: "fixed", value: "Dear " }, { type: "variable", key: "name" }, { type: "fixed", value: ", your OTP is " }, { type: "variable", key: "otp" }, { type: "fixed", value: ". Do not share it. Track: " }, { type: "variable", key: "link" }],
        variables: [{ key: "name", tag: "alphanumeric", maxLength: 30 }, { key: "otp", tag: "numeric", maxLength: 8 }, { key: "link", tag: "url", maxLength: 30 }],
      });
      expect(template.statusCode).toBe(201);
      expect(template.json()).toMatchObject({
        version: 1, dltTemplateId: null, contentFrozen: false, variableCount: 3,
        canonicalBody: "Dear {#alphanumeric#}, your OTP is {#numeric#}. Do not share it. Track: {#url#}",
      });
      ids.template = template.json().id;

      const chain = await api("POST", "/messaging/india/telemarketer-chains", { principalEntityId: ids.pe, hops: [{ function: "aggregator", telemarketerName: "Agg TM" }, { function: "delivery", telemarketerName: "Delivery TM" }] });
      expect(chain.statusCode).toBe(201);
      expect(chain.json().hops).toHaveLength(2);
      ids.chain = chain.json().id;
    });

    it("refuses a structure the rules in force do not allow, and a category the Header cannot carry", async () => {
      const four = await api("POST", "/messaging/india/templates", {
        headerId: ids.header, category: "transactional",
        segments: [{ type: "fixed", value: "A " }, { type: "variable", key: "a" }, { type: "fixed", value: " B " }, { type: "variable", key: "b" }, { type: "fixed", value: " C " }, { type: "variable", key: "c" }, { type: "fixed", value: " D " }, { type: "variable", key: "d" }],
        variables: ["a", "b", "c", "d"].map((key) => ({ key, tag: "numeric", maxLength: 5 })),
      });
      expect(four.statusCode).toBe(422);
      expect(four.json().error.code).toBe("INDIA_TEMPLATE_STRUCTURE_INVALID");
      const promo = await api("POST", "/messaging/india/templates", { headerId: ids.header, category: "promotional", segments: [{ type: "fixed", value: "Sale today" }], variables: [] });
      expect(promo.json().error.code).toBe("INDIA_TEMPLATE_CATEGORY_MISMATCH");
      const validated = await api("POST", "/messaging/india/templates/validate", { segments: [{ type: "fixed", value: "नमस्ते " }, { type: "variable", key: "n" }], variables: [{ key: "n", tag: "alphanumeric", maxLength: 40 }] });
      expect(validated.json()).toMatchObject({ valid: true, fixedEncoding: "UCS-2", canonicalBody: "नमस्ते {#alphanumeric#}" });
    });

    it("keeps everything inside one organization and one Principal Entity", async () => {
      expect((await api("GET", `/messaging/india/headers/${ids.header}`, undefined, otherCookie)).statusCode).toBe(404);
      expect((await api("GET", `/messaging/india/templates/${ids.template}`, undefined, otherCookie)).statusCode).toBe(404);
      const foreignPe = await api("POST", "/messaging/india/headers", { principalEntityId: ids.pe, header: "OTHERS", category: "service" }, otherCookie);
      expect(foreignPe.json().error.code).toBe("INDIA_PRINCIPAL_ENTITY_NOT_FOUND");
      const foreignHeader = await api("POST", "/messaging/india/templates", { headerId: ids.header, category: "transactional", segments: [{ type: "fixed", value: "Hi" }], variables: [] }, otherCookie);
      expect(foreignHeader.json().error.code).toBe("INDIA_HEADER_NOT_FOUND");
      // The database holds the same: a template cannot point at another PE's Header.
      const otherPe = (await api("POST", "/messaging/india/principal-entities", { legalName: "Other PE" }, otherCookie)).json();
      await expect(sql`UPDATE india_content_templates SET principal_entity_id = ${otherPe.id} WHERE id = ${ids.template}`).rejects.toThrow();
      // Another organization's provider account is no delivery account.
      const stolen = await api("POST", `/messaging/india/headers/${ids.header}/delivery`, { telephonyProviderAccountId: `telacct_in_${otherOrgId.slice(-6)}` });
      expect(stolen.json().error.code).toBe("TELEPHONY_PROVIDER_ACCOUNT_NOT_FOUND");
    });

    it("makes the Header a sender: alphanumeric, India, dlt_header, no phone number", async () => {
      const delivery = await api("POST", `/messaging/india/headers/${ids.header}/delivery`, { telephonyProviderAccountId: `telacct_in_${orgId.slice(-6)}` });
      expect(delivery.statusCode).toBe(200);
      ids.endpoint = delivery.json().endpointId;
      const [endpoint] = await sql`SELECT kind, address, country, provider, sender_class, phone_number_id FROM messaging_endpoints WHERE id = ${ids.endpoint}`;
      expect(endpoint).toEqual({ kind: "alphanumeric", address: "ACMEIN", country: "IN", provider: "plivo", sender_class: "dlt_header", phone_number_id: null });
      const route = await api("POST", "/messaging/india/routes", { headerId: ids.header, telemarketerChainId: ids.chain });
      expect(route.json()).toMatchObject({ routeClass: "domestic", status: "action_required", statusSource: "customer" });
      ids.route = route.json().id;
      expect((await api("POST", "/messaging/india/routes", { headerId: ids.header, routeClass: "international" })).statusCode).toBe(422);
    });
  });

  describe("sending before everything is registered", () => {
    const templated = (variables: Record<string, unknown> = { name: "Priya", otp: "482913", link: "https://shop.example.in/o/1" }) =>
      ({ endpointId: ids.endpoint, to: RECIPIENT, template: { id: ids.template, variables }, purpose: "otp" });

    it("names what is missing, upstream first, and writes no message", async () => {
      const before = await counts();
      const refused = await send(templated());
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatchObject({ code: "SMS_COMPLIANCE_ACTION_REQUIRED", details: { requirement: "INDIA_PRINCIPAL_ENTITY_PENDING", jurisdiction: "IN", policyId: "in-sms" } });
      const after = await counts();
      expect(after.messages).toBe(before.messages);
      expect(after.decisions).toBe(before.decisions + 1);
    });

    it("never lets the customer's own word approve anything", async () => {
      const submitted = await api("POST", `/messaging/india/principal-entities/${ids.pe}/submit`, { externalRegistrationId: "1101234567890" });
      expect(submitted.json()).toMatchObject({ status: "submitted", usable: false });
      const pe = (await api("GET", `/messaging/india/principal-entities/${ids.pe}`)).json();
      const approved = await api("POST", `/messaging/registrations/${pe.registration.id}/transitions`, { to: "approved" });
      expect(approved.statusCode).toBe(403);
      const refused = await send(templated());
      expect(refused.json().error.details.requirement).toBe("INDIA_PRINCIPAL_ENTITY_PENDING");
    });

    it("freezes a template once filed, by any path; a change is a new version", async () => {
      const submitted = await api("POST", `/messaging/india/templates/${ids.template}/submit`, {});
      expect(submitted.statusCode).toBe(200);
      expect((await api("GET", `/messaging/india/templates/${ids.template}`)).json()).toMatchObject({ contentFrozen: true });
      const edit = await api("PATCH", `/messaging/india/templates/${ids.template}`, { segments: [{ type: "fixed", value: "Changed" }], variables: [] });
      expect(edit.json().error.code).toBe("INDIA_REGISTRATION_NOT_EDITABLE");
      await expect(sql`UPDATE india_content_templates SET canonical_body = 'tampered' WHERE id = ${ids.template}`).rejects.toThrow(/immutable/);
      await expect(sql`DELETE FROM india_content_template_variables WHERE template_id = ${ids.template}`).rejects.toThrow(/immutable/);
      const next = await api("POST", `/messaging/india/templates/${ids.template}/versions`);
      expect(next.json()).toMatchObject({ version: 2, supersedesTemplateId: ids.template, contentFrozen: false, dltTemplateId: null });
      // The generic transition freezes too.
      const nextRegistration = next.json().registration.id;
      await api("POST", `/messaging/registrations/${nextRegistration}/transitions`, { to: "submitted" });
      expect((await api("GET", `/messaging/india/templates/${next.json().id}`)).json().contentFrozen).toBe(true);
    });
  });

  describe("a fully registered Header with no delivery provider", () => {
    beforeAll(async () => {
      const read = async (path: string) => (await api("GET", path)).json();
      await approve((await read(`/messaging/india/principal-entities/${ids.pe}`)).registration.id);
      await approve((await read(`/messaging/india/headers/${ids.header}`)).registration.id);
      await approve((await read(`/messaging/india/templates/${ids.template}`)).registration.id);
      const chain = (await read("/messaging/india/telemarketer-chains")).items.find((item: { id: string }) => item.id === ids.chain);
      await approve(chain.registration.id);
      await setRouteStatus(database, orgId, ids.route, "ready", "test-operator");
      const resource = await api("POST", `/messaging/india/principal-entities/${ids.pe}/resources`, { kind: "url_domain", value: "shop.example.in" });
      ids.resource = resource.json().id;
      expect(resource.json()).toMatchObject({ verification: "declared", usable: false });
    });

    const templated = (variables: Record<string, unknown> = { name: "Priya", otp: "482913", link: "https://shop.example.in/o/1" }, purpose = "otp") =>
      ({ endpointId: ids.endpoint, to: RECIPIENT, template: { id: ids.template, variables }, purpose });

    it("does not count a declared link as whitelisted until Acalys verifies it", async () => {
      const refused = await send(templated());
      expect(refused.json().error.details.requirement).toBe("INDIA_TEMPLATE_RESOURCE_NOT_WHITELISTED");
      await setResourceVerification(database, orgId, ids.resource, "manual_verified", "test-operator");
    });

    it("judges the send in full, allows it, and refuses it for the missing transport: nothing written, nothing sent", async () => {
      const before = await counts();
      const refused = await send(templated());
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatchObject({ code: "INDIA_DELIVERY_PROVIDER_REQUIRED", details: { provider: "plivo" } });
      expect(await counts()).toEqual(before);
      expect(fake.sends).toEqual([]);
    });

    it("refuses free-form text from a Header, and tells the SMS Tool a template is required", async () => {
      const refused = await send({ endpointId: ids.endpoint, to: RECIPIENT, body: "Your OTP is 482913" });
      expect(refused.json().error.details.requirement).toBe("INDIA_FREEFORM_SMS_NOT_ALLOWED");
      // The decision keeps reasons, never the body.
      const [decision] = await sql<[{ reason_codes: string[] }]>`
        SELECT reason_codes FROM messaging_compliance_decisions WHERE org_id = ${orgId} ORDER BY evaluated_at DESC LIMIT 1`;
      expect(decision.reason_codes).toEqual(["india_freeform_sms_not_allowed"]);
    });

    const variableCases: Array<[string, Record<string, unknown>, string]> = [
      ["a link in a name slot", { name: "https://evil.example", otp: "482913", link: "https://shop.example.in/o/1" }, "INDIA_TEMPLATE_VARIABLE_TYPE_MISMATCH"],
      ["letters in the OTP", { name: "Priya", otp: "48A913", link: "https://shop.example.in/o/1" }, "INDIA_TEMPLATE_VARIABLE_TYPE_MISMATCH"],
      ["a missing value", { name: "Priya", link: "https://shop.example.in/o/1" }, "INDIA_TEMPLATE_VARIABLE_MISSING"],
      ["an extra value", { name: "Priya", otp: "482913", link: "https://shop.example.in/o/1", promo: "50% off" }, "INDIA_TEMPLATE_VARIABLE_INVALID"],
      ["an unlisted link", { name: "Priya", otp: "482913", link: "https://evil.example/x" }, "INDIA_TEMPLATE_RESOURCE_NOT_WHITELISTED"],
      ["a too-long name", { name: "P".repeat(31), otp: "482913", link: "https://shop.example.in/o/1" }, "INDIA_TEMPLATE_VARIABLE_INVALID"],
    ];
    it.each(variableCases)("refuses %s, and keeps no value anywhere", async (_name, variables, requirement) => {
      const refused = await send(templated(variables));
      expect(refused.json().error.details.requirement).toBe(requirement);
      const leaked = await sql`
        SELECT 1 FROM messaging_compliance_decisions WHERE org_id = ${orgId} AND (reason_codes::text LIKE '%evil%' OR reason_codes::text LIKE '%482913%')
        UNION ALL SELECT 1 FROM audit_events WHERE org_id = ${orgId} AND (metadata::text LIKE '%482913%' OR metadata::text LIKE '%evil%')`;
      expect(leaked).toEqual([]);
    });

    it("refuses a purpose the template's category cannot carry; the model or caller never picks the category", async () => {
      expect((await send(templated(undefined, "marketing"))).json().error.details.requirement).toBe("INDIA_TEMPLATE_CATEGORY_MISMATCH");
    });

    it("refuses a deactivated template, and a template of another sender is no template at all", async () => {
      await setTemplateActivity(database, orgId, ids.template, "temporarily_deactivated", "test-operator");
      expect((await send(templated())).json().error.details.requirement).toBe("INDIA_TEMPLATE_INACTIVE");
      await setTemplateActivity(database, orgId, ids.template, "active", "test-operator");
      const fromUs = await send({ endpointId: "msep_us_fallback", to: "+14155550123", template: { id: ids.template, variables: {} } });
      expect(fromUs.json().error.code).toBe("SMS_TEMPLATE_NOT_FOUND");
      const fromOtherOrg = await send({ endpointId: ids.endpoint, to: RECIPIENT, template: { id: ids.template, variables: {} } }, otherCookie);
      expect(fromOtherOrg.json().error.code).toBe("SMS_ENDPOINT_NOT_FOUND");
    });

    it("never falls back: a US number texting India is refused, and no provider is asked", async () => {
      const refused = await send({ endpointId: "msep_us_fallback", to: RECIPIENT, body: "Your OTP is 482913" });
      expect(refused.json().error.details).toMatchObject({ requirement: "INDIA_HEADER_REQUIRED", jurisdiction: "IN" });
      expect(fake.sends).toEqual([]);
      // A Header never texts abroad either.
      const abroad = await send({ ...templated(), to: "+14155550123" });
      expect(abroad.json().error.details.requirement).toBe("INDIA_ROUTE_REQUIRED");
    });

    it("previews the message exactly as it would be sent, judged in full, with nothing written", async () => {
      const before = await counts();
      const preview = await api("POST", "/messages/preview", templated());
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({
        sent: false, body: "Dear Priya, your OTP is 482913. Do not share it. Track: https://shop.example.in/o/1",
        encoding: { encoding: "GSM-7", segments: 1 }, variableProblems: [],
        // Whichever India version is in effect by the database's clock (SMS phase 4B added dated versions).
        compliance: { allowed: true, decision: "ALLOW", policy: { id: "in-sms" } },
        organizationPolicy: { allowed: true }, transport: { available: false, code: "INDIA_DELIVERY_PROVIDER_REQUIRED" },
      });
      const unicode = await api("POST", `/messaging/india/templates/${ids.template}/preview`, { variables: { name: "प्रिया", otp: "482913", link: "https://shop.example.in/o/1" } });
      expect(unicode.json()).toMatchObject({ sent: false, encoding: { encoding: "UCS-2" } });
      expect(await counts()).toEqual(before);
    });

    it("is never shown as ready: compliance met, transport missing", async () => {
      const readiness = (await api("GET", "/messaging/india/readiness")).json();
      expect(readiness.items).toEqual([expect.objectContaining({
        headerId: ids.header, status: "blocked", reasons: ["delivery_provider_not_implemented"], policyReady: true,
        transport: expect.objectContaining({ available: false, code: "INDIA_DELIVERY_PROVIDER_REQUIRED", provider: "plivo", inbound: false, twoWay: false }),
      })]);
      expect(readiness.items[0].requirements.map((item: { status: string }) => item.status)).toEqual(["met", "met", "met", "met"]);
    });

    it("lets a recipient's STOP to any sender, through any provider, stop India sends too", async () => {
      const endpoint = (await endpointById(database.db, orgId, "msep_us_fallback"))!;
      await messaging.receiveInbound(endpoint, {
        channel: "sms", provider: FAKE_SMS_PROVIDER, providerMessageId: "in-stop-1", from: RECIPIENT, to: endpoint.address, text: "STOP", media: [], receivedAt: new Date(),
      });
      expect((await send(templated())).json().error.code).toBe("SMS_RECIPIENT_OPTED_OUT");
    });

    it("needs a chain for a ready route (the database refuses otherwise), and a changed route is no longer verified", async () => {
      const updated = await api("PATCH", `/messaging/india/routes/${ids.route}`, { telemarketerChainId: null });
      expect(updated.json()).toMatchObject({ status: "action_required", statusSource: "customer", verifiedAt: null });
      await expect(setRouteStatus(database, orgId, ids.route, "ready", "test-operator")).rejects.toThrow();
    });
  });
});
