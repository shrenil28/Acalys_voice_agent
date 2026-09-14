/**
 * Turns one chunk of model text into the text a voice provider is asked to speak.
 *
 * Applied per chunk, after the chunker has decided the boundaries, and it never splits or merges a
 * chunk. What history commits is the chunk's SOURCE text; this output only reaches the voice (and
 * the TTS cache key), so improving a formatter can never rewrite what a conversation said.
 *
 * The pipeline follows Vapi's documented order. Structural steps (markup, asterisks, quotes,
 * dashes, newlines, colons) apply in every language; the steps that render words (acronyms,
 * currency, emails, dates, times, units, phone numbers, numbers) are English and apply only when
 * the voice language is English or unset.
 */

export const FORMATTER_NAMES = [
  "markdown", "asterisk", "quote", "dash", "newline", "colon", "acronym", "dollarAmount", "email",
  "date", "time", "distance", "unit", "percentage", "phoneNumber", "number", "stripAsterisk",
] as const;
export type FormatterName = (typeof FORMATTER_NAMES)[number];

/** Vapi's `numberToDigitsCutoff` default. */
export const DEFAULT_NUMBER_TO_DIGITS_CUTOFF = 2025;

export const REGEX_OPTION_TYPES = ["ignore-case", "whole-word", "multi-line"] as const;

export type Replacement =
  | { type: "exact"; key: string; value: string; replaceAllEnabled?: boolean }
  | { type: "regex"; regex: string; value: string; options?: ReadonlyArray<{ type: (typeof REGEX_OPTION_TYPES)[number]; enabled: boolean }> };

export type FormatPlan = {
  enabled: boolean;
  numberToDigitsCutoff: number;
  replacements: readonly Replacement[];
  /** Undefined means every formatter; a list means only those (angle-bracket removal always runs). */
  formattersEnabled?: readonly FormatterName[];
};

export const DEFAULT_FORMAT_PLAN: FormatPlan = {
  enabled: true,
  numberToDigitsCutoff: DEFAULT_NUMBER_TO_DIGITS_CUTOFF,
  replacements: [],
};

export const MAX_REPLACEMENTS = 20;
export const MAX_REPLACEMENT_PATTERN_LENGTH = 500;

/**
 * Why a customer regex replacement may not run on a live call, or null when it may.
 *
 * JavaScript regular expressions have no timeout, so a catastrophically backtracking pattern could
 * stall a worker mid-sentence. The bound is layered: patterns are short and must compile, the
 * common super-linear shapes (a quantified group that itself ends in a quantifier) are refused,
 * and at runtime every chunk is at most 400 characters. This is a heuristic, not a proof.
 */
