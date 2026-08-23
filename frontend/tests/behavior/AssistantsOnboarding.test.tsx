import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AssistantsEmptyState } from "@/features/assistants/AssistantsEmptyState";
import { useAssistants } from "@/features/assistants/use-assistants";

function StoreHarness() {
  const store = useAssistants();
  if (!store.hydrated) return <p>hydrating</p>;

  return (
    <div>
      <output data-testid="count">{store.assistants.length}</output>
      <output data-testid="name">{store.selectedAssistant?.name ?? "none"}</output>
      <output data-testid="model">{store.selectedAssistant?.model.model ?? "none"}</output>
      <output data-testid="prompt">{store.selectedAssistant?.model.systemPrompt ?? "none"}</output>
      <button type="button" onClick={() => store.createAssistant()}>scratch</button>
      <button type="button" onClick={() => store.createAssistantFromTemplate("customer-support")}>support-template</button>
      <button
        type="button"
        onClick={() => {
          if (store.selectedAssistant) store.deleteAssistant(store.selectedAssistant.id);
        }}
      >
        delete-current
      </button>
    </div>
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("Assistant first-run onboarding", () => {
  it("offers scratch creation and the supported template choices", () => {
    const onCreateScratch = vi.fn();
    const onCreateTemplate = vi.fn();
    render(
      <AssistantsEmptyState
        onCreateScratch={onCreateScratch}
        onCreateTemplate={onCreateTemplate}
      />,
    );

    expect(screen.getByText("Create Your First Assistant")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Build from Template/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Create Assistant/i }));
    expect(onCreateScratch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Build from Template/i }));
    expect(screen.getByText("Customer Support Agent")).toBeTruthy();
    expect(screen.getByText("Sales SDR Qualifier")).toBeTruthy();
    expect(screen.getByText("Appointment Scheduler")).toBeTruthy();
    expect(screen.getByText("Inbound Call Router")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Customer Support Agent/i }));
    expect(onCreateTemplate).toHaveBeenCalledWith("customer-support");
  });

  it("starts with zero Assistants and persists a scratch-created Assistant", async () => {
    const first = render(<StoreHarness />);

    await waitFor(() => expect(screen.getByTestId("count").textContent).toBe("0"));
    expect(screen.getByTestId("name").textContent).toBe("none");

    fireEvent.click(screen.getByRole("button", { name: "scratch" }));
    await waitFor(() => expect(screen.getByTestId("count").textContent).toBe("1"));
    expect(screen.getByTestId("name").textContent).toBe("New Assistant 1");

    await waitFor(() => {
      const stored = JSON.parse(window.localStorage.getItem("acalys.assistants.v1") ?? "[]") as Array<{ name: string }>;
      expect(stored[0]?.name).toBe("New Assistant 1");
    });

    first.unmount();
    render(<StoreHarness />);
    await waitFor(() => expect(screen.getByTestId("name").textContent).toBe("New Assistant 1"));
  });

  it("applies template configuration and returns to empty state after the final delete", async () => {
    render(<StoreHarness />);
    await waitFor(() => expect(screen.getByTestId("count").textContent).toBe("0"));

    fireEvent.click(screen.getByRole("button", { name: "support-template" }));
    await waitFor(() => expect(screen.getByTestId("name").textContent).toBe("Customer Support Agent"));
    expect(screen.getByTestId("model").textContent).toBe("gpt-4.1");
    expect(screen.getByTestId("prompt").textContent).toContain("customer support voice agent");

    fireEvent.click(screen.getByRole("button", { name: "delete-current" }));
    await waitFor(() => expect(screen.getByTestId("count").textContent).toBe("0"));
    expect(screen.getByTestId("name").textContent).toBe("none");

    await waitFor(() => {
      expect(window.localStorage.getItem("acalys.assistants.v1")).toBe("[]");
    });
  });
});
