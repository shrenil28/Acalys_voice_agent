import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listWebhookDeliveries: vi.fn(),
  requestWebhookReplay: vi.fn(),
  getWebhookReplay: vi.fn(),
}));

vi.mock("@/lib/api/webhook-deliveries", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/webhook-deliveries")>(
    "@/lib/api/webhook-deliveries",
  );
  return {
    ...actual,
    listWebhookDeliveries: mocks.listWebhookDeliveries,
    requestWebhookReplay: mocks.requestWebhookReplay,
    getWebhookReplay: mocks.getWebhookReplay,
  };
});

import { WebhookDeliveryLog } from "@/features/settings/WebhookDeliveryLog";

function delivery(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "whd_1",
    outboxEventId: "evt_1",
    eventId: "evt_1",
    eventType: "assistant.created",
    url: "https://hooks.example.com/acalys",
    attempt: 1,
    outcome: "failed",
    statusCode: 500,
    retryable: true,
    reasonCode: null,
    reason: "endpoint responded 500",
    createdAt: "2026-08-20T10:00:00.000Z",
    isReplay: false,
    replayRequestId: null,
    ...overrides,
  };
}

function replay(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "whr_1",
    outboxEventId: "evt_1",
    eventType: "assistant.created",
    sourceDeliveryId: "whd_1",
    requestedByUserId: "usr_1",
    requestReason: null,
    state: "pending",
    resultCode: null,
    resultDetail: null,
    createdAt: "2026-08-21T10:00:00.000Z",
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

const page = (items: unknown[]) => ({ items, hasMore: false });

describe("webhook delivery log with replay", () => {
  it("renders delivery outcomes and never renders an event payload", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([delivery({ reason: "endpoint responded 500" })]));
    const { container } = render(<WebhookDeliveryLog />);

    await waitFor(() => expect(screen.queryByText("Failed")).not.toBeNull());
    expect(screen.queryByText("assistant.created")).not.toBeNull();
    // Only outcome metadata belongs here; payload bodies must never be surfaced.
    expect(container.textContent).not.toContain("payload");
  });

  it("groups an original attempt and its replay under the same event", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([
      delivery({ id: "whd_1", isReplay: false }),
      delivery({ id: "whd_2", isReplay: true, replayRequestId: "whr_1", outcome: "delivered", statusCode: 200, reason: null }),
    ]));
    render(<WebhookDeliveryLog />);

    await waitFor(() => expect(screen.queryByText("Delivered")).not.toBeNull());
    // One event thread, both attempts inside it, the replay clearly labelled.
    expect(screen.getAllByText("assistant.created")).toHaveLength(1);
    // The badge on the replay attempt, not the action button.
    expect(screen.getAllByText("Replay").some((node) => node.tagName !== "BUTTON")).toBe(true);
    expect(screen.queryByText("Failed")).not.toBeNull();
  });

  it("requires confirmation before sending a replay", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([delivery()]));
    mocks.requestWebhookReplay.mockResolvedValue(replay());
    render(<WebhookDeliveryLog />);
    await waitFor(() => expect(screen.queryByLabelText(/^Replay assistant\.created/)).not.toBeNull());

    fireEvent.click(screen.getByLabelText(/^Replay assistant\.created/));
    // Nothing is sent on the first click -- replay hits a customer endpoint.
    expect(mocks.requestWebhookReplay).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /send replay/i })).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
    expect(screen.queryByRole("button", { name: /send replay/i })).toBeNull();
    expect(mocks.requestWebhookReplay).not.toHaveBeenCalled();
  });

  it("sends the replay from the delivery with a unique idempotency key", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([delivery()]));
    mocks.requestWebhookReplay.mockResolvedValue(replay());
    render(<WebhookDeliveryLog />);
    await waitFor(() => expect(screen.queryByLabelText(/^Replay assistant\.created/)).not.toBeNull());

    fireEvent.click(screen.getByLabelText(/^Replay assistant\.created/));
    fireEvent.click(screen.getByRole("button", { name: /send replay/i }));

    await waitFor(() => expect(mocks.requestWebhookReplay).toHaveBeenCalledTimes(1));
    const [input, key] = mocks.requestWebhookReplay.mock.calls[0]!;
    expect(input).toEqual({ sourceDeliveryId: "whd_1" });
    // A key is always supplied so a lost response cannot double-send to the endpoint.
    expect(typeof key).toBe("string");
    expect((key as string).length).toBeGreaterThan(0);
  });

  it("disables the control while a replay is in flight", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([delivery()]));
    let resolveReplay: (value: unknown) => void = () => {};
    mocks.requestWebhookReplay.mockReturnValue(new Promise((resolve) => { resolveReplay = resolve; }));
    render(<WebhookDeliveryLog />);
    await waitFor(() => expect(screen.queryByLabelText(/^Replay assistant\.created/)).not.toBeNull());

    fireEvent.click(screen.getByLabelText(/^Replay assistant\.created/));
    fireEvent.click(screen.getByRole("button", { name: /send replay/i }));

    // A second submission must be impossible while the first is outstanding.
    await waitFor(() => {
      expect((screen.getByLabelText(/^Replay assistant\.created/) as HTMLButtonElement).disabled).toBe(true);
    });
    fireEvent.click(screen.getByLabelText(/^Replay assistant\.created/));
    expect(mocks.requestWebhookReplay).toHaveBeenCalledTimes(1);

    resolveReplay(replay());
  });

  it("reports a settled replay outcome", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([delivery()]));
    // Already terminal, so no polling is needed for the state to surface.
    mocks.requestWebhookReplay.mockResolvedValue(replay({ state: "skipped", resultCode: "event_not_subscribed" }));
    render(<WebhookDeliveryLog />);
    await waitFor(() => expect(screen.queryByLabelText(/^Replay assistant\.created/)).not.toBeNull());

    fireEvent.click(screen.getByLabelText(/^Replay assistant\.created/));
    fireEvent.click(screen.getByRole("button", { name: /send replay/i }));

    // A policy skip is reported as such, never as a failed HTTP request.
    await waitFor(() => expect(screen.getByRole("status").textContent ?? "").toContain("skipped"));
    expect(screen.getByRole("status").textContent ?? "").toContain("event_not_subscribed");
  });

  it("surfaces a replay failure and retries with the SAME key", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([delivery()]));
    mocks.requestWebhookReplay.mockRejectedValueOnce(new Error("Missing org:write"));
    render(<WebhookDeliveryLog />);
    await waitFor(() => expect(screen.queryByLabelText(/^Replay assistant\.created/)).not.toBeNull());

    fireEvent.click(screen.getByLabelText(/^Replay assistant\.created/));
    fireEvent.click(screen.getByRole("button", { name: /send replay/i }));
    await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toContain("Missing org:write"));

    mocks.requestWebhookReplay.mockResolvedValueOnce(replay({ state: "succeeded", resultCode: "delivered" }));
    fireEvent.click(screen.getByLabelText(/^Retry replay assistant\.created/));

    await waitFor(() => expect(mocks.requestWebhookReplay).toHaveBeenCalledTimes(2));
    // Retrying a possibly-accepted request must reuse the key so the endpoint cannot be
    // sent two copies when the first failure was only a lost response.
    expect(mocks.requestWebhookReplay.mock.calls[1]![1]).toBe(mocks.requestWebhookReplay.mock.calls[0]![1]);
  });

  it("hides replay controls without permission", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([delivery()]));
    render(<WebhookDeliveryLog canReplay={false} />);
    await waitFor(() => expect(screen.queryByText("Failed")).not.toBeNull());

    expect(screen.queryByLabelText(/^Replay assistant\.created/)).toBeNull();
    expect(mocks.requestWebhookReplay).not.toHaveBeenCalled();
  });

  it("shows a load failure with a working retry", async () => {
    mocks.listWebhookDeliveries
      .mockRejectedValueOnce(new Error("Network unreachable"))
      .mockResolvedValueOnce(page([delivery()]));
    render(<WebhookDeliveryLog />);

    await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toContain("Network unreachable"));
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(screen.queryByText("Failed")).not.toBeNull());
  });

  it("renders an empty history without offering a replay", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([]));
    render(<WebhookDeliveryLog />);
    await waitFor(() => expect(screen.queryByText("No deliveries yet")).not.toBeNull());
    expect(screen.queryByRole("button", { name: /replay/i })).toBeNull();
  });

  it("shows a machine-readable skip code alongside its explanation", async () => {
    mocks.listWebhookDeliveries.mockResolvedValue(page([
      delivery({ outcome: "skipped", statusCode: null, url: null, reasonCode: "no_destination", reason: "no default_server_url configured for this organization" }),
    ]));
    render(<WebhookDeliveryLog />);

    await waitFor(() => expect(screen.queryByText("Skipped")).not.toBeNull());
    expect(screen.queryByText("no_destination")).not.toBeNull();
  });
});
