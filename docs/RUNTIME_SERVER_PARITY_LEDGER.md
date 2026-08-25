# Assistant Runtime Server — external parity ledger

Scope: the Assistant-level Runtime Server configuration and the runtime message catalogue.

The rule this ledger records against:

> Vapi's complete useful feature surface is the minimum **capability** floor. Acalys must
> have everything materially useful Vapi has, implemented through Acalys' own architecture,
> domain model, security model and UX — improved wherever it can be made stronger.

Capability parity is mandatory. Schema parity is not, and is explicitly rejected where
copying would make Acalys worse.

**Nothing in this slice delivers runtime messages.** The voice runtime does not exist yet.
This is configuration truth the runtime will later consume. No part of Acalys fabricates
runtime messages from control-plane activity.

---

## 1. Server configuration fields

Reference: `assistant.server` on docs.vapi.ai (verified 2026-08-25).

| Capability | Vapi | Acalys | Status |
|---|---|---|---|
| Destination URL | `server.url` | `runtimeServer.url` | **Parity, hardened** |
| Request timeout | `server.timeoutSeconds`, double, default 20 | `runtimeServer.timeoutSeconds`, integer 1–300, default 20 | **Parity, tightened** |
| Credential auth | `server.credentialId` | `runtimeServer.credentialId` → own column + composite FK | **Parity, hardened** |
| Custom headers | `server.headers`, map | `runtimeServer.headers`, ordered list, values encrypted | **Parity, hardened** |
| Retry / backoff | `server.backoffPlan` | `runtimeServer.retryPolicy` | **Parity, extended** |
| Static egress IPs | `server.staticIpAddressesEnabled` | `runtimeServer.networkPolicy.staticEgressEnabled` | **Modelled, blocked** |
| Encrypted body paths | `server.encryptedPaths` | `runtimeServer.encryptionPolicy.encryptedPaths` | **Modelled, blocked** |
| Shared signing secret | `server.secret` | existing `serverUrlSecret` | **Pre-existing, retained** |
| Message subscription | `serverMessages`, `string[]` | `runtimeServer.messages`, typed catalogue | **Parity, restructured** |

### Deliberate differences, and why

**Destination validation.** Vapi documents no host restriction. Acalys requires a public
HTTPS URL with no userinfo and no fragment, rejecting loopback, private, carrier-grade NAT,
link-local/metadata, benchmark, documentation and multicast ranges in both IPv4 and IPv6.
Enforced twice: in the application (`isPublicHttpsUrl`) and in the database
(`acalys_is_forbidden_literal_host`), so a direct SQL writer cannot persist an SSRF-capable
destination. The legacy `advanced.serverUrl` used a bare URL check and accepted all of the
above; that was the weaker floor this replaces.

*Store-time only.* The eventual sender must still re-resolve DNS and re-check every resolved
address and redirect target immediately before connecting.

**Headers are an ordered list, not a map.** A JSON map has no defined key order, which makes
version snapshot hashing and diffing non-deterministic. A map also places secret values
directly into a structure that is diffed, logged and versioned. Acalys stores header *names*
in the configuration document and header *values* encrypted in secret storage.

**`Authorization` conflicting with a credential is rejected.** Vapi documents that an
`Authorization` header here overrides `credentialId`. That creates two competing auth
sources where the raw header silently bypasses the credential's rotation, revocation and
audit trail. Acalys fails the write with an explicit message instead. `Authorization` is
still permitted when no credential is attached.

**Transport-owned headers are rejected**: `Host`, `Content-Length`, `Content-Type`,
`Connection`, `Transfer-Encoding`, `Keep-Alive`, `Upgrade`, `TE`, `Trailer`, `Expect`.
Vapi documents no such restriction; leaving them settable delegates request framing to
whatever the HTTP client happens to do.

**Duplicate header names are rejected** rather than resolved last-one-wins, which would make
the effective request depend on an array order the dashboard does not show.

**`retryPolicy.maxDelaySeconds` is an Acalys addition.** Vapi's `backoffPlan` documents
`type: fixed | exponential` and `baseDelaySeconds` but no ceiling, so an exponential
schedule grows without bound. Acalys requires a ceiling and rejects one below the base delay.

**`timeoutSeconds` is an integer.** Vapi types it as a double. Sub-second precision on an
outbound HTTP timeout has no operational meaning and only widens the validation surface.

