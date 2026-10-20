import { COVERAGE_ROUNDS, coverageFor, type FieldCoverage } from "../model-catalog/reference-field-coverage.js";
import type { VapiAssistantField } from "./vapi-assistant-fields.generated.js";

/**
 * Where every field a Vapi Assistant can carry lands in Acalys, and what omitting it means.
 *
 * The Acalys destination map (docs/VAPI_IMPORT_DESTINATION_MAP.md, owner-accepted 14 September
 * 2026) as data. Every field reachable from the reference `CreateAssistantDTO` resolves to exactly
 * one classification:
 * - `implemented`: the import converts it, into `home`;
 * - `designed`: its Acalys home is named and built in `round`; until then the import omits it;
 * - `excluded`: Acalys deliberately has no home for it, for an Acalys reason;
 * - `secret`: never imported, whatever it is -- the customer creates it in Acalys.
 *
 * Model-layer fields keep the classification the model-layer coverage table (M2G) already gives
 * them; this table decides everything else. Like that table it is never a catch-all: every rule
 * names its schemas, so a schema a newer reference spec adds is unclassified and fails the test.
 */

export const IMPORT_ROUNDS = [
  ...COVERAGE_ROUNDS,
  "I2", "I3", "AMD", "Telephony", "Storage", "Integrations", "WebClient", "Compliance", "PostCall", "Monitoring",
] as const;
export type ImportRound = (typeof IMPORT_ROUNDS)[number];

/**
 * Whether omitting the field refuses apply (owner decision, 14 September 2026).
 * - `always`: security or compliance posture, which account pays, what the caller hears, call
 *   behaviour, or data residency.
 * - `when-set`: the same, but only when the value differs from the reference default. A field
 *   left at its default changes nothing when it is not carried.
 * - `never`: cosmetic, observability or post-call only. Apply proceeds once acknowledged.
 */
export type ImportBlocking = "always" | "when-set" | "never";

export type ImportClassification =
  | { readonly status: "implemented"; readonly home: string; readonly note?: string }
  | { readonly status: "designed"; readonly round: ImportRound; readonly home: string; readonly blocking: ImportBlocking; readonly reason: string }
  | { readonly status: "excluded"; readonly blocking: ImportBlocking; readonly reason: string }
  | { readonly status: "secret"; readonly createIn: string };

/**
 * An object-valued field whose own fields are classified one by one, on the schemas it may be.
 * It converts exactly as far as its members do.
 */
export const PER_MEMBER = "*";

const implemented = (home: string, note?: string): ImportClassification =>
  ({ status: "implemented", home, ...(note === undefined ? {} : { note }) });
const designed = (round: ImportRound, home: string, blocking: ImportBlocking, reason: string): ImportClassification =>
  ({ status: "designed", round, home, blocking, reason });
const excluded = (blocking: ImportBlocking, reason: string): ImportClassification => ({ status: "excluded", blocking, reason });
const perMember = (note: string): ImportClassification => implemented(PER_MEMBER, note);

/** The reason every unresolvable reference carries, so the converter reports it as `unresolved_reference`. */
export const UNRESOLVED_REFERENCE_REASON = "A Vapi id never resolves inside Acalys; reference the Acalys resource instead.";
const UNRESOLVED = UNRESOLVED_REFERENCE_REASON;
const POST_CALL = "Post-call analysis settings, built with the post-call round.";
const SPEECH = "Speech pipeline behaviour, built with the speech pipeline round (M4).";
const TOOLS_I3 = "Inline Vapi Tools become reusable Acalys Tools, created and bound by apply (owner decision); converted in I3.";
const SQUADS_I3 = "Handoff destinations become an Acalys Squad created by apply (owner decision); converted in I3.";
const TELEPHONY = "Call transfer is a telephony capability, built with the telephony transfer round.";
const INTEGRATIONS = "Integration Tools and knowledge servers, built with the integrations round.";
const STORAGE = "Recording, PCAP and log storage destinations belong to the organization storage round.";
/** Vapi voicemail plan fields and their Acalys names (`provider` becomes the detector). */
const RUNTIME_VOICEMAIL_FIELDS: Readonly<Record<string, string>> = {
  provider: "detector", type: "type", beepMaxAwaitSeconds: "beepMaxWaitSeconds", backoffPlan: "backoff",
};
const CARRIER_VOICEMAIL_FIELDS: Readonly<Record<string, string>> = {
  provider: "detector",
  enabled: "detector",
  voicemailDetectionTypes: "carrier.detectionTypes",
  machineDetectionTimeout: "carrier.timeoutSeconds",
  machineDetectionSpeechThreshold: "carrier.speechThresholdMs",
  machineDetectionSpeechEndThreshold: "carrier.speechEndThresholdMs",
  machineDetectionSilenceTimeout: "carrier.silenceTimeoutMs",
};
const COMPLIANCE = "Per-Assistant compliance plans, built with the compliance round.";
const WORKFLOWS = "Acalys covers node-and-edge routing with Squad members, handoff Tools and conditions, and offers no second graph editor (owner decision).";
const CODE_TOOLS = "Acalys does not run customer code, shells or remote desktops on its infrastructure (security boundary, owner decision).";
const TRANSCRIPT_OUTPUT = "Call transcript output, not configuration: Acalys produces its own transcript.";

