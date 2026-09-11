/**
 * A linear-time regular expression engine, for patterns Acalys did not write.
 *
 * ## Why this exists at all
 *
 * Structured Outputs let a customer supply a regular expression that a background worker then
 * runs over call transcripts. JavaScript's own `RegExp` is a backtracking engine: on patterns
 * as ordinary-looking as `(a+)+$` it takes exponential time, so one saved definition could pin
 * a worker CPU forever and take every other organization's analysis down with it. That is not
 * a hypothetical -- it is the standard ReDoS shape, and the input here is customer conversation
 * text whose contents nobody controls.
 *
 * The reference platform answers this by specifying RE2 syntax, whose defining property is that
 * matching is O(input x program) with no backtracking. This is an RE2-compatible engine built on
 * the same principle: a Thompson NFA simulated by a Pike VM, which walks every alternative in
 * lockstep instead of trying one and unwinding.
 *
 * The alternatives were considered and rejected:
 *
 *   - the `re2` native addon: a node-gyp build in every image, for one feature;
 *   - JS `RegExp` with a timeout: a timeout cannot interrupt a synchronous regex, so it would
 *     need a worker thread per execution and would still burn a core until it was killed;
 *   - JS `RegExp` with "dangerous pattern" heuristics: those are heuristics, and the failure
 *     mode is silent.
 *
 * ## What it guarantees
 *
 * - Matching is linear in (code points x compiled program size). No input causes backtracking.
 * - Unsupported constructs are REFUSED AT COMPILE TIME with a named reason, never silently
 *   reinterpreted. A pattern that compiles here means what RE2 says it means.
 * - Every bound is explicit and checked: pattern length, program size, repetition counts.
 *
 * ## What it deliberately does not support
 *
 * Lookahead, lookbehind, backreferences, atomic groups, recursion and conditionals. All of
 * these are absent from RE2 *because* they are what make linear-time matching impossible. A
 * pattern using one is rejected rather than approximated.
 *
 * Semantics are leftmost-first (PCRE-compatible submatch rules, which is RE2's default for
 * capture groups), so alternation order and greediness behave exactly as an author expects.
 */

/** Vapi documents a 1000-character ceiling on the pattern itself. */
export const MAX_PATTERN_LENGTH = 1_000;
/** Compiled instructions. Bounds what `{n,m}` expansion can cost in memory and per-step work. */
export const MAX_PROGRAM_SIZE = 20_000;
/** Largest bounded-repetition count. RE2 uses 1000; matching it keeps compatible patterns compiling. */
export const MAX_REPEAT = 1_000;
/** Capture groups, including the implicit whole-match group 0. */
export const MAX_CAPTURE_GROUPS = 64;

export type RegexCompileFailure =
  | "empty_pattern"
  | "pattern_too_long"
  | "unbalanced_parenthesis"
  | "unbalanced_bracket"
  | "trailing_backslash"
  | "invalid_escape"
  | "invalid_character_class"
  | "invalid_repetition"
  | "repetition_too_large"
  | "nothing_to_repeat"
  | "double_repetition"
  | "program_too_large"
  | "too_many_groups"
  | "duplicate_group_name"
  | "invalid_group_name"
  | "unsupported_lookaround"
  | "unsupported_backreference"
  | "unsupported_construct"
  | "invalid_flags"
  | "invalid_literal_form";

/**
 * A compile failure with a STABLE reason code.
 *
 * The code is what an API error and a metric label carry. The message is for a human reading a
 * validation response and never quotes anything beyond the construct at fault.
 */
export class RegexCompileError extends Error {
  constructor(readonly reason: RegexCompileFailure, message: string, readonly index?: number) {
    super(message);
    this.name = "RegexCompileError";
  }
}

export type RegexFlags = {
  /** Case-insensitive. */
  readonly ignoreCase: boolean;
  /** `^`/`$` also match at line boundaries. */
  readonly multiline: boolean;
  /** `.` also matches a newline. */
  readonly dotAll: boolean;
  /** Find every match rather than the first. Affects execution, never matching. */
  readonly global: boolean;
};

export type RegexMatch = {
  /** The whole matched text. */
  readonly match: string;
  /** Code-point index of the match start, within the input. */
  readonly index: number;
  /**
   * Capture groups by number, group 1 first. `undefined` for a group that did not participate,
   * which is deliberately distinct from a group that matched the empty string.
   */
  readonly groups: readonly (string | undefined)[];
  readonly named: Readonly<Record<string, string | undefined>>;
};

/* ------------------------------------------------------------------------------------- */
/* Pattern source: `/body/flags` literal form, or a raw pattern                            */
/* ------------------------------------------------------------------------------------- */

export type ParsedRegexLiteral = {
  readonly source: string;
  readonly flags: RegexFlags;
};

const SUPPORTED_FLAGS = new Set(["i", "m", "s", "g"]);

/**
 * Split a customer-supplied pattern into body and flags.
 *
 * Both forms the reference platform documents are accepted: a raw pattern (`\d+`) and a regex
 * literal (`/\d+/gi`). The literal form is only recognised when there is a genuine closing
 * delimiter, so a raw pattern that merely begins with a slash (a URL path, say) is still read
 * as a raw pattern rather than silently losing its last segment.
 */
