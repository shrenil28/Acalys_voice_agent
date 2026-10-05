# Telephony Platform Implementation

Status: active implementation on `phase/telephony-platform`

## Product objective

Build Acalys into a multi-tenant SaaS telephony platform with production-grade inbound and
outbound PSTN, mobile-number management, SIP trunks, call control, transfers, DTMF, carrier
events, usage, and operations. Dograh is a provider-behaviour reference; Acalys remains the
product, control plane, security boundary, tenancy model, and media architecture.

The target is feature depth comparable to or greater than hosted voice-agent platforms, without
trading away Acalys properties already stronger than the reference implementation: encrypted
secrets, frozen runtime resolution, durable idempotency, organization isolation, SQL-backed
state machines, audit/outbox events, and fail-closed admission.

## Non-negotiable architecture

1. LiveKit SIP is the canonical PSTN media plane. Carrier-specific direct audio WebSockets are
   not introduced as a second runtime.
2. Every externally visible side effect starts from durable intent and has an idempotent or
   reconcilable identity.
3. Provider credentials remain encrypted and are decrypted only at an adapter boundary.
4. Provider payloads, phone numbers, credentials, TwiML, and transcripts are not emitted into
   unbounded logs.
5. Provider capabilities are explicit. The API and UI must not advertise a provider operation
   until its adapter has passed the certification matrix.
6. Inbound, outbound, web, and campaign calls consume one organization concurrency allocation.
7. An organization is always the ownership and billing boundary. Platform-managed credentials
   are an explicit SaaS policy, never an implicit global fallback.

## Reference provenance

- Upstream repository: `https://github.com/dograh-hq/dograh`
- Upstream `main` observed at planning start: `4e6cb22b98e11a256b7066773699b0b6f1a5d12f`
- Local reviewed archive: `/home/shrenil/Downloads/dograh-main`
- Local archive limitation: it contains no `.git` directory, so its exact revision is unknown.
- License observed in the archive: BSD 2-Clause, copyright 2025 Zansat Technologies Private
  Limited.

No source file is to be copied from the unversioned archive. Behaviour adapted from upstream
must be reimplemented behind Acalys contracts. Any future direct derivation requires a pinned
checkout and preservation of the applicable copyright and license notice.

## Delivery milestones

### T0 — Safety baseline

- [x] Dedicated implementation branch.
- [x] Source provenance and architectural guardrails recorded.
- [x] Inbound admissions reserve durable organization capacity atomically.
- [x] Carrier answer failure, bridge failure, runtime termination, and Call termination release
  inbound capacity idempotently.
- [x] Reconcile authenticated carrier answer and terminal statuses into monotonic Call history.
- [x] Terminalize inbound Call history from carrier, bridge recovery, and runtime completion.
- [x] Deconfigure owned carrier routes and unused LiveKit resources before phone-number
  credential erasure, with durable retries and shared-binding/live-call retention.
- [x] Make phone-number registration availability capability-driven and fail closed in both
  the API and UI; only certified provider operations are presented or accepted.

### T1 — Provider account and capability foundation

- [x] Versioned encrypted telephony provider accounts: tenant/provider identity, complete
  provider-specific credential documents encrypted with account-bound AAD, independent
  encryption-key and carrier-secret versions, database-guarded rotation, secret-free API and
  events, and deletion-time credential erasure. Existing phone numbers are deliberately not
  rebound until the following migration checkpoint.
- [x] Safe migration from credentials duplicated per phone number: numbers reference a
  tenant/provider-bound account through a composite key, with one credential source enforced by
  the database. Registration resolves inline credentials to the exact-match account instead of
  copying them. An operator-run, resumable, per-number transactional adoption
  (`telephony:accounts:migrate`, see `docs/RUNBOOK_TELEPHONY_PROVIDER_ACCOUNT_MIGRATION.md`)
  moves existing envelopes. Carrier webhook and provisioning read accounts and legacy envelopes
  through one resolver, and account deletion is refused until referencing numbers finish teardown.
- [ ] Remove the legacy per-number credential read path once the migration `verify` passes in
  every environment.
- [x] Typed telephony provider registry and generated capability matrix: provider credential
  schemas are explicitly versioned, stored documents retain their historical reader even when
  new account operations are disabled, SDK adapters are bound by provider, capability
  dependencies cover imported/purchased PSTN numbers plus SIP URI and trunk paths, and the
  committed operator matrix is generated from the same registry enforced by services.
- [x] Credential validation adapters: Twilio uses a bounded, read-only account probe behind a
  typed provider adapter and only the expected active account verifies. Authoritative rejection
  stores nothing on create, corrects an existing exact-match account, and preserves the previous
  secret on rotation. Carrier outages stay unverified without erasing an earlier authoritative
  verdict. State is tied to the current secret version and can be re-checked through a race-safe,
  durably per-account-rate-limited API; provider response bodies are never retained. Completed
  phone-registration retries replay before mutable provider checks, failed accounts cannot be
  newly bound, and existing accounts can still rotate while new onboarding is paused. Tests use
  a network-free verifier, while production refuses that test double.
- [x] Provider webhook authentication and normalized event contracts: a capability-bound
  provider adapter authenticates the canonical configured URL and complete carrier payload,
  verifies the signed account against the registration's credential account, and only then
  emits a closed, versioned `inbound_call` or `voice_status` event. Twilio status vocabulary is
  normalized into carrier-neutral answer/terminal evidence; unknown statuses and malformed
  duration are inconclusive rather than guessed. Raw provider fields never enter reconciliation,
  every authentication failure is indistinguishable and write-free, and internal reconciliation
  failures return retryable 503 responses without call-control instructions.
- [x] Frozen carrier account, secret version, caller number, and SIP binding on each phone Call:
  a versioned, immutable Call snapshot records the credential source (provider account or
  legacy per-number envelope), the exact carrier-secret generation, the caller identity and the
  LiveKit SIP binding. Inbound Calls freeze the generation that authenticated the webhook, in
  the admission transaction, and replays never rewrite it. Immediate outbound Calls freeze at
  creation, and scheduled Calls freeze once, when they become executable, so a rotation while
  waiting is honoured. Database triggers enforce phone-number/account/provider agreement,
  version currency at admission and immutability afterwards. Pre-0107 history stays explicitly
  unversioned, and a scheduled Call may still end without ever acquiring carrier state.
  Outbound eligibility is unchanged: registered numbers still cannot dial until T3.

### T2 — Outbound SIP control plane

- [x] LiveKit outbound-trunk desired-state specification: a pure spec joins one carrier account
  to one LiveKit project. It names the carrier trunk, a globally unique termination domain, a
  credential list and generation-specific SIP usernames, and gives the LiveKit trunk exact
  ownership metadata, its address, transport and caller IDs. The revision covers the credential
  by generation only. Numbers are never associated with the carrier trunk, because on Twilio
  that re-routes their inbound calls; digest credentials replace an IP allow-list LiveKit Cloud
  cannot provide.
- [x] Durable outbound-trunk bindings with ownership metadata and desired revision: one live
  binding per carrier account and LiveKit project account. The Acalys-generated SIP password
  is encrypted with tenant/binding AAD and registered for key rotation. `ready` requires the
  observed revision and both providers' accepted generation, with NULL-safe checks. Identity is
  immutable, generations advance one at a time with a fresh password, deprovision intent is
  irreversible, and deletion erases the credential. A carrier account cannot be deleted while it
  still owns a live binding.
- [x] Idempotent create/adopt/repair/rotate/deprovision reconciliation: every pass observes both
  providers before writing and creates only what it has just seen to be absent, so a create
  whose response was lost is adopted, never duplicated. A converged binding is re-checked
  without writes. Drift and caller-ID changes are repaired with whole-object updates, and
  registering or removing a number queues a refresh. Rotation adds the next credential at the
  carrier, moves LiveKit onto it, and only then removes older generations. Deprovisioning
  removes LiveKit first, then the carrier trunk and credential list, confirms absence and then
  erases the credential; the account's last number going triggers it. The worker runs this from
  durable apply/deprovision jobs plus a periodic sweep, and a carrier account cannot be deleted
  while it owns a live path.
- [x] Twilio Elastic SIP termination configuration: termination only (no origination URL or
  number association), with a globally unique `*.pstn.twilio.com` domain and digest
  credentials held in an owned credential list. Passwords meet Twilio's rules. Objects are owned
  by exact friendly name, and two objects claiming one binding stop the pass as ambiguous.
  Bound in the provider registry as `sipTermination`; LiveKit trunks use TCP. Sandbox and
  real-PSTN certification are still owed, and TLS/SRTP secure trunking is a later hardening.
- [x] Provider-safe timeout, retry, and ambiguous-result handling: single-attempt, time-bounded
  provider requests (SDK auto-retry off). Timeouts, 408, 429 and 5xx are retryable and treated
  as possibly applied, so the next pass observes before any create. 401/403, 409 and other
  refusals, and ownership ambiguity, stop the pass and wait for a person. Provider messages
  and bodies are never carried into failure codes. Deletes treat "already gone" as done, and
  applied-generation evidence is credited only if no rotation raced the pass.

Before outbound dialing is enabled (T3), each outbound Call must freeze its outbound-trunk
binding, and deprovisioning must retain a binding that live Calls still reference.

### T3 — Outbound calling

- [x] Durable outbound attempt state machine: at most one dial per Call (migration 0109). It is
  created with the runtime at dispatch, freezing the outbound trunk binding and its LiveKit trunk
  id, the caller ID, the destination, the ringing window and the maximum duration. It moves
  forward only (`awaiting_runtime → dialing →` answered or a named non-answer), with evidence
  checked per state and settled attempts immutable. A trunk binding carrying a live Call cannot
  be torn down. Outbound calling needs `TELEPHONY_OUTBOUND_ENABLED` (default off) and an
  account-backed registered number.
- [x] Runtime/room readiness before dialing: the media worker dials only after it has claimed
  the runtime and joined the room, then binds the conversation to exactly the dialed participant
  once it answers. The Assistant never speaks into an unanswered ringing leg. A missing
  outbound path fails dispatch as retryable and queues an ensure job that survives the rollback.
- [x] Deterministic SIP participant identity and duplicate-dial prevention: each dial's
  identity is `acalys-dial-<callId>`, and `dialing` is committed before LiveKit is asked. A lost
  response, crash or re-claim is resolved by observing the room for that identity, and anything
  unresolvable ends as `outcome_unknown`. It is never redialed, and redispatch reuses the same
  runtime and dial.
- [x] Ringing, answer, busy, no-answer, cancellation, hangup, and maximum-duration handling: the
  Call moves to `ringing` while dialing and to `in-progress` only on answer. Final SIP statuses
  map to busy (486/600), declined (603/607), no answer (408/480/487), invalid destination
  (404/410/484/485/604) or failed, and end the Call without the Assistant speaking. A Call ended
  while ringing settles its dial as `canceled`, and a late answer cannot overwrite that. Hangup
  ends through the runtime's participant-left path. LiveKit's hard limit is the Assistant's
  maximum duration plus 30s, so the Assistant ends gracefully first.
- [x] Answering-machine evidence and voicemail behaviour: `advanced.voicemailDetection` (`off`
  by default). It runs only on answered outbound phone Calls, and it conflicts with a Voicemail
  Tool at admission (`voicemail_strategy_conflict`).
  - The Acalys runtime detector fuses transcript rules (EN/ES/FR/DE/PT/IT), audio evidence
    (Goertzel beep detection, greeting length, end-of-greeting silence) and a bounded, tool-less
    model check at backoff checkpoints. A checkpoint asks again only about new words.
  - Evidence moves a state machine: monitoring, machine suspected, awaiting the recording cue,
    leaving the message, ended. A person who speaks up aborts the delivery at once and is
    answered, and unknown never hangs up.
  - Replies are held while a mailbox is suspected, and a first message already playing is
    interrupted.
  - The message is left at the beep, at end-of-greeting silence or at `beepMaxWaitSeconds`. It
    is prerecorded `voicemailAudio` (WAV/MP3, fetched by the worker: pinned HTTPS, re-checked
    redirects, MIME, size, time and duration caps, optional SHA-256) or the strictly rendered
    `voicemailMessage`.
  - The verdict, reason, beep and delivery outcome are stored immutably beside the answer
    classification under the live lease (migration 0111). `ended_reason` is not overloaded.
  - Detection seconds and model checks are metered as `voicemail_detection` usage, and Call log
    events are recorded (migration 0112).
  - Carrier AMD imports faithfully but is refused at publish: SIP trunks report no AMD outcome.
  - Detector thresholds are tuned on synthetic audio. Accuracy on real carrier mailboxes is part
    of the certification item below.
- [x] Per-organization rate, concurrency, destination, and spend controls: operator-set
  policies (migration 0110, `telephony:outbound:policy` CLI, audited; see
  `docs/RUNBOOK_OUTBOUND_CALLING.md`). They are off by default, and `+1`-only by default, with
  premium-rate and satellite ranges always refused. A calls-per-minute rate holds excess dials
  for retry. A daily outbound-minutes budget reserves each dial's maximum duration and settles
  to connected minutes when the Call ends. Admission refuses early without echoing the number,
  and the dial re-checks authoritatively under a per-organization row lock. Concurrency remains
  the shared organization allocation.
- [ ] Twilio sandbox and real-PSTN certification.

### T4 — Carrier event ledger and billing facts

- [x] Signature-first raw-body webhook ingress: carrier routes keep the exact bytes received
  (every other route parses as before and retains nothing). They are parsed strictly: a repeated
  key, invalid encoding, more than 200 parameters or more than 64 KiB is refused with 403 before
  the signature is checked, and nothing is written for any unauthenticated request.
- [x] Provider event ID or canonical digest deduplication: the carrier event ledger (migration
  0113) records every authenticated webhook once per `(provider, identity)`. The identity is a
  signed provider event id when a provider signs one; for Twilio, which does not, it is a SHA-256
  over the canonical URL and sorted parameters, unambiguously encoded. Twilio's unsigned
  `I-Twilio-Idempotency-Token` is kept for forensics only. A redelivery increments
  `delivery_count` and is not reapplied once processed; an event left unprocessed by a failure
  is applied by the carrier's retry. Facts are redacted by construction (closed vocabularies,
  codes and counts; no phone number, name or credential), rows are immutable apart from delivery
  counting and the single `received → processed` move, and `retain_until` is set at insert
  (`CARRIER_EVENT_RETENTION_DAYS`, 30 by default) and purged by the telephony worker.
- [x] Monotonic status reconciliation for delayed and reordered callbacks: reconciliation only
  moves an admission forward (T0). The ledger adds the provider's own order: a callback whose
  `SequenceNumber` is below one already applied for the same carrier call is recorded as `stale`
  and not applied.
