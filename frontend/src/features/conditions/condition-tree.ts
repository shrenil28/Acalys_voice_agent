import {
  MAX_CONDITION_DEPTH,
  MAX_CONDITION_MESSAGE_POSITION,
  MAX_CONDITIONS_PER_GROUP,
  type RejectionPlan,
  type RuntimeCondition,
} from "@/types/acalys-tool";

/**
 * The condition tree as the editor holds it, checked the way the server's schema checks it.
 *
 * A rejection plan saves with the Tool, and the server refuses a plan with an empty pattern or an empty
 * group -- which would fail the whole autosave while someone is still typing. So the editor keeps the tree
 * locally and commits it only when this finds nothing to fix.
 */

export const newRegexCondition = (): RuntimeCondition => ({ kind: "regex", pattern: "", role: "user", position: "last", negate: false });
export const newTemplateCondition = (): RuntimeCondition => ({ kind: "template", expression: "", negate: false });
export const newGroupCondition = (): RuntimeCondition => ({ kind: "group", operator: "or", conditions: [newRegexCondition()], negate: false });

export const EMPTY_REJECTION_PLAN: RejectionPlan = { mode: "never", conditions: [], operator: "and", message: "" };

function depthOf(condition: RuntimeCondition): number {
  return condition.kind === "group" ? 1 + Math.max(0, ...condition.conditions.map(depthOf)) : 1;
}

function conditionIssue(condition: RuntimeCondition, depth: number): string | null {
  if (depth > MAX_CONDITION_DEPTH) return `Conditions nest at most ${MAX_CONDITION_DEPTH} levels.`;
  if (condition.kind === "regex") {
    if (!condition.pattern) return "Every regex condition needs a pattern.";
    if (condition.pattern.length > 1000) return "A pattern is at most 1000 characters.";
    try {
      new RegExp(condition.pattern, "u");
    } catch {
      return `"${condition.pattern.slice(0, 40)}" is not a valid regular expression.`;
    }
    if (typeof condition.position === "number"
      && (!Number.isInteger(condition.position)
        || condition.position < -MAX_CONDITION_MESSAGE_POSITION
        || condition.position >= MAX_CONDITION_MESSAGE_POSITION)) {
      return `A message index is between -${MAX_CONDITION_MESSAGE_POSITION} and ${MAX_CONDITION_MESSAGE_POSITION - 1}.`;
    }
    return null;
  }
  if (condition.kind === "template") {
    if (!condition.expression.trim()) return "Every Liquid condition needs an expression.";
    if (condition.expression.length > 4000) return "An expression is at most 4000 characters.";
    return null;
  }
  if (condition.conditions.length === 0) return "A group needs at least one condition.";
  if (condition.conditions.length > MAX_CONDITIONS_PER_GROUP) return `A group holds at most ${MAX_CONDITIONS_PER_GROUP} conditions.`;
  for (const child of condition.conditions) {
    const issue = conditionIssue(child, depth + 1);
    if (issue) return issue;
  }
  return null;
}

/** The first thing the server would refuse in this plan, or null when it would save. */
export function rejectionPlanIssue(plan: RejectionPlan): string | null {
  if (plan.mode === "never") return plan.conditions.length > 0 ? "A plan that never rejects has no conditions." : null;
  if (plan.conditions.length === 0) return "Add at least one condition, or turn rejection off.";
  if (plan.conditions.length > MAX_CONDITIONS_PER_GROUP) return `A plan holds at most ${MAX_CONDITIONS_PER_GROUP} top-level conditions.`;
  if (plan.message.length > 4000) return "The message is at most 4000 characters.";
  for (const condition of plan.conditions) {
    const issue = conditionIssue(condition, 1);
    if (issue) return issue;
  }
  return null;
}

export const canAddGroup = (depth: number) => depth < MAX_CONDITION_DEPTH;
export const treeDepth = (conditions: readonly RuntimeCondition[]) => Math.max(0, ...conditions.map(depthOf));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function keysWithin(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function readCondition(value: unknown): RuntimeCondition | string {
  if (!isRecord(value)) return "Every condition must be an object.";
  const negate = value.negate === undefined ? false : value.negate;
  if (typeof negate !== "boolean") return "negate must be true or false.";
  if (value.kind === "regex") {
    if (!keysWithin(value, ["kind", "pattern", "role", "position", "negate"])) return "A regex condition has only kind, pattern, role, position and negate.";
    const role = value.role ?? "any";
    const position = value.position ?? "any";
    if (typeof value.pattern !== "string") return "A regex condition needs a pattern.";
    if (!["any", "user", "assistant", "system"].includes(role as string)) return "role is any, user, assistant or system.";
    if (!(typeof position === "number" || ["any", "first", "last"].includes(position as string))) return "position is any, first, last or a message index.";
    return { kind: "regex", pattern: value.pattern, role: role as "any", position: position as number | "any", negate };
  }
  if (value.kind === "template") {
    if (!keysWithin(value, ["kind", "expression", "negate"])) return "A Liquid condition has only kind, expression and negate.";
    if (typeof value.expression !== "string") return "A Liquid condition needs an expression.";
    return { kind: "template", expression: value.expression, negate };
  }
  if (value.kind === "group") {
    if (!keysWithin(value, ["kind", "operator", "conditions", "negate"])) return "A group has only kind, operator, conditions and negate.";
    const operator = value.operator ?? "and";
    if (operator !== "and" && operator !== "or") return "A group's operator is and or or.";
    if (!Array.isArray(value.conditions)) return "A group needs a conditions list.";
    const conditions: RuntimeCondition[] = [];
    for (const child of value.conditions) {
      const read = readCondition(child);
      if (typeof read === "string") return read;
      conditions.push(read);
    }
    return { kind: "group", operator, conditions, negate };
  }
  return "A condition's kind is regex, template or group.";
}

/**
 * A pasted plan, read onto the same tree the builder edits -- not a second model. Anything outside the
 * canonical shape is refused with the reason rather than dropped, and the result is checked exactly as a
 * plan built in the editor is.
 */
export function importRejectionPlan(text: string): { ok: true; plan: RejectionPlan } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "This is not valid JSON." };
  }
  if (!isRecord(raw) || !keysWithin(raw, ["mode", "conditions", "operator", "message"])) {
    return { ok: false, error: "A rejection plan has only mode, conditions, operator and message." };
  }
  const mode = raw.mode ?? "never";
  const operator = raw.operator ?? "and";
  const message = raw.message ?? "";
  if (mode !== "never" && mode !== "on-condition") return { ok: false, error: "mode is never or on-condition." };
  if (operator !== "and" && operator !== "or") return { ok: false, error: "operator is and or or." };
  if (typeof message !== "string") return { ok: false, error: "message must be text." };
  const conditions: RuntimeCondition[] = [];
  for (const entry of Array.isArray(raw.conditions) ? raw.conditions : raw.conditions === undefined ? [] : [null]) {
    const read = readCondition(entry);
    if (typeof read === "string") return { ok: false, error: read };
    conditions.push(read);
  }
  const plan: RejectionPlan = { mode, conditions, operator, message };
  const issue = rejectionPlanIssue(plan);
  return issue ? { ok: false, error: issue } : { ok: true, plan };
}

export const exportRejectionPlan = (plan: RejectionPlan): string => JSON.stringify(plan, null, 2);
