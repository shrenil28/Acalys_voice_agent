# Model layer: reference-platform field inventory

> **Generated. Do not edit by hand.** Regenerate with `node scripts/generate-vapi-model-inventory.mjs`.
>
> Source: `https://api.vapi.ai/api-json` · OpenAPI 3.0.0 · spec SHA-256 `cdbbb87411a5974ff9b8ec02dd3bf242adc71522b4287d6eda8e16f4bd22b1b3` · 987 schemas · retrieved 2026-09-14.
>
> Catalogue data digest (`backend/src/modules/model-catalog/reference-catalog.generated.ts`): `09d165f5eaa0dba821f4868659cee49ac0f36fa4f8b9b30e4ed267ec56de5025`.
>
> Field list digest (`backend/src/modules/model-catalog/reference-fields.generated.ts`): `07e092a56d1abef2a0582c3dc51cfc7e15ddb0bf453c495f0528f6cce44561bc` · 1018 fields.

This is the **capability floor** for the Acalys model layer: every field below must have exactly one
home in the Acalys configuration shape (see `docs/MODEL_LAYER_LEDGER.md`, configuration design rules).
It is an inventory of what customers can configure, not a design to copy.

## Provider index

**Model providers (17):** `anthropic`, `anthropic-bedrock`, `anyscale`, `cerebras`, `custom-llm`, `deepinfra`, `deep-seek`, `google`, `groq`, `inflection-ai`, `minimax`, `openai`, `openrouter`, `perplexity-ai`, `together-ai`, `xai`, `vapi`

**Transcriber providers (14):** `assembly-ai`, `azure`, `custom-transcriber`, `deepgram`, `11labs`, `gladia`, `google`, `speechmatics`, `talkscriber`, `openai`, `cartesia`, `soniox`, `xai`, `vapi`

**Voice providers (20):** `azure`, `cartesia`, `custom-voice`, `deepgram`, `11labs`, `hume`, `lmnt`, `neuphonic`, `openai`, `playht`, `wellsaid`, `rime-ai`, `smallest-ai`, `tavus`, `vapi`, `sesame`, `inworld`, `minimax`, `xai`, `microsoft`

## Model providers

### AnthropicModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `model` | yes | string |  | (15) `claude-3-opus-20240229`, `claude-3-sonnet-20240229`, `claude-3-haiku-20240307`, `claude-3-5-sonnet-20240620`, `claude-3-5-sonnet-20241022`, `claude-3-5-haiku-20241022`, `claude-3-7-sonnet-20250219`, `claude-opus-4-20250514`, `claude-opus-4-5-20251101`, `claude-opus-4-6`, `claude-sonnet-4-20250514`, `claude-sonnet-4-5-20250929`, `claude-sonnet-4-6`, `claude-sonnet-5`, `claude-haiku-4-5-20251001` |
| `provider` | yes | string |  | (1) `anthropic` |
| `thinking` |  | AnthropicThinkingConfig |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### AnthropicThinkingConfig

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `enabled` |
| `budgetTokens` | yes | number | minimum=1024, maximum=100000 |  |

### AnthropicBedrockModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `provider` | yes | string |  | (1) `anthropic-bedrock` |
| `model` | yes | string |  | (15) `claude-3-opus-20240229`, `claude-3-sonnet-20240229`, `claude-3-haiku-20240307`, `claude-3-5-sonnet-20240620`, `claude-3-5-sonnet-20241022`, `claude-3-5-haiku-20241022`, `claude-3-7-sonnet-20250219`, `claude-opus-4-20250514`, `claude-opus-4-5-20251101`, `claude-opus-4-6`, `claude-sonnet-4-20250514`, `claude-sonnet-4-5-20250929`, `claude-sonnet-4-6`, `claude-haiku-4-5-20251001`, `global.anthropic.claude-haiku-4-5-20251001-v1:0` |
| `fallbackModels` |  | array<string> | maxItems=1 | (15) `claude-3-opus-20240229`, `claude-3-sonnet-20240229`, `claude-3-haiku-20240307`, `claude-3-5-sonnet-20240620`, `claude-3-5-sonnet-20241022`, `claude-3-5-haiku-20241022`, `claude-3-7-sonnet-20250219`, `claude-opus-4-20250514`, `claude-opus-4-5-20251101`, `claude-opus-4-6`, `claude-sonnet-4-20250514`, `claude-sonnet-4-5-20250929`, `claude-sonnet-4-6`, `claude-haiku-4-5-20251001`, `global.anthropic.claude-haiku-4-5-20251001-v1:0` |
| `thinking` |  | AnthropicThinkingConfig |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### AnyscaleModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `provider` | yes | string |  | (1) `anyscale` |
| `model` | yes | string |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### CerebrasModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `model` | yes | string |  | (2) `llama3.1-8b`, `llama-3.3-70b` |
| `provider` | yes | string |  | (1) `cerebras` |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### CustomLLMModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `provider` | yes | string |  | (1) `custom-llm` |
| `metadataSendMode` |  | string |  | (3) `off`, `variable`, `destructured` |
| `headers` |  | object |  |  |
| `url` | yes | string |  |  |
| `wordLevelConfidenceEnabled` |  | boolean |  |  |
| `timeoutSeconds` |  | number | minimum=0, maximum=300 |  |
| `model` | yes | string |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### DeepInfraModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `provider` | yes | string |  | (1) `deepinfra` |
| `model` | yes | string |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### DeepSeekModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `model` | yes | string |  | (2) `deepseek-chat`, `deepseek-reasoner` |
| `provider` | yes | string |  | (1) `deep-seek` |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### GoogleModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `model` | yes | string |  | (17) `gemini-3.5-flash`, `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.0-flash-thinking-exp`, `gemini-2.0-pro-exp-02-05`, `gemini-2.0-flash`, `gemini-2.0-flash-lite`, `gemini-2.0-flash-exp`, `gemini-2.0-flash-realtime-exp`, `gemini-1.5-flash`, `gemini-1.5-flash-002`, `gemini-1.5-pro`, `gemini-1.5-pro-002`, `gemini-1.0-pro` |
| `provider` | yes | string |  | (1) `google` |
| `realtimeConfig` |  | GoogleRealtimeConfig |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### GoogleRealtimeConfig

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `topP` |  | number |  |  |
| `topK` |  | number |  |  |
| `presencePenalty` |  | number |  |  |
| `frequencyPenalty` |  | number |  |  |
| `speechConfig` |  | GeminiMultimodalLiveSpeechConfig |  |  |

### GeminiMultimodalLiveSpeechConfig

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `voiceConfig` | yes | GeminiMultimodalLiveVoiceConfig |  |  |

### GeminiMultimodalLiveVoiceConfig

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `prebuiltVoiceConfig` | yes | GeminiMultimodalLivePrebuiltVoiceConfig |  |  |

### GeminiMultimodalLivePrebuiltVoiceConfig

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `voiceName` | yes | string |  | (5) `Puck`, `Charon`, `Kore`, `Fenrir`, `Aoede` |

### GroqModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `model` | yes | string |  | (14) `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `deepseek-r1-distill-llama-70b`, `llama-3.3-70b-versatile`, `llama-3.1-405b-reasoning`, `llama-3.1-8b-instant`, `llama3-8b-8192`, `llama3-70b-8192`, `gemma2-9b-it`, `moonshotai/kimi-k2-instruct-0905`, `meta-llama/llama-4-scout-17b-16e-instruct`, `mistral-saba-24b`, `compound-beta`, `compound-beta-mini` |
| `provider` | yes | string |  | (1) `groq` |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### InflectionAIModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `model` | yes | string |  | (1) `inflection_3_pi` |
| `provider` | yes | string |  | (1) `inflection-ai` |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### MinimaxLLMModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `provider` | yes | string |  | (1) `minimax` |
| `model` | yes | string |  | (1) `MiniMax-M2.7` |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### OpenAIModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `speaker` |  | OpenAISpeaker |  |  |
| `reasoner` |  | OpenAIReasoner |  |  |
| `provider` | yes | string |  | (1) `openai` |
| `model` | yes | string |  | (156) `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`, `chat-latest`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.4-nano`, `gpt-5.2`, `gpt-5.2-chat-latest`, `gpt-5.1`, `gpt-5.1-chat-latest`, `gpt-5`, `gpt-5-chat-latest`, `gpt-5-mini`, `gpt-5-nano`, `gpt-4.1-2025-04-14`, `gpt-4.1-mini-2025-04-14`, `gpt-4.1-nano-2025-04-14`, `gpt-4.1`, `gpt-4.1-mini`, `gpt-4.1-nano`, `chatgpt-4o-latest`, `o3`, `o3-mini`, `o4-mini`, `o1-mini`, `o1-mini-2024-09-12`, `gpt-4o-realtime-preview-2024-10-01`, `gpt-4o-realtime-preview-2024-12-17`, `gpt-4o-mini-realtime-preview-2024-12-17`, `gpt-realtime-2025-08-28`, `gpt-realtime-mini-2025-12-15`, `gpt-realtime-2`, `gpt-4o-mini-2024-07-18`, `gpt-4o-mini`, `gpt-4o`, `gpt-4o-2024-05-13`, `gpt-4o-2024-08-06`, `gpt-4o-2024-11-20`, `gpt-4-turbo`, `gpt-4-turbo-2024-04-09`, `gpt-4-turbo-preview`, `gpt-4-0125-preview`, `gpt-4-1106-preview`, `gpt-4`, `gpt-4-0613`, `gpt-3.5-turbo`, `gpt-3.5-turbo-0125`, `gpt-3.5-turbo-1106`, `gpt-3.5-turbo-16k`, `gpt-3.5-turbo-0613`, `gpt-5.6-luna:westus3`, `gpt-5.6-terra:westus3`, `gpt-5.6-sol:westus3`, `gpt-5.4:eastus2`, `gpt-5.4:swedencentral`, `gpt-5.4-mini:eastus2`, `gpt-5.4-mini:swedencentral`, `gpt-5.4-nano:eastus2`, `gpt-5.4-nano:swedencentral`, `gpt-5.2:eastus2`, `gpt-5.2:swedencentral`, `gpt-5.1:eastus2`, `gpt-5.1:swedencentral`, `gpt-5:eastus2`, `gpt-5:swedencentral`, `gpt-5:canadaeast`, `gpt-5:eastus`, `gpt-5:westeurope`, `gpt-5:germanywestcentral`, `gpt-5:polandcentral`, `gpt-5:spaincentral`, `gpt-5-mini:eastus2`, `gpt-5-mini:swedencentral`, `gpt-5-mini:westeurope`, `gpt-5-mini:germanywestcentral`, `gpt-5-mini:polandcentral`, `gpt-5-mini:spaincentral`, `gpt-5-nano:eastus2`, `gpt-5-nano:swedencentral`, `gpt-4.1-2025-04-14:westus`, `gpt-4.1-2025-04-14:eastus2`, `gpt-4.1-2025-04-14:eastus`, `gpt-4.1-2025-04-14:westus3`, `gpt-4.1-2025-04-14:northcentralus`, `gpt-4.1-2025-04-14:southcentralus`, `gpt-4.1-2025-04-14:westeurope`, `gpt-4.1-2025-04-14:germanywestcentral`, `gpt-4.1-2025-04-14:polandcentral`, `gpt-4.1-2025-04-14:spaincentral`, `gpt-4.1-mini-2025-04-14:westus`, `gpt-4.1-mini-2025-04-14:eastus2`, `gpt-4.1-mini-2025-04-14:eastus`, `gpt-4.1-mini-2025-04-14:westus3`, `gpt-4.1-mini-2025-04-14:northcentralus`, `gpt-4.1-mini-2025-04-14:southcentralus`, `gpt-4.1-mini-2025-04-14:westeurope`, `gpt-4.1-mini-2025-04-14:germanywestcentral`, `gpt-4.1-mini-2025-04-14:polandcentral`, `gpt-4.1-mini-2025-04-14:spaincentral`, `gpt-4.1-nano-2025-04-14:westus`, `gpt-4.1-nano-2025-04-14:eastus2`, `gpt-4.1-nano-2025-04-14:westus3`, `gpt-4.1-nano-2025-04-14:northcentralus`, `gpt-4.1-nano-2025-04-14:southcentralus`, `gpt-4o-2024-11-20:swedencentral`, `gpt-4o-2024-11-20:westus`, `gpt-4o-2024-11-20:eastus2`, `gpt-4o-2024-11-20:eastus`, `gpt-4o-2024-11-20:westus3`, `gpt-4o-2024-11-20:southcentralus`, `gpt-4o-2024-11-20:westeurope`, `gpt-4o-2024-11-20:germanywestcentral`, `gpt-4o-2024-11-20:polandcentral`, `gpt-4o-2024-11-20:spaincentral`, `gpt-4o-2024-08-06:westus`, `gpt-4o-2024-08-06:westus3`, `gpt-4o-2024-08-06:eastus`, `gpt-4o-2024-08-06:eastus2`, `gpt-4o-2024-08-06:northcentralus`, `gpt-4o-2024-08-06:southcentralus`, `gpt-4o-mini-2024-07-18:westus`, `gpt-4o-mini-2024-07-18:westus3`, `gpt-4o-mini-2024-07-18:eastus`, `gpt-4o-mini-2024-07-18:eastus2`, `gpt-4o-mini-2024-07-18:northcentralus`, `gpt-4o-mini-2024-07-18:southcentralus`, `gpt-4o-2024-05-13:eastus2`, `gpt-4o-2024-05-13:eastus`, `gpt-4o-2024-05-13:northcentralus`, `gpt-4o-2024-05-13:southcentralus`, `gpt-4o-2024-05-13:westus3`, `gpt-4o-2024-05-13:westus`, `gpt-4-turbo-2024-04-09:eastus2`, `gpt-4-0125-preview:eastus`, `gpt-4-0125-preview:northcentralus`, `gpt-4-0125-preview:southcentralus`, `gpt-4-1106-preview:australiaeast`, `gpt-4-1106-preview:canadaeast`, `gpt-4-1106-preview:france`, `gpt-4-1106-preview:india`, `gpt-4-1106-preview:norway`, `gpt-4-1106-preview:swedencentral`, `gpt-4-1106-preview:uk`, `gpt-4-1106-preview:westus`, `gpt-4-1106-preview:westus3`, `gpt-4-0613:canadaeast`, `gpt-3.5-turbo-0125:canadaeast`, `gpt-3.5-turbo-0125:northcentralus`, `gpt-3.5-turbo-0125:southcentralus`, `gpt-3.5-turbo-1106:canadaeast`, `gpt-3.5-turbo-1106:westus`, `gpt-4.1:australiaeast`, `gpt-4o:australiaeast`, `gpt-5.4-mini:australiaeast` |
| `fallbackModels` |  | array<string> |  | (156) `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`, `chat-latest`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.4-nano`, `gpt-5.2`, `gpt-5.2-chat-latest`, `gpt-5.1`, `gpt-5.1-chat-latest`, `gpt-5`, `gpt-5-chat-latest`, `gpt-5-mini`, `gpt-5-nano`, `gpt-4.1-2025-04-14`, `gpt-4.1-mini-2025-04-14`, `gpt-4.1-nano-2025-04-14`, `gpt-4.1`, `gpt-4.1-mini`, `gpt-4.1-nano`, `chatgpt-4o-latest`, `o3`, `o3-mini`, `o4-mini`, `o1-mini`, `o1-mini-2024-09-12`, `gpt-4o-realtime-preview-2024-10-01`, `gpt-4o-realtime-preview-2024-12-17`, `gpt-4o-mini-realtime-preview-2024-12-17`, `gpt-realtime-2025-08-28`, `gpt-realtime-mini-2025-12-15`, `gpt-realtime-2`, `gpt-4o-mini-2024-07-18`, `gpt-4o-mini`, `gpt-4o`, `gpt-4o-2024-05-13`, `gpt-4o-2024-08-06`, `gpt-4o-2024-11-20`, `gpt-4-turbo`, `gpt-4-turbo-2024-04-09`, `gpt-4-turbo-preview`, `gpt-4-0125-preview`, `gpt-4-1106-preview`, `gpt-4`, `gpt-4-0613`, `gpt-3.5-turbo`, `gpt-3.5-turbo-0125`, `gpt-3.5-turbo-1106`, `gpt-3.5-turbo-16k`, `gpt-3.5-turbo-0613`, `gpt-5.6-luna:westus3`, `gpt-5.6-terra:westus3`, `gpt-5.6-sol:westus3`, `gpt-5.4:eastus2`, `gpt-5.4:swedencentral`, `gpt-5.4-mini:eastus2`, `gpt-5.4-mini:swedencentral`, `gpt-5.4-nano:eastus2`, `gpt-5.4-nano:swedencentral`, `gpt-5.2:eastus2`, `gpt-5.2:swedencentral`, `gpt-5.1:eastus2`, `gpt-5.1:swedencentral`, `gpt-5:eastus2`, `gpt-5:swedencentral`, `gpt-5:canadaeast`, `gpt-5:eastus`, `gpt-5:westeurope`, `gpt-5:germanywestcentral`, `gpt-5:polandcentral`, `gpt-5:spaincentral`, `gpt-5-mini:eastus2`, `gpt-5-mini:swedencentral`, `gpt-5-mini:westeurope`, `gpt-5-mini:germanywestcentral`, `gpt-5-mini:polandcentral`, `gpt-5-mini:spaincentral`, `gpt-5-nano:eastus2`, `gpt-5-nano:swedencentral`, `gpt-4.1-2025-04-14:westus`, `gpt-4.1-2025-04-14:eastus2`, `gpt-4.1-2025-04-14:eastus`, `gpt-4.1-2025-04-14:westus3`, `gpt-4.1-2025-04-14:northcentralus`, `gpt-4.1-2025-04-14:southcentralus`, `gpt-4.1-2025-04-14:westeurope`, `gpt-4.1-2025-04-14:germanywestcentral`, `gpt-4.1-2025-04-14:polandcentral`, `gpt-4.1-2025-04-14:spaincentral`, `gpt-4.1-mini-2025-04-14:westus`, `gpt-4.1-mini-2025-04-14:eastus2`, `gpt-4.1-mini-2025-04-14:eastus`, `gpt-4.1-mini-2025-04-14:westus3`, `gpt-4.1-mini-2025-04-14:northcentralus`, `gpt-4.1-mini-2025-04-14:southcentralus`, `gpt-4.1-mini-2025-04-14:westeurope`, `gpt-4.1-mini-2025-04-14:germanywestcentral`, `gpt-4.1-mini-2025-04-14:polandcentral`, `gpt-4.1-mini-2025-04-14:spaincentral`, `gpt-4.1-nano-2025-04-14:westus`, `gpt-4.1-nano-2025-04-14:eastus2`, `gpt-4.1-nano-2025-04-14:westus3`, `gpt-4.1-nano-2025-04-14:northcentralus`, `gpt-4.1-nano-2025-04-14:southcentralus`, `gpt-4o-2024-11-20:swedencentral`, `gpt-4o-2024-11-20:westus`, `gpt-4o-2024-11-20:eastus2`, `gpt-4o-2024-11-20:eastus`, `gpt-4o-2024-11-20:westus3`, `gpt-4o-2024-11-20:southcentralus`, `gpt-4o-2024-11-20:westeurope`, `gpt-4o-2024-11-20:germanywestcentral`, `gpt-4o-2024-11-20:polandcentral`, `gpt-4o-2024-11-20:spaincentral`, `gpt-4o-2024-08-06:westus`, `gpt-4o-2024-08-06:westus3`, `gpt-4o-2024-08-06:eastus`, `gpt-4o-2024-08-06:eastus2`, `gpt-4o-2024-08-06:northcentralus`, `gpt-4o-2024-08-06:southcentralus`, `gpt-4o-mini-2024-07-18:westus`, `gpt-4o-mini-2024-07-18:westus3`, `gpt-4o-mini-2024-07-18:eastus`, `gpt-4o-mini-2024-07-18:eastus2`, `gpt-4o-mini-2024-07-18:northcentralus`, `gpt-4o-mini-2024-07-18:southcentralus`, `gpt-4o-2024-05-13:eastus2`, `gpt-4o-2024-05-13:eastus`, `gpt-4o-2024-05-13:northcentralus`, `gpt-4o-2024-05-13:southcentralus`, `gpt-4o-2024-05-13:westus3`, `gpt-4o-2024-05-13:westus`, `gpt-4-turbo-2024-04-09:eastus2`, `gpt-4-0125-preview:eastus`, `gpt-4-0125-preview:northcentralus`, `gpt-4-0125-preview:southcentralus`, `gpt-4-1106-preview:australiaeast`, `gpt-4-1106-preview:canadaeast`, `gpt-4-1106-preview:france`, `gpt-4-1106-preview:india`, `gpt-4-1106-preview:norway`, `gpt-4-1106-preview:swedencentral`, `gpt-4-1106-preview:uk`, `gpt-4-1106-preview:westus`, `gpt-4-1106-preview:westus3`, `gpt-4-0613:canadaeast`, `gpt-3.5-turbo-0125:canadaeast`, `gpt-3.5-turbo-0125:northcentralus`, `gpt-3.5-turbo-0125:southcentralus`, `gpt-3.5-turbo-1106:canadaeast`, `gpt-3.5-turbo-1106:westus`, `gpt-4.1:australiaeast`, `gpt-4o:australiaeast`, `gpt-5.4-mini:australiaeast` |
| `toolStrictCompatibilityMode` |  | string |  | (2) `strip-parameters-with-unsupported-validation`, `strip-unsupported-validation` |
| `promptCacheRetention` |  | string |  | (2) `in_memory`, `24h` |
| `promptCacheKey` |  | string | maxLength=64 |  |
| `reasoningEffort` |  | string |  | (6) `minimal`, `none`, `low`, `medium`, `high`, `xhigh` |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### OpenAISpeaker

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `instructions` |  | string |  |  |
| `personalityPacks` |  | array<string> |  | (4) `eager-listener`, `idle-hummer`, `bouncy`, `unhurried` |

