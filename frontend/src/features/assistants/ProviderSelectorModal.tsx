"use client";

import { AcalysAssistant, ConfigCardSection } from "@/types/acalys-assistant";
import { X, Check } from "lucide-react";

type ProviderSelectorModalProps = {
  section: ConfigCardSection | null;
  assistant: AcalysAssistant;
  onClose: () => void;
  onUpdateTranscriber: (updates: Partial<AcalysAssistant["transcriber"]>) => void;
  onUpdateModel: (updates: Partial<AcalysAssistant["model"]>) => void;
  onUpdateVoice: (updates: Partial<AcalysAssistant["voice"]>) => void;
};

const TRANSCRIBER_MODELS: Record<string, string[]> = {
  deepgram: ["Nova 3", "Nova 2", "General", "Enhanced"],
  "assembly-ai": ["Best", "Nano", "Conformformer-1"],
  whisper: ["whisper-1", "whisper-large-v3"],
  gladia: ["solaria-1"],
  speechmatics: ["default"],
};

const MODEL_PROVIDERS: { provider: AcalysAssistant["model"]["provider"]; label: string; models: string[] }[] = [
  { provider: "openai", label: "OpenAI", models: ["gpt-4o", "gpt-4.1", "gpt-4-turbo", "gpt-3.5-turbo"] },
  { provider: "anthropic", label: "Anthropic", models: ["claude-3-5-sonnet", "claude-3-haiku", "claude-3-opus"] },
  { provider: "groq", label: "Groq", models: ["llama-3.3-70b", "mixtral-8x7b"] },
  { provider: "together", label: "Together AI", models: ["meta-llama-3-70b-instruct"] },
];