**Status codes**: Vapi's `excludedStatusCodes` defaults to `[400, 401, 403, 404]`. Acalys
keeps that default under the clearer name `nonRetryableStatusCodes`, validates each as a
real HTTP status, and canonicalises by sorting and de-duplicating so one configuration has
exactly one stored representation.

### Capabilities modelled but deliberately blocked

Per the rule that a visible control must either work or truthfully report its unavailable
dependency, these are represented in the model but **rejected if enabled**, at both the
application and database layers:

| Capability | Blocking dependency | Behaviour today |
|---|---|---|
| `networkPolicy.staticEgressEnabled` | Acalys operates no fixed egress range | Enabling is rejected with an explanation |
| `encryptionPolicy.encryptedPaths` | Acalys has no payload encryption plan | A non-empty list is rejected |

Storing either in an enabled state would present an operational guarantee Acalys is not
providing. Both are relaxed by the migration that delivers the underlying capability.

---

## 2. Runtime message catalogue

Reference: Vapi server events (verified 2026-08-25) — **25** message types.

Every Vapi message type has an Acalys equivalent. `wireCompatType` on each catalogue entry
records the Vapi identifier so a future compatibility serializer can speak that dialect
without the inconsistency entering the Acalys domain model, database or dashboard.

### Deliberate differences

**One naming convention.** Vapi mixes three in a single array — `status-update` (kebab),
`assistant.speechStarted` (dotted + camel), `call.endpointing.request` (dotted). That set is
not parseable and its additions are not predictable. Every Acalys type is
`runtime.domain.subject.event`, lowercase, dot-separated.

**A namespace, enforced by test.** All Acalys runtime messages live under `runtime.`. The
two catalogues had already collided on `call.status.updated`, and both will keep wanting
`call.*` and `tool.*`, so disjointness from the platform event catalogue is structural
rather than rechecked by hand.

**Notification vs request/response is first-class.** Vapi puts both in one `string[]`.
Their execution semantics differ fundamentally: a notification may be retried and its
response discarded, whereas a request/response message blocks call progress and its body
must be validated before it reaches call control. Acalys types this as `responseContract`
so the future sender cannot treat them alike by accident.

**A typed catalogue, not free strings.** Each entry carries `category`, `label`,
`description`, `responseContract`, `defaultEnabled`, `dependsOn` and optional `deprecated`.
An unregistered type is rejected at the API, and the database refuses anything outside the
`runtime.` namespace.

**`dependsOn` records the owning subsystem** (`voice_runtime`, `telephony`, `tool_runtime`,
`knowledge_base`, `chat_sessions`) so the dashboard can state honestly what a subscription
will and will not do while the runtime does not exist.

**A narrow default subscription.** Vapi documents `assistant.started` as its default. Acalys
defaults to call lifecycle only — session started, status changed, end-of-call report — and
never defaults a request/response message. A broad default would commit every new Assistant
to shipping transcripts and model output to a third-party endpoint the moment the runtime
went live, which is a privacy decision that must be opted into.

---

## 3. Destination precedence

Vapi resolves Server URL as **Tool → Assistant → Phone Number → Account-wide**.

| Layer | Acalys status |
|---|---|
| Tool | **Not implemented.** Deferred to the slice that builds the runtime Tool execution boundary. |
| Assistant | **Implemented here.** |
| Phone Number | **Blocked.** Acalys has no Phone Number backend domain. |
| Organization | Exists for platform events; the runtime layer arrives with the resolver. |

Neither missing layer is faked, and the platform-event destination resolver is deliberately
**not** reused as the runtime resolver — the two systems resolve against different things
(current configuration vs the resolved immutable Assistant version).

---

## 4. Versioning semantics

Not a Vapi parity item; an Acalys correctness requirement.

- Non-secret runtime configuration is **versioned**: frozen into the immutable Assistant
  version snapshot on publish. A Call pinned to v7 resolves v7's configuration.
- Secret material — the signing secret, header values, credential client secrets — is
  **current-config** and resolved at delivery time, so rotation and revocation take effect
  immediately, including for a Call pinned to an older version. Freezing secret plaintext
  into every published version would scatter live credentials across immutable history and
  make revocation unenforceable.
- Restoring a historical version does **not** reattach its credential reference. A
  credential revoked since publication must not be silently resurrected by a restore.
