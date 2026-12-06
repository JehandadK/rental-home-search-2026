/**
 * The recommendation pipeline: from published listings and one person's
 * criteria to ranked, scored homes. Pure, no I/O.
 *
 * The dashboard and the recommendations API run the same stages, so the same
 * criteria give the same ranking in both. The dashboard memoises each stage on
 * its own inputs; `recommend` runs them all in one pass.
 *
 *   resolvePlaces            distances to the chosen places
 *   overlayAvailability      hand-made availability marks
 *   mergeConfirmedDuplicates "same home" answers
 *   filterCandidates         listing filters and the decision-mark filter
 *   scoreCandidates          the weighted score
 *   withinReach              the travel-time caps to the private school and mosque
 *   meetsMinScore            the minimum-score cut
 *   emptyResultHints         which filter to relax when nothing is left
 */
import { withAvailability, type AvailabilityMap } from "../availability";
import { relaxationHints, type RelaxationHint } from "../filterRelaxation";
import { hasReachCap, matchesListing, REACH_CAPS, type ListingFilters, type ReachCaps } from "../filters";
import { listingKey } from "../listingKey";
import { matchesMarkFilter, type MarkMap } from "../marks";
import { SCORED_CATEGORIES, type PlaceCatalog } from "../places";
import { applySelection, selectionAllowedSets, type PlaceSelection } from "../placeSelection";
import {
  applySameDecisions,
  carryToLeads,
  resolveDecisions,
  type DuplicateDecision,
  type ResolvedDecisions,
} from "../possibleDuplicates";
import { ProximityIndex } from "../proximityIndex";
import { scoreListing, type ScoredRow } from "../scoring";
import type { ScoringConfig } from "../scoringConfig";
import type { EnrichedListing } from "../types";

/**
 * The listing × place distance matrix for the scored categories. Build it once
 * per listing set: changing which places count is then a cheap reduction.
 */
export function buildProximityIndex(listings: readonly EnrichedListing[], catalog: PlaceCatalog): ProximityIndex {
  return new ProximityIndex(listings, catalog, SCORED_CATEGORIES);
}

/** Listings with every distance measured to the selected places. `index` must be built from `listings`. */
export function resolvePlaces(
  listings: readonly EnrichedListing[],
  index: ProximityIndex,
  selection: PlaceSelection,
): EnrichedListing[] {
  const allowedSets = selectionAllowedSets(selection);
  return listings.map((listing, i) => applySelection(listing, i, index, selection, allowedSets));
}

/** Overlay hand-made availability marks. With none, returns the input so memoised views keep their rows. */
export function overlayAvailability(
  listings: readonly EnrichedListing[],
  records: AvailabilityMap,
): readonly EnrichedListing[] {
  return Object.keys(records).length ? listings.map((listing) => withAvailability(listing, records)) : listings;
}

/** Show each group the person confirmed as one home as its lead listing. */
export function mergeConfirmedDuplicates(
  listings: readonly EnrichedListing[],
  leadOf: ResolvedDecisions["leadOf"],
): readonly EnrichedListing[] {
  return applySameDecisions(listings, { leadOf });
}

/**
 * Apply every score-independent filter, before scoring, so excluded rows never
 * pay for the move-in and distance calculations. `marks` are keyed by
 * listingKey and only matter when `filters.markFilter` is set.
 */
export function filterCandidates(
  listings: readonly EnrichedListing[],
  filters: ListingFilters,
  marks: MarkMap,
  now: Date = new Date(),
): EnrichedListing[] {
  return listings.filter(
    (listing) =>
      matchesListing(listing, filters, now) &&
      matchesMarkFilter(marks[listingKey(listing)], filters.markFilter),
  );
}

/** Score every candidate, keeping their order. */
export function scoreCandidates(candidates: readonly EnrichedListing[], config: ScoringConfig, now: Date = new Date()): ScoredRow[] {
  return candidates.map((listing) => ({ listing, score: scoreListing(listing, config, now) }));
}

/** Rows at or above the minimum score; an unscoreable row counts as -1. Returns the input when there is no cut. */
export function meetsMinScore(rows: ScoredRow[], minScore: number): ScoredRow[] {
  return minScore > 0 ? rows.filter(({ score }) => (score.total ?? -1) >= minScore) : rows;
}

/** True when the home is within every travel-time cap; a distance that was not measured passes. */
export function isWithinReach(score: ScoredRow["score"], caps: ReachCaps): boolean {
  return REACH_CAPS.every(({ field, parameter }) => {
    const cap = caps[field];
    const minutes = cap == null ? null : score.parts.find((part) => part.key === parameter)?.value;
    return minutes == null || minutes <= cap!;
  });
}

/** Rows within the travel-time caps (filters.*MaxMinutes, see REACH_CAPS). Returns the input when there is no cap. */
export function withinReach(rows: ScoredRow[], caps: ReachCaps): ScoredRow[] {
  return hasReachCap(caps) ? rows.filter(({ score }) => isWithinReach(score, caps)) : rows;
}

