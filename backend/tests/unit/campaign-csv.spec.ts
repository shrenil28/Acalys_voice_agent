import { describe, expect, it } from "vitest";
import {
  MAX_CAMPAIGN_CSV_BYTES,
  MAX_CSV_FIELD_LENGTH,
  MAX_CSV_NAME_LENGTH,
  campaignCsvTemplate,
  csvSafeCell,
  normalizeCsvNumber,
  parseCampaignCsv,
  parseDelimitedRows,
} from "../../src/modules/campaigns/campaign-csv.js";

/**
 * The CSV is where an operator's spreadsheet becomes ten thousand phone calls, so the cases
 * that matter are the ones where a plausible file would silently produce the WRONG audience:
 * a BOM hiding the required header, a quoted newline splitting one contact into two, an empty
 * cell overwriting a campaign default, a duplicate header dropping a column.
 */

const codes = (result: ReturnType<typeof parseCampaignCsv>) => result.errors.map((error) => error.code);

describe("delimited row parsing", () => {
  it("keeps a quoted separator inside one field", () => {
    const { rows } = parseDelimitedRows('number,name\n+14155550100,"Doe, Jane"\n');
    expect(rows[1]).toEqual(["+14155550100", "Doe, Jane"]);
  });

  it("keeps a quoted newline inside one field rather than starting a row", () => {
    const { rows } = parseDelimitedRows('number,note\n+14155550100,"line one\nline two"\n');
    expect(rows).toHaveLength(2);
    expect(rows[1]![1]).toBe("line one\nline two");
  });

  it("unescapes a doubled quote", () => {
    const { rows } = parseDelimitedRows('number,name\n+14155550100,"She said ""hi"""\n');
    expect(rows[1]![1]).toBe('She said "hi"');
  });

  it("accepts CRLF, bare LF and a lone CR as terminators", () => {
    expect(parseDelimitedRows("a\r\nb\r\n").rows).toEqual([["a"], ["b"]]);
    expect(parseDelimitedRows("a\nb\n").rows).toEqual([["a"], ["b"]]);
    expect(parseDelimitedRows("a\rb\r").rows).toEqual([["a"], ["b"]]);
  });

  it("does not invent a trailing row from a trailing newline", () => {
    expect(parseDelimitedRows("a\nb\n").rows).toHaveLength(2);
    expect(parseDelimitedRows("a\nb").rows).toHaveLength(2);
  });

  it("reports an unterminated quote instead of swallowing the rest of the file", () => {
    const { unterminatedQuote } = parseDelimitedRows('number\n"+14155550100\n+14155550101\n');
    expect(unterminatedQuote).toBe(true);
  });
});

