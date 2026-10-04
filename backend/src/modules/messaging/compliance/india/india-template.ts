import type { IndiaResourceKind, IndiaTemplateCategory, IndiaVariableTag } from "../../../../common/db/schema.js";
import type { MessagingPurpose } from "../messaging-purpose.js";

/**
 * India DLT Content Templates as structure, not strings (SMS phase 4A). Pure: no database, no
 * provider, no clock.
 *
 * A registered template is a sequence of fixed text and pre-tagged variable slots. The structure is
 * the authority: a message is rendered by putting validated values into the registered slots and
 * the fixed text through untouched -- never by matching a free-form body against the template, and
 * never by "fixing" punctuation, spacing or quotes. Each value is validated against its slot's tag
 * BEFORE it is placed, so content of one kind can never ride in a slot of another (a URL in an
 * alphanumeric slot, an unregistered link in a URL slot).
 *
 * Tags are TRAI's (Direction of 18 November 2025, Annexure-I): #numeric#, #alphanumeric#, #url#,
 * #urlott#, #cbn#, #email#. There is no free-text tag: a name goes in an #alphanumeric# slot, under
 * its rules.
 */

export const INDIA_VARIABLE_TAGS: readonly IndiaVariableTag[] = ["numeric", "alphanumeric", "url", "urlott", "cbn", "email"];
export const INDIA_TEMPLATE_CATEGORIES: readonly IndiaTemplateCategory[] = [
  "promotional", "service_implicit", "service_explicit", "transactional", "government",
];

/** The length a variable may take without a recorded exception (2025 amendment: thirty characters; the 2025 Direction: forty for #alphanumeric#). */
export function standardMaxLength(tag: IndiaVariableTag): number {
  return tag === "alphanumeric" ? 40 : 30;
}

export type IndiaTemplateSegment = { readonly type: "fixed"; readonly value: string } | { readonly type: "variable"; readonly key: string };
export type IndiaTemplateAst = { readonly segments: readonly IndiaTemplateSegment[] };
export type IndiaTemplateVariable = { readonly key: string; readonly tag: IndiaVariableTag; readonly maxLength: number; readonly label?: string | null };

export type IndiaTemplateDefinition = {
  readonly ast: IndiaTemplateAst;
  readonly variables: readonly IndiaTemplateVariable[];
  /** The Access Provider's recorded justification for more than three, or contiguous, variables. */
  readonly exceptionReference: string | null;
};

export type TemplateProblem = { readonly field: string; readonly code: string };

export type TemplateMeasure = {
  readonly canonicalBody: string;
  readonly fixedCharacters: number;
  readonly variableCount: number;
  readonly variableCapacity: number;
  /** Fixed characters over all characters with every variable at its maximum: the conservative reading. */
  readonly fixedRatio: number;
};

const codePoints = (value: string) => [...value].length;

/** The registered text: fixed content as written, each slot as its DLT tag. */
export function measureTemplate(definition: Pick<IndiaTemplateDefinition, "ast" | "variables">): TemplateMeasure {
  const byKey = new Map(definition.variables.map((variable) => [variable.key, variable]));
  let fixedCharacters = 0;
  let variableCapacity = 0;
  let canonicalBody = "";
  for (const segment of definition.ast.segments) {
    if (segment.type === "fixed") {
      fixedCharacters += codePoints(segment.value);
      canonicalBody += segment.value;
    } else {
      const variable = byKey.get(segment.key);
      variableCapacity += variable?.maxLength ?? 0;
      canonicalBody += `{#${variable?.tag ?? "unknown"}#}`;
    }
  }
  const total = fixedCharacters + variableCapacity;
  return {
    canonicalBody, fixedCharacters, variableCapacity, variableCount: definition.ast.segments.filter((segment) => segment.type === "variable").length,
    fixedRatio: total === 0 ? 0 : Math.floor((fixedCharacters / total) * 10_000) / 10_000,
  };
}

/** Whether only spacing or punctuation separates two slots, which makes them contiguous. */
const SEPARATOR_ONLY = /^[\s\p{P}\p{S}]*$/u;

