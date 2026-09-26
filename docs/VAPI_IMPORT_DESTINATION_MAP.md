# Vapi import: the Acalys destination map

**Status: accepted by the owner on 14 September 2026, with the decisions recorded at the end.**

## Why this document exists

Owner decisions (14 September 2026):
- **The Vapi import covers the whole Assistant.** Preview always succeeds and reports every field. Omissions are either blocking or acknowledgeable, and secrets are never imported.
- **"Our design should be unique with all field."**

So the import does not decide where a field goes. The Acalys design does, and this map is that design for every field a Vapi Assistant can carry.

## Scope and rules

**Scope.** Starting from Vapi's `CreateAssistantDTO` (31 top-level fields), the published spec reaches **319 schemas and 1,780 fields**.
- **1,018** already have a home in the model-layer coverage table (M2G): model, transcriber, voice, speech plans and model-layer credentials.
- **762** are mapped here: the 31 top-level fields plus 731 nested ones.

**Every field gets exactly one of these:**

| Status | Meaning |
| --- | --- |
| **implemented** | The Acalys home exists today. The import converts the field. |
| **designed** | The Acalys home is named here and built in the round shown. Until that round lands, the import omits the field and reports that home and round. |
| **excluded** | Acalys deliberately has no home for it. The reason is an Acalys reason: an existing Acalys concept already covers it, or Acalys deliberately does not offer that capability. "It is a Vapi field" is never a reason. |

**Blocking rule** (owner decision), for an omitted field:
- **Blocking** when omitting it would change:
  - the security or compliance posture;
  - which account is used or pays;
  - what the caller hears;
  - whether the call behaves as configured.

  Apply is refused until the customer removes or changes it in the source.
- **Acknowledgeable** when it is cosmetic, observability, or post-call-only. Apply proceeds once the customer acknowledges that exact path.
- **A field left at its Vapi default is never blocking.** Omitting a default changes nothing.

**Secrets.** Every secret-bearing field is never imported; its value never appears in a preview, a log or an audit record.
- The secret-bearing fields are: `apiKey`, `apiSecret`, `authToken`, `token`, `secretKey`, `clientSecret`, `privateKey`, `accessToken`, `refreshToken`, `authPassword`, `awsSecretAccessKey`, `secretAccessKey`, `hmacSecret`, header maps, and authentication or encryption plans.
- A dropped secret that another field depends on (for example a server URL whose auth header was dropped) makes that other field blocking, until the customer attaches an Acalys credential.

**Reference ids.** A Vapi id (`credentialIds`, `toolIds`, `structuredOutputIds`, `squadId`, `assistantId`, knowledge-base `fileIds`) never resolves inside Acalys.
- It is reported as `unresolved_reference`.
- It is blocking where the call depends on it and acknowledgeable where only post-call work does.

## 1. The Assistant itself (31 top-level fields)

