import { describe, expect, it } from "vitest";
import { reconcileRowKeys } from "@/features/tools/stable-row-keys";

describe("stable editor row keys", () => {
  it("keys first-seen rows by their own ids", () => {
    expect(reconcileRowKeys([], [], ["a", "b"])).toEqual(["a", "b"]);
  });

  it("keeps a row's key when the server renames its id in place", () => {
    // The autosave response: same rows, same order, every new id replaced by a server id.
    expect(reconcileRowKeys(["client-1", "client-2"], ["client-1", "client-2"], ["srv_1", "srv_2"]))
      .toEqual(["client-1", "client-2"]);
  });

  it("keeps an unchanged row's key while a new sibling is renamed", () => {
    expect(reconcileRowKeys(["srv_a", "client-b"], ["key-a", "client-b"], ["srv_a", "srv_b"]))
      .toEqual(["key-a", "client-b"]);
  });

  it("gives an appended row its own key without disturbing the rest", () => {
    expect(reconcileRowKeys(["srv_a"], ["key-a"], ["srv_a", "client-new"])).toEqual(["key-a", "client-new"]);
  });

  it("keeps the survivors' keys when a row is deleted, rather than shifting them", () => {
    // By position alone, deleting the first row would hand its key to the second.
    expect(reconcileRowKeys(["srv_a", "srv_b", "srv_c"], ["ka", "kb", "kc"], ["srv_b", "srv_c"]))
      .toEqual(["kb", "kc"]);
  });

  it("never gives two rows the same key, even when a new id equals a key a renamed row inherited", () => {
    // Row 0 is renamed in place and inherits key "q"; row 2 is new and its own id is also "q".
    const keys = reconcileRowKeys(["a", "b", "c"], ["q", "kb", "kc"], ["srv", "c", "q"]);
    expect(keys[0]).toBe("q");
    expect(keys[1]).toBe("kc");
    expect(new Set(keys).size).toBe(keys.length);
  });
});
