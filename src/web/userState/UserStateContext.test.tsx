// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserUserStateStore, createMemoryUserStateStore, type UserStateStore } from "./store";
import { usePersistentState, UserStateProvider, useSaveFailed } from "./UserStateContext";

afterEach(cleanup);

const decodeList = (raw: unknown): string[] => (Array.isArray(raw) ? raw.filter((item) => typeof item === "string") : []);

function Shortlist({ name }: { name: string }) {
  const [list, setList] = usePersistentState("shortlist", decodeList);
  const failed = useSaveFailed();
  return (
    <div>
      <output aria-label={name}>{list.join(",")}</output>
      <button type="button" onClick={() => setList((current) => [...current, `${name}${current.length}`])}>add in {name}</button>
      {failed && <p role="alert">not saved</p>}
    </div>
  );
}

function fakeStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
    clear: () => values.clear(),
  };
}

/** One localStorage seen from two tabs: a write in one raises "storage" in the other. */
function twoTabs() {
  const values = new Map<string, string>();
  const tab = () => {
    const listeners = new Set<(key: string | null) => void>();
    const store: UserStateStore = {
      read: (key) => (values.has(key) ? JSON.parse(values.get(key)!) : undefined),
      write: (key, value) => {
        const next = JSON.stringify(value);
        if (values.get(key) === next) return true;
        values.set(key, next);
        for (const notify of other().listeners) notify(key);
        return true;
      },
      onExternalChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    return { store, listeners };
  };
  const first = tab();
  const second = tab();
  function other(this: void) { return current === first ? second : first; }
  let current = first;
  const acting = (which: typeof first) => ({
    read: which.store.read,
    onExternalChange: which.store.onExternalChange,
    write: (key: string, value: unknown) => {
      current = which;
      return which.store.write(key, value);
    },
  } satisfies UserStateStore);
  return { values, first: acting(first), second: acting(second) };
}

describe("usePersistentState across tabs", () => {
  it("follows the other tab, so neither overwrites what the other saved", () => {
    const tabs = twoTabs();
    render(<UserStateProvider store={tabs.first}><Shortlist name="one" /></UserStateProvider>);
    render(<UserStateProvider store={tabs.second}><Shortlist name="two" /></UserStateProvider>);

    act(() => fireEvent.click(screen.getByRole("button", { name: "add in one" })));
    expect(screen.getByLabelText("one").textContent).toBe("one0");
    expect(screen.getByLabelText("two").textContent).toBe("one0");

    // Before, tab two still held [] and this wrote ["two0"] over tab one's home.
    act(() => fireEvent.click(screen.getByRole("button", { name: "add in two" })));
    expect(screen.getByLabelText("two").textContent).toBe("one0,two1");
    expect(screen.getByLabelText("one").textContent).toBe("one0,two1");
    expect(tabs.values.get("shortlist")).toBe('["one0","two1"]');
  });

  it("hears the browser's storage event for its own key and storage only", () => {
    const local = fakeStorage();
    const store = createBrowserUserStateStore(() => local);
    render(<UserStateProvider store={store}><Shortlist name="here" /></UserStateProvider>);
    const fromOtherTab = (key: string, value: string, storageArea: Storage = local) => act(() => {
      storageArea.setItem(key, value);
      const event = new StorageEvent("storage", { key, newValue: value });
      Object.defineProperty(event, "storageArea", { value: storageArea });
      window.dispatchEvent(event);
    });

    fromOtherTab("shortlist", '["elsewhere"]');
    expect(screen.getByLabelText("here").textContent).toBe("elsewhere");
    fromOtherTab("unrelated", '["x"]');
    fromOtherTab("shortlist", '["session"]', fakeStorage());
    expect(screen.getByLabelText("here").textContent).toBe("elsewhere");
  });
});

describe("a write the store could not keep", () => {
  it("is reported until a later write succeeds", () => {
    let full = true;
    const memory = createMemoryUserStateStore();
    const store: UserStateStore = { read: memory.read, write: (key, value) => (full ? false : memory.write(key, value)) };
    render(<UserStateProvider store={store}><Shortlist name="tab" /></UserStateProvider>);
    expect(screen.getByRole("alert").textContent).toBe("not saved");

    full = false;
    act(() => fireEvent.click(screen.getByRole("button", { name: "add in tab" })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(memory.read("shortlist")).toEqual(["tab0"]);
  });

  it("is what the browser store answers when storage is full or missing", () => {
    const full = { setItem: () => { throw new DOMException("full", "QuotaExceededError"); } } as unknown as Storage;
    expect(createBrowserUserStateStore(() => full).write("k", 1)).toBe(false);
    expect(createBrowserUserStateStore(() => undefined).write("k", 1)).toBe(false);
    expect(createBrowserUserStateStore(() => fakeStorage()).write("k", 1)).toBe(true);
  });
});
