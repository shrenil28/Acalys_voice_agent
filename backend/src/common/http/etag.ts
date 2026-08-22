import { ApiError } from "../errors/api-error.js";

export function revisionEtag(revision: number): string {
  return `\"${revision}\"`;
}

export function parseIfMatch(value: string | string[] | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) throw new ApiError(400, "INVALID_IF_MATCH", "If-Match must contain one revision.");
  const trimmed = value.trim();
  if (trimmed === "*") return undefined;
  const match = /^(?:W\/)?\"([1-9][0-9]*)\"$/.exec(trimmed);
  if (!match) throw new ApiError(400, "INVALID_IF_MATCH", "If-Match must be an integer ETag such as \"7\".");
  return Number(match[1]);
}
