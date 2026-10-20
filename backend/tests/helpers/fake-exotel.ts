import { createHash } from "node:crypto";

/**
 * One Exotel account's REST API, as Acalys uses it, served from memory through `fetch`.
 *
 * Envelopes follow Exotel's documented v2 shapes: a single object is
 * `{request_id, method, http_code, response: {code, status, error_data, data}}`; a list adds
 * `metadata.next_page_uri` and makes `response` an array of `{code, status, data}`. ExoPhones come
 * from the v2_beta `IncomingPhoneNumbers` list. Requests without the account's basic auth get 401.
 *
 * SMS (SMS phase 4B) follows Exotel's classic v1 API: `POST /v1/Accounts/{sid}/Sms/send.json`
 * form-encoded, answered `{"SMSMessage": {...}}`, refused `{"RestException": {Status, Message, Code}}`;
 * `GET /v1/Accounts/{sid}/SMS/Messages/{SmsSid}.json` for SMS Details, 200 with no `SMSMessage`
 * for an unknown SID ("No matching results"). Every send's exact form is kept for assertions.
 */
export type FakeExotelSms = {
  Sid: string; AccountSid: string; From: string; To: string; Body: string; Status: string;
  DetailedStatusCode: number | null; DetailedStatus: string | null; SmsUnits: number | null; Price: number | null;
};
export type FakeExotelTrunk = { trunk_sid: string; trunk_name: string; status: string; domain_name: string };

export class FakeExotel {
  readonly trunks = new Map<string, FakeExotelTrunk>();
  readonly destinations = new Map<string, Array<{ id: string; destination: string }>>();
  /** ExoPhone -> mapping. */
  readonly mappings = new Map<string, { id: string; trunk_sid: string; mode: string }>();
  /** Trunk SID -> its digest credentials; `password` is kept only so tests can check it. */
  readonly credentials = new Map<string, Array<{ id: string; user_name: string; friendly_name: string; password: string }>>();
  readonly exophones: Array<{ sid: string; phone_number: string; capabilities: { voice: boolean; sms: boolean } }> = [];
  readonly log: string[] = [];
  /** Answer this status to the next request whose "METHOD path" starts with the key. */
  readonly failures = new Map<string, number>();
  /** Perform the next request whose "METHOD path" starts with one of these, then lose its answer (503). */
  readonly loseResponseOf = new Set<string>();
  pageSize = 50;
  /** Sender IDs (DLT Headers) Exotel has approved on the account; any other `From` is refused 400. */
  readonly smsSenderIds = new Set<string>();
  /** Whether the account may send SMS to India (else 403, API code 40003). */
  smsEnabled = true;
  /** Every accepted send's exact form, in order. */
  readonly smsSent: Array<Record<string, string>> = [];
  readonly smsRecords = new Map<string, FakeExotelSms>();
  /** Refuse the next send with this HTTP status and API code. */
  nextSmsRefusal: { status: number; code: number | null } | null = null;
  /** The SID the next accepted send is given, to provoke a collision. */
  nextSmsSid: string | null = null;
  /** Perform the next request whose "METHOD path" starts with one of these, then drop the connection. */
  readonly dropConnectionOf = new Set<string>();
  private next = 1000;

  constructor(readonly accountSid: string, private readonly apiKey: string, private readonly apiToken: string) {}

  addExophone(number: string, voice = true): void {
    this.exophones.push({ sid: `exo${++this.next}`, phone_number: number, capabilities: { voice, sms: false } });
  }

