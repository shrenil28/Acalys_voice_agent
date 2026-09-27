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
- Publish is serialized by an advisory lock keyed on the Tool, so concurrent publishers produce
  distinct consecutive versions rather than two rows claiming one number.
- A Publish that would change nothing does not mint a version. Equality is decided SEMANTICALLY
  against the CURRENT published version only, never an arbitrary historical one -- matching an
  older version would drag the published pointer backwards underneath every Assistant binding and
  running Call that resolves through it. Snapshot-hash comparison is deliberately not used: each
  version seals its headers with a fresh envelope, so hash equality never holds for a Tool with
  headers, in either direction. The comparison therefore covers decrypted header VALUES, which is
  what makes a value-only rotation a real change rather than an invisible one.
- Restore creates a new editable working copy. It does not mutate history or move the published
  pointer until an explicit publish succeeds. Restoring configuration A and republishing produces
  a version whose config hash equals A's while being a distinct version identity: history identity
  and configuration identity are different concepts.
- `GET /tools/{id}/draft/diff` reviews the caller's own draft against the current version, and
  `GET /tools/{toolId}/versions/{versionId}/compare` reviews one version against its predecessor
  (by version NUMBER, not timestamp). Both diff the canonical logical configuration -- storage
  metadata and editor-owned nested ids are excluded, so a save that changed nothing shows nothing.
- `DELETE /tools/{id}/draft` discards only the caller's draft; teammate drafts and the published
  Tool are untouched, and discarding twice is a retry-safe no-op.
- `GET /tools/{toolId}/versions/{versionId}/export` returns the SELECTED immutable version as
  canonical JSON -- never the draft, never whatever is current today.

## Secrets in diffs, history and export

HTTP header values never appear in a diff, history entry, export, audit record or log, in
plaintext or as any derived value. A digest is not used either: a digest of a low-entropy header
value is guessable offline.

A value-only rotation is still reported, as an explicit change carrying redacted markers
(`[redacted]` -> `[replacement secret]`), matching how the Assistant publish review reports its
signing secret. Reporting header names alone would silently lose the fact that a secret rotated;
reporting the values would disclose them. A header that was added, removed or renamed is already
a structural change and is not double-reported as a value change.

## Runtime execution matrix

