// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReferenceDataSnapshot } from "../data-layer/contracts";
import type { EnrichedListing } from "../domain/types";
import { listingKey } from "../domain/listingKey";
import { App } from "./App";
import { createStaticWebDataClient } from "./data/staticClient";
import { WebDataBoundary } from "./data/WebDataBoundary";
import { createMemoryUserStateStore, LEGACY_USER_STATE_KEYS, USER_STATE_KEYS, type UserStateStore } from "./userState/store";
import { UserStateProvider } from "./userState/UserStateContext";
import {
  city,
  FIXTURE_LISTINGS,
  FIXTURE_REFERENCE,
  multipolygon,
  place,
  snapshot,
} from "./testing/referenceFixture.contract";

// jsdom has no canvas or scrolling; the map simply skips drawing.
window.HTMLCanvasElement.prototype.getContext = (() => null) as never;
window.HTMLElement.prototype.scrollIntoView = () => {};
window.HTMLElement.prototype.scrollTo = () => {};

afterEach(cleanup);

async function renderApp(
  reference: ReferenceDataSnapshot,
  listings: EnrichedListing[] = FIXTURE_LISTINGS,
  store: UserStateStore = createMemoryUserStateStore(),
) {
  render(
    <UserStateProvider store={store}>
      <WebDataBoundary client={createStaticWebDataClient({ listings, reference })}>
        {(data) => <App data={data} />}
      </WebDataBoundary>
    </UserStateProvider>,
  );
  return screen.findByRole("heading", { name: "Soka Rental Scorer" });
}

const placesPanel = () => screen.getByRole("heading", { name: /Places/ }).closest("section") as HTMLElement;
const placeNames = () => within(placesPanel()).queryAllByRole("checkbox")
  .map((input) => input.closest("label")?.textContent);

