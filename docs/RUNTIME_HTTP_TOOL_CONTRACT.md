# Runtime HTTP Tool Contract

This document is the wire and security contract for reusable `function` and `apiRequest`
Tools. It describes Acalys behavior; provider-specific behavior belongs behind adapters.

## Admission and version authority

- A Call executes only the immutable Tool version recorded in `call_runtime_resolutions` when
  the published Assistant version was admitted. The editor document and a later publication
  are never consulted as substitutes.
- Provisioning verifies the snapshot hash, encrypted-header envelopes, organization ownership,
  credential capability and key version before creating a room or agent dispatch.
- The media worker repeats resolution before joining the room. Rotation, deletion or database
  damage between provisioning and worker claim therefore fails before a caller participates.
- A configuration is never made partially executable. One unresolved admitted Tool refuses the
  runtime rather than silently advertising a smaller set to the model.

## Request construction

1. The model arguments must be one JSON object matching the published parameter schema.
2. Static body fields are rendered from the per-call variable bag and applied last. A model
   argument can never overwrite a static tenant id, account id or other configured value.
3. `POST`, `PUT` and `PATCH` send JSON. `GET` and `DELETE` encode each value as one query
   parameter. Encrypted paths require a body method.
4. A deterministic `Idempotency-Key` is derived from the Call, Tool version and model Tool-call
   identity. Retrying the same logical Tool call therefore retains its identity.
5. Authentication is applied only after the final URL and body exist.

Configured headers cannot claim transport-owned names such as `Host`, `Content-Length`,
`Content-Type`, `Connection` or `Idempotency-Key`. Header names and values are checked again
after authenticated decryption. Redirects are not followed.

## Authentication

Credential family and capability are server-derived. Only a credential with `tool_auth` can
authenticate an HTTP Tool. Secret material is encrypted at rest, exists only in trusted backend
memory during preflight/execution, and is never placed in model context, API output, audit or
runtime diagnostics.

### Bearer

The request receives:

```text
Authorization: Bearer <credential secret>
```

### OAuth 2.0 client credentials

The worker calls the credential's public HTTPS token endpoint with HTTP Basic client
authentication and a form body containing `grant_type=client_credentials` plus the optional
scope. Only a bounded, non-truncated JSON response with a safe Bearer `access_token` is
accepted. A token is cached only inside that Call and only until its bounded expiry.

### Acalys HMAC v1

The worker adds:

```text
X-Acalys-Signature-Version: v1
X-Acalys-Timestamp: <Unix seconds>
X-Acalys-Nonce: <base64url 128-bit random value>
X-Acalys-Content-SHA256: <lowercase hex SHA-256 of exact body bytes>
X-Acalys-Signature: v1=<lowercase hex HMAC-SHA256>
```

The signed UTF-8 canonical value is the following five lines, with no final newline:

```text
<HTTP method>
<path and query>
<body SHA-256>
<timestamp>
<nonce>
```

The receiver should require version `v1`, compare the signature in constant time, enforce a
small clock-skew window and reject a nonce reused inside that window.

## Encrypted request paths

Encrypted paths use an Acalys-owned versioned envelope and require a credential created with
request encryption enabled. The path value is JSON-encoded, then encrypted with AES-256-GCM.

The 32-byte field key is derived from the credential secret with HKDF-SHA256:

```text
salt = UTF-8 "acalys-runtime-tool-field"
info = UTF-8 "v1"
```

Each field uses a new 96-bit IV. The normalized dotted path (for example `customer.ssn`) is
authenticated as GCM additional data, preventing ciphertext from being moved to another field.
Path segments that can reach JavaScript prototypes are refused. For a closed/strict parameter
schema, admission also refuses an encrypted path whose top-level field is neither a declared
model parameter nor a configured static field; this prevents a spelling error from silently
sending the intended value in plaintext. Open schemas may legitimately receive undeclared model
fields, so that declaration check cannot safely be applied to them.
The original value is replaced by:

```json
{
  "$acalysEncrypted": {
    "version": 1,
    "algorithm": "A256GCM",
    "keyId": "credential_...",
    "iv": "base64url",
    "ciphertext": "base64url",
    "tag": "base64url"
  }
}
```

## Response variables and aliases

- Extraction runs only for a 2xx, complete JSON response.
- Required paths and declared types are validated before any variable is committed. Extraction
  is atomic: one bad required value commits none of the response.
- Aliases map response paths to names in the same per-call variable bag. Later Tools can use a
  value with `{{ variableName }}` in a static field.
- Runtime-owned names (`call.id` and `runtime.sessionId`) cannot be overwritten. The bag is
  created per `RuntimeToolSet`, is never shared between Calls, and is never persisted as editor
  state.

## Network and resource bounds

- Both Tool and OAuth destinations must be public HTTPS without embedded credentials or a
  fragment. DNS is resolved, private/reserved addresses are rejected, and the connection is
  pinned to the validated address to close DNS rebinding.
- Requests are refused before DNS resolution when the final URL exceeds 16 KiB, configured and
  generated headers exceed 32 KiB, or the encoded body exceeds 256 KiB. Responses are stopped
  at 64 KiB. Request wall-clock time is capped at 60 seconds even when a longer editor timeout
  exists.
- A Tool requesting static egress is admitted only when the deployment explicitly asserts
  `RUNTIME_STATIC_EGRESS_AVAILABLE=true`. The flag is an assertion about real network routing;
  it does not create fixed egress by itself.
- Transport/auth failures become bounded, secret-free Tool errors the model can talk around.
  They do not return URLs, headers, tokens, ciphertext keys or raw transport diagnostics.