### OpenAIReasoner

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` |  | string | default="openai" | (1) `openai` |
| `model` |  | string | default="gpt-5.6-terra" | (3) `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` |
| `reasoningEffort` |  | string | default="low" | (6) `none`, `low`, `medium`, `high`, `xhigh`, `max` |
| `instructions` |  | string |  |  |

### OpenRouterModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `provider` | yes | string |  | (1) `openrouter` |
| `model` | yes | string |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### PerplexityAIModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `provider` | yes | string |  | (1) `perplexity-ai` |
| `model` | yes | string |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### TogetherAIModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `provider` | yes | string |  | (1) `together-ai` |
| `model` | yes | string |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### XaiModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `model` | yes | string |  | (8) `grok-beta`, `grok-2`, `grok-3`, `grok-4-fast-reasoning`, `grok-4-fast-non-reasoning`, `grok-4.20-0309-reasoning`, `grok-4.20-0309-non-reasoning`, `grok-4.3` |
| `provider` | yes | string |  | (1) `xai` |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `maxTokens` |  | number | minimum=50, maximum=10000 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

### VapiModel

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `messages` |  | array<OpenAIMessage> |  |  |
| `tools` |  | array<CreateApiRequestToolDTO \| CreateBashToolDTO \| CreateCodeToolDTO \| CreateComputerToolDTO \| CreateDtmfToolDTO \| CreateEndCallToolDTO \| CreateFunctionToolDTO \| CreateGoHighLevelCalendarAvailabilityToolDTO \| CreateGoHighLevelCalendarEventCreateToolDTO \| CreateGoHighLevelContactCreateToolDTO \| CreateGoHighLevelContactGetToolDTO \| CreateGoogleCalendarCheckAvailabilityToolDTO \| CreateGoogleCalendarCreateEventToolDTO \| CreateGoogleSheetsRowAppendToolDTO \| CreateHandoffToolDTO \| CreateMcpToolDTO \| CreateQueryToolDTO \| CreateSlackSendMessageToolDTO \| CreateSmsToolDTO \| CreateTextEditorToolDTO \| CreateTransferCallToolDTO \| CreateSipRequestToolDTO \| CreateVoicemailToolDTO> |  |  |
| `toolIds` |  | array<string> |  |  |
| `toolRefs` |  | array<ToolRef> |  |  |
| `knowledgeBase` |  | CreateCustomKnowledgeBaseDTO |  |  |
| `model` |  | string |  |  |
| `version` |  | string |  | (2) `latest`, `1` |
| `provider` | yes | string |  | (1) `vapi` |
| `workflowId` |  | string |  |  |
| `workflow` |  | WorkflowUserEditable |  |  |
| `temperature` |  | number | minimum=0, maximum=2 |  |
| `emotionRecognitionEnabled` |  | boolean |  |  |
| `numFastTurns` |  | number | minimum=0 |  |

## Transcriber providers

### AssemblyAITranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `assembly-ai` |
| `language` |  | string |  | (2) `multi`, `en` |
| `confidenceThreshold` |  | number | minimum=0, maximum=1 |  |
| `formatTurns` |  | boolean |  |  |
| `endOfTurnConfidenceThreshold` |  | number | minimum=0, maximum=1 |  |
| `minEndOfTurnSilenceWhenConfident` |  | number | minimum=0 |  |
| `wordFinalizationMaxWaitTime` |  | number | minimum=0 |  |
| `maxTurnSilence` |  | number | minimum=0 |  |
| `vadAssistedEndpointingEnabled` |  | boolean |  |  |
| `mode` |  | string |  | (3) `max_accuracy`, `min_latency`, `balanced` |
| `prompt` |  | string | maxLength=1750 |  |
| `agentContext` |  | string | maxLength=1750 |  |
| `languageCodes` |  | array<string> |  | (18) `en`, `es`, `fr`, `de`, `it`, `pt`, `tr`, `nl`, `sv`, `no`, `da`, `fi`, `hi`, `vi`, `ar`, `he`, `ja`, `zh` |
| `speechModel` |  | string |  | (3) `universal-streaming-english`, `universal-streaming-multilingual`, `universal-3-5-pro` |
| `realtimeUrl` |  | string |  |  |
| `wordBoost` |  | array<string> |  |  |
| `keytermsPrompt` |  | array<string> |  |  |
| `endUtteranceSilenceThreshold` |  | number |  |  |
| `disablePartialTranscripts` |  | boolean |  |  |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### FallbackTranscriberPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `transcribers` |  | array<FallbackAssemblyAITranscriber \| FallbackAzureSpeechTranscriber \| FallbackCustomTranscriber \| FallbackDeepgramTranscriber \| FallbackElevenLabsTranscriber \| FallbackGladiaTranscriber \| FallbackGoogleTranscriber \| FallbackTalkscriberTranscriber \| FallbackSpeechmaticsTranscriber \| FallbackOpenAITranscriber \| FallbackCartesiaTranscriber \| FallbackSonioxTranscriber \| FallbackXaiTranscriber> |  |  |

### FallbackAssemblyAITranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `assembly-ai` |
| `language` |  | string |  | (2) `multi`, `en` |
| `confidenceThreshold` |  | number | minimum=0, maximum=1 |  |
| `formatTurns` |  | boolean |  |  |
| `endOfTurnConfidenceThreshold` |  | number | minimum=0, maximum=1 |  |
| `minEndOfTurnSilenceWhenConfident` |  | number | minimum=0 |  |
| `wordFinalizationMaxWaitTime` |  | number | minimum=0 |  |
| `maxTurnSilence` |  | number | minimum=0 |  |
| `vadAssistedEndpointingEnabled` |  | boolean |  |  |
| `mode` |  | string |  | (3) `max_accuracy`, `min_latency`, `balanced` |
| `prompt` |  | string | maxLength=1750 |  |
| `agentContext` |  | string | maxLength=1750 |  |
| `languageCodes` |  | array<string> |  | (18) `en`, `es`, `fr`, `de`, `it`, `pt`, `tr`, `nl`, `sv`, `no`, `da`, `fi`, `hi`, `vi`, `ar`, `he`, `ja`, `zh` |
| `speechModel` |  | string |  | (3) `universal-streaming-english`, `universal-streaming-multilingual`, `universal-3-5-pro` |
| `realtimeUrl` |  | string |  |  |
| `wordBoost` |  | array<string> |  |  |
| `keytermsPrompt` |  | array<string> |  |  |
| `endUtteranceSilenceThreshold` |  | number |  |  |
| `disablePartialTranscripts` |  | boolean |  |  |

### FallbackAzureSpeechTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `azure` |
| `language` |  | string |  | (143) `af-ZA`, `am-ET`, `ar-AE`, `ar-BH`, `ar-DZ`, `ar-EG`, `ar-IL`, `ar-IQ`, `ar-JO`, `ar-KW`, `ar-LB`, `ar-LY`, `ar-MA`, `ar-OM`, `ar-PS`, `ar-QA`, `ar-SA`, `ar-SY`, `ar-TN`, `ar-YE`, `az-AZ`, `bg-BG`, `bn-IN`, `bs-BA`, `ca-ES`, `cs-CZ`, `cy-GB`, `da-DK`, `de-AT`, `de-CH`, `de-DE`, `el-GR`, `en-AU`, `en-CA`, `en-GB`, `en-GH`, `en-HK`, `en-IE`, `en-IN`, `en-KE`, `en-NG`, `en-NZ`, `en-PH`, `en-SG`, `en-TZ`, `en-US`, `en-ZA`, `es-AR`, `es-BO`, `es-CL`, `es-CO`, `es-CR`, `es-CU`, `es-DO`, `es-EC`, `es-ES`, `es-GQ`, `es-GT`, `es-HN`, `es-MX`, `es-NI`, `es-PA`, `es-PE`, `es-PR`, `es-PY`, `es-SV`, `es-US`, `es-UY`, `es-VE`, `et-EE`, `eu-ES`, `fa-IR`, `fi-FI`, `fil-PH`, `fr-BE`, `fr-CA`, `fr-CH`, `fr-FR`, `ga-IE`, `gl-ES`, `gu-IN`, `he-IL`, `hi-IN`, `hr-HR`, `hu-HU`, `hy-AM`, `id-ID`, `is-IS`, `it-CH`, `it-IT`, `ja-JP`, `jv-ID`, `ka-GE`, `kk-KZ`, `km-KH`, `kn-IN`, `ko-KR`, `lo-LA`, `lt-LT`, `lv-LV`, `mk-MK`, `ml-IN`, `mn-MN`, `mr-IN`, `ms-MY`, `mt-MT`, `my-MM`, `nb-NO`, `ne-NP`, `nl-BE`, `nl-NL`, `pa-IN`, `pl-PL`, `ps-AF`, `pt-BR`, `pt-PT`, `ro-RO`, `ru-RU`, `si-LK`, `sk-SK`, `sl-SI`, `so-SO`, `sq-AL`, `sr-RS`, `sv-SE`, `sw-KE`, `sw-TZ`, `ta-IN`, `te-IN`, `th-TH`, `tr-TR`, `uk-UA`, `ur-IN`, `uz-UZ`, `vi-VN`, `wuu-CN`, `yue-CN`, `zh-CN`, `zh-CN-shandong`, `zh-CN-sichuan`, `zh-HK`, `zh-TW`, `zu-ZA` |
| `segmentationStrategy` |  | string |  | (3) `Default`, `Time`, `Semantic` |
| `segmentationSilenceTimeoutMs` |  | number | minimum=100, maximum=5000 |  |
| `segmentationMaximumTimeMs` |  | number | minimum=20000, maximum=70000 |  |

### FallbackCustomTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `custom-transcriber` |
| `server` | yes | Server |  |  |

### Server

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `timeoutSeconds` |  | number | minimum=1, maximum=300 |  |
| `credentialId` |  | string |  |  |
| `staticIpAddressesEnabled` |  | boolean |  |  |
| `encryptedPaths` |  | array<string> |  |  |
| `url` |  | string |  |  |
| `headers` |  | object |  |  |
| `backoffPlan` |  | BackoffPlan |  |  |

### BackoffPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | object |  | (2) `fixed`, `exponential` |
| `maxRetries` | yes | number | minimum=0, maximum=10 |  |
| `baseDelaySeconds` | yes | number | minimum=0, maximum=10 |  |
| `excludedStatusCodes` |  | array<object> |  |  |

### FallbackDeepgramTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `deepgram` |
| `model` |  | string \| string |  | (34, or any string) `nova-3`, `nova-3-general`, `nova-3-medical`, `nova-2`, `nova-2-general`, `nova-2-meeting`, `nova-2-phonecall`, `nova-2-finance`, `nova-2-conversationalai`, `nova-2-voicemail`, `nova-2-video`, `nova-2-medical`, `nova-2-drivethru`, `nova-2-automotive`, `nova`, `nova-general`, `nova-phonecall`, `nova-medical`, `enhanced`, `enhanced-general`, `enhanced-meeting`, `enhanced-phonecall`, `enhanced-finance`, `base`, `base-general`, `base-meeting`, `base-phonecall`, `base-finance`, `base-conversationalai`, `base-voicemail`, `base-video`, `whisper`, `flux-general-en`, `flux-general-multi` |
| `language` |  | string |  | (89) `ar`, `az`, `ba`, `be`, `bg`, `bn`, `br`, `bs`, `ca`, `cs`, `da`, `da-DK`, `de`, `de-CH`, `el`, `en`, `en-AU`, `en-CA`, `en-GB`, `en-IE`, `en-IN`, `en-NZ`, `en-US`, `es`, `es-419`, `es-LATAM`, `et`, `eu`, `fa`, `fi`, `fr`, `fr-CA`, `ha`, `haw`, `he`, `hi`, `hi-Latn`, `hr`, `hu`, `id`, `is`, `it`, `ja`, `jw`, `kn`, `ko`, `ko-KR`, `ln`, `lt`, `lv`, `mk`, `mr`, `ms`, `multi`, `nl`, `nl-BE`, `no`, `pl`, `pt`, `pt-BR`, `pt-PT`, `ro`, `ru`, `sk`, `sl`, `sn`, `so`, `sr`, `su`, `sv`, `sv-SE`, `ta`, `taq`, `te`, `th`, `th-TH`, `tl`, `tr`, `tt`, `uk`, `ur`, `vi`, `yo`, `zh`, `zh-CN`, `zh-HK`, `zh-Hans`, `zh-Hant`, `zh-TW` |
| `smartFormat` |  | boolean |  |  |
| `mipOptOut` |  | boolean | default=false |  |
| `numerals` |  | boolean |  |  |
| `profanityFilter` |  | boolean |  |  |
| `redaction` |  | array<string> |  | (4) `pci`, `pii`, `phi`, `numbers` |
| `confidenceThreshold` |  | number | minimum=0, maximum=1 |  |
| `eotThreshold` |  | number | minimum=0.5, maximum=0.9 |  |
| `eotTimeoutMs` |  | number | minimum=500, maximum=10000 |  |
| `languages` |  | array<string> |  |  |
| `keywords` |  | array<string> |  |  |
| `keyterm` |  | array<string> |  |  |
| `endpointing` |  | number | minimum=10, maximum=500 |  |

### FallbackElevenLabsTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `11labs` |
| `model` |  | string |  | (3) `scribe_v1`, `scribe_v2`, `scribe_v2_realtime` |
| `language` |  | string |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |
| `silenceThresholdSeconds` |  | number | minimum=0.3, maximum=3 |  |
| `confidenceThreshold` |  | number | minimum=0.1, maximum=0.9 |  |
| `minSpeechDurationMs` |  | number | minimum=50, maximum=2000 |  |
| `minSilenceDurationMs` |  | number | minimum=50, maximum=2000 |  |

### FallbackGladiaTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `gladia` |
| `model` |  | string |  | (3) `fast`, `accurate`, `solaria-1` |
| `languageBehaviour` |  | string |  | (3) `manual`, `automatic single language`, `automatic multiple languages` |
| `language` |  | string |  | (99) `af`, `sq`, `am`, `ar`, `hy`, `as`, `az`, `ba`, `eu`, `be`, `bn`, `bs`, `br`, `bg`, `ca`, `zh`, `hr`, `cs`, `da`, `nl`, `en`, `et`, `fo`, `fi`, `fr`, `gl`, `ka`, `de`, `el`, `gu`, `ht`, `ha`, `haw`, `he`, `hi`, `hu`, `is`, `id`, `it`, `ja`, `jv`, `kn`, `kk`, `km`, `ko`, `lo`, `la`, `lv`, `ln`, `lt`, `lb`, `mk`, `mg`, `ms`, `ml`, `mt`, `mi`, `mr`, `mn`, `my`, `ne`, `no`, `nn`, `oc`, `ps`, `fa`, `pl`, `pt`, `pa`, `ro`, `ru`, `sa`, `sr`, `sn`, `sd`, `si`, `sk`, `sl`, `so`, `es`, `su`, `sw`, `sv`, `tl`, `tg`, `ta`, `tt`, `te`, `th`, `bo`, `tr`, `tk`, `uk`, `ur`, `uz`, `vi`, `cy`, `yi`, `yo` |
| `languages` |  | array<string> |  | (99) `af`, `sq`, `am`, `ar`, `hy`, `as`, `az`, `ba`, `eu`, `be`, `bn`, `bs`, `br`, `bg`, `ca`, `zh`, `hr`, `cs`, `da`, `nl`, `en`, `et`, `fo`, `fi`, `fr`, `gl`, `ka`, `de`, `el`, `gu`, `ht`, `ha`, `haw`, `he`, `hi`, `hu`, `is`, `id`, `it`, `ja`, `jv`, `kn`, `kk`, `km`, `ko`, `lo`, `la`, `lv`, `ln`, `lt`, `lb`, `mk`, `mg`, `ms`, `ml`, `mt`, `mi`, `mr`, `mn`, `my`, `ne`, `no`, `nn`, `oc`, `ps`, `fa`, `pl`, `pt`, `pa`, `ro`, `ru`, `sa`, `sr`, `sn`, `sd`, `si`, `sk`, `sl`, `so`, `es`, `su`, `sw`, `sv`, `tl`, `tg`, `ta`, `tt`, `te`, `th`, `bo`, `tr`, `tk`, `uk`, `ur`, `uz`, `vi`, `cy`, `yi`, `yo` |
| `transcriptionHint` |  | string | maxLength=600 |  |
| `prosody` |  | boolean |  |  |
| `audioEnhancer` |  | boolean |  |  |
| `confidenceThreshold` |  | number | minimum=0, maximum=1 |  |
| `endpointing` |  | number | minimum=0.01, maximum=10 |  |
| `speechThreshold` |  | number | minimum=0, maximum=1 |  |
| `customVocabularyEnabled` |  | boolean |  |  |
| `customVocabularyConfig` |  | GladiaCustomVocabularyConfigDTO |  |  |
| `region` |  | string |  | (2) `us-west`, `eu-west` |
| `receivePartialTranscripts` |  | boolean |  |  |

### GladiaCustomVocabularyConfigDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `vocabulary` | yes | array<string \| GladiaVocabularyItemDTO> |  |  |
| `defaultIntensity` |  | number | minimum=0, maximum=1, default=0.5 |  |

### FallbackGoogleTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `google` |
| `model` |  | string |  | (17) `gemini-3.5-flash`, `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.0-flash-thinking-exp`, `gemini-2.0-pro-exp-02-05`, `gemini-2.0-flash`, `gemini-2.0-flash-lite`, `gemini-2.0-flash-exp`, `gemini-2.0-flash-realtime-exp`, `gemini-1.5-flash`, `gemini-1.5-flash-002`, `gemini-1.5-pro`, `gemini-1.5-pro-002`, `gemini-1.0-pro` |
| `language` |  | string |  | (39) `Multilingual`, `Arabic`, `Bengali`, `Bulgarian`, `Chinese`, `Croatian`, `Czech`, `Danish`, `Dutch`, `English`, `Estonian`, `Finnish`, `French`, `German`, `Greek`, `Hebrew`, `Hindi`, `Hungarian`, `Indonesian`, `Italian`, `Japanese`, `Korean`, `Latvian`, `Lithuanian`, `Norwegian`, `Polish`, `Portuguese`, `Romanian`, `Russian`, `Serbian`, `Slovak`, `Slovenian`, `Spanish`, `Swahili`, `Swedish`, `Thai`, `Turkish`, `Ukrainian`, `Vietnamese` |

### FallbackTalkscriberTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `talkscriber` |
| `model` |  | string |  | (1) `whisper` |
| `language` |  | string |  | (100) `en`, `zh`, `de`, `es`, `ru`, `ko`, `fr`, `ja`, `pt`, `tr`, `pl`, `ca`, `nl`, `ar`, `sv`, `it`, `id`, `hi`, `fi`, `vi`, `he`, `uk`, `el`, `ms`, `cs`, `ro`, `da`, `hu`, `ta`, `no`, `th`, `ur`, `hr`, `bg`, `lt`, `la`, `mi`, `ml`, `cy`, `sk`, `te`, `fa`, `lv`, `bn`, `sr`, `az`, `sl`, `kn`, `et`, `mk`, `br`, `eu`, `is`, `hy`, `ne`, `mn`, `bs`, `kk`, `sq`, `sw`, `gl`, `mr`, `pa`, `si`, `km`, `sn`, `yo`, `so`, `af`, `oc`, `ka`, `be`, `tg`, `sd`, `gu`, `am`, `yi`, `lo`, `uz`, `fo`, `ht`, `ps`, `tk`, `nn`, `mt`, `sa`, `lb`, `my`, `bo`, `tl`, `mg`, `as`, `tt`, `haw`, `ln`, `ha`, `ba`, `jw`, `su`, `yue` |

### FallbackSpeechmaticsTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `speechmatics` |
| `model` |  | string |  | (1) `default` |
| `language` |  | string |  | (62) `auto`, `ar`, `ar_en`, `ba`, `eu`, `be`, `bn`, `bg`, `yue`, `ca`, `hr`, `cs`, `da`, `nl`, `en`, `eo`, `et`, `fi`, `fr`, `gl`, `de`, `el`, `he`, `hi`, `hu`, `id`, `ia`, `ga`, `it`, `ja`, `ko`, `lv`, `lt`, `ms`, `en_ms`, `mt`, `cmn`, `cmn_en`, `mr`, `mn`, `no`, `fa`, `pl`, `pt`, `ro`, `ru`, `sk`, `sl`, `es`, `en_es`, `sw`, `sv`, `tl`, `ta`, `en_ta`, `th`, `tr`, `uk`, `ur`, `ug`, `vi`, `cy` |
| `operatingPoint` |  | string | default="enhanced" | (2) `standard`, `enhanced` |
| `region` |  | string | default="eu" | (2) `eu`, `us` |
| `enableDiarization` |  | boolean | default=false |  |
| `maxDelay` |  | number | minimum=500, maximum=10000, default=3000 |  |
| `customVocabulary` | yes | array<SpeechmaticsCustomVocabularyItem> |  |  |
| `numeralStyle` |  | string | default="written" | (2) `written`, `spoken` |
| `endOfTurnSensitivity` |  | number | minimum=0, maximum=1, default=0.5 |  |
| `removeDisfluencies` |  | boolean | default=false |  |
| `minimumSpeechDuration` |  | number | minimum=0, maximum=5, default=0 |  |

### FallbackOpenAITranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `openai` |
| `model` | yes | string |  | (2) `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` |
| `language` |  | string |  | (57) `af`, `ar`, `hy`, `az`, `be`, `bs`, `bg`, `ca`, `zh`, `hr`, `cs`, `da`, `nl`, `en`, `et`, `fi`, `fr`, `gl`, `de`, `el`, `he`, `hi`, `hu`, `is`, `id`, `it`, `ja`, `kn`, `kk`, `ko`, `lv`, `lt`, `mk`, `ms`, `mr`, `mi`, `ne`, `no`, `fa`, `pl`, `pt`, `ro`, `ru`, `sr`, `sk`, `sl`, `es`, `sw`, `sv`, `tl`, `ta`, `th`, `tr`, `uk`, `ur`, `vi`, `cy` |

### FallbackCartesiaTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `cartesia` |
| `model` |  | string |  | (2) `ink-whisper`, `ink-2` |
| `language` |  | string |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |

### FallbackSonioxTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `soniox` |
| `model` |  | string |  | (2) `stt-rt-v4`, `stt-rt-v5` |
| `language` |  | string |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |
| `languages` |  | array<string> |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |
| `languageHintsStrict` |  | boolean |  |  |
| `maxEndpointDelayMs` |  | number | minimum=500, maximum=3000 |  |
| `endpointSensitivity` |  | number | minimum=-1, maximum=1 |  |
| `endpointLatencyAdjustmentLevel` |  | number | minimum=0, maximum=3 |  |
| `customVocabulary` |  | array<string> |  |  |
| `contextGeneral` |  | array<SonioxContextGeneralItem> |  |  |

### FallbackXaiTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `xai` |
| `model` |  | string |  | (1) `default` |
| `language` |  | string |  | (25) `ar`, `cs`, `da`, `nl`, `en`, `fil`, `fr`, `de`, `hi`, `id`, `it`, `ja`, `ko`, `mk`, `ms`, `fa`, `pl`, `pt`, `ro`, `ru`, `es`, `sv`, `th`, `tr`, `vi` |

### AzureSpeechTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `azure` |
| `language` |  | string |  | (143) `af-ZA`, `am-ET`, `ar-AE`, `ar-BH`, `ar-DZ`, `ar-EG`, `ar-IL`, `ar-IQ`, `ar-JO`, `ar-KW`, `ar-LB`, `ar-LY`, `ar-MA`, `ar-OM`, `ar-PS`, `ar-QA`, `ar-SA`, `ar-SY`, `ar-TN`, `ar-YE`, `az-AZ`, `bg-BG`, `bn-IN`, `bs-BA`, `ca-ES`, `cs-CZ`, `cy-GB`, `da-DK`, `de-AT`, `de-CH`, `de-DE`, `el-GR`, `en-AU`, `en-CA`, `en-GB`, `en-GH`, `en-HK`, `en-IE`, `en-IN`, `en-KE`, `en-NG`, `en-NZ`, `en-PH`, `en-SG`, `en-TZ`, `en-US`, `en-ZA`, `es-AR`, `es-BO`, `es-CL`, `es-CO`, `es-CR`, `es-CU`, `es-DO`, `es-EC`, `es-ES`, `es-GQ`, `es-GT`, `es-HN`, `es-MX`, `es-NI`, `es-PA`, `es-PE`, `es-PR`, `es-PY`, `es-SV`, `es-US`, `es-UY`, `es-VE`, `et-EE`, `eu-ES`, `fa-IR`, `fi-FI`, `fil-PH`, `fr-BE`, `fr-CA`, `fr-CH`, `fr-FR`, `ga-IE`, `gl-ES`, `gu-IN`, `he-IL`, `hi-IN`, `hr-HR`, `hu-HU`, `hy-AM`, `id-ID`, `is-IS`, `it-CH`, `it-IT`, `ja-JP`, `jv-ID`, `ka-GE`, `kk-KZ`, `km-KH`, `kn-IN`, `ko-KR`, `lo-LA`, `lt-LT`, `lv-LV`, `mk-MK`, `ml-IN`, `mn-MN`, `mr-IN`, `ms-MY`, `mt-MT`, `my-MM`, `nb-NO`, `ne-NP`, `nl-BE`, `nl-NL`, `pa-IN`, `pl-PL`, `ps-AF`, `pt-BR`, `pt-PT`, `ro-RO`, `ru-RU`, `si-LK`, `sk-SK`, `sl-SI`, `so-SO`, `sq-AL`, `sr-RS`, `sv-SE`, `sw-KE`, `sw-TZ`, `ta-IN`, `te-IN`, `th-TH`, `tr-TR`, `uk-UA`, `ur-IN`, `uz-UZ`, `vi-VN`, `wuu-CN`, `yue-CN`, `zh-CN`, `zh-CN-shandong`, `zh-CN-sichuan`, `zh-HK`, `zh-TW`, `zu-ZA` |
| `segmentationStrategy` |  | string |  | (3) `Default`, `Time`, `Semantic` |
| `segmentationSilenceTimeoutMs` |  | number | minimum=100, maximum=5000 |  |
| `segmentationMaximumTimeMs` |  | number | minimum=20000, maximum=70000 |  |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### CustomTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `custom-transcriber` |
| `server` | yes | Server |  |  |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### DeepgramTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `deepgram` |
| `model` |  | string \| string |  | (34, or any string) `nova-3`, `nova-3-general`, `nova-3-medical`, `nova-2`, `nova-2-general`, `nova-2-meeting`, `nova-2-phonecall`, `nova-2-finance`, `nova-2-conversationalai`, `nova-2-voicemail`, `nova-2-video`, `nova-2-medical`, `nova-2-drivethru`, `nova-2-automotive`, `nova`, `nova-general`, `nova-phonecall`, `nova-medical`, `enhanced`, `enhanced-general`, `enhanced-meeting`, `enhanced-phonecall`, `enhanced-finance`, `base`, `base-general`, `base-meeting`, `base-phonecall`, `base-finance`, `base-conversationalai`, `base-voicemail`, `base-video`, `whisper`, `flux-general-en`, `flux-general-multi` |
| `language` |  | string |  | (89) `ar`, `az`, `ba`, `be`, `bg`, `bn`, `br`, `bs`, `ca`, `cs`, `da`, `da-DK`, `de`, `de-CH`, `el`, `en`, `en-AU`, `en-CA`, `en-GB`, `en-IE`, `en-IN`, `en-NZ`, `en-US`, `es`, `es-419`, `es-LATAM`, `et`, `eu`, `fa`, `fi`, `fr`, `fr-CA`, `ha`, `haw`, `he`, `hi`, `hi-Latn`, `hr`, `hu`, `id`, `is`, `it`, `ja`, `jw`, `kn`, `ko`, `ko-KR`, `ln`, `lt`, `lv`, `mk`, `mr`, `ms`, `multi`, `nl`, `nl-BE`, `no`, `pl`, `pt`, `pt-BR`, `pt-PT`, `ro`, `ru`, `sk`, `sl`, `sn`, `so`, `sr`, `su`, `sv`, `sv-SE`, `ta`, `taq`, `te`, `th`, `th-TH`, `tl`, `tr`, `tt`, `uk`, `ur`, `vi`, `yo`, `zh`, `zh-CN`, `zh-HK`, `zh-Hans`, `zh-Hant`, `zh-TW` |
| `smartFormat` |  | boolean |  |  |
| `mipOptOut` |  | boolean | default=false |  |
| `numerals` |  | boolean |  |  |
| `profanityFilter` |  | boolean |  |  |
| `redaction` |  | array<string> |  | (4) `pci`, `pii`, `phi`, `numbers` |
| `confidenceThreshold` |  | number | minimum=0, maximum=1 |  |
| `eotThreshold` |  | number | minimum=0.5, maximum=0.9 |  |
| `eotTimeoutMs` |  | number | minimum=500, maximum=10000 |  |
| `languages` |  | array<string> |  |  |
| `keywords` |  | array<string> |  |  |
| `keyterm` |  | array<string> |  |  |
| `endpointing` |  | number | minimum=10, maximum=500 |  |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### ElevenLabsTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `11labs` |
| `model` |  | string |  | (3) `scribe_v1`, `scribe_v2`, `scribe_v2_realtime` |
| `language` |  | string |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |
| `silenceThresholdSeconds` |  | number | minimum=0.3, maximum=3 |  |
| `confidenceThreshold` |  | number | minimum=0.1, maximum=0.9 |  |
| `minSpeechDurationMs` |  | number | minimum=50, maximum=2000 |  |
| `minSilenceDurationMs` |  | number | minimum=50, maximum=2000 |  |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### GladiaTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `gladia` |
| `model` |  | string |  | (3) `fast`, `accurate`, `solaria-1` |
| `languageBehaviour` |  | string |  | (3) `manual`, `automatic single language`, `automatic multiple languages` |
| `language` |  | string |  | (99) `af`, `sq`, `am`, `ar`, `hy`, `as`, `az`, `ba`, `eu`, `be`, `bn`, `bs`, `br`, `bg`, `ca`, `zh`, `hr`, `cs`, `da`, `nl`, `en`, `et`, `fo`, `fi`, `fr`, `gl`, `ka`, `de`, `el`, `gu`, `ht`, `ha`, `haw`, `he`, `hi`, `hu`, `is`, `id`, `it`, `ja`, `jv`, `kn`, `kk`, `km`, `ko`, `lo`, `la`, `lv`, `ln`, `lt`, `lb`, `mk`, `mg`, `ms`, `ml`, `mt`, `mi`, `mr`, `mn`, `my`, `ne`, `no`, `nn`, `oc`, `ps`, `fa`, `pl`, `pt`, `pa`, `ro`, `ru`, `sa`, `sr`, `sn`, `sd`, `si`, `sk`, `sl`, `so`, `es`, `su`, `sw`, `sv`, `tl`, `tg`, `ta`, `tt`, `te`, `th`, `bo`, `tr`, `tk`, `uk`, `ur`, `uz`, `vi`, `cy`, `yi`, `yo` |
| `languages` |  | array<string> |  | (99) `af`, `sq`, `am`, `ar`, `hy`, `as`, `az`, `ba`, `eu`, `be`, `bn`, `bs`, `br`, `bg`, `ca`, `zh`, `hr`, `cs`, `da`, `nl`, `en`, `et`, `fo`, `fi`, `fr`, `gl`, `ka`, `de`, `el`, `gu`, `ht`, `ha`, `haw`, `he`, `hi`, `hu`, `is`, `id`, `it`, `ja`, `jv`, `kn`, `kk`, `km`, `ko`, `lo`, `la`, `lv`, `ln`, `lt`, `lb`, `mk`, `mg`, `ms`, `ml`, `mt`, `mi`, `mr`, `mn`, `my`, `ne`, `no`, `nn`, `oc`, `ps`, `fa`, `pl`, `pt`, `pa`, `ro`, `ru`, `sa`, `sr`, `sn`, `sd`, `si`, `sk`, `sl`, `so`, `es`, `su`, `sw`, `sv`, `tl`, `tg`, `ta`, `tt`, `te`, `th`, `bo`, `tr`, `tk`, `uk`, `ur`, `uz`, `vi`, `cy`, `yi`, `yo` |
| `transcriptionHint` |  | string | maxLength=600 |  |
| `prosody` |  | boolean |  |  |
| `audioEnhancer` |  | boolean |  |  |
| `confidenceThreshold` |  | number | minimum=0, maximum=1 |  |
| `endpointing` |  | number | minimum=0.01, maximum=10 |  |
| `speechThreshold` |  | number | minimum=0, maximum=1 |  |
| `customVocabularyEnabled` |  | boolean |  |  |
| `customVocabularyConfig` |  | GladiaCustomVocabularyConfigDTO |  |  |
| `region` |  | string |  | (2) `us-west`, `eu-west` |
| `receivePartialTranscripts` |  | boolean |  |  |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### GoogleTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `google` |
| `model` |  | string |  | (17) `gemini-3.5-flash`, `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.0-flash-thinking-exp`, `gemini-2.0-pro-exp-02-05`, `gemini-2.0-flash`, `gemini-2.0-flash-lite`, `gemini-2.0-flash-exp`, `gemini-2.0-flash-realtime-exp`, `gemini-1.5-flash`, `gemini-1.5-flash-002`, `gemini-1.5-pro`, `gemini-1.5-pro-002`, `gemini-1.0-pro` |
| `language` |  | string |  | (39) `Multilingual`, `Arabic`, `Bengali`, `Bulgarian`, `Chinese`, `Croatian`, `Czech`, `Danish`, `Dutch`, `English`, `Estonian`, `Finnish`, `French`, `German`, `Greek`, `Hebrew`, `Hindi`, `Hungarian`, `Indonesian`, `Italian`, `Japanese`, `Korean`, `Latvian`, `Lithuanian`, `Norwegian`, `Polish`, `Portuguese`, `Romanian`, `Russian`, `Serbian`, `Slovak`, `Slovenian`, `Spanish`, `Swahili`, `Swedish`, `Thai`, `Turkish`, `Ukrainian`, `Vietnamese` |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### SpeechmaticsTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `speechmatics` |
| `model` |  | string |  | (1) `default` |
| `language` |  | string |  | (62) `auto`, `ar`, `ar_en`, `ba`, `eu`, `be`, `bn`, `bg`, `yue`, `ca`, `hr`, `cs`, `da`, `nl`, `en`, `eo`, `et`, `fi`, `fr`, `gl`, `de`, `el`, `he`, `hi`, `hu`, `id`, `ia`, `ga`, `it`, `ja`, `ko`, `lv`, `lt`, `ms`, `en_ms`, `mt`, `cmn`, `cmn_en`, `mr`, `mn`, `no`, `fa`, `pl`, `pt`, `ro`, `ru`, `sk`, `sl`, `es`, `en_es`, `sw`, `sv`, `tl`, `ta`, `en_ta`, `th`, `tr`, `uk`, `ur`, `ug`, `vi`, `cy` |
| `operatingPoint` |  | string | default="enhanced" | (2) `standard`, `enhanced` |
| `region` |  | string | default="eu" | (2) `eu`, `us` |
| `enableDiarization` |  | boolean | default=false |  |
| `maxDelay` |  | number | minimum=500, maximum=10000, default=3000 |  |
| `customVocabulary` | yes | array<SpeechmaticsCustomVocabularyItem> |  |  |
| `numeralStyle` |  | string | default="written" | (2) `written`, `spoken` |
| `endOfTurnSensitivity` |  | number | minimum=0, maximum=1, default=0.5 |  |
| `removeDisfluencies` |  | boolean | default=false |  |
| `minimumSpeechDuration` |  | number | minimum=0, maximum=5, default=0 |  |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### TalkscriberTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `talkscriber` |
| `model` |  | string |  | (1) `whisper` |
| `language` |  | string |  | (100) `en`, `zh`, `de`, `es`, `ru`, `ko`, `fr`, `ja`, `pt`, `tr`, `pl`, `ca`, `nl`, `ar`, `sv`, `it`, `id`, `hi`, `fi`, `vi`, `he`, `uk`, `el`, `ms`, `cs`, `ro`, `da`, `hu`, `ta`, `no`, `th`, `ur`, `hr`, `bg`, `lt`, `la`, `mi`, `ml`, `cy`, `sk`, `te`, `fa`, `lv`, `bn`, `sr`, `az`, `sl`, `kn`, `et`, `mk`, `br`, `eu`, `is`, `hy`, `ne`, `mn`, `bs`, `kk`, `sq`, `sw`, `gl`, `mr`, `pa`, `si`, `km`, `sn`, `yo`, `so`, `af`, `oc`, `ka`, `be`, `tg`, `sd`, `gu`, `am`, `yi`, `lo`, `uz`, `fo`, `ht`, `ps`, `tk`, `nn`, `mt`, `sa`, `lb`, `my`, `bo`, `tl`, `mg`, `as`, `tt`, `haw`, `ln`, `ha`, `ba`, `jw`, `su`, `yue` |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### OpenAITranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `openai` |
| `model` | yes | string |  | (2) `gpt-4o-transcribe`, `gpt-4o-mini-transcribe` |
| `language` |  | string |  | (57) `af`, `ar`, `hy`, `az`, `be`, `bs`, `bg`, `ca`, `zh`, `hr`, `cs`, `da`, `nl`, `en`, `et`, `fi`, `fr`, `gl`, `de`, `el`, `he`, `hi`, `hu`, `is`, `id`, `it`, `ja`, `kn`, `kk`, `ko`, `lv`, `lt`, `mk`, `ms`, `mr`, `mi`, `ne`, `no`, `fa`, `pl`, `pt`, `ro`, `ru`, `sr`, `sk`, `sl`, `es`, `sw`, `sv`, `tl`, `ta`, `th`, `tr`, `uk`, `ur`, `vi`, `cy` |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### CartesiaTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `cartesia` |
| `model` |  | string |  | (2) `ink-whisper`, `ink-2` |
| `language` |  | string |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### SonioxTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `soniox` |
| `model` |  | string |  | (2) `stt-rt-v4`, `stt-rt-v5` |
| `language` |  | string |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |
| `languages` |  | array<string> |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |
| `languageHintsStrict` |  | boolean |  |  |
| `maxEndpointDelayMs` |  | number | minimum=500, maximum=3000 |  |
| `endpointSensitivity` |  | number | minimum=-1, maximum=1 |  |
| `endpointLatencyAdjustmentLevel` |  | number | minimum=0, maximum=3 |  |
| `customVocabulary` |  | array<string> |  |  |
| `contextGeneral` |  | array<SonioxContextGeneralItem> |  |  |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### XaiTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `xai` |
| `model` |  | string |  | (1) `default` |
| `language` |  | string |  | (25) `ar`, `cs`, `da`, `nl`, `en`, `fil`, `fr`, `de`, `hi`, `id`, `it`, `ja`, `ko`, `mk`, `ms`, `fa`, `pl`, `pt`, `ro`, `ru`, `es`, `sv`, `th`, `tr`, `vi` |
| `fallbackPlan` |  | FallbackTranscriberPlan |  |  |

### VapiTranscriber

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `vapi` |
| `version` |  | string |  | (2) `latest`, `1` |
| `language` |  | string |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |
| `languages` |  | array<string> |  | (185) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu` |
| `keywords` |  | array<string> |  |  |
| `turnTaking` |  | string |  | (2) `intelligent`, `manual` |

