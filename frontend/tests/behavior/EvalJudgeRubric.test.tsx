import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An LLM-as-a-judge turn used to be authored in the same "Expected Content" box
 * as an exact match: one free-text blob that never said what passing meant, was
 * never shown as the prompt the judge would actually receive, and could not
 * state a disqualifying condition at all.
 *
 * These tests assert the rubric itself — that the criteria are what the editor
 * collects, that the previewed prompt is built from them, that moving between
 * structured fields and a hand-written prompt loses neither, that placeholders
 * inside a rubric are offered as run variables, and that a run grades against
 * the rubric instead of against turn content that judged turns no longer have.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/evals/new",
  useSearchParams: () => new URLSearchParams(),
}));

import { EvalEditorView } from "@/features/evals/EvalEditorView";
import { judgeSystemPrompt, emptyJudge } from "@/types/acalys-eval";

/** Turn 1 is the assistant turn of a fresh evaluation; no agent is selected. */
function judgedTurn() {
  render(<EvalEditorView />);
  fireEvent.click(screen.getByRole("switch", { name: "Turn 1 mode" }));
  fireEvent.click(screen.getByRole("button", { name: "Turn 1 approach" }));
  fireEvent.click(screen.getByRole("button", { name: "LLM-as-a-judge" }));
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("LLM-as-a-judge rubric", () => {
  it("collects pass and fail criteria instead of expected content", () => {
    judgedTurn();

    expect(screen.getByLabelText("Turn 1 pass criteria")).toBeTruthy();
    expect(screen.getByLabelText("Turn 1 fail criteria")).toBeTruthy();
    expect(screen.queryByLabelText("Turn 1 content")).toBeNull();
  });

  it("previews the prompt the criteria compile to", () => {
    judgedTurn();

    fireEvent.change(screen.getByLabelText("Turn 1 pass criteria"), {
      target: { value: "Confirms the appointment time" },
    });
    fireEvent.change(screen.getByLabelText("Turn 1 fail criteria"), {
      target: { value: "Quotes a price" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Preview System Prompt/ }));

    const preview = screen.getByText(/You are grading one assistant reply/);
    expect(preview.textContent).toContain("Confirms the appointment time");
    expect(preview.textContent).toContain("Quotes a price");
    expect(preview.textContent).toContain("pass or fail");
  });

  it("says the judge is blind to the rest of the call when context is off", () => {
    judgedTurn();

    fireEvent.click(screen.getByRole("switch", { name: "Turn 1 include conversation context" }));
    fireEvent.click(screen.getByRole("button", { name: /Preview System Prompt/ }));

    const preview = screen.getByText(/You are grading one assistant reply/);
    expect(preview.textContent).toContain("Grade it on its own");
    expect(preview.textContent).not.toContain("The conversation up to that reply is given as context");
  });

  it("seeds a custom prompt from the criteria and keeps both when switching back", () => {
    judgedTurn();

    fireEvent.change(screen.getByLabelText("Turn 1 pass criteria"), {
      target: { value: "Reads back the confirmation number" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Switch to custom prompt" }));

    const prompt = screen.getByLabelText("Turn 1 custom judge prompt") as HTMLTextAreaElement;
    expect(prompt.value).toContain("Reads back the confirmation number");

    fireEvent.change(prompt, { target: { value: "Answer pass or fail only." } });
    fireEvent.click(screen.getByRole("button", { name: "Use Structured Fields" }));

    // The criteria are still there, and so is the prompt that was written.
    expect((screen.getByLabelText("Turn 1 pass criteria") as HTMLTextAreaElement).value).toBe(
      "Reads back the confirmation number",
    );
    fireEvent.click(screen.getByRole("button", { name: "Switch to custom prompt" }));
    expect((screen.getByLabelText("Turn 1 custom judge prompt") as HTMLTextAreaElement).value).toBe(
      "Answer pass or fail only.",
    );
  });

  it("warns when a custom prompt never asks for a verdict", () => {
    judgedTurn();
    fireEvent.click(screen.getByRole("button", { name: "Switch to custom prompt" }));

    fireEvent.change(screen.getByLabelText("Turn 1 custom judge prompt"), {
      target: { value: "Summarise how the agent did." },
    });
    expect(screen.getByText("Prompt does not state a verdict")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Turn 1 custom judge prompt"), {
      target: { value: "Reply with pass or fail." },
    });
    expect(screen.queryByText("Prompt does not state a verdict")).toBeNull();
  });

  it("offers a placeholder used only in the rubric as a run variable", () => {
    judgedTurn();

    fireEvent.change(screen.getByLabelText("Turn 1 pass criteria"), {
      target: { value: "Greets {{customerName}} by name" },
    });

    const keys = screen
      .getAllByLabelText("Variable name")
      .map((input) => (input as HTMLInputElement).value);
    expect(keys).toContain("customerName");
  });

  it("compiles an empty rubric into a prompt that cannot pass", () => {
    expect(judgeSystemPrompt(emptyJudge())).toContain("(none written — the turn cannot pass)");
  });
});

describe("running a judged evaluation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A store with a fresh module cache, so seeded storage is what it reads. */
  async function storeWith(evaluations: unknown[]) {
    window.localStorage.setItem("acalys.evals.v1", JSON.stringify(evaluations));
    window.localStorage.removeItem("acalys.eval-runs.v1");
    vi.resetModules();
    const { useEvals } = await import("@/features/evals/use-evals");
    return renderHook(() => useEvals());
  }

  function judgedEvaluation(judge: Record<string, unknown> | undefined, content = "") {
    return {
      id: "eval_1",
      name: "Confirmation",
      description: "",
      provider: "OpenAI",
      model: "GPT-4.1",
      target: "assistant",
      assistantId: "asst_1",
      squadId: "",
      turns: [
        { id: "t0", role: "user", content: "book me in", mode: "mock", approach: "Exact", toolCalls: [] },
        {
          id: "t1",
          role: "assistant",
          content,
          mode: "evaluation",
          approach: "LLM-as-a-judge",
          ...(judge ? { judge } : {}),
          toolCalls: [],
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastRunStatus: "Not run",
      lastRunScore: null,
      lastRunAt: null,
      lastRunResults: [],
    };
  }

  async function run(hook: Awaited<ReturnType<typeof storeWith>>) {
    vi.useFakeTimers();
    act(() => hook.result.current.runEval("eval_1", "Riley"));
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    return hook.result.current.runs[0];
  }

  it("passes on the pass criteria, with no expected content written", async () => {
    const hook = await storeWith([
      judgedEvaluation({ ...emptyJudge(), passCriteria: "Confirms the time" }),
    ]);

    const runRecord = await run(hook);
    expect(runRecord.status).toBe("Passed");
    expect(runRecord.results[0]).toMatchObject({ turnId: "t1", passed: true });
  });

  it("fails a judged turn whose rubric was never written", async () => {
    const hook = await storeWith([judgedEvaluation(emptyJudge())]);

    const runRecord = await run(hook);
    expect(runRecord.status).toBe("Failed");
    expect(runRecord.results[0].note).toBe("No pass criteria written for this turn");
  });

  it("fails a custom prompt whose placeholder was never given a value", async () => {
    const hook = await storeWith([
      judgedEvaluation({ ...emptyJudge(), mode: "custom", customPrompt: "Greets {{customerName}}; pass or fail." }),
    ]);

    const runRecord = await run(hook);
    expect(runRecord.results[0].note).toContain("Unresolved variable {{customerName}}");
  });

  it("keeps grading an evaluation written before the rubric existed", async () => {
    // The instruction lived in the turn's content; it becomes the pass criteria
    // rather than being dropped into a turn that could no longer pass.
    const hook = await storeWith([judgedEvaluation(undefined, "Confirms the appointment")]);

    expect(hook.result.current.evaluations[0].turns[1].judge.passCriteria).toBe("Confirms the appointment");
    const runRecord = await run(hook);
    expect(runRecord.status).toBe("Passed");
  });
});
