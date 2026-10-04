import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import type { ProviderFetch } from "../../src/modules/telephony/providers/http/provider-api.js";

/**
 * A fake of the Telnyx APIs Acalys' SMS integration uses (SMS phase 3B): Messages, Messaging
 * Profiles, Number Settings, 10DLC (brands, sole-proprietor PINs, campaigns, phone number
 * campaigns, the use-case enumeration) and Toll-Free Verification requests. In memory, keyed and
 * shaped as Telnyx documents them (10DLC and verification records at the top level, the rest under
 * `data`). It never reaches the network; nothing here is a real registration or a real text.
 *
 * `failNext` scripts a lost answer (a 503, or a dropped connection), optionally AFTER the fake
 * already did what was asked -- the case every journal and read-back exists for.
 */

type Json = Record<string, unknown>;

export type TelnyxNumber = { id: string; phone_number: string; messaging_profile_id: string | null };

export class FakeTelnyx {
  readonly calls: Array<{ method: string; path: string; query: URLSearchParams; body: Json | null }> = [];
  profiles: Json[] = [];
  numbers: TelnyxNumber[] = [];
  messages: Json[] = [];
  brands: Json[] = [];
  campaigns: Json[] = [];
  assignments: Json[] = [];
  verifications: Json[] = [];
  otp: Map<string, Json> = new Map();
  useCases = ["2FA", "ACCOUNT_NOTIFICATION", "CUSTOMER_CARE", "MARKETING", "MIXED", "LOW_VOLUME", "SOLE_PROPRIETOR"];
  /** The next mutation's answer is lost; `performed` decides whether Telnyx acted before it was lost. */
  failNext: { performed: boolean; kind: "503" | "throw" } | null = null;
  /** A refusal for the next send: Telnyx's HTTP status and error code. */
  refuseNextSend: { status: number; code: string } | null = null;
  /** New number-to-campaign assignments start PENDING_ASSIGNMENT (as live) or ASSIGNED at once. */
  assignmentMode: "immediate" | "pending" = "immediate";
  /** Number settings writes answer 200 and change nothing (a write that is not evidence). */
  ignoreNumberSettingsWrites = false;
  /** The correct OTP PIN for every brand. */
  otpPin = "123456";

  mutations(): Array<{ method: string; path: string }> {
    return this.calls.filter((call) => call.method !== "GET").map(({ method, path }) => ({ method, path }));
  }

  readonly fetch: ProviderFetch = async (input, init) => {
    const url = new URL(input);
    if (url.origin !== "https://api.telnyx.com" || !url.pathname.startsWith("/v2/")) throw new Error(`unexpected host ${url.origin}${url.pathname}`);
    const method = String(init.method);
    const body = typeof init.body === "string" && init.body !== "" ? JSON.parse(init.body) as Json : null;
    const path = url.pathname.slice(3);
    this.calls.push({ method, path, query: url.searchParams, body });
    const failing = method !== "GET" ? this.failNext : null;
    if (failing) this.failNext = null;
    if (failing && !failing.performed) return this.lost(failing.kind);
    const answer = this.route(method, path, url.searchParams, body);
    if (failing) return this.lost(failing.kind);
    const status = answer.status ?? 200;
    // A 204 carries no body at all, as the platform's Response requires.
    return new Response(status === 204 ? null : answer.body === undefined ? "" : JSON.stringify(answer.body), {
      status, headers: { "content-type": "application/json" },
    });
  };

  private lost(kind: "503" | "throw"): Response {
    if (kind === "throw") throw new Error("socket hang up");
    return new Response("", { status: 503 });
  }

  private error(status: number, code = "10015"): { status: number; body: Json } {
    return { status, body: { errors: [{ code, title: "quoted request text", detail: "never read" }] } };
  }

