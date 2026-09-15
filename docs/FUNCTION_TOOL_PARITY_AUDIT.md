# Function Tool parity audit

**Status:** accepted by the owner on 15 September 2026, with the decisions below. Where the proposed design further down disagrees with a decision, the decision wins.

## Owner decisions (15 September 2026)

1. **Wire format: an explicit per-Tool transport protocol and codec, with source-neutral names.**
   - Internally every invocation stays a canonical Acalys ToolCall and ToolResult.
   - A Function Tool selects either the **native Acalys tool-call envelope** or an **external-compatible tool-call envelope**, used when interoperability requires it.
   - Acalys never exposes a "Vapi Tool" or "Vapi mode" as a product concept. Imported Vapi Tools simply map to the compatible codec automatically.
   - The same secure HTTP transport, credentials, SSRF controls, idempotency and lifecycle handling serve every codec.
2. **Timeout.**
   - Synchronous Function calls stay hard-capped at **60 s**, because a caller waiting in silence for minutes is unacceptable in a realtime voice product.
   - Up to **300 s** is allowed only for **async** execution, where the call is not blocked waiting for the response.
   - An imported synchronous Tool asking for more than 60 s is neither clamped nor acknowledged. It is behaviour-changing, so the import **blocks** until the Tool is changed to 60 s or less, or explicitly converted to async.
3. **Webhook context: a bounded, allowlisted, least-privilege contract.**
   - **Always permitted:** non-sensitive execution identity.
     - Call ID, type and status.
     - The frozen Assistant identity and version.
     - The Tool call's ID, name, schema and version.
     - Safe runtime metadata.
   - **Per-Tool opt-in, only where organization privacy and HIPAA policy also allow it:**
     - customer PII;
     - phone number;
     - transcript and history;
     - other conversational data.
   - **`fullMessageHistoryEnabled` alone never authorizes external disclosure.**
   - **Never sent:** protected variables, credentials, headers, secrets, raw provider tokens and internal artifacts.
   - **Hard byte and count limits** apply to every context section.
4. **Order:** P1 → P5, then import I3.

## Why this audit exists

**Owner direction (15 September 2026).** Vapi's Function-tool webhook contract is a missing capability of the canonical Acalys Function Tool. It is not an import workaround.
- **Deterministic mapping.** Every materially useful Vapi Function field and behaviour must map deterministically onto the Acalys Function Tool.
- **Close the gap with a codec.** Whatever protocol or codec abstraction closes the gap is added, while the existing architecture stays: secure pinned transport, immutable versions, credentials and runtime execution.
- **Import follows parity.** Once parity is complete, the M2-import I3 step becomes a plain field-to-field mapping.

**Sources.** Every claim below was checked, not recalled:
- the Vapi OpenAPI spec (`https://api.vapi.ai/api-json`, SHA-256 `cdbbb874…`, the same spec the import inventory pins);
- Vapi's docs `tools/custom-tools`, `tools/api-request-vs-function` and `server-url/events`;
- the Acalys code as of `main` at `10c782c`.

## The two Vapi tool types, as Vapi itself separates them

| | API Request tool | Function tool |
| --- | --- | --- |
| Receives the call | The destination API, as a direct HTTP request | A server implementing the `tool-calls` webhook protocol, or a client-side event when there is no server |
| Method | `GET`/`POST`/`PUT`/`PATCH`/`DELETE` | Always `POST` |
| Input schema | Top-level `body` | `function.parameters` |
| Static values | `parameters`, merged into the body; they override the model | `parameters`, merged into the function arguments; they override the model |
| Success | 2xx with valid JSON; the JSON is the result | HTTP 200 with `results[]`, where each item has `toolCallId`, `name` and a string `result` |
| Tool failure | Non-2xx or invalid JSON | HTTP 200 with the matching `results[].error` string |
| Execution | Synchronous | Synchronous by default; `async: true` does not wait |

The Acalys `apiRequest` Tool already matches the API Request column, and M2-import I3 maps it directly. This audit is about the Function column.

