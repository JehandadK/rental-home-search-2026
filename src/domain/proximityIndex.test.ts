/**
 * The index must answer exactly as the full distance matrix it replaced:
 * same place, same rounded metres, same tie-break. `matrixNearest` below is
 * that matrix's algorithm, kept here as the reference.
 */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { haversineM } from "./geo";
import { buildPlaceCatalog, isKindergarten, SCORED_CATEGORIES, type CatalogPlace, type PlaceCatalog, type PlaceCategory } from "./places";
import { ProximityIndex } from "./proximityIndex";
import { buildReferenceModel } from "./referenceData";
import type { EnrichedListing, Proximity } from "./types";

/** Stored data can hold null where the type says undefined; the index treats both as "no coordinates". */
type Coordinates = { lat?: number | null; lon?: number | null };

/** The old ProximityIndex: every distance into a Float32Array, then a scan in catalog order. */
function matrixNearest(
  listing: Coordinates,
  places: readonly CatalogPlace[],
  allowedIds: ReadonlySet<string> | null,
  accept?: (place: CatalogPlace) => boolean,
): Proximity | null {
  const distances = new Float32Array(places.length);
  if (listing.lat == null || listing.lon == null) distances.fill(Number.NaN);
  else places.forEach((place, j) => { distances[j] = haversineM({ lat: listing.lat!, lon: listing.lon! }, place); });
  let bestDist = Infinity;
  let bestPlace: CatalogPlace | null = null;
  for (let j = 0; j < places.length; j++) {
    if (allowedIds && !allowedIds.has(places[j].id)) continue;
    if (accept && !accept(places[j])) continue;
    const d = distances[j];
    if (Number.isNaN(d) || d >= bestDist) continue;
    bestDist = d;
    bestPlace = places[j];
  }
  return bestPlace ? { name: bestPlace.name, distM: Math.round(bestDist), walkMin: 0 } : null;
}

/** A small deterministic generator, so a failure can be reproduced. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const asListing = (coordinates: Coordinates, i: number): EnrichedListing =>
  ({ name: `home ${i}`, address: "", rent: 1, url: null, source: "test", geocoded: coordinates.lat != null, ...coordinates }) as EnrichedListing;

/** Compare every kind of lookup the app makes, for each listing and category. */
function expectSameAsMatrix(listings: readonly EnrichedListing[], catalog: PlaceCatalog, categories: readonly PlaceCategory[], random: () => number) {
  const index = new ProximityIndex(listings, catalog, categories);
  let compared = 0;
  for (const category of categories) {
    const places = catalog.inCategory(category);
    const some = new Set(places.filter(() => random() < 0.3).map((place) => place.id));
    const one = new Set(places.length ? [places[Math.floor(random() * places.length)].id] : []);
    const lookups: [ReadonlySet<string> | null, ((place: CatalogPlace) => boolean) | undefined][] = [
      [null, undefined], [some, undefined], [one, undefined], [new Set(), undefined], [null, isKindergarten], [some, isKindergarten],
    ];
    listings.forEach((listing, i) => {
      for (const [allowed, accept] of lookups) {
        expect(index.nearestIn(i, category, allowed, accept), `${category} for ${listing.name}`)
          .toEqual(matrixNearest(listing, places, allowed, accept));
        compared++;
      }
      const target = places[Math.floor(random() * places.length)];
      if (!target) return;
      const expected = listing.lat == null || listing.lon == null
        ? null
        : Math.fround(haversineM({ lat: listing.lat, lon: listing.lon }, target));
      expect(index.distanceTo(i, target.id)).toBe(expected);
    });
  }
  return compared;
}

describe("ProximityIndex against the full distance matrix", () => {
  it("gives the same nearest place for scattered, clustered and coincident places", () => {
    const random = seeded(20261206);
    const near = (centre: number, spread: number) => centre + (random() - 0.5) * spread;
    const places = [
      // A dense town, places stacked on one point (ties), and a few far away.
      ...Array.from({ length: 300 }, (_, i) => ({ id: `stop:${i}`, category: "busStop", name: `stop ${i}`, lat: near(35.83, 0.2), lon: near(139.8, 0.2) })),
      ...Array.from({ length: 12 }, (_, i) => ({ id: `twin:${i}`, category: "busStop", name: `twin ${i}`, lat: 35.83, lon: 139.8 })),
      ...Array.from({ length: 40 }, (_, i) => ({ id: `mosque:${i}`, category: "mosque", name: `mosque ${i % 7}`, lat: near(36, 10), lon: near(138, 12) })),
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `care:${i}`, category: "childcare", name: `care ${i}`, lat: near(35.83, 0.1), lon: near(139.8, 0.1),
        attributes: { facilityType: i % 3 === 0 ? "hoikuen" : "kindergarten" },
      })),
      { id: "lonely", category: "carAuction", name: "lonely", lat: 35.7, lon: 139.9 },
    ];
    const catalog = buildPlaceCatalog(places as never);
    const listings = [
      ...Array.from({ length: 150 }, () => ({ lat: near(35.83, 0.3), lon: near(139.8, 0.3) })),
      // Exactly on the stacked places, on a place's own latitude, far outside, and without coordinates.
      { lat: 35.83, lon: 139.8 },
      { lat: places[5].lat, lon: 139.75 },
      { lat: 43.06, lon: 141.35 },
      { lat: 26.2, lon: 127.68 },
      { lat: null, lon: null },
      { lat: 35.83, lon: undefined },
    ].map(asListing);
    const compared = expectSameAsMatrix(listings, catalog, catalog.categories, random);
    expect(compared).toBeGreaterThan(3000);
    // An unindexed category answers nothing, as before.
    const partial = new ProximityIndex(listings, catalog, ["mosque"]);
    expect(partial.nearestIn(0, "busStop", null)).toBeNull();
    expect(partial.distanceTo(0, "stop:1")).toBeNull();
    expect(partial.size).toBe(listings.length);
  });

  const LISTINGS = "data/listings.json";
  const REFERENCE = "public/data/reference.json";
  it.skipIf(!existsSync(LISTINGS) || !existsSync(REFERENCE))(
    "gives the same nearest place for a sample of the real listings and every scored place",
    () => {
      const all = JSON.parse(readFileSync(LISTINGS, "utf8")) as EnrichedListing[];
      const { catalog } = buildReferenceModel(JSON.parse(readFileSync(REFERENCE, "utf8")));
      // Every 23rd home: some 300 of them, across all cities and portals.
      const sample = all.filter((_, i) => i % 23 === 0);
      expect(sample.length).toBeGreaterThan(100);
      const compared = expectSameAsMatrix(sample, catalog, SCORED_CATEGORIES, seeded(7));
      expect(compared).toBeGreaterThan(10_000);
    },
    60_000,
  );
});