## Voice providers

### AzureVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `azure` |
| `voiceId` | yes | string \| string |  | (3, or any string) `andrew`, `brian`, `emma` |
| `chunkPlan` |  | ChunkPlan |  |  |
| `speed` |  | number | minimum=0.5, maximum=2 |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### ChunkPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `enabled` |  | boolean |  |  |
| `minCharacters` |  | number | minimum=1, maximum=80 |  |
| `punctuationBoundaries` |  | array<string> |  | (15) `。`, `，`, `.`, `!`, `?`, `;`, `)`, `،`, `۔`, `।`, `॥`, `\|`, `\|\|`, `,`, `:` |
| `formatPlan` |  | FormatPlan |  |  |

### FormatPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `enabled` |  | boolean |  |  |
| `numberToDigitsCutoff` |  | number | minimum=0 |  |
| `replacements` |  | array<ExactReplacement \| RegexReplacement> |  |  |
| `formattersEnabled` |  | array<string> |  | (17) `markdown`, `asterisk`, `quote`, `dash`, `newline`, `colon`, `acronym`, `dollarAmount`, `email`, `date`, `time`, `distance`, `unit`, `percentage`, `phoneNumber`, `number`, `stripAsterisk` |

### ExactReplacement

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `exact` |
| `replaceAllEnabled` |  | boolean | default=false |  |
| `key` | yes | string |  |  |
| `value` | yes | string | maxLength=1000 |  |