export function parseRegexSource(input: string): ParsedRegexLiteral {
  const flags: { i: boolean; m: boolean; s: boolean; g: boolean } = { i: false, m: false, s: false, g: false };

  if (input.length >= 2 && input.startsWith("/")) {
    // The LAST unescaped slash closes the literal, so `/a\/b/i` keeps its escaped slash.
    let closing = -1;
    for (let index = input.length - 1; index > 0; index -= 1) {
      if (input[index] !== "/") continue;
      let backslashes = 0;
      for (let scan = index - 1; scan > 0 && input[scan] === "\\"; scan -= 1) backslashes += 1;
      if (backslashes % 2 === 0) { closing = index; break; }
    }
    if (closing > 0 && isFlagRun(input.slice(closing + 1))) {
      /**
       * The literal form is only recognised when what follows the closing delimiter is a
       * flag run and nothing else.
       *
       * The ambiguity is real and unavoidable: `/orders/[0-9]+` is a perfectly ordinary raw
       * pattern for a URL path, and reading its trailing segment as flags would silently drop
       * it. Requiring the trailing characters to be supported flag letters, distinct, and at
       * most one of each resolves every realistic case in favour of not corrupting a pattern.
       * `/users/admin` therefore stays a raw pattern, while `/\d+/gi` is a literal.
       */
      for (const flag of input.slice(closing + 1)) flags[flag as "i" | "m" | "s" | "g"] = true;
      const body = input.slice(1, closing);
      if (body.length === 0) throw new RegexCompileError("empty_pattern", "A regular expression literal cannot be empty.");
      return { source: body, flags: toFlags(flags) };
    }
  }

  return { source: input, flags: toFlags(flags) };
}

/** Whether a trailing run is unambiguously a flag list: supported letters, each at most once. */
function isFlagRun(trailing: string): boolean {
  if (trailing.length > SUPPORTED_FLAGS.size) return false;
  const seen = new Set<string>();
  for (const flag of trailing) {
    if (!SUPPORTED_FLAGS.has(flag) || seen.has(flag)) return false;
    seen.add(flag);
  }
  return true;
}

function toFlags(raw: { i: boolean; m: boolean; s: boolean; g: boolean }): RegexFlags {
  return { ignoreCase: raw.i, multiline: raw.m, dotAll: raw.s, global: raw.g };
}

/* ------------------------------------------------------------------------------------- */
/* AST                                                                                     */
/* ------------------------------------------------------------------------------------- */

type ClassRange = { readonly from: number; readonly to: number };

type Node =
  | { readonly kind: "empty" }
  | { readonly kind: "literal"; readonly code: number }
  | { readonly kind: "class"; readonly negated: boolean; readonly ranges: readonly ClassRange[] }
  | { readonly kind: "any" }
  | { readonly kind: "assert"; readonly assertion: "begin" | "end" | "wordBoundary" | "notWordBoundary" }
  | { readonly kind: "concat"; readonly parts: readonly Node[] }
  | { readonly kind: "alternate"; readonly options: readonly Node[] }
  | { readonly kind: "repeat"; readonly node: Node; readonly min: number; readonly max: number; readonly greedy: boolean }
  | { readonly kind: "group"; readonly node: Node; readonly index: number | null; readonly name: string | null };

/* ------------------------------------------------------------------------------------- */
/* Parser                                                                                  */
/* ------------------------------------------------------------------------------------- */

const DIGIT_RANGES: ClassRange[] = [{ from: 0x30, to: 0x39 }];
const WORD_RANGES: ClassRange[] = [
  { from: 0x30, to: 0x39 }, { from: 0x41, to: 0x5a }, { from: 0x5f, to: 0x5f }, { from: 0x61, to: 0x7a },
];
const SPACE_RANGES: ClassRange[] = [
  { from: 0x09, to: 0x0d }, { from: 0x20, to: 0x20 }, { from: 0x85, to: 0x85 }, { from: 0xa0, to: 0xa0 },
  { from: 0x1680, to: 0x1680 }, { from: 0x2000, to: 0x200a }, { from: 0x2028, to: 0x2029 },
  { from: 0x202f, to: 0x202f }, { from: 0x205f, to: 0x205f }, { from: 0x3000, to: 0x3000 },
];

/** POSIX classes RE2 supports inside `[...]`. */
const POSIX_CLASSES: Record<string, ClassRange[]> = {
  alpha: [{ from: 0x41, to: 0x5a }, { from: 0x61, to: 0x7a }],
  digit: DIGIT_RANGES,
  alnum: [{ from: 0x30, to: 0x39 }, { from: 0x41, to: 0x5a }, { from: 0x61, to: 0x7a }],
  space: SPACE_RANGES,
  upper: [{ from: 0x41, to: 0x5a }],
  lower: [{ from: 0x61, to: 0x7a }],
  punct: [{ from: 0x21, to: 0x2f }, { from: 0x3a, to: 0x40 }, { from: 0x5b, to: 0x60 }, { from: 0x7b, to: 0x7e }],
  word: WORD_RANGES,
  xdigit: [{ from: 0x30, to: 0x39 }, { from: 0x41, to: 0x46 }, { from: 0x61, to: 0x66 }],
  blank: [{ from: 0x09, to: 0x09 }, { from: 0x20, to: 0x20 }],
  cntrl: [{ from: 0x00, to: 0x1f }, { from: 0x7f, to: 0x7f }],
  graph: [{ from: 0x21, to: 0x7e }],
  print: [{ from: 0x20, to: 0x7e }],
};

const MAX_CODE_POINT = 0x10ffff;

