/**
 * Runtime distance index.
 *
 * Instead of baking one "nearest place" per parameter into the listing data
 * at enrichment time, the browser finds the nearest place on demand. That way
 * the dashboard can change which places count — a single station, only 幼稚園,
 * a hand-picked shortlist of schools — and the scores update at once, with no
 * re-run of the scrape/enrich pipeline.
 *
 * This used to hold the full listing × place distance matrix. At 7,054
 * listings × 2,515 scored places that was 17.7 million haversines and a 71 MB
 * Float32Array built in the dashboard's first render (about 2.5 s), although
 * every reader only ever asks for the nearest place. Now nothing is measured
 * up front: each category keeps its places sorted by latitude, and a lookup
 * walks outward from the listing's latitude, stopping once the north–south
 * gap alone exceeds the best distance found, and passing over any place whose
 * east–west gap alone already does. No place left out can be nearer, so the
 * answer is the one the matrix gave, for a handful of haversines per lookup
 * instead of every place in the category.
 *
 * Results are kept identical to the matrix, down to its Float32 rounding and
 * its tie-break (the earlier place in the catalog wins): see the equality
 * test beside this file.
 *
 * The index reads whatever catalog it is given, so adding places or
 * categories to the reference data needs no code change here. Pass
 * `categories` to index only some of them: the app skips map-only categories
 * such as the ~2,000 Kanto rail stations.
 */
import type { EnrichedListing, Proximity } from "./types";
import { haversineM } from "./geo";
import type { CatalogPlace, PlaceCatalog, PlaceCategory } from "./places";

/** One category's places, and the order to visit them in from a given latitude. */
interface CategoryBlock {
  places: readonly CatalogPlace[];
  /** Columns (indices into `places`) sorted by latitude, south to north. */
  order: Int32Array;
  /** The latitude of each entry of `order`. */
  latitudes: Float64Array;
  /** The longitude of each entry of `order`, in radians. */
  longitudes: Float64Array;
  /** The cosine of each entry's latitude. */
  cosLatitudes: Float64Array;
}

/** Metres per degree of latitude on the sphere `haversineM` uses. */
const METRES_PER_DEGREE_LATITUDE = (6_371_000 * Math.PI) / 180;
/**
 * Two places are at least their north–south gap apart. The margin keeps that
 * true after the Float32 rounding the distances are compared in (under one
 * part in ten million), so a place is never skipped that could win or tie.
 */
const GAP_MARGIN = 1 - 1e-6;
const EARTH_RADIUS_M = 6_371_000;
const RADIANS = Math.PI / 180;
/** sin(x) ≥ SINE_FLOOR · x for 0 ≤ x ≤ 0.5: the east–west bound below avoids a sine per place. */
const SINE_FLOOR = Math.sin(0.5) / 0.5;

export class ProximityIndex {
  private readonly blocks = new Map<PlaceCategory, CategoryBlock>();
  /** placeId → its place, for the categories indexed. */
  private readonly byId = new Map<string, CatalogPlace>();

  constructor(
    private readonly listings: readonly EnrichedListing[],
    catalog: PlaceCatalog,
    categories: readonly PlaceCategory[] = catalog.categories,
  ) {
    for (const category of catalog.categories) {
      if (!categories.includes(category)) continue;
      const places = catalog.inCategory(category);
      // A place without a latitude has no distance, so it is never the nearest.
      const columns = places.map((_, column) => column).filter((column) => Number.isFinite(places[column].lat));
      columns.sort((a, b) => places[a].lat - places[b].lat || a - b);
      this.blocks.set(category, {
        places,
        order: Int32Array.from(columns),
        latitudes: Float64Array.from(columns, (column) => places[column].lat),
        longitudes: Float64Array.from(columns, (column) => places[column].lon * RADIANS),
        cosLatitudes: Float64Array.from(columns, (column) => Math.cos(places[column].lat * RADIANS)),
      });
      for (const place of places) this.byId.set(place.id, place);
    }
  }

