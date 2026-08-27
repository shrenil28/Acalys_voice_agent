# Tool backend compatibility

Updated 27 August 2026. This is the contract boundary between the existing frontend Tool
editor and the backend. It distinguishes durable control-plane support from runtime execution;
storing a Tool correctly does not mean a live Call can execute it.

## Frontend shape

The backend accepts every API type in the current Tool picker:

- call actions: `transferCall`, `endCall`, `voicemail`, `dtmf`, `sms`, `sipRequest`
- assistant actions: `handoff`, `query`
- HTTP: `function`, `apiRequest`, `mcp`
- integrations: `slack.message.send`, `google.sheets.row.append`,
  `google.calendar.event.create`, `google.calendar.availability.check`,
  `gohighlevel.calendar.event.create`, `gohighlevel.calendar.availability.check`,
  `gohighlevel.contact.create`, and `gohighlevel.contact.get`

The editable resource round-trips every current `AcalysTool` field: name, description,
destinations and transfer plans, async/strict flags, parameter schemas, voicemail, DTMF, SMS,
SIP request configuration, handoff destinations, query knowledge bases, HTTP/function
configuration, integration configuration, message phases/variants/conditions, and creation
metadata. The response also reports `latestVersion`, which is server-derived.

`id`, `apiType`, `version`, `latestVersion`, `draft`, and `createdAt` are backend-owned and
cannot be forged through PATCH. The organization always comes from the authenticated principal.

## Persistence and publication

- Editor arrays receive stable server-owned nested IDs. New, duplicate, foreign, or recycled
  IDs are replaced rather than trusted.
- Each signed-in user edits a private working copy with an `If-Match` revision. Semantic no-ops
  do not create revisions; stale writes fail instead of overwriting another editor.
- Tool documents are stored losslessly as validated JSON, with two deliberate secret boundaries:
  the credential ID is a typed organization-owned reference, and HTTP header values live in
  AES-256-GCM encrypted child rows. Authorized editor reads reconstitute the frontend shape.
- Publish creates an immutable, hashed version of the complete behavior. Editor-only nested IDs
  are removed. Credential identity remains explicit, while header plaintext remains outside the
  snapshot in encrypted, integrity-bound version rows.
- Restore creates a new editable working copy. It does not mutate history or move the published
  pointer until an explicit publish succeeds.

## Runtime execution matrix

| Tool type | Durable control plane | Immutable version | Runtime |
|---|---:|---:|---|
| `endCall` | yes | inline Assistant version | executes |
| `function` | yes | exact admitted Tool version | executes through pinned HTTP adapter |
| `apiRequest` | yes | exact admitted Tool version | executes through pinned HTTP adapter |
| `handoff` | yes | exact admitted Tool version | admission-refused pending Squad runtime |
| `transferCall`, `dtmf`, `voicemail`, `sms`, `sipRequest` | yes | exact admitted Tool version | admission-refused pending telephony transport |
| `query` | yes | exact admitted Tool version | admission-refused pending Files/Knowledge Base runtime |
| `mcp` and provider integrations | yes | exact admitted Tool version | admission-refused pending typed provider adapters |

Runtime support is fail-closed. An Assistant referencing a non-executable Tool is refused before
LiveKit room or agent dispatch creation; unsupported Tools are never silently omitted from the
model. Runtime always resolves the Tool version frozen in the Call admission record, never the
current editor document or a later publication.

## Next depth-first boundaries

1. Squad handoff execution, because the durable Squad contracts already exist and web-call
   turn-taking is available.
2. Telephony actions and SIP/PSTN transport.
3. Files/Knowledge Base and `query`.
4. Each external integration behind a typed provider adapter with organization credentials,
   bounded retries, idempotency, rate-limit behavior, and admission checks.

No backend should mark one of these rows executable until its full boundary exists. A pre-call
refusal is safer than a live caller hearing a promise the runtime cannot fulfill.