/**
 * Whether a template's structure can be registered under the rules in force (2025 amendment,
 * Schedule-I 4(3)(j)-(l), and the 2025 Direction). Normal path: up to three pre-tagged variables of
 * standard length, never contiguous. Exception path (with the Access Provider's recorded
 * justification): more than three variables with at least thirty percent fixed content, contiguous
 * variables only of the same tag, longer variables only where contiguous slots could not hold the value.
 */
export function validateTemplateStructure(definition: IndiaTemplateDefinition): TemplateProblem[] {
  const problems: TemplateProblem[] = [];
  const segments = definition.ast.segments;
  const declared = new Map(definition.variables.map((variable) => [variable.key, variable]));
  if (segments.length === 0 || segments.length > 100) problems.push({ field: "ast", code: "segments_1_100" });
  const used = new Set<string>();
  for (const [index, segment] of segments.entries()) {
    if (segment.type === "fixed") {
      if (segment.value.length === 0) problems.push({ field: `ast.segments.${index}`, code: "empty_fixed_segment" });
      continue;
    }
    // Pre-tagging: every slot has a declared, tagged variable, used once.
    const variable = declared.get(segment.key);
    if (!variable) problems.push({ field: `ast.segments.${index}`, code: "variable_not_declared" });
    if (used.has(segment.key)) problems.push({ field: `ast.segments.${index}`, code: "variable_used_twice" });
    used.add(segment.key);
  }
  for (const variable of definition.variables) {
    if (!used.has(variable.key)) problems.push({ field: `variables.${variable.key}`, code: "variable_not_in_template" });
    if (!INDIA_VARIABLE_TAGS.includes(variable.tag)) problems.push({ field: `variables.${variable.key}`, code: "tag_unknown" });
    if (variable.maxLength < 1) problems.push({ field: `variables.${variable.key}`, code: "max_length_invalid" });
    if (variable.maxLength > standardMaxLength(variable.tag) && !definition.exceptionReference) {
      problems.push({ field: `variables.${variable.key}`, code: "variable_longer_than_standard_needs_exception" });
    }
  }
  const measure = measureTemplate(definition);
  if (measure.fixedCharacters === 0) problems.push({ field: "ast", code: "fixed_content_required" });
  if (measure.variableCount > 3) {
    if (!definition.exceptionReference) problems.push({ field: "variables", code: "more_than_three_variables_needs_exception" });
    if (measure.fixedRatio < 0.3) problems.push({ field: "ast", code: "fixed_content_below_thirty_percent" });
  }
  // Contiguous slots: adjacent, or apart only by spacing or punctuation.
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.type !== "variable") continue;
    let next = index + 1;
    if (segments[next]?.type === "fixed" && SEPARATOR_ONLY.test((segments[next] as { value: string }).value)) next += 1;
    const following = segments[next];
    if (following?.type !== "variable") continue;
    const a = declared.get(segment.key);
    const b = declared.get(following.key);
    if (!definition.exceptionReference) problems.push({ field: `ast.segments.${next}`, code: "contiguous_variables_need_exception" });
    else if (a && b && a.tag !== b.tag) problems.push({ field: `ast.segments.${next}`, code: "contiguous_variables_must_share_tag" });
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Whitelisted resources
// ---------------------------------------------------------------------------------------------

export type IndiaAllowedResource = { readonly kind: IndiaResourceKind; readonly normalizedValue: string };

/** A web link as Acalys compares it: http(s) only, no credentials, host lowercased, no fragment. Null for anything else. */
export function normalizeLink(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "" || url.hostname === "") return null;
  url.hash = "";
  return url.href;
}

/** A domain as Acalys compares it: lowercase, no scheme, no trailing dot. Null when not a hostname. */
export function normalizeDomain(value: string): string | null {
  const host = value.trim().toLowerCase().replace(/\.$/, "");
  if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(host)) return null;
  return host;
}

/**
 * A callback number as Acalys compares it: digits only, India's country code or trunk zero taken
 * off a ten-digit subscriber number. Toll-free and landline numbers keep their own digits.
 */
