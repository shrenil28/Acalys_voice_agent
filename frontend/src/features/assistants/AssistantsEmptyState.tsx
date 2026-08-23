"use client";

import { useEffect, useState } from "react";
import {
  ArrowRight,
  CalendarClock,
  Headphones,
  Plus,
  Route,
  Sparkles,
  Target,
  X,
} from "lucide-react";
import { AssistantsIcon } from "@/components/dashboard/icons";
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
  const [isTemplateModalOpen, setIsTemplateModalOpen] = useState(false);

  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
      <AssistantsIcon width={64} height={64} className="text-zinc-600" />

      <h2 className="mt-5 text-xl font-semibold text-white">Create Your First Assistant</h2>

      <p className="mt-1.5 max-w-[280px] text-sm leading-6 text-zinc-500">
        Configure AI voice agents to handle calls, scheduling, and support.
      </p>

      <p className="mt-6 max-w-[340px] text-[15px] leading-6 text-zinc-300">
        Assistants execute your conversation scripts, utilize tools, and handle inbound and outbound calls autonomously.
      </p>

      <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
        <button
          type="button"
          onClick={onCreateScratch}
          className="flex min-w-[180px] cursor-pointer items-center justify-center gap-2 rounded-md bg-teal-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-teal-500"
        >
          <Plus className="h-4 w-4" />
          Create Assistant
        </button>

        <button
          type="button"
          onClick={() => setIsTemplateModalOpen(true)}
          className="flex min-w-[180px] cursor-pointer items-center justify-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/60 px-4 py-2.5 text-sm font-medium text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white"
        >
          <Sparkles className="h-4 w-4 text-zinc-400" />
          Build from Template
        </button>
      </div>

      {isTemplateModalOpen ? (
        <TemplateSelectionModal
          onClose={() => setIsTemplateModalOpen(false)}
          onSelectTemplate={(templateId) => {
            onCreateTemplate(templateId);
            setIsTemplateModalOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}

function TemplateSelectionModal({
  onClose,
  onSelectTemplate,
}: {
  onClose: () => void;
  onSelectTemplate: (templateId: AssistantTemplateId) => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Select Template"
        onClick={(e) => e.stopPropagation()}
        className="animate-in fade-in zoom-in-95 relative w-full max-w-[640px] rounded-xl border border-zinc-800 bg-neutral-900 p-6 shadow-2xl duration-150"
      >
        <div className="flex items-start justify-between border-b border-zinc-800/80 pb-4">
          <div className="flex items-center gap-3">
            <AssistantsIcon width={28} height={28} className="text-zinc-300" />
            <div className="text-left">
              <h2 className="text-base font-bold text-white">Build from Template</h2>
              <p className="text-xs text-zinc-400">
                Choose a pre-configured template to kickstart your voice assistant.
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-white/5 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 text-left">
          {ASSISTANT_TEMPLATES.map((template) => {
            const Icon = TEMPLATE_ICONS[template.id];
            return (
              <button
                key={template.id}
                type="button"
                onClick={() => onSelectTemplate(template.id)}
                className="group flex min-h-[132px] cursor-pointer flex-col rounded-xl border border-zinc-800 bg-zinc-950/60 p-4 text-left transition-all hover:border-zinc-700 hover:bg-zinc-800/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-600"
              >
                <div className="flex items-start gap-3">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-neutral-900 text-zinc-400 transition-colors group-hover:text-zinc-200">
                    <Icon className="h-4 w-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="truncate text-sm font-semibold text-white">{template.name}</h3>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-zinc-600 transition-transform group-hover:translate-x-0.5 group-hover:text-zinc-300" />
                    </div>
                    <p className="mt-1.5 text-xs leading-5 text-zinc-400">{template.description}</p>
                  </div>
                </div>
                <p className="mt-auto pt-3 font-mono text-[10px] text-zinc-500">{template.providers}</p>
              </button>
            );
          })}
        </div>

        <div className="mt-6 flex justify-end border-t border-zinc-800/80 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
