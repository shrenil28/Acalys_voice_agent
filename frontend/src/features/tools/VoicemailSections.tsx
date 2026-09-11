"use client";

import { cn } from "@/lib/utils";
import { Toggle } from "../assistants/panel-primitives";
import { ToolCard } from "./ToolCard";
import { TextArea } from "./tool-form";
import { VOICEMAIL_MODES, type AcalysTool, type VoicemailMode } from "@/types/acalys-tool";

/** The Voicemail Script and Other Settings cards, unique to the voicemail tool. */
export function VoicemailSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const set = (updates: Partial<AcalysTool["voicemail"]>) =>
    onChange({ voicemail: { ...tool.voicemail, ...updates } });

  return (
    <>
      <ToolCard
        title="Voicemail Script"
        description="When the LLM determines it has reached voicemail, it will call this tool and speak the script below before the call worker ends the call."
      >
        <div className="space-y-4">
          <div>
            <p className="mb-2 text-sm font-medium text-white">What should the caller hear?</p>
            <div className="space-y-3" role="radiogroup" aria-label="What should the caller hear?">
              {VOICEMAIL_MODES.map((mode) => (
                <ModeCard
                  key={mode.value}
                  mode={mode}
                  checked={tool.voicemail.mode === mode.value}
                  onSelect={() => set({ mode: mode.value })}
                />
              ))}
            </div>
          </div>

          {/* Only the custom script mode has a script to write. */}
          {tool.voicemail.mode === "custom" ? (
            <div>
              <p className="mb-1.5 text-sm font-medium text-white">Script content</p>
              <TextArea
                value={tool.voicemail.script}
                onChange={(v) => set({ script: v })}
                placeholder="Enter the voicemail script"
                ariaLabel="Script content"
                rows={4}
              />
            </div>
          ) : null}
        </div>
      </ToolCard>

      <ToolCard title="Other Settings" description="">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-white">Enable beep detection</p>
            <p className="mt-1 text-xs text-white/40">
              Enables Twilio/Jambonz hardware-level beep detection.
            </p>
            {tool.voicemail.beepDetection ? (
              <p role="alert" className="mt-2 text-xs text-amber-400">
                Beep detection needs a carrier signal this deployment doesn&apos;t receive, so calls
                using this tool are refused before they start. Turn it off to use this tool.
              </p>
            ) : null}
          </div>
          {/* Only offered as a way OFF: a switch that can be turned on but never honoured
              would be a control that looks like it works and does nothing. */}
          {tool.voicemail.beepDetection ? (
            <Toggle
              on
              onChange={() => set({ beepDetection: false })}
              label="Enable beep detection"
            />
          ) : (
            <span className="shrink-0 text-xs text-white/40">Not available yet</span>
          )}
        </div>
      </ToolCard>
    </>
  );
}

function ModeCard({
  mode,
  checked,
  onSelect,
}: {
  mode: { value: VoicemailMode; label: string; hint: string; unavailable?: string };
  checked: boolean;
  onSelect: () => void;
}) {
  // An unavailable mode can't be newly chosen, but a Tool already saved with it stays visibly
  // selected -- quietly switching somebody's saved setting would be worse than explaining it.
  const locked = mode.unavailable !== undefined && !checked;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      aria-disabled={locked || undefined}
      disabled={locked}
      onClick={onSelect}
      className={cn(
        "flex w-full items-start gap-3 rounded-lg border px-4 py-3 text-left transition-colors",
        locked ? "cursor-not-allowed opacity-50" : "cursor-pointer",
        checked ? "border-zinc-700 bg-zinc-800/60" : "border-zinc-800",
        !checked && !locked && "hover:bg-zinc-800/30",
      )}
    >
      <span
        className={cn(
          "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors",
          checked ? "border-teal-500" : "border-zinc-600",
        )}
      >
        {checked ? <span className="h-2 w-2 rounded-full bg-teal-500" /> : null}
      </span>
      <span>
        <span className="block text-sm font-medium text-white">{mode.label}</span>
        <span className="mt-0.5 block text-xs text-white/40">{mode.hint}</span>
        {mode.unavailable ? (
          <span className={cn("mt-1 block text-xs", checked ? "text-amber-400" : "text-white/40")}>
            {mode.unavailable}
          </span>
        ) : null}
      </span>
    </button>
  );
}