export function normalizeCallbackNumber(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\+?[0-9][0-9 ()-]{2,19}$/.test(trimmed)) return null;
  let digits = trimmed.replace(/[^0-9]/g, "");
  // India's country code, written with a plus (any length: a toll-free 1800 number too), or bare
  // before a ten-digit mobile number.
  if ((trimmed.startsWith("+") && digits.startsWith("91")) || (digits.length === 12 && digits.startsWith("91"))) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return digits.length >= 3 && digits.length <= 15 ? digits : null;
}

/** The comparison form of a resource the business declares, by kind; null when it is not one. */
export function normalizeResource(kind: IndiaResourceKind, value: string): string | null {
  switch (kind) {
    case "url_domain": return normalizeDomain(value);
    case "url": case "ott_link": case "apk_link": return normalizeLink(value);
    case "callback_number": return normalizeCallbackNumber(value);
  }
}

/** Whether a link is whitelisted: exactly, or (a `url_domain`) on the domain or any of its subdomains -- never a lookalike suffix. */
export function linkAllowed(link: string, kinds: readonly IndiaResourceKind[], resources: readonly IndiaAllowedResource[]): boolean {
  const host = new URL(link).hostname.toLowerCase();
  return resources.some((resource) => kinds.includes(resource.kind) && (
    resource.kind === "url_domain"
      ? host === resource.normalizedValue || host.endsWith(`.${resource.normalizedValue}`)
      : resource.normalizedValue === link
  ));
}

// ---------------------------------------------------------------------------------------------
// Variable validation and rendering
// ---------------------------------------------------------------------------------------------

/** Anything that reads as a link or an address, wherever it appears. */
const LINK_LIKE = /([a-z][a-z0-9+.-]*:\/\/)|(\bwww\.)|([^\s@]+@[^\s@]+\.[^\s@]+)|(\b[a-z0-9-]+\.(com|in|net|org|io|co|app|ly|me|info|biz|xyz|link|site|online|top|shop|gov|edu)\b)/iu;
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;
/** Letters of any script, their combining marks, digits, and the spacing and punctuation an ID or a name uses. */
const ALPHANUMERIC = /^[\p{L}\p{M}\p{Nd} ./_-]+$/u;
const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

export type VariableProblemCode =
  | "variable_missing" | "variable_unknown" | "variable_too_long" | "variable_empty" | "variable_type_mismatch"
  | "variable_control_characters" | "resource_not_whitelisted";

export type VariableProblem = { readonly variable: string; readonly code: VariableProblemCode };

/**
 * A link value as it will be sent: only when it already is its own canonical form (a missing
 * trailing slash on a bare host aside), so the body carries exactly what was checked against the
 * whitelist -- never a value that a parser would quietly rewrite (case, encoding, a fragment).
 */
function canonicalLink(value: string): string | null {
  const link = normalizeLink(value);
  if (!link) return null;
  return value === link || `${value}/` === link ? link : null;
}

/** One value against its slot: the tag's shape first, then (for links and numbers) the whitelist. */
export function validateVariable(
  variable: IndiaTemplateVariable,
  raw: unknown,
  resources: readonly IndiaAllowedResource[],
): VariableProblemCode | null {
  if (typeof raw !== "string" && typeof raw !== "number") return "variable_type_mismatch";
  const value = typeof raw === "number" ? (Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : "") : raw;
  if (value === "") return typeof raw === "number" ? "variable_type_mismatch" : "variable_empty";
  if (CONTROL.test(value)) return "variable_control_characters";
  if (codePoints(value) > variable.maxLength) return "variable_too_long";
  switch (variable.tag) {
    case "numeric":
      return /^[0-9]+$/.test(value) ? null : "variable_type_mismatch";
    case "alphanumeric":
      // Letters and numbers (and an ID's or a name's spacing); never a link, an address or a domain.
      return ALPHANUMERIC.test(value) && !LINK_LIKE.test(value) ? null : "variable_type_mismatch";
    case "email":
      return EMAIL.test(value) ? null : "variable_type_mismatch";
    case "url": {
      const link = canonicalLink(value);
      if (!link) return "variable_type_mismatch";
      return linkAllowed(link, ["url", "url_domain"], resources) ? null : "resource_not_whitelisted";
    }
    case "urlott": {
      const link = canonicalLink(value);
      if (!link) return "variable_type_mismatch";
      return linkAllowed(link, ["ott_link", "apk_link"], resources) ? null : "resource_not_whitelisted";
    }
    case "cbn": {
      const number = normalizeCallbackNumber(value);
      if (!number) return "variable_type_mismatch";
      return resources.some((resource) => resource.kind === "callback_number" && resource.normalizedValue === number) ? null : "resource_not_whitelisted";
    }
  }
}