class Parser {
  private index = 0;
  private groupIndex = 0;
  private readonly names = new Set<string>();
  private readonly chars: number[];

  constructor(private readonly source: string) {
    this.chars = Array.from(source, (character) => character.codePointAt(0)!);
  }

  get groupCount(): number {
    return this.groupIndex;
  }

  get groupNames(): ReadonlyMap<string, number> {
    return this.nameToIndex;
  }

  private readonly nameToIndex = new Map<string, number>();

  parse(): Node {
    const node = this.parseAlternate();
    if (this.index < this.chars.length) {
      // The only way to stop early is an unmatched ')'.
      throw new RegexCompileError("unbalanced_parenthesis", "Unmatched ')' in regular expression.", this.index);
    }
    return node;
  }

  private peek(): number | undefined {
    return this.chars[this.index];
  }

  private next(): number {
    const code = this.chars[this.index];
    if (code === undefined) throw new RegexCompileError("unsupported_construct", "Unexpected end of pattern.", this.index);
    this.index += 1;
    return code;
  }

  private eat(character: string): boolean {
    if (this.chars[this.index] === character.codePointAt(0)) {
      this.index += 1;
      return true;
    }
    return false;
  }

  private parseAlternate(): Node {
    const options: Node[] = [this.parseConcat()];
    while (this.eat("|")) options.push(this.parseConcat());
    return options.length === 1 ? options[0]! : { kind: "alternate", options };
  }

  private parseConcat(): Node {
    const parts: Node[] = [];
    while (this.index < this.chars.length) {
      const code = this.peek()!;
      if (code === 0x7c /* | */ || code === 0x29 /* ) */) break;
      parts.push(this.parseRepeat());
    }
    if (parts.length === 0) return { kind: "empty" };
    return parts.length === 1 ? parts[0]! : { kind: "concat", parts };
  }

  private parseRepeat(): Node {
    const atomStart = this.index;
    const atom = this.parseAtom();
    let node = atom;
    let repeated = false;

    for (;;) {
      const code = this.peek();
      if (code === undefined) break;

      let min: number;
      let max: number;
      if (code === 0x2a /* * */) { this.index += 1; min = 0; max = Infinity; }
      else if (code === 0x2b /* + */) { this.index += 1; min = 1; max = Infinity; }
      else if (code === 0x3f /* ? */) { this.index += 1; min = 0; max = 1; }
      else if (code === 0x7b /* { */) {
        const bounds = this.tryParseBounds();
        if (!bounds) break;
        min = bounds.min;
        max = bounds.max;
      } else break;

      if (repeated) {
        /**
         * `a**` is refused rather than reinterpreted.
         *
         * RE2 rejects a double repeat, and the construct is always a mistake: in a backtracking
         * engine it is also the classic catastrophic shape. Accepting it and quietly treating
         * the second operator as redundant would make a pattern mean something its author did
         * not write.
         */
        throw new RegexCompileError("double_repetition", "A repetition operator cannot be applied twice in a row.", this.index);
      }
      if (isAssertion(atom)) {
        throw new RegexCompileError("nothing_to_repeat", "A repetition operator has nothing to repeat.", atomStart);
      }

      const greedy = !this.eat("?");
      node = { kind: "repeat", node, min, max, greedy };
      repeated = true;
    }

    return node;
  }

  /** `{n}`, `{n,}`, `{n,m}` — or not a repetition at all, in which case `{` is a literal. */
  private tryParseBounds(): { min: number; max: number } | null {
    const start = this.index;
    this.index += 1; // consume '{'
    let digits = "";
    while (this.index < this.chars.length && isDigit(this.chars[this.index]!)) {
      digits += String.fromCodePoint(this.chars[this.index]!);
      this.index += 1;
    }
    if (digits.length === 0) {
      // RE2 treats a `{` that begins no valid repetition as a literal brace.
      this.index = start;
      return null;
    }
    let min = Number(digits);
    let max = min;
    if (this.eat(",")) {
      let upper = "";
      while (this.index < this.chars.length && isDigit(this.chars[this.index]!)) {
        upper += String.fromCodePoint(this.chars[this.index]!);
        this.index += 1;
      }
      max = upper.length === 0 ? Infinity : Number(upper);
    }
    if (!this.eat("}")) {
      this.index = start;
      return null;
    }
    if (min > MAX_REPEAT || (max !== Infinity && max > MAX_REPEAT)) {
      throw new RegexCompileError(
        "repetition_too_large",
        `A bounded repetition may not exceed ${MAX_REPEAT}.`,
        start,
      );
    }
    if (max < min) {
      throw new RegexCompileError("invalid_repetition", "A repetition's upper bound is below its lower bound.", start);
    }
    return { min, max };
  }

  private parseAtom(): Node {
    const code = this.next();

    switch (code) {
      case 0x28 /* ( */: return this.parseGroup();
      case 0x5b /* [ */: return this.parseClass();
      case 0x2e /* . */: return { kind: "any" };
      case 0x5e /* ^ */: return { kind: "assert", assertion: "begin" };
      case 0x24 /* $ */: return { kind: "assert", assertion: "end" };
      case 0x5c /* \ */: return this.parseEscape();
      case 0x2a /* * */:
      case 0x2b /* + */:
      case 0x3f /* ? */:
        throw new RegexCompileError("nothing_to_repeat", "A repetition operator has nothing to repeat.", this.index - 1);
      case 0x29 /* ) */:
        throw new RegexCompileError("unbalanced_parenthesis", "Unmatched ')' in regular expression.", this.index - 1);
      default:
        return { kind: "literal", code };
    }
  }