/**
 * Field names that carry a secret wherever they appear. Never imported: their values never reach a
 * preview, a log or an audit record. A dropped secret another field depends on makes that field
 * blocking, which the converter decides (it knows the dependency; this table knows the secret).
 */
export const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  "apiKey", "apiSecret", "authToken", "token", "secretKey", "clientSecret", "privateKey", "privateKeyId",
  "accessToken", "refreshToken", "authPassword", "awsAccessKeyId", "awsSecretAccessKey", "accessKeyId",
  "secretAccessKey", "hmacAccessKey", "hmacSecret", "headers", "authenticationPlan", "outboundAuthenticationPlan",
  "encryptionPlan", "authenticationSession", "gcpKey", "webhookUrl", "publicKey",
]);

/** Credential, storage-bucket and telephony-trunk shapes: none is ever imported (owner decision). */
const CREDENTIAL_SCHEMA = /^Create\w+CredentialDTO$/;
const CREDENTIAL_SHAPES: ReadonlySet<string> = new Set([
  "AWSIAMCredentialsAuthenticationPlan", "AWSStsAuthenticationPlan", "OAuth2AuthenticationPlan", "HMACAuthenticationPlan",
  "BearerAuthenticationPlan", "PublicKeyEncryptionPlan", "SpkiPemPublicKeyConfig", "Oauth2AuthenticationSession", "GcpKey",
  "BucketPlan", "CloudflareR2BucketPlan", "S3CompatibleBucketPlan", "SupabaseBucketPlan", "SipTrunkGateway",
  "SipTrunkOutboundAuthenticationPlan", "SipTrunkOutboundSipRegisterPlan",
]);

/** The top-level Assistant, field by field. */
const ASSISTANT_FIELDS: Readonly<Record<string, ImportClassification>> = {
  "CreateAssistantDTO.name": implemented("name"),
  "CreateAssistantDTO.transcriber": perMember("Each transcriber provider schema is classified by the model-layer table."),
  "CreateAssistantDTO.model": perMember("Each model provider schema is classified by the model-layer table."),
  "CreateAssistantDTO.voice": perMember("Each voice provider schema is classified by the model-layer table."),
  "CreateAssistantDTO.firstMessage": implemented("model.firstMessage", "The opening line lives beside the prompt it belongs to."),
  "CreateAssistantDTO.firstMessageInterruptionsEnabled": designed("M4", "speech.firstMessageInterruptible", "when-set", SPEECH),
  "CreateAssistantDTO.firstMessageMode": implemented("model.firstMessageMode", "Renamed value: `assistant-waits-for-user` is `user-speaks-first`, which says who acts."),
  "CreateAssistantDTO.voicemailDetection": implemented("advanced.voicemailDetection", "Vapi, OpenAI and Google plans become the Acalys runtime detector; a Twilio plan becomes the carrier detector."),
  "CreateAssistantDTO.clientMessages": designed("WebClient", "webClient.messages", "never", "What the Acalys web client receives, built with the web client round."),
  "CreateAssistantDTO.serverMessages": implemented("runtimeServer.messages", "Mapped type by type to the Acalys runtime message catalogue; request-response types without a counterpart block."),
  "CreateAssistantDTO.maxDurationSeconds": implemented("advanced.maxDurationSeconds"),
  "CreateAssistantDTO.backgroundSound": implemented("advanced.backgroundSound", "A custom sound URL is designed (`advanced.backgroundSoundUrl`, M4) and acknowledgeable."),
  "CreateAssistantDTO.modelOutputInMessagesEnabled": excluded("never", "Acalys history always records the model's own words for exactly the chunks the caller heard (the barge-in truth invariant); transcribing the assistant's audio instead is not offered."),
  "CreateAssistantDTO.transportConfigurations": designed("Telephony", "phoneNumber.transport", "never", "Carrier transport settings belong to the Phone Number, not the Assistant."),
  "CreateAssistantDTO.observabilityPlan": designed("Integrations", "integrations.observability", "never", "Observability integrations are configured once for the organization."),
  "CreateAssistantDTO.credentials": { status: "secret", createIn: "Organization credentials" },
  "CreateAssistantDTO.hooks": perMember("Each hook folds into an existing Acalys home (owner decision); see the hook schemas."),
  "CreateAssistantDTO.voicemailMessage": implemented("advanced.voicemailMessage", "A message that is only an audio URL becomes advanced.voicemailAudio."),
  "CreateAssistantDTO.endCallMessage": implemented("advanced.endCallMessage"),
  "CreateAssistantDTO.endCallPhrases": implemented("advanced.endCallPhrases", "Phrases shorter than 2 or longer than 140 characters are refused, as is a list longer than 50."),
  "CreateAssistantDTO.compliancePlan": perMember("HIPAA is organization-wide; the other plans are per Assistant."),
  "CreateAssistantDTO.metadata": designed("I2", "metadata", "never", "Customer key-value data on the Assistant, added with the import endpoints."),
  "CreateAssistantDTO.backgroundSpeechDenoisingPlan": perMember("Classified by the model-layer table (speech pipeline)."),
  "CreateAssistantDTO.analysisPlan": perMember("Post-call analysis, classified plan by plan."),
  "CreateAssistantDTO.artifactPlan": perMember("Recording, logging, transcript and structured outputs, classified field by field."),
  "CreateAssistantDTO.startSpeakingPlan": perMember("Classified by the model-layer table (speech pipeline)."),
  "CreateAssistantDTO.stopSpeakingPlan": perMember("Classified by the model-layer table (speech pipeline)."),
  "CreateAssistantDTO.monitorPlan": perMember("Live monitoring, classified field by field."),
  "CreateAssistantDTO.credentialIds": designed("M6", "credentialIds", "always", `Per-Assistant credential selection. ${UNRESOLVED}`),
  "CreateAssistantDTO.server": perMember("The Assistant's server is the Acalys Runtime Server; see the `server` context."),
  "CreateAssistantDTO.keypadInputPlan": perMember("Keypad input, classified field by field."),
};