/** Best score first; unscoreable rows last. Stable, so ties keep their input order. */
export function byScoreDesc(a: ScoredRow, b: ScoredRow): number {
  return (b.score.total ?? -1) - (a.score.total ?? -1);
}

/** 1-based rank of a total among rows: one more than the rows that score strictly higher. */
export function rankOf(rows: readonly ScoredRow[], total: number | null): number {
  const own = total ?? -1;
  return 1 + rows.filter(({ score }) => (score.total ?? -1) > own).length;
}

/**
 * For an empty result: each active filter whose clearing alone would bring
 * homes back, and how many, best first. Runs the filters once per active
 * filter over `available`, so call it only when nothing matched; each home is
 * scored at most once however many filters are active.
 *
 * `alsoKeep` is a cut the caller applies after the pipeline (the API's
 * per-criterion minimums and excluded homes): a hint then counts only the
 * homes that survive it too, with no second run of the pipeline. `scored` are
 * rows already scored under `config`, so they are not scored again.
 */
export function emptyResultHints(
  available: readonly EnrichedListing[],
  filters: ListingFilters,
  marks: MarkMap,
  config: ScoringConfig,
  now: Date = new Date(),
  { alsoKeep, scored = [] }: { alsoKeep?: (row: ScoredRow) => boolean; scored?: readonly ScoredRow[] } = {},
): RelaxationHint[] {
  const scores = new Map<EnrichedListing, ScoredRow["score"]>(scored.map(({ listing, score }) => [listing, score]));
  const scoreOf = (listing: EnrichedListing) => {
    if (!scores.has(listing)) scores.set(listing, scoreListing(listing, config, now));
    return scores.get(listing)!;
  };
  const scoreCuts = (relaxed: ListingFilters) => relaxed.minScore > 0 || hasReachCap(relaxed);
  const countMatching = (relaxed: ListingFilters) => available.filter((listing) =>
    matchesListing(listing, relaxed, now)
    && matchesMarkFilter(marks[listingKey(listing)], relaxed.markFilter)
    && (!scoreCuts(relaxed) || (isWithinReach(scoreOf(listing), relaxed) && (relaxed.minScore <= 0 || (scoreOf(listing).total ?? -1) >= relaxed.minScore)))
    && (!alsoKeep || alsoKeep({ listing, score: scoreOf(listing) })),
  ).length;
  return relaxationHints(filters, countMatching);
}

/** Everything one ranking depends on. */
export interface RecommendationInput {
  /** The published, deduplicated listings. */
  listings: readonly EnrichedListing[];
  /** `buildProximityIndex(listings, catalog)`, built once and reused across requests. */
  index: ProximityIndex;
  config: ScoringConfig;
  filters: ListingFilters;
  selection: PlaceSelection;
  /** Caller-held state; never stored. */
  marks?: MarkMap;
  duplicateDecisions?: Readonly<Record<string, DuplicateDecision>>;
  availabilityMarks?: AvailabilityMap;
  /** The request's clock, for "new only" and building age; the current time when omitted. */
  now?: Date;
}

export interface Recommendation {
  /** Every home after places, availability and duplicate answers; before filters. */
  available: readonly EnrichedListing[];
  /** Homes passing the filters, scored, before the minimum-score cut, in listing order. */
  scored: ScoredRow[];
  /** Homes passing every filter and the minimum score, best first. */
  ranked: ScoredRow[];
  /** Filters to relax when `ranked` is empty but homes exist; empty otherwise. */
  relaxationHints: RelaxationHint[];
}

export interface RecommendOptions {
  /** `false` skips the relaxation hints, for callers only counting homes. */
  hints?: boolean;
  /** A cut the caller applies to `ranked` afterwards; the hints count through it (see emptyResultHints). */
  alsoKeep?: (row: ScoredRow) => boolean;
}

/** Run the whole pipeline once, as the dashboard does across its memoised stages. */
export function recommend(input: RecommendationInput, options: RecommendOptions = {}): Recommendation {
  const { listings, index, config, filters, selection } = input;
  const { leadOf } = resolveDecisions(listings, input.duplicateDecisions ?? {});
  const marks = carryToLeads(input.marks ?? {}, leadOf);

  const resolved = resolvePlaces(listings, index, selection);
  const withMarks = overlayAvailability(resolved, input.availabilityMarks ?? {});
  const available = mergeConfirmedDuplicates(withMarks, leadOf);
  const now = input.now ?? new Date();
  const candidates = filterCandidates(available, filters, marks, now);
  const scored = scoreCandidates(candidates, config, now);
  const ranked = [...meetsMinScore(withinReach(scored, filters), filters.minScore)].sort(byScoreDesc);
  const hints = ranked.length > 0 || available.length === 0 || options.hints === false
    ? []
    : emptyResultHints(available, filters, marks, config, now, { alsoKeep: options.alsoKeep, scored });
  return { available, scored, ranked, relaxationHints: hints };
}
