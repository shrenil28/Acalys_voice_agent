import { DEFAULT_CHUNKING, type ChunkingOptions, type PunctuationBoundary } from "./chunker.js";
import {
  DEFAULT_FORMAT_PLAN, DEFAULT_NUMBER_TO_DIGITS_CUTOFF, type FormatPlan, type FormatterName, type Replacement,
} from "./format-plan.js";

/** The stored shape: every field optional, exactly as the voice schema accepts it. */
export type StoredChunkPlan = {
  enabled?: boolean;
  minCharacters?: number;
  punctuationBoundaries?: readonly PunctuationBoundary[];
  formatPlan?: {
    enabled?: boolean;
    numberToDigitsCutoff?: number;
    replacements?: readonly Replacement[];
    formattersEnabled?: readonly FormatterName[];
  };
};

/** Everything the pre-speech layer needs for one voice, with Vapi's defaults filled in. */
export type SpeechPlan = {
  chunking: ChunkingOptions;
  format: FormatPlan;
  /** The caller's language, which decides whether the English word formatters apply. */
  language: string;
};

export function resolveSpeechPlan(voice: { chunkPlan?: StoredChunkPlan }, language = ""): SpeechPlan {
  const stored = voice.chunkPlan ?? {};
  const chunking: ChunkingOptions = {
    enabled: stored.enabled ?? DEFAULT_CHUNKING.enabled,
    minCharacters: stored.minCharacters ?? DEFAULT_CHUNKING.minCharacters,
    punctuationBoundaries: stored.punctuationBoundaries ?? DEFAULT_CHUNKING.punctuationBoundaries,
  };
  const format = stored.formatPlan ?? {};
  return {
    chunking,
    format: {
      // Vapi: with chunking disabled there is no chunk to format, so formatting is off too.
      enabled: chunking.enabled && (format.enabled ?? DEFAULT_FORMAT_PLAN.enabled),
      numberToDigitsCutoff: format.numberToDigitsCutoff ?? DEFAULT_NUMBER_TO_DIGITS_CUTOFF,
      replacements: format.replacements ?? [],
      ...(format.formattersEnabled === undefined ? {} : { formattersEnabled: format.formattersEnabled }),
    },
    language,
  };
}