/** Post-call analysis and artifacts. */
const ANALYSIS_FIELDS: Readonly<Record<string, ImportClassification>> = {
  "AnalysisPlan.minMessagesThreshold": designed("PostCall", "analysis.minMessages", "never", POST_CALL),
  "AnalysisPlan.summaryPlan": perMember("The summary plan's prompt becomes `analysis.summaryPrompt`."),
  "AnalysisPlan.structuredDataPlan": perMember("The structured data plan's schema becomes `analysis.structuredDataSchema`."),
  "AnalysisPlan.structuredDataMultiPlan": implemented("artifactPlan.structuredOutputs", "Each keyed plan becomes an inline structured output named by its key."),
  "AnalysisPlan.successEvaluationPlan": perMember("The evaluation plan becomes `analysis.successEvaluationPrompt` and `successEvaluationRubric`."),
  "AnalysisPlan.outcomeIds": excluded("never", "Acalys call outcomes derive from structured outputs, not a separate id list."),
  "SummaryPlan.messages": implemented("analysis.summaryPrompt", "The system message's content is the prompt."),
  "SummaryPlan.enabled": implemented("analysis.summaryPrompt", "`false` leaves the prompt empty, which is the Acalys off."),
  "SummaryPlan.timeoutSeconds": designed("PostCall", "analysis.timeoutSeconds", "never", POST_CALL),
  "StructuredDataPlan.messages": designed("PostCall", "analysis.structuredDataPrompt", "never", POST_CALL),
  "StructuredDataPlan.enabled": implemented("analysis.structuredDataSchema", "`false` leaves the schema empty, which is the Acalys off."),
  "StructuredDataPlan.schema": implemented("analysis.structuredDataSchema"),
  "StructuredDataPlan.timeoutSeconds": designed("PostCall", "analysis.timeoutSeconds", "never", POST_CALL),
  "SuccessEvaluationPlan.rubric": implemented("analysis.successEvaluationRubric", "NumericScale, Checklist and DescriptiveScale convert; other rubrics are acknowledgeable."),
  "SuccessEvaluationPlan.messages": implemented("analysis.successEvaluationPrompt"),
  "SuccessEvaluationPlan.enabled": implemented("analysis.successEvaluationPrompt", "`false` leaves the prompt empty, which is the Acalys off."),
  "SuccessEvaluationPlan.timeoutSeconds": designed("PostCall", "analysis.timeoutSeconds", "never", POST_CALL),
  "StructuredDataMultiPlan.key": implemented("artifactPlan.structuredOutputs[].name"),
  "StructuredDataMultiPlan.plan": perMember("The keyed structured data plan."),
  "ArtifactPlan.recordingEnabled": implemented("advanced.recordingEnabled"),
  "ArtifactPlan.recordingFormat": designed("Storage", "artifactPlan.recording.format", "never", STORAGE),
  "ArtifactPlan.recordingUseCustomStorageEnabled": designed("Storage", "artifactPlan.storageDestination", "when-set", `${STORAGE} Blocking because the recording would otherwise land on Acalys storage (data residency).`),
  "ArtifactPlan.videoRecordingEnabled": designed("Storage", "artifactPlan.recording.video", "never", STORAGE),
  "ArtifactPlan.fullMessageHistoryEnabled": implemented("advanced.fullMessageHistoryEnabled"),
  "ArtifactPlan.pcapEnabled": designed("Storage", "artifactPlan.pcap.enabled", "never", STORAGE),
  "ArtifactPlan.pcapS3PathPrefix": designed("Storage", "artifactPlan.pcap.pathPrefix", "never", STORAGE),
  "ArtifactPlan.pcapUseCustomStorageEnabled": designed("Storage", "artifactPlan.storageDestination", "when-set", `${STORAGE} Blocking for data residency.`),
  "ArtifactPlan.loggingEnabled": implemented("advanced.loggingEnabled"),
  "ArtifactPlan.loggingUseCustomStorageEnabled": designed("Storage", "artifactPlan.storageDestination", "when-set", `${STORAGE} Blocking for data residency.`),
  "ArtifactPlan.transcriptPlan": implemented("advanced.transcriptPlan"),
  "ArtifactPlan.recordingPath": designed("Storage", "artifactPlan.recording.path", "never", STORAGE),
  "ArtifactPlan.structuredOutputIds": excluded("never", UNRESOLVED),
  "ArtifactPlan.structuredOutputs": implemented("artifactPlan.structuredOutputs"),
  "ArtifactPlan.scorecardIds": excluded("never", UNRESOLVED),
  "ArtifactPlan.scorecards": designed("PostCall", "artifactPlan.scorecards", "never", POST_CALL),
  "ArtifactPlan.loggingPath": designed("Storage", "artifactPlan.logging.path", "never", STORAGE),
  "TranscriptPlan.enabled": implemented("advanced.transcriptPlan.enabled"),
  "TranscriptPlan.assistantName": implemented("advanced.transcriptPlan.assistantName"),
  "TranscriptPlan.userName": implemented("advanced.transcriptPlan.userName"),
  "CreateStructuredOutputDTO.type": implemented("artifactPlan.structuredOutputs[].type"),
  "CreateStructuredOutputDTO.regex": implemented("artifactPlan.structuredOutputs[].regex"),
  "CreateStructuredOutputDTO.model": implemented("artifactPlan.structuredOutputs[].model"),
  "CreateStructuredOutputDTO.compliancePlan": implemented("artifactPlan.structuredOutputs[].compliancePlan"),
  "CreateStructuredOutputDTO.conditions": implemented("artifactPlan.structuredOutputs[].conditions"),
  "CreateStructuredOutputDTO.name": implemented("artifactPlan.structuredOutputs[].name"),
  "CreateStructuredOutputDTO.schema": implemented("artifactPlan.structuredOutputs[].schema"),
  "CreateStructuredOutputDTO.description": implemented("artifactPlan.structuredOutputs[].description"),
  "CreateStructuredOutputDTO.assistantIds": excluded("never", "An inline structured output belongs to the Assistant it is imported into."),
  "CreateStructuredOutputDTO.workflowIds": excluded("never", WORKFLOWS),
  "ComplianceOverride.forceStoreOnHipaaEnabled": implemented("artifactPlan.structuredOutputs[].compliancePlan.forceStoreOnHipaaEnabled"),
  "MinMessagesCondition.type": implemented("artifactPlan.structuredOutputs[].conditions[].type"),
  "MinMessagesCondition.count": implemented("artifactPlan.structuredOutputs[].conditions[].count"),
  "MinCallDurationCondition.type": implemented("artifactPlan.structuredOutputs[].conditions[].type"),
  "MinCallDurationCondition.seconds": implemented("artifactPlan.structuredOutputs[].conditions[].seconds"),
  "EndedReasonCondition.type": implemented("artifactPlan.structuredOutputs[].conditions[].type"),
  "EndedReasonCondition.operator": implemented("artifactPlan.structuredOutputs[].conditions[].operator"),
  "EndedReasonCondition.values": implemented("artifactPlan.structuredOutputs[].conditions[].values"),
};