| Tool type | Durable control plane | Immutable version | Runtime |
|---|---:|---:|---|
| `endCall` (inline) | yes | inline Assistant version | executes: speaks the Assistant's `endCallMessage` when set, ends the Call, and releases its media (room deleted, SIP BYE) |
| `endCall` (reusable) | yes | exact admitted Tool version | executes the same way, with its published lifecycle messages (e.g. a `request-start` line) and rejection plan |
| `function` | yes | exact admitted Tool version | executes through pinned HTTP adapter |
| `apiRequest` | yes | exact admitted Tool version | executes through pinned HTTP adapter |
| `handoff` | yes | exact admitted Tool version | admission-refused pending Squad runtime |
| `voicemail` (`custom`, `assistant`, `skip`) | yes | exact admitted Tool version | executes: speaks the strictly-rendered message -- the Tool's script, or the admitted Assistant version's `voicemailMessage` in `assistant` mode -- or nothing for `skip`, then ends the Call as `voicemail` and records a `machine` answer when none was observed first |
| `voicemail` (`assistant` mode with no message authored) | yes | exact admitted Tool version | admission-refused `voicemail_assistant_message_empty`: the Assistant has no message, and reaching a mailbox to record silence is worse than not dialling |
| `voicemail` (`beepDetection: true`) | yes | exact admitted Tool version | yes; the runtime analyses the callee's audio and leaves the message at the beep, after 1.5 s of end-of-greeting silence, or after 20 s, with barge-in off while it waits |
| `dtmf` | yes | exact admitted Tool version | executes on phone Calls: one validated `digits` argument (0-9, *, #, A-D, `w` = 0.5 s pause, at most 32), sent as RTP telephone-events (RFC 4733) at 250 ms per key, after the Tool's start line and before the model hears the result; not stopped by barge-in; at most 10 requests a minute and 256 keys a Call; logged by count, never by value. Refused on web Calls at runtime; `sendViaSipInfo: true` is admission-refused (`dtmf_sip_info_unsupported`) |
| `transferCall` (warm) | yes | exact admitted Tool version | executes on phone Calls with `dial`: the caller holds, the destination is dialled and isolated from the caller, the Assistant briefs it (the plan's `message`, or an AI summary for `warm-transfer-with-summary`), then hands the caller over and steps back; a destination that hangs up mid-briefing or is not reached returns the caller from hold to the fallback plan. Warm with `refer` is admission-refused (`transfer_warm_requires_dial`) |
| `transferCall` (blind) | yes | exact admitted Tool version | executes on phone Calls: the model chooses among the published destinations (enum of targets), the destination's message plays, then `refer` hands the caller over with a SIP REFER (outbound: the Elastic SIP trunk has transfers enabled; inbound: Twilio asks the signed `referUrl`, which dials only a transfer Acalys committed) or `dial` bridges a new PSTN leg into the room and the Assistant stays silently until either side hangs up. Refused at admission: no destinations, an invalid or premium/satellite number, an unsafe SIP URI, `bye`, `dial` to a SIP URI, an extension with `refer`. At transfer time: the organization's outbound policy (enabled, allowed countries, rate, daily minutes), a caller ID it owns, one live transfer and three attempts per Call |
| `sms`, `sipRequest` | yes | exact admitted Tool version | admission-refused pending telephony transport |
| `query` | yes | exact admitted Tool version | admission-refused pending Files/Knowledge Base runtime |
| `mcp` and provider integrations | yes | exact admitted Tool version | admission-refused pending typed provider adapters |

Runtime support is fail-closed. An Assistant referencing a non-executable Tool is refused before
LiveKit room or agent dispatch creation; unsupported Tools are never silently omitted from the
model. Runtime always resolves the Tool version frozen in the Call admission record, never the
current editor document or a later publication.

## Call-time resolution and durable provenance

Every reusable Tool selection is resolved ONCE, at Call admission, inside the admission
transaction. Active Tool rows are locked together in deterministic id order before any `latest`
pointer is read, so a Call cannot assemble a configuration mixed across a concurrent publication.
`latest` resolves to whatever is published at that instant and is then frozen; a version published
mid-call does not reach that Call, and the next Call gets it.

`call_runtime_resolutions.tool_versions` records, per Tool:

| field | meaning |
|---|---|
| `toolId` / `toolVersionId` / `toolVersion` | which immutable version executed |
| `selectionMode` | `latest` or `pinned` -- what the Assistant asked for |
| `requestedVersion` | the pinned label; absent for `latest`, which asked for no label |
| `configHash` | the resolved version's snapshot hash, verified against it at write time |

The last three were added by migration `0054` and are OPTIONAL: rows written earlier keep the
shape they were written with, because this history is never rewritten, and during a rolling
deploy an older node still writes three-key entries that must be admitted. The key set is a
closed database-enforced allowlist, so executable configuration and secrets cannot be stored in
provenance even by a caller that tries.

Without `selectionMode` an investigator cannot tell a frozen reference from a floating one after
the Tool has moved on, and it cannot be reconstructed later: the Assistant version may since have
been restored, and Latest has almost certainly advanced.

## Next depth-first boundaries

1. Squad handoff execution, because the durable Squad contracts already exist and web-call
   turn-taking is available.
2. Telephony actions and SIP/PSTN transport.
3. Files/Knowledge Base and `query`.
4. Each external integration behind a typed provider adapter with organization credentials,
   bounded retries, idempotency, rate-limit behavior, and admission checks.

No backend should mark one of these rows executable until its full boundary exists. A pre-call
refusal is safer than a live caller hearing a promise the runtime cannot fulfill.