  private parseGroup(): Node {
    // `(?` introduces a group modifier. Everything RE2 refuses is refused here BY NAME, so a
    // customer is told which construct is unsupported rather than getting a parse error.
    if (this.eat("?")) {
      const marker = this.peek();
      if (marker === undefined) {
        throw new RegexCompileError("unsupported_construct", "Unterminated group modifier.", this.index);
      }
      if (marker === 0x3a /* : */) {
        this.index += 1;
        const inner = this.parseAlternate();
        this.expectClose();
        return { kind: "group", node: inner, index: null, name: null };
      }
      if (marker === 0x3d /* = */ || marker === 0x21 /* ! */) {
        throw new RegexCompileError(
          "unsupported_lookaround",
          "Lookahead is not supported. Acalys runs RE2-compatible patterns, which exclude lookaround so that matching cannot backtrack.",
          this.index,
        );
      }
      if (marker === 0x3c /* < */) {
        const after = this.chars[this.index + 1];
        if (after === 0x3d /* = */ || after === 0x21 /* ! */) {
          throw new RegexCompileError(
            "unsupported_lookaround",
            "Lookbehind is not supported. Acalys runs RE2-compatible patterns, which exclude lookaround so that matching cannot backtrack.",
            this.index,
          );
        }
        this.index += 1; // consume '<'
        return this.parseNamedGroup(0x3e /* > */);
      }
      if (marker === 0x50 /* P */) {
        this.index += 1;
        if (!this.eat("<")) {
          throw new RegexCompileError("unsupported_construct", "Unsupported group modifier after '(?P'.", this.index);
        }
        return this.parseNamedGroup(0x3e /* > */);
      }
      if (marker === 0x3e /* > */) {
        throw new RegexCompileError(
          "unsupported_construct",
          "Atomic groups are not supported. Acalys runs RE2-compatible patterns, which exclude them.",
          this.index,
        );
      }
      throw new RegexCompileError(
        "unsupported_construct",
        "Unsupported group modifier. Acalys supports capturing groups, '(?:' non-capturing groups and named groups.",
        this.index,
      );
    }

    const index = this.claimGroupIndex();
    const inner = this.parseAlternate();
    this.expectClose();
    return { kind: "group", node: inner, index, name: null };
  }

