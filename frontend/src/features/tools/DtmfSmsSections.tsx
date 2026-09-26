"use client";

import { ToolCard } from "./ToolCard";
import { Checkbox, TextArea, TextInput } from "./tool-form";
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

  return (
    <ToolCard title="SMS Settings" description="Configure SMS tool settings">
      <div className="space-y-5">
        <div>
          <p className="text-sm font-medium text-white">From Phone Number</p>
          <p className="mt-1 text-xs text-white/40">
            Select one of your configured Twilio phone numbers.
          </p>
          {/* No numbers exist until the Phone Numbers page can add them. */}
          <p className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-center text-sm text-amber-200/90">
            No configured Twilio numbers found. Add one in Phone Numbers.
          </p>
        </div>

        <div>
          <p className="text-sm font-medium text-white">To Phone Number (Preset)</p>
          <p className="mb-2 mt-1 text-xs text-white/40">
            Optional preset recipient. Supports LiquidJS templates (e.g. {"{{customer.number}}"});
            when set, this overrides any model-provided value.
          </p>
          <TextInput
            value={tool.sms.toNumber}
            onChange={(v) => set({ toNumber: v })}
            placeholder={"+15551234567 or {{customer.number}}"}
            ariaLabel="To phone number"
          />
        </div>

        <div>
          <p className="text-sm font-medium text-white">Message Body (Preset)</p>
          <p className="mb-2 mt-1 text-xs text-white/40">
            Optional preset message body. Supports LiquidJS templates (e.g.{" "}
            {"{{appointmentDate}}"}); when set, this overrides any model-provided value.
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