- [x] Duration, SIP response, answered-by, and carrier cost facts: `call_carrier_facts`
  (migration 0114) holds one row per phone Call, beside Acalys' own `duration_ms` and
  `cost_micros` and never over them. Authenticated inbound status callbacks record final status,
  duration, SIP response code and answered-by as they are applied (a superseded one does not).
  Once a phone Call has ended, the telephony worker seeds its row: the inbound CallSid, or the
  outbound leg's carrier id and SIP status from the dial (an outbound leg the carrier never
  identified settles as `unavailable: no_carrier_call_id`). It then reads the carrier's record
  (Twilio Calls API) in claimed, leased batches, first after a 60 s settling delay and then on a
  backoff schedule. The fetched record is authoritative, and a late callback does not overwrite
  it. The price is parsed exactly into positive micro-units and is final once `priced`; past a
  24 h deadline, or on a missing call, the cost settles as `unavailable` with a closed-vocabulary
  reason. Real Twilio pricing latency and trunk-leg records are verified under the
  certification item.
- [x] Redacted forensic retention policy: `docs/TELEPHONY_CARRIER_DATA_RETENTION.md`. Raw bodies
  are never retained, and the ledger and facts hold closed vocabularies only: no number, name,
  location, digits or credential. The carrier ingress and facts paths have no logger, which a
  structural test enforces along with the facts' allowed keys. The ledger is the logs class (30
  days by default, `CARRIER_EVENT_RETENTION_DAYS`, purged by the worker). Carrier facts are Call
  metadata, kept with the Call per owner decision R9. The per-organization override arrives with
  R9's retention round; the migration path is documented.
- [x] Usage and invoice reconciliation: a read-only operator report,
  `npm run telephony:carrier:reconcile` (`docs/RUNBOOK_CARRIER_RECONCILIATION.md`).
  - Each ended phone Call is classified by comparing the carrier's record with Acalys' measured
    duration (tolerance max(5 s, 5%)), with sample Call ids for anything that needs a look.
  - The carrier's cost is totalled per organization and currency.
  - With `--invoice`, each carrier account's priced facts are set beside the carrier's own usage
    records (Twilio Usage Records: `calls` and trunking) for the same UTC days.
  - It changes nothing, and never prints a number, name or credential. Which usage categories
    Acalys traffic lands in is confirmed during certification.

### T5 — In-call controls

- [x] Hangup tool:
  - **Media release (migration 0115).** Ending a Call now hangs up its media. Before this, when
    the Assistant ended a phone Call, the caller's SIP leg stayed in the LiveKit room, hearing
    silence and billed, until they hung up; a Call ended from the dashboard was the same. The
    ending worker deletes the room and agent dispatch at once, which sends the SIP BYE, and
    `runtime_media_releases` records it. The orchestrator's tick retries anything missed (a
    crash, a provider error, a Call ended while no worker held it) with backoff, and gives up
    only after 12 attempts. A failed session awaiting a retry keeps its room.
  - **Vapi hangup behaviour.** A reusable `endCall` Tool with its published lifecycle messages
    and rejection plan (the inline one already existed). `advanced.endCallMessage` is spoken as
    the Assistant hangs up. `advanced.endCallPhrases` ends the Call (`end_call_phrase`) once the
    Assistant has said one: case- and punctuation-insensitive substring matching on what the
    caller actually heard. Both are wired in the dashboard and imported from Vapi.
