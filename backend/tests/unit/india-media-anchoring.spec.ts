import { describe, expect, it } from "vitest";
import {
  isIndianNumber,
  MEDIA_REGIONS,
  parseMediaRegion,
  violatesIndiaMediaAnchoring,
} from "../../src/modules/runtime/livekit-project.js";

describe("India media anchoring rule", () => {
  it("recognises Indian numbers by country code only", () => {
    for (const number of ["+918012345678", "+919812345678", "+911800123456"]) expect(isIndianNumber(number), number).toBe(true);
    for (const number of ["+14155550100", "+9112", "+91", "918012345678", "+9180123456789012345", "+19180123456", "+447700900000", "", null, undefined]) {
      expect(isIndianNumber(number), String(number)).toBe(false);
    }
  });

  it("requires an Indian project for any Indian number among those a call touches, and never assumes one", () => {
    expect(violatesIndiaMediaAnchoring(["+918012345678"], "in")).toBe(false);
    for (const region of ["us", "eu", "ap", "other", null] as const) {
      expect(violatesIndiaMediaAnchoring(["+918012345678"], region), String(region)).toBe(true);
      expect(violatesIndiaMediaAnchoring(["+14155550100", "+918012345678"], region), String(region)).toBe(true);
      expect(violatesIndiaMediaAnchoring(["+14155550100", "+447700900000"], region), String(region)).toBe(false);
    }
    expect(violatesIndiaMediaAnchoring([null, undefined], null)).toBe(false);
  });

  it("reads only the closed list of regions", () => {
    for (const region of MEDIA_REGIONS) expect(parseMediaRegion(region)).toBe(region);
    for (const bad of ["IN", "india", "", " in", null, undefined, 1, {}]) expect(parseMediaRegion(bad), String(bad)).toBeNull();
  });
});
