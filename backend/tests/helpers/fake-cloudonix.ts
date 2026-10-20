/**
 * One Cloudonix domain's REST API, as Acalys uses it, served from memory through `fetch`.
 *
 * Shapes follow Cloudonix's OpenAPI: bare JSON objects and arrays, numeric ids, 404 for a missing
 * object. Requests without the domain's bearer key get 401. Anything not addressed to
 * `api.cloudonix.io` is handed to `passthrough`, so a suite can install this as the global fetch.
 */
export type FakeCloudonixSession = {
  token: string; domain: string; url: string; direction: string;
  destination: string; callerId: string; endTime: string | null;
};

export class FakeCloudonix {
  readonly applications = new Map<number, { id: number; name: string; type: string; url: string; method: string; active: boolean }>();
  readonly dnids = new Map<number, {
    id: number; dnid: string; source: string; applicationId: number; active: boolean; expression: boolean; prefix: boolean;
  }>();
  readonly sessions = new Map<string, FakeCloudonixSession>();
  readonly log: string[] = [];
  /** Answer this status to the next request whose "METHOD path" starts with the key. */
  readonly failures = new Map<string, number>();
  private next = 100;

  constructor(
    readonly domain: string,
    private readonly apiKey: string,
    private readonly passthrough: typeof fetch = (input, init) => Promise.reject(new Error(`unexpected fetch ${String(input)} ${init?.method}`)),
  ) {}

  readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.host !== "api.cloudonix.io") return this.passthrough(input as never, init);
    const method = (init.method ?? "GET").toUpperCase();
    if ((init.headers as Record<string, string>).authorization !== `Bearer ${this.apiKey}`) return reply(401, {});
    const key = `${method} ${url.pathname}`;
    for (const [prefix, status] of this.failures) {
      if (key.startsWith(prefix)) {
        this.failures.delete(prefix);
        return reply(status, {});
      }
    }
    if (method !== "GET") this.log.push(key);
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    return this.route(method, url.pathname, body);
  };

  private route(method: string, path: string, body: Record<string, any>): Response {
    const base = `/customers/self/domains/${this.domain}`;
    if (path === base && method === "GET") return reply(200, { id: 1, domain: this.domain, active: true });
    if (path === `${base}/applications`) {
      if (method === "GET") return this.applications.size === 0 ? reply(404, {}) : reply(200, [...this.applications.values()]);
      if (method === "POST") {
        if ([...this.applications.values()].some((entry) => entry.name === body.name)) return reply(409, {});
        const app = { id: ++this.next, name: body.name, type: body.type, url: body.url, method: body.method, active: true };
        this.applications.set(app.id, app);
        return reply(200, app);
      }
    }
    const appPath = new RegExp(`^${base}/applications/([0-9]+)$`).exec(path);
    if (appPath) {
      const app = this.applications.get(Number(appPath[1]));
      if (!app) return reply(404, {});
      if (method === "GET") return reply(200, app);
      if (method === "PUT") {
        Object.assign(app, { type: body.type, url: body.url, method: body.method });
        return reply(200, app);
      }
      if (method === "DELETE") {
        this.applications.delete(app.id);
        return reply(200, {});
      }
    }
    if (path === `${base}/dnids`) {
      if (method === "GET") return reply(200, [...this.dnids.values()]);
      if (method === "POST") {
        if (!this.applications.has(body.applicationId)) return reply(400, {});
        const dnid = {
          id: ++this.next, dnid: body.dnid, source: body.source, applicationId: body.applicationId, active: true,
          expression: body.expression === true, prefix: body.prefix === true,
        };
        this.dnids.set(dnid.id, dnid);
        return reply(200, dnid);
      }
    }
    const dnidPath = new RegExp(`^${base}/dnids/([0-9]+)$`).exec(path);
    if (dnidPath) {
      const dnid = this.dnids.get(Number(dnidPath[1]));
      if (!dnid) return reply(404, {});
      if (method === "PUT") {
        Object.assign(dnid, { applicationId: body.applicationId, dnid: body.dnid, source: body.source });
        return reply(200, dnid);
      }
      if (method === "DELETE") {
        this.dnids.delete(dnid.id);
        return reply(200, {});
      }
    }
    const sessionPath = new RegExp(`^${base}/sessions/([^/]+)$`).exec(path);
    if (sessionPath && method === "GET") {
      const session = this.sessions.get(decodeURIComponent(sessionPath[1]!));
      return session ? reply(200, { ...session, id: 7 }) : reply(404, {});
    }
    return reply(404, {});
  }
}

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
