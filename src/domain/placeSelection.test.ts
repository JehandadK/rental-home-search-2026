import { beforeAll, describe, expect, it } from "vitest";
import { ProximityIndex } from "./proximityIndex";
import { applySelection, defaultSelection, describeSelection } from "./placeSelection";
import { loadCurrentReferenceModel } from "../storage/json/currentReference.contract";
import type { PlaceCatalog } from "./places";
import type { PlaceSelection } from "./placeSelection";

// The checked-in reference catalog, as the app loads it.
let PLACE_CATALOG: PlaceCatalog;
let DEFAULT_SELECTION: PlaceSelection;
beforeAll(async () => {
  PLACE_CATALOG = (await loadCurrentReferenceModel()).catalog;
  DEFAULT_SELECTION = defaultSelection();
});
import { haversineM } from "./geo";
import type { EnrichedListing } from "./types";

const listing = (lat: number, lon: number): EnrichedListing => ({
  name: "L",
  address: "埼玉県草加市",
  rent: 100_000,
  layout: "2LDK",
  sizeM2: 50,
  builtYear: 2010,
  stationWalkMin: null,
  url: null,
  source: "test",
  geocoded: true,
  lat,
  lon,
});

const placesInCategory = (category: string) => PLACE_CATALOG.inCategory(category);

// Near Soka station.
const SOKA = listing(35.8282, 139.8033);

describe("ProximityIndex", () => {
  let index: ProximityIndex;
  beforeAll(() => { index = new ProximityIndex([SOKA], PLACE_CATALOG); });

  it("measures the distance to a specific place", () => {
    const station = placesInCategory("station").find((p) => p.name === "草加")!;
    const d = index.distanceTo(0, station.id);
    expect(d).not.toBeNull();
    expect(d!).toBeCloseTo(haversineM(SOKA as never, station), 3);
  });

  it("finds the nearest place in a category", () => {
    const nearest = index.nearestIn(0, "station", null);
    // Soka station is a few hundred metres from the test coordinate.
    expect(nearest?.name).toBe("草加");
    expect(nearest!.distM).toBeLessThan(1000);
  });

  it("honours a restricted candidate set", () => {
    const yatsuka = placesInCategory("station").find((p) => p.name === "谷塚")!;
    const nearest = index.nearestIn(0, "station", new Set([yatsuka.id]));
    expect(nearest?.name).toBe("谷塚");
  });

  it("returns null when nothing is selected", () => {
    expect(index.nearestIn(0, "station", new Set())).toBeNull();
  });

  it("skips listings without coordinates", () => {
    const noCoords = { ...SOKA, lat: undefined, lon: undefined };
    const idx = new ProximityIndex([noCoords], PLACE_CATALOG);
    expect(idx.nearestIn(0, "station", null)).toBeNull();
  });
});

