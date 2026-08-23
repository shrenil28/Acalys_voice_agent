/**
 * The integrations catalogue, in the order the settings page lists it.
 *
 * `tone` is the colour of the card's glyph tile — the live cards use each
 * vendor's logo; this renders the initial on the vendor's brand colour so the
 * grid stays recognisable without shipping fifty logo files.
 */

export type IntegrationKind =
  | "voice"
  | "model"
  | "transcriber"
  | "tool"
  | "phone"
  | "cloud"
  | "observability"
  | "server";

export type Integration = {
  id: string;
  name: string;
  description: string;
  kind: IntegrationKind;
  tone: string;
  /** Overrides the initial drawn on the tile. */
  glyph?: string;
};

export const INTEGRATION_SECTIONS: { kind: IntegrationKind; title: string }[] = [
  { kind: "voice", title: "Voice Providers" },
  { kind: "model", title: "Model Providers" },
  { kind: "transcriber", title: "Transcriber Providers" },
  { kind: "tool", title: "Tool Providers" },
  { kind: "phone", title: "Phone Number Providers" },
  { kind: "cloud", title: "Cloud Providers" },
  { kind: "observability", title: "Observability Providers" },
  { kind: "server", title: "Server Configuration" },
];

export const KIND_LABEL: Record<IntegrationKind, string> = {
  voice: "VOICE",
  model: "MODEL",
  transcriber: "TRANSCRIBER",
  tool: "TOOL",
  phone: "PHONE",
  cloud: "CLOUD",
  observability: "OBSERVABILITY",
  server: "SERVER",
};

/** The Server Configuration card opens its own dialog rather than a detail page. */
export const CUSTOM_CREDENTIAL_ID = "custom-credential";

