/**
 * A hermetic OpenAI-compatible provider, for the browser acceptance suite only.
 *
 * WHY THIS EXISTS, AND WHAT IT DELIBERATELY IS NOT
 *
 * The browser suite runs the backend with NODE_ENV=production, and the environment refuses to
 * boot when Structured Output analysis is enabled with the deterministic executor -- precisely
 * so a test double can never answer a customer's extraction. That guard is correct and is NOT
 * relaxed to make this suite run.
 *
 * So the fake is moved to the only place it can honestly live: the external network boundary.
 * The backend runs its REAL production executor (STRUCTURED_OUTPUT_MODEL_EXECUTION=openai) and
 * its real provider adapter, which already takes its endpoint from OPENAI_BASE_URL because the
 * same code drives OpenAI, Azure OpenAI and any compatible gateway. Pointing that at this
 * process replaces the network and nothing else. Everything the suite then observes -- prompt
 * construction, the HTTP request, parsing, independent schema validation, persistence, the Call
 * artifact -- is production code doing production work.
 *
 * This file lives in scripts/ rather than backend/src/ on purpose: it must never be built into
 * a production artifact. It imports nothing from the backend, so its answers are an INDEPENDENT
 * implementation of the wire contract rather than the same code grading its own homework.
 */
import { createServer } from "node:https";
import { readFileSync } from "node:fs";

const PORT = Number(process.env.ACALYS_E2E_PROVIDER_PORT ?? 4400);
const KEY = process.env.ACALYS_E2E_TLS_KEY ?? "/tmp/acalys-e2e.key";
const CERT = process.env.ACALYS_E2E_TLS_CERT ?? "/tmp/acalys-e2e.crt";

/**
 * A schema-satisfying value derived from the conversation.
 *
 * Content-aware enough that a browser test can drive a real conversation and assert a real
 * extracted value: a boolean answers whether the transcript agreed, a string takes the quoted
 * phrase, a number takes the first number. Not a model, and never claims to be one -- the
 * response reports the model id the caller asked for, which is what the run record stores.
 */
function valueForSchema(schema, prompt) {
  const type = typeof schema?.type === "string" ? schema.type : "string";
  switch (type) {
    case "boolean":
      return /\b(yes|yeah|correct|confirmed|booked|agreed)\b/i.test(prompt);
    case "number":
    case "integer": {
      const found = /-?\d+(\.\d+)?/.exec(prompt);
      const value = found ? Number(found[0]) : 0;
      return type === "integer" ? Math.trunc(value) : value;
    }
    case "array": {
      const items = schema.items ?? { type: "string" };
      return [valueForSchema(items, prompt)];
    }
    case "object": {
      const properties = schema.properties ?? {};
      const result = {};
      for (const [key, child] of Object.entries(properties)) {
        // Each property is answered from the sentence that mentions it where there is one, so a
        // multi-property schema does not collapse to the same answer for every field.
        const mention = prompt.split(/[.\n]/).find((line) => line.toLowerCase().includes(key.toLowerCase()));
        result[key] = valueForSchema(child, mention ?? prompt);
      }
      return result;
    }
    default: {
      if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        const hit = schema.enum.find((option) => new RegExp(`\\b${String(option)}\\b`, "i").test(prompt));
        return hit ?? schema.enum[0];
      }
      const quoted = /"([^"]{1,120})"/.exec(prompt);
      return quoted ? quoted[1] : "unstated";
    }
  }
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += chunk;
      // A provider does not read an unbounded body, and neither does this.
      if (raw.length > 2_000_000) reject(new Error("request body too large"));
    });
    request.on("end", () => resolve(raw));
    request.on("error", reject);
  });
}

const server = createServer(
  { key: readFileSync(KEY), cert: readFileSync(CERT) },
  async (request, response) => {
    const send = (status, payload) => {
      const body = JSON.stringify(payload);
      response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      response.end(body);
    };

    if (request.method === "GET" && request.url === "/healthz") return send(200, { ok: true });

    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      return send(404, { error: { message: "not found", type: "invalid_request_error" } });
    }

    // The adapter always sends a bearer token. Refusing a request without one keeps the stub
    // honest about the contract it is standing in for, rather than accepting anything.
    if (!/^Bearer\s+\S+/.test(request.headers.authorization ?? "")) {
      return send(401, { error: { message: "missing api key", type: "invalid_request_error" } });
    }

    let body;
    try {
      body = JSON.parse(await readBody(request));
    } catch {
      return send(400, { error: { message: "invalid json", type: "invalid_request_error" } });
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const prompt = messages.map((message) => String(message.content ?? "")).join("\n");
    const schema = body.response_format?.json_schema?.schema ?? { type: "string" };

    /**
     * Failure directives, so the browser suite can drive the classified provider failures that
     * a real gateway would occasionally produce and that a customer would eventually see.
     */
    const directive = /__acalys_e2e:([a-z_0-9]+)__/.exec(prompt)?.[1];
    if (directive === "rate_limited") return send(429, { error: { message: "slow down", type: "rate_limit_error" } });
    if (directive === "server_error") return send(500, { error: { message: "upstream boom", type: "server_error" } });
    if (directive === "invalid_json") {
      return send(200, completion(body.model, "{not json at all", prompt));
    }
    if (directive === "schema_mismatch") {
      return send(200, completion(body.model, JSON.stringify({ unexpected: "shape" }), prompt));
    }

    return send(200, completion(body.model, JSON.stringify(valueForSchema(schema, prompt)), prompt));
  },
);

function completion(model, content, prompt) {
  return {
    id: `chatcmpl-acalys-e2e-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    // The model the caller asked for, echoed back: the run record reports what the provider
    // said it ran, so inventing a different name here would make the API claim something untrue.
    model: model ?? "acalys-e2e-stub",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: Math.max(1, Math.ceil(prompt.length / 4)),
      completion_tokens: Math.max(1, Math.ceil(content.length / 4)),
      total_tokens: Math.max(2, Math.ceil((prompt.length + content.length) / 4)),
    },
  };
}

server.listen(PORT, "127.0.0.1", () => {
  process.stdout.write(`e2e openai stub listening on https://127.0.0.1:${PORT}\n`);
});
