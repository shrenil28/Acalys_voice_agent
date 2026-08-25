import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useUrlDebouncedString,
  useUrlList,
  useUrlListWithDefault,
  useUrlNumber,
  useUrlString,
  useUrlTab,
} from "@/lib/url-state";

/**
 * These hooks carry the filter and tab state for every list view, so the details that are
 * easy to get wrong are pinned here: that a default is written as the ABSENCE of its
 * parameter, that an explicitly empty selection is distinguishable from an absent one, that
 * unrelated URL state survives a write, and that a hand-edited value cannot smuggle an
 * unknown entry into a query.
 */

const navigation = vi.hoisted(() => ({
  search: new URLSearchParams(),
  replace: vi.fn(),
  pathname: "/logs",
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: navigation.replace, push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => navigation.search,
}));

function at(query: string) {
  navigation.search = new URLSearchParams(query);
}

/** The URL the hook navigated to, or null when it never wrote. */
function written(): string | null {
  const call = navigation.replace.mock.calls.at(-1);
  return call ? (call[0] as string) : null;
}

const TABS = ["Calls", "Chat", "Webhooks"] as const;

function TabProbe() {
  const [tab, setTab] = useUrlTab("tab", TABS, "Calls");
  return (
    <div>
      <span data-testid="value">{tab}</span>
      <button type="button" onClick={() => setTab("Webhooks")}>go webhooks</button>
      <button type="button" onClick={() => setTab("Calls")}>go calls</button>
    </div>
  );
}

function ListProbe({ allowed }: { allowed?: readonly string[] }) {
  const [value, setValue] = useUrlList("statuses", allowed);
  return (
    <div>
      <span data-testid="value">{value.join("|")}</span>
      <button type="button" onClick={() => setValue(["queued", "ended"])}>select</button>
      <button type="button" onClick={() => setValue([])}>clear</button>
    </div>
  );
}

function DefaultedListProbe() {
  const [value, setValue] = useUrlListWithDefault("cols", ["id", "cost"]);
  return (
    <div>
      <span data-testid="value">{value.join("|")}</span>
      <span data-testid="count">{value.length}</span>
      <button type="button" onClick={() => setValue([])}>deselect all</button>
      <button type="button" onClick={() => setValue(["id", "cost"])}>restore defaults</button>
    </div>
  );
}

function StringProbe() {
  const [value, setValue] = useUrlString("q");
  return (
    <div>
      <span data-testid="value">{value}</span>
      <button type="button" onClick={() => setValue("riley")}>search</button>
      <button type="button" onClick={() => setValue("")}>clear</button>
    </div>
  );
}

function DebouncedProbe() {
  const [value, setValue] = useUrlDebouncedString("q", 250);
  return (
    <div>
      <input aria-label="search" value={value} onChange={(e) => setValue(e.target.value)} />
    </div>
  );
}

function NumberProbe() {
  const [value, setValue] = useUrlNumber("size", 25, [25, 50, 100]);
  return (
    <div>
      <span data-testid="value">{value}</span>
      <button type="button" onClick={() => setValue(50)}>fifty</button>
    </div>
  );
}

beforeEach(() => {
  navigation.replace.mockClear();
  at("");
});