  private parseNamedGroup(terminator: number): Node {
    let name = "";
    while (this.index < this.chars.length && this.chars[this.index] !== terminator) {
      name += String.fromCodePoint(this.chars[this.index]!);
      this.index += 1;
    }
    if (this.chars[this.index] !== terminator) {
      throw new RegexCompileError("invalid_group_name", "Unterminated capture group name.", this.index);
    }
    this.index += 1;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
      throw new RegexCompileError(
        "invalid_group_name",
        "A capture group name must start with a letter or underscore and contain only letters, digits and underscores.",
        this.index,
      );
    }
    if (this.names.has(name)) {
      throw new RegexCompileError("duplicate_group_name", `Capture group name '${name}' is used more than once.`, this.index);
    }
    this.names.add(name);
    const index = this.claimGroupIndex();
    this.nameToIndex.set(name, index);
    const inner = this.parseAlternate();
    this.expectClose();
    return { kind: "group", node: inner, index, name };
  }

  private claimGroupIndex(): number {
    this.groupIndex += 1;
    if (this.groupIndex >= MAX_CAPTURE_GROUPS) {
      throw new RegexCompileError("too_many_groups", `A pattern may contain at most ${MAX_CAPTURE_GROUPS - 1} capture groups.`);
    }
    return this.groupIndex;
  }

  private expectClose(): void {
    if (!this.eat(")")) {
      throw new RegexCompileError("unbalanced_parenthesis", "Unmatched '(' in regular expression.", this.index);
    }
  }

  private parseEscape(): Node {
    if (this.index >= this.chars.length) {
      throw new RegexCompileError("trailing_backslash", "A regular expression cannot end with a trailing backslash.", this.index);
    }
    const code = this.next();
    const character = String.fromCodePoint(code);

    switch (character) {
      case "d": return { kind: "class", negated: false, ranges: DIGIT_RANGES };
      case "D": return { kind: "class", negated: true, ranges: DIGIT_RANGES };
      case "w": return { kind: "class", negated: false, ranges: WORD_RANGES };
      case "W": return { kind: "class", negated: true, ranges: WORD_RANGES };
      case "s": return { kind: "class", negated: false, ranges: SPACE_RANGES };
      case "S": return { kind: "class", negated: true, ranges: SPACE_RANGES };
      case "b": return { kind: "assert", assertion: "wordBoundary" };
      case "B": return { kind: "assert", assertion: "notWordBoundary" };
      case "A": return { kind: "assert", assertion: "begin" };
      case "z": return { kind: "assert", assertion: "end" };
      default: return { kind: "literal", code: this.escapedLiteral(code) };
    }
  }

  /** The literal a `\x` escape denotes, or a refusal for anything RE2 would not accept. */
  private escapedLiteral(code: number): number {
    const character = String.fromCodePoint(code);
    switch (character) {
      case "n": return 0x0a;
      case "r": return 0x0d;
      case "t": return 0x09;
      case "f": return 0x0c;
      case "v": return 0x0b;
      case "0": return 0x00;
      case "a": return 0x07;
      case "x": return this.parseHexEscape();
      default: break;
    }
    if (isDigit(code)) {
      throw new RegexCompileError(
        "unsupported_backreference",
        "Backreferences are not supported. Acalys runs RE2-compatible patterns, which exclude them so that matching cannot backtrack.",
        this.index,
      );
    }
    if (character === "k") {
      throw new RegexCompileError(
        "unsupported_backreference",
        "Named backreferences are not supported. Acalys runs RE2-compatible patterns, which exclude them.",
        this.index,
      );
    }
    if (/[A-Za-z]/.test(character)) {
      // An unknown alphabetic escape is refused rather than treated as the bare letter: `\p` is
      // a Unicode property class in RE2, and silently matching a literal 'p' would be wrong.
      throw new RegexCompileError("invalid_escape", `Unsupported escape sequence '\\${character}'.`, this.index);
    }
    return code;
  }

  private parseHexEscape(): number {
    if (this.eat("{")) {
      let digits = "";
      while (this.index < this.chars.length && this.chars[this.index] !== 0x7d /* } */) {
        digits += String.fromCodePoint(this.chars[this.index]!);
        this.index += 1;
      }
      if (!this.eat("}") || !/^[0-9a-fA-F]{1,6}$/.test(digits)) {
        throw new RegexCompileError("invalid_escape", "Malformed '\\x{...}' escape.", this.index);
      }
      const value = Number.parseInt(digits, 16);
      if (value > MAX_CODE_POINT) throw new RegexCompileError("invalid_escape", "Escaped code point is out of range.", this.index);
      return value;
    }
    let digits = "";
    for (let count = 0; count < 2; count += 1) {
      const code = this.chars[this.index];
      if (code === undefined || !isHexDigit(code)) break;
      digits += String.fromCodePoint(code);
      this.index += 1;
    }
    if (digits.length !== 2) throw new RegexCompileError("invalid_escape", "A '\\x' escape needs two hexadecimal digits.", this.index);
    return Number.parseInt(digits, 16);
  }

  private parseClass(): Node {
    const negated = this.eat("^");
    const ranges: ClassRange[] = [];
    let first = true;

    for (;;) {
      if (this.index >= this.chars.length) {
        throw new RegexCompileError("unbalanced_bracket", "Unterminated character class.", this.index);
      }
      // A ']' immediately after '[' or '[^' is a literal, as in POSIX and RE2.
      if (this.chars[this.index] === 0x5d /* ] */ && !first) {
        this.index += 1;
        break;
      }
      first = false;

      // POSIX class, e.g. [[:digit:]]
      if (this.chars[this.index] === 0x5b /* [ */ && this.chars[this.index + 1] === 0x3a /* : */) {
        const close = this.findPosixClose();
        const name = this.source.slice(0, 0) + rangeToString(this.chars, this.index + 2, close);
        const negatedClass = name.startsWith("^");
        const key = negatedClass ? name.slice(1) : name;
        const posix = POSIX_CLASSES[key];
        if (!posix) {
          throw new RegexCompileError("invalid_character_class", `Unknown POSIX character class '[:${key}:]'.`, this.index);
        }
        this.index = close + 2;
        if (negatedClass) ranges.push(...invertRanges(posix));
        else ranges.push(...posix);
        continue;
      }

      const low = this.parseClassAtom();
      if (Array.isArray(low)) {
        ranges.push(...low);
        continue;
      }

      // A '-' before ']' is a literal dash, not a range.
      if (this.chars[this.index] === 0x2d /* - */ && this.chars[this.index + 1] !== 0x5d /* ] */ && this.index + 1 < this.chars.length) {
        this.index += 1;
        const high = this.parseClassAtom();
        if (Array.isArray(high)) {
          throw new RegexCompileError("invalid_character_class", "A character-class range cannot end at a class escape.", this.index);
        }
        if (high < low) {
          throw new RegexCompileError("invalid_character_class", "A character-class range is reversed.", this.index);
        }
        ranges.push({ from: low, to: high });
        continue;
      }

      ranges.push({ from: low, to: low });
    }

    if (ranges.length === 0) {
      throw new RegexCompileError("invalid_character_class", "A character class must contain at least one character.", this.index);
    }
    return { kind: "class", negated, ranges: normalizeRanges(ranges) };
  }

  private findPosixClose(): number {
    for (let scan = this.index + 2; scan + 1 < this.chars.length; scan += 1) {
      if (this.chars[scan] === 0x3a /* : */ && this.chars[scan + 1] === 0x5d /* ] */) return scan;
    }
    throw new RegexCompileError("invalid_character_class", "Unterminated POSIX character class.", this.index);
  }

  /** One class member: a code point, or the ranges of a `\d`-style class escape. */
  private parseClassAtom(): number | ClassRange[] {
    const code = this.next();
    if (code !== 0x5c /* \ */) return code;
    if (this.index >= this.chars.length) {
      throw new RegexCompileError("trailing_backslash", "A character class cannot end with a trailing backslash.", this.index);
    }
    const escaped = this.next();
    switch (String.fromCodePoint(escaped)) {
      case "d": return DIGIT_RANGES.map((range) => ({ ...range }));
      case "D": return invertRanges(DIGIT_RANGES);
      case "w": return WORD_RANGES.map((range) => ({ ...range }));
      case "W": return invertRanges(WORD_RANGES);
      case "s": return SPACE_RANGES.map((range) => ({ ...range }));
      case "S": return invertRanges(SPACE_RANGES);
      case "b": return 0x08; // inside a class, \b is a backspace, as in RE2
      default: return this.escapedLiteral(escaped);
    }
  }
}

