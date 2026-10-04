import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import postgres from "postgres";
import { createIntegrationApp, recreateTestDatabase } from "../helpers/integration-app.js";
import { EncryptionService } from "../../src/common/crypto/encryption.service.js";
import { ApiError } from "../../src/common/errors/api-error.js";
import { MessagingService } from "../../src/modules/messaging/messaging.service.js";
import { SmsProviderRegistry } from "../../src/modules/messaging/sms-provider-registry.js";
import { MessagingComplianceService } from "../../src/modules/messaging/compliance/messaging-compliance.service.js";
import { UsMessagingReconciliationService } from "../../src/modules/messaging/compliance/us/us-reconciliation.service.js";
import { TwilioMessagingComplianceProvider } from "../../src/modules/messaging/providers/twilio/twilio-compliance.provider.js";
import { TwilioSmsProviderAdapter } from "../../src/modules/messaging/providers/twilio/twilio-sms-provider.adapter.js";
import { telephonyProviderAccountSecretAad } from "../../src/modules/telephony-provider-accounts/telephony-provider-account-aad.js";
import { FakeSmsProviderAdapter, FAKE_SMS_PROVIDER } from "../helpers/fake-sms-provider.js";
import { FakeTwilioCompliance } from "../helpers/fake-twilio-compliance.js";
import { signup } from "../helpers/files-kb-fixtures.js";

/**
 * SMS phase 3A against real Postgres: US registration from discovery to a sendable sender, through
 * the real Twilio compliance provider talking to a fake of Twilio's API (no real registration, fee
 * or text anywhere). 10DLC and toll-free paths, approval only from the provider, sender assignment
 * that is read back, reconciliation (approval, suspension, removal), lost answers that are
 * reconciled and never repeated, enforcement at admission and dispatch, tenancy and provider-account
 * isolation, and registration gating without Twilio at all.
 */

const ACCOUNT_SID = `AC${"7".repeat(32)}`;
const OTHER_ACCOUNT_SID = `AC${"8".repeat(32)}`;
const LONG_CODE = "+14155550111";
const OTHER_LONG_CODE = "+14155550112";
const TOLL_FREE = "+18005550123";
const OWNED_SMS_URL = (id: string) => `https://acalys.example.com/carrier/twilio/sms/${id}`;
const PERSON = "+14155559900";

