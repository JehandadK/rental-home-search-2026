// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildAgencyGazetteer } from "../../domain/agencyNames";
import { EMPTY_FILTERS, type ListingFilters } from "../../domain/filters";
import { listingKey } from "../../domain/listingKey";
import type { MarkMap } from "../../domain/marks";
import type { ReferenceCity } from "../../domain/referenceData";
import type { EnrichedListing } from "../../domain/types";
import { FilterPanel } from "./FilterPanel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const listing = (over: Partial<EnrichedListing>): EnrichedListing => ({
  name: "Test Bldg",
  address: "埼玉県草加市金明町1",
  city: "Soka",
  rent: 100_000,
  layout: "2LDK",
  sizeM2: 55,
  builtYear: 2010,
  stationWalkMin: 8,
  url: null,
  source: "test",
  geocoded: true,
  lat: 35.83,
  lon: 139.8,
  ...over,
});

const LISTINGS = [
  listing({ name: "A", city: "Soka", address: "埼玉県草加市金明町1", layout: "1K", agency: "Alpha Realty" }),
  listing({ name: "B", city: "Koshigaya", address: "埼玉県越谷市北越谷2", layout: "3LDK" }),
  listing({ name: "C", city: "Soka", address: "埼玉県草加市谷塚町3", layout: "2LDK" }),
];
const CITIES: ReferenceCity[] = [{ id: "soka", name: "Soka", nameLocal: "草加市" }];

function setup(over: { filters?: Partial<ListingFilters>; marks?: MarkMap; listings?: EnrichedListing[]; matchCount?: number } = {}) {
  const onUpdate = vi.fn();
  const onReset = vi.fn();
  const onClearMarks = vi.fn();
  const listings = over.listings ?? LISTINGS;
  render(
    <FilterPanel
      listings={listings}
      cities={CITIES}
      filters={{ ...EMPTY_FILTERS, ...over.filters }}
      onUpdate={onUpdate}
      onReset={onReset}
      marks={over.marks ?? {}}
      onClearMarks={onClearMarks}
      matchCount={over.matchCount ?? listings.length}
      agencyGazetteer={buildAgencyGazetteer([], [])}
    />,
  );
  return { onUpdate, onReset, onClearMarks };
}

