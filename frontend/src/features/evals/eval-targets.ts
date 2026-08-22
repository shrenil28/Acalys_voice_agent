/**
 * What the evaluation editor needs to know about the agents it can test: the
 * model each one runs and the system prompt to show read-only above the turns.
 *
 * Riley's values come from the real assistant config so the editor and the
 * Assistants page agree; the rest of the roster carries the same fields.
 */

import { INITIAL_ASSISTANTS } from "@/features/assistants/use-assistants";
import { METRICS_ASSISTANTS } from "../metrics/metrics-data";
import { LOG_SQUADS } from "../logs/logs-data";

export type EvalTargetOption = {
  id: string;
  name: string;
  /** Model id shown in parentheses beside the name. */
  model: string;
  /** Provider initial shown in the leading badge. */
  provider: string;
  systemPrompt: string;
};

/** Per-assistant model and prompt for the roster members without a full config. */
const ASSISTANT_DETAIL: Record<string, { model: string; provider: string; systemPrompt: string }> = {
  "5f2c1a44-9d70-4f1e-9a23-7c19b0d3e551": {
    model: "gpt-4o",
    provider: "OpenAI",
    systemPrompt:
      "You are an outbound sales representative.\n\nGoals:\n- Confirm you are speaking to the right person.\n- Qualify the lead against budget, authority, need and timing.\n- Book a follow-up with an account executive when the lead qualifies.\n\nNever promise pricing you have not been given.",
  },
  "9a71c0d2-3b48-4e6a-8f10-2d6e5c9b7a33": {
    model: "claude-opus-4-6",
    provider: "Anthropic",
    systemPrompt:
      "You are a multilingual inbound appointment scheduling receptionist for a business.\n\nLanguage behavior:\n- Detect the caller's language and respond in that language.\n- If the caller switches languages, switch with them.\n\nPrimary task:\n- Find an open slot, confirm the date and time back to the caller, and read out the confirmation number.",
  },
  "c4e08b19-6a2f-4d55-b7c8-1e93f0a2d764": {
    model: "gpt-4.1",
    provider: "OpenAI",
    systemPrompt:
      "You are a billing triage agent.\n\nDo:\n- Verify the account holder before discussing any charge.\n- Explain the charge in plain language.\n- Offer a payment plan when the balance is over $200.\n\nDon't:\n- Never issue a refund yourself; hand off to a human for that.",
  },
  "e83d5f77-0c91-4b2a-96de-58a7c14b0e29": {
    model: "gemini-2.5-flash",
    provider: "Google",
    systemPrompt:
      "You are the after-hours answering service.\n\nTake a message: caller name, callback number, and the reason for the call. Tell the caller when the team will be back. Escalate to the on-call number only when the caller says it is an emergency.",
  },
};

export function assistantTargets(): EvalTargetOption[] {
  return METRICS_ASSISTANTS.map((assistant) => {
    const real = INITIAL_ASSISTANTS.find((a) => a.id === assistant.id);
    const fallback = ASSISTANT_DETAIL[assistant.id];

    return {
      id: assistant.id,
      name: assistant.name,
      model: real?.model.model ?? fallback?.model ?? "gpt-4o",
      provider: real?.model.provider ?? fallback?.provider ?? "OpenAI",
      systemPrompt: real?.model.systemPrompt ?? fallback?.systemPrompt ?? "",
    };
  });
}

export function squadTargets(): EvalTargetOption[] {
  const assistants = assistantTargets();
  return LOG_SQUADS.map((squad, index) => {
    // A squad's first member sets the prompt the editor previews.
    const lead = assistants[index % assistants.length];
    return {
      id: squad.id,
      name: squad.name,
      model: lead.model,
      provider: lead.provider,
      systemPrompt: `Squad "${squad.name}" — first member ${lead.name}.\n\n${lead.systemPrompt}`,
    };
  });
}