export function replacementRegexIssue(pattern: string): string | null {
  if (pattern.length === 0) return "The pattern is empty.";
  if (pattern.length > MAX_REPLACEMENT_PATTERN_LENGTH) {
    return `The pattern exceeds ${MAX_REPLACEMENT_PATTERN_LENGTH} characters.`;
  }
  try {
    new RegExp(pattern, "gu");
  } catch {
    return "The pattern is not a valid regular expression.";
  }
  // A group holding an unbounded quantifier anywhere, itself repeated: (a+)+, (a*)*, (\w+\s?)* ...
  // Bounded counts inside a group, like (\d{3}), are fine; so is a quantified group of literals.
  if (/\((?:[^()\\]|\\.)*(?:[+*]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/.test(pattern)) {
    return "The pattern nests quantifiers, which can take exponential time.";
  }
  if (/\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)(?:[+*]|\{\d+,\d*\})/.test(pattern)) {
    return "The pattern repeats an alternation, which can take exponential time.";
  }
  return null;
}

export function formatSpeakable(
  source: string,
  plan: FormatPlan = DEFAULT_FORMAT_PLAN,
  context: { language?: string } = {},
): string {
  // Model-injected markup is never forwarded to a provider, even with formatting disabled: an
  // arbitrary SSML tag in model output is a way to make a voice do something nobody configured.
  let text = removeAngleBracketContent(source);
  if (!plan.enabled) return collapse(text);

  const on = (name: FormatterName) => plan.formattersEnabled === undefined || plan.formattersEnabled.includes(name);
  const english = !context.language || /^en\b/i.test(context.language);

  if (on("markdown")) text = removeMarkdownSymbols(text);
  if (on("asterisk")) text = text.replace(/\*\*[^*\n]+\*\*|\*[^*\n]+\*/g, " ");
  if (on("quote")) text = text.replace(/[“”"]/g, "").replace(/[‘’]/g, "'");
  if (on("dash")) text = text.replace(/\s*[—–]\s*/g, ", ").replace(/\s+-\s+/g, ", ");
  if (on("newline")) text = text.replace(/([.!?])?\s*\n[\s\n]*/g, (_match, end: string | undefined) => (end ? `${end} ` : ". "));
  if (on("colon")) text = replaceColons(text);
  if (english) {
    if (on("acronym")) text = text.replace(ACRONYM_PATTERN, (match) => match.toLowerCase());
    if (on("dollarAmount")) text = formatDollarAmounts(text);
    if (on("email")) text = text.replace(EMAIL_PATTERN, (match) => match.replace(/@/g, " at ").replace(/\./g, " dot "));
    if (on("date")) text = formatDates(text);
    if (on("time")) text = formatTimes(text);
    if (on("distance")) text = formatUnits(text, DISTANCE_UNITS);
    if (on("unit")) text = formatUnits(text, OTHER_UNITS);
    if (on("percentage")) text = text.replace(/(\d+(?:\.\d+)?)\s?%/g, "$1 percent");
    if (on("phoneNumber")) text = formatPhoneNumbers(text);
    if (on("number")) text = formatNumbers(text, plan.numberToDigitsCutoff);
  }
  if (on("stripAsterisk")) text = text.replace(/\*/g, "");
  text = collapse(text);
  for (const replacement of plan.replacements.slice(0, MAX_REPLACEMENTS)) text = applyReplacement(text, replacement);
  return collapse(text);
}

function collapse(text: string): string {
  return text.replace(/[ \t]+/g, " ").replace(/ ([,.!?;])/g, "$1").trim();
}

/** Keeps the three documented speech controls: `<break …/>`, `<spell>…</spell>` and `<<…>>`. */
function removeAngleBracketContent(text: string): string {
  return text.replace(/<<[^<>]*>>|<\/?spell\s*>|<break\b[^<>]*\/?>|<[^<>]*>/gi, (match) =>
    /^<<|^<\/?spell|^<break\b/i.test(match) ? match : " ");
}

function removeMarkdownSymbols(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((?:[^()\s]+)\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/[_`~]/g, "");
}

function replaceColons(text: string): string {
  return text.replace(/:/g, (match, offset: number, whole: string) => {
    const before = whole[offset - 1] ?? "";
    const after = whole[offset + 1] ?? "";
    if (/\d/.test(before) && /\d/.test(after)) return match; // a time, owned by the time formatter
    if (whole.startsWith("//", offset + 1)) return match; // a URL scheme
    return ".";
  });
}

const ACRONYM_PATTERN = /\b(?:NASA|NATO|UNESCO|UNICEF|FIFA|OPEC|NAFTA|ASAP|SCUBA|LASER|RADAR|SONAR|COVID|GIF|JPEG|PIN)\b/g;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g;

function formatDollarAmounts(text: string): string {
  return text.replace(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?![\d.,]*\d)/g, (_match, whole: string, fraction: string | undefined) => {
    const dollars = Number(whole.replace(/,/g, ""));
    const cents = fraction === undefined ? 0 : Number(fraction.padEnd(2, "0"));
    const dollarWords = `${integerToWords(dollars)} ${dollars === 1 ? "dollar" : "dollars"}`;
    if (cents === 0) return dollarWords;
    return `${dollarWords} and ${integerToWords(cents)} ${cents === 1 ? "cent" : "cents"}`;
  });
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function spokenDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1) return null; // 2023-02-30 is not a date
  return `${WEEKDAYS[date.getUTCDay()]}, ${MONTHS[month - 1]} ${day}, ${year}`;
}

function formatDates(text: string): string {
  return text
    .replace(/\b(\d{4})[-/ ](\d{1,2})[-/ ](\d{1,2})\b/g, (match, y: string, m: string, d: string) =>
      spokenDate(Number(y), Number(m), Number(d)) ?? match)
    .replace(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g, (match, m: string, d: string, y: string) =>
      spokenDate(Number(y), Number(m), Number(d)) ?? match);
}

function formatTimes(text: string): string {
  return text.replace(/\b([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\b/g, (_match, hour: string, minute: string) => {
    const h = String(Number(hour));
    if (minute === "00") return h;
    return minute.startsWith("0") ? `${h} oh ${minute[1]}` : `${h} ${minute}`;
  });
}

type UnitTable = ReadonlyArray<readonly [pattern: string, singular: string, plural: string]>;
const DISTANCE_UNITS: UnitTable = [
  ["km", "kilometer", "kilometers"], ["mi", "mile", "miles"], ["ft", "foot", "feet"],
  ["yd", "yard", "yards"], ["cm", "centimeter", "centimeters"], ["mm", "millimeter", "millimeters"],
];
const OTHER_UNITS: UnitTable = [
  ["km/h", "kilometer per hour", "kilometers per hour"], ["mph", "mile per hour", "miles per hour"],
  ["kg", "kilogram", "kilograms"], ["lbs", "pound", "pounds"], ["lb", "pound", "pounds"],
  ["oz", "ounce", "ounces"], ["ml", "milliliter", "milliliters"], ["°C", "degree Celsius", "degrees Celsius"],
  ["°F", "degree Fahrenheit", "degrees Fahrenheit"], ["GB", "gigabyte", "gigabytes"], ["MB", "megabyte", "megabytes"],
];

function formatUnits(text: string, units: UnitTable): string {
  for (const [unit, singular, plural] of units) {
    const escaped = unit.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    const pattern = new RegExp(`(\\d+(?:\\.\\d+)?)\\s?${escaped}(?![A-Za-z])`, "g");
    text = text.replace(pattern, (_match, amount: string) => `${amount} ${Number(amount) === 1 ? singular : plural}`);
  }
  return text;
}

function formatPhoneNumbers(text: string): string {
  return text.replace(/(?<![\d$])(?:\+?1[\s.-]?)?\(?(\d{3})\)?[\s.-](\d{3})[\s.-](\d{4})(?!\d)/g, (_match, a: string, b: string, c: string) =>
    [a, b, c].map((group) => group.split("").join(" ")).join(", "));
}

function formatNumbers(text: string, cutoff: number): string {
  return text.replace(/(?<![\w.,])(-)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![\w]|[.,]\d)/g, (match, minus: string | undefined, whole: string, fraction: string | undefined) => {
    const grouped = whole.includes(",");
    const digits = whole.replace(/,/g, "");
    if (digits.length > 15) return spellDigits(digits) + (fraction ? ` point ${spellDigits(fraction)}` : "");
    const value = Number(digits);
    let words: string;
    if (!grouped && fraction === undefined && (digits.length > 1 && digits.startsWith("0"))) {
      words = spellDigits(digits); // an identifier such as 007 or 0421
    } else if (!grouped && fraction === undefined && value > cutoff) {
      words = spellDigits(digits); // past the cutoff: read as digits, like an order number
    } else if (!grouped && fraction === undefined && value >= 1100 && value <= 9999) {
      words = pairedYearStyle(value);
    } else {
      words = integerToWords(value);
    }
    if (fraction !== undefined) words += ` point ${fraction.split("").map((d) => ONES[Number(d)]).join(" ")}`;
    void match;
    return minus ? `minus ${words}` : words;
  });
}

function spellDigits(digits: string): string {
  return digits.split("").join(" ");
}

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES: ReadonlyArray<readonly [number, string]> = [[1e12, "trillion"], [1e9, "billion"], [1e6, "million"], [1e3, "thousand"]];

function belowHundred(value: number): string {
  if (value < 20) return ONES[value]!;
  const tens = TENS[Math.floor(value / 10)]!;
  return value % 10 === 0 ? tens : `${tens} ${ONES[value % 10]}`;
}

function belowThousand(value: number): string {
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  if (hundreds === 0) return belowHundred(rest);
  return rest === 0 ? `${ONES[hundreds]} hundred` : `${ONES[hundreds]} hundred ${belowHundred(rest)}`;
}

/** English words for a non-negative integer below one quadrillion, without "and". */
export function integerToWords(value: number): string {
  if (value === 0) return "zero";
  const parts: string[] = [];
  let rest = value;
  for (const [scale, name] of SCALES) {
    if (rest >= scale) {
      parts.push(`${belowThousand(Math.floor(rest / scale))} ${name}`);
      rest %= scale;
    }
  }
  if (rest > 0) parts.push(belowThousand(rest));
  return parts.join(" ");
}

/** 1200 "twelve hundred", 1999 "nineteen ninety nine", 2025 "twenty twenty five", 1905 "nineteen oh five". */
function pairedYearStyle(value: number): string {
  if (value % 1000 === 0 || (value >= 2000 && value < 2010)) return integerToWords(value);
  const high = Math.floor(value / 100);
  const low = value % 100;
  if (low === 0) return `${belowHundred(high)} hundred`;
  return `${belowHundred(high)} ${low < 10 ? `oh ${ONES[low]}` : belowHundred(low)}`;
}

function applyReplacement(text: string, replacement: Replacement): string {
  if (replacement.type === "exact") {
    if (!replacement.key) return text;
    if (replacement.replaceAllEnabled) return text.split(replacement.key).join(replacement.value);
    const at = text.indexOf(replacement.key);
    return at < 0 ? text : text.slice(0, at) + replacement.value + text.slice(at + replacement.key.length);
  }
  if (replacementRegexIssue(replacement.regex)) return text; // refused at publish; never run if it slipped past
  const enabled = new Set((replacement.options ?? []).filter((option) => option.enabled).map((option) => option.type));
  const pattern = enabled.has("whole-word") ? `\\b(?:${replacement.regex})\\b` : replacement.regex;
  const flags = `gu${enabled.has("ignore-case") ? "i" : ""}${enabled.has("multi-line") ? "m" : ""}`;
  const result = text.replace(new RegExp(pattern, flags), replacement.value);
  // A replacement that balloons a chunk is dropped rather than sent to a voice provider.
  return result.length > text.length * 2 + 256 ? text : result;
}