describe("FilterPanel", () => {
  it("says how many listings match and how many filters are active", () => {
    setup({ matchCount: 2, filters: { minScore: 40, parking: "required" } });
    expect(screen.getByText("2 of 3 listings match")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Filters/ }).textContent).toContain("2");
  });

  it("shows no active-filter badge when nothing is filtered", () => {
    setup();
    expect(screen.getByRole("heading", { name: /Filters/ }).textContent).toBe("Filtersclear");
  });

  it("clears every filter from the clear button", () => {
    const { onReset } = setup();
    fireEvent.click(screen.getByRole("button", { name: "clear" }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  describe("min score", () => {
    it("shows the current threshold and reports a dragged value as a number", () => {
      const { onUpdate } = setup({ filters: { minScore: 35 } });
      const slider = screen.getAllByRole("slider")[0] as HTMLInputElement;
      expect(slider.value).toBe("35");
      expect(screen.getByText("35")).toBeTruthy();
      fireEvent.change(slider, { target: { value: "70" } });
      expect(onUpdate).toHaveBeenCalledWith({ minScore: 70 });
    });

    it("can be dragged back to zero", () => {
      const { onUpdate } = setup({ filters: { minScore: 35 } });
      fireEvent.change(screen.getAllByRole("slider")[0], { target: { value: "0" } });
      expect(onUpdate).toHaveBeenCalledWith({ minScore: 0 });
    });
  });

  describe("cities", () => {
    it("labels a city with its local name and offers each city once", () => {
      setup();
      expect(screen.getByRole("button", { name: "Soka · 草加" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Koshigaya" })).toBeTruthy();
      expect(screen.getAllByRole("button", { name: /Soka/ })).toHaveLength(1);
    });

    it("adds a city and drops neighbourhoods chosen under the old scope", () => {
      const { onUpdate } = setup({ filters: { cities: ["Soka"], areas: ["金明町"] } });
      fireEvent.click(screen.getByRole("button", { name: "Koshigaya" }));
      expect(onUpdate).toHaveBeenCalledWith({ cities: ["Soka", "Koshigaya"], areas: [] });
    });

    it("removes a selected city when it is tapped again", () => {
      const { onUpdate } = setup({ filters: { cities: ["Soka", "Koshigaya"] } });
      fireEvent.click(screen.getByRole("button", { name: "Soka · 草加" }));
      expect(onUpdate).toHaveBeenCalledWith({ cities: ["Koshigaya"], areas: [] });
    });

    it("goes back to every city", () => {
      const { onUpdate } = setup({ filters: { cities: ["Soka"], areas: ["金明町"] } });
      fireEvent.click(screen.getByRole("button", { name: "All cities" }));
      expect(onUpdate).toHaveBeenCalledWith({ cities: [], areas: [] });
    });
  });

  describe("neighbourhoods", () => {
    it("lists only the neighbourhoods of the selected cities", () => {
      setup({ filters: { cities: ["Soka"] } });
      expect(screen.getByRole("checkbox", { name: "金明町" })).toBeTruthy();
      expect(screen.getByRole("checkbox", { name: "谷塚町" })).toBeTruthy();
      expect(screen.queryByRole("checkbox", { name: "北越谷" })).toBeNull();
    });

    it("selects and deselects a neighbourhood", () => {
      const first = setup();
      fireEvent.click(screen.getByRole("checkbox", { name: "金明町" }));
      expect(first.onUpdate).toHaveBeenCalledWith({ areas: ["金明町"] });
      cleanup();
      const second = setup({ filters: { areas: ["金明町", "谷塚町"] } });
      fireEvent.click(screen.getByRole("checkbox", { name: "金明町" }));
      expect(second.onUpdate).toHaveBeenCalledWith({ areas: ["谷塚町"] });
    });

    it("narrows the list by search, but keeps a selected area visible", () => {
      setup({ filters: { areas: ["北越谷"] } });
      fireEvent.change(screen.getByPlaceholderText(/Search neighbourhoods/), { target: { value: "谷塚" } });
      expect(screen.getByRole("checkbox", { name: "谷塚町" })).toBeTruthy();
      expect(screen.queryByRole("checkbox", { name: "金明町" })).toBeNull();
      expect((screen.getByRole("checkbox", { name: "北越谷" }) as HTMLInputElement).checked).toBe(true);
    });

    it("says when a search matches nothing", () => {
      setup();
      fireEvent.change(screen.getByPlaceholderText(/Search neighbourhoods/), { target: { value: "zzz" } });
      expect(screen.getAllByText("no matches").length).toBeGreaterThan(0);
    });

    it("switches between include and exclude, and clears the choice", () => {
      const { onUpdate } = setup({ filters: { areas: ["金明町"], areaMode: "include" } });
      expect(screen.getByText("Only: 金明町")).toBeTruthy();
      const section = screen.getByText("Neighbourhood (町名)").closest("details")!;
      fireEvent.click(within(section).getByRole("button", { name: "exclude" }));
      expect(onUpdate).toHaveBeenCalledWith({ areaMode: "exclude" });
      fireEvent.click(within(section).getByRole("button", { name: "×" }));
      expect(onUpdate).toHaveBeenCalledWith({ areas: [] });
    });

    it("words an exclusion as \"Not\"", () => {
      setup({ filters: { areas: ["金明町"], areaMode: "exclude" } });
      expect(screen.getByText("Not: 金明町")).toBeTruthy();
    });
  });

  describe("agencies", () => {
    it("lists a known agency and toggles it by key", () => {
      const { onUpdate } = setup();
      fireEvent.click(screen.getByRole("checkbox", { name: /Alpha Realty/ }));
      expect(onUpdate).toHaveBeenCalledWith({ agencies: [expect.stringMatching(/^agency:Alpha/)] });
    });

    it("finds nothing for an agency that does not exist", () => {
      setup();
      fireEvent.change(screen.getByPlaceholderText(/Search agency/), { target: { value: "nobody" } });
      expect(screen.queryByRole("checkbox", { name: /Alpha Realty/ })).toBeNull();
    });
  });

  describe("rent and size", () => {
    it("reports a rent minimum and maximum as numbers", () => {
      const { onUpdate } = setup();
      const min = screen.getAllByPlaceholderText("min")[0];
      const max = screen.getAllByPlaceholderText("max")[0];
      fireEvent.change(min, { target: { value: "80000" } });
      expect(onUpdate).toHaveBeenLastCalledWith({ rentMin: 80000 });
      fireEvent.change(max, { target: { value: "120000" } });
      expect(onUpdate).toHaveBeenLastCalledWith({ rentMax: 120000 });
    });

    it("treats an emptied box as no limit", () => {
      const { onUpdate } = setup({ filters: { rentMin: 80000 } });
      const min = screen.getAllByPlaceholderText("min")[0] as HTMLInputElement;
      expect(min.value).toBe("80000");
      fireEvent.change(min, { target: { value: "" } });
      expect(onUpdate).toHaveBeenCalledWith({ rentMin: null });
    });

    it("reports size limits separately from rent", () => {
      const { onUpdate } = setup();
      fireEvent.change(screen.getAllByPlaceholderText("min")[1], { target: { value: "40" } });
      expect(onUpdate).toHaveBeenLastCalledWith({ sizeMin: 40 });
      fireEvent.change(screen.getAllByPlaceholderText("max")[1], { target: { value: "70" } });
      expect(onUpdate).toHaveBeenLastCalledWith({ sizeMax: 70 });
    });
  });

  describe("rooms", () => {
    it("offers the room minimums the data supports", () => {
      setup();
      expect(screen.getAllByRole("button", { name: /^\d\+$/ }).map((b) => b.textContent)).toEqual(["1+", "2+", "3+"]);
    });

    it("picks one minimum, and tapping it again clears it", () => {
      const first = setup();
      fireEvent.click(screen.getByRole("button", { name: "2+" }));
      expect(first.onUpdate).toHaveBeenCalledWith({ layouts: ["2"] });
      cleanup();
      const second = setup({ filters: { layouts: ["2"] } });
      fireEvent.click(screen.getByRole("button", { name: "2+" }));
      expect(second.onUpdate).toHaveBeenCalledWith({ layouts: [] });
    });

    it("shows no room chips when no listing has a layout", () => {
      setup({ listings: [listing({ layout: null })] });
      expect(screen.queryByText("Rooms (layout)")).toBeNull();
    });
  });

  describe("reach caps", () => {
    it("sets a cap in minutes", () => {
      const { onUpdate } = setup();
      const inputs = screen.getAllByLabelText(/^Maximum minutes to the/);
      expect(inputs.length).toBeGreaterThan(0);
      fireEvent.change(inputs[0], { target: { value: "15" } });
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(Object.values(onUpdate.mock.calls[0][0])).toEqual([15]);
    });

    it("treats zero or a negative cap as no cap", () => {
      const { onUpdate } = setup();
      const [first] = screen.getAllByLabelText(/^Maximum minutes to the/);
      fireEvent.change(first, { target: { value: "0" } });
      fireEvent.change(first, { target: { value: "-5" } });
      expect(onUpdate.mock.calls.map(([patch]) => Object.values(patch)[0])).toEqual([null, null]);
    });
  });

  describe("parking", () => {
    it("chooses a parking requirement", () => {
      const { onUpdate } = setup();
      fireEvent.click(screen.getByRole("button", { name: "must have" }));
      expect(onUpdate).toHaveBeenLastCalledWith({ parking: "required" });
      fireEvent.click(screen.getByRole("button", { name: "free only" }));
      expect(onUpdate).toHaveBeenLastCalledWith({ parking: "free" });
      fireEvent.click(screen.getByRole("button", { name: "any" }));
      expect(onUpdate).toHaveBeenLastCalledWith({ parking: "any" });
    });

    it("sets and clears a parking price cap", () => {
      const { onUpdate } = setup({ filters: { parkingMaxYen: 20000 } });
      const input = screen.getByLabelText("Max ¥/month") as HTMLInputElement;
      expect(input.value).toBe("20000");
      fireEvent.change(input, { target: { value: "15000" } });
      expect(onUpdate).toHaveBeenLastCalledWith({ parkingMaxYen: 15000 });
      fireEvent.change(input, { target: { value: "" } });
      expect(onUpdate).toHaveBeenLastCalledWith({ parkingMaxYen: null });
    });
  });

  describe("listing status", () => {
    it("summarises the current status in its header", () => {
      setup({ filters: { status: "active", newOnly: true, newWithinDays: 7 } });
      expect(screen.getByText("active only · new only (7d)")).toBeTruthy();
    });

    it("changes status, rented-out and likely-rented modes and the new-only toggle", () => {
      const { onUpdate } = setup();
      fireEvent.click(screen.getByRole("button", { name: "active only" }));
      expect(onUpdate).toHaveBeenLastCalledWith({ status: "active" });
      fireEvent.click(screen.getByRole("button", { name: "show rented out" }));
      expect(onUpdate).toHaveBeenLastCalledWith({ rentedOut: "show" });
      fireEvent.click(screen.getByRole("button", { name: "likely rented only" }));
      expect(onUpdate).toHaveBeenLastCalledWith({ likelyRented: "only" });
      fireEvent.click(screen.getByRole("button", { name: /new only/ }));
      expect(onUpdate).toHaveBeenLastCalledWith({ newOnly: true });
    });

    it("turns new-only off when it is on", () => {
      const { onUpdate } = setup({ filters: { newOnly: true } });
      fireEvent.click(screen.getByRole("button", { name: /new only/ }));
      expect(onUpdate).toHaveBeenCalledWith({ newOnly: false });
    });

    it("sets the days a listing counts as new, and pluralises them", () => {
      const { onUpdate } = setup({ filters: { newWithinDays: 1 } });
      expect(screen.getByText("1 day")).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Days a listing counts as new"), { target: { value: "14" } });
      expect(onUpdate).toHaveBeenCalledWith({ newWithinDays: 14 });
    });
  });

  describe("UR housing", () => {
    it("chooses how UR rooms are treated", () => {
      const { onUpdate } = setup({ filters: { ur: "show" } });
      expect(screen.getByText("shown")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "hide UR" }));
      expect(onUpdate).toHaveBeenLastCalledWith({ ur: "hide" });
      fireEvent.click(screen.getByRole("button", { name: "UR only" }));
      expect(onUpdate).toHaveBeenLastCalledWith({ ur: "only" });
    });
  });

  describe("decision marks", () => {
    it("filters by decision", () => {
      const { onUpdate } = setup();
      fireEvent.click(screen.getByRole("button", { name: "shortlist only" }));
      expect(onUpdate).toHaveBeenCalledWith({ markFilter: "shortlist" });
    });

    it("shows no mark summary or clear button when nothing is marked", () => {
      setup();
      expect(screen.queryByRole("button", { name: "clear marks" })).toBeNull();
    });

    it("summarises marks and clears them only after confirmation", () => {
      const marks: MarkMap = { [listingKey(LISTINGS[0])]: "shortlisted", [listingKey(LISTINGS[1])]: "taken" };
      const { onClearMarks } = setup({ marks });
      expect(screen.getByText(/1 candidate · ✕/)).toBeTruthy();

      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      fireEvent.click(screen.getByRole("button", { name: "clear marks" }));
      expect(confirm).toHaveBeenCalledWith("Remove all 2 decision marks?");
      expect(onClearMarks).not.toHaveBeenCalled();

      confirm.mockReturnValue(true);
      fireEvent.click(screen.getByRole("button", { name: "clear marks" }));
      expect(onClearMarks).toHaveBeenCalledTimes(1);
    });
  });
});