describe("campaign CSV ingestion", () => {
  it("parses the ordinary case", () => {
    const result = parseCampaignCsv("number,name\n+14155550100,Ada\n+14155550101,Grace\n");
    expect(result.errors).toEqual([]);
    expect(result.rows).toEqual([
      { rowNumber: 1, number: "+14155550100", name: "Ada", variableValues: {} },
      { rowNumber: 2, number: "+14155550101", name: "Grace", variableValues: {} },
    ]);
  });

  it("strips the BOM Excel writes, so the required header is still found", () => {
    const result = parseCampaignCsv("﻿number,name\n+14155550100,Ada\n");
    expect(codes(result)).toEqual([]);
    expect(result.headers[0]).toBe("number");
  });

  it("turns extra columns into per-contact variables under their exact header text", () => {
    const result = parseCampaignCsv(
      "number,name,Appointment Date,order_id\n+14155550100,Ada,2026-10-01,A-7\n",
    );
    expect(result.errors).toEqual([]);
    expect(result.rows[0]!.variableValues).toEqual({ "Appointment Date": "2026-10-01", order_id: "A-7" });
  });

  it("preserves headers containing spaces and punctuation rather than tidying them", () => {
    const result = parseCampaignCsv("number,Renewal Date (UTC)\n+14155550100,2026-10-01\n");
    expect(result.headers).toEqual(["number", "Renewal Date (UTC)"]);
    expect(result.rows[0]!.variableValues).toEqual({ "Renewal Date (UTC)": "2026-10-01" });
  });

  it("omits the key for an empty variable cell instead of setting it to an empty string", () => {
    const result = parseCampaignCsv("number,tier\n+14155550100,\n");
    expect(result.rows[0]!.variableValues).toEqual({});
    expect("tier" in result.rows[0]!.variableValues).toBe(false);
  });

  it("keeps unicode names intact", () => {
    const result = parseCampaignCsv("number,name\n+14155550100,Ada Löve漢字\n");
    expect(result.rows[0]!.name).toBe("Ada Löve漢字");
  });

  it("treats name as optional", () => {
    const result = parseCampaignCsv("number\n+14155550100\n");
    expect(result.errors).toEqual([]);
    expect(result.rows[0]!.name).toBeUndefined();
  });

  it("skips blank padding rows without consuming a row number", () => {
    const result = parseCampaignCsv("number,name\n+14155550100,Ada\n\n,\n+14155550101,Grace\n");
    expect(result.errors).toEqual([]);
    expect(result.rows.map((row) => row.rowNumber)).toEqual([1, 2]);
  });

  it("does NOT deduplicate repeated destinations", () => {
    const result = parseCampaignCsv("number,name\n+14155550100,Ada\n+14155550100,Ada again\n");
    expect(result.errors).toEqual([]);
    // Two rows are two identities in an ordered audience. The same person can legitimately be
    // owed two calls, and collapsing them would silently drop work the operator asked for.
    expect(result.rows).toHaveLength(2);
  });

  it("normalizes ordinary spreadsheet formatting out of a number", () => {
    const result = parseCampaignCsv("number\n(415) 555-0100\n");
    expect(result.errors).toEqual([]);
    expect(result.rows[0]!.number).toBe("4155550100");
  });

  it("leaves a destination alone when E.164 checking is deliberately disabled", () => {
    // A SIP or alphanumeric destination can carry a significant dot or dash. Stripping them
    // would quietly dial somewhere else.
    const result = parseCampaignCsv("number\nsip.user-1\n", { numberE164CheckEnabled: false });
    expect(result.errors).toEqual([]);
    expect(result.rows[0]!.number).toBe("sip.user-1");
  });

  describe("refusals", () => {
    it("refuses a file with no number column", () => {
      expect(codes(parseCampaignCsv("phone,name\n+14155550100,Ada\n"))).toContain("csv.missing_number_header");
    });

    it("refuses a Number column, because headers are case-sensitive", () => {
      expect(codes(parseCampaignCsv("Number,name\n+14155550100,Ada\n"))).toContain("csv.missing_number_header");
    });

    it("refuses duplicate headers rather than picking one silently", () => {
      const result = parseCampaignCsv("number,tier,tier\n+14155550100,a,b\n");
      expect(codes(result)).toContain("csv.duplicate_header");
      expect(result.rows).toEqual([]);
    });

    it("refuses an unterminated quote for the whole file", () => {
      expect(codes(parseCampaignCsv('number\n"+14155550100\n'))).toEqual(["csv.unterminated_quote"]);
    });

    it("refuses an empty file", () => {
      expect(codes(parseCampaignCsv(""))).toEqual(["csv.empty"]);
      expect(codes(parseCampaignCsv("   \n"))).toEqual(["csv.empty"]);
    });

    it("rejects the row with an empty number and keeps the rest", () => {
      const result = parseCampaignCsv("number,name\n,Ada\n+14155550101,Grace\n");
      expect(codes(result)).toEqual(["csv.number_empty"]);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]!.number).toBe("+14155550101");
    });

    it("rejects a number that is too short or too long after normalization", () => {
      expect(codes(parseCampaignCsv("number\n12\n"))).toEqual(["csv.number_length"]);
      expect(codes(parseCampaignCsv(`number\n+${"9".repeat(45)}\n`))).toEqual(["csv.number_length"]);
    });

    it("rejects a name over the limit", () => {
      const long = "n".repeat(MAX_CSV_NAME_LENGTH + 1);
      expect(codes(parseCampaignCsv(`number,name\n+14155550100,${long}\n`))).toEqual(["csv.name_too_long"]);
    });

    it("rejects a row with more values than the file has columns", () => {
      expect(codes(parseCampaignCsv("number,name\n+14155550100,Ada,extra\n"))).toEqual(["csv.row_too_wide"]);
    });

    it("rejects a single huge field", () => {
      const huge = "x".repeat(MAX_CSV_FIELD_LENGTH + 1);
      expect(codes(parseCampaignCsv(`number,note\n+14155550100,${huge}\n`))).toEqual(["csv.field_too_long"]);
    });

    it("rejects a file above the byte ceiling without parsing it", () => {
      const oversized = Buffer.alloc(MAX_CAMPAIGN_CSV_BYTES + 1, 0x61);
      expect(codes(parseCampaignCsv(oversized))).toEqual(["csv.too_large"]);
    });

    it("stops at the row ceiling rather than emitting an error per excess row", () => {
      const rows = Array.from({ length: 12 }, (_, index) => `+1415555${String(index).padStart(4, "0")}`);
      const result = parseCampaignCsv(`number\n${rows.join("\n")}\n`, { maxRows: 10 });
      expect(codes(result)).toEqual(["csv.too_many_rows"]);
      expect(result.rows).toHaveLength(10);
    });

    it("accepts exactly the row ceiling", () => {
      const rows = Array.from({ length: 10 }, (_, index) => `+1415555${String(index).padStart(4, "0")}`);
      const result = parseCampaignCsv(`number\n${rows.join("\n")}\n`, { maxRows: 10 });
      expect(result.errors).toEqual([]);
      expect(result.rows).toHaveLength(10);
    });

    it("rejects a contact carrying more variable data than one contact may", () => {
      const big = "v".repeat(4000);
      const headers = Array.from({ length: 40 }, (_, index) => `col${index}`);
      const cells = headers.map(() => big);
      const result = parseCampaignCsv(
        `number,${headers.join(",")}\n+14155550100,${cells.join(",")}\n`,
        { maxRows: 10 },
      );
      expect(codes(result)).toEqual(["csv.variables_too_large"]);
    });
  });

  it("parses ten thousand rows", () => {
    const rows = Array.from({ length: 10_000 }, (_, index) =>
      `+1415${String(5_550_000 + index).padStart(7, "0")},Person ${index},v${index}`);
    const result = parseCampaignCsv(`number,name,tier\n${rows.join("\n")}\n`);
    expect(result.errors).toEqual([]);
    expect(result.rows).toHaveLength(10_000);
    expect(result.rows[9_999]!.variableValues).toEqual({ tier: "v9999" });
  });
});

