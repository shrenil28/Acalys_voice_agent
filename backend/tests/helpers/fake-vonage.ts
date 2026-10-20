import { randomUUID } from "node:crypto";

/**
 * A Vonage account's Applications API (`api.nexmo.com`) and Numbers API (`rest.nexmo.com`), as
 * Acalys uses them, served from memory through `fetch`.
 *
 * Shapes follow Vonage's documentation: a paged `_embedded.applications` list (absent when there
 * are none), a create that returns the one-time private key, and a Numbers API that answers 200
 * with an `error-code` in the body and omits `numbers` when the account holds none. Requests
 * without the account's basic auth get 401. Anything for another host is handed to `passthrough`.
 */
export type FakeVonageApplication = {
  id: string;
  name: string;
  capabilities: { voice?: Record<string, any> };
};

export type FakeVonageNumber = {
  country: string; msisdn: string; features: string[];
  app_id?: string; voiceCallbackType?: string; voiceCallbackValue?: string;
};

export class FakeVonage {
  readonly applications = new Map<string, FakeVonageApplication>();
  readonly numbers = new Map<string, FakeVonageNumber>();
  readonly log: string[] = [];
  /** Answer this status to the next request whose "METHOD path" starts with the key. */
  readonly failures = new Map<string, number>();
  /** The last form body posted to `/number/update`. */
  lastNumberUpdate: Record<string, string> | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly apiSecret: string,
    private readonly passthrough: typeof fetch = (input, init) => Promise.reject(new Error(`unexpected fetch ${String(input)} ${init?.method}`)),
  ) {}

  addNumber(msisdn: string, country = "IN", features = ["VOICE", "SMS"]): void {
    this.numbers.set(msisdn, { country, msisdn, features });
  }

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.host !== "api.nexmo.com" && url.host !== "rest.nexmo.com") return this.passthrough(input as never, init);
    const method = (init.method ?? "GET").toUpperCase();
    const expected = `Basic ${Buffer.from(`${this.apiKey}:${this.apiSecret}`).toString("base64")}`;
    if ((init.headers as Record<string, string>).authorization !== expected) return reply(401, {});
    const key = `${method} ${url.pathname}`;
    for (const [prefix, status] of this.failures) {
      if (key.startsWith(prefix)) {
        this.failures.delete(prefix);
        return reply(status, {});
      }
    }
    if (method !== "GET") this.log.push(key);
    return url.host === "rest.nexmo.com" ? this.numbersApi(method, url, init) : this.applicationsApi(method, url, init);
  };

  private applicationsApi(method: string, url: URL, init: RequestInit): Response {
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    if (url.pathname === "/v2/applications") {
      if (method === "GET") {
        const size = Number(url.searchParams.get("page_size") ?? "10");
        const page = Number(url.searchParams.get("page") ?? "1");
        const all = [...this.applications.values()];
        const slice = all.slice((page - 1) * size, page * size);
        return reply(200, {
          page_size: size, page, total_items: all.length, total_pages: Math.max(1, Math.ceil(all.length / size)),
          ...(all.length === 0 ? {} : { _embedded: { applications: slice } }),
        });
      }
      if (method === "POST") {
        const app: FakeVonageApplication = { id: randomUUID(), name: body.name, capabilities: body.capabilities ?? {} };
        this.applications.set(app.id, app);
        return reply(201, { ...app, keys: { public_key: "-----PUBLIC-----", private_key: "-----PRIVATE-KEY-NEVER-STORED-----" } });
      }
    }
    const appPath = /^\/v2\/applications\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (appPath) {
      const app = this.applications.get(appPath[1]!);
      if (!app) return reply(404, {});
      if (method === "GET") return reply(200, app);
      if (method === "PUT") {
        app.name = body.name;
        app.capabilities = body.capabilities ?? {};
        return reply(200, app);
      }
      if (method === "DELETE") {
        this.applications.delete(app.id);
        return new Response(null, { status: 204 });
      }
    }
    return reply(404, {});
  }

  private numbersApi(method: string, url: URL, init: RequestInit): Response {
    if (url.pathname === "/account/numbers" && method === "GET") {
      const pattern = url.searchParams.get("pattern") ?? "";
      const matches = [...this.numbers.values()].filter((entry) => entry.msisdn.includes(pattern));
      return matches.length === 0 ? reply(200, { count: 0 }) : reply(200, { count: matches.length, numbers: matches });
    }
    if (url.pathname === "/number/update" && method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(String(init.body)));
      this.lastNumberUpdate = form;
      const entry = this.numbers.get(form.msisdn ?? "");
      if (!entry || entry.country !== form.country) return reply(200, { "error-code": "420", "error-code-label": "not found" });
      if (form.app_id === "") {
        delete entry.app_id;
        delete entry.voiceCallbackType;
        delete entry.voiceCallbackValue;
      } else {
        entry.app_id = form.app_id;
        entry.voiceCallbackType = form.voiceCallbackType;
        entry.voiceCallbackValue = form.voiceCallbackValue;
      }
      return reply(200, { "error-code": "200", "error-code-label": "success" });
    }
    return reply(404, {});
  }
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
