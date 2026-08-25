import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
}));

vi.mock("@/lib/api/api-keys", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/api-keys")>("@/lib/api/api-keys");
  return { ...actual, ...mocks };
});

import { ApiKeysView } from "@/features/api-keys/ApiKeysView";
import { scopeOf } from "@/features/api-keys/use-api-keys";
import type { OrganizationApiKey } from "@/lib/api/api-keys";

function key(overrides: Partial<OrganizationApiKey> = {}): OrganizationApiKey {
  return {
    id: "ak_1",
    name: "Server Key",
    prefix: "ak_live_0123456789abcdef",
    scopes: ["assistant:read", "assistant:write"],
    allowedOrigins: [],
    allowedAssistants: [],
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("API keys view", () => {
  it("renders keys from the server rather than inventing them", async () => {
    mocks.listApiKeys.mockResolvedValue([key({ name: "Production" })]);
    render(<ApiKeysView />);
    await waitFor(() => expect(screen.queryByText("Production")).not.toBeNull());
    expect(mocks.listApiKeys).toHaveBeenCalled();
  });

  it("never writes a key to browser storage", async () => {
    // The previous implementation minted tokens with crypto.randomUUID() and persisted them
    // here, so the page handed out credentials that authenticated nothing.
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    mocks.listApiKeys.mockResolvedValue([key()]);
    render(<ApiKeysView />);
    await waitFor(() => expect(screen.queryByText("Server Key")).not.toBeNull());
    const apiKeyWrites = setItem.mock.calls.filter(([name]) => String(name).includes("api-key"));
    expect(apiKeyWrites).toEqual([]);
    setItem.mockRestore();
  });

  it("masks a key it did not just create, and offers no way to reveal it", async () => {
    // The server stores only a hash, so there is no secret to reveal. The card shows the
    // masked placeholder rather than any part of the key, and the reveal control is absent
    // rather than present-and-useless.
    mocks.listApiKeys.mockResolvedValue([key()]);
    render(<ApiKeysView />);
    await waitFor(() => expect(screen.queryByLabelText("Hidden key")).not.toBeNull());
    expect(screen.queryByLabelText("Reveal key")).toBeNull();
    // Nothing key-shaped reaches the DOM for a key whose secret the server cannot re-read.
    expect(screen.queryByText(/ak_live_0123456789abcdef/)).toBeNull();
  });

  it("discloses the secret once after creation and says it cannot be retrieved again", async () => {
    mocks.listApiKeys.mockResolvedValue([]);
    mocks.createApiKey.mockResolvedValue({ ...key(), token: "ak_live_0123456789abcdef_supersecret" });
    render(<ApiKeysView />);
    await waitFor(() => expect(screen.queryAllByRole("button", { name: "Add Key" }).length).toBeGreaterThan(0));

    fireEvent.click(screen.getAllByRole("button", { name: "Add Key" })[0]!);
    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: "Production" } });
    fireEvent.click(screen.getByRole("button", { name: /Create .* Token/ }));

    await waitFor(() => expect(mocks.createApiKey).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByLabelText("Reveal key")).not.toBeNull());
    expect(screen.getByRole("status").textContent ?? "").toMatch(/only once/i);

    fireEvent.click(screen.getByLabelText("Reveal key"));
    expect(screen.queryByText("ak_live_0123456789abcdef_supersecret")).not.toBeNull();
  });

  it("sends only read scopes for a public key", async () => {
    // A browser-held key that can mutate resources is the failure this split prevents.
    mocks.listApiKeys.mockResolvedValue([]);
    mocks.createApiKey.mockResolvedValue({ ...key(), token: "t" });
    render(<ApiKeysView />);
    await waitFor(() => expect(screen.queryAllByRole("button", { name: "Add Key" }).length).toBe(2));

    fireEvent.click(screen.getAllByRole("button", { name: "Add Key" })[1]!);
    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: "Browser" } });
    fireEvent.click(screen.getByRole("button", { name: /Create .* Token/ }));

    await waitFor(() => expect(mocks.createApiKey).toHaveBeenCalledTimes(1));
    const sent = mocks.createApiKey.mock.calls[0]![0] as { scopes: string[] };
    expect(sent.scopes.every((scope) => scope.endsWith(":read"))).toBe(true);
    expect(sent.scopes).not.toContain("*");
  });

  it("keeps the dialog open with input intact when creation fails", async () => {
    mocks.listApiKeys.mockResolvedValue([]);
    mocks.createApiKey.mockRejectedValue(new Error("Origin must be '*' or an http(s) browser origin"));
    render(<ApiKeysView />);
    await waitFor(() => expect(screen.queryAllByRole("button", { name: "Add Key" }).length).toBeGreaterThan(0));

    fireEvent.click(screen.getAllByRole("button", { name: "Add Key" })[0]!);
    fireEvent.change(screen.getByLabelText(/name/i), { target: { value: "Production" } });
    fireEvent.click(screen.getByRole("button", { name: /Create .* Token/ }));

    // Closing over a failure would leave the user unsure whether the key exists.
    await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toMatch(/browser origin/));
    expect((screen.getByLabelText(/name/i) as HTMLInputElement).value).toBe("Production");
  });

  it("revokes rather than deletes, and keeps a revoked key visible", async () => {
    mocks.listApiKeys
      .mockResolvedValueOnce([key()])
      .mockResolvedValueOnce([key({ revokedAt: new Date().toISOString() })]);
    mocks.revokeApiKey.mockResolvedValue(undefined);
    render(<ApiKeysView />);
    await waitFor(() => expect(screen.queryByLabelText("Revoke Server Key")).not.toBeNull());

    fireEvent.click(screen.getByLabelText("Revoke Server Key"));
    await waitFor(() => expect(mocks.revokeApiKey).toHaveBeenCalledWith("ak_1"));
    // Still listed, so its audit history stays explicable.
    await waitFor(() => expect(screen.queryByText("Revoked")).not.toBeNull());
    expect(screen.queryByLabelText("Revoke Server Key")).toBeNull();
  });

  it("surfaces a load failure with a way to retry", async () => {
    mocks.listApiKeys
      .mockRejectedValueOnce(new Error("Network unreachable"))
      .mockResolvedValueOnce([key()]);
    render(<ApiKeysView />);
    await waitFor(() => expect(screen.getByRole("alert").textContent ?? "").toContain("Network unreachable"));
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(screen.queryByText("Server Key")).not.toBeNull());
  });
});

describe("key scope presentation", () => {
  it("treats any write capability as server-side", () => {
    expect(scopeOf(key({ scopes: ["assistant:read", "call:write"] }))).toBe("private");
    expect(scopeOf(key({ scopes: ["*"] }))).toBe("private");
  });

  it("treats a read-only key as browser-safe", () => {
    expect(scopeOf(key({ scopes: ["assistant:read", "call:read"] }))).toBe("public");
  });
});