  /** Straight-line distance from a listing to one specific place. */
  distanceTo(listingIndex: number, placeId: string): number | null {
    const place = this.byId.get(placeId);
    const listing = this.listings[listingIndex];
    if (!place || listing?.lat == null || listing.lon == null) return null;
    const d = Math.fround(haversineM({ lat: listing.lat, lon: listing.lon }, place));
    return Number.isNaN(d) ? null : d;
  }

  /**
   * Nearest of the given places (by id) to a listing. Passing `null` for
   * `allowedIds` means "any place in the category"; `accept` narrows the
   * candidates further (for example to kindergartens among the childcare).
   */
  nearestIn(
    listingIndex: number,
    category: PlaceCategory,
    allowedIds: ReadonlySet<string> | null,
    accept?: (place: CatalogPlace) => boolean,
  ): Proximity | null {
    const block = this.blocks.get(category);
    const listing = this.listings[listingIndex];
    if (!block || listing?.lat == null || listing.lon == null) return null;
    const { places, order, latitudes, longitudes, cosLatitudes } = block;
    const from = { lat: listing.lat, lon: listing.lon };
    const fromLongitude = from.lon * RADIANS;
    const fromCosLatitude = Math.cos(from.lat * RADIANS);

    let bestDist = Infinity;
    let bestColumn = -1;
    /** The haversine term (sin² of half the angle) of the best distance, with the same margin. */
    let bestTerm = Infinity;
    // Walk outward from the listing's latitude, nearer side first.
    let north = firstAbove(latitudes, from.lat);
    let south = north - 1;
    while (south >= 0 || north < order.length) {
      const southGap = south >= 0 ? from.lat - latitudes[south] : Infinity;
      const northGap = north < order.length ? latitudes[north] - from.lat : Infinity;
      const goSouth = southGap <= northGap;
      // Everything not yet visited is at least this far north or south.
      if ((goSouth ? southGap : northGap) * METRES_PER_DEGREE_LATITUDE * GAP_MARGIN > bestDist) break;
      const at = goSouth ? south-- : north++;
      // The haversine term is at least cos φ₁ · cos φ₂ · sin²(Δλ/2): when the
      // east–west gap alone puts the place beyond the best, skip the haversine.
      const halfGap = Math.abs(longitudes[at] - fromLongitude) / 2;
      if (halfGap <= 0.5 && fromCosLatitude * cosLatitudes[at] * (SINE_FLOOR * halfGap) ** 2 * GAP_MARGIN > bestTerm) continue;
      const column = order[at];
      const place = places[column];
      if (allowedIds && !allowedIds.has(place.id)) continue;
      if (accept && !accept(place)) continue;
      // Float32, as the matrix stored it: equal distances are equal here too.
      const d = Math.fround(haversineM(from, place));
      // On a tie the earlier place in the catalog wins, as when scanning in catalog order.
      if (d < bestDist || (d === bestDist && column < bestColumn)) {
        bestDist = d;
        bestColumn = column;
        // Beyond half the globe the term stops growing with distance: no east–west skip then.
        bestTerm = d < EARTH_RADIUS_M * 3 ? Math.sin(d / (2 * EARTH_RADIUS_M)) ** 2 : Infinity;
      }
    }
    if (bestColumn < 0) return null;
    // walkMin is filled in by the scorer, which owns the speed/detour knobs.
    return { name: places[bestColumn].name, distM: Math.round(bestDist), walkMin: 0 };
  }

  get size(): number {
    return this.listings.length;
  }
}

/** Index of the first latitude greater than `latitude` (the length when none is). */
function firstAbove(latitudes: Float64Array, latitude: number): number {
  let low = 0;
  let high = latitudes.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (latitudes[middle] <= latitude) low = middle + 1;
    else high = middle;
  }
  return low;
}
