import { describe, expect, it } from "vitest";
import { createBrowserUserStateStore } from "./store";

function fakeStorage(overrides: Partial<Storage> = {}): Storage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
    clear: () => values.clear(),
    ...overrides,
  };
}

describe("browser user-state store", () => {
  it("stores plain JSON under the given key, as before M6", () => {
    const storage = fakeStorage();
    const store = createBrowserUserStateStore(() => storage);
    store.write("soka-scorer-marks-v1", { a: "shortlisted" });
    expect(storage.values.get("soka-scorer-marks-v1")).toBe('{"a":"shortlisted"}');
    expect(store.read("soka-scorer-marks-v1")).toEqual({ a: "shortlisted" });
  });

  it("reads missing, unparsable, and blocked storage as undefined", () => {
    const storage = fakeStorage();
    storage.values.set("bad", "{not json");
    expect(createBrowserUserStateStore(() => storage).read("missing")).toBeUndefined();
    expect(createBrowserUserStateStore(() => storage).read("bad")).toBeUndefined();
    const blocked = fakeStorage({ getItem: () => { throw new DOMException("blocked", "SecurityError"); } });
    expect(createBrowserUserStateStore(() => blocked).read("any")).toBeUndefined();
    expect(createBrowserUserStateStore(() => undefined).read("any")).toBeUndefined();
  });
});