## The Vapi Function contract

**Request.** An HTTPS `POST` to the first available server URL, taken in this order: the tool's `server.url`, then the assistant's, then the phone number's, then the organization's. The body is:

```json
{ "message": {
    "type": "tool-calls",
    "timestamp": 1678901234567,
    "toolCallList": [{ "id": "…", "type": "function", "function": { "name": "…", "arguments": "…" } }],
    "toolWithToolCallList": [{ "type": "function", "function": { … }, "server": { … }, "messages": [ … ], "toolCall": { … } }],
    "call": { … }, "assistant": { … }, "assistantVersion": "v3", "customer": { … }, "phoneNumber": { … },
    "artifact": { "messages": [ … ] }, "chat": { … }
} }
```

**Response.**

```json
{ "results": [{ "toolCallId": "…", "name": "…", "result": "…", "error": "…", "message": { "type": "request-complete" | "request-failed", "content": "…" }, "metadata": { … } }],
  "error": "…" }
```

**Per-result behaviour** (from the spec's own descriptions):
- **`result`** is added to conversation history. What is spoken is the first that exists of:
  - the result's `message` of type `request-complete`;
  - the tool's configured `request-complete` message;
  - a model response.
- **`error`** is handled the same way, with `request-failed` in place of `request-complete`.
- **`metadata`** is sent to the client.

**Server settings:**
- **`timeoutSeconds`:** 1–300, default 20.
- **`headers`:** a header that names `Authorization` overrides the credential, which the spec itself calls an anti-pattern.
- **`credentialId`:** the credential used to authenticate the request.
- **`backoffPlan`:** `fixed` or `exponential`, `maxRetries` 0–10 (default 0), `baseDelaySeconds` 0–10, `excludedStatusCodes`. Any non-2xx response is retried unless its status is excluded.
- **`staticIpAddressesEnabled`:** send from fixed IP addresses.
- **`encryptedPaths`:** fields in the request body to encrypt.

**Tool settings:**
- **`function`:** `name`, `description`, `strict`, and `parameters` as a full JSON Schema object.
- **`async`:** the assistant continues without waiting.
- **`parameters`:** static values; strings support Liquid templates.
- **`variableExtractionPlan`:** a JSON-Schema `schema`, plus Liquid `aliases` that compose variables from other variables.
- **`messages`:** the lifecycle messages.
- **`rejectionPlan`:** conversation-state conditions that reject the call.

**Beyond the webhook** (the `api-request-vs-function` doc):
- a Function tool without a server URL emits a client-side `tool-calls` event through the Web SDK;
- the webhook carries `call.monitor.controlUrl`, which lets the server drive live call control.

## The canonical Acalys Function Tool today (verified)

**Configuration.**
- `apiType: "function"`, with `fn.serverUrl`, labelled "Server Settings" in the editor.
- `fn.httpMethod`, `fn.timeoutSec` (1–300), `credential` (bearer, OAuth2 client-credentials or HMAC).
- `fn.headers`, encrypted at rest and frozen per version by hash.
- `fn.staticIps`, `fn.encryptedPaths`, `fn.staticBodyFields` (templated).
- `fn.responseVariables` and `fn.aliases`, both path-based.
- `parameters`, a flat property list: `strict` locks it and requires every property.
- `async` and `messages`.
- Immutable, hash-verified versions.

**Runtime** (`executeHttpTool`, `PinnedHttpToolClient`):
- **Request.** The model's arguments are validated against the published schema. Static fields are applied after the model's values. Configured paths are encrypted.
- **Transport.** The arguments are sent directly: a JSON body for `POST`/`PUT`/`PATCH`, a query string otherwise. The request goes over a DNS-pinned HTTPS connection with no redirects. It carries an idempotency key per call and applies the configured authentication.
- **Limits.** Request 256 KiB, response 64 KiB, and a hard wall-clock ceiling of 60 s.
- **Result.** The model receives `HTTP <status>` followed by the body, and any non-2xx status is an error. Response variables are read from the response JSON.
- **Speech.** Lifecycle messages are spoken through the trusted lane (M3B slice 4): start, delayed, then complete or failed, with `aiGenerated` treated as a hint.
- **`async`** is stored, and only suppresses the start and failed lines.

## Parity table

Status meanings:
- **✓** matches;
- **◐** partial;
- **✗** missing;
- **—** belongs to another round, recorded there.

| # | Vapi Function field or behaviour | Acalys today | Status | Proposed Acalys design |
| --- | --- | --- | --- | --- |
| F1 | `tool-calls` webhook request envelope | Arguments sent directly | ✗ | A **Tool call protocol** on the Function Tool (below) |
| F2 | `results[]` response with `result`/`error` per `toolCallId` | Status plus raw body | ✗ | The same protocol's response codec |
| F3 | Always `POST` | `fn.httpMethod` defaults to `GET`, so a Function Tool sends a query string | ✗ (existing defect) | The webhook protocol always sends `POST` |
| F4 | Destination order: tool → assistant → phone number → organization | Tool URL only | ◐ | Tool `fn.serverUrl` → Assistant Runtime Server URL → phone number server URL. No organization runtime server exists, so the last step is recorded, not invented. |
| F5 | `result` added to history; spoken override chain | Output is `HTTP <status>\n<body>` | ◐ | The decoded `result`/`error` becomes the Tool result; the result's `message` becomes a per-call complete/failed line in the trusted lane, ahead of the configured line |
| F6 | `metadata` sent to the client | None | — | Web client round: carried on the runtime tool-result message |
| F7 | `async: true` does not wait | Ignored | ✗ | Dispatch in the background, return an immediate "started" result to the model, and log the eventual outcome |
| F8 | `timeoutSeconds` 1–300 (default 20) | Schema allows 1–300; runtime caps at 60 s | ◐ | **Owner decision:** raise the ceiling, or keep 60 s (a caller waits in silence) and steer long work to async |
| F9 | `backoffPlan` retries | None | ✗ | `fn.retryPolicy`, reusing the Runtime Server retry policy shape; the per-call idempotency key makes retries safe; bounded by the turn |
| F10 | `server.credentialId` (bearer, OAuth2, HMAC, custom) | Bearer, OAuth2, HMAC | ✓ (custom → M6) | Unchanged |
| F11 | `server.headers` | Encrypted, version-frozen headers | ✓ | Unchanged; a header that shadows the credential stays refused (Acalys already refuses Vapi's own anti-pattern) |
| F12 | `staticIpAddressesEnabled` | `fn.staticIps` | ✓ | Unchanged |
| F13 | `encryptedPaths` | `fn.encryptedPaths` with credential encryption | ✓ | Under the webhook protocol, paths address the function arguments |
| F14 | `function.name`, `description` | Tool name, description | ✓ | Unchanged |
| F15 | `function.strict` | `strict` plus a locked schema | ✓ | Unchanged |
| F16 | `function.parameters` as full JSON Schema (nested objects, arrays, formats) | Flat property list | ◐ | **Nested parameter schemas**: object properties and array items, validated at the runtime boundary. Benefits API Request Tools too. |
| F17 | Static `parameters`, merged into the arguments with precedence over the model | `fn.staticBodyFields`, applied last | ✓ | Under the webhook protocol, merged into the function arguments |
| F18 | `variableExtractionPlan.schema` | `fn.responseVariables`, by path | ◐ | Same model; under the webhook protocol, extraction reads the decoded `result` JSON |
| F19 | `variableExtractionPlan.aliases` as Liquid expressions | `fn.aliases`, path to name | ◐ | Add an alias **expression** (Liquid over the extracted variables) beside the path form |
| F20 | `messages`, the lifecycle lines | Spoken since M3B slice 4 | ◐ | Per-language variants (`contents[].language`) are missing; lands with M4 multilingual |
| F21 | `rejectionPlan` | Handoff Tools have one; reusable Tools do not | ✗ | Reuse the handoff rejection plan and condition engine on reusable Tools |
| F22 | Call context in the envelope (`call`, `assistant`, `customer`, `phoneNumber`, `artifact`, variables) | None | ✗ | A bounded, privacy-respecting context section (below); **owner decision** on its contents |
| F23 | Several tools through one webhook, dispatched by name | One Tool, one URL | ✓ | Several Tools may share a server URL; the envelope carries name and id |
| F24 | Client-side function tools (no server, Web SDK event) | None | — | Web client round |
| F25 | Live call control through `call.monitor.controlUrl` | None | — | Telephony control round |

## Proposed design: a Tool call protocol on the Function Tool

**One new field, `fn.protocol`, with source-neutral values (owner decision 1):**
- `"direct"`: today's behaviour, and the default for existing Tools, which stay byte-for-byte unchanged.
- `"tool-call-envelope"`: the native Acalys tool-call envelope.
- `"compatible-tool-call-envelope"`: the external-compatible envelope. Imported Tools get this value automatically.

This is not a second Tool type. It is one declared choice inside the existing Function Tool, frozen into its immutable versions like every other field. Every protocol travels the same pinned transport with the same credentials, SSRF controls, idempotency and lifecycle speech.

**Context opt-ins, `fn.sharedContext` (owner decision 3).** Each flag defaults to `false`:
- `customer`;
- `phoneNumber`;
- `conversation`;
- `variables` (never protected variables).

At call time each flag is effective only if the organization's privacy and HIPAA policy also allows it. `fullMessageHistoryEnabled` alone authorizes nothing, and every section has a hard byte and count limit.

**Timeout (owner decision 2).** `fn.timeoutSec` is capped at 60 for a synchronous Tool; up to 300 is valid only with `async`. The runtime enforces the same split.

**A codec seam inside `executeHttpTool`.** A `ToolCallCodec` interface has two methods:
- `encode(invocation, context) → { method, body }`;
- `decode(status, body, toolCallId) → { result | error, spokenLine?, metadata? }`.

It sits between argument preparation and transport. Everything around it stays exactly as it is: schema validation, static fields, path encryption, pinned transport, credentials, idempotency, size limits, response variables and the trusted-lane lifecycle speech.
- **`DirectCodec`** is today's code moved behind the interface, so its behaviour is unchanged.
- **`ToolCallsCodec`** is the Acalys canonical webhook protocol: the catalogue's `runtime.tool.calls.requested` message, which already declares a request-response contract.
- **Vapi-compatible serializer.** The catalogue already records `wireCompatType: "tool-calls"` "for a future compatibility serializer". The Vapi wire shape above is that serializer, so a Vapi server keeps working unchanged.
- **Owner decision:** whether the wire format is a per-Tool choice, or whether Acalys ships only the compatible shape.

**Envelope context (F22).** Bounded and privacy-respecting, never secret:
- **Always included:** the call id, type and status; the Assistant id, name and version; the tool call list and the tool definition.
- **Conditionally included:**
  - the customer number or name, only outside HIPAA and privacy mode;
  - conversation messages, only when the Assistant keeps full message history and privacy mode is off;
  - the call's variables, excluding protected ones.

**Response decoding:**
- **Success** is HTTP 2xx with valid JSON carrying `results[]`. The entry matching this call's `toolCallId` is used.
- **Result versus error.** A `result` string is the Tool result. An `error` string makes it a failed result.
- **Missing or invalid response.** A missing entry, a non-JSON body or a non-2xx status is a transport failure.
- **Spoken override.** A `message` in the entry becomes this call's complete or failed line. It is server-owned and deterministic, so it is allowed in the trusted lane.
- **Metadata** is kept for the web client round.

## P1b: destination precedence (owner decisions, 15 September 2026)

The canonical precedence for a Function Tool that sends a tool-call envelope:

```
Tool Server
    ↓
Assistant Runtime Server
    ↓
Call Phone Number Server
    ↓
Refusal
```

- **Explicit subscription for inherited destinations.** The Assistant Runtime Server or the phone number server receives a Tool's calls only if it subscribes to `runtime.tool.calls.requested`, which is off by default. Phone number servers gain a `messages` subscription for this, validated against the same runtime message catalog.
- **Admission-time routing freeze.** Each admitted Tool entry records `route: { destination, urlHash }`: the destination kind and a SHA-256 of its URL. The URL itself is never recorded, and neither is anything secret. Migration 0091 extends the closed tool-entry allowlist to this exact shape, and refuses a phone number route on a Call with no phone number.
- **Destination-scoped authentication.** An inherited destination authenticates with its own credential, encrypted header values and (for the Assistant Runtime Server) signing secret. A Tool's own credential, headers and encrypted paths never travel to a server they were not configured for; a Tool with encrypted paths is refused for an inherited route.
- **Revalidation before delivery.** The worker resolves the destination immediately before execution, as it already does for Tool credentials, and never reads the database mid-call:
  - the destination's current URL must still hash to the frozen `urlHash`, and its subscription must still be in place;
  - its credential must still be usable and its header values must decrypt;
  - otherwise the Tool is unresolvable and the Call does not start with a silently smaller Tool set.

  SSRF validation and DNS pinning still apply to every request.
- **Refusal.** Publishing an envelope Tool with no Server URL is allowed, because its destination depends on the Assistant and the number it runs with. A Call where no destination resolves refuses the Tool at admission with `no_tool_call_destination`.
- **Stricter than the pre-delivery Runtime Server note.** The Runtime Server design resolved secrets from current storage even for a Call pinned to an older version, before anything delivered to it. Delivery now also requires the current URL to match the routed one, so current secrets are only ever sent to the URL they are configured for.
- **Dashboard.** The Assistant's Server URL section and the phone number's Server URL section each gain a "Receive tool calls" toggle, saved as the `runtime.tool.calls.requested` subscription. The existing Assistant "Server Messages" picker still keeps local state only and lists external wire names; binding it to the runtime message catalog is recorded as separate work, not done here.

## P2: durable async execution (owner decisions, 15 September 2026)

**The semantic.** Once Acalys tells the model an async action was accepted, ending the Call cannot revoke that acceptance. Aborting a client socket cannot undo a side effect that already reached the destination, so "cancel on Call end" would give neither real cancellation nor deterministic behaviour.

```
LIVE CALL                                  BACKGROUND EXECUTOR
validate arguments and static fields       claim (SKIP LOCKED, hashed lease)
persist tool_executions (accepted)         resolve destination and security again
ACK the model                              dispatch once, within the remaining budget
conversation continues                     persist terminal outcome, purge the request
                                           append the outcome to the Call log
CALL ENDS: media, model, STT and TTS stop. Accepted executions continue.
```

**Owner decisions:**
- **The model gets an immediate acknowledgement.** The result is recorded in the Call log (state, duration, size) and never enters the conversation.
- **No response contract on an async Tool.** Response variables and aliases are refused at publish. An already-published async version that has them is refused at admission (`async_tool_response_contract`).
- **Detached and durable.** No conversation injection, no call-owned connection, no call-owned worker. The execution record is writable independently of the realtime session.
- **Every async version is honoured.** The previous synchronous behaviour was the defect.

**Details (chosen to the security and simplicity bar, not owner decisions):**
- **`tool_executions` is the durable intent.** One row per model tool call (`unique (call_id, tool_call_id)`).
  - It moves `accepted → dispatching → succeeded | failed | timed_out`.
  - The deadline is the acceptance time plus the Tool's timeout, never more than 300 seconds, enforced by the database.
- **The request is encrypted at rest and purged at the end.** The stored request (arguments after static fields, plus only the context sections the Tool's opt-ins and organization policy allowed at acceptance) is AES-GCM encrypted under an AAD binding the organization, Call and execution. It is deleted when the execution reaches a terminal state, and the database refuses a terminal row that still holds it. It is registered for key rotation.
- **Destination and secrets resolve at dispatch.** The executor re-resolves the Tool through the same resolver the worker uses, so the P1b route, subscription and URL-hash revalidation and destination-scoped authentication all apply. Encrypted request paths are applied at dispatch with the credential resolved then.
- **One attempt in P2.** Retry policy is P3. An executor that dies before dispatch has begun releases the execution for another worker. One that dies after dispatch began is recorded `failed` (`executor_lost`), never sent again, because the destination may already have acted.
- **Call log.** The session records `tool.execution.accepted`. The executor appends `tool.execution.completed`, `tool.execution.failed` or `tool.execution.timed_out` under a reserved executor attempt, and only when logging was enabled for the member active at acceptance. `aborted` is added only when a platform or admin cancellation surface exists.
- **Runs in a separate worker process** (`tool-execution-worker`), safe to run several of, with the same health and shutdown model as the Structured Output worker.

## P3: retry policy (owner decisions, 15 September 2026)

**Owner decisions:**
- **One retry vocabulary.** A Function Tool uses `fn.retryPolicy`, the shape the Assistant Runtime Server already uses: `strategy` fixed or exponential, `maxRetries` 0–10, `baseDelaySeconds`, `maxDelaySeconds` (so exponential backoff has a ceiling), `nonRetryableStatusCodes`. The importer maps a reference `backoffPlan` onto it field by field.
- **A synchronous Tool's retries share its timeout.** Every attempt and every backoff delay fit inside the Tool's own timeout, at most 60 seconds. A retry that could not finish in the time left is not started, so the caller never waits longer because retries exist.
- **Only failures that provably did not act are retried.**
  - Retried: a request that never reached the server (DNS or connection failure before the request was sent), and a 429 or 5xx response whose status is not in `nonRetryableStatusCodes`.
  - Never retried: a timeout or a dropped connection after the request was sent, because the server may already have acted; and any 4xx other than 429.
- **Async executions retry by the same policy, never re-sending the unknown.** The executor applies the policy within the 300-second budget; the attempt count is widened by migration. An execution whose outcome is unknown (timed out after sending, or `executor_lost`) stays failed and is never re-sent automatically.

**Details (to the security and simplicity bar, not owner decisions):**
- **`fn.retryPolicy` is optional with no default**, like the P1a fields, so every existing Tool version's snapshot hash is unchanged; absent means no retries.
- **The transport reports whether a request was sent.** The pinned client marks a failure as not-sent only when it happened before the request was written (DNS, connect, TLS). Every later failure is unknown delivery. Retry eligibility is decided from that fact, never inferred from an error message.
- **Every attempt carries the same idempotency key**, so a destination that honours it sees one logical request.

## P4: nested parameter schemas and alias expressions (owner decisions, 15 September 2026)

**Owner decisions:**
- **Builder plus JSON import and export.** Nested builder rows are the stored model: an `object` property has child properties, and an `array` property has one item definition, to a fixed depth. The editor can import a pasted JSON Schema onto those rows and shows a read-only export. No free-form schema text is stored.
- **The runtime enforces structure plus a bounded pattern.** Before any request is sent, the model's arguments are checked at every level for `type` (including `integer`), `required`, `enum`, nested `properties`, array `items` and `additionalProperties`. `pattern` is enforced only by a length-bounded check that cannot backtrack catastrophically. `format` is advertised to the model as guidance and never enforced.
- **An alias expression is a strict string.** Liquid renders over the variables extracted from this response only, never call variables. A missing variable fails the extraction instead of producing an empty string. The result is a string, capped in length.

**Details (to the security and simplicity bar, not owner decisions):**
- **The new fields are optional with no default**, as in P1a and P3: child `properties`, array `items`, `pattern`, `format` and an alias `expression`. Every existing version's snapshot hash is unchanged, and a flat schema publishes exactly as before.
- **Bounded by construction.** A fixed nesting depth and a total property count, both checked at publish and again at resolution, where an over-deep or unsafe schema is refused.
- **Import is not a second model.** A pasted JSON Schema is converted onto builder rows. A keyword the builder cannot represent is reported, not silently dropped, following the import policy already decided.
- **A defect fixed here:** the editor offers `integer` as a parameter type, but the backend parameter schema refuses it, so saving such a Tool fails. `integer` becomes a stored type, and the runtime already validates it.

## P5: rejection plans on reusable Tools (owner decisions, 15 September 2026)

Vapi's rejection plan works like this:
- It is evaluated from conversation state.
- Top-level conditions combine with AND.
- Groups nest AND or OR.
- A regex condition targets a message by role and by an integer position.
- A Liquid condition sees `messages`, `now` and the variables.
- It applies to any Tool call.

**Owner decisions:**
- **On reject, the model is told and an optional line plays.** A rejection is a decision, not a failure.
  - Nothing happens: no HTTP request, no async persistence, no call mutation.
  - The model gets the stable result `{code: "tool_call_rejected", message: "The tool call was rejected by its configured rejection policy."}`, which never names the condition that matched.
  - An authored line plays in the trusted lane.
  - No `request-failed` line plays, and the Call log records the rejection separately from failures.
- **Reuse the Acalys rejection plan, and promote its conditions to one shared primitive.** It is `mode` never/on-condition, `conditions`, `operator` and `message`. The same condition vocabulary serves handoff rejection, Tool rejection and conditional lifecycle messages. For parity:
  - a regex `position` also takes an integer (0 is the first message of that role, -1 the most recent; an index past the transcript is unmet);
  - a Liquid condition sees `messages` and `now`.
  - Stored handoff JSON stays valid unchanged.
- **Every reusable Tool** (Function, API Request, Voicemail).
  - The order is: parse, validate the schema, apply static fields, evaluate the rejection, then the first irreversible effect.
  - An async Tool is refused before durable acceptance.
  - A voicemail Tool is refused before any audio and before the call ends.
  - End Call, Transfer, DTMF and integrations adopt the same hook as each domain lands.
- **A condition tree builder** in the editor, reusable across Acalys, with JSON import and export of the same tree.

**Details (to the security and simplicity bar, not owner decisions):**
- **One decision point.** The session asks the Tool set before lifecycle speech, so a refused call never says "let me check that", and it does not execute.
  - Arguments that fail the schema, or a static field that cannot resolve, are not rejections; they stay the model's or the configuration's error.
- **Bounded.**
  - Existing bounds stay: depth 4, 20 conditions per group, 200 messages tested at up to 8,000 characters each, and patterns at most 1,000 characters.
  - At Tool publish, a pattern with backreferences, lookbehind or nested repetition is refused, and so is Liquid that does not parse.
  - A plan on a Tool type whose runtime does not enforce it is refused at publish, so it is never a control the customer believes is on.
- **Template scope.** The runtime's `messages` and `now` take precedence over a call variable of the same name.
- **Optional with no default.** `rejectionPlan` sits on the Tool document, so every existing version keeps its snapshot hash. A PATCH replaces the plan whole, and `null` removes it.
- **A defect fixed here:** the published OpenAPI `RejectionPlan` described a single `condition` string, while the server has always stored a condition tree. It now documents the tree through a shared `RuntimeCondition` component.

## Proposed slices

| Slice | Scope |
| --- | --- |
| P1 | Codec seam (behaviour-preserving) + `fn.protocol` + the `tool-calls` codec with Vapi-compatible wire + `POST` + destination order + result/error/spoken-line decoding + extraction from `result` + the editor protocol choice (F1–F5, F13, F17, F18, F22–F23) |
| P2 | Async execution (F7) |
| P3 | Retry policy (F9), and the timeout ceiling decision (F8) |
| P4 | Nested parameter schemas and alias expressions (F16, F19) |
| P5 | Rejection plan on reusable Tools (F21) |
| Import I3 | Pure mapping onto the above, together with the already-direct `apiRequest`, `endCall` and `voicemail` Tools |

Recorded in other rounds: F6 and F24 (web client), F20 (M4 multilingual), F25 (telephony control), custom credentials in F10 (M6).
