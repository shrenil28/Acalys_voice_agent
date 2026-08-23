"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { cn } from "@/lib/utils";
import { AcalysAssistant } from "@/types/acalys-assistant";

const ICONS_BASE = "/assets/assistants/icons";

export type ConfigCardSection = "transcriber" | "model" | "voice";

type ConfigMetric = {
  /** Visible label, e.g. "Latency". Also used to build the "<label> info" aria-label. */
  label: string;
  /** Rendered value, e.g. "240ms" or "—" when not yet measured. */
  value: string;
  /** Short explanation shown in the metric's info tooltip. */
  description: string;
};

type ConfigCardData = {
  section: ConfigCardSection;
  /** Uppercase pill label, e.g. "TRANSCRIBER". */
  sectionLabel: string;
  /** Tailwind background color class for the status dot. */
  dotClassName: string;
  title: string;
  /** Small pill next to the title (only VOICE has one in the source, "v1"). */
  badge?: string;
  subtitleIconIndex: number;
  subtitle: string;
  metrics: ConfigMetric[];
};

// Runtime quality metrics are intentionally unavailable until real telemetry is connected.
// Preserve the card layout but never present fixture latency, cost, or quality as measured data.
const CARDS: ConfigCardData[] = [
  {
    section: "transcriber",
    sectionLabel: "TRANSCRIBER",
    dotClassName: "bg-orange-500",
    title: "Nova 3",
    subtitleIconIndex: 51,
    subtitle: "Deepgram · English",
    metrics: [
      { label: "Latency", value: "—", description: "Average time to first transcript." },
      { label: "Cost", value: "—", description: "Estimated cost per minute of audio." },
      { label: "Accuracy", value: "—", description: "Word error rate — lower is better." },
    ],
  },
  {
    section: "model",
    sectionLabel: "MODEL",
    dotClassName: "bg-blue-500",
    title: "GPT-4.1",
    subtitleIconIndex: 52,
    subtitle: "OpenAI",
    metrics: [
      { label: "Latency", value: "—", description: "Average time to first response token." },
      { label: "Cost", value: "—", description: "Estimated cost per minute of conversation." },
      { label: "Intelligence", value: "—", description: "Benchmark score across reasoning tasks." },
    ],
  },
  {
    section: "voice",
    sectionLabel: "VOICE",
    dotClassName: "bg-fuchsia-600",
    title: "Elliot",
    badge: "v1",
    subtitleIconIndex: 53,
    subtitle: "Acalys",
    metrics: [
      { label: "Latency", value: "—", description: "Average time to first audio byte." },
      { label: "Cost", value: "—", description: "Estimated cost per minute of speech." },
      { label: "Humanness", value: "—", description: "Listener-rated naturalness score." },
    ],
  },
];

type AssistantConfigCardsProps = {
  assistant?: AcalysAssistant;
  /** Called when the user clicks a card's edit button. */
  onEdit?: (section: ConfigCardSection) => void;
  /** Called whenever the selected card changes (including deselection). */
  onSelectSection?: (section: ConfigCardSection | null) => void;
};

export function AssistantConfigCards({ assistant, onEdit, onSelectSection }: AssistantConfigCardsProps) {
  const [selectedSection, setSelectedSection] = useState<ConfigCardSection | null>(null);

  const cardsData: ConfigCardData[] = assistant
    ? [
        {
          section: "transcriber",
          sectionLabel: "TRANSCRIBER",
          dotClassName: "bg-orange-500",
          title: assistant.transcriber.model,
          subtitleIconIndex: 51,
          subtitle: `${assistant.transcriber.provider.toUpperCase()} · ${assistant.transcriber.language}`,
          metrics: [
            { label: "Latency", value: "—", description: "Average time to first transcript." },
            { label: "Cost", value: "—", description: "Estimated cost per minute of audio." },
            { label: "Accuracy", value: "—", description: "Word error rate — lower is better." },
          ],
        },
        {
          section: "model",
          sectionLabel: "MODEL",
          dotClassName: "bg-blue-500",
          title: assistant.model.model.toUpperCase(),
          subtitleIconIndex: 52,
          subtitle: assistant.model.provider.toUpperCase(),
          metrics: [
            { label: "Latency", value: "—", description: "Average time to first response token." },
            { label: "Cost", value: "—", description: "Estimated cost per minute of conversation." },
            { label: "Intelligence", value: "—", description: "Benchmark score across reasoning tasks." },
          ],
        },
        {
          section: "voice",
          sectionLabel: "VOICE",
          dotClassName: "bg-fuchsia-600",
          title: assistant.voice.name,
          badge: "v2",
          subtitleIconIndex: 53,
          subtitle: assistant.voice.provider.toUpperCase(),
          metrics: [
            { label: "Latency", value: "—", description: "Average time to first audio byte." },
            { label: "Cost", value: "—", description: "Estimated cost per minute of speech." },
            { label: "Humanness", value: "—", description: "Listener-rated naturalness score." },
          ],
        },
      ]
    : CARDS;

  const handleToggleSelect = (section: ConfigCardSection) => {
    const next = selectedSection === section ? null : section;
    setSelectedSection(next);
    onSelectSection?.(next);
  };

  return (
    <div className="grid grid-cols-[repeat(1,minmax(0px,1fr))] gap-x-3 gap-y-3 pb-2 md:grid-cols-[repeat(3,minmax(0px,1fr))]">
      {cardsData.map((card) => (
        <ConfigCard
          key={card.section}
          card={card}
          selected={selectedSection === card.section}
          onToggleSelect={() => handleToggleSelect(card.section)}
          onEdit={() => onEdit?.(card.section)}
        />
      ))}
    </div>
  );
}

