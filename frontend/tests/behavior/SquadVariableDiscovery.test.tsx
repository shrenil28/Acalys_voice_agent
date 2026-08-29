import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { VariableTemplateEditor } from "@/features/variables/VariableTemplateEditor";
import { squadVariableSuggestions } from "@/features/variables/variable-catalog";
import {
  newExtractionField,
  newHandoffTool,
  newMemberDestination,
  type AcalysSquad,
  type ExtractionField,
  type SquadHandoffTool,
  type SquadMember,
} from "@/types/acalys-squad";

/**
 * Requirement D: what Assistant B's prompt editor knows about Assistant A's handoff.
 *
 * The variables a downstream member can render are a property of the handoff CONFIGURATION,
 * not of a list someone maintained by hand. If discovery were hard-coded, adding an extraction
 * field would leave the editor unable to offer it, and renaming one would leave the editor
 * offering a variable the runtime will never produce -- both silent.
 */

function field(name: string, children: ExtractionField[] = []): ExtractionField {
  return { ...newExtractionField(), name, children };
}

function toolExtracting(fields: ExtractionField[]): SquadHandoffTool {
  const tool = newHandoffTool();
  return {
    ...tool,
    destinations: [{ ...newMemberDestination("scheduler"), extraction: fields }],
  };
}

function member(memberName: string, handoffTools: SquadHandoffTool[]): SquadMember {
  return {
    id: `m_${memberName}`, assistantId: `asst_${memberName}`, assistantName: memberName,
    memberName, description: "", overrides: {}, handoffTools, position: { x: 0, y: 0 },
  };
}

function squadWith(fields: ExtractionField[], schedulerPrompt = ""): AcalysSquad {
  return {
    id: "sqd_1", name: "Front Desk", entryMemberName: "greeter",
    overrides: {
      model: { provider: "openai", model: "gpt", temperature: 0.3, maxTokens: "" },
      voice: { provider: "openai", voiceId: "alloy" },
      transcriber: { provider: "deepgram", model: "nova", language: "en" },
    },
    variables: [],
    members: [
      member("greeter", [toolExtracting(fields)]),
      { ...member("scheduler", []), description: schedulerPrompt },
    ],
  } as unknown as AcalysSquad;
}

const paths = (squad: AcalysSquad) => squadVariableSuggestions(squad, []).map((item) => item.path);

function EditorHarness({ squad, initial }: { squad: AcalysSquad; initial: string }) {
  const [value, setValue] = useState(initial);
  return (
    <VariableTemplateEditor
      value={value}
      onChange={setValue}
      suggestions={squadVariableSuggestions(squad, [])}
      ariaLabel="Scheduler prompt"
    />
  );
}

describe("downstream discovery of handoff-produced variables", () => {
  it("discovers extraction fields from the actual handoff configuration", () => {
    expect(paths(squadWith([field("customerName"), field("preferredDate")])))
      .toEqual(expect.arrayContaining(["customerName", "preferredDate"]));
  });

  it("offers them in the downstream member's prompt editor", () => {
    render(<EditorHarness squad={squadWith([field("customerName"), field("preferredDate")])} initial="" />);
    const editor = screen.getByLabelText("Scheduler prompt");

    fireEvent.change(editor, { target: { value: "You requested {{pre", selectionStart: 19 } });

    expect(screen.getByRole("option", { name: /preferredDate/ })).toBeTruthy();
  });

  it("updates the catalog when a producer field is renamed", () => {
    const before = paths(squadWith([field("customerName"), field("preferredDate")]));
    const after = paths(squadWith([field("customerName"), field("appointmentDate")]));

    expect(before).toContain("preferredDate");
    expect(after).toContain("appointmentDate");
    // The old name must stop being offered: the runtime will no longer produce it.
    expect(after).not.toContain("preferredDate");
  });

  /**
   * Renaming a producer must not reach into unrelated prompts. Vapi treats a variable as a
   * reference, not a declared symbol, so the reference survives and becomes diagnosable --
   * rewriting the text would edit a prompt the user never opened.
   */
  it("does not rewrite an existing reference to the renamed variable", () => {
    const prompt = "Requested slot: {{preferredDate}}.";
    const squad = squadWith([field("appointmentDate")], prompt);

    render(<EditorHarness squad={squad} initial={prompt} />);

    expect((screen.getByLabelText("Scheduler prompt") as HTMLTextAreaElement).value).toBe(prompt);
    expect(paths(squad)).not.toContain("preferredDate");
  });

  it("discovers nested extraction paths rather than flattening them", () => {
    expect(paths(squadWith([field("customer", [field("first")])])))
      .toEqual(expect.arrayContaining(["customer", "customer.first"]));
  });
});