### RegexReplacement

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `regex` |
| `regex` | yes | string |  |  |
| `options` |  | array<RegexOption> |  |  |
| `value` | yes | string | maxLength=1000 |  |

### FallbackPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `voices` | yes | array<FallbackAzureVoice \| FallbackCartesiaVoice \| FallbackHumeVoice \| FallbackCustomVoice \| FallbackDeepgramVoice \| FallbackElevenLabsVoice \| FallbackVapiVoice \| FallbackLMNTVoice \| FallbackOpenAIVoice \| FallbackPlayHTVoice \| FallbackWellSaidVoice \| FallbackRimeAIVoice \| FallbackSmallestAIVoice \| FallbackTavusVoice \| FallbackNeuphonicVoice \| FallbackSesameVoice \| FallbackInworldVoice \| FallbackXaiVoice \| FallbackMicrosoftVoice> |  |  |

### FallbackAzureVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `azure` |
| `voiceId` | yes | string \| string |  | (3, or any string) `andrew`, `brian`, `emma` |
| `speed` |  | number | minimum=0.5, maximum=2 |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackCartesiaVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `cartesia` |
| `voiceId` | yes | string |  |  |
| `model` |  | string |  | (11) `sonic-3.5`, `sonic-3.5-2026-05-04`, `sonic-3`, `sonic-3-2026-01-12`, `sonic-3-2025-10-27`, `sonic-2`, `sonic-2-2025-06-11`, `sonic-english`, `sonic-multilingual`, `sonic-preview`, `sonic` |
| `language` |  | string |  | (42) `ar`, `bg`, `bn`, `cs`, `da`, `de`, `el`, `en`, `es`, `fi`, `fr`, `gu`, `he`, `hi`, `hr`, `hu`, `id`, `it`, `ja`, `ka`, `kn`, `ko`, `ml`, `mr`, `ms`, `nl`, `no`, `pa`, `pl`, `pt`, `ro`, `ru`, `sk`, `sv`, `ta`, `te`, `th`, `tl`, `tr`, `uk`, `vi`, `zh` |
| `experimentalControls` |  | CartesiaExperimentalControls |  |  |
| `generationConfig` |  | CartesiaGenerationConfig |  |  |
| `pronunciationDictId` |  | string |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### CartesiaExperimentalControls

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `speed` |  | string \| number |  | (5) `slowest`, `slow`, `normal`, `fast`, `fastest` |
| `emotion` |  | string |  | (20) `anger:lowest`, `anger:low`, `anger:high`, `anger:highest`, `positivity:lowest`, `positivity:low`, `positivity:high`, `positivity:highest`, `surprise:lowest`, `surprise:low`, `surprise:high`, `surprise:highest`, `sadness:lowest`, `sadness:low`, `sadness:high`, `sadness:highest`, `curiosity:lowest`, `curiosity:low`, `curiosity:high`, `curiosity:highest` |

### CartesiaGenerationConfig

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `speed` |  | number | minimum=0.6, maximum=1.5, default=1 |  |
| `volume` |  | number | minimum=0.5, maximum=2, default=1 |  |
| `experimental` |  | CartesiaGenerationConfigExperimental |  |  |

### CartesiaGenerationConfigExperimental

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `accentLocalization` |  | integer | minimum=0, maximum=1, default=0 |  |

### FallbackHumeVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `hume` |
| `model` |  | string |  | (2) `octave`, `octave2` |
| `voiceId` | yes | string |  |  |
| `isCustomHumeVoice` |  | boolean |  |  |
| `description` |  | string |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackCustomVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `custom-voice` |
| `voiceId` |  | string |  |  |
| `server` | yes | Server |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackDeepgramVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `deepgram` |
| `voiceId` | yes | string |  | (62) `asteria`, `luna`, `stella`, `athena`, `hera`, `orion`, `arcas`, `perseus`, `angus`, `orpheus`, `helios`, `zeus`, `thalia`, `andromeda`, `helena`, `apollo`, `aries`, `amalthea`, `atlas`, `aurora`, `callista`, `cora`, `cordelia`, `delia`, `draco`, `electra`, `harmonia`, `hermes`, `hyperion`, `iris`, `janus`, `juno`, `jupiter`, `mars`, `minerva`, `neptune`, `odysseus`, `ophelia`, `pandora`, `phoebe`, `pluto`, `saturn`, `selene`, `theia`, `vesta`, `celeste`, `estrella`, `nestor`, `sirio`, `carina`, `alvaro`, `diana`, `aquila`, `selena`, `javier`, `viktoria`, `kara`, `fabian`, `julius`, `lara`, `elara`, `aurelia` |
| `model` |  | string |  | (2) `aura`, `aura-2` |
| `mipOptOut` |  | boolean | default=false |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackElevenLabsVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `11labs` |
| `voiceId` | yes | string \| string |  | (15, or any string) `burt`, `marissa`, `andrea`, `sarah`, `phillip`, `steve`, `joseph`, `myra`, `paula`, `ryan`, `drew`, `paul`, `mrb`, `matilda`, `mark` |
| `stability` |  | number | minimum=0, maximum=1 |  |
| `similarityBoost` |  | number | minimum=0, maximum=1 |  |
| `style` |  | number | minimum=0, maximum=1 |  |
| `useSpeakerBoost` |  | boolean |  |  |
| `speed` |  | number | minimum=0.7, maximum=1.2 |  |
| `optimizeStreamingLatency` |  | number | minimum=0, maximum=4 |  |
| `enableSsmlParsing` |  | boolean |  |  |
| `autoMode` |  | boolean |  |  |
| `model` |  | string |  | (7) `eleven_multilingual_v2`, `eleven_turbo_v2`, `eleven_turbo_v2_5`, `eleven_flash_v2`, `eleven_flash_v2_5`, `eleven_monolingual_v1`, `eleven_v3` |
| `language` |  | string |  |  |
| `pronunciationDictionaryLocators` |  | array<ElevenLabsPronunciationDictionaryLocator> |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### ElevenLabsPronunciationDictionaryLocator

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `pronunciationDictionaryId` | yes | string |  |  |
| `versionId` |  | string |  |  |

### FallbackVapiVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `vapi` |
| `voiceId` | yes | string |  |  |
| `version` |  | string \| number |  | (5) `1`, `2`, `latest`, `1`, `2` |
| `speed` |  | number | minimum=0.25, maximum=2, default=1 |  |
| `language` |  | string |  | (57) `en-US`, `en-GB`, `en-AU`, `en-CA`, `ja`, `zh`, `de`, `hi`, `fr-FR`, `fr-CA`, `ko`, `pt-BR`, `pt-PT`, `it`, `es-ES`, `es-MX`, `id`, `nl`, `tr`, `fil`, `pl`, `sv`, `bg`, `ro`, `ar-SA`, `ar-AE`, `cs`, `el`, `fi`, `hr`, `ms`, `sk`, `da`, `ta`, `uk`, `ru`, `hu`, `no`, `vi`, `auto`, `en`, `ar`, `ar-EG`, `bn`, `es`, `fr`, `gu`, `he`, `ka`, `kn`, `ml`, `mr`, `pa`, `pt`, `te`, `th`, `tl` |
| `pronunciationDictionary` |  | array<VapiPronunciationDictionaryLocator> |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### VapiPronunciationDictionaryLocator

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `pronunciationDictId` | yes | string |  |  |
| `versionId` |  | string |  |  |
| `provider` |  | string |  | (2) `cartesia`, `11labs` |

### FallbackLMNTVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `lmnt` |
| `voiceId` | yes | string \| string |  | (42, or any string) `amy`, `ansel`, `autumn`, `ava`, `brandon`, `caleb`, `cassian`, `chloe`, `dalton`, `daniel`, `dustin`, `elowen`, `evander`, `huxley`, `james`, `juniper`, `kennedy`, `lauren`, `leah`, `lily`, `lucas`, `magnus`, `miles`, `morgan`, `natalie`, `nathan`, `noah`, `nyssa`, `oliver`, `paige`, `ryan`, `sadie`, `sophie`, `stella`, `terrence`, `tyler`, `vesper`, `violet`, `warrick`, `zain`, `zeke`, `zoe` |
| `speed` |  | number | minimum=0.25, maximum=2 |  |
| `language` |  | string \| string |  | (186) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu`, `auto` |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackOpenAIVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `openai` |
| `voiceId` | yes | string \| string |  | (8, or any string) `alloy`, `echo`, `fable`, `onyx`, `nova`, `shimmer`, `marin`, `cedar` |
| `model` |  | string |  | (3) `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` |
| `instructions` |  | string | maxLength=10000 |  |
| `speed` |  | number | minimum=0.25, maximum=4 |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackPlayHTVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `playht` |
| `voiceId` | yes | string \| string |  | (10, or any string) `jennifer`, `melissa`, `will`, `chris`, `matt`, `jack`, `ruby`, `davis`, `donna`, `michael` |
| `speed` |  | number | minimum=0.1, maximum=5 |  |
| `temperature` |  | number | minimum=0.1, maximum=2 |  |
| `emotion` |  | string |  | (12) `female_happy`, `female_sad`, `female_angry`, `female_fearful`, `female_disgust`, `female_surprised`, `male_happy`, `male_sad`, `male_angry`, `male_fearful`, `male_disgust`, `male_surprised` |
| `voiceGuidance` |  | number | minimum=1, maximum=6 |  |
| `styleGuidance` |  | number | minimum=1, maximum=30 |  |
| `textGuidance` |  | number | minimum=1, maximum=2 |  |
| `model` |  | string |  | (4) `PlayHT2.0`, `PlayHT2.0-turbo`, `Play3.0-mini`, `PlayDialog` |
| `language` |  | string |  | (37) `afrikaans`, `albanian`, `amharic`, `arabic`, `bengali`, `bulgarian`, `catalan`, `croatian`, `czech`, `danish`, `dutch`, `english`, `french`, `galician`, `german`, `greek`, `hebrew`, `hindi`, `hungarian`, `indonesian`, `italian`, `japanese`, `korean`, `malay`, `mandarin`, `polish`, `portuguese`, `russian`, `serbian`, `spanish`, `swedish`, `tagalog`, `thai`, `turkish`, `ukrainian`, `urdu`, `xhosa` |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackWellSaidVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `wellsaid` |
| `voiceId` | yes | string |  |  |
| `model` |  | string |  | (2) `caruso`, `legacy` |
| `enableSsml` |  | boolean |  |  |
| `libraryIds` |  | array<string> |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackRimeAIVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `rime-ai` |
| `voiceId` | yes | string \| string |  | (57, or any string) `cove`, `moon`, `wildflower`, `eva`, `amber`, `maya`, `lagoon`, `breeze`, `helen`, `joy`, `marsh`, `creek`, `cedar`, `alpine`, `summit`, `nicholas`, `tyler`, `colin`, `hank`, `thunder`, `astra`, `eucalyptus`, `moraine`, `peak`, `tundra`, `mesa_extra`, `talon`, `marlu`, `glacier`, `falcon`, `luna`, `celeste`, `estelle`, `andromeda`, `esther`, `lyra`, `lintel`, `oculus`, `vespera`, `transom`, `bond`, `arcade`, `atrium`, `cupola`, `fern`, `sirius`, `orion`, `masonry`, `albion`, `parapet`, `clementine`, `walnut`, `eyre`, `bancroft`, `hesse`, `beatty`, `godfrey` |
| `model` |  | string |  | (5) `arcana`, `coda`, `mistv2`, `mistv3`, `mist` |
| `speed` |  | number | minimum=0.1 |  |
| `pauseBetweenBrackets` |  | boolean |  |  |
| `phonemizeBetweenBrackets` |  | boolean |  |  |
| `reduceLatency` |  | boolean |  |  |
| `inlineSpeedAlpha` |  | string |  |  |
| `language` |  | string |  | (11) `en`, `es`, `de`, `fr`, `ar`, `hi`, `ja`, `he`, `pt`, `ta`, `si` |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackSmallestAIVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `smallest-ai` |
| `voiceId` | yes | string \| string |  | (25, or any string) `emily`, `jasmine`, `arman`, `james`, `mithali`, `aravind`, `raj`, `diya`, `raman`, `ananya`, `isha`, `william`, `aarav`, `monika`, `niharika`, `deepika`, `raghav`, `kajal`, `radhika`, `mansi`, `nisha`, `saurabh`, `pooja`, `saina`, `sanya` |
| `model` |  | string |  | (1) `lightning` |
| `speed` |  | number |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackTavusVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `tavus` |
| `voiceId` | yes | string \| string |  | (1, or any string) `r52da2535a` |
| `personaId` |  | string |  |  |
| `callbackUrl` |  | string |  |  |
| `conversationName` |  | string |  |  |
| `conversationalContext` |  | string |  |  |
| `customGreeting` |  | string |  |  |
| `properties` |  | TavusConversationProperties |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackNeuphonicVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `neuphonic` |
| `voiceId` | yes | string \| string |  |  |
| `model` |  | string |  | (2) `neu_hq`, `neu_fast` |
| `language` | yes | object |  |  |
| `speed` |  | number | minimum=0.25, maximum=2 |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackSesameVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `sesame` |
| `voiceId` | yes | string |  |  |
| `model` | yes | string |  | (1) `csm-1b` |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackInworldVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `inworld` |
| `voiceId` | yes | string | maxLength=120 | (65) `Alex`, `Ashley`, `Craig`, `Deborah`, `Dennis`, `Edward`, `Elizabeth`, `Hades`, `Julia`, `Pixie`, `Mark`, `Olivia`, `Priya`, `Ronald`, `Sarah`, `Shaun`, `Theodore`, `Timothy`, `Wendy`, `Dominus`, `Hana`, `Clive`, `Carter`, `Blake`, `Luna`, `Yichen`, `Xiaoyin`, `Xinyi`, `Jing`, `Erik`, `Katrien`, `Lennart`, `Lore`, `Alain`, `Hélène`, `Mathieu`, `Étienne`, `Johanna`, `Josef`, `Gianni`, `Orietta`, `Asuka`, `Satoshi`, `Hyunwoo`, `Minji`, `Seojun`, `Yoona`, `Szymon`, `Wojciech`, `Heitor`, `Maitê`, `Diego`, `Lupita`, `Miguel`, `Rafael`, `Svetlana`, `Elena`, `Dmitry`, `Nikolai`, `Riya`, `Manoj`, `Yael`, `Oren`, `Nour`, `Omar` |
| `model` |  | string | default="inworld-tts-1" | (1) `inworld-tts-1` |
| `languageCode` |  | string | default="en" | (15) `en`, `zh`, `ko`, `nl`, `fr`, `es`, `ja`, `de`, `it`, `pl`, `pt`, `ru`, `hi`, `he`, `ar` |
| `temperature` |  | number | minimum=0.1, maximum=2, default=1.1 |  |
| `speakingRate` |  | number | minimum=0.5, maximum=1.5, default=1 |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackXaiVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `xai` |
| `voiceId` | yes | string | maxLength=120 | (5) `eve`, `ara`, `rex`, `sal`, `leo` |
| `language` |  | string | default="en" | (21) `auto`, `en`, `ar-EG`, `ar-SA`, `ar-AE`, `bn`, `zh`, `fr`, `de`, `hi`, `id`, `it`, `ja`, `ko`, `pt-BR`, `pt-PT`, `ru`, `es-MX`, `es-ES`, `tr`, `vi` |
| `speed` |  | number | minimum=0.7, maximum=1.5, default=1.1 |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### FallbackMicrosoftVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `microsoft` |
| `voiceId` | yes | string |  | (46) `de-DE-Klaus:MAI-Voice-2`, `de-DE-Mia:MAI-Voice-2`, `en-AU-Lisa:MAI-Voice-2`, `en-US-Ethan:MAI-Voice-2`, `en-US-Grant:MAI-Voice-2`, `en-US-Harper:MAI-Voice-2`, `en-US-Iris:MAI-Voice-2`, `en-US-Jasper:MAI-Voice-2`, `en-US-Olivia:MAI-Voice-2`, `es-ES-Marta:MAI-Voice-2`, `es-MX-Alejo:MAI-Voice-2`, `es-MX-Valeria:MAI-Voice-2`, `fr-FR-Marc:MAI-Voice-2`, `fr-FR-Soleil:MAI-Voice-2`, `hi-IN-Arjun:MAI-Voice-2`, `hi-IN-Dhruv:MAI-Voice-2`, `hi-IN-Kavya:MAI-Voice-2`, `hi-IN-Priya:MAI-Voice-2`, `hu-HU-Bence:MAI-Voice-2`, `hu-HU-Levente:MAI-Voice-2`, `hu-HU-Lilla:MAI-Voice-2`, `hu-HU-Réka:MAI-Voice-2`, `it-IT-Luca:MAI-Voice-2`, `it-IT-Rosa:MAI-Voice-2`, `ko-KR-Hana:MAI-Voice-2`, `ko-KR-Junho:MAI-Voice-2`, `nl-NL-Fleur:MAI-Voice-2`, `nl-NL-Sander:MAI-Voice-2`, `pt-BR-Caio:MAI-Voice-2`, `pt-BR-Luana:MAI-Voice-2`, `pt-BR-Pedro:MAI-Voice-2`, `pt-BR-Rafael:MAI-Voice-2`, `pt-PT-Rui:MAI-Voice-2`, `ro-RO-Andrei:MAI-Voice-2`, `ro-RO-Elena:MAI-Voice-2`, `ro-RO-Ioana:MAI-Voice-2`, `ro-RO-Radu:MAI-Voice-2`, `ru-RU-Lev:MAI-Voice-2`, `ru-RU-Masha:MAI-Voice-2`, `th-TH-Krit:MAI-Voice-2`, `th-TH-Nattapong:MAI-Voice-2`, `tr-TR-Aydin:MAI-Voice-2`, `tr-TR-Elif:MAI-Voice-2`, `zh-CN-Bo:MAI-Voice-2`, `zh-CN-Lan:MAI-Voice-2`, `zh-CN-Mei:MAI-Voice-2` |
| `style` |  | string |  | (29) `adventurous`, `angry`, `caring`, `cheerful`, `confused`, `curious`, `determined`, `disappointed`, `disgusted`, `embarrassed`, `empathy`, `encouraging`, `excited`, `fearful`, `friendly`, `happy`, `hopeful`, `jealous`, `joyful`, `nostalgic`, `reflective`, `regretful`, `relieved`, `sad`, `serious`, `shouting`, `softvoice`, `surprised`, `whispering` |
| `styleDegree` |  | number | minimum=0.01, maximum=2, default=1 |  |
| `role` |  | string |  | (8) `Girl`, `Boy`, `YoungAdultFemale`, `YoungAdultMale`, `OlderAdultFemale`, `OlderAdultMale`, `SeniorFemale`, `SeniorMale` |
| `speed` |  | number | minimum=0.5, maximum=2 |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### CartesiaVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `cartesia` |
| `voiceId` | yes | string |  |  |
| `model` |  | string |  | (11) `sonic-3.5`, `sonic-3.5-2026-05-04`, `sonic-3`, `sonic-3-2026-01-12`, `sonic-3-2025-10-27`, `sonic-2`, `sonic-2-2025-06-11`, `sonic-english`, `sonic-multilingual`, `sonic-preview`, `sonic` |
| `language` |  | string |  | (42) `ar`, `bg`, `bn`, `cs`, `da`, `de`, `el`, `en`, `es`, `fi`, `fr`, `gu`, `he`, `hi`, `hr`, `hu`, `id`, `it`, `ja`, `ka`, `kn`, `ko`, `ml`, `mr`, `ms`, `nl`, `no`, `pa`, `pl`, `pt`, `ro`, `ru`, `sk`, `sv`, `ta`, `te`, `th`, `tl`, `tr`, `uk`, `vi`, `zh` |
| `experimentalControls` |  | CartesiaExperimentalControls |  |  |
| `generationConfig` |  | CartesiaGenerationConfig |  |  |
| `pronunciationDictId` |  | string |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### CustomVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `custom-voice` |
| `voiceId` |  | string |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `server` | yes | Server |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### DeepgramVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `deepgram` |
| `voiceId` | yes | string |  | (62) `asteria`, `luna`, `stella`, `athena`, `hera`, `orion`, `arcas`, `perseus`, `angus`, `orpheus`, `helios`, `zeus`, `thalia`, `andromeda`, `helena`, `apollo`, `aries`, `amalthea`, `atlas`, `aurora`, `callista`, `cora`, `cordelia`, `delia`, `draco`, `electra`, `harmonia`, `hermes`, `hyperion`, `iris`, `janus`, `juno`, `jupiter`, `mars`, `minerva`, `neptune`, `odysseus`, `ophelia`, `pandora`, `phoebe`, `pluto`, `saturn`, `selene`, `theia`, `vesta`, `celeste`, `estrella`, `nestor`, `sirio`, `carina`, `alvaro`, `diana`, `aquila`, `selena`, `javier`, `viktoria`, `kara`, `fabian`, `julius`, `lara`, `elara`, `aurelia` |
| `model` |  | string |  | (2) `aura`, `aura-2` |
| `mipOptOut` |  | boolean | default=false |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### ElevenLabsVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `11labs` |
| `voiceId` | yes | string \| string |  | (15, or any string) `burt`, `marissa`, `andrea`, `sarah`, `phillip`, `steve`, `joseph`, `myra`, `paula`, `ryan`, `drew`, `paul`, `mrb`, `matilda`, `mark` |
| `stability` |  | number | minimum=0, maximum=1 |  |
| `similarityBoost` |  | number | minimum=0, maximum=1 |  |
| `style` |  | number | minimum=0, maximum=1 |  |
| `useSpeakerBoost` |  | boolean |  |  |
| `speed` |  | number | minimum=0.7, maximum=1.2 |  |
| `optimizeStreamingLatency` |  | number | minimum=0, maximum=4 |  |
| `enableSsmlParsing` |  | boolean |  |  |
| `autoMode` |  | boolean |  |  |
| `model` |  | string |  | (7) `eleven_multilingual_v2`, `eleven_turbo_v2`, `eleven_turbo_v2_5`, `eleven_flash_v2`, `eleven_flash_v2_5`, `eleven_monolingual_v1`, `eleven_v3` |
| `language` |  | string |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `pronunciationDictionaryLocators` |  | array<ElevenLabsPronunciationDictionaryLocator> |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### HumeVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `hume` |
| `model` |  | string |  | (2) `octave`, `octave2` |
| `voiceId` | yes | string |  |  |
| `isCustomHumeVoice` |  | boolean |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `description` |  | string |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### LMNTVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `lmnt` |
| `voiceId` | yes | string \| string |  | (42, or any string) `amy`, `ansel`, `autumn`, `ava`, `brandon`, `caleb`, `cassian`, `chloe`, `dalton`, `daniel`, `dustin`, `elowen`, `evander`, `huxley`, `james`, `juniper`, `kennedy`, `lauren`, `leah`, `lily`, `lucas`, `magnus`, `miles`, `morgan`, `natalie`, `nathan`, `noah`, `nyssa`, `oliver`, `paige`, `ryan`, `sadie`, `sophie`, `stella`, `terrence`, `tyler`, `vesper`, `violet`, `warrick`, `zain`, `zeke`, `zoe` |
| `speed` |  | number | minimum=0.25, maximum=2 |  |
| `language` |  | string \| string |  | (186) `aa`, `ab`, `ae`, `af`, `ak`, `am`, `an`, `ar`, `as`, `av`, `ay`, `az`, `ba`, `be`, `bg`, `bh`, `bi`, `bm`, `bn`, `bo`, `br`, `bs`, `ca`, `ce`, `ch`, `co`, `cr`, `cs`, `cu`, `cv`, `cy`, `da`, `de`, `dv`, `dz`, `ee`, `el`, `en`, `eo`, `es`, `et`, `eu`, `fa`, `ff`, `fi`, `fj`, `fo`, `fr`, `fy`, `ga`, `gd`, `gl`, `gn`, `gu`, `gv`, `ha`, `he`, `hi`, `ho`, `hr`, `ht`, `hu`, `hy`, `hz`, `ia`, `id`, `ie`, `ig`, `ii`, `ik`, `io`, `is`, `it`, `iu`, `ja`, `jv`, `ka`, `kg`, `ki`, `kj`, `kk`, `kl`, `km`, `kn`, `ko`, `kr`, `ks`, `ku`, `kv`, `kw`, `ky`, `la`, `lb`, `lg`, `li`, `ln`, `lo`, `lt`, `lu`, `lv`, `mg`, `mh`, `mi`, `mk`, `ml`, `mn`, `mr`, `ms`, `mt`, `my`, `na`, `nb`, `nd`, `ne`, `ng`, `nl`, `nn`, `no`, `nr`, `nv`, `ny`, `oc`, `oj`, `om`, `or`, `os`, `pa`, `pi`, `pl`, `ps`, `pt`, `qu`, `rm`, `rn`, `ro`, `ru`, `rw`, `sa`, `sc`, `sd`, `se`, `sg`, `si`, `sk`, `sl`, `sm`, `sn`, `so`, `sq`, `sr`, `ss`, `st`, `su`, `sv`, `sw`, `ta`, `te`, `tg`, `th`, `ti`, `tk`, `tl`, `tn`, `to`, `tr`, `ts`, `tt`, `tw`, `ty`, `ug`, `uk`, `ur`, `uz`, `ve`, `vi`, `vo`, `wa`, `wo`, `xh`, `yi`, `yue`, `yo`, `za`, `zh`, `zu`, `auto` |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### NeuphonicVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `neuphonic` |
| `voiceId` | yes | string \| string |  |  |
| `model` |  | string |  | (2) `neu_hq`, `neu_fast` |
| `language` | yes | object |  |  |
| `speed` |  | number | minimum=0.25, maximum=2 |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### OpenAIVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `openai` |
| `voiceId` | yes | string \| string |  | (8, or any string) `alloy`, `echo`, `fable`, `onyx`, `nova`, `shimmer`, `marin`, `cedar` |
| `model` |  | string |  | (3) `tts-1`, `tts-1-hd`, `gpt-4o-mini-tts` |
| `instructions` |  | string | maxLength=10000 |  |
| `speed` |  | number | minimum=0.25, maximum=4 |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### PlayHTVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `playht` |
| `voiceId` | yes | string \| string |  | (10, or any string) `jennifer`, `melissa`, `will`, `chris`, `matt`, `jack`, `ruby`, `davis`, `donna`, `michael` |
| `speed` |  | number | minimum=0.1, maximum=5 |  |
| `temperature` |  | number | minimum=0.1, maximum=2 |  |
| `emotion` |  | string |  | (12) `female_happy`, `female_sad`, `female_angry`, `female_fearful`, `female_disgust`, `female_surprised`, `male_happy`, `male_sad`, `male_angry`, `male_fearful`, `male_disgust`, `male_surprised` |
| `voiceGuidance` |  | number | minimum=1, maximum=6 |  |
| `styleGuidance` |  | number | minimum=1, maximum=30 |  |
| `textGuidance` |  | number | minimum=1, maximum=2 |  |
| `model` |  | string |  | (4) `PlayHT2.0`, `PlayHT2.0-turbo`, `Play3.0-mini`, `PlayDialog` |
| `language` |  | string |  | (37) `afrikaans`, `albanian`, `amharic`, `arabic`, `bengali`, `bulgarian`, `catalan`, `croatian`, `czech`, `danish`, `dutch`, `english`, `french`, `galician`, `german`, `greek`, `hebrew`, `hindi`, `hungarian`, `indonesian`, `italian`, `japanese`, `korean`, `malay`, `mandarin`, `polish`, `portuguese`, `russian`, `serbian`, `spanish`, `swedish`, `tagalog`, `thai`, `turkish`, `ukrainian`, `urdu`, `xhosa` |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### WellSaidVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `wellsaid` |
| `voiceId` | yes | string |  |  |
| `model` |  | string |  | (2) `caruso`, `legacy` |
| `enableSsml` |  | boolean |  |  |
| `libraryIds` |  | array<string> |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### RimeAIVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `rime-ai` |
| `voiceId` | yes | string \| string |  | (57, or any string) `cove`, `moon`, `wildflower`, `eva`, `amber`, `maya`, `lagoon`, `breeze`, `helen`, `joy`, `marsh`, `creek`, `cedar`, `alpine`, `summit`, `nicholas`, `tyler`, `colin`, `hank`, `thunder`, `astra`, `eucalyptus`, `moraine`, `peak`, `tundra`, `mesa_extra`, `talon`, `marlu`, `glacier`, `falcon`, `luna`, `celeste`, `estelle`, `andromeda`, `esther`, `lyra`, `lintel`, `oculus`, `vespera`, `transom`, `bond`, `arcade`, `atrium`, `cupola`, `fern`, `sirius`, `orion`, `masonry`, `albion`, `parapet`, `clementine`, `walnut`, `eyre`, `bancroft`, `hesse`, `beatty`, `godfrey` |
| `model` |  | string |  | (5) `arcana`, `coda`, `mistv2`, `mistv3`, `mist` |
| `speed` |  | number | minimum=0.1 |  |
| `pauseBetweenBrackets` |  | boolean |  |  |
| `phonemizeBetweenBrackets` |  | boolean |  |  |
| `reduceLatency` |  | boolean |  |  |
| `inlineSpeedAlpha` |  | string |  |  |
| `language` |  | string |  | (11) `en`, `es`, `de`, `fr`, `ar`, `hi`, `ja`, `he`, `pt`, `ta`, `si` |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### SmallestAIVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `smallest-ai` |
| `voiceId` | yes | string \| string |  | (25, or any string) `emily`, `jasmine`, `arman`, `james`, `mithali`, `aravind`, `raj`, `diya`, `raman`, `ananya`, `isha`, `william`, `aarav`, `monika`, `niharika`, `deepika`, `raghav`, `kajal`, `radhika`, `mansi`, `nisha`, `saurabh`, `pooja`, `saina`, `sanya` |
| `model` |  | string |  | (1) `lightning` |
| `speed` |  | number |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### TavusVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `tavus` |
| `voiceId` | yes | string \| string |  | (1, or any string) `r52da2535a` |
| `chunkPlan` |  | ChunkPlan |  |  |
| `personaId` |  | string |  |  |
| `callbackUrl` |  | string |  |  |
| `conversationName` |  | string |  |  |
| `conversationalContext` |  | string |  |  |
| `customGreeting` |  | string |  |  |
| `properties` |  | TavusConversationProperties |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### VapiVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `vapi` |
| `voiceId` | yes | string |  |  |
| `version` |  | string \| number |  | (5) `1`, `2`, `latest`, `1`, `2` |
| `speed` |  | number | minimum=0.25, maximum=2, default=1 |  |
| `language` |  | string |  | (57) `en-US`, `en-GB`, `en-AU`, `en-CA`, `ja`, `zh`, `de`, `hi`, `fr-FR`, `fr-CA`, `ko`, `pt-BR`, `pt-PT`, `it`, `es-ES`, `es-MX`, `id`, `nl`, `tr`, `fil`, `pl`, `sv`, `bg`, `ro`, `ar-SA`, `ar-AE`, `cs`, `el`, `fi`, `hr`, `ms`, `sk`, `da`, `ta`, `uk`, `ru`, `hu`, `no`, `vi`, `auto`, `en`, `ar`, `ar-EG`, `bn`, `es`, `fr`, `gu`, `he`, `ka`, `kn`, `ml`, `mr`, `pa`, `pt`, `te`, `th`, `tl` |
| `pronunciationDictionary` |  | array<VapiPronunciationDictionaryLocator> |  |  |
| `chunkPlan` |  | ChunkPlan |  |  |

### SesameVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `sesame` |
| `voiceId` | yes | string |  |  |
| `model` | yes | string |  | (1) `csm-1b` |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### InworldVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `inworld` |
| `voiceId` | yes | string | maxLength=120 | (65) `Alex`, `Ashley`, `Craig`, `Deborah`, `Dennis`, `Edward`, `Elizabeth`, `Hades`, `Julia`, `Pixie`, `Mark`, `Olivia`, `Priya`, `Ronald`, `Sarah`, `Shaun`, `Theodore`, `Timothy`, `Wendy`, `Dominus`, `Hana`, `Clive`, `Carter`, `Blake`, `Luna`, `Yichen`, `Xiaoyin`, `Xinyi`, `Jing`, `Erik`, `Katrien`, `Lennart`, `Lore`, `Alain`, `Hélène`, `Mathieu`, `Étienne`, `Johanna`, `Josef`, `Gianni`, `Orietta`, `Asuka`, `Satoshi`, `Hyunwoo`, `Minji`, `Seojun`, `Yoona`, `Szymon`, `Wojciech`, `Heitor`, `Maitê`, `Diego`, `Lupita`, `Miguel`, `Rafael`, `Svetlana`, `Elena`, `Dmitry`, `Nikolai`, `Riya`, `Manoj`, `Yael`, `Oren`, `Nour`, `Omar` |
| `model` |  | string | default="inworld-tts-1" | (1) `inworld-tts-1` |
| `languageCode` |  | string | default="en" | (15) `en`, `zh`, `ko`, `nl`, `fr`, `es`, `ja`, `de`, `it`, `pl`, `pt`, `ru`, `hi`, `he`, `ar` |
| `temperature` |  | number | minimum=0.1, maximum=2, default=1.1 |  |
| `speakingRate` |  | number | minimum=0.5, maximum=1.5, default=1 |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### MinimaxVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `minimax` |
| `voiceId` | yes | string |  |  |
| `model` |  | string | default="speech-02-turbo" | (3) `speech-02-hd`, `speech-02-turbo`, `speech-2.5-turbo-preview` |
| `emotion` |  | string |  |  |
| `subtitleType` |  | string | default="sentence" | (2) `word`, `sentence` |
| `pitch` |  | number | minimum=-12, maximum=12, default=0 |  |
| `speed` |  | number | minimum=0.5, maximum=2, default=1 |  |
| `volume` |  | number | minimum=0.5, maximum=2, default=1 |  |
| `region` |  | string | default="worldwide" | (2) `worldwide`, `china` |
| `languageBoost` |  | string |  | (41) `Chinese`, `Chinese,Yue`, `English`, `Arabic`, `Russian`, `Spanish`, `French`, `Portuguese`, `German`, `Turkish`, `Dutch`, `Ukrainian`, `Vietnamese`, `Indonesian`, `Japanese`, `Italian`, `Korean`, `Thai`, `Polish`, `Romanian`, `Greek`, `Czech`, `Finnish`, `Hindi`, `Bulgarian`, `Danish`, `Hebrew`, `Malay`, `Persian`, `Slovak`, `Swedish`, `Croatian`, `Filipino`, `Hungarian`, `Norwegian`, `Slovenian`, `Catalan`, `Nynorsk`, `Tamil`, `Afrikaans`, `auto` |
| `textNormalizationEnabled` |  | boolean | default=true |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### XaiVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `xai` |
| `voiceId` | yes | string | maxLength=120 | (5) `eve`, `ara`, `rex`, `sal`, `leo` |
| `language` |  | string | default="en" | (21) `auto`, `en`, `ar-EG`, `ar-SA`, `ar-AE`, `bn`, `zh`, `fr`, `de`, `hi`, `id`, `it`, `ja`, `ko`, `pt-BR`, `pt-PT`, `ru`, `es-MX`, `es-ES`, `tr`, `vi` |
| `speed` |  | number | minimum=0.7, maximum=1.5, default=1.1 |  |
| `chunkPlan` |  | ChunkPlan |  |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

### MicrosoftVoice

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `cachingEnabled` |  | boolean | default=true |  |
| `provider` | yes | string |  | (1) `microsoft` |
| `voiceId` | yes | string |  | (46) `de-DE-Klaus:MAI-Voice-2`, `de-DE-Mia:MAI-Voice-2`, `en-AU-Lisa:MAI-Voice-2`, `en-US-Ethan:MAI-Voice-2`, `en-US-Grant:MAI-Voice-2`, `en-US-Harper:MAI-Voice-2`, `en-US-Iris:MAI-Voice-2`, `en-US-Jasper:MAI-Voice-2`, `en-US-Olivia:MAI-Voice-2`, `es-ES-Marta:MAI-Voice-2`, `es-MX-Alejo:MAI-Voice-2`, `es-MX-Valeria:MAI-Voice-2`, `fr-FR-Marc:MAI-Voice-2`, `fr-FR-Soleil:MAI-Voice-2`, `hi-IN-Arjun:MAI-Voice-2`, `hi-IN-Dhruv:MAI-Voice-2`, `hi-IN-Kavya:MAI-Voice-2`, `hi-IN-Priya:MAI-Voice-2`, `hu-HU-Bence:MAI-Voice-2`, `hu-HU-Levente:MAI-Voice-2`, `hu-HU-Lilla:MAI-Voice-2`, `hu-HU-Réka:MAI-Voice-2`, `it-IT-Luca:MAI-Voice-2`, `it-IT-Rosa:MAI-Voice-2`, `ko-KR-Hana:MAI-Voice-2`, `ko-KR-Junho:MAI-Voice-2`, `nl-NL-Fleur:MAI-Voice-2`, `nl-NL-Sander:MAI-Voice-2`, `pt-BR-Caio:MAI-Voice-2`, `pt-BR-Luana:MAI-Voice-2`, `pt-BR-Pedro:MAI-Voice-2`, `pt-BR-Rafael:MAI-Voice-2`, `pt-PT-Rui:MAI-Voice-2`, `ro-RO-Andrei:MAI-Voice-2`, `ro-RO-Elena:MAI-Voice-2`, `ro-RO-Ioana:MAI-Voice-2`, `ro-RO-Radu:MAI-Voice-2`, `ru-RU-Lev:MAI-Voice-2`, `ru-RU-Masha:MAI-Voice-2`, `th-TH-Krit:MAI-Voice-2`, `th-TH-Nattapong:MAI-Voice-2`, `tr-TR-Aydin:MAI-Voice-2`, `tr-TR-Elif:MAI-Voice-2`, `zh-CN-Bo:MAI-Voice-2`, `zh-CN-Lan:MAI-Voice-2`, `zh-CN-Mei:MAI-Voice-2` |
| `style` |  | string |  | (29) `adventurous`, `angry`, `caring`, `cheerful`, `confused`, `curious`, `determined`, `disappointed`, `disgusted`, `embarrassed`, `empathy`, `encouraging`, `excited`, `fearful`, `friendly`, `happy`, `hopeful`, `jealous`, `joyful`, `nostalgic`, `reflective`, `regretful`, `relieved`, `sad`, `serious`, `shouting`, `softvoice`, `surprised`, `whispering` |
| `styleDegree` |  | number | minimum=0.01, maximum=2, default=1 |  |
| `role` |  | string |  | (8) `Girl`, `Boy`, `YoungAdultFemale`, `YoungAdultMale`, `OlderAdultFemale`, `OlderAdultMale`, `SeniorFemale`, `SeniorMale` |
| `chunkPlan` |  | ChunkPlan |  |  |
| `speed` |  | number | minimum=0.5, maximum=2 |  |
| `fallbackPlan` |  | FallbackPlan |  |  |

## Assistant speech pipeline

### StartSpeakingPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `waitSeconds` |  | number | minimum=0, maximum=5 |  |
| `smartEndpointingEnabled` |  | boolean \| string |  | (1) `livekit` |
| `smartEndpointingPlan` |  | VapiSmartEndpointingPlan \| LivekitSmartEndpointingPlan \| CustomEndpointingModelSmartEndpointingPlan |  |  |
| `customEndpointingRules` |  | array<AssistantCustomEndpointingRule \| CustomerCustomEndpointingRule \| BothCustomEndpointingRule> |  |  |
| `transcriptionEndpointingPlan` |  | TranscriptionEndpointingPlan |  |  |

### VapiSmartEndpointingPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (3) `vapi`, `livekit`, `custom-endpointing-model` |

### LivekitSmartEndpointingPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (3) `vapi`, `livekit`, `custom-endpointing-model` |
| `waitFunction` |  | string |  |  |

### CustomEndpointingModelSmartEndpointingPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (3) `vapi`, `livekit`, `custom-endpointing-model` |
| `server` |  | Server |  |  |

### AssistantCustomEndpointingRule

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `assistant` |
| `regex` | yes | string |  |  |
| `regexOptions` |  | array<RegexOption> |  |  |
| `timeoutSeconds` | yes | number | minimum=0, maximum=15 |  |

### CustomerCustomEndpointingRule

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `customer` |
| `regex` | yes | string |  |  |
| `regexOptions` |  | array<RegexOption> |  |  |
| `timeoutSeconds` | yes | number | minimum=0, maximum=15 |  |

### BothCustomEndpointingRule

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `both` |
| `assistantRegex` | yes | string |  |  |
| `assistantRegexOptions` |  | array<RegexOption> |  |  |
| `customerRegex` | yes | string |  |  |
| `customerRegexOptions` |  | array<RegexOption> |  |  |
| `timeoutSeconds` | yes | number | minimum=0, maximum=15 |  |

### TranscriptionEndpointingPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `onPunctuationSeconds` |  | number | minimum=0, maximum=3 |  |
| `onNoPunctuationSeconds` |  | number | minimum=0, maximum=3 |  |
| `onNumberSeconds` |  | number | minimum=0, maximum=3 |  |

### StopSpeakingPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `numWords` |  | number | minimum=0, maximum=10 |  |
| `voiceSeconds` |  | number | minimum=0, maximum=0.5 |  |
| `backoffSeconds` |  | number | minimum=0, maximum=10 |  |
| `acknowledgementPhrases` |  | array<string> | default=["i understand","i see","i got it","i hear you","im listening","im with you","right","okay","ok","sure","alright","got it","understood","yeah","yes","uh-huh","mm-hmm","gotcha","mhmm","ah","yeah okay","yeah sure"] |  |
| `interruptionPhrases` |  | array<string> | default=["stop","shut","up","enough","quiet","silence","but","dont","not","no","hold","wait","cut","pause","nope","nah","nevermind","never","bad","actually"] |  |

### BackgroundSpeechDenoisingPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `smartDenoisingPlan` |  | SmartDenoisingPlan |  |  |
| `fourierDenoisingPlan` |  | FourierDenoisingPlan |  |  |

### SmartDenoisingPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `enabled` |  | boolean | default=true |  |

### FourierDenoisingPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `enabled` |  | boolean | default=false |  |
| `mediaDetectionEnabled` |  | boolean | default=true |  |
| `staticThreshold` |  | number | minimum=-80, maximum=0, default=-35 |  |
| `baselineOffsetDb` |  | number | minimum=-30, maximum=-5, default=-15 |  |
| `windowSizeMs` |  | number | minimum=1000, maximum=30000, default=3000 |  |
| `baselinePercentile` |  | number | minimum=1, maximum=99, default=85 |  |

## Provider credentials (model layer only)

### CreateAnthropicCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `anthropic` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateAnthropicBedrockCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `anthropic-bedrock` |
| `region` | yes | string |  | (7) `us-east-1`, `us-west-2`, `eu-central-1`, `eu-west-1`, `eu-west-3`, `ap-northeast-1`, `ap-southeast-2` |
| `authenticationPlan` | yes | AWSIAMCredentialsAuthenticationPlan \| AWSStsAuthenticationPlan |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### AWSIAMCredentialsAuthenticationPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `aws-iam` |
| `awsAccessKeyId` | yes | string | maxLength=128 |  |
| `awsSecretAccessKey` | yes | string | maxLength=256 |  |

### AWSStsAuthenticationPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `aws-sts` |
| `roleArn` | yes | string |  |  |
| `externalId` |  | string | maxLength=256 |  |

### CreateAnyscaleCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `anyscale` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateAssemblyAICredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `assembly-ai` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateAzureCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `azure` |
| `service` | yes | string | default="speech" | (2) `speech`, `blob_storage` |
| `region` |  | string |  | (25) `australiaeast`, `canadaeast`, `canadacentral`, `centralus`, `eastus2`, `eastus`, `france`, `germanywestcentral`, `india`, `japaneast`, `japanwest`, `northcentralus`, `norway`, `polandcentral`, `southcentralus`, `spaincentral`, `swedencentral`, `switzerland`, `switzerlandnorth`, `switzerlandwest`, `uaenorth`, `uk`, `westeurope`, `westus`, `westus3` |
| `apiKey` |  | string | maxLength=10000 |  |
| `fallbackIndex` |  | number | minimum=1 |  |
| `bucketPlan` |  | AzureBlobStorageBucketPlan |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### AzureBlobStorageBucketPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `connectionString` | yes | string |  |  |
| `containerName` | yes | string |  |  |
| `path` |  | string |  |  |

### CreateAzureOpenAICredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `azure-openai` |
| `region` | yes | string |  | (25) `australiaeast`, `canadaeast`, `canadacentral`, `centralus`, `eastus2`, `eastus`, `france`, `germanywestcentral`, `india`, `japaneast`, `japanwest`, `northcentralus`, `norway`, `polandcentral`, `southcentralus`, `spaincentral`, `swedencentral`, `switzerland`, `switzerlandnorth`, `switzerlandwest`, `uaenorth`, `uk`, `westeurope`, `westus`, `westus3` |
| `models` | yes | array<string> |  | (29) `gpt-5.6-luna-2026-07-09`, `gpt-5.6-terra-2026-07-09`, `gpt-5.6-sol-2026-07-09`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.4-nano`, `gpt-5.2`, `gpt-5.2-chat`, `gpt-5.1`, `gpt-5.1-chat`, `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-4.1-2025-04-14`, `gpt-4.1-mini-2025-04-14`, `gpt-4.1-nano-2025-04-14`, `gpt-4o-2024-11-20`, `gpt-4o-2024-08-06`, `gpt-4o-2024-05-13`, `gpt-4o-mini-2024-07-18`, `gpt-4-turbo-2024-04-09`, `gpt-4-0125-preview`, `gpt-4-1106-preview`, `gpt-4-0613`, `gpt-35-turbo-0125`, `gpt-35-turbo-1106`, `gpt-4o`, `gpt-4.1`, `gpt-5.4-mini-2026-03-17` |
| `openAIKey` | yes | string | maxLength=10000 |  |
| `ocpApimSubscriptionKey` |  | string |  |  |
| `openAIEndpoint` | yes | string | maxLength=10000 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateCartesiaCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `cartesia` |
| `apiKey` | yes | string |  |  |
| `apiUrl` |  | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateCustomLLMCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `custom-llm` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `authenticationPlan` |  | OAuth2AuthenticationPlan |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### OAuth2AuthenticationPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `oauth2` |
| `url` | yes | string |  |  |
| `clientId` | yes | string |  |  |
| `clientSecret` | yes | string |  |  |
| `scope` |  | string | maxLength=1000 |  |

### CreateDeepgramCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `deepgram` |
| `apiKey` | yes | string |  |  |
| `apiUrl` |  | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateDeepInfraCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `deepinfra` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateDeepSeekCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `deep-seek` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateElevenLabsCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `11labs` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `apiUrl` |  | string |  | (2) `https://api.elevenlabs.io`, `https://api.eu.residency.elevenlabs.io` |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateGladiaCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `gladia` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateGroqCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `groq` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateLmntCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `lmnt` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateOpenAICredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `openai` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateOpenRouterCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `openrouter` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreatePerplexityAICredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `perplexity-ai` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreatePlayHTCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `playht` |
| `apiKey` | yes | string |  |  |
| `userId` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateRimeAICredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `rime-ai` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateRunpodCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `runpod` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateSmallestAICredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `smallest-ai` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateTavusCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `tavus` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateTogetherAICredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `together-ai` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateXAiCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `xai` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateMinimaxCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `minimax` |
| `apiKey` | yes | string |  |  |
| `groupId` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateCerebrasCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `cerebras` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateGoogleCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `google` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateHumeCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `hume` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateInflectionAICredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `inflection-ai` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateMicrosoftCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `microsoft` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `region` |  | string | maxLength=64 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateMistralCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `mistral` |
| `apiKey` | yes | string | maxLength=100 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateNeuphonicCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `neuphonic` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateWellSaidCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `wellsaid` |
| `apiKey` | yes | string | maxLength=10000 |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateSonioxCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `soniox` |
| `apiKey` | yes | string |  |  |
| `apiUrl` |  | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateSpeechmaticsCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `speechmatics` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### CreateCustomCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `custom-credential` |
| `authenticationPlan` | yes | OAuth2AuthenticationPlan \| HMACAuthenticationPlan \| BearerAuthenticationPlan |  |  |
| `encryptionPlan` |  | PublicKeyEncryptionPlan |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |

### HMACAuthenticationPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `hmac` |
| `secretKey` | yes | string |  |  |
| `algorithm` | yes | string |  | (3) `sha256`, `sha512`, `sha1` |
| `signatureHeader` |  | string |  |  |
| `timestampHeader` |  | string |  |  |
| `signaturePrefix` |  | string |  |  |
| `includeTimestamp` |  | boolean |  |  |
| `payloadFormat` |  | string |  |  |
| `messageIdHeader` |  | string |  |  |
| `signatureEncoding` |  | string |  | (2) `hex`, `base64` |
| `secretIsBase64` |  | boolean |  |  |

### BearerAuthenticationPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `bearer` |
| `token` | yes | string |  |  |
| `headerName` |  | string |  |  |
| `bearerPrefixEnabled` |  | boolean |  |  |

### PublicKeyEncryptionPlan

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `type` | yes | string |  | (1) `public-key` |
| `algorithm` | yes | string |  | (1) `RSA-OAEP-256` |
| `publicKey` | yes | SpkiPemPublicKeyConfig |  |  |

### SpkiPemPublicKeyConfig

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `name` |  | string | maxLength=100 |  |
| `format` | yes | string |  | (1) `spki-pem` |
| `pem` | yes | string |  |  |

### CreateInworldCredentialDTO

| Field | Required | Type | Constraints | Enum |
| --- | --- | --- | --- | --- |
| `provider` | yes | string |  | (1) `inworld` |
| `apiKey` | yes | string |  |  |
| `name` |  | string | minLength=1, maxLength=40 |  |