/** Compliance: HIPAA is organization-wide in Acalys; the other plans are designed per Assistant. */
const COMPLIANCE_FIELDS: Readonly<Record<string, ImportClassification>> = {
  "CompliancePlan.hipaaEnabled": implemented("organization.mode", "HIPAA is organization-wide in Acalys, with no per-Assistant exception. The import never changes the organization's mode: `true` converts when the organization is already in HIPAA mode, and blocks otherwise."),
  "CompliancePlan.pciEnabled": designed("Compliance", "organization.mode", "when-set", `${COMPLIANCE} PCI would be an organization-wide mode, as HIPAA is.`),
  "CompliancePlan.securityFilterPlan": perMember("The security filter plan."),
  "CompliancePlan.recordingConsentPlan": perMember("The recording consent plan."),
};

/** Hooks fold into existing Acalys homes (owner decision). */
const HOOK_FIELDS: Readonly<Record<string, ImportClassification>> = {
  "CallHookCustomerSpeechTimeout.on": designed("M4", "speech.idlePrompts", "always", `${SPEECH} A timeout whose only action ends the call converts to \`advanced.silenceTimeoutSeconds\`.`),
  "CallHookCustomerSpeechTimeout.do": designed("M4", "speech.idlePrompts[].message", "always", SPEECH),
  "CallHookCustomerSpeechTimeout.options": perMember("The timeout options."),
  "CallHookCustomerSpeechTimeout.name": designed("M4", "speech.idlePrompts[].name", "never", SPEECH),
  "CustomerSpeechTimeoutOptions.timeoutSeconds": designed("M4", "speech.idlePrompts[].afterSeconds", "always", `${SPEECH} With only an end-call action it converts to \`advanced.silenceTimeoutSeconds\`.`),
  "CustomerSpeechTimeoutOptions.triggerMaxCount": designed("M4", "speech.idlePrompts[].maxTimes", "always", SPEECH),
  "CustomerSpeechTimeoutOptions.triggerResetMode": designed("M4", "speech.idlePrompts[].resetOnCustomerSpeech", "always", SPEECH),
  "CallHookModelResponseTimeout.on": designed("M4", "speech.slowResponseLine", "always", SPEECH),
  "CallHookModelResponseTimeout.do": designed("M4", "speech.slowResponseLine", "always", SPEECH),
  "CallHookCallEnding.on": designed("M4", "speech.endCallMessage", "always", SPEECH),
  "CallHookCallEnding.do": designed("M4", "speech.endCallMessage", "always", SPEECH),
  "CallHookCallEnding.filters": designed("M4", "speech.endCallMessage.onReasons", "always", SPEECH),
  "CallHookFilter.type": designed("M4", "speech.endCallMessage.onReasons", "always", SPEECH),
  "CallHookFilter.key": designed("M4", "speech.endCallMessage.onReasons", "always", SPEECH),
  "CallHookFilter.oneOf": designed("M4", "speech.endCallMessage.onReasons", "always", SPEECH),
  "CallHookAssistantSpeechInterrupted.on": designed("M4", "speech.interruption.acknowledgementLine", "always", SPEECH),
  "CallHookAssistantSpeechInterrupted.do": designed("M4", "speech.interruption.acknowledgementLine", "always", SPEECH),
  "CallHookCustomerSpeechInterrupted.on": designed("M4", "speech.interruption.acknowledgementLine", "always", SPEECH),
  "CallHookCustomerSpeechInterrupted.do": designed("M4", "speech.interruption.acknowledgementLine", "always", SPEECH),
  "SessionCreatedHook.on": implemented("runtimeServer.messages", "Subscribes the Runtime Server to `runtime.session.created`; blocking when no server URL is imported."),
  "SessionCreatedHook.do": implemented("runtimeServer.messages", "The customer's server acts on the message."),
  "SessionCreatedHook.name": excluded("never", "A hook name has no meaning once the hook is a message subscription."),
  "SayHookAction.type": designed("M4", "speech", "always", SPEECH),
  "SayHookAction.exact": designed("M4", "speech", "always", SPEECH),
  "SayHookAction.prompt": designed("M4", "speech.idlePrompts[].generate", "always", SPEECH),
  "ToolCallHookAction.type": implemented("runtimeServer.messages", "A Tool call from a hook is the customer's server acting on a runtime message; blocking when no server URL is imported."),
  "ToolCallHookAction.tool": implemented("runtimeServer.messages", "As above."),
  "ToolCallHookAction.toolId": excluded("always", UNRESOLVED),
  "MessageAddHookAction.type": excluded("always", "Acalys changes conversation context only through the model, Tool results and handoff context plans; a hidden injected message has no Acalys equivalent."),
  "MessageAddHookAction.message": excluded("always", "As above."),
  "MessageAddHookAction.triggerResponseEnabled": excluded("always", "As above."),
};

