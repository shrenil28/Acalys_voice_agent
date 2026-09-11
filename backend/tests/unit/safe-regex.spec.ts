import { describe, expect, it } from "vitest";
import {
  MAX_PATTERN_LENGTH,
  RegexCompileError,
  SafeRegex,
  parseRegexSource,
} from "../../src/common/regex/safe-regex.js";

/**
 * The engine that runs customer-supplied patterns.
 *
 * Two things are being proven here, and the second matters more than the first:
 *
 *   1. it matches what a regular expression is supposed to match, including submatch rules;
 *   2. it cannot be made to backtrack, because the inputs that destroy a backtracking engine
 *      are exactly what a hostile or careless customer will eventually save.
 */

function firstMatch(pattern: string, input: string): string | null {
  return SafeRegex.compile(pattern).firstMatch(input)?.match ?? null;
}

describe("safe regex — literal and flag parsing", () => {
  it("reads a raw pattern as a raw pattern", () => {
    expect(parseRegexSource("\\d+")).toEqual({
      source: "\\d+",
      flags: { ignoreCase: false, multiline: false, dotAll: false, global: false },
    });
  });

  it("reads the /body/flags literal form", () => {
    const parsed = parseRegexSource("/\\d+/gi");
    expect(parsed.source).toBe("\\d+");
    expect(parsed.flags).toEqual({ ignoreCase: true, multiline: false, dotAll: false, global: true });
  });

  it("keeps an escaped delimiter inside the literal body", () => {
    expect(parseRegexSource("/a\\/b/i").source).toBe("a\\/b");
  });

  it("treats a pattern that merely starts with a slash as raw", () => {
    // Losing the final segment of a path pattern would be a silent data-loss bug.
    expect(parseRegexSource("/orders/[0-9]+").source).toBe("/orders/[0-9]+");
  });

  it("reads a trailing run that is not a flag list as part of a raw pattern", () => {
    // The ambiguity between a literal and a path-shaped raw pattern is resolved in favour of
    // never corrupting the pattern: 'x' is not a supported flag, so this is not a literal.
    expect(parseRegexSource("/a/x").source).toBe("/a/x");
    expect(parseRegexSource("/a/gg").source).toBe("/a/gg");
    expect(SafeRegex.compile("/a/x").test("/a/x")).toBe(true);
  });
});

describe("safe regex — matching", () => {
  it("matches literals, classes and quantifiers", () => {
    expect(firstMatch("\\d+", "order 12345 shipped")).toBe("12345");
    expect(firstMatch("[a-f]+", "zzz abcdef zzz")).toBe("abcdef");
    expect(firstMatch("colou?r", "the color red")).toBe("color");
    expect(firstMatch("a{2,3}", "aaaa")).toBe("aaa");
    expect(firstMatch("a{2}", "aaaa")).toBe("aa");
  });

  it("honours greedy and lazy quantifiers differently", () => {
    expect(firstMatch("<.+>", "<a><b>")).toBe("<a><b>");
    expect(firstMatch("<.+?>", "<a><b>")).toBe("<a>");
  });

  it("applies leftmost-first alternation, as a backtracking engine would", () => {
    expect(firstMatch("foo|foobar", "foobar")).toBe("foo");
    expect(firstMatch("foobar|foo", "foobar")).toBe("foobar");
  });

  it("anchors, with and without the multiline flag", () => {
    expect(SafeRegex.compile("^b").test("a\nb")).toBe(false);
    expect(SafeRegex.compile("/^b/m").test("a\nb")).toBe(true);
    expect(SafeRegex.compile("a$").test("a\nb")).toBe(false);
    expect(SafeRegex.compile("/a$/m").test("a\nb")).toBe(true);
  });

  it("treats '.' as excluding newline unless dotAll is set", () => {
    expect(SafeRegex.compile("a.b").test("a\nb")).toBe(false);
    expect(SafeRegex.compile("/a.b/s").test("a\nb")).toBe(true);
  });

  it("folds case only when asked", () => {
    expect(SafeRegex.compile("abc").test("ABC")).toBe(false);
    expect(SafeRegex.compile("/abc/i").test("ABC")).toBe(true);
    expect(SafeRegex.compile("/[a-c]+/i").test("BAC")).toBe(true);
  });

  it("respects word boundaries", () => {
    expect(firstMatch("\\bcat\\b", "the cat sat")).toBe("cat");
    expect(SafeRegex.compile("\\bcat\\b").test("concatenate")).toBe(false);
  });

  it("captures numbered and named groups", () => {
    const match = SafeRegex.compile("(\\d{4})-(\\d{2})").firstMatch("on 2026-09 we shipped");
    expect(match?.match).toBe("2026-09");
    expect(match?.groups).toEqual(["2026", "09"]);

    const named = SafeRegex.compile("(?P<year>\\d{4})-(?<month>\\d{2})").firstMatch("2026-09");
    expect(named?.named).toEqual({ year: "2026", month: "09" });
  });

  it("reports a non-participating group as undefined, not as an empty string", () => {
    const match = SafeRegex.compile("(a)|(b)").firstMatch("b");
    expect(match?.groups).toEqual([undefined, "b"]);
  });

  it("finds every match in global mode, and terminates on empty matches", () => {
    expect(SafeRegex.compile("/\\d+/g").allMatches("1 22 333").map((m) => m.match)).toEqual(["1", "22", "333"]);
    // An empty-matching pattern must advance rather than spin.
    expect(SafeRegex.compile("/a*/g").allMatches("bb").length).toBe(3);
  });

  it("matches across the astral plane by code point, not by UTF-16 unit", () => {
    expect(firstMatch(".", "😀")).toBe("😀");
    expect(SafeRegex.compile("^.$").test("😀")).toBe(true);
  });

  it("supports POSIX classes and negated classes", () => {
    expect(firstMatch("[[:digit:]]+", "abc 42")).toBe("42");
    expect(firstMatch("[^0-9]+", "12abc34")).toBe("abc");
  });

  it("treats a dash at the class edge as a literal", () => {
    expect(SafeRegex.compile("[a-]").test("-")).toBe(true);
  });
});

