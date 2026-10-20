import type { ProviderFetch } from "../../src/modules/telephony/providers/http/provider-api.js";

/**
 * A fake of Twilio's compliance APIs (Trust Hub customer profiles, A2P brand registrations,
 * Messaging Services with their senders and UsAppToPerson campaigns, IncomingPhoneNumbers,
 * Tollfree Verifications) for SMS phase 3A tests. In memory, keyed as Twilio keys them, answering
 * with Twilio's documented field names. It never reaches the network, and nothing here is a real
 * registration.
 *
 * `failNext` scripts the case the whole journal exists for: an answer that is lost (a 503 or a
 * dropped connection), optionally AFTER the fake already did what was asked.
 */

type Json = Record<string, unknown>;
const hex = (prefix: string, n: number) => `${prefix}${n.toString(16).padStart(32, "0")}`;

export type FakeService = { sid: string; friendly_name: string; use_inbound_webhook_on_number: boolean; senders: string[]; campaigns: Json[] };

export class FakeTwilioCompliance {
  readonly calls: Array<{ method: string; path: string; form: URLSearchParams | null }> = [];
  profiles: Json[] = [];
  brands: Json[] = [];
  services: FakeService[] = [];
  numbers: Json[] = [];
  verifications: Json[] = [];
  useCases = ["2FA", "ACCOUNT_NOTIFICATION", "CUSTOMER_CARE", "MARKETING", "MIXED"];
  /** The next mutation's answer is lost; `performed` decides whether Twilio acted before it was lost. */
  failNext: { performed: boolean; kind: "503" | "throw" } | null = null;
  private counter = 1;

  constructor(readonly accountSid: string) {}

  next(prefix: string): string {
    return hex(prefix, this.counter++);
  }

  mutations(): Array<{ method: string; path: string }> {
    return this.calls.filter((call) => call.method !== "GET");
  }

  readonly fetch: ProviderFetch = async (input, init) => {
    const url = new URL(input);
    const method = String(init.method);
    const form = typeof init.body === "string" ? new URLSearchParams(init.body) : null;
    this.calls.push({ method, path: url.pathname, form });
    const failing = method !== "GET" ? this.failNext : null;
    if (failing) this.failNext = null;
    if (failing && !failing.performed) return this.lost(failing.kind);
    const answer = this.route(method, url, form);
    if (failing) return this.lost(failing.kind);
    return new Response(answer.body === undefined ? "" : JSON.stringify(answer.body), { status: answer.status ?? 200 });
  };

  private lost(kind: "503" | "throw"): Response {
    if (kind === "throw") throw new Error("socket hang up");
    return new Response("", { status: 503 });
  }

