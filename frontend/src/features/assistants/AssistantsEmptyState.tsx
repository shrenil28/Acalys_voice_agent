"use client";

import {
  ArrowRight,
  CalendarClock,
  Headphones,
  Plus,
  Route,
  Sparkles,
  Target,
} from "lucide-react";
import {
  ASSISTANT_TEMPLATES,
  type AssistantTemplateId,
} from "./assistant-templates";

const TEMPLATE_ICONS = {
  "customer-support": Headphones,
  "sales-sdr": Target,
  "appointment-scheduler": CalendarClock,
  "inbound-router": Route,
} satisfies Record<AssistantTemplateId, typeof Headphones>;

export function AssistantsEmptyState({
  onCreateScratch,
  onCreateTemplate,
}: {
  onCreateScratch: () => void;
  onCreateTemplate: (templateId: AssistantTemplateId) => void;
}) {
  return (
    <div className="flex flex-1 items-center justify-center overflow-y-auto px-6 py-10">
      <div className="w-full max-w-[820px] text-center">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/70 text-teal-400 shadow-[0_20px_60px_rgba(0,0,0,0.25)]">
          <Sparkles className="h-7 w-7" />
        </div>

        <h2 className="mt-5 text-xl font-semibold text-white">Create Your First Assistant</h2>
        <p className="mx-auto mt-2 max-w-[520px] text-sm leading-6 text-zinc-500">
          Start from a proven voice-agent template or begin with a clean Assistant and configure every part yourself.
        </p>

        <button
          type="button"
          onClick={onCreateScratch}
          className="mx-auto mt-8 flex w-full max-w-[360px] cursor-pointer items-center justify-center gap-2 rounded-md bg-teal-600 px-4 py-3 text-sm font-semibold text-white transition-colors hover:bg-teal-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-400/70"
        >
          <Plus className="h-4 w-4" />
          Create from Scratch
        </button>

        <div className="mt-9 flex items-center gap-3 text-[11px] font-medium uppercase tracking-[0.16em] text-zinc-600">
          <div className="h-px flex-1 bg-zinc-800" />
          Start with a Template
          <div className="h-px flex-1 bg-zinc-800" />
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 text-left sm:grid-cols-2">
          {ASSISTANT_TEMPLATES.map((template) => {
            const Icon = TEMPLATE_ICONS[template.id];
            return (
              <button
                key={template.id}
                type="button"
                onClick={() => onCreateTemplate(template.id)}
                className="group flex min-h-[132px] cursor-pointer flex-col rounded-xl border border-zinc-800 bg-zinc-900/45 p-4 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-400/50"
              >
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-neutral-950 text-zinc-300 transition-colors group-hover:text-teal-300">
                    <Icon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="truncate text-sm font-semibold text-white">{template.name}</h3>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-zinc-600 transition-transform group-hover:translate-x-0.5 group-hover:text-zinc-300" />
                    </div>
                    <p className="mt-1.5 text-xs leading-5 text-zinc-500">{template.description}</p>
                  </div>
                </div>
                <p className="mt-auto pt-3 text-[11px] text-zinc-600">{template.providers}</p>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