/** Other schemas with one home each. */
const OTHER_FIELDS: Readonly<Record<string, ImportClassification>> = {
  "OpenAIMessage.role": implemented("model.systemPrompt", "The system message is `systemPrompt`; the opening line is `firstMessage` (rename table)."),
  "OpenAIMessage.content": implemented("model.systemPrompt"),
  "ToolRef.toolId": excluded("always", UNRESOLVED),
  "ToolRef.version": excluded("always", UNRESOLVED),
  "KeypadInputPlan.enabled": designed("M4", "speech.keypadInput.enabled", "when-set", SPEECH),
  "KeypadInputPlan.timeoutSeconds": designed("M4", "speech.keypadInput.timeoutSeconds", "when-set", SPEECH),
  "KeypadInputPlan.delimiters": designed("M4", "speech.keypadInput.delimiter", "when-set", SPEECH),
  "MonitorPlan.listenEnabled": designed("Monitoring", "monitoring.listen.enabled", "never", "Live listen and control, built with the monitoring round."),
  "MonitorPlan.listenAuthenticationEnabled": designed("Monitoring", "monitoring.listen.authenticated", "never", "As above."),
  "MonitorPlan.controlEnabled": designed("Monitoring", "monitoring.control.enabled", "never", "As above."),
  "MonitorPlan.controlAuthenticationEnabled": designed("Monitoring", "monitoring.control.authenticated", "never", "As above."),
  "MonitorPlan.monitorIds": excluded("never", UNRESOLVED),
};