  private route(method: string, path: string, query: URLSearchParams, body: Json | null): { status?: number; body?: unknown } {
    let match: RegExpExecArray | null;
    // ---- Messages
    if (path === "/messages" && method === "POST") {
      if (this.refuseNextSend) {
        const refusal = this.refuseNextSend;
        this.refuseNextSend = null;
        return this.error(refusal.status, refusal.code);
      }
      const message = { id: randomUUID(), from: body!.from, to: [{ phone_number: body!.to, status: "queued" }], text: body!.text, webhook_url: body!.webhook_url ?? null,
        use_profile_webhooks: body!.use_profile_webhooks, cost: null };
      this.messages.push(message);
      return { body: { data: { ...message, record_type: "message" } } };
    }
    if ((match = /^\/messages\/([0-9a-f-]{36})$/.exec(path)) && method === "GET") {
      const message = this.messages.find((candidate) => candidate.id === match![1]);
      return message ? { body: { data: message } } : this.error(404);
    }
    // ---- Messaging profiles
    if (path === "/messaging_profiles" && method === "GET") {
      const name = query.get("filter[name][eq]");
      return { body: { data: this.profiles.filter((profile) => !name || profile.name === name) } };
    }
    if (path === "/messaging_profiles" && method === "POST") {
      if (!Array.isArray(body!.whitelisted_destinations)) return this.error(422);
      const profile = { id: randomUUID(), record_type: "messaging_profile", ...body };
      this.profiles.push(profile);
      return { body: { data: profile } };
    }
    if ((match = /^\/messaging_profiles\/([0-9a-f-]{36})$/.exec(path))) {
      const index = this.profiles.findIndex((profile) => profile.id === match![1]);
      if (index < 0) return this.error(404);
      if (method === "GET") return { body: { data: this.profiles[index] } };
      if (method === "PATCH") { this.profiles[index] = { ...this.profiles[index], ...body }; return { body: { data: this.profiles[index] } }; }
      if (method === "DELETE") { this.profiles.splice(index, 1); return { body: { data: {} } }; }
    }
    // ---- Numbers and their messaging settings
    if (path === "/phone_numbers" && method === "GET") {
      const digits = query.get("filter[phone_number]") ?? "";
      // Partial match, as Telnyx's filter is.
      return { body: { data: this.numbers.filter((number) => number.phone_number.includes(digits)).map(({ id, phone_number }) => ({ id, phone_number, status: "active" })) } };
    }
    if ((match = /^\/phone_numbers\/([0-9]+)\/messaging$/.exec(path))) {
      const number = this.numbers.find((candidate) => candidate.id === match![1]);
      if (!number) return this.error(404);
      if (method === "PATCH" && !this.ignoreNumberSettingsWrites) {
        if (body!.messaging_profile_id === "") number.messaging_profile_id = null;
        else if (typeof body!.messaging_profile_id === "string") {
          if (!this.profiles.some((profile) => profile.id === body!.messaging_profile_id)) return this.error(422);
          number.messaging_profile_id = body!.messaging_profile_id;
        }
      }
      return { body: { data: { record_type: "messaging_settings", id: number.id, phone_number: number.phone_number, messaging_profile_id: number.messaging_profile_id, type: "long-code" } } };
    }
    // ---- 10DLC brands
    if (path === "/10dlc/brand" && method === "GET") return { body: { page: 1, totalRecords: this.brands.length, records: this.brands } };
    if (path === "/10dlc/brand" && method === "POST") {
      const brand = { brandId: randomUUID(), status: "REGISTRATION_PENDING", identityStatus: body!.entityType === "SOLE_PROPRIETOR" ? "PENDING" : "SELF_DECLARED",
        createdAt: new Date().toISOString(), ...body };
      this.brands.push(brand);
      return { body: brand };
    }
    if ((match = /^\/10dlc\/brand\/([0-9a-zA-Z-]+)\/smsOtp$/.exec(path))) {
      const brand = this.brands.find((candidate) => candidate.brandId === match![1]);
      if (!brand) return this.error(404);
      if (method === "POST") {
        if (typeof body!.pinSms !== "string" || !body!.pinSms.includes("@OTP_PIN@")) return this.error(422);
        const status = { brandId: brand.brandId, referenceId: `OTP${this.otp.size + 1}`, mobilePhone: brand.mobilePhone, requestDate: new Date().toISOString(), deliveryStatus: "DELIVERED_HANDSET", verifyDate: null };
        this.otp.set(String(brand.brandId), status);
        return { body: { brandId: brand.brandId, referenceId: status.referenceId } };
      }
      const status = this.otp.get(String(brand.brandId));
      if (method === "GET") return status ? { body: status } : this.error(404);
      if (method === "PUT") {
        if (!status || body!.otpPin !== this.otpPin) return this.error(400);
        status.deliveryStatus = "VERIFIED";
        status.verifyDate = new Date().toISOString();
        brand.identityStatus = "VERIFIED";
        brand.status = "OK";
        return { status: 204 };
      }
    }
    if ((match = /^\/10dlc\/brand\/([0-9a-zA-Z-]+)$/.exec(path)) && method === "GET") {
      const brand = this.brands.find((candidate) => candidate.brandId === match![1]);
      return brand ? { body: brand } : this.error(404);
    }
    // ---- 10DLC campaigns
    if (path === "/10dlc/enum/usecase" && method === "GET") return { body: this.useCases };
    if (path === "/10dlc/campaignBuilder" && method === "POST") {
      if (!this.brands.some((brand) => brand.brandId === body!.brandId)) return this.error(422);
      // `referenceId` "must be unique across all submitted campaigns".
      if (body!.referenceId && this.campaigns.some((campaign) => campaign.referenceId === body!.referenceId)) return this.error(400);
      const campaign = { campaignId: randomUUID(), tcrCampaignId: `C${this.campaigns.length + 1}`, campaignStatus: "TCR_PENDING", submissionStatus: "CREATED",
        status: "ACTIVE", ...body };
      this.campaigns.push(campaign);
      return { body: campaign };
    }
    if (path === "/10dlc/campaign" && method === "GET") {
      const brandId = query.get("brandId");
      if (!brandId) return this.error(422);
      const records = this.campaigns.filter((campaign) => campaign.brandId === brandId);
      return { body: { page: 1, totalRecords: records.length, records } };
    }
    if ((match = /^\/10dlc\/campaign\/([0-9a-zA-Z-]+)$/.exec(path)) && method === "GET") {
      const campaign = this.campaigns.find((candidate) => candidate.campaignId === match![1]);
      return campaign ? { body: campaign } : this.error(404);
    }
    // ---- Phone number campaigns
    if (path === "/10dlc/phone_number_campaigns" && method === "POST") {
      const campaign = this.campaigns.find((candidate) => candidate.campaignId === body!.campaignId);
      if (!campaign) return this.error(422);
      if (!this.numbers.some((number) => number.phone_number === body!.phoneNumber && number.messaging_profile_id)) return this.error(422);
      if (this.assignments.some((assignment) => assignment.phoneNumber === body!.phoneNumber)) return this.error(409);
      const assignment = { phoneNumber: body!.phoneNumber, campaignId: campaign.campaignId, telnyxCampaignId: campaign.campaignId, brandId: campaign.brandId,
        assignmentStatus: this.assignmentMode === "pending" ? "PENDING_ASSIGNMENT" : "ASSIGNED", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      this.assignments.push(assignment);
      return { body: assignment };
    }
    if (path === "/10dlc/phone_number_campaigns" && method === "GET") {
      const campaignId = query.get("filter[telnyx_campaign_id]");
      const records = this.assignments.filter((assignment) => !campaignId || assignment.telnyxCampaignId === campaignId);
      return { body: { page: 1, totalRecords: records.length, records } };
    }
    if ((match = /^\/10dlc\/phone_number_campaigns\/(%2B[0-9]+|\+[0-9]+)$/.exec(path))) {
      const phone = decodeURIComponent(match[1]!);
      const index = this.assignments.findIndex((assignment) => assignment.phoneNumber === phone);
      if (index < 0) return this.error(404);
      if (method === "GET") return { body: this.assignments[index] };
      if (method === "DELETE") { const [removed] = this.assignments.splice(index, 1); return { body: removed }; }
    }
    // ---- Toll-free verification
    if (path === "/messaging_tollfree/verification/requests" && method === "GET") {
      const pageNumber = Number(query.get("page") ?? "1");
      const size = Number(query.get("page_size") ?? "100");
      return { body: { records: this.verifications.slice((pageNumber - 1) * size, pageNumber * size), total_records: this.verifications.length } };
    }
    if (path === "/messaging_tollfree/verification/requests" && method === "POST") {
      for (const field of ["businessName", "corporateWebsite", "businessAddr1", "businessContactEmail", "phoneNumbers", "useCase", "optInWorkflow", "additionalInformation"]) {
        if (body![field] === undefined) return this.error(422);
      }
      const verification = { id: randomUUID(), verificationStatus: "In Progress", createdAt: new Date().toISOString(), ...body };
      this.verifications.push(verification);
      return { body: verification };
    }
    if ((match = /^\/messaging_tollfree\/verification\/requests\/([0-9a-f-]{36})$/.exec(path))) {
      const verification = this.verifications.find((candidate) => candidate.id === match![1]);
      if (!verification) return this.error(404);
      if (method === "GET") return { body: verification };
      if (method === "PATCH") { Object.assign(verification, body, { verificationStatus: "In Progress" }); return { body: verification }; }
    }
    return this.error(404);
  }
}

/** An account's Ed25519 key pair, its public half as the Telnyx portal shows it (32 bytes, base64). */
export function telnyxKeyPair(): { publicKey: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { publicKey: raw.toString("base64"), privateKey };
}

/** Sign a webhook body as Telnyx does: Ed25519 over `timestamp|body`. */
export function telnyxSignature(privateKey: KeyObject, body: string, timestamp: number): Record<string, string> {
  return {
    "telnyx-signature-ed25519": sign(null, Buffer.from(`${timestamp}|${body}`, "utf8"), privateKey).toString("base64"),
    "telnyx-timestamp": String(timestamp),
    "content-type": "application/json",
  };
}

/** A Telnyx v2 webhook event envelope. */
export function telnyxEvent(eventType: string, payload: Json, id: string = randomUUID()): string {
  return JSON.stringify({ data: { event_type: eventType, id, occurred_at: new Date().toISOString(), payload, record_type: "event" }, meta: { attempt: 1 } });
}

/**
 * Several Telnyx accounts behind one fetch, told apart by the API key each request carries -- so a
 * request made with one account's key can only ever see that account's records.
 */
export class FakeTelnyxAccounts {
  private readonly accounts = new Map<string, FakeTelnyx>();

  add(apiKey: string): FakeTelnyx {
    const fake = new FakeTelnyx();
    this.accounts.set(apiKey, fake);
    return fake;
  }

  readonly fetch: ProviderFetch = async (input, init) => {
    const authorization = (init.headers as Record<string, string> | undefined)?.authorization ?? "";
    const fake = this.accounts.get(authorization.replace(/^Bearer /, ""));
    if (!fake) return new Response(JSON.stringify({ errors: [{ code: "10009", title: "Authentication failed" }] }), { status: 401 });
    return fake.fetch(input, init);
  };
}
