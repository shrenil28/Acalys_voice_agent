"use client";

import { useState } from "react";
import { ChevronDown, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Dropdown } from "../assistants/panel-primitives";
import { Checkbox, Field, TextArea, TextInput } from "./tool-form";
import {
  SIP_VERBS,
  TRANSFER_MODES,
  UNAVAILABLE_SIP_VERB,
  type ToolDestination,
  type TransferPlan,
} from "@/types/acalys-tool";

/** One destination — Phone Number or SIP — with its transfer plan. */
export function DestinationEditor({
  destination,
  onChange,
  onDelete,
}: {
  destination: ToolDestination;
  onChange: (updates: Partial<ToolDestination>) => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(true);
  const title = destination.kind === "phone" ? "Phone Number" : "SIP";

  return (
    <div className="rounded-lg border border-zinc-800 bg-neutral-900">
      <div className="flex items-center justify-between px-4 py-3">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex cursor-pointer items-center gap-2 text-sm font-medium text-white"
        >
          <ChevronDown
            className={cn("h-4 w-4 text-white/50 transition-transform", !open && "-rotate-90")}
          />
          {title}
        </button>
        <button
          type="button"
          aria-label={`Delete ${title} destination`}
          onClick={onDelete}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-white/50 transition-colors hover:bg-white/5 hover:text-red-400"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>

      {open ? (
        <div className="space-y-4 px-4 pb-4">
          {destination.kind === "phone" ? (
            <>
              <Field
                label="Phone Number"
                action={
                  <Checkbox
                    checked={destination.enforceE164}
                    onChange={(v) => onChange({ enforceE164: v })}
                    label="Enforce E164 format"
                  />
                }
              >
                <TextInput
                  value={destination.phoneNumber}
                  onChange={(v) => onChange({ phoneNumber: v })}
                  placeholder="Enter phone number (e.g. +14155551234)"
                  ariaLabel="Phone number"
                />
              </Field>

              <Field label="Extension (Optional)">
                <TextInput
                  value={destination.extension}
                  onChange={(v) => onChange({ extension: v })}
                  placeholder="Enter extension (e.g. 1234)"
                  ariaLabel="Extension"
                />
              </Field>

              <Field label="Caller ID (Optional)">
                <TextInput
                  value={destination.callerId}
                  onChange={(v) => onChange({ callerId: v })}
                  placeholder="Enter caller ID (e.g. +14155551234)"
                  ariaLabel="Caller ID"
                />
              </Field>
            </>
          ) : (
            <Field label="SIP URI">
              <TextInput
                value={destination.sipUri}
                onChange={(v) => onChange({ sipUri: v })}
                placeholder="Enter SIP URI (e.g. sip:user@example.com)"
                ariaLabel="SIP URI"
              />
            </Field>
          )}

          <Field label="Message to Customer">
            <TextArea
              value={destination.messageToCustomer}
              onChange={(v) => onChange({ messageToCustomer: v })}
              placeholder="Enter message to be spoken to the customer before transfer"
              ariaLabel="Message to customer"
            />
          </Field>

          <Field label="Description">
            <TextArea
              value={destination.description}
              onChange={(v) => onChange({ description: v })}
              placeholder="Enter details to help AI decide when to use this destination"
              ariaLabel="Destination description"
            />
          </Field>

          <TransferPlanEditor
            plan={destination.transferPlan}
            onChange={(updates) =>
              onChange({ transferPlan: { ...destination.transferPlan, ...updates } })
            }
          />
          {destinationWarning(destination) ? (
            <p role="alert" className="text-xs text-amber-400">{destinationWarning(destination)}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function TransferPlanEditor({
  plan,
  onChange,
}: {
  plan: TransferPlan;
  onChange: (updates: Partial<TransferPlan>) => void;
}) {
  const [open, setOpen] = useState(true);
  const mode = TRANSFER_MODES.find((m) => m.value === plan.mode) ?? TRANSFER_MODES[0];
  const warm = plan.mode !== "blind-transfer";
  const verbs = plan.sipVerb === "bye" ? [...SIP_VERBS, UNAVAILABLE_SIP_VERB] : SIP_VERBS;

  // A warm transfer briefs the destination while the caller holds, which only a bridged leg
  // allows; choosing one moves a REFER plan to DIAL rather than saving something refused later.
  const setMode = (value: TransferPlan["mode"]) =>
    onChange(value !== "blind-transfer" && plan.sipVerb !== "dial" ? { mode: value, sipVerb: "dial" } : { mode: value });

  return (
    <div className="rounded-lg border border-zinc-800">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-start justify-between gap-4 px-4 py-3 text-left"
      >
        <div>
          <h3 className="text-sm font-semibold text-white">Transfer Plan</h3>
          <p className="mt-1 text-xs text-white/40">Configure how the call transfer will be handled</p>
        </div>
        <ChevronDown
          className={cn(
            "mt-0.5 h-4 w-4 shrink-0 text-white/50 transition-transform",
            open && "rotate-180",
          )}
        />
      </button>

      {open ? (
        <div className="space-y-4 px-4 pb-4">
          <Field label="Transfer Mode" hint={mode.hint}>
            <Dropdown
              value={plan.mode}
              options={TRANSFER_MODES.map((m) => ({ value: m.value, label: m.label }))}
              onChange={(v) => setMode(v as TransferPlan["mode"])}
              ariaLabel="Transfer mode"
            />
          </Field>

          {warm ? (
            <Field
              label="Message to Destination"
              hint={plan.mode === "warm-transfer-with-summary"
                ? "Said to the destination if a summary of the call cannot be made. Supports variables like {{customer.name}}."
                : "What the assistant tells the destination before handing the caller over. Supports variables like {{customer.name}}."}
            >
              <TextArea
                value={plan.message ?? ""}
                onChange={(v) => onChange({ message: v })}
                placeholder="Hi, I have a caller on the line for you. I'm connecting you now."
                ariaLabel="Message to destination"
                rows={2}
              />
            </Field>
          ) : null}

          <Field
            label="SIP Verb"
            hint="REFER hands the caller to the destination through the carrier. DIAL calls the destination and connects both calls, and is required for warm transfers and extensions."
          >
            <Dropdown
              value={plan.sipVerb}
              options={verbs.map((v) => ({ value: v.value, label: v.label }))}
              onChange={(v) => onChange({ sipVerb: v as TransferPlan["sipVerb"] })}
              ariaLabel="SIP verb"
            />
          </Field>
          {plan.sipVerb === "bye" ? (
            <p role="alert" className="text-xs text-amber-400">
              BYE is not available, so calls using this tool are refused before they start. Choose REFER or DIAL.
            </p>
          ) : warm && plan.sipVerb !== "dial" ? (
            <p role="alert" className="text-xs text-amber-400">
              Warm transfers need DIAL, so calls using this tool are refused before they start.
            </p>
          ) : null}

          <div className="space-y-3 rounded-lg border border-zinc-800 p-4">
            <div>
              <h4 className="text-sm font-semibold text-white">Fallback Plan</h4>
              <p className="mt-1 text-xs leading-5 text-white/40">
                If the transfer fails (busy, no answer, or an error), the assistant speaks this
                message to the caller, then either ends the call or keeps helping them.
              </p>
            </div>

            <Field label="Fallback Message">
              <TextArea
                value={plan.fallbackMessage}
                onChange={(v) => onChange({ fallbackMessage: v })}
                placeholder="Enter fallback message"
                ariaLabel="Fallback message"
                rows={2}
              />
            </Field>

            <Checkbox
              checked={plan.endCallIfTransferFails}
              onChange={(v) => onChange({ endCallIfTransferFails: v })}
              label="End call if transfer fails"
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Combinations the runtime refuses before a call starts, said here rather than discovered then. */
export function destinationWarning(destination: ToolDestination): string | null {
  const verb = destination.transferPlan.sipVerb;
  if (destination.kind === "sip" && verb === "dial") {
    return "A SIP destination can only be transferred with REFER; calls using this tool are refused before they start.";
  }
  if (destination.kind === "phone" && destination.extension.trim() !== "" && verb !== "dial") {
    return "An extension is pressed after the destination answers, which needs DIAL; calls using this tool are refused before they start.";
  }
  return null;
}
