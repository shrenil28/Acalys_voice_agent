import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetchWebhookSettings: vi.fn(),
  updateWebhookSettings: vi.fn(),
}));

vi.mock("@/lib/api/webhook-settings", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/webhook-settings")>(
    "@/lib/api/webhook-settings",
  );
  return {
    ...actual,
    fetchWebhookSettings: mocks.fetchWebhookSettings,
    updateWebhookSettings: mocks.updateWebhookSettings,
  };
});

import { WebhookEventSubscriptions } from "@/features/settings/WebhookEventSubscriptions";

const CATALOG = [
  { type: "assistant.created", domain: "assistants", label: "Assistant created", description: "A new Assistant was created." },
  { type: "assistant.updated", domain: "assistants", label: "Assistant updated", description: "An Assistant changed." },
  { type: "call.queued", domain: "calls", label: "Call queued", description: "A Call was queued." },
];

function settings(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    defaultServerUrl: "https://hooks.example.com/acalys",
    hasSigningSecret: true,
    subscribedEventTypes: [],
    subscriptionMode: "all",
    availableEventTypes: CATALOG,
    ...overrides,
  };
}

describe("webhook event subscriptions", () => {
  it("shows a loading state, then renders the server-provided catalog", async () => {
    mocks.fetchWebhookSettings.mockResolvedValue(settings());
    render(<WebhookEventSubscriptions />);

    expect(screen.getByRole("status").textContent ?? "").toMatch(/loading events/i);
    await waitFor(() => expect(screen.queryByText("Assistant created")).not.toBeNull());
    // The catalog is rendered from the server payload, never from a hardcoded list.
    expect(screen.queryByText("Call queued")).not.toBeNull();
    expect(screen.queryByText("Assistants")).not.toBeNull();
    expect(screen.queryByText("Calls")).not.toBeNull();
  });

  it("presents an empty allowlist as an affirmative 'All events' state, not unchecked boxes", async () => {
    mocks.fetchWebhookSettings.mockResolvedValue(settings());
    render(<WebhookEventSubscriptions />);

    await waitFor(() => expect(screen.queryByText("All events")).not.toBeNull());
    // Every box reads as checked, because empty means all -- the opposite of what a page of
    // unchecked boxes would imply.
    for (const event of CATALOG) {
      expect((screen.getByLabelText(event.label) as HTMLInputElement).checked).toBe(true);
    }
  });

  it("shows the allowlist count when a subscription is stored", async () => {
    mocks.fetchWebhookSettings.mockResolvedValue(
      settings({ subscribedEventTypes: ["call.queued"], subscriptionMode: "allowlist" }),
    );
    render(<WebhookEventSubscriptions />);

    await waitFor(() => expect(screen.queryByText("1 of 3 events")).not.toBeNull());
    expect((screen.getByLabelText("Call queued") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Assistant created") as HTMLInputElement).checked).toBe(false);
  });

  it("saves a selection and adopts the server's normalized result", async () => {
    mocks.fetchWebhookSettings.mockResolvedValue(settings());
    // The server normalizes: deduplicated, canonical order. The form must adopt that.
    mocks.updateWebhookSettings.mockResolvedValue(
      settings({ subscribedEventTypes: ["assistant.created", "call.queued"], subscriptionMode: "allowlist" }),
    );
    render(<WebhookEventSubscriptions />);
    await waitFor(() => expect(screen.queryByLabelText("Call queued")).not.toBeNull());

    // Deselect one event, which turns "all" into an explicit allowlist of the other two.
    fireEvent.click(screen.getByLabelText("Assistant updated"));
    fireEvent.click(screen.getByRole("button", { name: /save events/i }));

    await waitFor(() => expect(mocks.updateWebhookSettings).toHaveBeenCalledTimes(1));
    expect(mocks.updateWebhookSettings.mock.calls[0]![0]).toEqual({
      subscribedEventTypes: ["assistant.created", "call.queued"],
    });
    await waitFor(() => expect(screen.queryByText("2 of 3 events")).not.toBeNull());
  });

  it("restores all-events mode by clearing the selection", async () => {
    mocks.fetchWebhookSettings.mockResolvedValue(
      settings({ subscribedEventTypes: ["call.queued"], subscriptionMode: "allowlist" }),
    );
    mocks.updateWebhookSettings.mockResolvedValue(settings());
    render(<WebhookEventSubscriptions />);
    await waitFor(() => expect(screen.queryByText("1 of 3 events")).not.toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /select all events/i }));
    expect(screen.queryByText("All events")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /save events/i }));
    await waitFor(() => expect(mocks.updateWebhookSettings).toHaveBeenCalledWith({ subscribedEventTypes: [] }));
  });

  it("reverts local edits with Reset without calling the server", async () => {
    mocks.fetchWebhookSettings.mockResolvedValue(
      settings({ subscribedEventTypes: ["call.queued"], subscriptionMode: "allowlist" }),
    );
    render(<WebhookEventSubscriptions />);
    await waitFor(() => expect(screen.queryByLabelText("Assistant created")).not.toBeNull());

    fireEvent.click(screen.getByLabelText("Assistant created"));
    expect(screen.queryByText("2 of 3 events")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /reset/i }));
    expect(screen.queryByText("1 of 3 events")).not.toBeNull();
    expect(mocks.updateWebhookSettings).not.toHaveBeenCalled();
  });

  it("surfaces a load failure and recovers on Retry", async () => {
    mocks.fetchWebhookSettings
      .mockRejectedValueOnce(new Error("Network unreachable"))
      .mockResolvedValueOnce(settings());
    render(<WebhookEventSubscriptions />);

    await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toContain("Network unreachable"));
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(screen.queryByText("Assistant created")).not.toBeNull());
  });

  it("keeps the pending selection visible when saving fails", async () => {
    mocks.fetchWebhookSettings.mockResolvedValue(settings());
    mocks.updateWebhookSettings.mockRejectedValue(new Error("Missing org:write"));
    render(<WebhookEventSubscriptions />);
    await waitFor(() => expect(screen.queryByLabelText("Call queued")).not.toBeNull());

    fireEvent.click(screen.getByLabelText("Call queued"));
    fireEvent.click(screen.getByRole("button", { name: /save events/i }));

    await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toContain("Missing org:write"));
    // The user's unsaved work must survive the failure so they can retry.
    expect(screen.queryByText("2 of 3 events")).not.toBeNull();
    expect((screen.getByRole("button", { name: /save events/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("disables editing without write permission", async () => {
    mocks.fetchWebhookSettings.mockResolvedValue(settings());
    render(<WebhookEventSubscriptions canEdit={false} />);
    await waitFor(() => expect(screen.queryByLabelText("Call queued")).not.toBeNull());

    for (const event of CATALOG) {
      expect((screen.getByLabelText(event.label) as HTMLInputElement).disabled).toBe(true);
    }
    expect(screen.queryByRole("button", { name: /save events/i })).toBeNull();
  });

  it("renders a domain the client does not have a label for", async () => {
    // A domain added server-side must still render rather than disappearing.
    mocks.fetchWebhookSettings.mockResolvedValue(
      settings({
        availableEventTypes: [
          { type: "future.thing", domain: "future_domain", label: "Future thing", description: "New." },
        ],
      }),
    );
    render(<WebhookEventSubscriptions />);
    await waitFor(() => expect(screen.queryByText("future_domain")).not.toBeNull());
    expect(screen.queryByText("Future thing")).not.toBeNull();
  });

  it("marks a deprecated event without hiding it", async () => {
    mocks.fetchWebhookSettings.mockResolvedValue(
      settings({
        availableEventTypes: [
          {
            type: "assistant.created", domain: "assistants", label: "Assistant created",
            description: "A new Assistant was created.", deprecated: { since: "2026-09-01" },
          },
        ],
      }),
    );
    render(<WebhookEventSubscriptions />);
    // A published event type is public contract: it stays subscribable while deprecated.
    await waitFor(() => expect(screen.queryByText("Deprecated")).not.toBeNull());
    expect(screen.queryByLabelText("Assistant created")).not.toBeNull();
  });
});
