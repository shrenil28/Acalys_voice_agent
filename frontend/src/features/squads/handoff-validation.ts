import type { ExtractionField, SquadHandoffTool } from "@/types/acalys-squad";

/**
 * Client-side validation of a handoff tool, mirroring the control plane's rules.
 *
 * These are not extra opinions invented for the editor: each rule below is enforced by the
 * Squad schema on save, and without them the first sign of a malformed alias or a repeated
 * extracted name is a rejected save of the WHOLE graph, reported against a JSON path the user
 * cannot see. Surfacing them at the field keeps the failure where the mistake is.
 *
 * The patterns are duplicated from the backend because the two packages share no code; a
 * repository test asserts they stay identical rather than trusting that they do.
 *
 * Deliberately NOT validated: an alias or extracted name that also exists as a call input or
 * squad variable. Overwriting a variable is legal, intended runtime behaviour, and reporting
 * it as a configuration error would forbid something the platform supports.
 */

/** Mirrors `VariableAliasSchema.name` in backend `squad.schemas.ts`. */
export const ALIAS_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** Mirrors `EXTRACTION_NAME` in backend `squad.schemas.ts`. */
export const EXTRACTION_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type HandoffIssue =
  | { kind: "alias"; index: number; field: "name" | "expression"; message: string }
  | { kind: "extraction"; destinationId: string; fieldId: string; message: string };

function checkExtractionSiblings(
  fields: readonly ExtractionField[],
  destinationId: string,
  issues: HandoffIssue[],
): void {
  const seen = new Set<string>();
  for (const field of fields) {
    if (!EXTRACTION_NAME_PATTERN.test(field.name)) {
      issues.push({
        kind: "extraction",
        destinationId,
        fieldId: field.id,
        message: field.name.trim()
          ? "Must start with a letter or underscore and use only letters, numbers and underscores."
          : "Give this extracted value a name.",
      });
    } else if (seen.has(field.name)) {
      // Two siblings with one name cannot both be read back: one silently wins.
      issues.push({
        kind: "extraction",
        destinationId,
        fieldId: field.id,
        message: `Duplicate extracted variable "${field.name}".`,
      });
    }
    seen.add(field.name);

    // Only an object's properties are addressable by name; array item shapes are alternatives,
    // so the control plane does not name-check them and neither does this.
    if (field.type === "object") checkExtractionSiblings(field.children, destinationId, issues);
  }
}

export function validateHandoffTool(tool: SquadHandoffTool): HandoffIssue[] {
  const issues: HandoffIssue[] = [];

  const seenAliases = new Set<string>();
  tool.variableAliases.forEach((alias, index) => {
    const name = alias.name.trim();
    if (!ALIAS_NAME_PATTERN.test(name)) {
      issues.push({
        kind: "alias",
        index,
        field: "name",
        message: name
          ? "Start with a letter, then letters, numbers or underscores, up to 40 characters."
          : "Give this alias a name.",
      });
    } else if (seenAliases.has(name)) {
      // Aliases are applied in order, so a repeat silently overwrites the earlier definition --
      // dead configuration that looks live. Distinct from overwriting a variable from another
      // producer, which is legitimate.
      issues.push({ kind: "alias", index, field: "name", message: `Duplicate alias "${name}".` });
    }
    if (name) seenAliases.add(name);

    if (!alias.expression.trim()) {
      issues.push({ kind: "alias", index, field: "expression", message: "Give this alias an expression." });
    }
  });

  for (const destination of tool.destinations) {
    if (destination.extraction) checkExtractionSiblings(destination.extraction, destination.id, issues);
  }

  return issues;
}

/** The first issue for one alias field, for rendering beside the input. */
export function aliasIssue(
  issues: readonly HandoffIssue[],
  index: number,
  field: "name" | "expression",
): HandoffIssue | undefined {
  return issues.find((issue) => issue.kind === "alias" && issue.index === index && issue.field === field);
}

/** The first issue for one extraction field, for rendering beside the input. */
export function extractionIssue(
  issues: readonly HandoffIssue[],
  destinationId: string,
  fieldId: string,
): HandoffIssue | undefined {
  return issues.find(
    (issue) => issue.kind === "extraction" && issue.destinationId === destinationId && issue.fieldId === fieldId,
  );
}