describe("URL view state", () => {
  it("reads a tab from the URL and writes the non-default one back", () => {
    at("tab=Webhooks");
    render(<TabProbe />);
    expect(screen.getByTestId("value").textContent).toBe("Webhooks");

    fireEvent.click(screen.getByText("go calls"));
    // The default is the absence of the parameter, so a clean URL and the default view are
    // the same thing rather than two states that happen to render alike.
    expect(written()).toBe("/logs");
  });

  it("falls back instead of rendering nothing when the parameter is not a real tab", () => {
    at("tab=NotATab");
    render(<TabProbe />);
    expect(screen.getByTestId("value").textContent).toBe("Calls");
  });

  it("preserves unrelated URL state when writing", () => {
    at("call=call_123&tab=Chat");
    render(<TabProbe />);
    fireEvent.click(screen.getByText("go webhooks"));
    const url = written() ?? "";
    // The open call must survive a tab change; a write that replaced the whole query string
    // would silently close the detail panel.
    expect(url).toContain("call=call_123");
    expect(url).toContain("tab=Webhooks");
  });

  it("normalises a list so the same selection always produces the same URL", () => {
    render(<ListProbe />);
    fireEvent.click(screen.getByText("select"));
    expect(written()).toBe("/logs?statuses=ended%2Cqueued");
  });

  it("passes an unvalidated list straight through, which is why callers must supply an allowlist", () => {
    // Without `allowed` the hook cannot know what is valid, so it returns what it was given.
    // Pinned so the contract is explicit: any caller whose values reach a query must pass an
    // allowlist, and the Calls panel does for its types and statuses.
    at("statuses=queued,not-a-status");
    render(<ListProbe />);
    expect(screen.getByTestId("value").textContent).toBe("queued|not-a-status");
  });

  it("drops an unknown list entry rather than passing it to a query", () => {
    at("statuses=queued,dropped-table");
    render(<ListProbe allowed={["queued", "ended"]} />);
    expect(screen.getByTestId("value").textContent).toBe("queued");
  });

  it("clears a list by removing its parameter", () => {
    at("statuses=queued");
    render(<ListProbe />);
    fireEvent.click(screen.getByText("clear"));
    expect(written()).toBe("/logs");
  });

  it("distinguishes a deselected list from an absent one when the default is non-empty", () => {
    render(<DefaultedListProbe />);
    // Absent means the default, not empty.
    expect(screen.getByTestId("value").textContent).toBe("id|cost");

    fireEvent.click(screen.getByText("deselect all"));
    // Written explicitly: an absent parameter would read back as the default and silently
    // undo the deselection on the next load.
    expect(written()).toBe("/logs?cols=none");
  });

  it("reads an explicitly empty selection back as empty", () => {
    at("cols=none");
    render(<DefaultedListProbe />);
    expect(screen.getByTestId("count").textContent).toBe("0");
  });

  it("drops the parameter when a defaulted list returns to its default, in any order", () => {
    at("cols=none");
    render(<DefaultedListProbe />);
    fireEvent.click(screen.getByText("restore defaults"));
    expect(written()).toBe("/logs");
  });

  it("writes search text to the URL", () => {
    render(<StringProbe />);
    fireEvent.click(screen.getByText("search"));
    expect(written()).toBe("/logs?q=riley");
  });

  it("clears search text by removing the parameter", () => {
    at("q=riley");
    render(<StringProbe />);
    expect(screen.getByTestId("value").textContent).toBe("riley");
    fireEvent.click(screen.getByText("clear"));
    expect(written()).toBe("/logs");
  });

  it("falls back for a number outside the offered sizes", () => {
    at("size=9999");
    render(<NumberProbe />);
    expect(screen.getByTestId("value").textContent).toBe("25");
  });

  it("falls back for a number that does not parse", () => {
    at("size=notanumber");
    render(<NumberProbe />);
    expect(screen.getByTestId("value").textContent).toBe("25");
  });

  it("writes a non-default number and omits the default", () => {
    render(<NumberProbe />);
    fireEvent.click(screen.getByText("fifty"));
    expect(written()).toBe("/logs?size=50");
  });

  it("keeps a search box responsive without writing a URL per keystroke", () => {
    vi.useFakeTimers();
    try {
      render(<DebouncedProbe />);
      const box = screen.getByLabelText("search") as HTMLInputElement;

      fireEvent.change(box, { target: { value: "r" } });
      fireEvent.change(box, { target: { value: "ri" } });
      fireEvent.change(box, { target: { value: "ril" } });
      // The box shows every keystroke immediately...
      expect(box.value).toBe("ril");
      // ...but nothing has been written yet, so typing does not put a navigation between
      // each character.
      expect(navigation.replace).not.toHaveBeenCalled();

      vi.advanceTimersByTime(300);
      expect(written()).toBe("/logs?q=ril");
      expect(navigation.replace).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not lose a keystroke typed while the previous value was being committed", () => {
    // The commit lands a render after the debounce fires, and the box stays live in between.
    // Adopting the committed value unconditionally overwrote the newer draft with the value
    // on its way out, and the next effect then saw draft === committed and never wrote the
    // missing character -- a keystroke silently dropped from a search box.
    vi.useFakeTimers();
    try {
      const { rerender } = render(<DebouncedProbe />);
      const box = () => screen.getByLabelText("search") as HTMLInputElement;

      fireEvent.change(box(), { target: { value: "ril" } });
      vi.advanceTimersByTime(300);
      expect(written()).toBe("/logs?q=ril");

      // The user keeps typing before the committed value reaches the hook.
      fireEvent.change(box(), { target: { value: "rile" } });

      // The URL now reports the older value, as it would after the replace resolves.
      at("q=ril");
      rerender(<DebouncedProbe />);

      // The newer keystroke survives...
      expect(box().value).toBe("rile");
      // ...and is what eventually reaches the URL.
      vi.advanceTimersByTime(300);
      expect(written()).toBe("/logs?q=rile");
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a search box from the URL so a reload keeps the filter", () => {
    at("q=riley");
    render(<DebouncedProbe />);
    expect((screen.getByLabelText("search") as HTMLInputElement).value).toBe("riley");
  });
});
