import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Structured outputs used to live in `localStorage`.
 *
 * That made them invisible to the thing that actually runs them: extraction happens in a
 * background worker after a call ends, so a definition that exists only in one browser is a
 * definition that never executes. These tests pin the properties that had to become true when
 * the store moved to the platform -- the list is read from the API, a save is only believed
 * when the server accepted it, and the drawer's controls map onto the wire contract exactly.
 */

const api = vi.hoisted(() => ({
  listStructuredOutputs: vi.fn(),
  createStructuredOutput: vi.fn(),
  updateStructuredOutput: vi.fn(),
  deleteStructuredOutput: vi.fn(),
}));

vi.mock("@/lib/api/structured-outputs", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/structured-outputs")>("@/lib/api/structured-outputs");
  return { ...actual, ...api };
});

import { useStructuredOutputs } from "@/features/structured-outputs/use-structured-outputs";
import {
  draftToWrite,
  structuredOutputToDraft,
  type StructuredOutput,
} from "@/lib/api/structured-outputs";
import { AcalysApiError } from "@/lib/api/client";
import { emptyStructuredOutputDraft } from "@/types/acalys-structured-output";
import { MODEL_PROVIDERS } from "@/features/assistants/tabs/AssistantAnalysisTab";

const OUTPUT: StructuredOutput = {
  id: "so_1",
  orgId: "org_1",
  createdAt: "2026-09-10T10:00:00.000Z",
  updatedAt: "2026-09-10T10:00:00.000Z",
  name: "booking_made",
  description: "Did the caller book?",
  type: "ai",
  schema: { type: "boolean", description: "True when an appointment was booked." },
  conditions: [],
  assistantIds: [],
  publishedAssistantIds: [],
  hasUnpublishedAssistantChanges: false,
  revision: 1,
};

async function mounted() {
  const hook = renderHook(() => useStructuredOutputs());
  await waitFor(() => expect(hook.result.current.hydrated).toBe(true));
  return hook;
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.listStructuredOutputs.mockResolvedValue({
    results: [OUTPUT],
    metadata: { itemsPerPage: 100, totalItems: 1, currentPage: 1, totalPages: 1, hasNextPage: false, sortOrder: "DESC" },
  });
  api.createStructuredOutput.mockResolvedValue({ ...OUTPUT, id: "so_2", name: "new_output" });
  api.updateStructuredOutput.mockResolvedValue({ ...OUTPUT, name: "renamed" });
  api.deleteStructuredOutput.mockResolvedValue(undefined);
});

describe("the structured output store reads from the platform", () => {
  it("lists what the server returns, not what a browser remembered", async () => {
    const hook = await mounted();
    expect(api.listStructuredOutputs).toHaveBeenCalledTimes(1);
    expect(hook.result.current.outputs).toEqual([OUTPUT]);
    expect(hook.result.current.loadError).toBeNull();
  });

  it("reports a failed load instead of rendering an empty list as if nothing exists", async () => {
    api.listStructuredOutputs.mockRejectedValue(new AcalysApiError(500, "INTERNAL_ERROR", "Server exploded"));
    const hook = await mounted();
    expect(hook.result.current.outputs).toEqual([]);
    expect(hook.result.current.loadError).toBe("Server exploded");
  });
});

describe("saving", () => {
  it("sends the drawer's draft as the wire contract and keeps the server's row", async () => {
    const hook = await mounted();
    const draft = { ...emptyStructuredOutputDraft(), name: "new_output", format: "boolean" };

    let result: Awaited<ReturnType<typeof hook.result.current.createOutput>> | undefined;
    await act(async () => {
      result = await hook.result.current.createOutput(draft);
    });

    expect(result?.ok).toBe(true);
    expect(api.createStructuredOutput).toHaveBeenCalledWith(
      expect.objectContaining({ name: "new_output", type: "ai", schema: { type: "boolean" } }),
    );
    expect(hook.result.current.outputs.map((output) => output.id)).toContain("so_2");
  });

  it("surfaces the server's field-level reason rather than a generic failure", async () => {
    api.createStructuredOutput.mockRejectedValue(
      new AcalysApiError(422, "VALIDATION_ERROR", "Request validation failed.", {
        "structuredOutput.regex": "Lookahead is not supported.",
      }),
    );
    const hook = await mounted();

    let result: Awaited<ReturnType<typeof hook.result.current.createOutput>> | undefined;
    await act(async () => {
      result = await hook.result.current.createOutput(emptyStructuredOutputDraft());
    });

    expect(result).toMatchObject({ ok: false });
    expect(result && !result.ok && result.message).toContain("Lookahead is not supported.");
    // The list must not pretend the definition exists.
    expect(hook.result.current.outputs).toEqual([OUTPUT]);
  });

  it("flags a refused result-format change so the drawer can ask for confirmation", async () => {
    api.updateStructuredOutput.mockRejectedValue(
      new AcalysApiError(409, "STRUCTURED_OUTPUT_SCHEMA_TYPE_CHANGE_REFUSED", "Confirm with schemaOverride."),
    );
    const hook = await mounted();

    let result: Awaited<ReturnType<typeof hook.result.current.updateOutput>> | undefined;
    await act(async () => {
      result = await hook.result.current.updateOutput("so_1", emptyStructuredOutputDraft());
    });

    expect(result && !result.ok && result.needsSchemaOverride).toBe(true);
  });

  it("passes the override through on the confirmed retry", async () => {
    const hook = await mounted();
    await act(async () => {
      await hook.result.current.updateOutput("so_1", emptyStructuredOutputDraft(), { schemaOverride: true });
    });
    expect(api.updateStructuredOutput).toHaveBeenCalledWith("so_1", expect.anything(), { schemaOverride: true });
  });

  it("restores a row when its delete fails, rather than hiding something that still exists", async () => {
    api.deleteStructuredOutput.mockRejectedValue(new AcalysApiError(409, "STRUCTURED_OUTPUT_ATTACHED", "Still attached."));
    const hook = await mounted();

    await act(async () => {
      await hook.result.current.deleteOutput("so_1");
    });

    expect(hook.result.current.outputs.map((output) => output.id)).toEqual(["so_1"]);
  });
});

