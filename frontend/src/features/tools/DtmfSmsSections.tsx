"use client";

import { ToolCard } from "./ToolCard";
import { Checkbox, TextArea } from "./tool-form";
import { FilterSelect } from "@/components/dashboard/FilterSelect";
import { usePhoneNumbers } from "@/features/phone-numbers/use-phone-numbers";
import type { AcalysTool } from "@/types/acalys-tool";

/**
 * How keypad tones are sent. Acalys presses keys as RTP telephone-events (RFC 4733), which is what
 * phone menus and carriers expect. SIP INFO is not something its media plane can send, so a Tool
 * saved with it is refused when a Call starts; the switch is offered only as the way off.
 */
export function DtmfSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  return (
    <section className="rounded-xl border border-zinc-800 bg-neutral-900 px-5 py-4">
      <p className="text-sm font-medium text-white">Keypad tones</p>
      <p className="mt-1.5 text-xs leading-5 text-white/40">
        The assistant presses keys (0-9, *, #, A-D, and w for a half-second pause) on phone calls, paced like a
        person pressing them, as RTP telephone-events (RFC 4733). The call log records how many keys were pressed,
        never which.
      </p>
      {tool.dtmf.sendViaSipInfo ? (
        <div className="mt-3 space-y-2">
          <Checkbox
            checked
            onChange={(v) => onChange({ dtmf: { ...tool.dtmf, sendViaSipInfo: v } })}
            label="Send DTMF via SIP INFO"
          />
          <p role="alert" className="text-xs text-amber-400">
            SIP INFO is not available, so calls using this tool are refused before they start. Turn it off to
            send tones as RTP events.
          </p>
        </div>
      ) : null}
    </section>
  );
}

export function SmsSections({
  tool,
  onChange,
}: {
  tool: AcalysTool;
  onChange: (updates: Partial<AcalysTool>) => void;
}) {
  const set = (updates: Partial<AcalysTool["sms"]>) =>
    onChange({ sms: { ...tool.sms, ...updates } });
  const { numbers, hydrated } = usePhoneNumbers();
  // Only a Twilio number with SMS turned on can send. Empty means the call's own number.
  const senders = numbers.filter((number) => number.provider === "twilio" && number.smsEnabled);
  const options = [
    { id: "", label: "The number on the call" },
    ...senders.map((number) => ({ id: number.number, label: number.label ? `${number.label} · ${number.number}` : number.number })),
  ];
  const unknownSender = tool.sms.fromNumber !== "" && hydrated && !senders.some((number) => number.number === tool.sms.fromNumber);

  return (
    <ToolCard title="SMS Settings" description="Text the person on the call">
      <div className="space-y-5">
        <div>
          <p className="text-sm font-medium text-white">From Phone Number</p>
          <p className="mb-2 mt-1 text-xs text-white/40">
            Which of your numbers the text comes from. Only Twilio numbers with SMS turned on can send.
          </p>
          <FilterSelect
            value={tool.sms.fromNumber}
            options={options}
            placeholder="The number on the call"
            clearable={false}
            triggerClassName="h-10"
            onChange={(v) => set({ fromNumber: v ?? "" })}
          />
          {unknownSender ? (
            <p role="alert" className="mt-2 text-xs text-amber-400">
              {tool.sms.fromNumber} is not one of your numbers with SMS turned on, so texts from this tool will not send.
            </p>
          ) : null}
          {hydrated && senders.length === 0 ? (
            <p className="mt-2 text-xs text-white/40">
              No numbers have SMS turned on yet. Turn it on for a Twilio number in Phone Numbers.
            </p>
          ) : null}
        </div>

        <div>
          <p className="text-sm font-medium text-white">Recipient</p>
          <p className="mt-1 text-xs leading-5 text-white/40">
            Always the person on the call. Acalys never lets a tool or the assistant choose who is texted, and never
            texts someone who has replied STOP.
          </p>
          {tool.sms.toNumber.trim() !== "" ? (
            <div role="alert" className="mt-2 flex items-center justify-between gap-3 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2">
              <span className="text-xs text-amber-200/90">
                This tool names a fixed recipient ({tool.sms.toNumber}), so calls using it are refused. Clear it to text the caller.
              </span>
              <button type="button" onClick={() => set({ toNumber: "" })} className="shrink-0 text-xs text-amber-100 underline">
                Clear
              </button>
            </div>
          ) : null}
        </div>

        <div>
          <p className="text-sm font-medium text-white">Message Body (Preset)</p>
          <p className="mb-2 mt-1 text-xs text-white/40">
            Optional fixed text. Supports LiquidJS templates (e.g.{" "}
            {"{{appointmentDate}}"}); when set, the assistant sends exactly this. Leave it empty to let the assistant
            write the text.
          </p>
          <TextArea
            value={tool.sms.messageBody}
            onChange={(v) => set({ messageBody: v })}
            placeholder={"e.g., Your appointment is confirmed for {{appointmentDate}}."}
            ariaLabel="Message body"
            rows={3}
          />
        </div>
      </div>
    </ToolCard>
  );
}
