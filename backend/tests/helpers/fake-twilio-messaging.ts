import { randomBytes } from "node:crypto";

/**
 * A Twilio account's Messages API (`POST /2010-04-01/Accounts/{sid}/Messages.json`), served from
 * memory through `fetch`, so the REAL `TwilioMessagingAdapter` runs and no text is ever sent.
 *
 * Follows Twilio's documented behaviour: Basic auth with the account SID and auth token (401
 * otherwise), `To`/`From`/`Body` required, a 201 answer with an `SM…` SID and status `queued`, and
 * a 400 with numeric `code` 21610 for a recipient who has unsubscribed from the sender. `next`
 * scripts the answer to the next send: a status and body, or a thrown network error.
 */
export type FakeTwilioSend = { to: string; from: string; body: string; statusCallback: string; sid: string | null };

export class FakeTwilioMessaging {
  readonly sends: FakeTwilioSend[] = [];
  readonly unsubscribed = new Set<string>();
  next: { status: number; body: unknown } | "network_error" | null = null;

  constructor(private readonly accountSid: string, private readonly authToken: string) {}

  readonly fetch = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = init.headers as Record<string, string>;
    const expected = `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`, "utf8").toString("base64")}`;
    if (url.origin !== "https://api.twilio.com" || init.method !== "POST"
      || url.pathname !== `/2010-04-01/Accounts/${this.accountSid}/Messages.json`) {
      return json(404, { code: 20404, message: "The requested resource was not found" });
    }
    if (headers.authorization !== expected) return json(401, { code: 20003, message: "Authenticate" });
    const form = new URLSearchParams(String(init.body));
    const send: FakeTwilioSend = {
      to: form.get("To") ?? "", from: form.get("From") ?? "", body: form.get("Body") ?? "",
      statusCallback: form.get("StatusCallback") ?? "", sid: null,
    };
    this.sends.push(send);
    const scripted = this.next;
    this.next = null;
    if (scripted === "network_error") throw new TypeError("fetch failed");
    if (scripted) return json(scripted.status, scripted.body);
    if (!send.to || !send.from || !send.body) return json(400, { code: 21604, message: "A 'To' phone number is required." });
    if (this.unsubscribed.has(send.to)) {
      return json(400, { code: 21610, message: `Attempt to send to unsubscribed recipient ${send.to}` });
    }
    send.sid = `SM${randomBytes(16).toString("hex")}`;
    return json(201, { sid: send.sid, status: "queued", to: send.to, from: send.from, body: send.body });
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