describe("the drawer's controls map onto the wire contract", () => {
  it("turns each result format into the JSON Schema it means", () => {
    const base = { ...emptyStructuredOutputDraft(), name: "x", formatDescription: "the value" };
    expect(draftToWrite({ ...base, format: "string" }).schema).toEqual({ type: "string", description: "the value" });
    expect(draftToWrite({ ...base, format: "integer" }).schema).toEqual({ type: "integer", description: "the value" });
    expect(draftToWrite({ ...base, format: "array" }).schema)
      .toEqual({ type: "array", items: { type: "string" }, description: "the value" });
    expect(draftToWrite({ ...base, format: "object" }).schema)
      .toEqual({ type: "object", properties: {}, description: "the value" });
  });

  it("turns the three condition fields into conditions the server understands", () => {
    const write = draftToWrite({
      ...emptyStructuredOutputDraft(),
      name: "x",
      minMessages: "4",
      minDuration: "10",
      endedCondition: "Is not one of",
      endedReasons: ["customer-did-not-answer"],
    });
    expect(write.conditions).toEqual([
      { type: "minMessages", count: 4 },
      { type: "minCallDuration", seconds: 10 },
      { type: "endedReason", operator: "notOneOf", values: ["customer-did-not-answer"] },
    ]);
  });

  it("sends no condition for a blank field, and none for 'No condition' with reasons selected", () => {
    const write = draftToWrite({
      ...emptyStructuredOutputDraft(),
      name: "x",
      endedCondition: "No condition",
      endedReasons: ["customer-ended-call"],
    });
    expect(write.conditions).toEqual([]);
  });

  it("keeps minMessages 0, which removes the runtime default rather than meaning 'unset'", () => {
    const write = draftToWrite({ ...emptyStructuredOutputDraft(), name: "x", minMessages: "0" });
    expect(write.conditions).toEqual([{ type: "minMessages", count: 0 }]);
  });

  it("sends a regex output with its pattern and no model configuration", () => {
    const write = draftToWrite({
      ...emptyStructuredOutputDraft(),
      name: "order_id",
      method: "regex",
      format: "string",
      regexPattern: "/ORD-\\d{6}/i",
      modelProvider: "OpenAI",
    });
    expect(write.type).toBe("regex");
    expect(write.regex).toBe("/ORD-\\d{6}/i");
    // A model on a regex output is configuration the worker would ignore, so it is never sent.
    expect(write.model).toBeNull();
  });

  it("sends a provider without inventing a model identifier", () => {
    const write = draftToWrite({ ...emptyStructuredOutputDraft(), name: "x", modelProvider: "Anthropic" });
    expect(write.model).toEqual({ provider: "anthropic" });
  });

  it("sends no model at all for the managed default", () => {
    const write = draftToWrite({ ...emptyStructuredOutputDraft(), name: "x", modelProvider: MODEL_PROVIDERS[0]! });
    expect(write.model).toBeNull();
  });

  it("round-trips a saved definition back into the drawer's controls", () => {
    const saved: StructuredOutput = {
      ...OUTPUT,
      type: "regex",
      regex: "\\d+",
      schema: { type: "string", description: "the code" },
      compliancePlan: { forceStoreOnHipaaEnabled: true },
      model: undefined,
      conditions: [
        { type: "minMessages", count: 6 },
        { type: "endedReason", operator: "oneOf", values: ["customer-ended-call"] },
      ],
      assistantIds: ["asst_1"],
    };
    const draft = structuredOutputToDraft(saved, MODEL_PROVIDERS);
    expect(draft).toMatchObject({
      method: "regex",
      regexPattern: "\\d+",
      format: "string",
      formatDescription: "the code",
      minMessages: "6",
      minDuration: "",
      endedCondition: "Is one of",
      endedReasons: ["customer-ended-call"],
      assistantIds: ["asst_1"],
      hipaaStorage: true,
      modelProvider: MODEL_PROVIDERS[0],
    });

    // And back out again unchanged, so opening and saving an untouched definition is a no-op.
    const rewritten = draftToWrite(draft);
    expect(rewritten.regex).toBe("\\d+");
    expect(rewritten.conditions).toEqual(saved.conditions);
    expect(rewritten.compliancePlan).toEqual({ forceStoreOnHipaaEnabled: true });
  });
});
