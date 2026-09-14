import { describe, expect, it } from "vitest";
import {
  DEFAULT_FORMAT_PLAN, formatSpeakable, integerToWords, replacementRegexIssue, type FormatPlan, type FormatterName,
} from "../../src/modules/runtime/speech/format-plan.js";

const only = (...formattersEnabled: FormatterName[]): FormatPlan => ({ ...DEFAULT_FORMAT_PLAN, formattersEnabled });

describe("the speakable-text format plan", () => {
  describe("each formatter, in Vapi's documented behaviour", () => {
    it.each([
      ["angle brackets, keeping the three speech controls", only(), "Hello <tag>world</tag> <break time=\"1s\"/> <spell>ABC</spell> <<x>>",
        "Hello world <break time=\"1s\"/> <spell>ABC</spell> <<x>>"],
      ["markdown", only("markdown"), "## Plan\nUse `code` and _this_ ~now~ via [our site](https://example.com)", "Plan\nUse code and this now via our site"],
      ["asterisk phrases", only("asterisk"), "Say **Bold** and *text* here", "Say and here"],
      ["quotes", only("quote"), "He said “yes” and ‘ok’", "He said yes and 'ok'"],
      ["dashes", only("dash"), "Wait — really - yes", "Wait, really, yes"],
      ["newlines", only("newline"), "Hello\nworld.\nAgain", "Hello. world. Again"],
      ["colons, sparing times and URLs", only("colon"), "price: 42 at 9:30 on https://x.io", "price. 42 at 9:30 on https://x.io"],
      ["acronyms", only("acronym"), "Ask NASA ASAP", "Ask nasa asap"],
      ["dollar amounts", only("dollarAmount"), "That is $42.50 or $1 or $1,200", "That is forty two dollars and fifty cents or one dollar or one thousand two hundred dollars"],
      ["emails", only("email"), "Write john@ex.com today", "Write john at ex dot com today"],
      ["dates", only("date"), "Due 2023-05-10 or 05/10/2023, not 2023-02-30", "Due Wednesday, May 10, 2023 or Wednesday, May 10, 2023, not 2023-02-30"],
      ["times", only("time"), "At 14:00, 9:30 or 9:05", "At 14, 9 30 or 9 oh 5"],
      ["distances", only("distance"), "Drive 5km or 1 mi", "Drive 5 kilometers or 1 mile"],
      ["units", only("unit"), "Carry 2kg at 30 mph", "Carry 2 kilograms at 30 miles per hour"],
      ["percentages", only("percentage"), "Up 50% today", "Up 50 percent today"],
      ["phone numbers", only("phoneNumber"), "Call 123-456-7890", "Call 1 2 3, 4 5 6, 7 8 9 0"],
      ["numbers", only("number"), "Order 12345 of 1200 items, 2.5 each, id 007, -3", "Order 1 2 3 4 5 of twelve hundred items, two point five each, id 0 0 7, minus three"],
      ["stripping stray asterisks", only("stripAsterisk"), "a * b **c**", "a b c"],
    ])("%s", (_name, plan, input, expected) => {
      expect(formatSpeakable(input, plan)).toBe(expected);
    });
  });

  describe("the pipeline as a whole", () => {
    it("runs every formatter by default and in order: currency before numbers, times before numbers", () => {
      expect(formatSpeakable("Your **new** total: $42.50, due 14:00 for order 98765.")).toBe(
        "Your total. forty two dollars and fifty cents, due fourteen for order 9 8 7 6 5.",
      );
    });

    it("reads a number up to the cutoff as words and past it as digits", () => {
      expect(formatSpeakable("1999 and 2026", { ...DEFAULT_FORMAT_PLAN, numberToDigitsCutoff: 2025 })).toBe("nineteen ninety nine and 2 0 2 6");
      expect(formatSpeakable("2026", { ...DEFAULT_FORMAT_PLAN, numberToDigitsCutoff: 99_999 })).toBe("twenty twenty six");
    });

    it("applies only structural formatters to a non-English voice", () => {
      expect(formatSpeakable("**x** Total: 42 at 9:30", DEFAULT_FORMAT_PLAN, { language: "es-ES" })).toBe("Total. 42 at 9:30");
      expect(formatSpeakable("Total 42", DEFAULT_FORMAT_PLAN, { language: "en-GB" })).toBe("Total forty two");
    });

    it("still strips model-injected markup when formatting is disabled, and nothing else", () => {
      expect(formatSpeakable("Pay $5 <prosody rate=\"x-fast\">now</prosody>", { ...DEFAULT_FORMAT_PLAN, enabled: false }))
        .toBe("Pay $5 now");
    });
  });

  describe("replacements, applied last", () => {
    it("replaces only the first exact match unless replace-all is enabled, as Vapi does", () => {
      const plan = (replaceAllEnabled: boolean): FormatPlan => ({
        ...DEFAULT_FORMAT_PLAN, formattersEnabled: [], replacements: [{ type: "exact", key: "hello", value: "hi", replaceAllEnabled }],
      });
      expect(formatSpeakable("hello world, hello universe", plan(false))).toBe("hi world, hello universe");
      expect(formatSpeakable("hello world, hello universe", plan(true))).toBe("hi world, hi universe");
    });

    it("applies regex options: ignore-case, whole-word, and capture groups", () => {
      const plan: FormatPlan = {
        ...DEFAULT_FORMAT_PLAN, formattersEnabled: [],
        replacements: [
          { type: "regex", regex: "acalys", value: "ah-kay-lis", options: [{ type: "ignore-case", enabled: true }, { type: "whole-word", enabled: true }] },
          { type: "regex", regex: "(\\d{3})(\\d{4})", value: "$1 $2" },
        ],
      };
      expect(formatSpeakable("ACALYS and Acalysian 5551234", plan)).toBe("ah-kay-lis and Acalysian 555 1234");
    });

    it("sees formatted text, so a replacement can fix a formatter's rendering", () => {
      const plan: FormatPlan = { ...DEFAULT_FORMAT_PLAN, replacements: [{ type: "exact", key: "twelve hundred", value: "one thousand two hundred" }] };
      expect(formatSpeakable("1200", plan)).toBe("one thousand two hundred");
    });

    it("drops a replacement whose result balloons the chunk", () => {
      const plan: FormatPlan = { ...DEFAULT_FORMAT_PLAN, formattersEnabled: [], replacements: [{ type: "regex", regex: "a", value: "x".repeat(1000) }] };
      expect(formatSpeakable("a a a", plan)).toBe("a a a");
    });
  });

  describe("regex safety at publish", () => {
    it.each(["(a+)+", "(a*)*", "(\\w+\\s?)*", "(a|aa)+", "x{0,5}(b+){2,}"])("refuses the super-linear shape %s", (pattern) => {
      expect(replacementRegexIssue(pattern)).not.toBeNull();
    });

    it("refuses an invalid, empty or overlong pattern and accepts ordinary ones", () => {
      expect(replacementRegexIssue("(")).not.toBeNull();
      expect(replacementRegexIssue("")).not.toBeNull();
      expect(replacementRegexIssue("a".repeat(501))).not.toBeNull();
      expect(replacementRegexIssue("\\b[a-zA-Z]{5}\\b")).toBeNull();
      expect(replacementRegexIssue("(\\d{3})(\\d{4})")).toBeNull();
      expect(replacementRegexIssue("colou?r")).toBeNull();
    });

    it("never runs a refused pattern even if one reaches the runtime", () => {
      // A refused pattern that matches instantly, so a missing guard fails here rather than
      // hanging the suite in catastrophic backtracking (which is exactly what it would do on a call).
      const plan: FormatPlan = { ...DEFAULT_FORMAT_PLAN, formattersEnabled: [], replacements: [{ type: "regex", regex: "(a+)+", value: "!" }] };
      expect(formatSpeakable("aaa b", plan)).toBe("aaa b");
    });
  });

  it("spells integers in English words", () => {
    expect(integerToWords(0)).toBe("zero");
    expect(integerToWords(115)).toBe("one hundred fifteen");
    expect(integerToWords(1_000_001)).toBe("one million one");
    expect(integerToWords(987_654_321)).toBe("nine hundred eighty seven million six hundred fifty four thousand three hundred twenty one");
  });
});
