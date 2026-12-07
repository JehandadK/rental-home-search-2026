/**
 * Decoders for each persisted key. For state saved by the app they return
 * exactly what the pre-M6 loaders returned; anything else (another shape,
 * a hand-edited or corrupt value) falls back to the defaults, field by field
 * where that is safe.
 *
 * The decoders of the shared collections (marks, notes, compare list, ad
 * availability marks, duplicate answers, custom listings, weight presets,
 * watched UR rooms) live in the domain beside the registry that names them
 * (domain/sharedState/); they are re-exported here so the app has one place
 * to import from.
 */
import { EMPTY_FILTERS, REACH_CAPS, type ListingFilters } from "../../domain/filters";
import { clampNewWindowDays } from "../../domain/lifecycle";
import type { PlaceSelection } from "../../domain/placeSelection";
import type { DistanceParameterKey } from "../../domain/places";
import {
  DEFAULT_CONFIG,
  DEFAULT_FEATURE_PREFERENCES,
  DEFAULT_FEATURE_WEIGHTS,
  type ScoringConfig,
} from "../../domain/scoringConfig";
import { isPlainObject, objectOrEmpty } from "../../domain/sharedState/decoders";
import { DEFAULT_UR_ROOMS_FILTERS, type UrRoomsFilters, type UrRoomsSort } from "../../domain/urRoomsView";

export {
  decodeAvailabilityMarks,
  decodeCompare,
  decodeCustomListings,
  decodeDuplicateDecisions,
  decodeMarks,
  decodeNotes,
  decodeUrRoomWatch,
  decodeWeightPresets,
  isPlainObject,
} from "../../domain/sharedState/decoders";

export function decodeScoringConfig(raw: unknown): ScoringConfig {
  if (!isPlainObject(raw)) return DEFAULT_CONFIG;
  const parsed = raw as Partial<ScoringConfig>;
  return {
    ...DEFAULT_CONFIG,
    ...parsed,
    weights: { ...DEFAULT_CONFIG.weights, ...objectOrEmpty(parsed.weights) },
    featureWeights: { ...DEFAULT_FEATURE_WEIGHTS, ...objectOrEmpty(parsed.featureWeights) },
    featurePreferences: { ...DEFAULT_FEATURE_PREFERENCES, ...objectOrEmpty(parsed.featurePreferences) },
    walkZeroMinutes: { ...DEFAULT_CONFIG.walkZeroMinutes, ...objectOrEmpty(parsed.walkZeroMinutes) },
    moveIn: { ...DEFAULT_CONFIG.moveIn, ...objectOrEmpty(parsed.moveIn) },
  };
}

export function decodeFilters(raw: unknown): ListingFilters {
  if (!isPlainObject(raw)) return EMPTY_FILTERS;
  const filters = { ...EMPTY_FILTERS, ...raw } as ListingFilters;
  const agencies = Array.isArray(filters.agencies) ? filters.agencies.filter((key): key is string => typeof key === "string") : [];
  const agencyMode = filters.agencyMode === "exclude" ? "exclude" : "include";
  // Filters saved before the UR filter existed have none: they show UR rooms.
  const ur = filters.ur === "hide" || filters.ur === "only" ? filters.ur : "show";
  // Filters saved before likely-rented existed hide those homes, like rented-out ones.
  const likelyRented = filters.likelyRented === "show" || filters.likelyRented === "only" ? filters.likelyRented : "hide";
  // Filters saved before the reach caps existed have none; anything but a positive number is no cap.
  const cap = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null);
  return {
    ...filters, agencies, agencyMode, ur, likelyRented, newWithinDays: clampNewWindowDays(filters.newWithinDays),
    ...Object.fromEntries(REACH_CAPS.map(({ field }) => [field, cap(filters[field])])),
  };
}

/**
 * Saved place selections keep only well-formed entries over the defaults.
 * Ids of places no longer in the catalog (retired since they were saved) are
 * dropped; a choice left with none of its places reverts to the default,
 * while a deliberately empty choice (`[]`, "clear") stays empty.
 */
export function decodePlaceSelection(
  raw: unknown,
  defaults: PlaceSelection,
  knownIds?: { has(id: string): boolean },
): PlaceSelection {
  if (!isPlainObject(raw) || !isPlainObject(raw.byParameter)) return defaults;
  const merged = { ...defaults.byParameter };
  for (const [key, ids] of Object.entries(raw.byParameter)) {
    if (ids === null) {
      merged[key as DistanceParameterKey] = null;
    } else if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) {
      const kept = knownIds ? ids.filter((id) => knownIds.has(id)) : ids;
      if (ids.length === 0 || kept.length > 0) merged[key as DistanceParameterKey] = kept;
    }
  }
  return { byParameter: merged };
}

/**
 * Migration from the v1 key, where the private school (and, earlier, the
 * mosque) was a single target rather than the nearest of a set. Both now
 * default to the nearest of every place, so v1's saved defaults (Al Sanad,
 * `legacySchoolId`, and Baitul Aman) become `null`. Any other single school
 * or mosque the user picked is kept, now meaning "only that one".
 */
export function decodeLegacyPlaceSelection(
  raw: unknown,
  defaults: PlaceSelection,
  knownIds?: { has(id: string): boolean },
  legacySchoolId?: string,
): PlaceSelection {
  const { byParameter } = decodePlaceSelection(raw, defaults, knownIds);
  const only = (ids: string[] | null) => (ids?.length === 1 ? ids[0] : undefined);
  const poi1 = legacySchoolId != null && only(byParameter.poi1) === legacySchoolId ? null : byParameter.poi1;
  const poi2 = only(byParameter.poi2)?.includes("Baitul Aman") ? null : byParameter.poi2;
  return { byParameter: { ...byParameter, poi1, poi2 } };
}

export function decodeHiddenColumns<K extends string>(raw: unknown, known: ReadonlySet<K>): Set<K> {
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((key): key is K => known.has(key as K)));
}

/** Map areas: the chosen city ids, or null for the default search area. */
export function decodeMapAreas(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  return [...new Set(raw.filter((id): id is string => typeof id === "string"))];
}

/** Place-name language; Japanese unless English was chosen. */
export function decodeNameLanguage(raw: unknown): "en" | "ja" {
  return raw === "en" ? "en" : "ja";
}

const UR_ROOMS_SORTS: readonly UrRoomsSort[] = ["watched", "often", "recent", "rent", "size", "mosque"];

/** The UR rooms page's filters, field by field over the defaults. */
export function decodeUrRoomsFilters(raw: unknown): UrRoomsFilters {
  if (!isPlainObject(raw)) return DEFAULT_UR_ROOMS_FILTERS;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const positive = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null);
  return {
    city: text(raw.city),
    estate: text(raw.estate),
    status: raw.status === "open" || raw.status === "closed" ? raw.status : "all",
    minRooms: typeof raw.minRooms === "number" && [0, 1, 2, 3, 4].includes(raw.minRooms) ? raw.minRooms : 0,
    minSizeM2: positive(raw.minSizeM2),
    maxRent: positive(raw.maxRent),
    maxMosqueKm: positive(raw.maxMosqueKm),
    watchedOnly: raw.watchedOnly === true,
    sort: UR_ROOMS_SORTS.includes(raw.sort as UrRoomsSort) ? (raw.sort as UrRoomsSort) : "watched",
  };
}