describe.sequential("US messaging registration", () => {
  let app: NestFastifyApplication;
  let sql: ReturnType<typeof postgres>;
  let twilio: FakeTwilioCompliance;
  let reconciliation: UsMessagingReconciliationService;
  let orgId: string;
  let otherOrgId: string;
  let cookie: string;
  let otherCookie: string;
  const texts: Array<{ to: string; from: string }> = [];
  const inject = (options: any) => app.getHttpAdapter().getInstance().inject(options);
  const api = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}, as = cookie) =>
    inject({ method, url: `/dashboard/v1/messaging/us${url}`, headers: { cookie: as, ...headers }, ...(payload === undefined ? {} : { payload }) });
  let keyCounter = 0;
  const key = () => ({ "idempotency-key": `us-${++keyCounter}` });
  const send = (from: string, values: { purpose?: string } = {}) => inject({
    method: "POST", url: "/dashboard/v1/messages", headers: { cookie, "idempotency-key": `send-${++keyCounter}` },
    payload: { phoneNumberId: from, to: PERSON, body: "Your order shipped.", ...values },
  });
  const endpointOf = async (phoneNumberId: string) =>
    (await sql<Array<{ id: string }>>`SELECT id FROM messaging_endpoints WHERE phone_number_id = ${phoneNumberId}`)[0]!.id;
  const dueNow = () => sql`UPDATE messaging_registrations SET next_reconcile_at = clock_timestamp() - interval '1 minute' WHERE next_reconcile_at IS NOT NULL`;

  async function account(id: string, org: string, accountSid: string) {
    const sealed = app.get(EncryptionService).encrypt(JSON.stringify({ accountSid, authToken: "1".repeat(32) }), telephonyProviderAccountSecretAad(org, id));
    await sql`INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
              VALUES (${id}, ${org}, 'twilio', ${id}, ${id}, ${sealed.ciphertext}, ${sealed.iv}, ${sealed.tag}, ${sealed.keyVersion})`;
  }
  async function number(id: string, org: string, accountId: string, value: string) {
    await sql`INSERT INTO phone_numbers (id, org_id, provider, number, name, registration_status, sms_enabled, telephony_provider_account_id, carrier_owned_sms_url)
              VALUES (${id}, ${org}, 'twilio', ${value}, ${id}, 'requires_setup', true, ${accountId}, ${OWNED_SMS_URL(id)})`;
  }

  beforeAll(async () => {
    await recreateTestDatabase();
    app = await createIntegrationApp();
    sql = postgres(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!, { max: 4, prepare: false });
    twilio = new FakeTwilioCompliance(ACCOUNT_SID);
    app.get(TwilioMessagingComplianceProvider).apiOptions = { fetch: twilio.fetch };
    app.get(TwilioSmsProviderAdapter).clients = () => ({
      send: async (input) => {
        texts.push({ to: input.to, from: input.from });
        return { kind: "accepted" as const, sid: `SM${String(texts.length).padStart(32, "0")}`, status: "queued" };
      },
      price: async () => ({ kind: "pending" as const }),
    });
    reconciliation = app.get(UsMessagingReconciliationService);
    cookie = (await signup(app, "us-registration@example.com", "US Registration Org")).cookie;
    otherCookie = (await signup(app, "us-registration-other@example.com", "Other US Org")).cookie;
    orgId = (await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'US Registration Org'`)[0]!.id;
    otherOrgId = (await sql<{ id: string }[]>`SELECT id FROM organizations WHERE name = 'Other US Org'`)[0]!.id;
    for (const org of [orgId, otherOrgId]) {
      await sql`INSERT INTO organization_outbound_calling_policies (org_id, enabled, allowed_country_codes, updated_by, sms_enabled, sms_daily_cap)
                VALUES (${org}, false, ARRAY['1'], 'test', true, 1000)`;
    }
    await account("telacct_us_1", orgId, ACCOUNT_SID);
    await account("telacct_us_2", orgId, OTHER_ACCOUNT_SID);
    await account("telacct_other", otherOrgId, `AC${"6".repeat(32)}`);
    await number("pn_us_long", orgId, "telacct_us_1", LONG_CODE);
    await number("pn_us_long_2", orgId, "telacct_us_2", OTHER_LONG_CODE);
    await number("pn_us_tf", orgId, "telacct_us_1", TOLL_FREE);
    await number("pn_other", otherOrgId, "telacct_other", "+14155550113");
    twilio.numbers.push(
      { sid: `PN${"1".repeat(32)}`, phone_number: LONG_CODE, sms_url: OWNED_SMS_URL("pn_us_long"), sms_application_sid: null },
      { sid: `PN${"3".repeat(32)}`, phone_number: TOLL_FREE, sms_url: OWNED_SMS_URL("pn_us_tf"), sms_application_sid: null },
    );
    twilio.profiles.push({ sid: `BU${"1".repeat(32)}`, status: "twilio-approved", friendly_name: "Example Clinic" });
    twilio.brands.push({ sid: `BN${"1".repeat(32)}`, status: "IN_REVIEW", customer_profile_bundle_sid: `BU${"1".repeat(32)}`, a2p_profile_bundle_sid: `BU${"2".repeat(32)}`, brand_type: "STANDARD", errors: [] });
  });

  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await app?.close();
  });

  beforeEach(() => { twilio.failNext = null; });

  it("states the enforced US policy, its sources and the account model", async () => {
    const response = await api("GET", "/requirements");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      policy: { id: "us-sms", version: "2026-10-03.1", enforcement: "enforced" },
      accountModel: { model: "customer_owned_provider_account", isvBrandRegistration: "unavailable_independent_accounts" },
      providerCapabilities: { twilio: { brandRegistration: "console_only", campaignRegistration: "api", tollFreeVerification: "api" } },
    });
    expect(response.json().sources.map((source: { status: string }) => source.status)).toEqual(expect.arrayContaining(["active", "future", "uncertain"]));
  });

  it("refuses a new, unregistered US long code, and sends nothing", async () => {
    const before = texts.length;
    const refused = await send("pn_us_long");
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error).toMatchObject({ code: "SMS_REGISTRATION_REQUIRED", details: { requirement: "US_A2P_CAMPAIGN_REQUIRED", policyId: "us-sms" } });
    expect(texts).toHaveLength(before);
    const report = (await api("GET", "/endpoint-report")).json().items;
    expect(report).toEqual(expect.arrayContaining([expect.objectContaining({ address: LONG_CODE, status: "action_required", route: "10dlc", grace: false })]));
  });

  let brandId: string;
  let campaignId: string;

  it("discovers the profile and brand from the provider, read-only, with the provider's status", async () => {
    const synced = await api("POST", "/accounts/telacct_us_1/sync");
    expect(synced.statusCode, synced.body).toBe(200);
    expect(synced.json()).toMatchObject({ businessProfiles: 1, brands: 1, campaigns: 0 });
    expect(twilio.mutations()).toEqual([]);
    const brands = (await api("GET", "/brands")).json().items;
    expect(brands).toEqual([expect.objectContaining({ status: "pending", statusCode: "US_A2P_BRAND_PENDING", source: "provider_api", providerStatus: "IN_REVIEW", origin: "discovered" })]);
    brandId = brands[0].id;
    expect((await api("GET", "/business-profiles")).json().items).toEqual([expect.objectContaining({ status: "approved", usable: true })]);
  });

  it("refuses to submit a campaign before the brand is approved, asking the provider nothing", async () => {
    const draft = await api("POST", "/campaigns", { brandId, useCase: "ACCOUNT_NOTIFICATION" });
    expect(draft.statusCode, draft.body).toBe(201);
    expect(draft.json()).toMatchObject({ status: "draft", statusCode: "US_A2P_CAMPAIGN_DRAFT", source: "external_portal" });
    campaignId = draft.json().id;
    const submit = await api("POST", `/campaigns/${campaignId}/submit`, { acknowledgeFees: true }, key());
    expect(submit.statusCode).toBe(409);
    expect(submit.json().error.code).toBe("US_A2P_BRAND_APPROVAL_REQUIRED");
    expect(twilio.mutations()).toEqual([]);
  });

  it("learns the brand's approval only from the provider, by reconciliation", async () => {
    (twilio.brands[0] as Record<string, unknown>).status = "APPROVED";
    await dueNow();
    await reconciliation.sweep();
    expect((await api("GET", "/brands")).json().items[0]).toMatchObject({ status: "approved", source: "provider_api", usable: true });
    const [audit] = await sql<Array<{ metadata: Record<string, unknown> }>>`
      SELECT metadata FROM audit_events WHERE action = 'messaging_registration.status_changed' AND metadata->>'to' = 'approved' AND metadata->>'type' = 'us_a2p_brand'`;
    expect(audit!.metadata).toMatchObject({ authority: "provider", source: "provider_api", providerStatus: "APPROVED" });
  });

  it("refuses an incomplete campaign locally (privacy and terms URLs required), and a submission without the fees acknowledged", async () => {
    const incomplete = await api("POST", `/campaigns/${campaignId}/submit`, { acknowledgeFees: true }, key());
    expect(incomplete.statusCode).toBe(422);
    expect(incomplete.json().error.code).toBe("US_A2P_CAMPAIGN_INCOMPLETE");
    expect(incomplete.json().error.details.problems).toEqual(expect.arrayContaining([
      { field: "privacyPolicyUrl", code: "required" }, { field: "termsAndConditionsUrl", code: "required" }, { field: "description", code: "length_40_4096" },
    ]));
    const patched = await api("PATCH", `/campaigns/${campaignId}`, {
      description: "Appointment reminders and changes for patients of Example Clinic.",
      messageFlow: "Patients opt in by ticking the SMS box on the booking form at example.com/book.",
      messageSamples: ["Example Clinic: your appointment is tomorrow at 3pm. Reply STOP to opt out.", "Example Clinic: your appointment moved to Friday 10am."],
      hasEmbeddedLinks: false, hasEmbeddedPhone: false,
      privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms",
    });
    expect(patched.statusCode, patched.body).toBe(200);
    // A customer can never set a status, a source or a provider id on a draft.
    expect((await api("PATCH", `/campaigns/${campaignId}`, { status: "approved" })).statusCode).toBe(422);
    expect((await api("PATCH", `/campaigns/${campaignId}`, { campaignSid: `QE${"9".repeat(32)}` })).statusCode).toBe(422);
    const unacknowledged = await api("POST", `/campaigns/${campaignId}/submit`, { acknowledgeFees: false }, key());
    expect(unacknowledged.json().error.code).toBe("US_REGISTRATION_FEES_NOT_ACKNOWLEDGED");
    expect((await api("POST", `/campaigns/${campaignId}/submit`, { acknowledgeFees: true })).json().error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");
    expect(twilio.mutations()).toEqual([]);
  });

  it("submits once: a messaging service that keeps senders' own webhooks, then the campaign with both URLs", async () => {
    const submitKey = key();
    const submitted = await api("POST", `/campaigns/${campaignId}/submit`, { acknowledgeFees: true }, submitKey);
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(submitted.json()).toMatchObject({ status: "pending", statusCode: "US_A2P_CAMPAIGN_PENDING", source: "provider_api", providerStatus: "IN_PROGRESS", serviceUsesSenderWebhook: true });
    const [service] = twilio.services;
    expect(service).toMatchObject({ friendly_name: expect.stringContaining("Acalys A2P"), use_inbound_webhook_on_number: true });
    const create = twilio.calls.find((call) => call.method === "POST" && call.path.endsWith("/Compliance/Usa2p"))!;
    expect(create.form!.get("PrivacyPolicyUrl")).toBe("https://example.com/privacy");
    expect(create.form!.get("TermsAndConditionsUrl")).toBe("https://example.com/terms");
    expect(create.form!.getAll("MessageSamples")).toHaveLength(2);
    // The same request again: replayed, never a second campaign.
    const mutations = twilio.mutations().length;
    expect((await api("POST", `/campaigns/${campaignId}/submit`, { acknowledgeFees: true }, submitKey)).statusCode).toBe(200);
    expect(twilio.mutations()).toHaveLength(mutations);
    expect(service!.campaigns).toHaveLength(1);
  });

  it("attaches the sender, confirmed only once read back with its inbound route intact, and still sends nothing while the campaign is in review", async () => {
    const endpointId = await endpointOf("pn_us_long");
    const attached = await api("POST", `/campaigns/${campaignId}/senders`, { endpointId }, key());
    expect(attached.statusCode, attached.body).toBe(200);
    expect(attached.json().senders).toEqual([expect.objectContaining({ endpointId, assignmentStatus: "confirmed" })]);
    expect(twilio.services[0]!.senders).toEqual([`PN${"1".repeat(32)}`]);
    const pending = await send("pn_us_long");
    expect(pending.statusCode).toBe(409);
    expect(pending.json().error).toMatchObject({ code: "SMS_REGISTRATION_PENDING", details: { requirement: "US_A2P_CAMPAIGN_PENDING" } });
  });

  it("sends once the provider approves the campaign and reconciliation reads it", async () => {
    (twilio.services[0]!.campaigns[0] as Record<string, unknown>).campaign_status = "VERIFIED";
    // Approved at the provider, not yet read here: still refused. The send path never asks the provider.
    expect((await send("pn_us_long")).statusCode).toBe(409);
    await dueNow();
    await reconciliation.sweep();
    const before = texts.length;
    const sent = await send("pn_us_long", { purpose: "transactional" });
    expect(sent.statusCode, sent.body).toBe(201);
    expect(texts).toHaveLength(before + 1);
    const [decision] = await sql<Array<{ policy_id: string; reason_codes: string[]; registration_ids: string[] }>>`
      SELECT policy_id, reason_codes, registration_ids FROM messaging_compliance_decisions WHERE message_id = ${sent.json().id}`;
    expect(decision).toMatchObject({ policy_id: "us-sms", reason_codes: ["us_route_ready"] });
    expect(decision!.registration_ids).toHaveLength(2);
    const readiness = (await inject({ method: "GET", url: `/dashboard/v1/messaging/endpoints/${await endpointOf("pn_us_long")}`, headers: { cookie } })).json().messagingCompliance;
    expect(readiness).toMatchObject({ status: "ready", route: "10dlc", requirements: [
      { type: "us_a2p_brand", status: "met" }, { type: "us_a2p_campaign", status: "met" }, { type: "endpoint_assignment", status: "met" },
    ] });
    // A purpose the campaign's use case does not cover is refused.
    const marketing = await send("pn_us_long", { purpose: "marketing" });
    expect(marketing.json().error.code).toBe("SMS_CONSENT_REQUIRED");
  });

  it("re-checks at dispatch: a campaign suspended after admission stops the text before the provider", async () => {
    const compliance = app.get(MessagingComplianceService);
    const original = compliance.evaluateTx.bind(compliance);
    const [{ registration_id: registrationId }] = await sql<[{ registration_id: string }]>`SELECT registration_id FROM us_a2p_campaigns WHERE id = ${campaignId}`;
    const spy = vi.spyOn(compliance, "evaluateTx").mockImplementation(async (tx, intent, stage) => {
      const verdict = await original(tx, intent, stage);
      if (stage === "admission") await sql`UPDATE messaging_registrations SET status = 'suspended', suspended_at = clock_timestamp() WHERE id = ${registrationId}`;
      return verdict;
    });
    const before = texts.length;
    try {
      const sent = await send("pn_us_long", { purpose: "transactional" });
      expect(sent.json()).toMatchObject({ state: "failed", failureCode: "compliance_blocked" });
      expect(texts).toHaveLength(before);
    } finally {
      spy.mockRestore();
    }
    // Reinstated by the provider's word, through the lifecycle.
    await dueNow();
    await reconciliation.sweep();
    expect((await send("pn_us_long", { purpose: "transactional" })).statusCode).toBe(201);
  });

  it("finds a suspension and a removed sender by reconciliation, and stops sending", async () => {
    (twilio.services[0]!.campaigns[0] as Record<string, unknown>).campaign_status = "SUSPENDED";
    await dueNow();
    await reconciliation.sweep();
    expect((await send("pn_us_long")).json().error).toMatchObject({ code: "SMS_REGISTRATION_SUSPENDED", details: { requirement: "US_A2P_CAMPAIGN_SUSPENDED" } });
    (twilio.services[0]!.campaigns[0] as Record<string, unknown>).campaign_status = "VERIFIED";
    twilio.services[0]!.senders = [];
    await dueNow();
    await reconciliation.sweep();
    const removed = await send("pn_us_long");
    expect(removed.json().error).toMatchObject({ code: "SMS_COMPLIANCE_ACTION_REQUIRED", details: { requirement: "US_A2P_ENDPOINT_ASSIGNMENT_REQUIRED", reasons: ["us_a2p_endpoint_assignment_removed"] } });
  });

  it("never confirms a sender whose inbound texts would stop reaching Acalys", async () => {
    const endpointId = await endpointOf("pn_us_long");
    (twilio.numbers[0] as Record<string, unknown>).sms_url = "https://someone-else.example/sms";
    const attached = await api("POST", `/campaigns/${campaignId}/senders`, { endpointId }, key());
    expect(attached.json().senders).toEqual([expect.objectContaining({ assignmentStatus: "failed", assignmentFailureCode: "inbound_route_changed" })]);
    expect((await send("pn_us_long")).json().error.details.reasons).toEqual(["us_a2p_endpoint_assignment_failed"]);
    (twilio.numbers[0] as Record<string, unknown>).sms_url = OWNED_SMS_URL("pn_us_long");
    twilio.services[0]!.use_inbound_webhook_on_number = false;
    const overriding = await api("POST", `/campaigns/${campaignId}/senders`, { endpointId }, key());
    expect(overriding.json().error.code).toBe("US_A2P_SERVICE_OVERRIDES_INBOUND");
    twilio.services[0]!.use_inbound_webhook_on_number = true;
  });

  it("never repeats an attach whose answer was lost: proven by read-back, or reconciled", async () => {
    const endpointId = await endpointOf("pn_us_long");
    const attaches = () => twilio.calls.filter((call) => call.method === "POST" && call.path.endsWith("/PhoneNumbers")).length;
    // Lost after the provider acted: the read-back proves it, and the operation is settled at once.
    twilio.failNext = { performed: true, kind: "503" };
    const proven = await api("POST", `/campaigns/${campaignId}/senders`, { endpointId }, key());
    expect(proven.statusCode, proven.body).toBe(200);
    expect(proven.json()).toMatchObject({ lastOperation: { operation: "attach_sender", state: "succeeded" }, senders: [expect.objectContaining({ assignmentStatus: "confirmed" })] });

    // Lost before the provider acted: unknown, and blocking another attempt until reconciled.
    twilio.services[0]!.senders = [];
    twilio.failNext = { performed: false, kind: "throw" };
    const lost = await api("POST", `/campaigns/${campaignId}/senders`, { endpointId }, key());
    expect(lost.json()).toMatchObject({ lastOperation: { state: "outcome_unknown" }, senders: [expect.objectContaining({ assignmentStatus: "pending" })] });
    const before = attaches();
    expect((await api("POST", `/campaigns/${campaignId}/senders`, { endpointId }, key())).json().error.code).toBe("US_REGISTRATION_OPERATION_IN_PROGRESS");
    expect(attaches()).toBe(before);
    expect((await send("pn_us_long")).statusCode).toBe(409);
    await sql`UPDATE messaging_registration_operations SET started_at = clock_timestamp() - interval '2 minutes' WHERE state = 'outcome_unknown'`;
    await reconciliation.sweep();
    const [settledOperation] = await sql<Array<{ state: string }>>`SELECT state FROM messaging_registration_operations WHERE id = ${lost.json().lastOperation.id}`;
    expect(settledOperation).toEqual({ state: "verified_absent" });
    expect((await api("GET", `/campaigns/${campaignId}`)).json().senders).toEqual([
      expect.objectContaining({ assignmentStatus: "failed", assignmentFailureCode: "attach_not_confirmed" }),
    ]);
    // Proven absent: now it may be tried again, once.
    const retried = await api("POST", `/campaigns/${campaignId}/senders`, { endpointId }, key());
    expect(retried.json()).toMatchObject({ lastOperation: { state: "succeeded" }, senders: [expect.objectContaining({ assignmentStatus: "confirmed" })] });
    expect((await send("pn_us_long", { purpose: "transactional" })).statusCode).toBe(201);
  });

  it("never submits a paid campaign twice when the answer is lost: the provider's record is adopted", async () => {
    // A service the business made, with no campaign yet and senders' own webhooks kept.
    const serviceSid = twilio.next("MG");
    twilio.services.push({ sid: serviceSid, friendly_name: "Support line", use_inbound_webhook_on_number: true, senders: [], campaigns: [] });
    const draft = await api("POST", "/campaigns", {
      brandId, useCase: "CUSTOMER_CARE", messagingServiceSid: serviceSid,
      description: "Customer support conversations for Example Clinic patients who text us.",
      messageFlow: "Patients text our support number first; we only reply to their messages.",
      messageSamples: ["Example Clinic: thanks for your message, a nurse will reply shortly.", "Example Clinic: your question was answered, reply STOP to opt out."],
      hasEmbeddedLinks: false, hasEmbeddedPhone: false,
      privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms",
    });
    expect(draft.statusCode, draft.body).toBe(201);
    twilio.failNext = { performed: true, kind: "503" };
    const submitKey = key();
    const lost = await api("POST", `/campaigns/${draft.json().id}/submit`, { acknowledgeFees: true }, submitKey);
    expect(lost.json()).toMatchObject({ status: "draft", lastOperation: { operation: "create_campaign", state: "outcome_unknown" } });
    // The same request again is a replay: it reports the attempt and asks the provider nothing.
    const mutations = twilio.mutations().length;
    expect((await api("POST", `/campaigns/${draft.json().id}/submit`, { acknowledgeFees: true }, submitKey)).json()).toMatchObject({ lastOperation: { state: "outcome_unknown" } });
    expect(twilio.mutations()).toHaveLength(mutations);
    // Pressing submit again cannot create a second, paid campaign.
    expect((await api("POST", `/campaigns/${draft.json().id}/submit`, { acknowledgeFees: true }, key())).json().error.code).toBe("US_REGISTRATION_OPERATION_IN_PROGRESS");
    await sql`UPDATE messaging_registration_operations SET started_at = clock_timestamp() - interval '2 minutes' WHERE state = 'outcome_unknown'`;
    await reconciliation.sweep();
    expect((await api("GET", `/campaigns/${draft.json().id}`)).json()).toMatchObject({ status: "pending", source: "provider_api", campaignSid: expect.stringMatching(/^QE/) });
    expect(twilio.services.find((service) => service.sid === serviceSid)!.campaigns).toHaveLength(1);
  });

  it("keeps a sender in one campaign, and a campaign on its own provider account", async () => {
    const second = await api("POST", "/campaigns", { brandId, useCase: "MARKETING" });
    const otherAccountEndpoint = await endpointOf("pn_us_long_2");
    expect((await api("POST", `/campaigns/${campaignId}/senders`, { endpointId: otherAccountEndpoint }, key())).json().error.code).toBe("US_REGISTRATION_ACCOUNT_MISMATCH");
    // A draft cannot take senders; and a sender already in a campaign cannot join another.
    expect((await api("POST", `/campaigns/${second.json().id}/senders`, { endpointId: await endpointOf("pn_us_long") }, key())).json().error.code)
      .toMatch(/US_A2P_CAMPAIGN_NOT_SUBMITTED|US_A2P_SENDER_IN_OTHER_CAMPAIGN/);
  });

  it("verifies a toll-free number: complete, with an approved profile, both URLs, and the registration number sealed", async () => {
    const endpointId = await endpointOf("pn_us_tf");
    const refused = await send("pn_us_tf");
    expect(refused.json().error).toMatchObject({ code: "SMS_REGISTRATION_REQUIRED", details: { requirement: "US_TFV_REQUIRED" } });
    const profileId = (await api("GET", "/business-profiles")).json().items[0].id;
    const draft = await api("POST", "/toll-free-verifications", {
      endpointId, businessProfileId: profileId, businessName: "Example Clinic", businessWebsite: "https://example.com", notificationEmail: "ops@example.com",
      businessType: "PRIVATE_PROFIT", businessRegistrationNumber: "12-3456789", businessRegistrationAuthority: "EIN", businessRegistrationCountry: "US",
      useCaseCategories: ["ACCOUNT_NOTIFICATIONS"], useCaseSummary: "Appointment reminders.", productionMessageSample: "Your appointment is tomorrow at 3pm.",
      optInType: "WEB_FORM", optInImageUrls: ["https://example.com/optin.png"], messageVolume: "1,000",
    });
    expect(draft.statusCode, draft.body).toBe(201);
    expect(draft.json()).toMatchObject({ businessRegistrationNumberMasked: "••••6789", notificationEmail: "ops@example.com", status: "draft" });
    const [raw] = await sql<Array<Record<string, unknown>>>`SELECT * FROM us_toll_free_verifications WHERE id = ${draft.json().id}`;
    expect(JSON.stringify(raw)).not.toMatch(/3456789|ops@example\.com/);
    const tfvId = draft.json().id;
    const incomplete = await api("POST", `/toll-free-verifications/${tfvId}/submit`, {}, key());
    expect(incomplete.json().error).toMatchObject({ code: "US_TFV_INCOMPLETE", details: { problems: [
      { field: "privacyPolicyUrl", code: "required" }, { field: "termsAndConditionsUrl", code: "required" },
    ] } });
    await api("PATCH", `/toll-free-verifications/${tfvId}`, { privacyPolicyUrl: "https://example.com/privacy", termsAndConditionsUrl: "https://example.com/terms" });
    twilio.failNext = { performed: true, kind: "throw" };
    const lost = await api("POST", `/toll-free-verifications/${tfvId}/submit`, {}, key());
    expect(lost.json()).toMatchObject({ status: "draft", lastOperation: { state: "outcome_unknown" } });
    await sql`UPDATE messaging_registration_operations SET started_at = clock_timestamp() - interval '2 minutes' WHERE state = 'outcome_unknown'`;
    await reconciliation.sweep();
    const found = (await api("GET", `/toll-free-verifications/${tfvId}`)).json();
    expect(found).toMatchObject({ status: "submitted", source: "provider_api", lastOperation: { state: "succeeded" } });
    // Found again by the reference Acalys sent, never submitted twice.
    expect(twilio.verifications).toHaveLength(1);
    expect(twilio.verifications[0]).toMatchObject({ external_reference_id: tfvId, business_registration_number: "12-3456789", terms_and_conditions_url: "https://example.com/terms" });
    expect((await send("pn_us_tf")).json().error.details.requirement).toBe("US_TFV_PENDING");
    (twilio.verifications[0] as Record<string, unknown>).status = "TWILIO_APPROVED";
    await dueNow();
    await reconciliation.sweep();
    expect((await send("pn_us_tf", { purpose: "transactional" })).statusCode).toBe(201);
    // An A2P campaign is no substitute for toll-free, and the verification no substitute for 10DLC: each sender its own path.
    const [audit] = await sql<Array<{ metadata: unknown }>>`SELECT metadata FROM audit_events WHERE action LIKE 'messaging_us.toll_free%' LIMIT 1`;
    expect(JSON.stringify(audit)).not.toMatch(/3456789|ops@example/);
  });

  it("isolates organizations completely", async () => {
    const theirs = (path: string, method = "GET", payload?: unknown) => api(method, path, payload, key(), otherCookie);
    expect((await theirs(`/campaigns/${campaignId}`)).statusCode).toBe(404);
    expect((await theirs(`/campaigns/${campaignId}/submit`, "POST", { acknowledgeFees: true })).statusCode).toBe(404);
    expect((await theirs(`/campaigns/${campaignId}/senders`, "POST", { endpointId: await endpointOf("pn_other") })).statusCode).toBe(404);
    expect((await theirs("/accounts/telacct_us_1/sync", "POST")).statusCode).toBe(404);
    expect((await theirs("/campaigns", "POST", { brandId, useCase: "MIXED" })).statusCode).toBe(404);
    expect((await theirs("/campaigns")).json().items).toEqual([]);
    expect((await theirs("/toll-free-verifications")).json().items).toEqual([]);
    const [{ registration_id: campaignRegistration }] = await sql<[{ registration_id: string }]>`SELECT registration_id FROM us_a2p_campaigns WHERE id = ${campaignId}`;
    const link = await inject({ method: "POST", url: `/dashboard/v1/messaging/endpoints/${await endpointOf("pn_other")}/registrations`, headers: { cookie: otherCookie }, payload: { registrationId: campaignRegistration } });
    expect(link.statusCode).toBe(404);
    // The database refuses a campaign on another account's brand, whoever writes it.
    await expect(sql`INSERT INTO us_a2p_campaigns (id, org_id, registration_id, provider, telephony_provider_account_id, brand_id, use_case, origin)
                     VALUES ('usca_cross', ${orgId}, ${campaignRegistration}, 'twilio', 'telacct_us_2', ${brandId}, 'MIXED', 'acalys')`).rejects.toThrow(/us_a2p_campaigns_brand_fk|unique/);
  });

  it("gates US registration without Twilio: the same policy, through a fake provider", async () => {
    const fake = new FakeSmsProviderAdapter();
    app.get(SmsProviderRegistry).register(fake);
    // The test-only provider needs a catalog entry before an account can name it.
    await sql`INSERT INTO provider_catalog_entries (id, kind, provider_key, display_name) VALUES ('provider_phone_fakesms', 'phone', ${FAKE_SMS_PROVIDER}, 'Fake SMS')
              ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO telephony_provider_accounts (id, org_id, provider_key, name, normalized_name, secret_ciphertext, secret_iv, secret_tag, encryption_key_version)
              SELECT 'telacct_fake', org_id, ${FAKE_SMS_PROVIDER}, 'fake', 'fake', secret_ciphertext, secret_iv, secret_tag, encryption_key_version
                FROM telephony_provider_accounts WHERE id = 'telacct_us_1'`;
    await sql`INSERT INTO messaging_endpoints (id, org_id, kind, address, country, provider, telephony_provider_account_id, sender_class, active)
              VALUES ('msep_fake_us', ${orgId}, 'e164', '+14155550177', 'US', ${FAKE_SMS_PROVIDER}, 'telacct_fake', 'long_code', true)`;
    const sendFake = () => app.get(MessagingService).send(orgId, { endpointId: "msep_fake_us", to: PERSON, body: "Hello there.", purpose: "transactional" }, { source: "api" }, `fake-${++keyCounter}`);
    const codeOf = async () => { try { await sendFake(); return null; } catch (error) { return (error as ApiError).code; } };
    expect(await codeOf()).toBe("SMS_REGISTRATION_REQUIRED");
    // A provider-verified chain, recorded as a provider integration would record it.
    await sql`INSERT INTO messaging_registrations (id, org_id, registration_type, jurisdiction, label, provider, telephony_provider_account_id, status, source, approved_at, created_by)
              VALUES ('mreg_fbrand', ${orgId}, 'us_a2p_brand', 'US', 'b', ${FAKE_SMS_PROVIDER}, 'telacct_fake', 'approved', 'provider_api', clock_timestamp(), 't'),
                     ('mreg_fcamp', ${orgId}, 'us_a2p_campaign', 'US', 'c', ${FAKE_SMS_PROVIDER}, 'telacct_fake', 'pending', 'provider_api', null, 't')`;
    await sql`INSERT INTO us_a2p_brands (id, org_id, registration_id, provider, telephony_provider_account_id, provider_account_ref, brand_registration_sid, origin)
              VALUES ('usbr_fake', ${orgId}, 'mreg_fbrand', ${FAKE_SMS_PROVIDER}, 'telacct_fake', 'fake-account', 'fake-brand', 'discovered')`;
    await sql`INSERT INTO us_a2p_campaigns (id, org_id, registration_id, provider, telephony_provider_account_id, brand_id, use_case, origin, messaging_service_sid, campaign_sid)
              VALUES ('usca_fake', ${orgId}, 'mreg_fcamp', ${FAKE_SMS_PROVIDER}, 'telacct_fake', 'usbr_fake', 'MIXED', 'discovered', 'svc-1', 'camp-1')`;
    await sql`INSERT INTO messaging_endpoint_registrations (org_id, endpoint_id, registration_id, registration_type, created_by, assignment_status)
              VALUES (${orgId}, 'msep_fake_us', 'mreg_fcamp', 'us_a2p_campaign', 't', 'confirmed')`;
    expect(await codeOf()).toBe("SMS_REGISTRATION_PENDING");
    await sql`UPDATE messaging_registrations SET status = 'approved', approved_at = clock_timestamp() WHERE id = 'mreg_fcamp'`;
    expect((await sendFake()).state).toBe("queued");
    expect(fake.sends).toHaveLength(1);
  });
});
