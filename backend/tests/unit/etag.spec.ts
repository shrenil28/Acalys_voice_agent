import { describe, expect, it } from "vitest";
import { parseIfMatch, revisionEtag } from "../../src/common/http/etag.js";

describe("optimistic concurrency ETags", () => {
  it("round trips revision tags", () => {
    expect(revisionEtag(17)).toBe('"17"');
    expect(parseIfMatch('"17"')).toBe(17);
    expect(parseIfMatch('W/"17"')).toBe(17);
  });

  it("rejects malformed and zero revisions", () => {
    for (const value of ["17", '"0"', '"-1"', '"1","2"']) {
      expect(() => parseIfMatch(value)).toThrow();
    }
  });
});
