/**
 * Structured outputs — the extractions Acalys runs over a call transcript.
 *
 * `StructuredOutputDraft` is exactly what the Create drawer collects, so the
 * drawer can be handed straight to the store without a mapping layer.
 */

export type ExtractionMethod = "ai" | "regex";

export type StructuredOutputDraft = {
  name: string;
  description: string;
  method: ExtractionMethod;
  /** A `RESULT_FORMATS` id: boolean | string | number | integer | array | object. */
  format: string;
  /** What the AI should look for; unused by regex extractions. */
  formatDescription: string;
  regexPattern: string;
  /** Assistants this extraction runs after. */
  assistantIds: string[];
  // Advanced settings — all optional, kept as entered so the form round-trips.
  minMessages: string;
  minDuration: string;
  endedCondition: string;
  endedReasons: string[];
  modelProvider: string;
  temperature: string;
  maxTokens: string;
  hipaaStorage: boolean;
};

export type StructuredOutput = StructuredOutputDraft & {
  id: string;
  createdAt: string;
  updatedAt: string;
};

export function emptyStructuredOutputDraft(): StructuredOutputDraft {
  return {
    name: "",
    description: "",
    method: "ai",
    format: "boolean",
    formatDescription: "",
    regexPattern: "",
    assistantIds: [],
    minMessages: "",
    minDuration: "",
    endedCondition: "No condition",
    endedReasons: [],
    modelProvider: "Default (GPT-4.1)",
    temperature: "",
    maxTokens: "",
    hipaaStorage: false,
  };
}
