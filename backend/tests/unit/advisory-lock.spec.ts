import { describe, expect, it } from "vitest";
import { assistantFolderOrderKey, assistantOrderKey, assistantRelocationKey } from "../../src/common/db/advisory-lock.js";

describe("ordering lock namespaces", () => {
  it("separates root, folders and organizations", () => {
    expect(assistantOrderKey("org_a", null)).not.toBe(assistantOrderKey("org_a", "fld_a"));
    expect(assistantOrderKey("org_a", "fld_a")).not.toBe(assistantOrderKey("org_b", "fld_a"));
  });

  it("uses dedicated relocation and folder-order locks", () => {
    expect(assistantRelocationKey("org_a")).not.toBe(assistantFolderOrderKey("org_a"));
  });
});