describe("number normalization", () => {
  it("removes the separators Word and Excel autocorrect in", () => {
    expect(normalizeCsvNumber("+1–415‐555 0100", true)).toBe("+14155550100");
  });

  it("is a no-op when E.164 checking is off", () => {
    expect(normalizeCsvNumber("(415) 555-0100", false)).toBe("(415) 555-0100");
  });
});

describe("the downloadable template", () => {
  it("round-trips through the parser it is a template for", () => {
    const result = parseCampaignCsv(campaignCsvTemplate());
    expect(result.errors).toEqual([]);
    expect(result.rows).toHaveLength(2);
    // The extra column exists so the dynamic-variable behaviour is discoverable from the file.
    expect(result.rows[0]!.variableValues).toEqual({ appointment_date: "2026-10-01" });
  });
});

describe("export cell safety", () => {
  it("defuses the leading characters a spreadsheet executes as a formula", () => {
    for (const dangerous of ["=HYPERLINK(\"http://x\")", "+1", "-1", "@SUM(A1)"]) {
      expect(csvSafeCell(dangerous).startsWith('"\'')).toBe(true);
    }
  });

  it("still quotes and escapes ordinary values that need it", () => {
    expect(csvSafeCell('Doe, Jane')).toBe('"Doe, Jane"');
    expect(csvSafeCell('She said "hi"')).toBe('"She said ""hi"""');
    expect(csvSafeCell("Ada")).toBe("Ada");
  });
});