| Vapi field | Acalys home | Status | If omitted |
| --- | --- | --- | --- |
| `name` | `name` | implemented | n/a |
| `model`, `transcriber`, `voice` | `model`, `transcriber`, `voice` (M2G table) | per M2G | per field |
| `firstMessage` | `model.firstMessage`. The opening line lives beside the prompt it belongs to. | implemented | n/a |
| `firstMessageMode` | `model.firstMessageMode`. `assistant-waits-for-user` is renamed `user-speaks-first`, which says who acts. | implemented (renamed) | n/a |
| `firstMessageInterruptionsEnabled` | `speech.firstMessageInterruptible` | designed, M4 | blocking when `true` |
| `voicemailDetection` | `advanced.voicemailDetection` (section 6) | implemented (Twilio plan converts but blocks) | n/a |
| `maxDurationSeconds` | `advanced.maxDurationSeconds` | implemented | n/a |
| `backgroundSound` | `advanced.backgroundSound`: `off` and `office` convert. A custom sound URL goes to `advanced.backgroundSoundUrl`. | implemented; the URL is designed, M4 | the URL is acknowledgeable |
| `modelOutputInMessagesEnabled` | none needed | excluded | acknowledgeable when `false` |
| `clientMessages` | `webClient.messages`: what the Acalys web client receives | designed, Web SDK round | acknowledgeable |
| `serverMessages` | `runtimeServer.messages`, mapped type by type to the Acalys runtime message catalogue (table below) | implemented for mapped types | per type, below |
| `server` | `runtimeServer` (section 7) | implemented | per field |
| `credentialIds` | `credentialIds` naming Acalys organization credentials | designed, M6 (per-Assistant credentials) | blocking (unresolved reference) |
| `credentials` (inline) | organization credentials, created by the customer | excluded: never imported | acknowledgeable; blocking when referenced |
| `hooks` | folded into existing homes, hook by hook (section 5) | mixed | section 5 |
| `voicemailMessage` | `advanced.voicemailMessage`; a message that is only a URL → `advanced.voicemailAudio.url` (section 6) | implemented (a non-public or plain-HTTP URL blocks) | n/a |
| `endCallMessage` | `advanced.endCallMessage`: spoken as the Assistant hangs up through an End Call Tool | implemented | n/a |
| `endCallPhrases` | `advanced.endCallPhrases`: the call ends once the Assistant has said one (case-insensitive substring of what was heard) | implemented (a phrase under 2 or over 140 characters, or more than 50, blocks) | n/a |
| `compliancePlan` | organization compliance mode plus the per-Assistant plans (section 8) | mixed | section 8 |
| `metadata` | `metadata`: customer key-value data on the Assistant | designed, I2 | acknowledgeable |
| `backgroundSpeechDenoisingPlan`, `startSpeakingPlan`, `stopSpeakingPlan` | the `speechPipeline.*` homes in M2G | designed, M4 | blocking when not at the default |
| `analysisPlan` | `analysis` plus `artifactPlan.structuredOutputs` (section 3) | mixed | acknowledgeable (post-call) |
| `artifactPlan` | `advanced.*` plus `artifactPlan` (section 3) | mixed | section 3 |
| `monitorPlan` | `monitoring.listen` and `monitoring.control` | designed, Monitoring round | acknowledgeable |
| `keypadInputPlan` | `speech.keypadInput` (enabled, timeout, delimiter) | designed, M4 | blocking when enabled |
| `transportConfigurations` | the Phone Number's carrier settings. Transport belongs to the number, not the Assistant. | designed, Telephony round | acknowledgeable |
| `observabilityPlan` | `integrations.observability` at organization level | designed, Integrations round | acknowledgeable |

**Why `modelOutputInMessagesEnabled` is excluded.** Acalys history already records the model's own words for exactly the chunks the caller heard (the barge-in truth invariant). `true` is therefore what Acalys always does. `false`, which means transcribing the assistant's audio instead, is deliberately not offered.

**Server message types** (`serverMessages` → `runtimeServer.messages`):
- **Mapped one-to-one:**

  | Vapi type | Acalys runtime message |
  | --- | --- |
  | `status-update` | `runtime.call.status.updated` |
  | `end-of-call-report` | `runtime.call.ended.report` |
  | `conversation-update` | `runtime.conversation.history.updated` |
  | `transcript` | `runtime.conversation.transcript.updated` |
  | `model-output` | `runtime.conversation.model.output` |
  | `speech-update` | `runtime.speech.status.updated` |
  | `assistant.speechStarted` | `runtime.speech.assistant.started` |
  | `user-interrupted` | `runtime.speech.user.interrupted` |
  | `language-change-detected` | `runtime.speech.language.detected` |
  | `voice-input` | `runtime.speech.voice.input.received` |
  | `tool-calls` | `runtime.tool.calls.requested` |
  | `knowledge-base-request` | `runtime.tool.knowledge_base.requested` |
  | `assistant-request` | `runtime.routing.assistant.requested` |
  | `transfer-destination-request` | `runtime.routing.transfer.destination.requested` |
  | `voice-request` | `runtime.routing.voice.synthesis.requested` |
  | `phone-call-control` | `runtime.telephony.control.delegated` |
  | `transfer-update` | `runtime.telephony.transfer.completed` |
  | `session.created` | `runtime.session.created` |
  | `session.updated` | `runtime.session.updated` |
  | `session.deleted` | `runtime.session.deleted` |
  | `chat.created` | `runtime.session.chat.created` |
  | `chat.deleted` | `runtime.session.chat.deleted` |

