import { StrictMode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

/**
 * The Squads list aborts its load when the view unmounts -- on a StrictMode remount in dev, and
 * on any navigation away from /squads or /campaigns while the first request is still in flight.
 *
 * A cancelled load is not a failure, and reporting one puts "Could not save: the dashboard API
 * did not respond in time" over a page whose only request was a GET that nobody was waiting for
 * any more. The store must decide that from the signal it owns, not from the shape of the
 * rejection it happens to be handed.
 */

const assistantsApi = vi.hoisted(() => ({ listAssistants: vi.fn() }));
const squadsApi = vi.hoisted(() => ({ listSquads: vi.fn() }));

vi.mock("@/lib/api/assistants", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/assistants")>("@/lib/api/assistants");
  return { ...actual, ...assistantsApi };
});

vi.mock("@/lib/api/squads", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/squads")>("@/lib/api/squads");
  return { ...actual, ...squadsApi };
});

import { useSquadsStore } from "@/features/squads/use-squads";

/** Rejects only once the caller gives up, the way an aborted fetch does. */
function cancellable(rejection: (reason: string) => unknown) {
  return (signal?: AbortSignal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(rejection("The operation was aborted.")), {
        once: true,
      });
    });
}

/** Lets the abort rejection and the state update React schedules from it both land. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("Squads store load cancellation", () => {
  /**
   * StrictMode is the honest reproduction: it runs the load effect, tears it down -- aborting
   * the first request -- and runs it again on the SAME live component, so the abandoned
   * request's rejection arrives at a store that is still mounted and still rendering a banner.
   */
  it("reports nothing when its own load is aborted", async () => {
    assistantsApi.listAssistants.mockImplementation(
      cancellable((reason) => new DOMException(reason, "AbortError")),
    );

    const hook = renderHook(() => useSquadsStore(), { wrapper: StrictMode });

    await settle();
    expect(assistantsApi.listAssistants).toHaveBeenCalledTimes(2);
    expect(assistantsApi.listAssistants.mock.calls[0]?.[0]?.aborted).toBe(true);
    expect(hook.result.current.error).toBeNull();
  });

  it("reports nothing when an aborted request rejects as something other than an AbortError", async () => {
    // The API client wraps its own timeout in a typed error. The store must not depend on
    // which rejection an abort produces to know that it cancelled the request itself.
    assistantsApi.listAssistants.mockImplementation(
      cancellable((reason) => Object.assign(new Error(reason), { name: "AcalysApiError" })),
    );

    const hook = renderHook(() => useSquadsStore(), { wrapper: StrictMode });

    await settle();
    expect(hook.result.current.error).toBeNull();
  });

  it("still reports a load that genuinely failed", async () => {
    assistantsApi.listAssistants.mockRejectedValue(new Error("The dashboard API is unavailable"));

    const hook = renderHook(() => useSquadsStore());

    await waitFor(() => expect(hook.result.current.error).toBe("The dashboard API is unavailable"));
    expect(hook.result.current.hydrated).toBe(true);
  });
});
