import { describe, expect, it } from "vitest";
import {
  assertHandoffNumber,
  deriveContextSnapshotId,
  deriveHandoffBoundaryId,
} from "../../src/modules/runtime/context-history/context-history-identity.js";

const ORG = "org_01hzy3y5qw7kc7m0vp8eyz2g2a";
const CALL = "call_01hzy3y5qw7kc7m0vp8eyz2g2b";

describe("context history identity", () => {
  const base = { orgId: ORG, callId: CALL, handoffNumber: 1 };

  it("is deterministic", () => {
    expect(deriveHandoffBoundaryId(base)).toBe(deriveHandoffBoundaryId(base));
    expect(deriveContextSnapshotId(base)).toBe(deriveContextSnapshotId(base));
  });

  it("separates boundary and snapshot identities for the same handoff", () => {
    expect(deriveHandoffBoundaryId(base)).not.toBe(deriveContextSnapshotId(base));
  });

  it("separates handoffs within a Call", () => {
    expect(deriveHandoffBoundaryId(base)).not.toBe(deriveHandoffBoundaryId({ ...base, handoffNumber: 2 }));
    expect(deriveContextSnapshotId(base)).not.toBe(deriveContextSnapshotId({ ...base, handoffNumber: 2 }));
  });

  it("separates Calls", () => {
    expect(deriveHandoffBoundaryId(base)).not.toBe(deriveHandoffBoundaryId({ ...base, callId: `${CALL}x` }));
    expect(deriveContextSnapshotId(base)).not.toBe(deriveContextSnapshotId({ ...base, callId: `${CALL}x` }));
  });

  it("separates organizations", () => {
    expect(deriveHandoffBoundaryId(base)).not.toBe(deriveHandoffBoundaryId({ ...base, orgId: `${ORG}x` }));
    expect(deriveContextSnapshotId(base)).not.toBe(deriveContextSnapshotId({ ...base, orgId: `${ORG}x` }));
  });

  it("produces identities in the same shape as minted ones", () => {
    // Crockford base32, lowercase, i/l/o/u excluded -- indistinguishable from a ULID id, so
    // every identifier validator in the platform accepts it without a special case.
    expect(deriveHandoffBoundaryId(base)).toMatch(/^chb_[0-9a-hjkmnp-tv-z]{26}$/);
    expect(deriveContextSnapshotId(base)).toMatch(/^ccs_[0-9a-hjkmnp-tv-z]{26}$/);
  });

  it("rejects a handoff number outside the supported range", () => {
    expect(() => assertHandoffNumber(0)).toThrow();
    expect(() => assertHandoffNumber(1001)).toThrow();
    expect(() => assertHandoffNumber(1.5)).toThrow();
    expect(() => assertHandoffNumber(Number.NaN)).toThrow();
    expect(() => assertHandoffNumber(-1)).toThrow();
    expect(() => assertHandoffNumber(1)).not.toThrow();
    expect(() => assertHandoffNumber(1000)).not.toThrow();
  });

  it("refuses to derive an identity from an unsupported handoff number", () => {
    // Both derivations assert, so a bad number can never silently become a durable id that the
    // CHECK constraint would then reject at the very end of a write.
    expect(() => deriveHandoffBoundaryId({ ...base, handoffNumber: 0 })).toThrow();
    expect(() => deriveContextSnapshotId({ ...base, handoffNumber: 1001 })).toThrow();
  });
});
