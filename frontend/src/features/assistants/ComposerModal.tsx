"use client";

import { useState } from "react";
import { Sparkles, X, Wand2, RefreshCw } from "lucide-react";

type ComposerModalProps = {
  isOpen: boolean;
  onClose: () => void;
  currentPrompt: string;
  onApplyPrompt: (newPrompt: string) => void;
};

export function ComposerModal({
  isOpen,
  onClose,
  currentPrompt,
  onApplyPrompt,
}: ComposerModalProps) {
  const [instruction, setInstruction] = useState("");
  const [isGenerating, setIsGenerating] = useState(false);
  const [generatedPrompt, setGeneratedPrompt] = useState(currentPrompt);

  if (!isOpen) return null;

  const handleGenerate = () => {
    if (!instruction.trim()) return;
    setIsGenerating(true);
    setTimeout(() => {
      const enhancedPrompt = `${currentPrompt.trim()}\n\n## Custom Behavioral Rule\n- ${instruction.trim()}`;
      setGeneratedPrompt(enhancedPrompt);
      setIsGenerating(false);
    }, 800);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
      <div className="bg-zinc-900 border border-zinc-800 rounded-xl w-full max-w-2xl shadow-2xl overflow-hidden text-zinc-100 flex flex-col max-h-[85vh] animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-800 bg-zinc-900/90">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-full bg-teal-500/10 border border-teal-500/30 flex items-center justify-center text-teal-400">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h3 className="font-semibold text-base text-white">
                Composer AI Prompt Tuner
              </h3>
              <p className="text-xs text-zinc-400">
                Use natural language instructions to auto-tune system prompt
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-md text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 flex-1 overflow-y-auto">
          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1.5">
              Instruction / Desired Persona
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
                placeholder="e.g., Make the assistant speak more concisely and handle edge cases gracefully"
                className="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-sm text-white placeholder-zinc-500 focus:outline-none focus:border-teal-500"
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleGenerate();
                }}
              />
              <button
                type="button"
                onClick={handleGenerate}
                disabled={isGenerating || !instruction.trim()}
                className="px-4 py-2 bg-teal-500 text-black font-medium text-xs rounded-lg hover:bg-teal-400 disabled:opacity-50 flex items-center gap-1.5 transition-colors shrink-0"
              >
                {isGenerating ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Wand2 className="w-3.5 h-3.5" />
                )}
                Tune Prompt
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-400 mb-1.5">
              Prompt Preview
            </label>
            <textarea
              value={generatedPrompt}
              onChange={(e) => setGeneratedPrompt(e.target.value)}
              rows={12}
              className="w-full bg-zinc-950 border border-zinc-800 rounded-lg p-3 text-xs font-mono leading-relaxed text-zinc-200 focus:outline-none focus:border-teal-500 resize-none"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-5 py-3 border-t border-zinc-800 bg-zinc-950">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-medium text-zinc-400 hover:text-white transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => {
              onApplyPrompt(generatedPrompt);
              onClose();
            }}
            className="px-4 py-2 text-xs font-medium bg-teal-500 hover:bg-teal-400 text-black rounded-lg transition-colors"
          >
            Apply to Assistant
          </button>
        </div>
      </div>
    </div>
  );
}