type SchemaRule = { readonly schemas: readonly string[]; readonly classify: (field: string) => ImportClassification };

/** Every schema not classified field by field, named explicitly. */
export const IMPORT_SCHEMA_RULES: readonly SchemaRule[] = [
  {
    schemas: [
      "WorkflowUserEditable", "ConversationNode", "ToolNode", "Edge", "AIEdgeCondition", "GlobalNodePlan",
      "WorkflowAnthropicModel", "WorkflowAnthropicBedrockModel", "WorkflowCustomModel", "WorkflowGoogleModel", "WorkflowOpenAIModel",
    ],
    classify: () => excluded("always", WORKFLOWS),
  },
  {
    schemas: ["CreateCodeToolDTO", "CreateBashToolDTO", "CreateComputerToolDTO", "CreateTextEditorToolDTO", "CodeToolEnvironmentVariable"],
    classify: () => excluded("always", CODE_TOOLS),
  },
  {
    schemas: [
      "CreateDtmfToolDTO", "CreateSmsToolDTO", "CreateSipRequestToolDTO", "CreateQueryToolDTO", "CreateMcpToolDTO", "McpToolMessages",
      "McpToolMetadata", "CreateSlackSendMessageToolDTO", "CreateGoogleSheetsRowAppendToolDTO", "CreateGoogleCalendarCheckAvailabilityToolDTO",
      "CreateGoogleCalendarCreateEventToolDTO", "CreateGoHighLevelCalendarAvailabilityToolDTO", "CreateGoHighLevelCalendarEventCreateToolDTO",
      "CreateGoHighLevelContactCreateToolDTO", "CreateGoHighLevelContactGetToolDTO", "KnowledgeBase", "CreateCustomKnowledgeBaseDTO",
    ],
    classify: (field) => designed("Integrations", `reusableTool.${field}`, "always", INTEGRATIONS),
  },
  {
    schemas: [
      "CreateTransferCallToolDTO", "TransferDestinationNumber", "TransferDestinationSip", "TransferDestinationAssistant",
      "TransferPlan", "TransferFallbackPlan",
    ],
    classify: (field) => designed("Telephony", `reusableTool.destinations[].${field}`, "always", TELEPHONY),
  },
  {
    schemas: [
      "CreateApiRequestToolDTO", "CreateFunctionToolDTO", "CreateEndCallToolDTO", "CreateVoicemailToolDTO", "OpenAIFunction",
      "OpenAIFunctionParameters", "ToolParameter", "VariableExtractionPlan", "VariableExtractionAlias", "ToolRejectionPlan",
      "ToolMessageStart", "ToolMessageComplete", "ToolMessageFailed", "ToolMessageDelayed", "Condition", "CustomMessage", "TextContent",
    ],
    classify: (field) => designed("I3", `reusableTool.${field}`, "always", TOOLS_I3),
  },
  {
    schemas: [
      "CreateHandoffToolDTO", "HandoffDestinationAssistant", "HandoffDestinationSquad", "HandoffDestinationDynamic",
      "ContextEngineeringPlanAll", "ContextEngineeringPlanNone", "ContextEngineeringPlanLastNMessages",
      "ContextEngineeringPlanUserAndAssistantMessages", "ContextEngineeringPlanPreviousAssistantMessages",
      "CreateSquadDTO", "SquadMemberDTO", "RegexCondition", "RegexOption", "LiquidCondition", "GroupCondition", "MessageTarget",
    ],
    classify: (field) => designed("I3", `squad.members[].handoffTools[].${field}`, "always", SQUADS_I3),
  },
  {
    schemas: ["AssistantOverrides"],
    classify: (field) => designed("I3", `squad.members[].assistantOverrides.${field}`, "always", SQUADS_I3),
  },
  {
    schemas: ["GoogleVoicemailDetectionPlan", "OpenAIVoicemailDetectionPlan", "VapiVoicemailDetectionPlan"],
    classify: (field) => implemented(`advanced.voicemailDetection.${RUNTIME_VOICEMAIL_FIELDS[field] ?? field}`),
  },
  {
    schemas: ["VoicemailDetectionBackoffPlan"],
    classify: (field) => implemented(`advanced.voicemailDetection.backoff.${field}`),
  },
  {
    schemas: ["TwilioVoicemailDetectionPlan"],
    classify: (field) => implemented(`advanced.voicemailDetection.${CARRIER_VOICEMAIL_FIELDS[field] ?? field}`),
  },
  {
    schemas: ["SystemMessage", "UserMessage", "AssistantMessage", "ToolMessage", "DeveloperMessage", "ToolCall", "ToolCallFunction"],
    classify: () => excluded("never", TRANSCRIPT_OUTPUT),
  },
  {
    schemas: ["CreateScorecardDTO", "ScorecardMetric", "NumberComparatorScorecardMetricCondition", "BooleanComparatorScorecardMetricCondition"],
    classify: (field) => (field === "assistantIds" || field === "structuredOutputId"
      ? excluded("never", UNRESOLVED)
      : designed("PostCall", `artifactPlan.scorecards[].${field}`, "never", POST_CALL)),
  },
  { schemas: ["SecurityFilterPlan"], classify: (field) => designed("Compliance", `advanced.securityFilter.${field}`, "when-set", COMPLIANCE) },
  {
    schemas: ["RecordingConsentPlanStayOnLine", "RecordingConsentPlanVerbal"],
    classify: (field) => designed("Compliance", `advanced.recordingConsent.${field}`, "always", COMPLIANCE),
  },
  {
    schemas: ["JsonSchema"],
    classify: () => perMember("A JSON Schema is carried verbatim inside the field that owns it (an output schema, a Tool body)."),
  },
  { schemas: ["LangfuseObservabilityPlan"], classify: (field) => designed("Integrations", `integrations.observability.${field}`, "never", "Observability integrations are configured once for the organization.") },
  { schemas: ["TransportConfigurationTwilio"], classify: (field) => designed("Telephony", `phoneNumber.transport.${field}`, "never", "Carrier transport settings belong to the Phone Number.") },
  { schemas: ["TavusConversationProperties"], classify: (field) => designed("M7e", `voice.${field}`, "when-set", "Provider-specific voice settings land with the voice adapter round that sends them.") },
  {
    schemas: ["GladiaVocabularyItemDTO", "SpeechmaticsCustomVocabularyItem", "SonioxContextGeneralItem"],
    classify: (field) => designed("M7d", `transcriber.vocabulary[].${field}`, "when-set", "Transcriber vocabulary lands with the transcriber adapter round that sends it."),
  },
];

