"use client";

import { ToolCard } from "./ToolCard";
import { Checkbox, TextArea, TextInput } from "./tool-form";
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
  // Only a number with SMS on that its provider can send from. Empty means the call's own number.
  const senders = numbers.filter((number) => number.smsEnabled && number.smsCapability?.outbound === true);
  const options = [
    { id: "", label: "The number on the call" },
    ...senders.map((number) => ({ id: number.number, label: number.label ? `${number.label} · ${number.number}` : number.number })),
  ];
  const to = tool.sms.toNumber.trim();
  // Mirrors the server: a fixed E.164 number or a template; anything else refuses the Tool when a call starts.
  const toProblem = to !== "" && !/^\+[1-9][0-9]{6,14}$/.test(to) && !to.includes("{{")
    ? "Enter a number in E.164 form (such as +14155551234) or a template such as {{customer.number}}; calls using this tool are refused until then."
    : null;
  const unknownSender = tool.sms.fromNumber !== "" && hydrated && !senders.some((number) => number.number === tool.sms.fromNumber);

  return (
    <ToolCard title="SMS Settings" description="Configure SMS tool settings">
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
          <p className="text-sm font-medium text-white">To Phone Number (Preset)</p>
          <p className="mb-2 mt-1 text-xs text-white/40">
            Optional preset recipient: a number in E.164 form, or a LiquidJS template (e.g. {"{{customer.number}}"}); when
            set, this overrides any model-provided value. Leave it empty to let the assistant choose the number, or text
            the person on the call when it names none.
          </p>
          <TextInput
            value={tool.sms.toNumber}
            onChange={(v) => set({ toNumber: v })}
            placeholder={"+15551234567 or {{customer.number}}"}
            ariaLabel="To phone number"
          />
          {toProblem ? <p role="alert" className="mt-2 text-xs text-amber-400">{toProblem}</p> : null}
          <p className="mt-2 text-xs leading-5 text-white/40">
            Every text still respects your organization&apos;s SMS policy: allowed countries, the daily limit, at most 3
            texts per call, never an emergency number, and never anyone who has replied STOP.
          </p>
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