export const INTEGRATIONS: Integration[] = [
  // Voice
  { id: "elevenlabs", name: "ElevenLabs", kind: "voice", tone: "bg-zinc-200 text-black", description: "AI voice cloning and generation with natural speech synthesis." },
  { id: "cartesia", name: "Cartesia", kind: "voice", tone: "bg-emerald-500 text-black", description: "Lightning-fast text-to-speech with ultra-low latency." },
  { id: "deepgram-voice", name: "Deepgram", kind: "voice", tone: "bg-zinc-900 text-white", glyph: "D", description: "Real-time speech recognition with low latency for production use." },
  { id: "azure-speech-voice", name: "Azure Speech", kind: "voice", tone: "bg-sky-600 text-white", glyph: "A", description: "Enterprise text-to-speech and speech-to-text by Microsoft." },
  { id: "inworld", name: "Inworld", kind: "voice", tone: "bg-zinc-700 text-white", description: "AI voices designed for interactive character experiences." },
  { id: "rimeai", name: "RimeAI", kind: "voice", tone: "bg-rose-500 text-white", description: "Realistic text-to-speech with emotional voice control." },
  { id: "smallestai", name: "SmallestAI", kind: "voice", tone: "bg-zinc-800 text-white", description: "Ultra-fast, low-latency voice synthesis for real-time..." },
  { id: "neuphonic", name: "Neuphonic", kind: "voice", tone: "bg-blue-500 text-white", description: "Natural-sounding text-to-speech with emotional AI." },
  { id: "hume", name: "Hume", kind: "voice", tone: "bg-indigo-500 text-white", description: "Emotionally intelligent AI voices with expressive speech." },
  { id: "lmnt", name: "LMNT", kind: "voice", tone: "bg-amber-200 text-black", description: "Real-time AI voice synthesis optimized for conversational AI." },
  { id: "minimax", name: "MiniMax", kind: "voice", tone: "bg-red-500 text-white", description: "Advanced LLM and TTS models with multilingual support" },
  { id: "playht", name: "PlayHT (Deprecated)", kind: "voice", tone: "bg-zinc-800 text-white", glyph: "P", description: "High-quality AI voice generation with custom voice cloning." },

  // Model
  { id: "openai", name: "OpenAI", kind: "model", tone: "bg-zinc-100 text-black", description: "State-of-the-art GPT and o-series models" },
  { id: "anthropic", name: "Anthropic", kind: "model", tone: "bg-orange-400 text-black", description: "Claude series models focused on safe, helpful AI." },
  { id: "anthropic-bedrock", name: "Anthropic Bedrock", kind: "model", tone: "bg-teal-500 text-black", glyph: "A", description: "Claude models via your own AWS Bedrock account (BYOK)." },
  { id: "google", name: "Google", kind: "model", tone: "bg-blue-500 text-white", description: "Gemini series models for rich AI understanding." },
  { id: "azure-openai", name: "Azure OpenAI", kind: "model", tone: "bg-sky-600 text-white", glyph: "A", description: "Azure-hosted OpenAI models with enterprise governance." },
  { id: "inflection", name: "Inflection AI", kind: "model", tone: "bg-pink-500 text-white", glyph: "Pi", description: "Inflection conversational models tuned for empathetic dialogue." },
  { id: "cerebras", name: "Cerebras", kind: "model", tone: "bg-orange-500 text-white", description: "High performance inference platform." },
  { id: "xai", name: "xAI", kind: "model", tone: "bg-zinc-900 text-white", glyph: "X", description: "Grok series models with real-time knowledge access." },
  { id: "mistral", name: "Mistral", kind: "model", tone: "bg-amber-500 text-black", description: "Mistral family of efficient open-source models." },
  { id: "together", name: "Together AI", kind: "model", tone: "bg-blue-600 text-white", glyph: "T", description: "Hosted open-source LLMs served through Together AI." },
  { id: "anyscale", name: "Anyscale", kind: "model", tone: "bg-indigo-500 text-white", description: "Anyscale platform for scalable open-source LLM hosting." },
  { id: "openrouter", name: "OpenRouter", kind: "model", tone: "bg-zinc-700 text-white", glyph: "O", description: "Unified API to many community LLMs via OpenRouter." },
  { id: "perplexity", name: "Perplexity AI", kind: "model", tone: "bg-teal-600 text-white", glyph: "P", description: "Perplexity AI models tuned for informed responses." },
  { id: "deepinfra", name: "DeepInfra", kind: "model", tone: "bg-zinc-800 text-white", glyph: "D", description: "DeepInfra managed inference for popular open models." },
  { id: "custom-llm", name: "Custom LLM", kind: "model", tone: "bg-zinc-600 text-white", glyph: "C", description: "Connect your own custom language model endpoint." },

  // Transcriber
  { id: "deepgram", name: "Deepgram", kind: "transcriber", tone: "bg-zinc-900 text-white", glyph: "D", description: "Real-time speech recognition with low latency for production use." },
  { id: "assemblyai", name: "AssemblyAI", kind: "transcriber", tone: "bg-blue-600 text-white", glyph: "A", description: "Advanced speech recognition with speaker diarization and..." },
  { id: "elevenlabs-transcriber", name: "ElevenLabs", kind: "transcriber", tone: "bg-zinc-200 text-black", description: "High-accuracy speech-to-text transcription service." },
  { id: "azure-speech", name: "Azure Speech", kind: "transcriber", tone: "bg-sky-600 text-white", glyph: "A", description: "Azure Speech Services for high-quality transcription." },
  { id: "gladia", name: "Gladia", kind: "transcriber", tone: "bg-zinc-700 text-white", description: "Accurate speech-to-text API with multilingual support." },
  { id: "speechmatics", name: "Speechmatics", kind: "transcriber", tone: "bg-zinc-800 text-white", description: "Enterprise-grade speech recognition with custom..." },
  { id: "soniox", name: "Soniox", kind: "transcriber", tone: "bg-blue-500 text-white", description: "Real-time speech recognition with 60+ language support." },

  // Tool
  { id: "make", name: "Make", kind: "tool", tone: "bg-violet-600 text-white", description: "Automate workflows with Make.com integration webhooks." },
  { id: "gohighlevel", name: "GoHighLevel", kind: "tool", tone: "bg-zinc-800 text-white", description: "CRM and marketing automation platform integration." },
  { id: "slack", name: "Slack", kind: "tool", tone: "bg-sky-600 text-white", description: "Send messages and notifications to Slack channels." },
  { id: "google-calendar", name: "Google Calendar", kind: "tool", tone: "bg-orange-500 text-white", glyph: "G", description: "Manage calendar events and schedule appointments." },
  { id: "google-sheets", name: "Google Sheets", kind: "tool", tone: "bg-emerald-600 text-white", glyph: "G", description: "Read and write data to Google Sheets spreadsheets." },
  { id: "gohighlevel-mcp", name: "GoHighLevel MCP", kind: "tool", tone: "bg-zinc-800 text-white", glyph: "G", description: "Advanced GoHighLevel integration with MCP protocol." },

  // Phone
  { id: "sip-trunk", name: "SIP Trunk", kind: "phone", tone: "bg-blue-600 text-white", description: "Bring your own SIP trunk or carrier for phone connectivity." },
  { id: "telnyx", name: "Telnyx", kind: "phone", tone: "bg-amber-400 text-black", description: "Global phone numbers with reliable voice infrastructure." },
  { id: "vonage", name: "Vonage", kind: "phone", tone: "bg-blue-500 text-white", description: "International phone numbers and communications API." },

  // Cloud
  { id: "aws-s3", name: "AWS S3", kind: "cloud", tone: "bg-violet-500 text-white", glyph: "A", description: "Scalable cloud storage for recordings and artifacts." },
  { id: "aws-s3-sts", name: "AWS S3 (STS)", kind: "cloud", tone: "bg-amber-400 text-black", glyph: "A", description: "Secure S3 storage using IAM role assumption - no static credentia..." },
  { id: "azure-blob", name: "Azure Blob Storage", kind: "cloud", tone: "bg-red-500 text-white", glyph: "A", description: "Enterprise cloud storage by Microsoft Azure." },
  { id: "gcs", name: "Google Cloud Storage", kind: "cloud", tone: "bg-violet-600 text-white", glyph: "G", description: "Reliable object storage with global edge network." },
  { id: "cloudflare-r2", name: "Cloudflare R2", kind: "cloud", tone: "bg-pink-500 text-white", glyph: "C", description: "Zero-egress cloud storage with global distribution." },
  { id: "supabase", name: "Supabase", kind: "cloud", tone: "bg-amber-400 text-black", glyph: "S", description: "Open-source cloud storage with built-in authentication." },
  { id: "s3-compatible", name: "S3-compatible storage", kind: "cloud", tone: "bg-blue-500 text-white", glyph: "S", description: "Deliver recordings and call data to any S3-compatible bucket." },

  // Observability
  { id: "langfuse", name: "Langfuse", kind: "observability", tone: "bg-pink-500 text-white", description: "LLM observability, tracing, and analytics platform." },

  // Server
  { id: CUSTOM_CREDENTIAL_ID, name: "Server Configuration", kind: "server", tone: "bg-orange-500 text-white", glyph: "S", description: "Configure custom server credentials and authentication." },
];

/** Authentication methods currently supported by the integration editor. */
export const CREDENTIAL_AUTH_TYPES = [
  { id: "oauth2", label: "OAuth 2.0" },
  { id: "hmac", label: "HMAC" },
  { id: "bearer", label: "Bearer Token" },
];

export const MEMBER_ROLES = [
  { id: "admin", label: "Admin" },
  { id: "editor", label: "Editor" },
  { id: "viewer", label: "Viewer" },
];