  private route(method: string, url: URL, form: URLSearchParams | null): { status?: number; body?: unknown } {
    const path = url.pathname;
    let match: RegExpMatchArray | null;
    if (method === "GET" && (match = path.match(/^\/2010-04-01\/Accounts\/(AC\w+)\.json$/))) return { body: { sid: match[1], owner_account_sid: match[1] } };
    if (method === "GET" && /\/IncomingPhoneNumbers\.json$/.test(path)) {
      return { body: { incoming_phone_numbers: this.numbers.filter((number) => number.phone_number === url.searchParams.get("PhoneNumber")) } };
    }
    if (method === "GET" && path === "/v1/CustomerProfiles") return { body: { results: this.profiles } };
    if (method === "GET" && (match = path.match(/^\/v1\/CustomerProfiles\/(BU\w+)$/))) return this.one(this.profiles.find((p) => p.sid === match![1]));
    if (method === "GET" && path === "/v1/a2p/BrandRegistrations") return { body: { data: this.brands } };
    if (method === "GET" && (match = path.match(/^\/v1\/a2p\/BrandRegistrations\/(BN\w+)$/))) return this.one(this.brands.find((b) => b.sid === match![1]));
    if (method === "GET" && path === "/v1/Services") return { body: { services: this.services.map((service) => this.serviceJson(service)) } };
    if (method === "POST" && path === "/v1/Services") {
      const service: FakeService = {
        sid: this.next("MG"), friendly_name: form!.get("FriendlyName")!, use_inbound_webhook_on_number: form!.get("UseInboundWebhookOnNumber") === "true",
        senders: [], campaigns: [],
      };
      this.services.push(service);
      return { status: 201, body: this.serviceJson(service) };
    }
    if ((match = path.match(/^\/v1\/Services\/(MG\w+)(\/.*)?$/))) {
      const service = this.services.find((candidate) => candidate.sid === match![1]);
      if (!service) return { status: 404, body: { code: 20404 } };
      const rest = match[2] ?? "";
      if (method === "GET" && rest === "") return { body: this.serviceJson(service) };
      if (method === "GET" && rest === "/Compliance/Usa2p") return { body: { compliance: service.campaigns } };
      if (method === "GET" && rest === "/Compliance/Usa2p/Usecases") return { body: { us_app_to_person_usecases: this.useCases.map((code) => ({ code })) } };
      if (method === "GET" && (match = rest.match(/^\/Compliance\/Usa2p\/(QE\w+)$/))) return this.one(service.campaigns.find((c) => c.sid === match![1]));
      if (method === "POST" && rest === "/Compliance/Usa2p") {
        if (!form!.get("PrivacyPolicyUrl")) return { status: 400, body: { code: 30933 } };
        const campaign = {
          sid: this.next("QE"), messaging_service_sid: service.sid, brand_registration_sid: form!.get("BrandRegistrationSid"),
          us_app_to_person_usecase: form!.get("UsAppToPersonUsecase"), campaign_status: "IN_PROGRESS", description: form!.get("Description"),
          message_samples: form!.getAll("MessageSamples"), privacy_policy_url: form!.get("PrivacyPolicyUrl"),
          terms_and_conditions_url: form!.get("TermsAndConditionsUrl"), errors: [],
        };
        service.campaigns.push(campaign);
        return { status: 201, body: campaign };
      }
      if (method === "GET" && rest === "/PhoneNumbers") return { body: { phone_numbers: service.senders.map((sid) => ({ sid })) } };
      if (method === "POST" && rest === "/PhoneNumbers") {
        const sid = form!.get("PhoneNumberSid")!;
        if (this.services.some((other) => other !== service && other.senders.includes(sid))) return { status: 400, body: { code: 21712 } };
        if (!service.senders.includes(sid)) service.senders.push(sid);
        return { status: 201, body: { sid } };
      }
      if (method === "DELETE" && (match = rest.match(/^\/PhoneNumbers\/(PN\w+)$/))) {
        service.senders = service.senders.filter((sid) => sid !== match![1]);
        return { status: 204 };
      }
    }
    if (path === "/v1/Tollfree/Verifications") {
      if (method === "GET") {
        const sender = url.searchParams.get("TollfreePhoneNumberSid");
        return { body: { verifications: this.verifications.filter((v) => !sender || v.tollfree_phone_number_sid === sender) } };
      }
      const verification = {
        sid: this.next("HH"), status: "PENDING_REVIEW", tollfree_phone_number_sid: form!.get("TollfreePhoneNumberSid"),
        customer_profile_sid: form!.get("CustomerProfileSid"), external_reference_id: form!.get("ExternalReferenceId"),
        privacy_policy_url: form!.get("PrivacyPolicyUrl"), terms_and_conditions_url: form!.get("TermsAndConditionsUrl"),
        business_registration_number: form!.get("BusinessRegistrationNumber"), edit_allowed: null, rejection_reasons: [],
      };
      this.verifications.push(verification);
      return { status: 201, body: verification };
    }
    if ((match = path.match(/^\/v1\/Tollfree\/Verifications\/(HH\w+)$/))) {
      const verification = this.verifications.find((v) => v.sid === match![1]);
      if (!verification) return { status: 404, body: { code: 20404 } };
      if (method === "POST") { verification.status = "PENDING_REVIEW"; verification.edit_allowed = null; }
      return { body: verification };
    }
    return { status: 404, body: { code: 20404 } };
  }

  private one(found: Json | undefined) {
    return found ? { body: found } : { status: 404, body: { code: 20404 } };
  }

  private serviceJson(service: FakeService) {
    return {
      sid: service.sid, friendly_name: service.friendly_name, use_inbound_webhook_on_number: service.use_inbound_webhook_on_number,
      us_app_to_person_registered: service.campaigns.length > 0,
    };
  }
}