describe("safe regex — refusals", () => {
  const refusals: ReadonlyArray<readonly [string, string]> = [
    ["(?=foo)", "unsupported_lookaround"],
    ["(?!foo)", "unsupported_lookaround"],
    ["(?<=foo)", "unsupported_lookaround"],
    ["(?<!foo)", "unsupported_lookaround"],
    ["(a)\\1", "unsupported_backreference"],
    ["(?<name>a)\\k<name>", "unsupported_backreference"],
    ["(?>a)", "unsupported_construct"],
    ["(a", "unbalanced_parenthesis"],
    ["a)", "unbalanced_parenthesis"],
    ["[a", "unbalanced_bracket"],
    ["a\\", "trailing_backslash"],
    ["*a", "nothing_to_repeat"],
    ["a**", "double_repetition"],
    ["a{2,1}", "invalid_repetition"],
    ["a{5000}", "repetition_too_large"],
    ["\\p{L}", "invalid_escape"],
    ["[z-a]", "invalid_character_class"],
  ];

  for (const [pattern, reason] of refusals) {
    it(`refuses ${pattern} with ${reason}`, () => {
      try {
        SafeRegex.compile(pattern);
        throw new Error(`expected ${pattern} to be refused`);
      } catch (error) {
        expect(error).toBeInstanceOf(RegexCompileError);
        expect((error as RegexCompileError).reason).toBe(reason);
      }
    });
  }

  it("refuses a pattern longer than the documented ceiling", () => {
    expect(() => SafeRegex.compile("a".repeat(MAX_PATTERN_LENGTH + 1))).toThrow(RegexCompileError);
  });

  it("refuses a pattern whose bounded repetition compiles too large", () => {
    // Each copy is several instructions, so 1000 copies of a 30-atom body exceeds the ceiling.
    expect(() => SafeRegex.compile(`(${"abcdefghij".repeat(3)}){1000}`)).toThrow(RegexCompileError);
  });
});

describe("safe regex — linear time under the inputs that destroy a backtracking engine", () => {
  /**
   * The point of the whole module.
   *
   * Every pattern below is a textbook catastrophic-backtracking shape. Under JavaScript's own
   * RegExp these take exponential time in the length of the input; a 40-character input already
   * runs for longer than any worker may be held. Here they must complete in milliseconds.
   */
  const evil: ReadonlyArray<readonly [string, string]> = [
    ["(a+)+$", `${"a".repeat(40)}!`],
    ["(a|a)*$", `${"a".repeat(40)}!`],
    ["(a*)*b", "a".repeat(40)],
    ["(x+x+)+y", "x".repeat(40)],
    ["(.*a){20}", "a".repeat(40)],
  ];

  for (const [pattern, input] of evil) {
    it(`completes ${pattern} in linear time`, () => {
      const compiled = SafeRegex.compile(pattern);
      const started = process.hrtime.bigint();
      compiled.test(input);
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
      // Generous by three orders of magnitude against the exponential case, which does not
      // finish at all. A regression to backtracking cannot pass this.
      expect(elapsedMs).toBeLessThan(1_000);
    });
  }

  it("stays linear as the input grows", () => {
    const compiled = SafeRegex.compile("(a+)+$");
    const time = (length: number): number => {
      const started = process.hrtime.bigint();
      compiled.test(`${"a".repeat(length)}!`);
      return Number(process.hrtime.bigint() - started) / 1e6;
    };
    time(200); // warm up, so the first JIT pass is not attributed to the short input
    const short = time(200);
    const long = time(800);
    // Four times the input must not cost anything like four times squared. The bound is loose
    // because wall-clock on a shared runner is noisy; exponential blow-up misses it by miles.
    expect(long).toBeLessThan(Math.max(short, 1) * 60);
  });
});