function rangeToString(chars: readonly number[], from: number, to: number): string {
  let out = "";
  for (let index = from; index < to; index += 1) out += String.fromCodePoint(chars[index]!);
  return out;
}

function isAssertion(node: Node): boolean {
  return node.kind === "assert";
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigit(code: number): boolean {
  return isDigit(code) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function normalizeRanges(ranges: readonly ClassRange[]): ClassRange[] {
  const sorted = [...ranges].sort((left, right) => left.from - right.from || left.to - right.to);
  const merged: ClassRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.from <= last.to + 1) {
      if (range.to > last.to) merged[merged.length - 1] = { from: last.from, to: range.to };
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}

function invertRanges(ranges: readonly ClassRange[]): ClassRange[] {
  const normalized = normalizeRanges(ranges);
  const inverted: ClassRange[] = [];
  let cursor = 0;
  for (const range of normalized) {
    if (range.from > cursor) inverted.push({ from: cursor, to: range.from - 1 });
    cursor = Math.max(cursor, range.to + 1);
  }
  if (cursor <= MAX_CODE_POINT) inverted.push({ from: cursor, to: MAX_CODE_POINT });
  return inverted;
}

/* ------------------------------------------------------------------------------------- */
/* Program                                                                                 */
/* ------------------------------------------------------------------------------------- */

type Instruction =
  | { readonly op: "char"; readonly ranges: readonly ClassRange[]; readonly negated: boolean }
  | { readonly op: "any"; readonly dotAll: boolean }
  | { readonly op: "split"; x: number; y: number }
  | { readonly op: "jmp"; target: number }
  | { readonly op: "save"; readonly slot: number }
  | { readonly op: "assert"; readonly assertion: "begin" | "end" | "wordBoundary" | "notWordBoundary" }
  | { readonly op: "match" };

class Compiler {
  readonly program: Instruction[] = [];

  constructor(private readonly flags: RegexFlags) {}

  emit(instruction: Instruction): number {
    if (this.program.length >= MAX_PROGRAM_SIZE) {
      throw new RegexCompileError(
        "program_too_large",
        "This pattern compiles to more instructions than Acalys will execute. Reduce its bounded repetitions.",
      );
    }
    this.program.push(instruction);
    return this.program.length - 1;
  }

  compile(node: Node): void {
    switch (node.kind) {
      case "empty":
        return;
      case "literal": {
        const ranges = this.flags.ignoreCase ? caseInsensitiveRanges(node.code) : [{ from: node.code, to: node.code }];
        this.emit({ op: "char", ranges, negated: false });
        return;
      }
      case "class": {
        const ranges = this.flags.ignoreCase ? caseFoldRanges(node.ranges) : node.ranges;
        this.emit({ op: "char", ranges, negated: node.negated });
        return;
      }
      case "any":
        this.emit({ op: "any", dotAll: this.flags.dotAll });
        return;
      case "assert":
        this.emit({ op: "assert", assertion: node.assertion });
        return;
      case "concat":
        for (const part of node.parts) this.compile(part);
        return;
      case "alternate": {
        //   split L1, L2 ; L1: option-1 ; jmp END ; L2: split L3, L4 ; ... ; END:
        const jumps: number[] = [];
        for (let index = 0; index < node.options.length; index += 1) {
          const last = index === node.options.length - 1;
          if (last) {
            this.compile(node.options[index]!);
            break;
          }
          const split = this.emit({ op: "split", x: 0, y: 0 });
          (this.program[split] as { x: number }).x = this.program.length;
          this.compile(node.options[index]!);
          jumps.push(this.emit({ op: "jmp", target: 0 }));
          (this.program[split] as { y: number }).y = this.program.length;
        }
        for (const jump of jumps) (this.program[jump] as { target: number }).target = this.program.length;
        return;
      }
      case "group": {
        if (node.index === null) {
          this.compile(node.node);
          return;
        }
        this.emit({ op: "save", slot: node.index * 2 });
        this.compile(node.node);
        this.emit({ op: "save", slot: node.index * 2 + 1 });
        return;
      }
      case "repeat":
        this.compileRepeat(node);
        return;
      default: {
        const exhaustive: never = node;
        throw new Error(`Unhandled regular expression node ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  /**
   * Bounded repetition is expanded, unbounded repetition becomes a loop.
   *
   * Expansion is what makes `{n,m}` cost program size rather than runtime state, and
   * `MAX_PROGRAM_SIZE` is what bounds the expansion. `a{1000}{1000}` cannot be written
   * (double repetition is refused), so the expansion cannot be nested into an explosion.
   */
  private compileRepeat(node: Extract<Node, { kind: "repeat" }>): void {
    const { min, max, greedy } = node;

    for (let count = 0; count < min; count += 1) this.compile(node.node);

    if (max === Infinity) {
      if (min > 0) {
        // x+ after the mandatory copies: split back to one more copy, or fall through.
        const split = this.emit({ op: "split", x: 0, y: 0 });
        const bodyStart = this.program.length;
        this.compile(node.node);
        this.emit({ op: "jmp", target: split });
        const after = this.program.length;
        this.setSplit(split, greedy, bodyStart, after);
        return;
      }
      const split = this.emit({ op: "split", x: 0, y: 0 });
      const bodyStart = this.program.length;
      this.compile(node.node);
      this.emit({ op: "jmp", target: split });
      const after = this.program.length;
      this.setSplit(split, greedy, bodyStart, after);
      return;
    }

    const optional = max - min;
    const splits: number[] = [];
    for (let count = 0; count < optional; count += 1) {
      const split = this.emit({ op: "split", x: 0, y: 0 });
      splits.push(split);
      const bodyStart = this.program.length;
      this.compile(node.node);
      this.setSplitStart(split, greedy, bodyStart);
    }
    for (const split of splits) this.setSplitEnd(split, greedy, this.program.length);
  }

  private setSplit(index: number, greedy: boolean, bodyStart: number, after: number): void {
    const instruction = this.program[index] as { x: number; y: number };
    instruction.x = greedy ? bodyStart : after;
    instruction.y = greedy ? after : bodyStart;
  }

  private setSplitStart(index: number, greedy: boolean, bodyStart: number): void {
    const instruction = this.program[index] as { x: number; y: number };
    if (greedy) instruction.x = bodyStart;
    else instruction.y = bodyStart;
  }

  private setSplitEnd(index: number, greedy: boolean, after: number): void {
    const instruction = this.program[index] as { x: number; y: number };
    if (greedy) instruction.y = after;
    else instruction.x = after;
  }
}

/** The code points a case-insensitive literal should accept. */
function caseInsensitiveRanges(code: number): ClassRange[] {
  const character = String.fromCodePoint(code);
  const lower = character.toLowerCase();
  const upper = character.toUpperCase();
  const codes = new Set<number>([code]);
  // Only single-code-point foldings participate: 'ß'.toUpperCase() is "SS", which is a
  // different LENGTH and cannot be represented as a single-character alternative.
  if ([...lower].length === 1) codes.add(lower.codePointAt(0)!);
  if ([...upper].length === 1) codes.add(upper.codePointAt(0)!);
  return normalizeRanges([...codes].map((value) => ({ from: value, to: value })));
}

/**
 * Case-fold a class's ranges.
 *
 * Folding every code point of a huge range would be absurd, so ranges wider than this are left
 * as they are: a class that already spans thousands of code points is not one whose author is
 * relying on ASCII case folding.
 */
const MAX_FOLDABLE_RANGE = 1_024;

function caseFoldRanges(ranges: readonly ClassRange[]): ClassRange[] {
  const folded: ClassRange[] = [...ranges.map((range) => ({ ...range }))];
  for (const range of ranges) {
    if (range.to - range.from > MAX_FOLDABLE_RANGE) continue;
    for (let code = range.from; code <= range.to; code += 1) {
      for (const candidate of caseInsensitiveRanges(code)) folded.push(candidate);
    }
  }
  return normalizeRanges(folded);
}

/* ------------------------------------------------------------------------------------- */
/* Compiled pattern + Pike VM                                                              */
/* ------------------------------------------------------------------------------------- */

export class SafeRegex {
  private constructor(
    readonly source: string,
    readonly flags: RegexFlags,
    private readonly program: readonly Instruction[],
    private readonly groupCount: number,
    private readonly groupNames: ReadonlyMap<string, number>,
  ) {}

  /**
   * Compile a pattern, refusing anything that cannot be matched in linear time.
   *
   * `flags` overrides any flags parsed from a literal form, which is what lets a caller run the
   * same pattern globally (all matches) and non-globally (first match) without re-parsing.
   */
  static compile(pattern: string, overrides: Partial<RegexFlags> = {}): SafeRegex {
    if (typeof pattern !== "string" || pattern.length === 0) {
      throw new RegexCompileError("empty_pattern", "A regular expression cannot be empty.");
    }
    if (pattern.length > MAX_PATTERN_LENGTH) {
      throw new RegexCompileError(
        "pattern_too_long",
        `A regular expression may be at most ${MAX_PATTERN_LENGTH} characters.`,
      );
    }

    const parsed = parseRegexSource(pattern);
    const flags: RegexFlags = { ...parsed.flags, ...overrides };
    const parser = new Parser(parsed.source);
    const ast = parser.parse();

    const compiler = new Compiler(flags);
    compiler.emit({ op: "save", slot: 0 });
    compiler.compile(ast);
    compiler.emit({ op: "save", slot: 1 });
    compiler.emit({ op: "match" });

    return new SafeRegex(parsed.source, flags, compiler.program, parser.groupCount, parser.groupNames);
  }

  test(input: string): boolean {
    return this.firstMatch(input) !== null;
  }

  /** The leftmost match, with leftmost-first submatch semantics. */
  firstMatch(input: string): RegexMatch | null {
    const chars = Array.from(input);
    return this.matchFrom(chars, 0);
  }

  /**
   * Every non-overlapping match, left to right.
   *
   * An empty match advances by one code point, which is what stops `a*` looping forever on a
   * non-matching input while still reporting the empty matches a global search should find.
   */
  allMatches(input: string, limit = 10_000): RegexMatch[] {
    const chars = Array.from(input);
    const matches: RegexMatch[] = [];
    let start = 0;
    while (start <= chars.length && matches.length < limit) {
      const found = this.matchFrom(chars, start);
      if (!found) break;
      matches.push(found);
      const consumed = Array.from(found.match).length;
      start = consumed === 0 ? found.index + 1 : found.index + consumed;
    }
    return matches;
  }

  private matchFrom(chars: readonly string[], from: number): RegexMatch | null {
    const codes = chars.map((character) => character.codePointAt(0)!);
    const slots = (this.groupCount + 1) * 2;

    let current: Thread[] = [];
    let next: Thread[] = [];
    const onList = new Int32Array(this.program.length).fill(-1);
    let matched: number[] | null = null;

    for (let position = from; position <= codes.length; position += 1) {
      /**
       * A new start thread at every position, UNLESS a match has already been found.
       *
       * This is what makes the search leftmost: once any thread has matched, no later starting
       * position may produce a competing answer.
       */
      if (matched === null) {
        const initial = new Array<number>(slots).fill(-1);
        this.addThread(current, this.program.length, onList, position, 0, initial, codes, position);
      }

      if (current.length === 0 && matched !== null) break;
      if (current.length === 0 && matched === null && position === codes.length) break;

      const code = position < codes.length ? codes[position]! : -1;
      next = [];
      const nextOnList = new Int32Array(this.program.length).fill(-1);

      for (let index = 0; index < current.length; index += 1) {
        const thread = current[index]!;
        const instruction = this.program[thread.pc]!;
        switch (instruction.op) {
          case "char": {
            if (code < 0) break;
            if (matchesRanges(instruction.ranges, instruction.negated, code)) {
              this.addThread(next, this.program.length, nextOnList, position + 1, thread.pc + 1, thread.slots, codes, position + 1);
            }
            break;
          }
          case "any": {
            if (code < 0) break;
            if (instruction.dotAll || code !== 0x0a) {
              this.addThread(next, this.program.length, nextOnList, position + 1, thread.pc + 1, thread.slots, codes, position + 1);
            }
            break;
          }
          case "match": {
            /**
             * Leftmost-FIRST, not leftmost-longest.
             *
             * Threads are held in priority order, so the first one to reach `match` at this
             * position is the highest-priority alternative. Lower-priority threads are then
             * abandoned, which is exactly how a backtracking engine would have chosen -- and
             * why alternation order and greediness behave the way an author expects.
             */
            matched = [...thread.slots];
            current.length = index + 1;
            break;
          }
          default:
            // split/jmp/save/assert are consumed entirely by addThread's epsilon closure.
            break;
        }
      }

      current = next;
    }

    if (!matched) return null;
    return this.buildMatch(chars, matched);
  }

  /**
   * Add a thread and follow every epsilon transition from it.
   *
   * `onList` is what makes the simulation linear: each program counter is added at most once per
   * input position, so a loop over an empty body terminates instead of spinning.
   */
  private addThread(
    list: Thread[],
    _programLength: number,
    onList: Int32Array,
    generation: number,
    pc: number,
    slots: readonly number[],
    codes: readonly number[],
    position: number,
  ): void {
    if (onList[pc] === generation) return;
    onList[pc] = generation;

    const instruction = this.program[pc]!;
    switch (instruction.op) {
      case "jmp":
        this.addThread(list, _programLength, onList, generation, instruction.target, slots, codes, position);
        return;
      case "split":
        this.addThread(list, _programLength, onList, generation, instruction.x, slots, codes, position);
        this.addThread(list, _programLength, onList, generation, instruction.y, slots, codes, position);
        return;
      case "save": {
        const updated = [...slots];
        updated[instruction.slot] = position;
        this.addThread(list, _programLength, onList, generation, pc + 1, updated, codes, position);
        return;
      }
      case "assert": {
        if (this.holds(instruction.assertion, codes, position)) {
          this.addThread(list, _programLength, onList, generation, pc + 1, slots, codes, position);
        }
        return;
      }
      default:
        list.push({ pc, slots: [...slots] });
    }
  }

  private holds(
    assertion: "begin" | "end" | "wordBoundary" | "notWordBoundary",
    codes: readonly number[],
    position: number,
  ): boolean {
    switch (assertion) {
      case "begin":
        return position === 0 || (this.flags.multiline && codes[position - 1] === 0x0a);
      case "end":
        return position === codes.length || (this.flags.multiline && codes[position] === 0x0a);
      case "wordBoundary":
        return isWord(codes[position - 1]) !== isWord(codes[position]);
      case "notWordBoundary":
        return isWord(codes[position - 1]) === isWord(codes[position]);
      default:
        return false;
    }
  }

  private buildMatch(chars: readonly string[], slots: readonly number[]): RegexMatch {
    const start = slots[0]!;
    const end = slots[1]!;
    const slice = (from: number, to: number): string => chars.slice(from, to).join("");
    const groups: (string | undefined)[] = [];
    for (let group = 1; group <= this.groupCount; group += 1) {
      const from = slots[group * 2];
      const to = slots[group * 2 + 1];
      groups.push(from === undefined || to === undefined || from < 0 || to < 0 ? undefined : slice(from, to));
    }
    const named: Record<string, string | undefined> = {};
    for (const [name, index] of this.groupNames) named[name] = groups[index - 1];
    return { match: slice(start, end), index: start, groups, named };
  }
}

type Thread = { readonly pc: number; readonly slots: number[] };

function matchesRanges(ranges: readonly ClassRange[], negated: boolean, code: number): boolean {
  let inside = false;
  // Ranges are normalized and sorted, so a binary search is available if this ever becomes hot.
  for (const range of ranges) {
    if (code < range.from) break;
    if (code <= range.to) { inside = true; break; }
  }
  return negated ? !inside : inside;
}

function isWord(code: number | undefined): boolean {
  if (code === undefined) return false;
  return (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || code === 0x5f;
}