/**
 * Where a reference schema reached under one top-level Assistant field has a different Acalys home
 * than it has elsewhere. Keyed by that top-level field; only the fields listed are overridden.
 */
export const IMPORT_CONTEXT_OVERRIDES: Readonly<Record<string, Readonly<Record<string, ImportClassification>>>> = {
  // The Assistant's own server is the Acalys Runtime Server. The same `Server` shape under a custom
  // provider keeps its model-layer classification.
  server: {
    "Server.url": implemented("runtimeServer.url"),
    "Server.timeoutSeconds": implemented("runtimeServer.timeoutSeconds"),
    "Server.credentialId": excluded("always", UNRESOLVED),
    "Server.staticIpAddressesEnabled": implemented("runtimeServer.networkPolicy.staticEgressEnabled"),
    "Server.encryptedPaths": designed("Integrations", "runtimeServer.encryptionPolicy.encryptedPaths", "when-set", "Acalys has no payload encryption plan yet, so encrypted paths are refused rather than stored unapplied."),
    "Server.backoffPlan": implemented("runtimeServer.retryPolicy"),
    "BackoffPlan.type": implemented("runtimeServer.retryPolicy.strategy"),
    "BackoffPlan.maxRetries": implemented("runtimeServer.retryPolicy.maxRetries"),
    "BackoffPlan.baseDelaySeconds": implemented("runtimeServer.retryPolicy.baseDelaySeconds", "Vapi allows 0; Acalys requires at least 1, so 0 is reported as an invalid value."),
    "BackoffPlan.excludedStatusCodes": implemented("runtimeServer.retryPolicy.nonRetryableStatusCodes"),
  },
  // Regex options inside a voice's format plan replacements are already an Acalys voice field.
  voice: {
    "RegexOption.type": implemented("voice.chunkPlan.formatPlan.replacements[].options[].type"),
    "RegexOption.enabled": implemented("voice.chunkPlan.formatPlan.replacements[].options[].enabled"),
  },
};