const VOICE_PROVIDERS: { provider: AcalysAssistant["voice"]["provider"]; label: string; voices: { id: string; name: string }[] }[] = [
  {
    provider: "acalys",
    label: "Acalys Voice",
    voices: [
      { id: "elliot-acalys-001", name: "Elliot (Warm Male)" },
      { id: "savannah-acalys-002", name: "Savannah (Professional Female)" },
      { id: "robert-acalys-003", name: "Robert (Friendly Male)" },
    ],
  },
  {
    provider: "elevenlabs",
    label: "ElevenLabs",
    voices: [
      { id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel (Calm Female)" },
      { id: "AZnzlk1XvdvUeBnXmlld", name: "Domi (Upbeat Female)" },
      { id: "EXAVITQu4vr4xnSDxMaL", name: "Bella (Soft Female)" },
      { id: "ErXwobaYiN019PkySvjV", name: "Antoni (Empathetic Male)" },
    ],
  },
  {
    provider: "cartesia",
    label: "Cartesia",
    voices: [
      { id: "sonic-english-female", name: "Sonic Female" },
      { id: "sonic-english-male", name: "Sonic Male" },
    ],
  },
  {
    provider: "playht",
    label: "PlayHT",
    voices: [
      { id: "s3://playht-voices/jennifer", name: "Jennifer" },
      { id: "s3://playht-voices/william", name: "William" },
    ],
  },
];

export function ProviderSelectorModal({
  section,
  assistant,
  onClose,
  onUpdateTranscriber,
  onUpdateModel,
  onUpdateVoice,
}: ProviderSelectorModalProps) {
  if (!section) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div className="bg-zinc-900 border border-zinc-800 rounded-xl w-full max-w-lg shadow-2xl overflow-hidden text-zinc-100 animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-800 bg-zinc-900/80">
          <div>
            <h3 className="font-semibold text-base text-white capitalize">
              Configure {section} Settings
            </h3>
            <p className="text-xs text-zinc-400">
              Customize provider, model parameters, and voice properties
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-md text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content */}
        <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
          {section === "transcriber" && (
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Transcriber Provider
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {(["deepgram", "assembly-ai", "whisper", "gladia"] as const).map((prov) => (
                    <button
                      key={prov}
                      type="button"
                      onClick={() =>
                        onUpdateTranscriber({
                          provider: prov,
                          model: TRANSCRIBER_MODELS[prov]?.[0] || "default",
                        })
                      }
                      className={`flex items-center justify-between px-3 py-2 text-xs font-medium rounded-lg border transition-all ${
                        assistant.transcriber.provider === prov
                          ? "bg-teal-500/10 border-teal-500/50 text-teal-400"
                          : "bg-zinc-800/40 border-zinc-800 text-zinc-300 hover:bg-zinc-800"
                      }`}
                    >
                      <span className="capitalize">{prov.replace("-", " ")}</span>
                      {assistant.transcriber.provider === prov && <Check className="w-3.5 h-3.5 text-teal-400" />}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Transcription Model
                </label>
                <select
                  value={assistant.transcriber.model}
                  onChange={(e) => onUpdateTranscriber({ model: e.target.value })}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-teal-500"
                >
                  {(TRANSCRIBER_MODELS[assistant.transcriber.provider] || ["default"]).map((modelName) => (
                    <option key={modelName} value={modelName}>
                      {modelName}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Language Code
                </label>
                <input
                  type="text"
                  value={assistant.transcriber.language}
                  onChange={(e) => onUpdateTranscriber({ language: e.target.value })}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-teal-500"
                  placeholder="en-US"
                />
              </div>
            </div>
          )}

          {section === "model" && (
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Model Provider
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {MODEL_PROVIDERS.map((item) => (
                    <button
                      key={item.provider}
                      type="button"
                      onClick={() =>
                        onUpdateModel({
                          provider: item.provider,
                          model: item.models[0],
                        })
                      }
                      className={`flex items-center justify-between px-3 py-2 text-xs font-medium rounded-lg border transition-all ${
                        assistant.model.provider === item.provider
                          ? "bg-teal-500/10 border-teal-500/50 text-teal-400"
                          : "bg-zinc-800/40 border-zinc-800 text-zinc-300 hover:bg-zinc-800"
                      }`}
                    >
                      <span>{item.label}</span>
                      {assistant.model.provider === item.provider && <Check className="w-3.5 h-3.5 text-teal-400" />}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Model Architecture
                </label>
                <select
                  value={assistant.model.model}
                  onChange={(e) => onUpdateModel({ model: e.target.value })}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-teal-500"
                >
                  {(
                    MODEL_PROVIDERS.find((p) => p.provider === assistant.model.provider)?.models || [
                      assistant.model.model,
                    ]
                  ).map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <div className="flex justify-between items-center mb-1.5">
                  <label className="text-xs font-medium text-zinc-400">
                    Temperature ({assistant.model.temperature})
                  </label>
                </div>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={assistant.model.temperature}
                  onChange={(e) => onUpdateModel({ temperature: parseFloat(e.target.value) })}
                  className="w-full accent-teal-500 cursor-pointer"
                />
              </div>
            </div>
          )}

          {section === "voice" && (
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Voice Provider
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {VOICE_PROVIDERS.map((vp) => (
                    <button
                      key={vp.provider}
                      type="button"
                      onClick={() => {
                        const firstVoice = vp.voices[0];
                        onUpdateVoice({
                          provider: vp.provider,
                          voiceId: firstVoice.id,
                          name: firstVoice.name,
                        });
                      }}
                      className={`flex items-center justify-between px-3 py-2 text-xs font-medium rounded-lg border transition-all ${
                        assistant.voice.provider === vp.provider
                          ? "bg-teal-500/10 border-teal-500/50 text-teal-400"
                          : "bg-zinc-800/40 border-zinc-800 text-zinc-300 hover:bg-zinc-800"
                      }`}
                    >
                      <span>{vp.label}</span>
                      {assistant.voice.provider === vp.provider && <Check className="w-3.5 h-3.5 text-teal-400" />}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                  Select Voice
                </label>
                <select
                  value={assistant.voice.voiceId}
                  onChange={(e) => {
                    const currentProv = VOICE_PROVIDERS.find((p) => p.provider === assistant.voice.provider);
                    const selectedVoice = currentProv?.voices.find((v) => v.id === e.target.value);
                    onUpdateVoice({
                      voiceId: e.target.value,
                      name: selectedVoice ? selectedVoice.name.split(" ")[0] : "Custom Voice",
                    });
                  }}
                  className="w-full bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-teal-500"
                >
                  {(
                    VOICE_PROVIDERS.find((p) => p.provider === assistant.voice.provider)?.voices || [
                      { id: assistant.voice.voiceId, name: assistant.voice.name },
                    ]
                  ).map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                    </option>
                  ))}
                </select>
              </div>

              {assistant.voice.stability !== undefined && (
                <div>
                  <div className="flex justify-between items-center mb-1.5">
                    <label className="text-xs font-medium text-zinc-400">
                      Voice Speed ({assistant.voice.speed ?? 1.0}x)
                    </label>
                  </div>
                  <input
                    type="range"
                    min="0.5"
                    max="1.5"
                    step="0.05"
                    value={assistant.voice.speed ?? 1.0}
                    onChange={(e) => onUpdateVoice({ speed: parseFloat(e.target.value) })}
                    className="w-full accent-teal-500 cursor-pointer"
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end px-5 py-3 border-t border-zinc-800 bg-zinc-950">
          <button
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium bg-teal-500 hover:bg-teal-400 text-black rounded-lg transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