export type RenderResult =
  | { readonly ok: true; readonly body: string; readonly problems: readonly [] }
  | { readonly ok: false; readonly body: null; readonly problems: readonly VariableProblem[] };

/**
 * The message, rendered from the registered structure: every declared value validated against its
 * slot, then placed; the fixed text exactly as registered. Values for slots the template does not
 * have are refused, not ignored -- a caller sending them believes the template says something it
 * does not.
 */
export function renderTemplate(
  definition: Pick<IndiaTemplateDefinition, "ast" | "variables">,
  values: Readonly<Record<string, unknown>>,
  resources: readonly IndiaAllowedResource[],
): RenderResult {
  const problems: VariableProblem[] = [];
  const declared = new Map(definition.variables.map((variable) => [variable.key, variable]));
  for (const key of Object.keys(values)) {
    if (!declared.has(key)) problems.push({ variable: key.slice(0, 40), code: "variable_unknown" });
  }
  for (const variable of definition.variables) {
    if (!Object.hasOwn(values, variable.key) || values[variable.key] === null || values[variable.key] === undefined) {
      problems.push({ variable: variable.key, code: "variable_missing" });
      continue;
    }
    const problem = validateVariable(variable, values[variable.key], resources);
    if (problem) problems.push({ variable: variable.key, code: problem });
  }
  if (problems.length > 0) return { ok: false, body: null, problems };
  let body = "";
  for (const segment of definition.ast.segments) {
    if (segment.type === "fixed") body += segment.value;
    else {
      const value = values[segment.key];
      body += typeof value === "number" ? String(value) : (value as string);
    }
  }
  return { ok: true, body, problems: [] };
}

// ---------------------------------------------------------------------------------------------
// Category
// ---------------------------------------------------------------------------------------------

export type CategoryCompatibility = "compatible" | "incompatible" | "needs_configuration";

/**
 * Whether a send's stated purpose fits the category its template was registered in. The template's
 * registered category is the legal fact (and a mixed message is promotional: the registration
 * decides, never a classifier); the purpose is the business's intent, checked against it so a
 * marketing text cannot ride a transactional template, nor a service message a transactional one
 * (a transactional message carrying service information is a service message, 2025 amendment).
 * An unstated purpose takes the template's category.
 */
export function categoryCompatibility(purpose: MessagingPurpose, category: IndiaTemplateCategory): CategoryCompatibility {
  if (purpose === "unknown") return "compatible";
  const promotionalIntent = purpose === "marketing" || purpose === "promotional";
  switch (category) {
    case "promotional":
      return promotionalIntent ? "compatible" : "incompatible";
    case "service_implicit":
    case "service_explicit":
      return ["service", "customer_support", "conversational", "security"].includes(purpose) ? "compatible"
        : purpose === "otp" || purpose === "transactional" ? "needs_configuration" : "incompatible";
    case "transactional":
      return ["transactional", "otp", "security"].includes(purpose) ? "compatible" : "incompatible";
    case "government":
      return promotionalIntent ? "incompatible" : "compatible";
  }
}

/** The Header category a template category is sent under (the recipient-visible -P/-S/-T/-G). */
export function headerCategoryFor(category: IndiaTemplateCategory): "promotional" | "service" | "transactional" | "government" {
  return category === "service_implicit" || category === "service_explicit" ? "service" : category;
}