type ConfigCardProps = {
  card: ConfigCardData;
  selected: boolean;
  onToggleSelect: () => void;
  onEdit: () => void;
};

function ConfigCard({ card, selected, onToggleSelect, onEdit }: ConfigCardProps) {
  const [openMetric, setOpenMetric] = useState<string | null>(null);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onToggleSelect();
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={onToggleSelect}
      onKeyDown={handleKeyDown}
      className={cn(
        "bg-zinc-900 box-border flex flex-col min-w-[auto] relative rounded-md hover:bg-teal-500/10",
        selected && "bg-teal-500/10 ring-1 ring-teal-500/40",
      )}
    >
      <div className="items-center box-border gap-x-2 flex justify-between min-w-[auto] relative gap-y-2 pt-3 px-3">
        <span className="items-center box-border gap-x-1.5 flex gap-y-1.5">
          <span className={cn("box-border block shrink-0 h-2 min-w-[auto] w-2 rounded-full", card.dotClassName)} />
          <span className="box-border text-white/40 block text-[11px] font-medium tracking-[0.275px] leading-[11px] min-w-[auto] text-ellipsis text-nowrap overflow-hidden">
            {card.sectionLabel}
          </span>
        </span>
        <button
          type="button"
          aria-label={`Edit ${card.sectionLabel}`}
          onClick={(event) => {
            event.stopPropagation();
            onEdit();
          }}
          className="items-center bg-zinc-900/90 text-white/50 flex shrink-0 h-6 justify-center min-w-[auto] relative text-center w-6 border border-zinc-800 overflow-hidden p-0 rounded-bl rounded-br rounded-tl rounded-tr hover:text-teal-500 hover:border-teal-500/40"
        >
          <span className="items-center box-border flex blur-0 justify-center absolute inset-0">
            <Image src={`${ICONS_BASE}/icon-50.svg`} alt="" width={12} height={12} className="box-border h-3 w-3" />
          </span>
        </button>
      </div>
      <div className="box-border gap-x-0.5 flex basis-[0%] flex-col grow min-w-[auto] relative gap-y-0.5 pt-1 pb-3 px-3">
        <div className="items-center box-border gap-x-1.5 flex h-5 min-w-[auto] gap-y-1.5">
          <span className="box-border text-white block text-sm font-semibold leading-5 text-ellipsis text-nowrap overflow-hidden">
            <span className="box-border inline-block blur-0 max-w-full text-ellipsis text-nowrap align-bottom overflow-hidden">
              {card.title}
            </span>
          </span>
          {card.badge && (
            <span className="items-center box-border flex shrink-0 min-w-[auto]">
              <div className="items-center bg-zinc-900 box-border gap-x-1 flex shrink-0 text-[10px] font-medium leading-[10px] min-w-[auto] gap-y-1 text-nowrap border px-1 py-0.5 rounded-full border-solid border-transparent hover:bg-zinc-900/80">
                {card.badge}
              </div>
            </span>
          )}
        </div>
        <p className="items-center box-border text-white/50 gap-x-1.5 flex text-xs h-4 leading-4 min-w-[auto] gap-y-1.5 text-ellipsis text-nowrap overflow-hidden">
          <Image
            src={`${ICONS_BASE}/icon-${card.subtitleIconIndex}.svg`}
            alt=""
            width={16}
            height={16}
            className="box-border shrink-0 h-4 text-nowrap w-4"
          />
          <span className="box-border block text-ellipsis text-nowrap overflow-hidden">
            <span className="box-border inline-block blur-0 max-w-full text-ellipsis text-nowrap align-bottom overflow-hidden">
              {card.subtitle}
            </span>
          </span>
        </p>
        <div className="items-start box-border gap-x-2 flex flex-wrap min-w-[auto] gap-y-2.5 pt-2">
          {card.metrics.map((metric) => (
            <ConfigMetricStat
              key={metric.label}
              section={card.section}
              metric={metric}
              open={openMetric === metric.label}
              onToggleOpen={() => setOpenMetric((current) => (current === metric.label ? null : metric.label))}
              onClose={() => setOpenMetric((current) => (current === metric.label ? null : current))}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

type ConfigMetricStatProps = {
  section: ConfigCardSection;
  metric: ConfigMetric;
  open: boolean;
  onToggleOpen: () => void;
  onClose: () => void;
};

function ConfigMetricStat({ section, metric, open, onToggleOpen, onClose }: ConfigMetricStatProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const tooltipId = `${section}-${metric.label.toLowerCase()}-info`;

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose]);

  return (
    <div ref={containerRef} className="box-border gap-x-px flex basis-[0%] flex-col grow min-w-[72px] gap-y-px relative">
      <button
        type="button"
        aria-label={`${metric.label} info`}
        aria-expanded={open}
        aria-describedby={open ? tooltipId : undefined}
        onClick={(event) => {
          event.stopPropagation();
          onToggleOpen();
        }}
        className="bg-transparent text-white/40 block text-xs font-medium tracking-[0.3px] leading-[16.5px] text-center underline decoration-dotted underline-offset-4 text-nowrap w-fit p-0 hover:text-white/70"
      >
        {metric.label}
      </button>
      <div className="box-border text-white block text-sm leading-[17.5px] min-w-[auto]">{metric.value}</div>
      {open && (
        <div
          id={tooltipId}
          role="tooltip"
          className="absolute top-full left-0 z-10 mt-1 w-max max-w-[180px] rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs leading-4 text-white/70 shadow-lg"
        >
          {metric.description}
        </div>
      )}
    </div>
  );
}