- [x] DTMF tool with validation, pacing, rate limits, and audit policy:
  - **Contract.** A reusable `dtmf` Tool resolves as an in-call control. The model gets one
    validated `digits` argument (0-9, *, #, A-D, `w` for a half-second pause, 1-32 of them), and
    a malformed request presses nothing.
  - **Sending.** The session sends the keys through LiveKit `publishDtmf` as RTP
    telephone-events (RFC 4733), 250 ms per key, after the Tool's start line and before the model
    hears the result. Key-pressing is not stopped by barge-in (the other side is usually a
    talking menu), only by the Call ending.
  - **Limits.** At most 10 keypad requests a minute and 256 keys per Call. A send failure reports
    exactly how many keys went out.
  - **Audit (migration 0116).** `dtmf.sent` and `dtmf.failed` Call log events carry the key
    count, never the keys.
  - **Refusals.** SIP INFO cannot be sent by this media plane, so `sendViaSipInfo` is refused at
    admission (the editor offers it only as a way off). A web Call gets an error.
- [x] Durable cold-transfer operation using LiveKit SIP transfer:
  - **The operation (migration 0117).** A transferCall Tool resolves as an in-call control; the
    model chooses only among its published destinations. `call_transfers` commits intent under
    the worker's live lease before any provider request, with a deterministic participant
    identity. States move forward only (`requested → referring|dialing →
    referred|bridged|failed`, then `completed`); there is one live transfer per Call and it is
    immutable once settled. A lost response is resolved by observing the room, never by
    transferring twice.
  - **`refer`.** LiveKit `transferSipParticipant` sends the REFER.
    - Outbound Calls: the Twilio Elastic SIP trunk's transfer mode is reconciled to
      `enable-all`, and a transferred caller keeps their own caller ID.
    - Inbound Calls: the answer's `<Sip referUrl>` points at a signed, ledgered route that
      returns a `<Dial>` only for a transfer Acalys committed for that Call, is sending now, and
      whose destination is exactly the reported target. Anything else gets no TwiML, so Twilio
      declines and the caller stays.
  - **`dial`.** The destination is dialled into the room over the Call's carrier-account trunk,
    with any extension pressed on answer. Bridged, the Assistant stops transcribing, replying and
    timing out on silence, and stays only to end the Call when either side hangs up. The bridged
    conversation runs within the Call's maximum duration.
  - **Around it.** The destination's message plays first. A failure plays the fallback message,
    then ends the Call or lets the model continue, per the plan. `transfer.started`,
    `transfer.completed` and `transfer.failed` Call log events carry mode, verb, destination kind
    and SIP status, never the destination. `bye` is refused. Real carrier REFER behaviour is
    verified under the certification item.
- [x] Warm transfer with a separately dialled human participant and failure recovery
  (`warm-transfer`, `warm-transfer-with-summary`; they need the `dial` verb, and warm with
  `refer` is refused):
  - **Hold.** The destination's message plays to the caller, who is then put on hold before
    anything rings: they stop receiving the room.
  - **Dial and isolate.** The destination is dialled into the room and, once it answers, is
    unsubscribed from the caller's audio. The transfer is `consulting` (migration 0118): live,
    unsettled, and possible only for a warm transfer.
  - **Briefing.** The Assistant speaks it to the destination alone: the plan's new optional
    `message` ("Message to Destination", with variables), or a bounded, tool-less AI summary of
    the call, falling back to that message.
  - **Handover.** Subscriptions are restored both ways, the caller comes off hold, the transfer
    is `bridged`, and the Assistant steps back as in a blind `dial` transfer.
  - **Failure recovery.** If the destination is not reached, the caller comes off hold. If the
    destination hangs up during the briefing, or isolation or handover fails, the transfer is
    abandoned: the caller comes off hold, the destination's leg is hung up, the transfer is
    `failed`, and the fallback plays. Hand-over and abandon are fenced by the worker's lease.
  - **Known limit.** Between the destination answering and the unsubscribe, a sub-second
    fragment of the caller can reach the destination (the organization's own staff); LiveKit
    offers no pre-join subscription control. Verified on real carriers under certification.
  - **Dashboard.** The editor adds Message to Destination for warm modes and moves a REFER plan
    to DIAL when a warm mode is chosen. It no longer offers BYE, and it names every refused
    combination (warm with REFER, SIP with DIAL, extension with REFER).
- [x] Transfer policy, destination authorization, and toll-fraud protection:
  - **At resolution.**
    - Destinations are normalised: E.164, or national NANP only when E.164 is not enforced.
      Premium and satellite ranges are refused.
    - A SIP URI must be `sip:`/`sips:` with a public host, and no credentials, parameters,
      headers or private address.
    - Refused: `dial` to a SIP URI, extensions with `refer`, and duplicate destinations.
  - **At transfer time, authoritatively, under the organization's policy row lock.**
    - Transfers are outbound calling: they need the per-organization opt-in and the allowed
      countries.
    - Every leg counts against the per-minute rate, which is now shared with outbound dials.
    - A dialled leg reserves its worst case against today's minutes, sized to what is left of
      the Call's maximum duration.
    - The presented caller ID must be one of the organization's own registered numbers,
      defaulting to the Call's own number and never the caller's.
    - One live transfer and at most three attempts per Call.
  - **Authority.** A worker that lost its lease cannot transfer.

- **Defect fixed 2026-10-02 (0144).** 0117's `call_transfers` target CHECK used `[^\s]{1,260}`
  for SIP hosts, over PostgreSQL's 255 repetition cap. The pattern compiles at row-check time, so
  the migration applied and every SIP-destination transfer insert then failed ("invalid regular
  expression"): SIP REFER transfers could never be recorded. Phone transfers were unaffected.
  0144 rewrites the rule (host bounded by length); an integration test records one, and a
  migration-contract guard now rejects any repetition count over 255 in every migration.

### T6 — Provider breadth

**Telnyx integration decision (2026-09-27).** Researched how others connect Telnyx:
- Retell, ElevenLabs and LiveKit's own guide: the customer builds a Telnyx FQDN SIP trunk that
  points straight at the platform, with no webhooks.
- Vapi: two modes. A native import (API key plus number; Vapi configures a connection in the
  customer's account) and a SIP-trunk fallback.

Acalys mirrors Vapi's two modes:
- **Native Telnyx:** a **Call Control application** Acalys configures through the customer's
  API key. It is the only Telnyx surface that keeps the inbound guarantees the Twilio path has:
  events are Ed25519-signed JSON with event ids; a call is refused (`reject`, before answer, so
  unbilled) or connected (`transfer` to the frozen LiveKit room) by commands made idempotent with
  `command_id`; admission and `answer_requested` are committed first.
- **Customer-built FQDN trunk:** the **BYO SIP** item below.
- **TeXML rejected:** Telnyx does not clearly document whether its form-encoded TeXML requests
  are signed, and our ingress security rests on that.

Telnyx differences the design absorbs:
- Events carry no account id. The account is proven by the signature verifying under the
  account's Ed25519 public key, which no Telnyx API returns, so the credential is
  `{apiKey, publicKey}`.
- A non-200 answer goes to the failover URL and is not retried, so Twilio's "answer 503 and
  the carrier retries" does not carry over. Telnyx ingress verifies, stores the event, answers
  200, and a durable job decides and commands the call. A call Acalys never commands is ended by
  the application's `first_command_timeout`.
- The application's `webhook_api_version` defaults to "1" and is forced to "2".

- [ ] Telnyx voice, in slices:
  - [x] Slice 1: credentials v1 `{apiKey, publicKey}`, strict (an API v2 `KEY…` key; a
    canonical base64 32-byte Ed25519 key). The account identity is a fingerprint of the public
    key. A read-only balance probe verifies the API key; the public key cannot be probed. A
    bounded HTTP client (no redirects, no provider text carried out) serves every Telnyx
    adapter. `carrierAccount` and `credentialValidation` are implemented.
  - [x] Slice 2: Ed25519 webhook authentication behind a carrier webhook interface that is no
    longer Twilio-shaped.
    - **Request forms.** Adapters take one of two forms: Twilio's `form` (URL-signed, one route
      per kind) or `signed_body` (exact bytes plus headers). Each adapter refuses the other.
    - **Verification.** Telnyx verifies `timestamp|rawBody` against the account key before any
      parse, and refuses a timestamp more than 300 s either side of receipt.
    - **Ledger identity.** The signed `data.id` is the event identity (`provider_event_id`).
    - **Normalization.** Incoming `call.initiated` becomes `inbound_call`; `call.bridged` and
      `call.answered` mean answered; `call.hangup` causes map onto the Twilio vocabulary.
      `normal_clearing` counts as connected only for ending the call, never as proof of answer;
      an unknown cause cannot end an answered call.
    - **Ignored events.** Legs Acalys placed and progress events are `authenticated_ignored`.
      Events carry `carrierApplicationId`, to be checked against the owned application.
    - **Raw bytes.** Carrier routes now keep raw JSON bytes too. Parsing stays Fastify's default
      JSON parser, with the instance's poisoning settings, for every route.
  - [x] Slice 3: the Call Control application, and number import and provisioning.
    - **Application table (migration 0119).** `telephony_carrier_applications` holds one live
      application per carrier account. `ready` requires the observed revision and the carrier
      id. Identity is immutable; an adopted carrier id may be lost, never swapped; the account
      cannot be deleted while it owns an application.
    - **Application convergence.** Every pass observes first: by adopted id, then by the owned
      name `acalys-<id>`. A lost create response is adopted on the next pass; two applications
      with the owned name are ambiguity, not a guess. An application deleted at the carrier is
      recreated. Enforced settings (`telnyx-ccapp.v1`, versioned into the revision): events URL
      `/carrier/telnyx/events/<id>`, webhook v2, no failover URL, 30 s `first_command_timeout`,
      DTMF log redaction, cost events (v2). Drift is repaired and read back; drift that cannot be
      repaired is `degraded`.
    - **Numbers.** A Telnyx number is routed by `connection_id`, with call forwarding off and
      `translated_number` empty (both would divert calls before Acalys). A missing application
      is created and the number is `pending` (retried). A failed or degraded application makes
      the number `requires_setup`. A non-active number (porting) is never ready.
    - **Readiness and release.** Readiness is recomputed against the current public URL for both
      the number and its application. Release detaches the number only while it still names
      Acalys' application (migration 0120, `carrier_owned_connection_id`).
    - **Twilio untouched.** Its provisioning path is unchanged; Telnyx is dispatched through a
      separate application-routed adapter.
  - [x] Slice 4: inbound calls.
    - **Shared decision.** `InboundIngressService.decide` is now the single carrier-neutral
      decision (transport, frozen or current binding, admission, room plus `answer_requested`).
      The Twilio voice route uses it unchanged in behaviour.
    - **Route.** `POST /carrier/telnyx/events/:applicationId` authenticates against the
      application's account and requires the event to name this application. The dialled
      number must be a registration of this account.
    - **Commands.** Admission commits first, then a `transfer` to the frozen room: TCP, the
      binding's SIP credential, and `command_id` `acalys-answer-<admission>`. Refusals are
      `reject` with the matching SIP cause: rejected 603, busy 486, deferral 480, unknown
      number 404. Every authenticated event is acknowledged 200, because Telnyx never retries.
    - **Recovery.** A maintenance sweep re-sends the connect command for Telnyx admissions still
      `answer_requested` 3–35 s after the request (within the first-command timeout).
    - **Settlement.** `call.bridged` and `call.answered` settle answered; `call.hangup` settles
      the end. Both legs are tagged with `client_state` naming the caller's leg, so connection
      evidence reported on the leg Acalys placed is credited to the caller's call.
    - **Failed transfer.** If the placed leg fails before it connects (busy, rejected, no
      answer), the caller's call is settled as never connected and the caller's leg is hung up
      (idempotent `hangup`). Telnyx would otherwise keep that leg up in silence. The placed
      leg's normal end is ignored; the caller's own leg reports its end.
    - **Dashboard.** Telnyx import takes the API key (as a password field) and the public key.
    - **Matrix.** Telnyx `numberImport`, `numberProvisioning`, `inboundVoice` and
      `voiceStatusCallbacks` are implemented.
    - **Certification questions (real Telnyx account):**
      - `transfer` on a parked, unanswered inbound call connects without `answer` first.
      - A SIP-URI transfer needs no outbound voice profile on the application.
      - `connection_id: ""` detaches a number.
      - Which leg `call.bridged` arrives on (both are handled).
      - Whether ending the LiveKit leg ends the caller's leg (for Acalys-initiated hangup).
  - [x] Slice 5a: outbound calling.
    - **Carrier objects.** One outbound voice profile per binding (`acalys-outbound:<binding>`),
      and one credential connection per credential generation
      (`acalys-outbound-auth:<binding>:g<n>`). Usernames are alphanumeric (Telnyx's rule).
      Connections have inbound SIP-URI calling disabled and are attached to the profile.
    - **LiveKit trunk.** Dials `sip.telnyx.com` and sends `X-Telnyx-Username`.
    - **Destinations.** The profile's list is the organization's allowed calling codes, mapped
      to regions by `libphonenumber-js` (`1` covers the whole NANP). A policy change enqueues a
      re-apply in the same transaction, so Telnyx refuses what Acalys' policy refuses even if
      Acalys' own check were bypassed.
    - **Convergence.** A separate Telnyx branch in the binding service observes first, adopts
      lost creates by name, repairs drift and reads back. Rotation stays gap-free: the next
      generation's connection is created beside the current one, LiveKit moves, then the old one
      is deleted. Teardown goes LiveKit, then connections, then profile.
    - **Database (migration 0121).** The domain rule is per carrier; only Twilio domains are
      unique.
    - **Twilio unchanged.** Revisions are byte-identical (regression-tested).
    - **REFER refused.** On a carrier without `coldTransfer` (Telnyx) REFER is refused before
      anything is sent (`transfer_refer_unsupported`); dial transfers work.
    - **Matrix.** Telnyx `sipTermination` and `outboundVoice` are implemented.
  - [x] Slice 5b: per-call cost.
    - **Cost events.** Telnyx publishes no price on a call record; it sends a signed
      `call.cost` event per leg. The application now enables them (settings `telnyx-ccapp.v2`,
      re-applied to every application).
    - **One part per leg.** Each leg's cost is kept once in `call_carrier_cost_parts`
      (migration 0122: keyed by call and leg, immutable). A leg Acalys placed is credited to the
      caller's call through its `client_state`. Amounts are exact millionths by string
      arithmetic. Ledger kind `call_cost`, outcomes `cost_recorded` or `ignored`.
    - **Settlement.** The facts sweep settles a Telnyx call's price as the sum of its parts, 5
      minutes after the call ends. With no parts by the 24 h deadline it is
      `price_never_published`; mixed currencies are `cost_parts_inconsistent`. A part arriving
      after settlement is kept but cannot change a final price.
    - **Outbound cost.** Outbound Telnyx calls (credential connection, no Call Control events)
      carry no carrier call id, so their per-call cost stays unavailable (`no_carrier_call_id`).
  - [ ] Slice 5c: account usage report. Telnyx's synchronous CDR usage report
    (`/reports/cdr_usage_reports/sync`) returns an untyped `result` plus a CSV `report_url`.
    Implemented only against a sample captured from a real account (see the certification kit),
    never against a guessed shape.
  - [ ] Slice 6: capability-driven UI beyond import (account management, health).
  - [ ] Sandbox and real-PSTN certification. The kit is ready: `npm run telnyx:certify` (API
    checks, including assumption 3 and capturing the usage report's shape) and
    `docs/TELNYX_CERTIFICATION.md` (live-call steps, evidence queries, and failure signatures
    for assumptions 1, 2 and 4). Each Telnyx command's outcome is logged (`telnyx_command`) for
    this.
**Provider breadth plan (2026-09-28).**
- **Scope.** Every carrier Dograh supports (Twilio, Telnyx, Vonage, Plivo, Vobiz, Cloudonix,
  Asterisk/ARI) plus the Indian carrier Exotel. Dograh remains a behaviour reference; its
  WebSocket media is rejected, and every carrier reaches LiveKit over SIP.
- **Certification.** Real accounts and calls, done for all carriers together at the end.
- **Catalogue.** Migration 0123 lists all of them now, refused and hidden until their adapters
  land. The Indian carriers sort right after Twilio.
- **Shared client.** Carrier REST calls go through one bounded client (`providers/http`), with
  per-carrier auth headers.

**India media anchoring (found 2026-09-28).** Indian regulation requires the media of Indian
PSTN calls to be handled by servers in India. Plivo refuses a non-compliant call with hangup
code 2070 ("Violates Media Anchoring... server must be in India"), and every Indian carrier
applies some form of this rule.

- **Deployment requirement.** The LiveKit SIP project serving +91 numbers must be
  India-hosted (LiveKit Cloud India region, or self-hosted in India).
- **Mixing.** PSTN and WebRTC must not be mixed in one call.
- **Enforcement.** Refusing to provision a +91 number onto a non-India media project is owed
  once project regions are modelled. It is part of the certification campaign.

- [ ] Plivo voice, in slices (a per-account application, answered with Plivo XML that dials the
  frozen LiveKit room with digest credentials; Zentrunk outbound):
  - [x] Slice 1: credentials v1 `{authId (MA…/SA…), authToken}`; a read-only account probe that
    also rejects a token answering for another account. `carrierAccount` and
    `credentialValidation` are implemented.
  - [x] Slice 2: V3 webhook signatures, matched against a reference vector computed with an
    independent port of Plivo's SDK algorithm.
    - **Signature.** HMAC-SHA256 with the Auth Token over the canonical URL, `?`, the sorted
      POST params and `.nonce`. `X-Plivo-Signature-V3` may hold comma-separated candidates.
    - **Ledger identity.** Redeliveries are recognised by a digest of the signed content, as for
      Twilio.
    - **Routes.** Answer means `inbound_call`, and only an inbound direction is admitted. The
      hangup URL settles by billed seconds. The `<Dial>` callback (`variant`) credits the leg
      into LiveKit answering, or failing unanswered, to the caller's call.
    - **Cause codes.** Plivo's four-digit hangup cause codes are its own, never recorded as SIP
      codes.
  - [x] Slices 3 and 4: application, numbers, inbound calls and cost.
    - **Application.** The Plivo application goes through the shared carrier-application
      machinery (migration 0124 admits `plivo` and `vobiz`). Answer, hangup and dial routes
      are at `/carrier/plivo/events/<id>/…`, POST, with no fallback answer URL
      (`plivo-app.v1`).
    - **Numbers.** Routed by `app_id` through a now carrier-neutral application-routed number
      model: connection, diversions, active. Telnyx is refitted with its revisions unchanged.
    - **Answer.** Admission and `answer_requested` commit first, then Plivo XML
      `<Dial callbackUrl><User sipAuthUsername sipAuthPassword>` to the frozen room. Refusals
      are `<Hangup reason="rejected|busy">`; a deferral is 503 with no XML.
    - **Settlement.** The dial callback settles answered, or never connected. The hangup URL
      settles the end by billed seconds.
    - **Cost.** `GET Call/{uuid}/` gives the status and USD `total_amount` as exact micros. A
      404 means "not yet", never "not found", because Plivo's records lag.
    - **Registrations.** Migration 0125 lets every catalogued carrier register numbers; the
      capability gate still decides.
    - **Dashboard.** Declared credential fields per carrier; Plivo asks for Auth ID and Auth
      Token (as a password field). All the new carriers are in the rail, hidden until offered.
    - **API docs.** The three Plivo routes are documented.
    - **Matrix.** Plivo `numberImport`, `numberProvisioning`, `inboundVoice` and
      `voiceStatusCallbacks` are implemented.
    - **Certification questions.**
      - `app_id: ""` detaches a number.
      - How Plivo handles a 503 from the answer URL.
      - `<Dial><User>` to a SIP URI with `;transport=tcp`.
  - [x] Slice 5: Zentrunk outbound.
    - **One pair per generation.** A trunk holds exactly one credential and has its own
      `<id>.zt.plivo.com` domain, so each credential generation gets its own trunk and
      credential: `acalys-outbound-<binding>-trunk:g<n>` and `…-auth:g<n>`.
    - **Credentials.** Usernames are 5–20 letters and digits. The password is 20 characters,
      with a special character (~95 random bits), generated per carrier.
    - **Address.** LiveKit dials the current trunk's domain, resolved at apply time. The binding
      records the marker `zt.plivo.com` (migration 0126).
    - **Rotation.** Gap-free: the new pair is created beside the current one, LiveKit moves to the
      new domain and credential in one update, then the old trunk and credential are deleted.
      Teardown goes LiveKit, trunks, credentials.
    - **Destinations.** Plivo's geo permissions are account-wide, so Acalys does not change them;
      Acalys' own country policy still applies to every dial.
    - **Transfers.** REFER is refused on Plivo calls (no `coldTransfer`); dial transfers work.
    - **Matrix.** Plivo `sipTermination` and `outboundVoice` are implemented.
- [x] Address-trusted LiveKit inbound trunks, for carriers that cannot authenticate to LiveKit
  with a digest credential (migration 0127, `LiveKitSipIpTrunkService`).
  - **Why.** Vobiz's `<Dial><User>` has no SIP auth, and customer PBXs authenticate by address.
  - **Shape.** Per (SIP binding, trust key): a password-less wildcard trunk whose allow-list is
    the carrier's published signalling addresses, recorded with source and date in the
    registry (`inboundSignalling`). It has its own callee dispatch rule into the same per-call
    rooms.
  - **Ownership.** The trunk's claim is its own row id, so the binding's digest trunk is never
    confused with it.
  - **Isolation.** Kept apart from the binding so it can never make digest-carrier calls
    unanswerable.
  - **Convergence.** Observe first, adopt, repair widened allow-lists, replace re-scoped rules,
    read back; periodic sweep.
  - **Capability.** The per-call room token (a random UUID) is the capability. A worker in a
    room no call froze refuses the job.
  - **Stray participants.** Done (T6 hardening): the worker that refuses such a room, or a
    trunk-first caller that was never admitted, deletes the room, which hangs up the SIP leg
    (`SipRoomNotAdmittedError`, `endUnadmittedSipRoom`). Only that refusal ends anything; an
    infrastructure fault never hangs up a caller.
  - **Certification.** Confirm LiveKit prefers the address trunk for the carrier's source IPs.
- [ ] Vobiz voice, in slices (Plivo-shaped API at `api.vobiz.ai/api/v1`, `X-Auth-ID` and
  `X-Auth-Token` headers).
  - [x] Accounts and credential validation. Auth IDs are `MA_…`/`SA_…`; the underscore keeps
    them apart from Plivo's identically-named document. `GET /auth/me` must name the same
    account and must not report it disabled.
  - [x] Inbound voice, numbers and cost.
    - **Signature.** V3 is HMAC-SHA256 over `URL + "." + nonce` (20-digit nonce). It never
      covers the body.
    - **Replay guard.** Migration 0128, `carrier_webhook_nonces`. A nonce is single-use,
      bound on first sight to a digest of the whole request. The same request again is a
      redelivery; the same nonce on another request is refused. Nonces are claimed only after
      the signature verifies, and purged after 90 days by maintenance. The adapter contract
      carries this as an optional `replayGuard`; the per-number (Twilio) path refuses one.
    - **Confirmation.** The answer route requires the call to be live on the account (`GET
      Call/{uuid}/?status=live`), inbound, to and from the numbers claimed. Only then is
      anything committed or a room address released. A call no longer live is declined; an
      unreachable API gives 503.
    - **Hangup.** Accepted only once the API no longer reports the call live; otherwise 503,
      and Vobiz retries (up to 3 times).
    - **Dial callback.** `DialAnswer`/`DialConnected` settle answered. A `DialHangup` with a
      never-connected cause settles not answered; any other `DialHangup` is ignored.
    - **Media.** Vobiz XML dials the room URI with no credentials and no `callerId`. The number
      becomes SIP-ready only after the address-trusted trunk for `carrier:vobiz` is built and
      read back (`TelephonyProvisioningService`), before the carrier is touched. The answer
      route is also gated on that trunk being ready, both before admission and on the frozen
      binding.
    - **Application.** `vobiz-app.v1`: answer and hangup at Acalys' routes (POST), no fallback,
      enabled, never a default app, no public SIP URI. Vobiz's list has no name filter, so
      Acalys pages through every application; a scan that cannot finish fails closed.
    - **Numbers.** Attach and detach through `numbers/{e164}/application`. Only a number whose
      `account_id` is this account counts (a main account also lists its subaccounts').
      Active means `status=active`, voice enabled and not blocked.
    - **Cost.** From the CDR (`GET cdr/{uuid}`, `total_cost` in the account's currency, INR),
      never from the form. A found CDR is final, including a price of zero.
    - **Setup signal.** Vobiz signs callbacks only once callback credentials are set in its
      console. An unsigned callback is refused like any forgery, but logged as
      `vobiz_callback_unsigned` (no values). The dashboard hint tells the customer.
    - **Certification owed.**
      - Signature headers present with console credentials set, and whether a retry reuses its
        nonce.
      - `To`/`From` format on callbacks and on the live-call API.
      - Live-call API returns 404 promptly after hangup.
      - Refusal with `<Hangup>` first is unbilled.
      - `fallback_answer_url: null` accepted on update.
      - Token length at least 16.
      - `<User>` URI with `;transport=tcp` accepted.
      - LiveKit selects the address trunk for Vobiz's IPs.
      - Account IP-auth (`ip_auth_enabled`) does not block Acalys' API calls.
  - [x] Outbound calling through Vobiz SIP trunks (migration 0129).
    - **Shape.** One owned trunk per binding (`acalys-outbound-<id>`, found by exact name
      across every page), created `OUTBOUND` and raised to the account's own concurrency
      ceiling. Its `<trunk_id>.sip.vobiz.ai` domain is what LiveKit dials; the binding records
      the marker `sip.vobiz.ai`.
    - **Credentials.** Vobiz credentials are account-scoped and carry no name, so each
      generation is one credential recognised by its derived letters-and-digits username. A
      rotation adds the new credential beside the old, moves LiveKit onto it and only then
      deletes the old; the trunk stays. Customers' own credentials are never touched.
    - **Adoption.** A credential found after a lost create is re-given its password and
      re-enabled; a disabled trunk is re-enabled with its concurrency read back and resent
      unchanged (Vobiz's update is a replace).
    - **Transport.** LiveKit dials Vobiz over UDP, the trunk default, which the API cannot change.
      Every other carrier keeps TCP, so their revisions are unchanged.
    - **Teardown.** LiveKit first, then owned credentials, then the trunk; each confirmed absent.
    - **Certification owed.**
      - UDP to the trunk domain.
      - A credential authenticates on the new trunk.
      - `max_concurrent_calls` above 10 is accepted up to the account ceiling.
      - A caller ID must be a Vobiz DID on the account.
      - Whether India media anchoring applies to outbound (as with Plivo code 2070).
- [ ] Exotel voice (India), through Dynamic SIP Trunking (`api.in.exotel.com` or
  `api.exotel.com`, `/v2/accounts/{sid}/…`, basic auth with API key and token, 200 requests per
  minute).

  **Inbound integration decision (2026-09-29).** Researched how others connect Exotel. Vapi,
  Retell, ElevenLabs, LiveKit's own guide and Bolna all do the same thing:
  - a trunk `destination-uris` entry pointing at the platform's SIP host;
  - a console-built flow whose Connect applet dials `sip:<trunk_sid>`;
  - routing by the dialled DID.

  None uses the Passthru applet or the Connect "Dial whom" Dynamic URL. Acalys does the same:
  **trunk-first admission**.
  - LiveKit receives Exotel's INVITE on an address-trusted trunk (Exotel's signalling IPs).
  - A callee rule with a prefix and randomisation makes a per-call room.
  - The call is admitted at dispatch, from SIP participant facts read from LiveKit's server API:
    trunk, dialled number, caller, and SIP call id (the claim key).
  - A refusal ends the SIP participant.
  - This core is shared with the later BYO SIP and Asterisk track.

  Why not the per-call hooks:
  - Exotel voice webhooks carry no signature.
  - The destination URI refuses `@`, so no per-call room token can travel in the SIP username.
  - LiveKit dispatch can name a room only from the callee or statically.

  The Dynamic URL (a per-call GET that may return `destination.trunk` and up to ten
  `custom_params` SIP headers) stays a possible later strengthening: a per-call token or CallSid
  in an `X-` header.

  Exotel facts the slices rest on:
  - **Signalling source IPs:** 35.154.174.161 (AWS Mumbai), 98.130.5.99 (AWS Hyderabad),
    129.154.231.198 (OCI legacy); source docs.exotel.com network and firewall page, read
    2026-09-29.
  - **Outbound edges:** `edge.mum.in.exotel.com` and `edge.hyd.in.exotel.com`, plus
    `in.voip.exotel.com` for digest auth; TLS 443 or TCP 5070.
  - **Trunk ACLs:** /32 only.
  - **Names:** trunk names are letters, digits and underscores, at most 16 characters; credential
    friendly names at most 32.
  - **Cost:** `GET /v1/Accounts/{sid}/Calls/{CallSid}.json` gives `Price` (INR).

  Slices:
  - [x] Accounts and credential validation.
    - **Credentials v1:** `{accountSid, apiKey, apiToken, region}`, with `region` either
      `mumbai` or `singapore`. It is required because an account lives in exactly one cluster and
      probing the wrong one reads as bad credentials.
    - **SID and key shape:** the SID is held to a DNS-safe label, because it is also
      `{sid}.pstn.exotel.com`. The key is a basic-auth username, so it has no colon.
    - **Probe:** `GET /v1/Accounts/{sid}/Balance.json`, which must name the same account (case
      insensitive). A 404 is an authoritative rejection (`provider_account_mismatch`).
    - **Narrowing:** Twilio credentials now narrow on `accountSid` plus `authToken`, because
      Exotel's document also names an `accountSid`.
  - [x] Trunk-first inbound admission (carrier-neutral core; migration 0130).
    - **Timing fact it rests on:** LiveKit answers an inbound SIP participant only when it
      subscribes to remote audio (`sip.callStatus` goes `ringing` → `active`). So a call can
      still be decided before it is answered, and refused unanswered.
    - **LiveKit shape:** an address trunk whose carrier declares `admission: "trunk_first"` gets
      a callee rule with prefix `acalys-tf-`, randomisation on and `hidePhoneNumber` off. The
      caller's number is admission input, and no webhook carries it. The rule also dispatches
      the agent with job metadata `{"trunkFirst": <address trunk id>}`. Room-token revisions are
      byte-identical (regression-tested); agent metadata joins the revision only when set.
    - **Room names:** a trunk-first room carries the dialled number (the organization's own
      published number, never the caller's). `runtime_sessions.sip_carriage` (`room_token` or
      `trunk_first`, immutable, NULL off SIP) gives each shape its own room rule: a UUID, or
      `^acalys-tf-[A-Za-z0-9+._-]{1,120}$`.
    - **Hand-off:** the worker records an arrival (`sip_trunk_first_arrivals`: room, address
      trunk, job; nothing about the caller) and waits up to 25 s, publishing no audio. The
      control plane's admitter decides.
      - It runs in the API process when `TRUNK_FIRST_ADMISSION_ENABLED=true`, polling every
        `TRUNK_FIRST_ADMISSION_POLL_INTERVAL_MS` (200 ms).
      - Claims use `SKIP LOCKED` with a 15 s lease.
      - Transient failures are retried five times, then the caller is released.
      - Arrivals older than 60 s close as `arrival_expired`.
    - **What the admitter trusts:** LiveKit's server, never the row. It requires:
      - exactly one SIP participant, placed by this trunk's own rule and trunk (`sip.ruleID`,
        `sip.trunkID`);
      - still `ringing` for a new decision;
      - a readable SIP call id (the claim key) and a dialled number that parses as valid E.164
        in the carrier's `numberingRegion` (India reads `0XXXXXXXXXX`, `91…` and `+91…` alike);
      - a registration of that carrier (the same organization's number on another carrier is
        `number_unknown`);
      - the organization served by this project (`number_served_by_another_project` otherwise).
    - **Decision:** it then goes through the shared `InboundIngressService.decide`, which freezes
      the room LiveKit made instead of minting a token. A refusal removes the ringing participant,
      so the carrier sees no answer.
    - **Answer evidence:** the worker marks `answered` and `provisioning` together only when the
      caller's `sip.callStatus` turns `active` in the frozen room after the runtime starts, then
      `active`. A caller who leaves first, or a leg that never goes live, ends the attempt as
      `answer_failed` (`caller_left_before_answer` or `runtime_never_answered`), releasing
      capacity and ending the Call. It never keeps talking to nobody.
    - **Certification owed:**
      - LiveKit keeps an inbound participant `ringing` until agent audio, and removing it while
        ringing rejects the INVITE (Exotel sees an unanswered Connect).
      - The randomised callee room's exact shape matches `acalys-tf-…`.
      - `sip.trunkPhoneNumber` carries the ExoPhone in a parseable form.
      - `hidePhoneNumber: false` exposes `sip.phoneNumber`.
      - LiveKit picks the Exotel address trunk for Exotel's source IPs.
  - [x] Trunk, numbers and inbound calls (migration 0131).
    - **Application = owned trunk.** Exotel's carrier application is an SIP trunk Acalys owns in
      the account, one per account (migration 0131 admits `exotel`).
      - **Name:** `acalys_` plus nine hex digits of the application name's hash, within Exotel's
        16-character rule. It is found by exact name across every page; two owned trunks are
        ambiguity, and a scan that cannot finish fails closed.
      - **Settings (`exotel-trunk.v1`):** exactly one destination URI, the organization's current
        LiveKit SIP host (`<host>:5060;transport=tcp`), and the trunk `active`.
      - **Drift:** foreign destinations are removed and a missing one is added; the trunk is
        renamed back and read back. A suspended trunk stays drift (`degraded`).
      - **Delete:** Exotel's trunk delete also removes its mappings.
    - **SIP-routed applications:** carrier applications can now carry a `sipDestination`.
      - It joins the revision only when present, so webhook carriers' revisions are unchanged.
      - It is resolved from the organization's current SIP binding (`sip_binding_not_ready`
        until it is ready); teardown does not need it.
      - Number readiness now asks `CarrierApplicationService.readyRemoteApplicationId`, one
        definition instead of a recomputation, so a moved project reads as not ready.
    - **Numbers:** an imported number must be an ExoPhone of this account with voice (v2_beta
      `IncomingPhoneNumbers`, fully paginated).
      - It is mapped to the owned trunk in `pstn` mode (`trunk-maps` lookup; `flow` mode is the
        diversion `trunk_mode`, repaired with a mode update).
      - It is first unmapped from any other trunk, because an ExoPhone maps to one.
      - Release unmaps only while it still names Acalys' trunk.
    - **Inbound:** the address-trusted trunk-first LiveKit trunk is built for `carrier:exotel`
      before Exotel is touched (the existing SIP-first order). Calls are admitted by the
      trunk-first core.
    - **Import:** `provider: "exotel"` takes `providerAccountId` or all four credential fields.
      OpenAPI now marks `apiToken` write-only, closing a gap: the generator's list predated a
      carrier with that field name.
    - **Dashboard:** declared credential fields gained an optional `options` list, rendered as
      the existing dropdown. Exotel asks for:
      - the Account SID and API Key;
      - the API Token, as a password field;
      - the region (Mumbai or Singapore).
      Its hint names the one manual step: an App Bazaar flow whose Connect applet dials
      `sip:<trunk SID>`.
    - **Matrix:** Exotel `numberImport`, `numberProvisioning` and `inboundVoice` are implemented.
      Exotel sends Acalys no webhooks, so `webhookAuthentication` and `voiceStatusCallbacks`
      stay unavailable.
    - **Certification owed:**
      - Exotel's v2 list envelope (`response[]` of `{code,status,data}`, `metadata.next_page_uri`)
        on `trunks` and `destination-uris`.
      - The `IncomingPhoneNumbers` paging parameters.
      - `trunk-maps` answers 404 for an unmapped number.
      - A destination echoed as sent.
      - A 409 for a duplicate destination.
      - `DELETE trunks` also clears mappings.
      - TCP 5060 to LiveKit is accepted (Exotel recommends TLS; switch if required).
      - The Connect applet `sip:<trunk_sid>` delivers the ExoPhone in `sip.trunkPhoneNumber`.
  - [x] Outbound calling (migration 0132).
    - **Carrier half:** one digest credential per generation, on the account's own trunk (its
      carrier application). An ExoPhone maps to one trunk, and its mapping is what lets it be a
      caller ID, so outbound and inbound share that trunk.
      - The binding never creates or deletes the trunk. It waits for number provisioning to make
        the application ready (`carrier_application_not_ready`, retryable).
      - Credentials are recognised by the derived letters-and-digits username (`acx<hash>g<n>`)
        with friendly name `acalys-outbound-g<n>`. A customer's own credentials on the same trunk
        are listed past and never touched. Two owned credentials with one username is ambiguity.
    - **LiveKit half:** dials `in.voip.exotel.com:5070` over TCP, Exotel's edge for digest auth.
      The binding records the marker `in.voip.exotel.com` (migration 0132).
    - **Region:** Exotel documents outbound edges in India only, so a Singapore-cluster account
      is refused (`exotel_outbound_region_unsupported`), never guessed.
    - **Adoption and rotation:**
      - A credential found after a lost create is re-given its password; Exotel never returns one.
      - Rotation is gap-free: the new credential is created beside the old, LiveKit moves onto
        it, then the old one is deleted. This order is asserted on one timeline.
    - **Teardown:** LiveKit first, then only the owned credentials. A trunk already gone counts as
      no credentials. The trunk stays, because inbound still uses it.
    - **Transfers and destinations:** REFER is refused (no `coldTransfer`). Exotel's destination
      rules are account-wide, and Acalys' own country policy applies to every dial.
    - **Matrix:** Exotel `sipTermination` and `outboundVoice` are implemented.
    - **Certification owed:**
      - Digest over TCP 5070 at `in.voip.exotel.com` authenticates (versus `edge.mum`/`edge.hyd`
        and the TLS 443 alternative).
      - The caller ID must be an ExoPhone mapped to the trunk; test an unmapped one too.
      - The credentials list and create payload field names (`user_name`, `friendly_name`, `id`)
        and envelope.
      - Password rules accept Acalys' 39-character generated password.
      - India media anchoring on outbound legs.
  - [ ] Per-call cost, which needs the CallSid on the SIP leg (certification).
- [ ] Cloudonix voice (`api.cloudonix.io`, bearer domain API key, `/customers/self/domains/{domain}/…`).

  **Integration decision (2026-09-29).** Researched Dograh, Cloudonix's OpenAPI, its Vapi and
  Retell guides and its `cx-vcc` connector. Every one routes inbound through a CXML voice
  application with the numbers (DNIDs) bound to it.
  - Acalys uses the **room-token model**, as for Plivo: an owned application per account whose
    CXML answer dials the frozen room with the binding's digest credential.
    `<Dial><Sip username password>` answers SIP challenges, so no trunk-first path is needed.
  - **Request authentication:** Cloudonix requests carry no signature, only an `X-CX-APIKey`
    header, and Dograh's check of it always passes. Acalys confirms every request against
    Cloudonix's own session record instead: live, on this domain, executing Acalys'
    application, to and from the claimed numbers.
  - **Outbound is not yet decided.** Vapi and Retell dial the domain's auto alias with no SIP
    credentials, which makes the alias a bearer secret, and Acalys will not do that. Subscribers
    (digest identities) run a voice application for their calls. This needs a decision on
    evidence.
  - **Cost:** there is no price API; per-call cost stays unavailable.

  Slices:
  - [x] Accounts and credential validation.
    - **Credentials v1:** `{domain, apiKey}`. The domain is a lower-case DNS name (it is in
      every path and in Cloudonix's `Domain` parameter) and is the account identifier.
    - **Probe:** `GET /customers/self/domains/{domain}`, which must name the same domain and not
      be inactive. A 404 is an authoritative rejection.
  - [x] Voice application, DNIDs and inbound calls (migration 0133).
    - **Application (`cloudonix-app.v1`):** one per account, named `acalys-<id>`.
      - Settings: `type: cxml`, `method: POST`, `url` = Acalys' answer route, active.
      - It is found by exact name. Cloudonix's 404 for a domain with no applications is "none";
        two owned applications are ambiguity. The name is immutable at Cloudonix, so a rename
        stays drift.
    - **Numbers are DNIDs.** Cloudonix does not hold numbers (they arrive on the customer's own
      trunks), so an unrouted number is "not routed yet", never absent.
      - Acalys creates or edits only an exact DNID for the number (`dnid` digits, `source` E.164,
        no expression or prefix). Release deletes it while it still names the application.
      - A customer's prefix DNID that also matches is the diversion `dnid_pattern`.
      - Customer regular-expression DNIDs are never evaluated on Acalys' servers (a crafted
        pattern could stall a worker); a test proves a catastrophic pattern is left alone.
    - **Authentication (new request form `api_confirmed`).** Cloudonix signs nothing, so the
      adapter reads `GET …/sessions/{Session}` with the account's key and requires:
      - the session on this domain, executing this application's URL;
      - the `X-CX-Session` header, if present, naming the same session;
      - for an answer, live, `Direction=inbound`, and `To`/`From` matching the session's
        destination and caller ID.
      `X-CX-APIKey` is not relied on, because which key it carries is undocumented. A lookup
      that fails is thrown, never refused.
    - **Answer:** admission and `answer_requested` commit first; then
      `<Dial action method=POST timeout=30><Sip username password>` to the frozen room.
      - Refusals are `<Reject reason="rejected|busy"/>`.
      - A deferral, or a request Cloudonix cannot be asked about right now, is
        `<Reject reason="congestion"/>` (a documented SIP 500), rather than an HTTP error whose
        handling is undocumented.
      - A subscriber's or API-placed call, or one already over, is rejected.
    - **Dial action:** `completed` settles answered and ended; `busy`, `no-answer`, `canceled` or
      `failed` settles never connected. It is answered with `<Hangup/>`.
    - **Bodies:** JSON bodies are read as top-level scalars only (`SessionData` skipped), bounded
      and prototype-safe (`parseCarrierJsonScalars`).
    - **Import, dashboard and API docs:**
      - Import takes the domain and API key (as a password field).
      - Both routes are documented in OpenAPI.
      - Matrix: Cloudonix `webhookAuthentication`, `numberImport`, `numberProvisioning`,
        `inboundVoice` and `voiceStatusCallbacks` are implemented. Cost stays unavailable (no
        price API).
    - **Certification owed:**
      - The session object's `url` holds the application URL, `direction` is `Inbound`,
        `destination` and `callerId` are digits, and `endTime` is null while live.
      - The request's `Session` equals the session token.
      - The domain API key can read sessions.
      - The JSON versus form body on POST.
      - `<Sip>` digest to LiveKit over TCP.
      - `<Reject>` first is unbilled.
      - DNID `dnid` digits versus `+`.
      - An exact DNID takes precedence over a pattern.
      - The application list answers 404 when empty.
  - [x] Outbound through the domain's auto alias (migration 0134). The owner's decision
    (2026-09-29): do as Vapi and Retell do.
    - **LiveKit half:** dials `<alias>.sip.cloudonix.net` over TCP with no digest credential.
      The alias is the domain's single active `auto` alias, read from `GET …/domains/{domain}`
      on every pass. Two auto aliases, or a malformed one, fail closed; none is
      `cloudonix_inbound_alias_absent` (the customer's step).
    - **Carrier half:** nothing is created at Cloudonix.
    - **Risk accepted, and contained:** the alias admits PSTN calls on the customer's domain by
      itself.
      - It is never stored by Acalys; the spec's address is resolved per pass, so the alias is in
        no revision or binding row (tested).
      - It is never logged or returned. It lives only in the LiveKit trunk's configuration.
    - **Customer step:** enable "Allow border-to-border calls" and "Redirect unknown destination
      to border" in the domain settings. These are set only in Cloudonix's cockpit, so Acalys
      cannot read them; the dashboard hint says so.
    - **Database:** the ready-evidence rule (0108) now exempts Cloudonix, and only Cloudonix,
      from carrier trunk and credential ids. Every other clause is kept exactly.
    - **Teardown:** removes only LiveKit's trunk. Transfers by REFER are refused; dial transfers
      work.
    - **Matrix:** Cloudonix `sipTermination` and `outboundVoice` are implemented.
    - **Certification owed:**
      - The domain object's `aliases[].type == "auto"` shape.
      - TCP versus UDP to the alias.
      - Caller ID presented from LiveKit's `From`.
      - A call is refused without the two domain settings.
      - Whether an alias can be regenerated to rotate it.
- [x] Asterisk track (a customer's own Asterisk or other SIP PBX).

  **Integration decision (2026-09-29).**
  - Dograh drives Asterisk through ARI (a persistent Stasis WebSocket per PBX) with
    `externalMedia` WebSocket audio. That media path is rejected.
  - Vapi, Retell, LiveKit's own guides and FreePBX users connect Asterisk as a plain PJSIP SIP
    trunk: the PBX dials the platform's SIP host, the platform dials the PBX, authenticated by
    address and/or digest. Acalys does the same, on the trunk-first core. No ARI.

  Slices:
  - [x] Connections and validation.
    - **Credentials v1:**
      - `host`, `port`, `transport` (udp, tcp or tls): where LiveKit sends outbound calls.
      - `signallingAddresses`: public IPv4 addresses, or ranges no wider than /24 written by their
        network address. LiveKit accepts the PBX's calls only from these.
      - `inboundUsername`/`inboundPassword`: the digest the PBX presents to LiveKit.
      - `outboundUsername`/`outboundPassword`: the digest LiveKit presents to the PBX.
      - Passwords are at least 16 characters with mixed case and a digit, and the two must
        differ. The account identifier is the host.
    - **Validation:** there is no API to probe, so what is verified is network safety.
      - The host must be a public DNS name or IPv4 address and must resolve only to public
        addresses (the tool-egress rule `isForbiddenLiteralHost`). A name resolving to a
        private, loopback, link-local or metadata address is an authoritative rejection, since
        Acalys' media plane would dial it.
      - An unresolvable name is inconclusive.
      - The digests can only be proved by a call (certification).
  - [x] Inbound (migration 0135).
    - **Trust:** address trunks accept a customer trust key, `pbx:<account id>`. Such a trunk
      trusts the connection's declared addresses and its inbound digest, both read from the
      decrypted account; the password reaches only LiveKit. The account's secret version stands
      in for the password in the revision, so a rotation re-applies. Because no readback can
      show a password, the trunk is rewritten whenever its revision is not the one LiveKit was
      observed to hold.
    - **Bug fixed:** a revision change on a `ready` address trunk wrote `desired_revision` while
      the row stayed `ready`, which the evidence rule refuses. The pass now leaves `ready` until
      it has written and read back. Carrier trunks were exposed too, whenever a published
      address list changed.
    - **Admission** is trunk-first, as for Exotel, with two differences:
      - A PBX declares no numbering region, so only international numbers are read (with or
        without `+`). An extension like `8000` is refused (`dialled_number_unreadable`).
      - Registrations are scoped to the connection's own account, so one customer's PBX can
        never reach another customer's number (`number_unknown`).
    - **Numbers:** the carrier half of a number is ready by construction
      (`routedByCustomer`), since the customer's dialplan routes it and Acalys writes nothing
      there. Release has nothing to undo. Registry: customer-routed providers count as having a
      routing path.
    - **Import and dashboard:**
      - Import takes all eight connection fields (both passwords write-only in OpenAPI). The
        "different passwords" rule is restated on the import schema, because inline credentials
        are stored without re-parsing.
      - Dashboard fields gained value kinds: `port` (sent as a number) and `addressList` (split
        on commas and spaces).
    - **Owed:** show the organization's Acalys SIP host (and Exotel's trunk SID) in the
      dashboard. Neither is exposed by the API yet, and the customer's dialplan and flow need
      them.
    - **Matrix:** Asterisk `numberImport`, `numberProvisioning` and `inboundVoice` are
      implemented.
    - **Certification owed:**
      - An Asterisk PJSIP `outbound_auth` answers LiveKit's challenge on an address-plus-digest
        trunk.
      - `sip.trunkPhoneNumber` carries the E.164 the dialplan sends.
      - TLS, TCP and UDP from Asterisk to LiveKit.
  - [x] Outbound (migration 0136).
    - **LiveKit half:** dials `host:port` over the declared transport (TLS is now supported for
      LiveKit outbound trunks) with the connection's outbound digest. Nothing is created at the
      PBX. The binding records the marker `customer-pbx`, and, like Cloudonix, is exempt from
      the carrier trunk and credential ids in the ready evidence (one rule, both providers).
    - **Host re-check:** every pass re-resolves the host and requires public addresses only. A
      name that has turned inward stops the binding (`pbx_host_not_public`, not retryable); an
      unresolvable one is retried (`pbx_host_unresolvable`). The customer controls the DNS, so
      validation at creation is not enough.
    - **Rotation:** the connection's secret version is folded into the revision, so a rotated
      outbound password is written to LiveKit even though no readback could show it.
    - **Registry:** a PBX counts as having SIP termination (its connection is the termination).
    - **Teardown:** removes only LiveKit's trunk.
    - **Matrix:** Asterisk `sipTermination` and `outboundVoice` are implemented.
    - **Certification owed:**
      - LiveKit's digest is accepted by a PJSIP endpoint over UDP, TCP and TLS.
      - Caller ID as sent in `From`.
      - A PBX behind NAT (media addresses).
- [ ] Vonage voice (`api.nexmo.com` Applications and Voice APIs, `rest.nexmo.com` Numbers API,
  basic auth with the API key and secret).

  **Integration decision (2026-09-29, owner-approved).** Researched Dograh, Vonage's NCCO,
  webhook, Applications, Numbers and SIP documentation, Vapi's import and Retell's guide.
  - **Inbound: room-token model on an owned Voice application, address-trusted media.**
    - NCCO `connect` to a SIP endpoint has no digest credential (only `uri`, `headers`,
      `standardHeaders`), so it cannot answer LiveKit's digest challenge.
    - The answer NCCO therefore dials `sip:<room-token>@<org LiveKit host>` and LiveKit trusts
      Vonage by source address: the Vobiz shape (`inboundSignalling`, `room_token`).
    - Vonage publishes primary subnets `216.147.0.0/18` and `168.100.64.0/18` (read from a search
      snippet; the support article returned 403). They are shared by every Vonage customer, so
      the per-call room token is the only gate; the owner accepted this.
    - Follow-ups this decision pulls in: CIDR support in the address-trust code, the list marked
      unverified until certification, and ending stray SIP participants in rooms no call froze.
  - **Webhooks** are signed: an HS256 JWT in `Authorization: Bearer`, keyed by the account's
    signature secret, claims `iss: "Vonage"`, `api_key`, `application_id`, `iat`, `jti` and
    `payload_hash` (SHA-256 of the body). Vonage documents no replay protection beyond `iat`.
  - **Outbound: LiveKit dials the customer's own Vonage SIP trunk** (Retell's approach). Vonage
    creates trunks only in its dashboard, so the customer makes one (domain, digest credential,
    a number as caller ID) and Acalys stores what LiveKit needs: `<domain>.sip-<us|eu|ap>.vonage.com`
    with digest. Rejected: `POST /v1/calls` (Vonage dials, then connects to SIP), because the
    SIP leg would arrive at LiveKit as an inbound call for an outbound one.
  - **Cost:** the `completed` event and `GET /v1/calls/{uuid}` carry `price`, `rate` and
    `duration`. The GET needs the Voice API JWT (RS256, the application's private key).

  Slices:
  - [x] Accounts and credential validation.
    - **Credentials v1:** `{apiKey, apiSecret, signatureSecret, sipTrunk?}`. `sipTrunk` is
      `{domain, region, username, password}`, required only to place outbound calls. The domain is
      5-32 lower-case letters, digits and dashes and the region an enum, so the dialled host is a
      fixed suffix plus validated parts and cannot aim LiveKit anywhere else. The password follows
      Vonage's own rule (12-64 characters, digit, lower and upper case). The API key is the
      account identifier.
    - **Probe:** `GET /v2/applications?page_size=1` with basic auth; a 200 list envelope proves
      the key and secret. The signature secret and trunk credential have no read-back, so they
      are validated by shape only.
  - [x] Voice application, numbers and inbound calls (migration 0137).
    - **Application (`vonage-app.v1`):** one per account, named `acalys-<id>`, created with
      `POST /v2/applications`.
      - Settings: voice capability with answer and event URLs at Acalys' routes (POST), signed
        callbacks on, no fallback answer URL.
      - Vonage has no name filter, so every page is read and only the exact name claims; a scan
        that cannot finish fails closed and two owned applications are ambiguity.
      - `PUT` is a full replacement, so it sends the name and capabilities only.
      - The one-time private key in the create response is never read: Acalys makes no Voice API
        call that needs an application JWT, so there is no key to store or leak.
    - **Numbers:** the Numbers API (`rest.nexmo.com`). A number is linked with a form-encoded
      `POST /number/update` (`app_id`, `voiceCallbackType=app`, `voiceCallbackValue`) and its
      country, which the record carries as `<country>:<msisdn>`. Vonage answers 200 to a refused
      update, so success is `error-code` `"200"`. A number forwarding to a SIP URI or phone names
      no application, and routing it to Acalys replaces the forwarding. `ProviderApi` gained a
      `form` body option for this.
    - **Authentication (`signed_body`, with a new `variant` naming the route):**
      - The JWT must be HS256 exactly, `iss` `Vonage`, `api_key` this account's, `iat` within
        10 minutes either way, and `exp` (if any) not past.
      - `payload_hash` is required and must equal the SHA-256 of the exact bytes received;
        without it a token seen once could carry any body.
      - The route names the kind (answer, event, dial). Bodies are read as top-level scalars only.
    - **Call identity is the conversation.** The caller's leg and the leg Acalys' NCCO connects
      into LiveKit have different `uuid`s and share a `conversation_uuid`, which is on every
      route. It is the provider call id, so no lookup is needed to credit the connect leg to the
      caller's call.
    - **Answer:** admission and `answer_requested` commit first (and only with the address
      trunk ready, checked before and on the frozen binding); then an NCCO `connect` to
      `sip:<room>@<LiveKit host>;transport=tcp` with no credential, `from` the number that was
      called (Vonage rejects a `from` that is not the account's), `timeout` 30, and the leg's
      events sent to the dial route.
    - **Refusals and deferrals.** NCCO has no reject action and Vonage drops a call it gets no
      NCCO for. A refusal is `403` (dropped unanswered) and a deferral `503` (Vonage retries 429,
      503 and 504 only). Busy versus rejected cannot be signalled.
    - **Settlement:** the dial route settles answered (`answered`, or `completed` with a positive
      duration) or never connected (`unanswered`, `timeout`, `busy`, `cancelled`, `rejected`,
      `failed`). The event route ends the call from the caller's `completed`, connected only when
      it ran.
    - **Media:** LiveKit trusts Vonage's ranges through the address trunk (`carrier:vonage`,
      `216.147.0.0/18` and `168.100.64.0/18`).
    - **Import, dashboard and API docs:** import takes the API key, secret and signature secret
      (the old hand-written form lacked the last; Vonage now uses the declared-fields form). The
      routes are documented in OpenAPI. Matrix: `webhookAuthentication`, `numberImport`,
      `numberProvisioning`, `inboundVoice` and `voiceStatusCallbacks` are implemented.
    - **Known limit:** NCCO `connect` caps a call at 7200 seconds.
    - **Certification owed:**
      - The JWT's `payload_hash` is the lower-case hex SHA-256 of the raw body, and is always
        sent on POSTs. Whether `application_id` is always in the JWT (then
        `eventsNameApplication` can be turned on).
      - `app_id: ""` detaches a number, and `/number/update` accepts `app_id` with the callback
        fields.
      - The answer webhook's field names for `to`, `from` and `conversation_uuid` on a POST body.
      - A `403` from the answer URL drops the call unanswered and unbilled.
      - `from` set to the called number is accepted on the connect; the leg's SIP `From`.
      - The connect leg reports `answered` with the caller's `conversation_uuid`, and the caller's
        `completed` carries `duration`.
      - `Numbers` list with `pattern` and `search_pattern=1` matches by digits without `+`.
  - [x] Outbound through the customer's SIP trunk (migration 0138).
    - **Shape.** The customer creates a SIP trunk in Vonage's dashboard (there is no API for it),
      with a digest credential and a Vonage number as caller ID, and declares it on the account as
      `sipTrunk {domain, region, username, password}`. LiveKit dials
      `<domain>.sip-<region>.vonage.com:5060` over TCP with that digest. Nothing is created at
      Vonage.
    - **Same pass as a PBX.** The Asterisk pass became a shared customer-trunk pass
      (`applyCustomerTrunkLocked`): only LiveKit's trunk is converged, the account's secret version
      is folded into the revision so a rotated password is always written, and teardown removes
      only LiveKit's trunk.
    - **No SSRF surface.** The host is a fixed suffix around a validated domain and region
      (`vonageTrunkTarget`), so no credential can point LiveKit anywhere but a Vonage endpoint;
      no DNS check is needed, unlike a PBX.
    - **No trunk declared.** The binding fails with `vonage_sip_trunk_required` (not retryable
      by itself); the periodic sweep heals it once the account is rotated with a trunk.
    - **Binding marker.** `customer-vonage`; its `ready` rests on the LiveKit trunk alone.
    - **Owed.** The dashboard has no account management yet, so the trunk is declared through
      the provider-accounts API (or inline on import). It joins slice 6 (account management).
    - **Certification owed:**
      - The trunk's digest realm and username as Vonage expects them, and that the caller ID must
        be a number attached to the trunk.
      - TCP on 5060 accepted, and whether TLS on 5061 (with SRTP) works from LiveKit.
      - The `From` and `To` formats Vonage accepts (E.164 with or without `+`).
      - Whether the trunk's ACL, if the customer set one, blocks LiveKit's addresses.
  - [x] Cost, from the events (no migration; Vonage joins Telnyx as a reported-cost carrier).
    - **Source.** A leg's `completed` event carries its `price` (with `duration`). The caller's leg
      arrives on the event route and the leg into LiveKit on the connect route; each is kept once
      per leg (`call_carrier_cost_parts`, keyed by the event's leg `uuid`) and the call's price is
      their sum, settled 5 minutes after it ends. No leg ever reporting is `price_never_published`.
      A settled price is final; a late leg is kept as evidence only.
    - **Why events, not `GET /v1/calls/{uuid}`.** Both carry `price`, but the GET needs a Voice API
      JWT signed with the application's private key, which Acalys deliberately never keeps. The
      events are already signed and bound to their bodies.
    - **Currency.** The event has a bare `price`. Vonage's API documentation states its amounts in
      euros, so every price is recorded as `EUR` (`VONAGE_PRICE_CURRENCY`). A price that is not a
      plain non-negative decimal (`free`, `-1`, `1e-7`) is never kept.
    - **Outbound cost stays unavailable** (`no_carrier_call_id`): calls through the customer's SIP
      trunk send Acalys no events, and Vonage's trunk CDRs are a separate Reports API.
    - **Certification owed:** `price` is present on both legs' `completed` events and is in euros
      on the account's real calls (a differently-billed account would mislabel its cost); the SIP
      leg to LiveKit is billed, and at what rate.
  - **Certification owed:**
    - The signature secret verifies a real signed callback, and `signed_callbacks` can be set on
      an application by the API.
    - Vonage's current signalling subnets (the list above is unverified).
    - Vonage's INVITE to the NCCO's SIP URI comes from those subnets, and LiveKit's address trunk
      accepts it.
    - The digest realm and username Vonage expects on a trunk, and the caller ID rules.
- [x] T6 hardening (2026-09-30).
  - **Stray SIP participants** are ended with the refusal (see the address-trusted trunks above).
  - **Customer-side SIP details in the dashboard.** A number's `telephony.routing` (GET and list;
    documented in OpenAPI, which now also describes `telephony`) carries `sipHost` (the host of the
    number's own SIP binding) and `trunkSid` (the remote id of Exotel's owned trunk), only for
    carriers that deliver calls as SIP (a customer's PBX, Exotel). The number's detail page shows
    them read-only with what to do with them. Identifiers only; one query per kind of fact for a
    whole list.
  - **Was blocked, since done:** refusing +91 numbers on non-India media projects needed project regions,
    which were not modelled yet (see India media anchoring). [Now done: see "India media anchoring enforced".] Telnyx usage report (slice 5c) needs a
    captured sample from a real account (`npm run telnyx:certify`), which does not exist yet.
- [x] Certification kits (2026-09-30). One campaign, `docs/CARRIER_CERTIFICATION.md`: common
  set-up, per-carrier live-call steps named after each ledger "certification owed" item, evidence
  queries and failure signatures. `npm run carrier:certify -- <carrier>` (vonage, plivo, vobiz,
  exotel, cloudonix, asterisk) is the read-only API pass: credential shape and probe, the owned
  application's drift, the test number's voice/diversion/routing state, plus Vonage's trunk
  endpoint and Cloudonix's alias. It reads credentials from a file, prints no credential, number,
  address or carrier id, and changes nothing. Telnyx keeps `npm run telnyx:certify`.
  The live campaign itself has not been run.
- [ ] Vonage voice certification.
- [ ] Exotel India voice and SIP certification, including India PSTN regulatory acceptance.
- [ ] Plivo based on customer demand.
- [ ] BYO SIP/Asterisk track.
- [x] India media anchoring enforced (2026-09-30).
  - **Region.** A LiveKit project states where its media servers are: `in`, `us`, `eu`, `ap` or
    `other`, as an optional non-secret `region` on an organization's LiveKit credential (closed list,
    checked when it is saved: `LIVEKIT_MEDIA_REGION_INVALID`), and `LIVEKIT_MEDIA_REGION` for the
    platform project. Unstated is `null`, never assumed.
  - **Rule.** An Indian number (+91) is carried only by a project in `in`. Provisioning refuses it
    before the SIP half is built (`media_region_not_india`, not retryable; the number becomes
    `requires_setup` with that code and the dashboard says what to do), and an outbound call to or
    from an Indian number is refused before any trunk is asked for (`OUTBOUND_INDIA_MEDIA_REGION`),
    on the project the session froze.
  - **Tests** declare the platform project Indian (`tests/setup-env.ts`) so the India-number suites
    exercise their own behaviour; the rule is tested with an organization project elsewhere.
- [x] Provider account management and health (2026-09-30).
  - **API.** `GET /dashboard/v1/telephony/provider-accounts/health` returns, per account, its numbers
    by carrier state, the owned application, the outbound LiveKit trunk and the inbound address
    trunk (worst status). Four queries however many accounts; Acalys' own records only (no carrier
    is called), closed codes only. OpenAPI documents it and now lists every carrier in the
    account `provider` enum (it said `twilio`). Rotating an account now also asks every live
    outbound binding to converge, so a newly declared Vonage SIP trunk or a changed PBX host applies
    at once instead of at the next sweep.
  - **Dashboard.** A "Provider accounts" button on the Phone Numbers page shows each account with a
    health chip and plain-language items (credentials, numbers, carrier setup, inbound media,
    outbound), with "Check credentials" (the existing rate-limited probe), "Replace credentials"
    and "Delete account" (two-step; refused while numbers use it). Replacement is whole (stored
    secrets are never shown, so every field is entered again) and includes Vonage's optional SIP
    trunk group, sent only when complete. Every failure code has a sentence; an unknown code falls
    back to a generic one and is never shown raw.
  - **Add account.** An account can be created without importing a number: a dialog offers only
    the carriers the server offers for registration (the import dialog's gate), the carrier checks the
    credentials first, and a rejection stores nothing. Health also carries `outboundTrunkDeclared`
    (a yes or no, decrypted server-side, for Vonage), so an inbound-only account is told how to add
    outbound, without alarm.
  - **Not done.** Alerts on health (T8). Not yet looked at in a browser: covered by behaviour tests.

### T7 — Messaging and number lifecycle

- [ ] Number search, purchase/import, assignment, release, and porting states.
  - [x] Slice 1, number lifecycle (2026-10-02). Unticked parent: search and purchase are slice 5,
    porting is out of scope. See "T7 design" below for the state list.
    - **Database (0139).** `phone_numbers.lifecycle` is a STORED generated column over the row
      (`connecting`, `active`, `action_required`, `failing`, `releasing`, `release_blocked`,
      `released`, `unmanaged`; deletion outranks carrier status). `release_failure_code` and
      `release_failure_retryable` exist only on an unfinished release (CHECK). An AFTER trigger
      writes every change into `phone_number_lifecycle_transitions`; a constraint trigger keeps
      `released` terminal and lets `releasing` reach only `released`.
    - **Events.** Changed from the design: the trigger does not write the outbox (that would
      break the single typed writer and its test). The telephony worker relays transitions
      (`SKIP LOCKED`, marked relayed in the same transaction) into `phone_number.lifecycle_changed`
      (customer-visible, owner decision) plus an audit row. Payload: `{id, from, to, code, sequence,
      occurredAt}`, with no number text.
    - **Release.** The teardown worker records why an attempt did not finish (closed codes; a
      `:detail` suffix is folded in). A non-retryable failure is `release_blocked`, which used to be a
      dead letter nobody could see. `POST /phone-numbers/{id}/release-retry` (only when blocked, and
      only without a live teardown job) and replacing the account's credentials both queue a new
      attempt.
    - **API and dashboard.** `lifecycle` and `release` are on every number. A `lifecycle=` list filter
      (comma list; `released` is refused); the default list is unchanged, so existing fields and the
      frontend's `telephony` block are untouched. The Phone Numbers list shows a lifecycle dot per
      number and a "Being released" section (only when one exists) that says what callers hear,
      why, and offers "Retry release".
    - **Tests.** Unit (schema filter, presenter keys, migration contract, code folding), integration
      (`livekit-sip-provisioning`: full journey, relay idempotency, refusals, DB invariants;
      `telephony-provider-accounts`: credential replacement requeues once), frontend behaviour
      (`ReleasingNumbers`). Re-run green: phone-number-management, phone-number-routing,
      provider-account-health, outbound-trunk-bindings, outbound-calling, carrier-application,
      outbound-trunk-reconciler, provider-account-migration.
    - **Not done.** Not yet looked at in a browser. `suspended` waits on an operator role (T8).
- [ ] SMS/MMS send, receive, delivery events, opt-out enforcement, and country compliance.
  Owner scope (2026-10-02): SMS only (no MMS), Twilio first, a send API and an SMS Tool, platform
  STOP/HELP, a durable log, a per-organization cap; 10DLC/DLT registration is the customer's.
  Unticked parent: SMS on carriers other than Twilio is not built, and nothing here is certified.
  - [x] Slice 4a, SMS platform on Twilio (2026-10-02).
    - **Policy (0143).** `sms_enabled` (off by default, operator CLI `--sms on`) and
      `sms_daily_cap` (default 100/UTC day, `--sms-daily`) on the outbound policy. Destination rules
      are the outbound ones (emergency, blocked ranges, country allowlist), under the policy lock.
    - **Send.** `POST /dashboard/v1/messages` (phone_number:write, Idempotency-Key required): number
      is Twilio with SMS on, recipient not opted out, policy, then a `requested` row is committed
      before Twilio is asked. The real `TwilioMessagingAdapter` (`ProviderApi`, Basic auth) reports
      accepted / refused (4xx incl. 429, with Twilio's numeric code only; `ProviderApiError.carrierCode`)
      / unknown (no answer, 408, 5xx). Unknown is `outcome_unknown` and is never re-sent; the
      StatusCallback names the row (`/carrier/twilio/sms-status/{number}/{message}`) and settles it.
    - **Log.** `sms_messages`: monotonic, final states by trigger; identity and content immutable;
      body cleared after `SMS_BODY_RETENTION_DAYS` (default 90, transcript-class) by the telephony
      worker, the row kept. Closed `failureCode` beside Twilio's numeric `carrierErrorCode`.
    - **Opt-out.** Per organization and recipient (`sms_recipient_consents`): whole-message
      STOP/STOPALL/UNSUBSCRIBE/CANCEL/END/QUIT/OPTOUT/REVOKE out, START/YES/UNSTOP in, and Twilio
      21610 refusals. Checked before every send. Acalys sends no replies; Twilio's own stay on.
    - **Inbound.** `/carrier/twilio/sms/{number}`, authenticated like voice (path registration,
      configured URL, constant-time signature, signing account = registration's); recorded once per
      MessageSid; empty TwiML. Only for numbers with SMS on.
    - **Number routing.** `smsUrl` is set only while SMS is on and cleared only when it is Acalys'
      own (`carrier_owned_sms_url` evidence); a vendor's SMS route is never touched. Deliberately
      outside the voice revision, so texts never make calls not-ready. Toggling SMS re-converges
      without returning the number to `pending`.
    - **Events.** `sms_message.status_changed`, `sms_message.received` (customer-visible; ids, state,
      codes, keyword intent; never numbers or text). Capability `sms` implemented for Twilio.
    - **Tests.** Unit (keywords, vocabulary, real adapter on a fake fetch, SMS route spec, schema,
      0143 contract); integration `sms-messaging` (real adapter on `tests/helpers/fake-twilio-messaging.ts`:
      off/disabled/emergency send nothing, idempotent once, monotonic reports, forged report 403,
      lost answer never re-sent, 21610 opt-out, STOP/START, dedupe, events carry no PII, cap,
      retention) and `livekit-sip-provisioning` (SMS route set, given back, vendor's untouched, release).
      Re-run green: phone-number-management, provider-credentials, carrier-webhook, worker-health-probes.
    - **Certification owed.** Twilio: a real send and delivery report, inbound STOP with Twilio
      Advanced Opt-Out on and off, a 10DLC-unregistered sender's 30034, and that the SmsUrl update
      does not disturb an existing Messaging Service binding on the number.
  - [x] Slice 4b, SMS Tool, dashboard and cost (2026-10-03).
    - **Tool.** `sms` resolves as an in-call control. Recipient, as on Vapi and Retell (owner decision
      2026-10-03, replacing "caller only"): the Tool's preset `toNumber` (a fixed E.164 or a template
      such as `{{customer.number}}`; it overrides the model), else a `to` the model gives, else the
      Call's customer. A malformed preset (`sms_to_number_invalid`) or `fromNumber` is unresolvable.
      Because a caller can talk a model into naming a number, every recipient passes opt-out, the
      outbound destination rules (emergency, blocked ranges, allowlist; the sender itself refused),
      the daily cap and 3 per Call. A web call can text only a named recipient from a named sender.
      The sender is an organization Twilio number with SMS on, as on Vapi (SMS is Twilio-only there). The
      model writes the text unless the Tool fixes it (a template; then no arguments). Fenced by the
      execution lease, idempotent per tool call (`tool:<call>:<toolCallId>`), at most 3 per Call
      (`MAX_SMS_PER_CALL`), the same opt-out/policy/cap as the API. Speech waits for the result; an
      unknown outcome tells the model "may already have been sent; do not send again".
    - **Cost (0145).** The telephony worker reads Twilio's `price`/`price_unit` from the message
      record once a message settles (backoff 2 min to 6 h, 14 looks), parsed without floating point;
      `unavailable` when Twilio never prices it or no longer has it, never a guessed or zero price;
      final once priced (trigger). Presented as `price {state, micros, currency}`.
    - **Dashboard.** The SMS Tool editor's sender is a real picker (Twilio numbers with SMS on, or
      the number on the call), a "To Phone Number (Preset)" field (number or template, flagged when
      neither); a number with SMS on shows "Recent texts" with plain-language states,
      failure sentences, cleared bodies and cost.
    - **Tests.** Unit `runtime-sms` (12: arguments, fixed text, every outcome told truthfully, bad
      arguments, web calls), price parsing and lookup, 0145 contract; integration
      `livekit-sip-transport` (sendForCall on a real lease-holding session: recipient, once per tool
      call, limit 3, stale lease, opted out), `runtime-tool-resolution` (resolution and refusals),
      `sms-messaging` (pricing sweep); frontend `SmsTool` (6+1).
    - **Not done.** Not looked at in a browser. Other carriers' SMS.
  - [x] SMS foundation phase 1, a provider-neutral core (2026-10-03). Design and "how to add a
    provider": `docs/SMS_PROVIDER_ARCHITECTURE.md`. Behaviour on Twilio unchanged (same routes,
    signatures, callback URLs, idempotency keys, opt-out, prices).
    - **Contract.** `SmsProviderAdapter` + normalized types (`sms-domain.ts`); `SmsProviderRegistry`
      (unregistered provider = `SMS_PROVIDER_NOT_IMPLEMENTED`). `MessagingService`, pricing and webhook
      ingress (`MessagingIngressService`, replacing `TwilioMessagingAuthService`) import no provider.
      Twilio moved to `messaging/providers/twilio/` (client, vocabulary, adapter, webhook controller).
    - **Capabilities.** Per provider × country × sender class, with certification and evidence. Twilio:
      US long code/10DLC and toll-free implemented (fake-tested), any other country's long code/toll-free
      kept as before (`registrationType: unknown`), US short codes and every Indian sender not
      implemented, no MMS. Phone numbers gate the SMS switch on it and present `smsCapability`; the
      dashboard toggle and SMS Tool sender list read it instead of `provider === "twilio"`.
    - **Endpoints (0146).** `messaging_endpoints` (e164 / short_code / alphanumeric; phone number
      optional; country required when not a number), projected from `phone_numbers.sms_enabled` by
      trigger and backfilled idempotently. `sms_messages` gains `endpoint_id` (immutable; filled from the
      number for old-style writers) and `provider_error_code`; `phone_number_id` nullable with a
      sender check; provider, provider message id and sending-address checks no longer name Twilio;
      `NOT sms_enabled OR provider = 'twilio'` removed from `phone_numbers_registration_check`;
      `carrier_owned_sms_url` is any https URL. Additive only; next free migration 0147.
    - **Edge rate limit.** `/carrier/<provider>/*` counts against its own per-provider, per-address
      bucket (`CARRIER_WEBHOOK_RATE_LIMIT_MAX`, default 6000/min) instead of the 300/min browser bucket.
    - **Tests.** Unit `sms-provider-foundation` (19: capability engine, Twilio table, registry, Twilio
      adapter contract incl. signatures/parsing/send/price, boundary with mutation-checked import scan,
      fake provider never in `src/`), `rate-limit` (+3), 0146 contract (4); integration
      `sms-provider-foundation` (12: a test-only fake provider driving send/refusals/unknown
      outcome/opt-out across providers/delivery/inbound/pricing; endpoint projection, shape checks,
      cross-tenant FKs, immutability), `edge-rate-limit` (+1, real Redis); existing SMS suites unchanged
      in substance; frontend `PhoneNumberDetail` (+2), `SmsTool`.
    - **Not done (by scope).** Other providers' SMS, India DLT, Exotel SMS, 10DLC/TFV workflows,
      short-code/alphanumeric endpoint management API, MMS, SMS Assistant conversations, failover.
      The registration modal still offers SMS from the catalogue flag (no number's country yet); the
      API refuses an unsupported country with `PHONE_NUMBER_CAPABILITY_UNAVAILABLE`.
  - [x] SMS phase 2, consent ledger (2A) and compliance + registration foundation (2B) (2026-10-03).
    Design: `docs/SMS_CONSENT_AND_COMPLIANCE.md`. Twilio behaviour unchanged; no provider API called.
    - **Ledger (0147).** `messaging_consent_events`, append-only per organization + recipient (no
      provider/account/sender in the key), purpose-scoped, evidence by reference, DB-enforced
      actor/source, no update/delete, recipient events never supersedable. `sms_recipient_consents`
      kept as a trigger-maintained projection (guarded: only ledger events can write it), backfilled.
    - **Inbound.** Normalized system keywords (NFKC, Unicode spaces, edge punctuation); conservative
      deterministic free-text revocation (definite → `revoked`/`inbound_free_text`; uncertain →
      internal `sms_message.revocation_uncertain`, nothing changed); HELP recognized, no reply; all in
      the inbound transaction before any consumer.
    - **Compliance.** `MessagingComplianceEngine` (pure, fail-closed) + `JurisdictionPolicyRegistry`
      (versioned, effective-dated) with Default, US and India skeleton policies (legacy-compatible;
      registration gated only when the customer links one). One gate in `MessagingService.send` for
      API and SMS Tool, at admission and again at dispatch; STOP-vs-send serialized by a per-recipient
      advisory lock; every decision recorded (`messaging_compliance_decisions`). Optional API `purpose`.
    - **Registrations.** Generic lifecycle for US A2P brand/campaign, toll-free, short code and India
      PE/header/templates/chain; DB-enforced transitions; approval only from a verified source
      (operator CLI `messaging:registration`, `manual_verified`; later `provider_api`); tenant-safe
      endpoint links by composite FK.
    - **API/dashboard.** Consent state/history/record, registrations, endpoint readiness; phone number
      shows "Messaging compliance" (never "compliant").
    - **Not done (by scope).** US 10DLC/TFV submission, Telnyx SMS, India DLT and India SMS provider,
      Tool purpose setting, SMS Assistant, campaigns, metrics (no stack). Next free migration 0148.
  - [x] SMS phase 3A, US policy enforced and US registration (2026-10-03). Design:
    `docs/US_MESSAGING_COMPLIANCE.md`. Sources re-verified 2026-10-03 (ledger in
    `us-policy-sources.ts`); nothing submitted to Twilio for real.
    - **Account model.** Customers' own independent Twilio accounts: Twilio's ISV brand-creation path
      is structurally unavailable (primary profile must be in the same or parent account); brands and
      profiles are discovered (Console-registered); campaigns, sender assignment and toll-free
      verification are written through Twilio's APIs.
    - **Compliance provider.** `MessagingComplianceProvider` + registry; `TwilioMessagingComplianceProvider`
      separate from transport. Typed tables (0148) for profiles, brands, campaigns, TFVs; assignment
      state on endpoint links; an operation journal (lost answers reconciled, never repeated).
    - **Policy.** `us-sms@2026-10-03.1` enforced: 10DLC (brand+campaign+confirmed sender, same account)
      and toll-free (TFV for that number) as separate routes; use case versus purpose; marketing needs
      a recorded grant; revoke-all not in effect. Senders existing at 0148 are graced until
      `SMS_US_REGISTRATION_GRACE_UNTIL` (owner decision pending).
    - **Reconciliation.** Telephony worker tick: status, suspension, removed senders, inbound route intact.
    - **API/dashboard.** `/dashboard/v1/messaging/us/*`; number checklist; US messaging setup page.
    - **Owed.** Live certification (read-only sync first; paid submissions need approval); grace date.
      Next free migration 0149.
  - [x] SMS phase 3B, Telnyx US SMS through the same architecture (2026-10-04). Design:
    `docs/TELNYX_SMS_INTEGRATION.md`. Telnyx docs re-verified 2026-10-04 (source table and conflicts
    in the design doc); nothing submitted to Telnyx for real, no real text sent.
    - **Transport.** `TelnyxSmsProviderAdapter`: Messages API with a per-message webhook URL; Ed25519
      webhooks with the account's existing key (no second credential), five-minute window, receipts by
      signed event id (`messaging_webhook_receipts`); 40300 and `autoresponse_type` STOP feed the one
      ledger. US long code and toll-free only; no MMS, no short codes.
    - **Inbound routing.** Generic `messaging_provider_bindings` (0149): the messaging profile Acalys
      owns per account, converged by name with read-back; a sender sends only once confirmed on it
      (`SMS_ENDPOINT_INBOUND_ROUTE_NOT_READY`). The endpoint projection resets route and grandfathering
      when a sender's provider, account or address changes.
    - **Compliance.** Contract generalized by declared capability (container, brands by API, PIN,
      reference, toll-free identity); Twilio behaviour unchanged. `TelnyxMessagingComplianceProvider`:
      brands drafted here (identity encrypted), sole-proprietor OTP (PIN never stored), campaigns with
      Acalys' `referenceId`, assignment confirmed by read-back, strict approval (MNO_PROVISIONED),
      toll-free verification with the business's contact; per-provider requirements published.
    - **Tests.** Unit (signatures, payloads, sends, profile drift, compliance mapping, boundary,
      migration), integration `telnyx-messaging.e2e.spec.ts` (38) incl. cross-provider STOP both ways,
      dispatch recheck, tenancy; mutations A–Q all caught.
    - **Owed.** Live certification (run-book in the design doc; profile creation and every paid step
      need approval); grace date (unchanged). Next free migration 0150.
  - [x] SMS phase 4A, India DLT domain and policy, no provider (2026-10-05). Design:
    `docs/INDIA_MESSAGING_COMPLIANCE.md`. TRAI sources re-verified 2026-10-05. The Third Amendment 2026
    is recorded as future with no date (Gazette date unverified). Voice-only 140/1600 series are excluded.
    - **Domain.** Migration 0150: PE, Header, versioned structured Content Template (frozen once filed,
      by a trigger), pre-tagged variables, literal whitelisted resources, Consent Template, Telemarketer
      chain and hops, domestic/international routes. All are org- and PE-scoped by foreign key, beside
      the generic registration lifecycle.
    - **Policy.** `in-sms@2026-10-05.1` enforced from 00:00 IST, citing its source ledger; the skeleton
      is superseded. Rules: Header-only, template-only, category, variables and whitelist, explicit
      service consent 7 days, 90-day re-acquisition wait, chain of at most 2, verified route. No
      fallback to any other sender; preferences are left to the Access Provider.
    - **Core.** Generic template renderers, jurisdiction facts gatherers and policy-declared transport
      preflight. The send API takes `{endpointId, template}`; there is a preview endpoint. An allowed
      India send is refused `INDIA_DELIVERY_PROVIDER_REQUIRED` with nothing written or sent.
    - **API/dashboard.** `/dashboard/v1/messaging/india/*`; operator CLI for routes, resources and
      activity; `/phone-numbers/india-messaging` with a structured template editor.
    - **Tests.** `india-messaging-policy.spec.ts` (86 unit) and `india-messaging.e2e.spec.ts` (23
      integration). US, Telnyx and STOP suites are unchanged and passing.
    - **Owed.** India delivery provider (phase 4B), inbound, 127xxx consent seeking, Third Amendment
      activation once its Gazette date is verified. Next free migration 0151.
- [x] Fallback destination semantics (2026-10-02). Before answer: every webhook carrier (2a).
  After answer: wherever cold transfer exists, which is Twilio today (2b). Trunk-first Exotel and
  Asterisk reject before answer and record `fallback_transfer_unsupported` after it. When is the
  fallback used: see 2a "When" and 2b "Trigger". Real-PSTN behaviour is under Certification owed.
  - [x] Slice 2a, forward before answer (2026-10-02).
    - **When.** An admission refused for `number_not_routed`, `route_target_missing`,
      `route_target_unpublished`, `organization_concurrency_exhausted` or
      `concurrency_invariant_missing` (`FALLBACK_ELIGIBLE_REFUSALS`), on a number with a fallback.
      Never for an unknown or unregistered number.
    - **Gate.** Same live gate as a transfer (`reserveTransferTx`): outbound enabled, country allowed,
      blocked ranges, rate, daily minutes. A fallback that is any live Acalys number is skipped
      (`fallback_loop`). If the gate refuses, the caller hears the original refusal, and the code
      (`fallback_not_configured`, `fallback_loop`, `fallback_not_enabled`,
      `fallback_destination_not_allowed`, `fallback_rate_limited`, `fallback_minutes_exhausted`) is
      on the admission.
    - **Once (0140).** Decided in its own transaction after the refusal commits, so the policy lock
      never nests in the concurrency lock. Written on the admission (`fallback_state`,
      destination, time limit) and immutable by trigger; a carrier retry replays the identical
      forward without reserving again. Any failure while deciding returns no forward.
    - **Spend.** A forward reserves `TELEPHONY_FALLBACK_MAX_SECONDS` (default 1800, max 7200 because
      of Vonage) in the outbound usage query, and settles to the carrier's reported duration when the
      caller's terminal status event arrives (`recordCallback`, once, immutable). With no terminal
      event it stays at the cap (fails closed).
    - **Per carrier.** Twilio `<Dial answerOnBridge timeout timeLimit><Number>`; Plivo and Vobiz
      `<Dial timeout timeLimit><Number>`; Cloudonix CXML `<Dial timeout timeLimit><Number>`; Vonage NCCO
      `connect` from the dialled number with `limit`; Telnyx `transfer` with `timeout_secs` and
      `time_limit_secs`, falling back to `reject` when Telnyx does not take it. Trunk-first (Exotel,
      Asterisk) passes `canForward: false` and refuses as before (2b).
    - **Save time.** A fallback that is the number itself, another of the organization's numbers, or a
      blocked range is refused with a field message; the dashboard shows it, and the field says when
      the fallback is used and that it needs outbound calling.
    - **Tests.** Unit (`inbound-forward`, 0140 contract); integration `carrier-webhook` (refusal
      while outbound is off, forward, identical replay, minutes cap, settlement and its immutability,
      cross-tenant loop, save-time refusals), `telnyx-inbound` (forward, refused forward becomes
      reject), `vonage-inbound` (NCCO from the dialled number, replay); frontend detail error.
      Re-run green: plivo, vobiz, cloudonix, asterisk inbound, trunk-first-admission,
      inbound-admission, outbound-calling, phone-number-management.
    - **Certification owed.** For each carrier, with a real number and a phone: does the forward
      ring, does the caller hear ringback, what caller ID the fallback sees (Twilio/Plivo/Vobiz/
      Cloudonix are left at the carrier default, Vonage and Telnyx use the dialled number), is the
      time limit enforced, and does the caller's terminal status carry a duration that settles the
      reservation. Cloudonix CXML `<Dial>` `timeout`/`timeLimit` support is assumed from its
      TwiML-shaped dialect and not confirmed in its docs.
  - [x] Slice 2b, after answer (2026-10-02; owner decisions in memory).
    - **Trigger.** The caller was answered and the bridge never reached `active` (durable admission
      state `answered`/`provisioning`). A crash mid-conversation still ends the call.
    - **Two paths.** (1) A worker that fails while starting calls
      `CallTransferService.transferToNumberFallback` before it settles the bridge and releases the
      room. (2) With no worker in the room after `TELEPHONY_FALLBACK_NO_WORKER_SECONDS` (default 15,
      5-60), the telephony maintenance worker does it with `requireNoWorker`, then settles the bridge
      as failed (`no_worker_fallback_transferred` / `_failed`), which ends the Call and lets the media
      release sweep remove the room. Numbers without a fallback keep the 120 s settle.
    - **Authority.** No Tool and possibly no live lease, so the authority is durable state under the
      session row lock that `attachSipDispatch` also takes. A worker arriving after the hand-off gets
      `SipRoomHandedOffError`, which (unlike `SipRoomNotAdmittedError`) leaves the room alone.
    - **How.** A blind REFER to `tel:<fallback>` of the caller's SIP leg (`sipCaller`: the one SIP
      participant Acalys did not dial; ambiguity refuses). Same gate as a transfer (allowlist, blocked
      ranges, rate; a REFER reserves no minutes, as for Tool transfers), never to a number on Acalys,
      only where the carrier has `coldTransfer`.
    - **Record (0141).** `call_transfers.source = 'number_fallback'`, no Tool, refer-only, one per Call
      (unique index), recorded even when refused (`fallback_not_enabled`, `fallback_loop`,
      `fallback_transfer_unsupported`, `fallback_caller_unknown`, `fallback_<sip outcome>` …).
    - **Tests.** `livekit-sip-transport` on the real admission and session path: sweep hand-off ends
      the Call and turns a late worker away; no double transfer; an attached worker and a caller still
      within the wait are left alone; policy refusal recorded and the call still ended; worker-exit
      path and a refused REFER; database invariants. Unit: 0141 contract. Re-run green: carrier-webhook,
      outbound-calling, trunk-first-admission, inbound-admission, web-runtime-admission.
    - **Certification owed.** Twilio: a REFER from the LiveKit leg reaching `referUrl` and Twilio
      dialling the fallback while the caller hears ringback; caller ID shown to the fallback.
- [x] Emergency calling and regulated-number policies explicitly supported or explicitly refused
  (2026-10-02). Emergency calling is refused (3a). Regulated calling (DNC, consent, DLT/10DLC,
  calling hours) is stated as the customer's responsibility, with a Retell-parity Campaign calling
  window (3b). Policy: `docs/TELEPHONY_EMERGENCY_AND_REGULATED_NUMBERS.md`.
  - [x] Slice 3a, emergency numbers explicitly refused (2026-10-02).
    - **Recognition.** `emergency-numbers.ts`: exact `+<country><code>` matches from a per-country
      table (US/CA, IN, UK, main EU and other large markets), bare universal codes (112, 911, 999,
      000), NANP `+1911`/`+1933` prefixes, `00`/`011` forms; national codes without a country stay
      allowed (PBX extensions). Every entry is at most 8 digits with its country code, so it can
      never be a real subscriber number (unit-tested, Delhi `+91112…` and Paris `+3315…` stay allowed).
    - **Where.** Outbound policy's first refusal (`EMERGENCY_NUMBER_REFUSED` at admission and
      dial time, `transfer_destination_emergency`, `fallback_destination_emergency`); Call and
      Campaign customer numbers at save (also with E.164 checking off); transferCall destinations
      at save (phone and SIP user part, write schema only, so a Tool stored before the rule still
      opens) and at runtime resolution; a number's fallback at save. The Phone Numbers page and the
      import dialog state that Acalys is not an emergency-calling service.
    - **Not covered.** DTMF `extension` digits after a transfer answers; the Vapi importer does not
      import transfer destinations yet (they will pass the Tool rules when it does).
    - **Tests.** Unit `emergency-numbers` (recognition, table bounds, every enforcement point);
      integration `outbound-calling`, `carrier-webhook` (fallback save), `tools` (save refusal,
      PBX extension allowed); frontend import-dialog notice. Re-run green: campaign-domain,
      campaign-adversarial, tool-versions, runtime-tool-resolution, tool-user-drafts.
  - [x] Slice 3b, Campaign calling window (2026-10-02). Owner decision after researching Vapi,
    Retell and Bland: exact parity. None enforces recipient-local hours, so the earlier
    on-by-default statutory windows were replaced.
    - **Shape (0142).** `callTimeWindow {windows [{start,end}], timezone (IANA, required), days?}`,
      Retell's `call_time_window` with `day` named `days`; immutable after creation (own trigger);
      inherited by a duplicate.
    - **Behaviour.** `claimBatch` claims nothing outside the window (database clock), and `admit`
      re-checks it after pre-dial and releases the slot (`outside_call_time_window`). Contacts stay
      pending, use no attempt, and dial when it opens; `latestAt` still ends the campaign.
    - **Dashboard.** Schedule step "Calling hours": toggle, from/until, weekdays, timezone,
      the not-a-legal-check sentence; a copied multi-range window is kept until edited.
    - **Tests.** Unit (window evaluator: half-open, DST, weekdays in local time, half-hour zones,
      unknown zone never dials; schema; 0142 contract); integration `campaign-orchestration`
      (closed window leaves contacts pending, open window dials, presented, duplicated, immutable,
      422s); mutation of the gate is caught. Frontend behaviour: body, validation, duplicate.
      Re-run green: campaign-public-shapes, campaign-domain, campaign-live-progression.
    - **Not done.** The Calling hours section is covered by unit-level behaviour tests, not a
      rendered wizard test, and has not been looked at in a browser.

#### T7 design (2026-10-02)

**Owner decisions (2026-10-02).** Lifecycle event customer-visible; fallback passes the transfer
gate; fallback used pre-answer and on runtime failure before the Assistant speaks; emergency and
regulated-number policy approved as written, plus calling-hour windows per destination country
(US TCPA 8am–9pm, India TRAI 9am–9pm): on by default, an organization may only narrow a window,
the callee's local time comes from the destination number (NANP area code for US/CA), and a call
whose timezone cannot be determined is refused rather than guessed.

**References checked.** Vapi phone numbers carry `status` active / activating / blocked, and use
`fallbackDestination` only when no Assistant or Squad is set or the assistant-request webhook
fails. Telnyx numbers carry purchase-pending/failed, port-pending/failed, active, emergency-only,
port-out-pending, ported-out, requirement-info-*, provision-pending, deleted. Twilio porting uses
in-review, waiting-for-signature, in-progress, completed, canceled, action-required.

**Found while reading the code (verified on 597b538).**
- A number's state is spread over `registration_status`, `carrier_provisioning_status`,
  `deleted_at`, `deletion_requested_at` and `deprovisioned_at`; nothing names the lifecycle.
- A deleted number vanishes from every list at once (`deleted_at IS NULL`). When teardown is then
  blocked (for example the credential may not change the number), the reason exists only on a
  dead-letter job: the customer cannot see that their carrier still points at Acalys and that
  callers are being rejected.
- `fallback_destination` is stored and validated as E.164 and is read by nothing at call time.
- Emergency short codes are unreachable as dialled E.164 only because the E.164 regex needs 7+
  digits; they fail as `not_e164`, not as a stated refusal. A transfer SIP URI such as
  `sip:911@customer-pbx` passes `normalizeTransferSipUri`, so a REFER could hand a caller to an
  emergency code through the customer's PBX.

**Slice 1: number lifecycle.**
- One closed `lifecycle` on every number, a Postgres `GENERATED ALWAYS ... STORED` column over the
  row's own columns, so it cannot drift from them and needs no second writer: `connecting`
  (carrier `not_provisioned`/`pending`), `active` (carrier `ready`, evidence-checked),
  `action_required` (carrier `requires_setup`, customer can fix), `failing` (carrier `failed`,
  Acalys is retrying), `releasing` (deletion requested, teardown not done), `released`
  (deprovisioned, terminal), `unmanaged` (pre-registration `legacy` rows).
- New `release_failure_code` on the number (closed codes from the teardown outcome), so a blocked
  release is visible: `releasing` with a code is "release stuck". Cleared only by completion.
- Transitions are already enforced by the existing guards (deletion intent and deprovision
  evidence immutable, no restore); a migration test walks every pair and proves `released` is
  terminal and `releasing` only reaches `released`.
- One `phone_number.lifecycle_changed` event `{id, from, to, code}` and audit row per change,
  written by an AFTER UPDATE trigger into the outbox and audit tables, so no write site can forget it.
- API: `lifecycle` and `releaseFailureCode` on the number; list gains a `lifecycle` filter, and the
  default list stays as it is (no deleted rows) so API clients see no change. Dashboard: a plain-language
  lifecycle chip on each number, and a "Being released" section shown only when a release is
  pending or stuck, saying what callers hear and what to do.
- Out of scope, explicitly: purchase (slice 5), porting (a number is imported once the carrier has
  ported it; no porting states are invented without a source to set them), and `suspended` (needs
  a platform-operator role, which does not exist yet; lands with T8 operator tooling).

**Slice 2: fallback destination.**
- Used when admission refuses a call that a person could still take: `number_not_routed`,
  `route_target_missing`, `route_target_unpublished`, `organization_concurrency_exhausted`, and
  `concurrency_invariant_missing` (Acalys' fault, the caller is still helped). Never used for
  `number_unknown` / `number_not_registered` (no organization to act for) or a webhook that
  fails authentication.
- Webhook carriers forward before answer with their own document (TwiML `<Dial>`, Plivo/Vobiz
  `<Dial><Number>`, Cloudonix CXML `<Dial>`, Vonage NCCO `connect`, Telnyx Call Control
  `transfer`); trunk-first carriers (Exotel, Asterisk) already have the caller in a LiveKit room,
  so the room is handed over with a SIP transfer or the existing T5 dial path.
- After answer, a runtime that cannot start or dies before the Assistant speaks transfers the
  caller to the fallback through the T5 transfer service. A failed transfer Tool keeps its own
  plan (`fallbackMessage`, `endCallIfTransferFails`); the number fallback is never a second,
  surprise transfer target.
- A fallback is an outbound leg, so it passes the same gate as a transfer (`reserveTransferTx`:
  outbound enabled, country allowlist, blocked ranges, rate, daily minutes). If the gate refuses,
  the original disposition (reject/busy) is returned, with the code recorded.
- Save-time refusals with clear codes: the number itself, another number of the same
  organization, a blocked range, an emergency code (slice 3). Call-time: a fallback that is any
  active Acalys number is skipped (`fallback_loop`) so two numbers cannot forward to each other.
- Proof: for every carrier and every refusal code, the response is a terminal document (forward,
  reject or busy); no branch leaves a caller ringing. Fallback outcome is recorded on the admission.

**Slice 3: emergency calling and regulated numbers.**
- Acalys is not an emergency-calling service; this is stated in the dashboard and docs.
- Refused with `EMERGENCY_NUMBER_REFUSED` / `transfer_destination_emergency` /
  `fallback_destination_emergency`, on outbound dials, transfer destinations (phone and SIP user
  part), fallbacks and the Vapi importer: an exact-match table per country (for example +1 911/933,
  +91 112/100/101/102/108, +44 999/112, EU 112, +61 000/112), never a prefix that could swallow a
  real subscriber number, plus the NANP `+1911`/`+1933` prefixes (N11 is never an area code).
- Regulated-number policy stated per country (US/CA, IN, UK, EU): Acalys does not scrub DNC/NCPR
  lists, does not certify TCPA/TRAI consent and does not register DLT/10DLC senders for voice;
  these remain the customer's responsibility. Calling-hour windows are enforced (owner decision).

### T8 — SaaS operations and production acceptance

- [ ] Organization entitlements and plan limits.
- [ ] Provider/account/number health dashboards.
- [ ] Stuck-call, drift, callback-lag, cost, transfer, and duplicate-dial alerts.
- [ ] Canary flags by provider and organization.
- [ ] Real-PSTN failure matrix and disaster-recovery runbooks.
- [ ] Security review, load test, chaos test, and billing reconciliation sign-off.

## Phase acceptance rule

A checkbox means implementation, database invariants, automated tests, and operational evidence
exist on this branch. It does not mean a provider is production-supported. Production support is
declared only after sandbox and real-PSTN certification, monitoring, rollback, and runbook gates
all pass.
