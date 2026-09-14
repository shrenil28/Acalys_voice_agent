import { describe, expect, it } from "vitest";
import {
  lifecycleRecordInputIssues, resolveLifecycle, retiredModelIssues, type LifecycleRecord, type LifecycleRecordInput,
} from "../../src/modules/model-catalog/model-lifecycle.js";

/*
 * M2H: only an authoritative registry record makes a model retired. Unknown never blocks, deprecated
 * never blocks, a retirement dated in the future refuses nothing yet, and a later correction wins.
 */

const at = (iso: string) => new Date(iso);
let sequence = 0;
function record(over: Partial<LifecycleRecord> & Pick<LifecycleRecord, "state">): LifecycleRecord {
  sequence += 1;
  return {
    id: `mlr_${String(sequence).padStart(4, "0")}`,
    effectiveAt: at("2026-01-01T00:00:00Z"),
    recordedAt: at("2026-01-01T00:00:00Z"),
    replacementModelId: null,
    sourceKind: "provider",
    ...over,
  };
}
const NOW = at("2026-09-14T12:00:00Z");

describe("resolving a model's lifecycle", () => {
  it("is unknown with no record, and unknown never blocks", () => {
    expect(resolveLifecycle([], NOW)).toEqual({ state: "unknown" });
    const lookup = () => resolveLifecycle([], NOW);
    expect(retiredModelIssues([{ snapshot: { model: { provider: "openai", model: "gpt-4o" } } }], lookup)).toEqual([]);
  });

  it("takes the newest record already in effect, with its replacement and source", () => {
    const resolved = resolveLifecycle([
      record({ state: "deprecated", recordedAt: at("2026-03-01T00:00:00Z"), effectiveAt: at("2026-03-01T00:00:00Z") }),
      record({ state: "retired", recordedAt: at("2026-06-01T00:00:00Z"), effectiveAt: at("2026-06-01T00:00:00Z"), replacementModelId: "gpt-4o" }),
    ], NOW);
    expect(resolved).toMatchObject({ state: "retired", replacement: "gpt-4o", source: "provider" });
  });

  it("does not retire a model before its retirement takes effect, and reports it as pending", () => {
    const resolved = resolveLifecycle([
      record({ state: "deprecated", recordedAt: at("2026-03-01T00:00:00Z"), effectiveAt: at("2026-03-01T00:00:00Z") }),
      record({ state: "retired", recordedAt: at("2026-09-01T00:00:00Z"), effectiveAt: at("2026-12-01T00:00:00Z") }),
    ], NOW);
    expect(resolved.state).toBe("deprecated");
    expect(resolved.pending).toMatchObject({ state: "retired" });
    expect(resolveLifecycle([record({ state: "retired", effectiveAt: at("2027-01-01T00:00:00Z") })], NOW).state).toBe("unknown");
  });

  it("lets a later correction withdraw a retirement", () => {
    const resolved = resolveLifecycle([
      record({ state: "retired", recordedAt: at("2026-06-01T00:00:00Z"), effectiveAt: at("2026-06-01T00:00:00Z") }),
      record({ state: "unknown", sourceKind: "operator", recordedAt: at("2026-07-01T00:00:00Z"), effectiveAt: at("2026-07-01T00:00:00Z") }),
    ], NOW);
    expect(resolved.state).toBe("unknown");
  });

  it("orders by when records were recorded, not by the dates they carry", () => {
    // A correction recorded later, backdated, still supersedes the earlier record.
    const resolved = resolveLifecycle([
      record({ state: "retired", recordedAt: at("2026-08-01T00:00:00Z"), effectiveAt: at("2026-08-01T00:00:00Z") }),
      record({ state: "active", sourceKind: "operator", recordedAt: at("2026-08-02T00:00:00Z"), effectiveAt: at("2026-01-01T00:00:00Z") }),
    ], NOW);
    expect(resolved.state).toBe("active");
  });
});

describe("retired model issues", () => {
  const lookup = (provider: string, model: string) => model === "gpt-old"
    ? resolveLifecycle([record({ state: "retired", replacementModelId: "gpt-4o" })], NOW)
    : model === "gpt-deprecated"
      ? resolveLifecycle([record({ state: "deprecated" })], NOW)
      : resolveLifecycle([], NOW);

  it("refuses retired models only, naming member, provider, model and replacement", () => {
    const issues = retiredModelIssues([
      { memberName: "greeter", snapshot: { model: { provider: "openai", model: "gpt-4o" } } },
      { memberName: "billing", snapshot: { model: { provider: "openai", model: "gpt-old" } } },
      { memberName: "legacy", snapshot: { model: { provider: "openai", model: "gpt-deprecated" } } },
    ], lookup);
    expect(issues).toEqual([{
      member: "billing", field: "model.model", provider: "openai", model: "gpt-old",
      replacement: "gpt-4o", effectiveAt: "2026-01-01T00:00:00.000Z", source: "provider",
    }]);
  });
});

describe("an operator's record request", () => {
  const valid: LifecycleRecordInput = {
    kind: "model", providerKey: "openai", modelId: "gpt-old", state: "retired", effectiveAt: "2026-06-01",
    sourceKind: "provider", sourceReference: "https://platform.openai.com/docs/deprecations", replacementModelId: "gpt-4o", recordedBy: "ops@example.com",
  };

  it("accepts a well-formed provider record and a reasoned operator override", () => {
    expect(lifecycleRecordInputIssues(valid)).toEqual([]);
    expect(lifecycleRecordInputIssues({ ...valid, sourceKind: "operator", sourceReference: "OPS-123", reason: "Provider confirmed by email." })).toEqual([]);
  });

  it.each([
    ["provider data without the provider's own URL", { sourceReference: "OPS-123" }],
    ["an operator override without a reason", { sourceKind: "operator", sourceReference: "OPS-123", reason: undefined }],
    ["a replacement on an active record", { state: "active" }],
    ["a replacement naming the model itself", { replacementModelId: "gpt-old" }],
    ["an unknown state", { state: "sunset" }],
    ["a bad date", { effectiveAt: "soon" }],
    ["no operator identity", { recordedBy: " " }],
  ])("refuses %s", (_name, change) => {
    expect(lifecycleRecordInputIssues({ ...valid, ...change } as LifecycleRecordInput).length).toBeGreaterThan(0);
  });
});