- **Any other type** is omitted.
  - **Blocking** if it is request-response (the customer's server answers it, so the call depends on it).
  - **Acknowledgeable** if it is notification-only.
- **`transcript[transcriptType="final"]`** maps to the transcript message with `final` filtering, designed in the Web SDK round.

## 2. Inline Tools (`model.tools`, 243 fields)

**Acalys design: Tools are first-class and reusable.** A Vapi Tool embedded in an Assistant becomes an Acalys reusable Tool, created by apply as a draft, published and bound to the new Assistant. The only exception is `endCall`, which stays an inline Assistant Tool.

| Vapi Tool type | Acalys home | Status | If omitted |
| --- | --- | --- | --- |
| `endCall` | `tools[{type:"endCall"}]` | implemented | n/a |
| `apiRequest` | reusable Tool `apiRequest`, mapped field by field (below) | implemented | per field |
| `function` (server-backed) | reusable Tool `function`: `server.url`→`fn.serverUrl`, `function.*`→`parameters`, `async`→`async`, `function.strict`→`strict` | implemented | per field |
| `voicemail` | reusable Tool `voicemail`: `beepDetectionEnabled`→`voicemail.beepDetection` | implemented; with beep detection the runtime waits for the recording cue (a beep, end-of-greeting silence, or 20 s) before leaving the message | n/a |
| `transferCall` | reusable Tool `transferCall`, destinations → `destinations[]`, `TransferPlan` → `transferPlan` | designed; the Telephony transfer round makes it executable | blocking |
| `handoff` | a Squad member's handoff Tool (section 4). Handoffs belong to Squads in Acalys, so an Assistant carrying one imports as a new Squad (owner decision). | designed, I3 | n/a (a Squad is created) |
| `dtmf`, `sms`, `sipRequest`, `query`, `mcp`, `slack.message.send`, `google.sheets.row.append`, `google.calendar.*`, `gohighlevel.*` | the reusable Tool of the same Acalys `apiType` | designed, Integrations round | blocking |
| `code`, `bash`, `computer`, `textEditor` | none | excluded: Acalys does not run customer code or remote shells or desktops on its infrastructure (security boundary) | blocking |

**`apiRequest` field map:**

| Vapi field | Acalys field |
| --- | --- |
| `url` | `fn.requestUrl` |
| `method` | `fn.httpMethod` |
| `timeoutSeconds` | `fn.timeoutSec` |
| `parameters[]` (key/value) | `fn.staticBodyFields` |
| `body` (JSON Schema) | `parameters` |
| `encryptedPaths` | `fn.encryptedPaths` |
| `variableExtractionPlan.schema` | `fn.responseVariables` |
| `variableExtractionPlan.aliases` | `fn.aliases` |

- **Omitted fields:**
  - `headers`: a secret; blocking when present.
  - `credentialId`: an unresolved reference; blocking.
  - `backoffPlan`: designed as `fn.retryPolicy`, Integrations round; acknowledgeable at the default.
  - `rejectionPlan`: designed as `rejectionPlan`, I3; blocking when it has conditions.

**Tool messages** (`ToolMessage*`) → `messages[]`, all implemented:

| Vapi | Acalys |
| --- | --- |
| `type` | `trigger` |
| `content` | `option: custom` + `content` |
| `contents[]` (per language) | `variants` |
| `request-start.blocking` | `waitForSpoken` |
| `role: system` | `aiGenerated` |
| `endCallAfterSpokenEnabled` | `endCallAfterSpoken` |
| `timingMilliseconds` | `timingMs` |
| `conditions[]` (`param`/`operator`/`value`) | `conditions[]` (`parameter`/`operator`/`value`) |

**Model-level Tool references.** `model.toolIds` and `model.toolRefs` name Vapi Tools: unresolved references, blocking.

## 3. Analysis and artifacts (72 fields)

| Vapi field | Acalys home | Status | If omitted |
| --- | --- | --- | --- |
| `analysisPlan.summaryPlan.messages` (system prompt) | `analysis.summaryPrompt` | implemented | n/a |
| `analysisPlan.successEvaluationPlan.rubric` | `analysis.successEvaluationRubric`: `NumericScale`→`NumericScore`, `Checklist` and `DescriptiveScale`→`Descriptive` convert | implemented for three rubrics | other rubrics acknowledgeable |
| `analysisPlan.successEvaluationPlan.messages` | `analysis.successEvaluationPrompt` | implemented | n/a |
| `analysisPlan.structuredDataPlan.schema` | `analysis.structuredDataSchema` | implemented | n/a |
| `analysisPlan.structuredDataMultiPlan[]` | `artifactPlan.structuredOutputs[]` (inline, keyed by name) | implemented | n/a |
| `*.enabled: false` | the matching prompt left empty, which is the Acalys "off" | implemented | n/a |
| `*.timeoutSeconds`, `minMessagesThreshold` | `analysis.timeoutSeconds`, `analysis.minMessages` | designed, Post-call round | acknowledgeable |
| `analysisPlan.outcomeIds` | none | excluded: Acalys call outcomes are derived from structured outputs, not a separate id list | acknowledgeable |
| `artifactPlan.recordingEnabled`, `fullMessageHistoryEnabled`, `loggingEnabled`, `transcriptPlan` | `advanced.recordingEnabled`, `advanced.fullMessageHistoryEnabled`, `advanced.loggingEnabled`, `advanced.transcriptPlan` | implemented | n/a |
| `artifactPlan.structuredOutputs[]` (`CreateStructuredOutputDTO`, `JsonSchema`) | `artifactPlan.structuredOutputs[]` | implemented | n/a |
| `artifactPlan.structuredOutputIds`, `scorecardIds` | none | unresolved references | acknowledgeable |
| `artifactPlan.scorecards[]` (`CreateScorecardDTO`, `ScorecardMetric`, comparator conditions) | `artifactPlan.scorecards[]`: Acalys post-call scorecards over structured outputs | designed, Post-call round | acknowledgeable |
| `recordingFormat`, `videoRecordingEnabled`, `pcapEnabled`, `pcapS3PathPrefix`, `recordingPath`, `loggingPath` | `artifactPlan.recording.format`, `artifactPlan.pcap.enabled`, and paths inside the storage destination | designed, Storage round | acknowledgeable |
| `recordingUseCustomStorageEnabled`, `loggingUseCustomStorageEnabled`, `pcapUseCustomStorageEnabled` | `artifactPlan.storageDestination`: the organization's own bucket | designed, Storage round | blocking when `true` (data residency: the recording would otherwise land on Acalys storage) |

## 4. Squads and workflows inside handoff destinations (116 fields)

**Acalys design: multi-agent routing is a Squad.**

| Vapi | Acalys home | Status |
| --- | --- | --- |
| `HandoffDestinationAssistant` | member destination (`toMemberName`, `assistantOverrides`, `contextEngineeringPlan`, `variableExtractionPlan`) | implemented (Squads) |
| `HandoffDestinationSquad` | squad or transient-squad destination (`entryMemberName`, `squadOverrides`) | implemented (Squads) |
| `HandoffDestinationDynamic` | dynamic destination (`server`) | implemented (Squads) |
| `ContextEngineeringPlan*` | `contextEngineeringPlan.historyMode` (`all`→`full`, `none`, `lastNMessages`→`last-n` + `lastMessageCount`, `userAndAssistantMessages`→`user-assistant`, `previousAssistantMessages`→`previous-assistant`) | implemented |
| `AssistantOverrides` (33 fields) | the same Acalys override object Squads already use. Each field maps as section 1 does; `variableValues` → Call variables; `tools:append` → `toolOverrides` | implemented or designed per section 1 |
| `CreateSquadDTO`, `SquadMemberDTO` | `transient-squad.squad` / Squad members (`assistantId` → unresolved reference; inline `assistant` → a transient member) | implemented |
| `WorkflowUserEditable`, `ConversationNode`, `ToolNode`, `Edge`, `AIEdgeCondition`, `GlobalNodePlan`, `Workflow*Model` | none | excluded: Acalys covers node-and-edge routing with Squad members, handoff Tools and conditions, and offers no second graph editor |

**Owner decision: an Assistant carrying handoff Tools is imported as a new Squad.**
- The imported Assistant becomes the entry member.
- Every inline destination Assistant becomes a member.
- Destinations naming a Vapi `assistantId` or `squadId` are unresolved references and blocking.
- The preview reports every resource apply will create.

## 5. Hooks, folded into existing Acalys concepts (28 fields)

**Owner decision: there is no separate hooks or automations concept.** Each hook becomes the Acalys setting that already owns that behaviour, or is excluded with an Acalys reason.

| Vapi hook (`on` + `do`) | Acalys home | Status | If omitted |
| --- | --- | --- | --- |
| `customer.speech.timeout` + `endCall` tool | `advanced.silenceTimeoutSeconds` (`options.timeoutSeconds`) | implemented | n/a |
| `customer.speech.timeout` + `say` (exact) | `speech.idlePrompts[]` (`message`, `afterSeconds`; `triggerMaxCount` → `maxTimes`; `triggerResetMode` → `resetOnCustomerSpeech`) | designed, M4 | blocking |
| `customer.speech.timeout` + `say` (model prompt) | `speech.idlePrompts[].generate` | designed, M4 | blocking |
| `model.response.timeout` + `say` | `speech.slowResponseLine` | designed, M4 | blocking |
| `call.ending` + `say` | `speech.endCallMessage`; `filters` on the ended reason → `speech.endCallMessage.onReasons` | designed, M4 | blocking |
| `assistant.speech.interrupted` / `customer.speech.interrupted` + `say` | `speech.interruption.acknowledgementLine` | designed, M4 | blocking |
| `session.created`, and any hook whose action is a Tool call (`ToolCallHookAction`) | a `runtimeServer.messages` subscription (`runtime.session.created`, `runtime.speech.user.interrupted`, `runtime.call.ended.report`) that the customer's server acts on | implemented where a Runtime Server URL is imported | blocking when there is no server URL |
| `MessageAddHookAction` (inject a message into the conversation) | none | excluded: Acalys changes conversation context only through the model, Tool results and handoff context plans, so a hidden injected message has no Acalys equivalent | blocking |
| Any other `on` + `do` combination | none | excluded with the reason above | blocking |

## 6. Voicemail detection (22 fields)

**Acalys home: `advanced.voicemailDetection`**: `"off"` (default) or a plan. It lives beside
`advanced.voicemailMessage`, which it delivers.

| Field | Values |
| --- | --- |
| `detector` | `runtime` (Acalys' own detector, any transport) or `carrier` (the carrier's answering-machine detection) |
| `type` (runtime) | `audio` (default): words plus audio evidence (beep, greeting length, end-of-greeting silence); `transcript`: words only |
| `beepMaxWaitSeconds` | 0–60, default 30: the longest wait from answer for the recording cue before the message is left anyway |
| `backoff` (runtime) | `startAtSeconds` (5), `frequencySeconds` (≥ 2.5, 5), `maxRetries` (6) |
| `carrier` | `detectionTypes`, `timeoutSeconds`, `speechThresholdMs`, `speechEndThresholdMs`, `silenceTimeoutMs` |

**Mapping:**
- `"off"` → `"off"`.
- The Vapi, OpenAI and Google plans → `detector: runtime`. The reference provider is not carried,
  because which model classifies is the platform's implementation detail. `beepMaxAwaitSeconds`
  becomes `beepMaxWaitSeconds`, and `backoffPlan` becomes `backoff`.
- The Twilio plan → `detector: carrier`, with `voicemailDetectionTypes` → `carrier.detectionTypes`
  and `machineDetection*` → `carrier.*`. It converts faithfully but **blocks**: carrier
  detection is refused at publish, because calls are carried over SIP trunks, which report no
  answering-machine outcome. A disabled Twilio plan (`enabled: false`) imports as `"off"`.

**Prerecorded message: `advanced.voicemailAudio`**: `null` (default) or `{ url, sha256? }`, a WAV
or MP3 at a public `https://` URL. The runtime worker (never the API) fetches it when detection
starts: DNS-pinned HTTPS only, at most 3 redirects each re-checked, an audio Content-Type, 8 MB
and 8 s caps, format decided by the bytes, at most 120 s decoded, and refused when it does not
match a pinned `sha256`. It plays at the recording cue in place of `voicemailMessage`; if it
cannot be used (or is still downloading 2 s after the cue), a non-empty `voicemailMessage` is
spoken instead.

A Vapi `voicemailMessage` that is only a URL imports as `voicemailAudio.url` with the spoken
message left empty, so a URL is never read onto a voicemail. A URL the runtime could never fetch
(plain HTTP, private or credentialed) blocks.

**Status:** implemented. Automatic detection and a Voicemail Tool on the same Assistant are
refused at call admission (`voicemail_strategy_conflict`): they are alternative strategies.

## 7. Server (`server`, `Server`, `BackoffPlan`)

| Vapi | Acalys | Status / if omitted |
| --- | --- | --- |
| `url` | `runtimeServer.url` | implemented |
| `timeoutSeconds` | `runtimeServer.timeoutSeconds` | implemented |
| `staticIpAddressesEnabled` | `runtimeServer.networkPolicy` static egress | implemented |
| `encryptedPaths` | `runtimeServer.encryptionPolicy` | implemented |
| `backoffPlan` | `runtimeServer.retryPolicy` (`maxRetries`, `baseDelaySeconds`) | implemented |
| `headers` | none | never imported (secret); blocking when `url` is set |
| `credentialId` | none | unresolved reference; blocking |

## 8. Compliance (20 fields)

| Vapi | Acalys home | Status | If omitted |
| --- | --- | --- | --- |
| `hipaaEnabled` | organization `compliance_mode = hipaa`. HIPAA is organization-wide in Acalys, with no per-Assistant exception. | implemented at organization level | blocking when `true` and the organization is not in HIPAA mode |
| `pciEnabled` | organization `compliance_mode` PCI | designed, Compliance round | blocking when `true` |
| `securityFilterPlan` (`enabled`, `filters`, `mode`, `replacementText`) | `advanced.securityFilter` | designed, Compliance round | blocking when enabled |
| `recordingConsentPlan` (stay-on-line or verbal: `message`, `voice`, `waitSeconds`, `declineTool`) | `advanced.recordingConsent` (`mode`, `message`, `waitSeconds`, `declineAction`) | designed, Compliance round | blocking |
| `ComplianceOverride.forceStoreOnHipaaEnabled` | `artifactPlan.structuredOutputs[].compliancePlan` | implemented | n/a |

## 9. Credentials, storage and telephony (131 fields)

These fields are reachable only through inline `credentials[]`, and none of them is ever imported, because every one carries a secret or configures one. Their Acalys homes exist for the customer to create directly, and the report names each one.

| Credential or plan | Acalys home | Round |
| --- | --- | --- |
| Model, transcriber and voice provider credentials | organization provider credentials | M6 |
| S3, S3-compatible, GCP, Cloudflare R2, Supabase (and their `*BucketPlan` / `GcpKey`) | the organization storage destination | Storage |
| Twilio, Vonage, BYO SIP trunk (`SipTrunkGateway`, the outbound authentication and register plans) | Phone Number and carrier connections | Telephony |
| Make, GoHighLevel (API and MCP), Slack (OAuth2 and webhook), Google Calendar or Sheets OAuth2, email, webhook, Langfuse | organization integrations | Integrations |

**If omitted:** acknowledgeable, or blocking when a converted field depends on the credential.

## 10. Messages and conditions used inside other plans (99 fields)

- **Transcript message shapes are excluded.** `SystemMessage`, `UserMessage`, `AssistantMessage`, `DeveloperMessage` and `ToolMessage` with `time`/`secondsFromStart`/`duration`/`isFiltered`, plus `TextContent`, `CustomMessage` and `MessageTarget`, describe call output, not configuration. Acalys produces its own transcript.
  - **Exception:** where they appear as configuration (a hook's `say.prompt`, a plan's `messages`), only `role` and `content` convert, into the owning home.
- **`OpenAIMessage` (`model.messages`) is renamed** to `model.systemPrompt` plus `model.firstMessage` (rename table).
- **Conditions:**

  | Vapi condition | Acalys home | Status |
  | --- | --- | --- |
  | `Condition` (`param`/`operator`/`value`) | Tool message conditions | implemented |
  | `RegexCondition`, `LiquidCondition`, `GroupCondition` | handoff conditions (`regex`, `template`, `group`) | implemented |
  | `EndedReasonCondition`, `MinMessagesCondition`, `MinCallDurationCondition` | structured output `conditions` | implemented |

- **Knowledge bases:**
  - `KnowledgeBase` → the query Tool's `knowledgeBases`. Vapi `fileIds` are unresolved references, blocking for a query Tool.
  - `CreateCustomKnowledgeBaseDTO.server` → a designed custom knowledge server, Integrations round; blocking.
- **Provider fields M2G's inventory did not reach** (added to the M2G table in I1):
  - transcriber vocabulary items `GladiaVocabularyItemDTO`, `SpeechmaticsCustomVocabularyItem` and `SonioxContextGeneralItem` → M7d;
  - `TavusConversationProperties` → M7e.

## Owner decisions (14 September 2026)

1. **Inline Tools become reusable Acalys Tools**, created, published and bound during apply. `endCall` stays inline.
2. **An Assistant carrying handoff Tools imports as a new Squad**, with the Assistant as its entry member.
3. **Hooks fold into existing Acalys concepts.** There is no new automations surface, and combinations with no home are excluded (section 5).
4. **Workflows are excluded.** Squads, handoffs and conditions cover the routing.
5. **Code, bash, computer and text-editor Tools are excluded** as a security boundary.
6. **The blocking policy stays as drafted.**
   - Security or compliance, billing, what the caller hears, call behaviour, and custom storage all block.
   - Post-call analysis, observability, monitoring, client subscriptions and metadata are acknowledgeable.
   - A field left at its default never blocks.
   - HIPAA stays organization-wide.