  readonly fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = (init.method ?? "GET").toUpperCase();
    const auth = (init.headers as Record<string, string>).authorization;
    if (auth !== `Basic ${Buffer.from(`${this.apiKey}:${this.apiToken}`).toString("base64")}`) return reply(401, {});
    const contentType = (init.headers as Record<string, string>)["content-type"] ?? "";
    const form = contentType.startsWith("application/x-www-form-urlencoded") ? new URLSearchParams(String(init.body ?? "")) : null;
    const body = !form && init.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    const key = `${method} ${url.pathname}`;
    for (const [prefix, status] of this.failures) {
      if (key.startsWith(prefix)) {
        this.failures.delete(prefix);
        return reply(status, {});
      }
    }
    if (method !== "GET") this.log.push(key);
    const answer = form || url.pathname.startsWith(`/v1/Accounts/${this.accountSid}/SMS/`) ? this.sms(method, url, form) : this.route(method, url, body);
    for (const prefix of this.dropConnectionOf) {
      if (key.startsWith(prefix)) {
        this.dropConnectionOf.delete(prefix);
        throw new TypeError("fetch failed");
      }
    }
    for (const prefix of this.loseResponseOf) {
      if (key.startsWith(prefix)) {
        this.loseResponseOf.delete(prefix);
        return reply(503, {});
      }
    }
    return answer;
  };

  /** Move a sent message on, as Exotel would; returns the record for a StatusCallback. */
  settleSms(sid: string, status: string, detailedStatusCode: number | null, detailedStatus: string | null = null, units = 1): FakeExotelSms {
    const record = this.smsRecords.get(sid);
    if (!record) throw new Error(`No fake Exotel SMS ${sid}`);
    Object.assign(record, { Status: status, DetailedStatusCode: detailedStatusCode, DetailedStatus: detailedStatus, SmsUnits: units });
    return record;
  }

  private sms(method: string, url: URL, form: URLSearchParams | null): Response {
    const v1 = `/v1/Accounts/${this.accountSid}`;
    if (method === "POST" && url.pathname === `${v1}/Sms/send.json` && form) {
      const fields = Object.fromEntries(form.entries());
      // A repeated key is not a single send; Exotel's single-message API takes each once.
      if ([...form.keys()].length !== Object.keys(fields).length) return restException(400, 40207);
      if (this.nextSmsRefusal) {
        const refusal = this.nextSmsRefusal;
        this.nextSmsRefusal = null;
        return restException(refusal.status, refusal.code);
      }
      if (!fields.From) return restException(400, 40210);
      if (!fields.Body) return restException(400, 40200);
      if (!fields.To) return restException(400, 40203);
      if (fields.SmsType && !["transactional", "transactional_opt_in", "promotional"].includes(fields.SmsType)) return restException(400, 40204);
      if (fields.EncodingType && !["plain", "unicode"].includes(fields.EncodingType)) return restException(400, 40209);
      if (!this.smsEnabled) return restException(403, 40003);
      if (!this.smsSenderIds.has(fields.From)) return restException(400, null);
      // Opaque 32-hex SIDs, distinct per account (as a real account's are), unless a test pins one.
      const sid = this.nextSmsSid ?? createHash("md5").update(`${this.accountSid}:${++this.next}`).digest("hex");
      this.nextSmsSid = null;
      const record: FakeExotelSms = {
        Sid: sid, AccountSid: this.accountSid, From: fields.From, To: fields.To, Body: fields.Body, Status: "queued",
        DetailedStatusCode: 21010, DetailedStatus: "PENDING_TO_OPERATOR", SmsUnits: null, Price: null,
      };
      this.smsRecords.set(sid, record);
      this.smsSent.push(fields);
      return reply(200, { SMSMessage: { ...record, DateCreated: "2026-10-21 10:30:00", DateUpdated: "2026-10-21 10:30:00", DateSent: null, Uri: `${v1}/SMS/Messages/${sid}` } });
    }
    const lookup = new RegExp(`^${v1}/SMS/Messages/([^/]+)\\.json$`).exec(url.pathname);
    if (method === "GET" && lookup) {
      const record = this.smsRecords.get(decodeURIComponent(lookup[1]!));
      // Exotel answers an unknown SID 200 "No matching results".
      if (!record) return reply(200, { Message: "No matching results" });
      return reply(200, { SMSMessage: { ...record, DateCreated: "2026-10-21 10:30:00", DateUpdated: "2026-10-21 10:30:05", DateSent: "2026-10-21 10:30:02", Uri: `${v1}/SMS/Messages/${record.Sid}` } });
    }
    return reply(404, {});
  }

  private route(method: string, url: URL, body: Record<string, any>): Response {
    const v2 = `/v2/accounts/${this.accountSid}`;
    const path = url.pathname;
    const q = url.searchParams;

    if (path === `/v2_beta/Accounts/${this.accountSid}/IncomingPhoneNumbers` && method === "GET") {
      const page = Number(q.get("page") ?? "0");
      const size = Number(q.get("page_size") ?? "50");
      return reply(200, { page, page_size: size, incoming_phone_numbers: this.exophones.slice(page * size, (page + 1) * size) });
    }
    if (path === `${v2}/trunks` && method === "GET") {
      const all = [...this.trunks.values()].filter((trunk) => !q.get("trunk_sid") || trunk.trunk_sid === q.get("trunk_sid"));
      const offset = Number(q.get("offset") ?? "0");
      const size = Number(q.get("page_size") ?? String(this.pageSize));
      return list(all.slice(offset, offset + size), offset + size < all.length);
    }
    if (path === `${v2}/trunks` && method === "POST") {
      if (!/^[A-Za-z0-9_]{1,16}$/.test(body.trunk_name) || body.nso_code !== "ANY-ANY"
        || body.domain_name !== `${this.accountSid}.pstn.exotel.com`) return reply(400, {});
      const trunk = { trunk_sid: `trmum${++this.next}`, trunk_name: body.trunk_name, status: "active", domain_name: body.domain_name };
      this.trunks.set(trunk.trunk_sid, trunk);
      return one(trunk);
    }
    if (path === `${v2}/trunks` && method === "DELETE") {
      const sid = q.get("trunk_sid") ?? "";
      if (!this.trunks.delete(sid)) return reply(404, {});
      this.destinations.delete(sid);
      this.credentials.delete(sid);
      for (const [number, mapping] of this.mappings) if (mapping.trunk_sid === sid) this.mappings.delete(number);
      return one({});
    }
    if (path === `${v2}/trunk-maps` && method === "GET") {
      const mapping = this.mappings.get(q.get("exophone") ?? "");
      if (!mapping) return reply(404, {});
      return one({ exophone: q.get("exophone"), trunk_sid: mapping.trunk_sid, phone_number_id: mapping.id, mode: mapping.mode });
    }
    const trunkPath = new RegExp(`^${v2}/trunks/([^/]+)(/.*)?$`).exec(path);
    if (!trunkPath) return reply(404, {});
    const sid = decodeURIComponent(trunkPath[1]!);
    const trunk = this.trunks.get(sid);
    if (!trunk) return reply(404, {});
    const rest = trunkPath[2] ?? "";

    if (rest === "" && method === "PUT") {
      if (body.trunk_name !== undefined) trunk.trunk_name = body.trunk_name;
      return one(trunk);
    }
    if (rest === "/destination-uris") {
      const current = this.destinations.get(sid) ?? [];
      if (method === "GET") return list(current, false);
      if (method === "POST") {
        const added = (body.destinations as Array<{ destination: string }>).map((entry) => {
          if (entry.destination.includes("@")) throw new Error("Exotel refuses @ in a destination");
          return { id: String(++this.next), destination: entry.destination };
        });
        this.destinations.set(sid, [...current, ...added]);
        return one(added[0]!);
      }
      if (method === "DELETE") {
        const id = q.get("id");
        if (!current.some((entry) => entry.id === id)) return reply(404, {});
        this.destinations.set(sid, current.filter((entry) => entry.id !== id));
        return one({});
      }
    }
    if (rest === "/phone-numbers" && method === "POST") {
      if (!this.exophones.some((entry) => entry.phone_number === body.phone_number)) return reply(400, {});
      if (this.mappings.has(body.phone_number)) return reply(409, {});
      const mapping = { id: String(++this.next), trunk_sid: sid, mode: body.mode ?? "pstn" };
      this.mappings.set(body.phone_number, mapping);
      return one({ id: mapping.id, phone_number: body.phone_number, trunk_sid: sid, mode: mapping.mode });
    }
    if (rest === "/phone-numbers" && method === "DELETE") {
      const entry = [...this.mappings].find(([, mapping]) => mapping.trunk_sid === sid && mapping.id === q.get("id"));
      if (!entry) return reply(404, {});
      this.mappings.delete(entry[0]);
      return one({});
    }
    if (rest === "/credentials") {
      const current = this.credentials.get(sid) ?? [];
      if (method === "GET") {
        const offset = Number(q.get("offset") ?? "0");
        const size = Number(q.get("page_size") ?? "50");
        // Exotel never returns a password.
        const page = current.slice(offset, offset + size).map(({ password: _password, ...rest }) => rest);
        return list(page, offset + size < current.length);
      }
      if (method === "POST") {
        if (typeof body.user_name !== "string" || typeof body.password !== "string"
          || (body.friendly_name !== undefined && String(body.friendly_name).length > 32)) return reply(400, {});
        if (current.some((entry) => entry.user_name === body.user_name)) return reply(409, {});
        const entry = { id: String(++this.next), user_name: body.user_name, friendly_name: body.friendly_name ?? "", password: body.password };
        this.credentials.set(sid, [...current, entry]);
        return one({ id: entry.id, user_name: entry.user_name, friendly_name: entry.friendly_name });
      }
      if (method === "DELETE") {
        const id = q.get("id");
        if (!current.some((entry) => entry.id === id)) return reply(404, {});
        this.credentials.set(sid, current.filter((entry) => entry.id !== id));
        return one({});
      }
    }
    const credentialPath = /^\/credentials\/([^/]+)$/.exec(rest);
    if (credentialPath && method === "PUT") {
      const entry = (this.credentials.get(sid) ?? []).find((candidate) => candidate.id === credentialPath[1]);
      if (!entry) return reply(404, {});
      if (typeof body.password === "string") entry.password = body.password;
      return one({ id: entry.id, user_name: entry.user_name });
    }
    const numberPath = /^\/phone-numbers\/([^/]+)$/.exec(rest);
    if (numberPath && method === "PUT") {
      const entry = [...this.mappings].find(([, mapping]) => mapping.trunk_sid === sid && mapping.id === numberPath[1]);
      if (!entry || entry[0] !== body.phone_number) return reply(404, {});
      entry[1].mode = body.mode;
      return one({ id: entry[1].id, phone_number: entry[0], mode: body.mode });
    }
    return reply(404, {});
  }
}

function restException(status: number, code: number | null): Response {
  return reply(status, { RestException: { Status: status, Message: "fixture refusal", ...(code === null ? {} : { Code: code }) } });
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function one(data: unknown): Response {
  return reply(200, {
    request_id: "fixture", method: "X", http_code: 200,
    response: { code: 200, error_data: null, status: "success", data },
  });
}

function list(items: unknown[], more: boolean): Response {
  return reply(200, {
    request_id: "fixture", method: "GET", http_code: 200,
    metadata: { page_size: items.length, first_page_uri: "/first", prev_page_uri: null, next_page_uri: more ? "/next" : null },
    response: items.map((data) => ({ code: 200, status: "success", data })),
  });
}
