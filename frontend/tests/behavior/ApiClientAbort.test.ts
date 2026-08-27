import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcalysApiError, api } from "@/lib/api/client";

/**
 * A caller that cancels its own request has not experienced a failure, and the client must not
 * dress one up as a server timeout. Every list view aborts its load on unmount, and the store
 * that owns the view decides whether to show an error banner by asking whether the rejection
 * was an abort -- so the moment the client relabels an abort, a routine unmount is reported to
 * the user as "the dashboard API did not respond in time".
 */
describe("api client cancellation", () => {
  beforeEach(() => {
    vi.stubGlobal("crypto", { randomUUID: () => "00000000-0000-4000-8000-000000000000" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function abortingFetch() {
    return vi.fn((_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        const fail = () => reject(new DOMException("The operation was aborted.", "AbortError"));
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      });
    });
  }

  it("rejects with an AbortError when the caller aborts, and does not retry", async () => {
    const fetchMock = abortingFetch();
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const pending = api.get("/squads", { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still reports a real timeout as a retryable client timeout", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = abortingFetch();
      vi.stubGlobal("fetch", fetchMock);

      const pending = api.post("/squads", { name: "Front Desk" }).then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(20_000);

      const error = await pending;
      expect(error).toBeInstanceOf(AcalysApiError);
      expect((error as AcalysApiError).code).toBe("CLIENT_TIMEOUT");
      expect((error as AcalysApiError).status).toBe(504);
    } finally {
      vi.useRealTimers();
    }
  });
});