describe("applySelection", () => {
  let index: ProximityIndex;
  beforeAll(() => { index = new ProximityIndex([SOKA], PLACE_CATALOG); });

  it("resolves every distance parameter with the default selection", () => {
    const out = applySelection(SOKA, 0, index, DEFAULT_SELECTION);
    expect(out.station?.name).toBe("草加");
    // Soka is far nearer Al Sanad than Tokyo IQRA (Katsushika).
    expect(out.poi1?.name).toContain("Al Sanad");
    expect(out.poi2?.name).toBeTruthy();
    expect(out.school).toBeDefined();
    expect(out.busStop).toBeDefined();
    expect(out.childcareAny).toBeDefined();
  });

  it("measures the kindergarten to a 幼稚園 or こども園, and any childcare to a 保育園 too", () => {
    const hoikuen = placesInCategory("childcare").find((p) => p.name === "しんぜん保育園")!;
    const atHoikuen = listing(hoikuen.lat, hoikuen.lon);
    const idx = new ProximityIndex([atHoikuen], PLACE_CATALOG);
    const out = applySelection(atHoikuen, 0, idx, DEFAULT_SELECTION);
    expect(out.childcareAny).toMatchObject({ name: "しんぜん保育園", distM: 0 });
    expect(out.kindergarten?.name).not.toBe("しんぜん保育園");
    expect(out.kindergarten!.distM).toBeGreaterThan(0);
    // A hand-picked 保育園 counts in both views.
    const picked = applySelection(atHoikuen, 0, idx, {
      byParameter: { ...DEFAULT_SELECTION.byParameter, kindergarten: [hoikuen.id] },
    });
    expect(picked.kindergarten).toMatchObject({ name: "しんぜん保育園", distM: 0 });
  });

  it("re-targets a parameter without touching the source data", () => {
    const shinden = placesInCategory("station").find((p) => p.name === "新田")!;
    const out = applySelection(SOKA, 0, index, {
      byParameter: { ...DEFAULT_SELECTION.byParameter, station: [shinden.id] },
    });
    expect(out.station?.name).toBe("新田");
    // The original listing object is untouched.
    expect(SOKA.station).toBeUndefined();
  });

  it("scores the nearest mosque and honours a curated mosque set", () => {
    const mosques = placesInCategory("mosque");
    const all = applySelection(SOKA, 0, index, DEFAULT_SELECTION);
    const distances = mosques.map((mosque) => ({ mosque, d: haversineM(SOKA as never, mosque) }));
    const nearest = distances.sort((a, b) => a.d - b.d)[0].mosque;
    expect(all.poi2?.name).toBe(nearest.name);

    const chosen = mosques.find((mosque) => mosque.name !== nearest.name)!;
    const restricted = applySelection(SOKA, 0, index, {
      byParameter: { ...DEFAULT_SELECTION.byParameter, poi2: [chosen.id] },
    });
    expect(restricted.poi2?.name).toBe(chosen.name);
  });

  it("scores the nearest private school and honours a curated school set", () => {
    const schools = placesInCategory("poi");
    expect(schools.length).toBeGreaterThan(1);
    const nearest = [...schools].sort((a, b) => haversineM(SOKA as never, a) - haversineM(SOKA as never, b))[0];
    expect(applySelection(SOKA, 0, index, DEFAULT_SELECTION).poi1?.name).toBe(nearest.name);

    const chosen = schools.find((school) => school.name !== nearest.name)!;
    const restricted = applySelection(SOKA, 0, index, {
      byParameter: { ...DEFAULT_SELECTION.byParameter, poi1: [chosen.id] },
    });
    expect(restricted.poi1?.name).toBe(chosen.name);
  });

  it("clears a parameter when its selection is empty", () => {
    const out = applySelection(SOKA, 0, index, {
      byParameter: { ...DEFAULT_SELECTION.byParameter, poi1: [] },
    });
    expect(out.poi1).toBeUndefined();
  });
});

describe("describeSelection", () => {
  it("summarises the current choice", () => {
    expect(describeSelection(DEFAULT_SELECTION, "station", PLACE_CATALOG)).toBe("nearest of all");
    const one = placesInCategory("station")[0];
    expect(
      describeSelection(
        { byParameter: { ...DEFAULT_SELECTION.byParameter, station: [one.id] } },
        "station",
        PLACE_CATALOG,
      ),
    ).toContain(one.name);
  });
});

describe("place catalog", () => {
  it("gives every place a unique id", () => {
    const ids = new Set(PLACE_CATALOG.places.map((p) => p.id));
    expect(ids.size).toBe(PLACE_CATALOG.places.length);
  });
});

describe("an empty station choice", () => {
  it("marks the listing so the advertised 徒歩分 is not scored either", () => {
    const index = new ProximityIndex([SOKA], PLACE_CATALOG);
    const cleared = applySelection(SOKA, 0, index, { byParameter: { ...DEFAULT_SELECTION.byParameter, station: [] } });
    expect(cleared.station).toBeUndefined();
    expect(cleared.stationCleared).toBe(true);
    // Choosing again lifts the mark, even from an already cleared copy.
    expect(applySelection(cleared, 0, index, DEFAULT_SELECTION).stationCleared).toBeUndefined();
  });

  it("marks a non-empty station choice as narrowed, and the default as not", () => {
    const index = new ProximityIndex([SOKA], PLACE_CATALOG);
    expect(applySelection(SOKA, 0, index, DEFAULT_SELECTION).stationNarrowed).toBeUndefined();
    const id = placesInCategory("station")[0].id;
    const narrowed = applySelection(SOKA, 0, index, { byParameter: { ...DEFAULT_SELECTION.byParameter, station: [id] } });
    expect(narrowed.stationNarrowed).toBe(true);
    expect(narrowed.stationCleared).toBeUndefined();
    // Choosing again lifts the mark, and clearing is not narrowing.
    expect(applySelection(narrowed, 0, index, DEFAULT_SELECTION).stationNarrowed).toBeUndefined();
    expect(applySelection(narrowed, 0, index, { byParameter: { ...DEFAULT_SELECTION.byParameter, station: [] } }).stationNarrowed).toBeUndefined();
  });

  it("is described as not scored, not as the nearest of all", () => {
    const none = { byParameter: { ...DEFAULT_SELECTION.byParameter, station: [] } };
    expect(describeSelection(none, "station", PLACE_CATALOG)).toBe("none chosen · not scored");
  });
});