describe("App over a fake data client", () => {
  it("renders the listings, city chips, and places from the loaded data", async () => {
    await renderApp(FIXTURE_REFERENCE);
    expect(screen.getByText(/2 \/ 2 listings/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Soka · 草加" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Koshigaya · 越谷" })).toBeTruthy();
    expect(placeNames()).toEqual(expect.arrayContaining(["Test School", "Test Masjid", "草加", "草加小学校"]));
    // By default every private school counts, like every mosque.
    expect((within(placesPanel()).getByRole("checkbox", { name: "Test School" }) as HTMLInputElement).checked).toBe(true);
  });

  it("picks up added and removed cities and POIs without code changes", async () => {
    const changed = snapshot({
      cities: [...FIXTURE_REFERENCE.cities.records, city("city:yashio", "Yashio", "八潮市")],
      boundaries: [...FIXTURE_REFERENCE.boundaries.records, multipolygon("b:yashio", "city:yashio", 139.84, 35.82)],
      places: [
        ...FIXTURE_REFERENCE.places.records.filter((record) => record.name !== "Test Masjid"),
        place("p:library", "poi", "New Library", 35.81, 139.79),
        place("p:park", "park", "New Park", 35.81, 139.79),
      ],
    });
    await renderApp(changed, [
      ...FIXTURE_LISTINGS,
      { ...FIXTURE_LISTINGS[0], name: "Yashio House", city: "Yashio", address: "埼玉県八潮市1-1" },
    ]);
    expect(screen.getByText(/3 \/ 3 listings/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Yashio · 八潮" })).toBeTruthy();
    const names = placeNames();
    expect(names).toEqual(expect.arrayContaining(["Test School", "New Library"]));
    expect(names).not.toContain("Test Masjid");

    // A new POI counts towards the nearest private school without code changes.
    expect((within(placesPanel()).getByRole("checkbox", { name: "New Library" }) as HTMLInputElement).checked).toBe(true);
  });

  it("stays usable with no listings and an empty reference catalog", async () => {
    await renderApp(snapshot({}), []);
    expect(screen.getByText(/0 \/ 0 listings/)).toBeTruthy();
    expect(screen.getByText(/No listings have been published yet/)).toBeTruthy();
    expect(within(placesPanel()).queryAllByRole("checkbox")).toEqual([]);
  });
});

describe("user state across reloads", () => {
  it("restores filters, place choices, and marks from the store, under the pre-M6 keys", async () => {
    // A mark saved by an earlier session, in the pre-M6 format.
    const houseA = FIXTURE_LISTINGS[0];
    const store = createMemoryUserStateStore({
      [USER_STATE_KEYS.marks]: { [`${houseA.name}|${houseA.address}|${houseA.rent}`]: "shortlisted" },
    });
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    fireEvent.click(screen.getByRole("button", { name: "Koshigaya · 越谷" }));
    expect(screen.getByText(/1 \/ 2 listings/)).toBeTruthy();
    fireEvent.click(within(placesPanel()).getByRole("checkbox", { name: "Test School" }));
    const stationBox = within(placesPanel()).getByRole("checkbox", { name: "草加" });
    fireEvent.click(stationBox);

    expect(store.read(USER_STATE_KEYS.filters)).toMatchObject({ cities: ["Koshigaya"] });
    // Toggling one place while "all" count narrows the choice to that place.
    expect(store.read(USER_STATE_KEYS.placeSelection)).toMatchObject({ byParameter: { poi1: ["poi:Test School"], station: ["station:草加"] } });

    // A reload: a fresh app over the same store.
    cleanup();
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    expect(screen.getByText(/1 \/ 2 listings/)).toBeTruthy();
    expect(within(placesPanel()).getByText("only 草加")).toBeTruthy();
    expect(within(placesPanel()).getByText("only Test School")).toBeTruthy();
    expect(screen.getByText(/★1 shortlisted/)).toBeTruthy();
  });

  it("migrates a v1 private-school target to the nearest of all private schools", async () => {
    const store = createMemoryUserStateStore({
      [LEGACY_USER_STATE_KEYS.placeSelection]: { byParameter: { poi1: ["poi:Test School"], station: ["station:草加"] } },
    });
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    expect(store.read(USER_STATE_KEYS.placeSelection)).toMatchObject({ byParameter: { poi1: null, station: ["station:草加"] } });
    expect(within(placesPanel()).getByText("only 草加")).toBeTruthy();
  });

  it("keeps the comparison and notes, and compares homes the filters hide", async () => {
    const store = createMemoryUserStateStore();
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    const [houseA, houseB] = FIXTURE_LISTINGS;
    expect(screen.queryByRole("region", { name: "Compare homes" })).toBeNull();

    fireEvent.click(screen.getByLabelText(`Compare ${houseA.name}`));
    fireEvent.click(screen.getByLabelText(`Compare ${houseB.name}`));
    const panel = screen.getByRole("region", { name: "Compare homes" });
    expect(within(panel).getByRole("columnheader", { name: new RegExp(houseA.name) })).toBeTruthy();
    expect(within(panel).getByRole("columnheader", { name: new RegExp(houseB.name) })).toBeTruthy();
    expect(store.read(USER_STATE_KEYS.compare)).toHaveLength(2);

    // Open a row and leave a note; collapsing the row saves it.
    const row = screen.getAllByText(houseA.name).find((el) => el.closest("tbody tr td"))!.closest("tr")!;
    fireEvent.click(row);
    fireEvent.change(screen.getByLabelText(/My notes/), { target: { value: "Ask about parking" } });
    fireEvent.click(row);
    expect(Object.values(store.read(USER_STATE_KEYS.notes) as object)).toEqual([
      expect.objectContaining({ text: "Ask about parking", viewingAt: null }),
    ]);
    expect(within(panel).getByText("Ask about parking")).toBeTruthy();

    // A reload, with a city filter that hides one of the pinned homes.
    cleanup();
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    fireEvent.click(screen.getByRole("button", { name: "Koshigaya · 越谷" }));
    const reloaded = screen.getByRole("region", { name: "Compare homes" });
    expect(within(reloaded).getAllByRole("columnheader", { name: /Fixture House/ })).toHaveLength(2);
    expect(within(reloaded).getByText("filtered out")).toBeTruthy();
    expect(within(reloaded).getByText("Ask about parking")).toBeTruthy();
  });

  it("opens a home from a #home=<key> link: pinned to Compare, then the hash is cleared", async () => {
    const store = createMemoryUserStateStore();
    const house = FIXTURE_LISTINGS[1];
    const key = listingKey(house);
    window.history.replaceState(null, "", `/#home=${encodeURIComponent(key)}`);
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    expect(store.read(USER_STATE_KEYS.compare)).toEqual([key]);
    expect(within(screen.getByRole("region", { name: "Compare homes" })).getByRole("columnheader", { name: new RegExp(house.name) })).toBeTruthy();
    expect(window.location.hash).toBe("");

    // A link followed while the page is open works too, and does not pin a home twice.
    act(() => { window.location.hash = `#home=${encodeURIComponent(key)}`; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(store.read(USER_STATE_KEYS.compare)).toEqual([key]);
    expect(window.location.hash).toBe("");

    // A key the data does not hold is left alone.
    act(() => { window.location.hash = "#home=never-was"; window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(store.read(USER_STATE_KEYS.compare)).toEqual([key]);
    window.history.replaceState(null, "", "/");
  });

  it("opens a linked home the filters hide in Compare, and scrolls there", async () => {
    const store = createMemoryUserStateStore({ [USER_STATE_KEYS.filters]: { rentMax: 1_000 } });
    const house = FIXTURE_LISTINGS[1];
    const key = listingKey(house);
    const scrolled = vi.spyOn(window.HTMLElement.prototype, "scrollIntoView");
    window.history.replaceState(null, "", `/#home=${encodeURIComponent(key)}`);
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    const panel = await screen.findByRole("region", { name: "Compare homes" });
    expect(within(panel).getByRole("columnheader", { name: new RegExp(house.name) })).toBeTruthy();
    await waitFor(() => expect(scrolled.mock.contexts).toContain(document.getElementById("compare")));
    expect(store.read(USER_STATE_KEYS.compare)).toEqual([key]);
    expect(window.location.hash).toBe("");
    scrolled.mockRestore();
  });

  it("opens a linked home on its own when the filters hide it and Compare is full", async () => {
    const pinned = [1, 2, 3, 4].map((n) => ({ ...FIXTURE_LISTINGS[0], id: `pinned-${n}`, name: `Pinned House ${n}` }));
    const linked = { ...FIXTURE_LISTINGS[0], id: "linked-home", name: "Linked House" };
    const store = createMemoryUserStateStore({
      [USER_STATE_KEYS.filters]: { rentMax: 1_000 },
      [USER_STATE_KEYS.compare]: pinned.map(listingKey),
    });
    window.history.replaceState(null, "", "/#home=linked-home");
    await renderApp(FIXTURE_REFERENCE, [...pinned, linked], store);
    const review = await screen.findByRole("dialog", { name: /Linked home/ });
    expect(within(review).getByRole("article", { name: "Linked House" })).toBeTruthy();
    expect(store.read(USER_STATE_KEYS.compare)).toEqual(pinned.map(listingKey));
    expect(window.location.hash).toBe("");
  });

  it("unpins compared homes that have left the data", async () => {
    const store = createMemoryUserStateStore({
      [USER_STATE_KEYS.compare]: ["gone|nowhere|1", "also-gone", "still-gone", "never-was"],
    });
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    expect(store.read(USER_STATE_KEYS.compare)).toEqual([]);
    const box = screen.getByLabelText(`Compare ${FIXTURE_LISTINGS[0].name}`) as HTMLInputElement;
    expect(box.disabled).toBe(false);
    fireEvent.click(box);
    expect(store.read(USER_STATE_KEYS.compare)).toHaveLength(1);
  });

  it("falls back to defaults when stored state is corrupt", async () => {
    const store = createMemoryUserStateStore({
      [USER_STATE_KEYS.filters]: "not an object",
      [USER_STATE_KEYS.placeSelection]: [1, 2, 3],
      [USER_STATE_KEYS.marks]: { "Fixture House A": "maybe" },
      [USER_STATE_KEYS.scoringConfig]: 17,
      [USER_STATE_KEYS.customListings]: { name: "not a list" },
    });
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    expect(screen.getByText(/2 \/ 2 listings/)).toBeTruthy();
    expect((within(placesPanel()).getByRole("checkbox", { name: "Test School" }) as HTMLInputElement).checked).toBe(true);
  });
});

describe("weight presets and empty results", () => {
  it("applies a preset, saves the current weights under a name, and keeps it across reloads", async () => {
    const store = createMemoryUserStateStore();
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    const presets = screen.getByRole("group", { name: "Weight presets" });
    expect(within(presets).getByRole("button", { name: "Balanced" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(within(presets).getByRole("button", { name: "Commuter" }));
    expect(within(presets).getByRole("button", { name: "Commuter" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(presets).getByRole("button", { name: "Balanced" }).getAttribute("aria-pressed")).toBe("false");
    expect((store.read(USER_STATE_KEYS.scoringConfig) as { weights: { station: number } }).weights.station).toBe(16);

    fireEvent.click(within(presets).getByRole("button", { name: "Save current as…" }));
    fireEvent.change(within(presets).getByLabelText("Preset name"), { target: { value: "Station first" } });
    fireEvent.click(within(presets).getByRole("button", { name: "Save" }));
    expect(store.read(USER_STATE_KEYS.weightPresets)).toEqual([expect.objectContaining({ label: "Station first" })]);

    cleanup();
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    const reloaded = screen.getByRole("group", { name: "Weight presets" });
    fireEvent.click(within(reloaded).getByRole("button", { name: "Balanced" }));
    fireEvent.click(within(reloaded).getByRole("button", { name: "Station first" }));
    expect(within(reloaded).getByRole("button", { name: "Station first" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(reloaded).getByRole("button", { name: "Delete preset Station first" }));
    expect(store.read(USER_STATE_KEYS.weightPresets)).toEqual([]);

    // A built-in's name is not reused, so the two chips stay distinguishable.
    fireEvent.click(within(reloaded).getByRole("button", { name: "Save current as…" }));
    fireEvent.change(within(reloaded).getByLabelText("Preset name"), { target: { value: "commuter" } });
    fireEvent.click(within(reloaded).getByRole("button", { name: "Save" }));
    expect(within(reloaded).getByRole("button", { name: "commuter (mine)" })).toBeTruthy();
  });

  it("says which filter to clear when nothing matches", async () => {
    const store = createMemoryUserStateStore({ [USER_STATE_KEYS.filters]: { rentMax: 1_000 } });
    await renderApp(FIXTURE_REFERENCE, FIXTURE_LISTINGS, store);
    expect(screen.getByText("No listings match these filters.")).toBeTruthy();
    expect(screen.getByText("→ 2 listings")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear rent range" }));
    expect(screen.getByText(/2 \/ 2 listings/)).toBeTruthy();
    expect(screen.queryByText("No listings match these filters.")).toBeNull();
  });

  it("badges and filters UR rooms, while the UR estate layer ignores the filters", async () => {
    const withEstate = snapshot({
      cities: [...FIXTURE_REFERENCE.cities.records],
      boundaries: [...FIXTURE_REFERENCE.boundaries.records],
      places: [
        ...FIXTURE_REFERENCE.places.records,
        place("p:ur", "urDanchi", "コンフォール松原", 35.83, 139.8, { attributes: { urCode: "50_4090", cityId: "city:soka" } }),
      ],
    });
    await renderApp(withEstate, [
      ...FIXTURE_LISTINGS,
      { ...FIXTURE_LISTINGS[0], name: "ＵＲコンフォール松原", source: "suumo" },
      { ...FIXTURE_LISTINGS[0], id: "ur-50_4090-000010701", name: "コンフォール松原 1-101", source: "ur" },
    ]);
    const urBadges = () => screen.queryAllByTitle(/^UR賃貸: leased by UR directly/);
    expect(screen.getByText(/4 \/ 4 listings.* · 2 UR/)).toBeTruthy();
    expect(urBadges()).toHaveLength(2);
    expect(screen.getByRole("button", { name: "UR estates" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("UR estate · vacancy")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "UR only" }));
    expect(screen.getByText(/2 \/ 4 listings/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "hide UR" }));
    expect(screen.getByText(/2 \/ 4 listings.* · 2 UR \(hidden\)/)).toBeTruthy();
    expect(urBadges()).toHaveLength(0);
    // The estate is still on the map.
    expect(screen.getByText("UR estate · vacancy")).toBeTruthy();
  });

  it("does not blame the filters when there is simply no data", async () => {
    await renderApp(FIXTURE_REFERENCE, []);
    expect(screen.getByText("No listings to show yet.")).toBeTruthy();
    expect(screen.queryByText("No listings match these filters.")).toBeNull();
  });
});

describe("the filters drawer at phone width", () => {
  /** A matchMedia whose answer the test can change, as a rotation or resize would. */
  function stubMatchMedia(initial: boolean) {
    let matches = initial;
    const listeners = new Set<() => void>();
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      get matches() { return matches; },
      media: query,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    })) as unknown as typeof window.matchMedia;
    return {
      set(next: boolean) {
        matches = next;
        act(() => listeners.forEach((listener) => listener()));
      },
      restore() { window.matchMedia = original; },
    };
  }

  it("puts the rest of the page out of reach while open, and returns the focus to its button", async () => {
    const media = stubMatchMedia(true);
    try {
      await renderApp(FIXTURE_REFERENCE);
      const toggle = screen.getByRole("button", { name: /Filters & weights/ });
      const header = screen.getByRole("banner");
      const homes = screen.getByRole("heading", { name: /Ranked listings/ }).closest("section")!.parentElement!;
      expect(header.hasAttribute("inert")).toBe(false);

      fireEvent.click(toggle);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Show \d+ homes$/ }));
      expect(header.hasAttribute("inert")).toBe(true);
      expect(homes.hasAttribute("inert")).toBe(true);
      expect(toggle.hasAttribute("inert")).toBe(true);

      // Rotated to a wide screen, the drawer is the ordinary sidebar: nothing is held back.
      media.set(false);
      expect(header.hasAttribute("inert")).toBe(false);
      expect(homes.hasAttribute("inert")).toBe(false);
      media.set(true);
      expect(homes.hasAttribute("inert")).toBe(true);

      fireEvent.keyDown(window, { key: "Escape" });
      expect(header.hasAttribute("inert")).toBe(false);
      expect(homes.hasAttribute("inert")).toBe(false);
      expect(document.activeElement).toBe(toggle);
    } finally {
      media.restore();
    }
  });
});