/** Model-layer fields whose import behaviour differs from their model-layer home, on every model provider schema. */
const MODEL_FIELD_OVERRIDES: Readonly<Record<string, ImportClassification>> = {
  tools: designed("I3", "reusableTools", "always", TOOLS_I3),
  toolIds: excluded("always", UNRESOLVED),
  toolRefs: excluded("always", UNRESOLVED),
  knowledgeBase: designed("Integrations", "reusableTool.query.knowledgeBases", "always", `${INTEGRATIONS} Knowledge-base file ids are Vapi ids and never resolve.`),
};

const EXPLICIT: Readonly<Record<string, ImportClassification>> = {
  ...ASSISTANT_FIELDS, ...ANALYSIS_FIELDS, ...COMPLIANCE_FIELDS, ...HOOK_FIELDS, ...OTHER_FIELDS,
};

/** Every explicit key, for the staleness check: each must still name an inventory field. */
export const EXPLICIT_IMPORT_KEYS: readonly string[] = Object.keys(EXPLICIT);

const RULE_BY_SCHEMA = new Map<string, SchemaRule>();
for (const rule of IMPORT_SCHEMA_RULES) for (const schema of rule.schemas) RULE_BY_SCHEMA.set(schema, rule);

/** A model-layer classification, restated as what the import does with it. */
function fromModelLayer(coverage: FieldCoverage): ImportClassification {
  if (coverage.status === "implemented") return implemented(coverage.home, coverage.note);
  if (coverage.status === "deferred") return designed(coverage.round, coverage.home, "when-set", coverage.reason);
  // The model layer excludes the reference platform's own managed providers: a provider Acalys will
  // never run changes what the call does, so it blocks.
  return excluded("always", coverage.reason);
}

/**
 * The classification of one reference field, or null when nobody has decided where it lives.
 *
 * `context` is the top-level Assistant field the value sits under (`server`, `voice`, ...), for the
 * few shapes whose Acalys home depends on it. Checked in order: secret, credential shape, context
 * override, explicit field, schema rule, model-layer override, model-layer table.
 */
export function importClassificationFor(
  entry: Pick<VapiAssistantField, "schema" | "field">,
  context?: string,
): ImportClassification | null {
  const key = `${entry.schema}.${entry.field}`;
  if (SECRET_FIELD_NAMES.has(entry.field) || CREDENTIAL_SCHEMA.test(entry.schema) || CREDENTIAL_SHAPES.has(entry.schema)) {
    return { status: "secret", createIn: credentialHomeFor(entry.schema) };
  }
  const override = context === undefined ? undefined : IMPORT_CONTEXT_OVERRIDES[context]?.[key];
  if (override) return override;
  const explicit = EXPLICIT[key];
  if (explicit) return explicit;
  const rule = RULE_BY_SCHEMA.get(entry.schema);
  if (rule) return rule.classify(entry.field);
  const coverage = coverageFor(entry);
  if (!coverage) return null;
  if (/Model$/.test(entry.schema) && MODEL_FIELD_OVERRIDES[entry.field]) return MODEL_FIELD_OVERRIDES[entry.field]!;
  return fromModelLayer(coverage);
}

/** Where the customer creates what a never-imported secret or credential stood for. */
function credentialHomeFor(schema: string): string {
  if (/S3|Gcp|Cloudflare|Supabase|Bucket/.test(schema)) return "Organization storage destination";
  if (/Twilio|Vonage|SipTrunk|ByoSip/.test(schema)) return "Phone Numbers and carrier connections";
  if (/Make|GoHighLevel|Slack|GoogleCalendar|GoogleSheets|Email|Webhook|Langfuse/.test(schema)) return "Organization integrations";
  return "Organization credentials";
}
