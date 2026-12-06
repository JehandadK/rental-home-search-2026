// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPlaceCatalog, type DistanceParameterKey, type ReferencePlace } from "../../domain/places";
import { defaultSelection, type PlaceSelection } from "../../domain/placeSelection";
import { PlacePanel } from "./PlacePanel";

afterEach(cleanup);

const place = (category: string, name: string): ReferencePlace => ({
  id: `${category}-${name}`,
  category,
  name,
  lat: 35.8,
  lon: 139.8,
});

const stations = (count: number) => Array.from({ length: count }, (_, i) => place("station", `Station ${String(i + 1).padStart(3, "0")}`));

function setup(places: ReferencePlace[], chosen: Partial<PlaceSelection["byParameter"]> = {}) {
  const catalog = buildPlaceCatalog(places);
  const selection: PlaceSelection = { byParameter: { ...defaultSelection().byParameter, ...chosen } };
  const onToggle = vi.fn<(key: DistanceParameterKey, id: string) => void>();
  const onSetPlaces = vi.fn<(key: DistanceParameterKey, ids: string[] | null) => void>();
  const onReset = vi.fn();
  render(<PlacePanel catalog={catalog} selection={selection} onToggle={onToggle} onSetPlaces={onSetPlaces} onReset={onReset} />);
  return { catalog, onToggle, onSetPlaces, onReset };
}

/** The group of one criterion, found by its heading text. */
const group = (label: string) => {
  const name = screen.getAllByText(label, { selector: "span" })[0];
  return within(name.closest("details")!);
};

const FEW = [
  place("poi", "Al-Nur School"),
  place("poi", "Hikari Academy"),
  place("station", "Soka"),
  place("station", "Shin-Koshigaya"),
  place("station", "Kita-Senju"),
];

describe("PlacePanel", () => {
  it("offers one group per distance criterion", () => {
    setup(FEW);
    for (const label of ["Station", "Bus stop", "Kindergarten"]) {
      expect(screen.getAllByText(label, { selector: "span" }).length).toBeGreaterThan(0);
    }
  });

  it("has every place ticked, and says so, when nothing is narrowed", () => {
    setup(FEW);
    const stationGroup = group("Station");
    expect(stationGroup.getByText("nearest of all")).toBeTruthy();
    for (const name of ["Soka", "Shin-Koshigaya", "Kita-Senju"]) {
      expect((stationGroup.getByRole("checkbox", { name }) as HTMLInputElement).checked).toBe(true);
    }
  });

  it("ticks only the chosen places", () => {
    setup(FEW, { station: ["station:Soka"] });
    const stationGroup = group("Station");
    expect(stationGroup.getByText("only Soka")).toBeTruthy();
    expect((stationGroup.getByRole("checkbox", { name: "Soka" }) as HTMLInputElement).checked).toBe(true);
    expect((stationGroup.getByRole("checkbox", { name: "Kita-Senju" }) as HTMLInputElement).checked).toBe(false);
  });

  it("describes several chosen places and an empty choice", () => {
    setup(FEW, { station: ["station:Soka", "station:Kita-Senju"], poi1: [] });
    expect(group("Station").getByText("nearest of 2 chosen")).toBeTruthy();
    expect(group("Nearest private school").getByText("none chosen · not scored")).toBeTruthy();
  });

  it("reports a ticked place by parameter and place id", () => {
    const { onToggle } = setup(FEW);
    fireEvent.click(group("Station").getByRole("checkbox", { name: "Kita-Senju" }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("station", "station:Kita-Senju");
  });

  it("selects every place of a group with all, and none with clear", () => {
    const { onSetPlaces } = setup(FEW, { station: ["station:Soka"] });
    const stationGroup = group("Station");
    fireEvent.click(stationGroup.getByRole("button", { name: "all" }));
    expect(onSetPlaces).toHaveBeenLastCalledWith("station", null);
    fireEvent.click(stationGroup.getByRole("button", { name: "clear" }));
    expect(onSetPlaces).toHaveBeenLastCalledWith("station", []);
  });

  it("resets every group from the heading", () => {
    const { onReset } = setup(FEW);
    fireEvent.click(screen.getByRole("button", { name: "reset" }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("shows a group with no places as empty rather than failing", () => {
    setup([]);
    expect(group("Station").queryAllByRole("checkbox")).toHaveLength(0);
    expect(group("Station").getByText("nearest of all")).toBeTruthy();
  });

  it("opens the first two groups and folds the rest", () => {
    setup(FEW);
    const open = (label: string) => screen.getAllByText(label, { selector: "span" })[0].closest("details")!.open;
    expect(open("Nearest private school")).toBe(true);
    expect(open("Station")).toBe(false);
  });

  describe("long lists", () => {
    it("offers no search box for a short list", () => {
      setup(FEW);
      expect(group("Station").queryByPlaceholderText("Search…")).toBeNull();
    });

    it("offers a search box above twelve places, and narrows by name", () => {
      setup([...FEW, ...stations(20)]);
      const stationGroup = group("Station");
      fireEvent.change(stationGroup.getByPlaceholderText("Search…"), { target: { value: "Station 007" } });
      expect(stationGroup.getAllByRole("checkbox").map((box) => (box as HTMLInputElement).closest("label")!.textContent)).toEqual(["Station 007"]);
    });

    it("keeps a search from affecting another group", () => {
      setup([...FEW, ...stations(20), ...Array.from({ length: 15 }, (_, i) => place("busStop", `Stop ${i}`))]);
      fireEvent.change(group("Station").getByPlaceholderText("Search…"), { target: { value: "zzz" } });
      expect(group("Station").queryAllByRole("checkbox")).toHaveLength(0);
      expect(group("Bus stop").getAllByRole("checkbox").length).toBe(15);
    });

    it("lists at most 80 places and says how many are hidden", () => {
      setup(stations(100));
      const stationGroup = group("Station");
      expect(stationGroup.getAllByRole("checkbox")).toHaveLength(80);
      expect(stationGroup.getByText("+20 more — refine the search")).toBeTruthy();
    });

    // The "+N more" line counted the places the search had filtered out, not the ones cut off by the limit.
  it("reaches a hidden place by searching for it", () => {
      setup(stations(100));
      const stationGroup = group("Station");
      expect(stationGroup.queryByRole("checkbox", { name: "Station 100" })).toBeNull();
      fireEvent.change(stationGroup.getByPlaceholderText("Search…"), { target: { value: "Station 100" } });
      expect(stationGroup.getByRole("checkbox", { name: "Station 100" })).toBeTruthy();
      expect(stationGroup.queryByText(/more — refine/)).toBeNull();
    });
  });
});
