import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SCORE_PARAMETERS, travelSpeed, type ScoringConfig } from "../domain/scoringConfig";
import { scoreListing } from "../domain/scoring";
import { diagnoseAll } from "../domain/diagnostics";
import { activeFilterCount, REACH_CAPS, type ListingFilters } from "../domain/filters";
import type { RelaxationHint } from "../domain/filterRelaxation";
import { lifecycleCounts } from "../domain/lifecycle";
import { isUrListing } from "../domain/ur";
import { urVacancies as countUrVacancies } from "../domain/urEstates";
import {
  carryToLeads,
  findPossibleDuplicates,
  groupIntoCases,
  isPendingPair,
  resolveDecisions,
  shownKey,
  type PossibleDuplicate,
} from "../domain/possibleDuplicates";
import { summarizeMarks } from "../domain/marks";
import { listingKey } from "../domain/listingKey";
import { MAX_COMPARE } from "../domain/compare";
import {
  buildProximityIndex,
  byScoreDesc,
  emptyResultHints,
  filterCandidates,
  meetsMinScore,
  withinReach,
  mergeConfirmedDuplicates,
  overlayAvailability,
  rankOf,
  resolvePlaces,
  scoreCandidates,
} from "../domain/recommend/pipeline";
import type { WebData } from "./data/useWebData";
import { usePlaceSelection } from "./hooks/usePlaceSelection";
import { PlacePanel } from "./components/PlacePanel";
import type { ScoreParameterKey } from "../domain/types";
import { useListings } from "./hooks/useListings";
import { useScoringConfig } from "./hooks/useScoringConfig";
import { useFilters } from "./hooks/useFilters";
import { useMarks } from "./hooks/useMarks";
import { useAvailabilityMarks } from "./hooks/useAvailabilityMarks";
import { useNotes } from "./hooks/useNotes";
import { useCompare } from "./hooks/useCompare";
import { useDuplicateDecisions } from "./hooks/useDuplicateDecisions";
import { useMapAreas } from "./hooks/useMapAreas";
import { useWeightPresets } from "./hooks/useWeightPresets";
import { useRankMovement } from "./hooks/useRankMovement";
import { toCsv, toMarkdown } from "./lib/export";
import type { ScoredRow } from "../domain/scoring";
import { AddListingForm } from "./components/AddListingForm";
import { ComparePanel } from "./components/ComparePanel";
import { FilterPanel } from "./components/FilterPanel";
import { buildAgencyGazetteer } from "../domain/agencyNames";
import { ListingTable } from "./components/ListingTable";
import { NoMatches } from "./components/NoMatches";
import { WeightPanel } from "./components/WeightPanel";
import { BriefingBar } from "./components/BriefingBar";
import { BackupPanel } from "./components/BackupPanel";
import { buildBriefing, decodeSeenDataAt } from "../domain/briefing";
import { estimateMarketRents, type MarketEstimate } from "../domain/marketRent";
import type { EnrichedListing } from "../domain/types";
import { USER_STATE_KEYS } from "./userState/store";
import { usePersistentState, useSaveFailed } from "./userState/UserStateContext";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { createHoverStore } from "./lib/hoverStore";
import styles from "./App.module.css";

// Not needed to show the ranked homes: each arrives in its own chunk, the map
// right after the first paint and the overlays when they are first opened.
const MapView = lazy(() => import("./components/MapView").then((module) => ({ default: module.MapView })));
const ReviewMode = lazy(() => import("./components/ReviewMode").then((module) => ({ default: module.ReviewMode })));
const UrRoomsPage = lazy(() => import("./components/UrRoomsPage").then((module) => ({ default: module.UrRoomsPage })));
const DuplicateReview = lazy(() => import("./components/DuplicateReview").then((module) => ({ default: module.DuplicateReview })));

const NO_HINTS: RelaxationHint[] = [];
const NO_MARKET: ReadonlyMap<string, MarketEstimate> = new Map();
/** The width at which the sidebar is a drawer (App.module.css). */
const DRAWER_QUERY = "(max-width: 900px)";
/** Filters applied to scored rows; the stage before scoring never reads them. */
const SCORED_STAGE_FILTERS: ReadonlySet<string> = new Set<keyof ListingFilters>(["minScore", ...REACH_CAPS.map(({ field }) => field)]);

/** The dashboard, over data the WebDataBoundary has already loaded. */
export function App({ data }: { data: WebData }) {
  const { reference } = data;
  const { catalog } = reference;
  const {
    config,
    setWeight,
    setFeatureWeight,
    setFeaturePreference,
    update,
    setWalkZero,
    zeroAllWeights,
    applyPreset,
    reset,
  } = useScoringConfig();
  const { presets, savePreset, deletePreset } = useWeightPresets();
  const { listings, addListing, removeListing } = useListings(data.listings);
  const { filters, update: updateFilters, reset: resetFilters } = useFilters();
  const { marks: savedMarks, setMark: saveMark, clearMarks } = useMarks();
  const { availabilityMarks, markAd } = useAvailabilityMarks();
  const { notes: savedNotes, setNote: saveNote } = useNotes();
  const { compare: savedCompare, toggleCompare: toggleSavedCompare, clearCompare, retainCompare: retainSavedCompare } = useCompare();
  const { selection, setPlaces, togglePlace, reset: resetPlaces } = usePlaceSelection(catalog);
  const { decisions: duplicateDecisions, decideMany: decideDuplicates, undoMany: undoDuplicates } = useDuplicateDecisions();
  const [duplicatesOpen, setDuplicatesOpen] = useState(false);
  const { urRoomsOpen, setUrRoomsOpen } = useUrRoomsView();
  /** The homes being reviewed one at a time, as they were when the review opened, and its title; null when closed. */
  const [review, setReview] = useState<{ title: string; rows: ScoredRow[] } | null>(null);
  /** The newest data the user has acknowledged: homes first seen after it are "new" in the briefing. */
  const [seenDataAt, setSeenDataAt] = usePersistentState<string | null>(USER_STATE_KEYS.lastVisit, decodeSeenDataAt);
  /** On a phone the filters and weights are a drawer over the homes, closed until asked for. */
  const [panelOpen, setPanelOpen] = useState(false);
  const panelCloseRef = useRef<HTMLButtonElement>(null);
  const panelToggleRef = useRef<HTMLButtonElement>(null);
  /** The sidebar is a drawer only at phone width; this follows a resize or a rotation. */
  const narrow = useMediaQuery(DRAWER_QUERY);
  /** The drawer covers the page: everything else is out of reach until it closes. */
  const drawerOpen = panelOpen && narrow;
  // An open drawer takes the focus and closes on Escape, like the other
  // overlays, and hands the focus back to its button when it closes.
  useEffect(() => {
    if (!panelOpen) return;
    panelCloseRef.current?.focus();
    const toggle = panelToggleRef.current;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setPanelOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      toggle?.focus();
    };
  }, [panelOpen]);
  const saveFailed = useSaveFailed();

  /** Each duplicate answer's listings today, and the homes the "same" answers form. */
  const resolvedDuplicates = useMemo(() => resolveDecisions(listings, duplicateDecisions), [listings, duplicateDecisions]);
  /**
   * The confirmed groups, changing identity only when the groups do: a
   * "Different" answer or an undo that merges nothing re-scores nothing.
   */
  const groupSignature = useMemo(
    () => [...resolvedDuplicates.leadOf].map(([member, lead]) => `${member}>${lead}`).sort().join("|"),
    [resolvedDuplicates.leadOf],
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const leadOf = useMemo(() => resolvedDuplicates.leadOf, [groupSignature]);

  /**
   * Marks, notes and the compare list are saved per listing key. A merged
   * home shows what was saved on any of its listings; changing it on the
   * merged home clears the absorbed listings' copies so they cannot reappear.
   */
  const marks = useMemo(() => carryToLeads(savedMarks, leadOf), [savedMarks, leadOf]);
  const notes = useMemo(() => carryToLeads(savedNotes, leadOf), [savedNotes, leadOf]);
  const membersOf = useCallback(
    (key: string) => [...leadOf].filter(([member, lead]) => lead === key && member !== key).map(([member]) => member),
    [leadOf],
  );
  const setMark = useCallback((key: string, mark: Parameters<typeof saveMark>[1]) => {
    saveMark(key, mark);
    for (const member of membersOf(key)) saveMark(member, null);
  }, [saveMark, membersOf]);
  const setNote = useCallback((key: string, draft: Parameters<typeof saveNote>[1]) => {
    saveNote(key, draft);
    for (const member of membersOf(key)) saveNote(member, { text: "", viewingAt: null });
  }, [saveNote, membersOf]);
  const compare = useMemo(
    () => [...new Set(savedCompare.map((key) => shownKey({ leadOf }, key)))],
    [savedCompare, leadOf],
  );
  const toggleCompare = useCallback(
    (key: string) => toggleSavedCompare(savedCompare.find((saved) => shownKey({ leadOf }, saved) === key) ?? key),
    [toggleSavedCompare, savedCompare, leadOf],
  );
  const retainCompare = useCallback(
    (known: { has(key: string): boolean }) => retainSavedCompare({ has: (key) => known.has(shownKey({ leadOf }, key)) }),
    [retainSavedCompare, leadOf],
  );

  /**
   * The nearest-place index, built once per listing set. It measures nothing
   * until asked, so building it costs the first render next to nothing, and
   * changing which places count is a lookup rather than a pipeline re-run.
   */
  const index = useMemo(() => buildProximityIndex(listings, catalog), [listings, catalog]);

  /**
   * The private schools the poi1 score takes the nearest of, marked on the
   * map. With none chosen the score uses every private school.
   */
  const scoredPois = useMemo(() => {
    const ids = selection.byParameter.poi1;
    return ids == null ? catalog.inCategory("poi") : ids.flatMap((id) => catalog.byId.get(id) ?? []);
  }, [catalog, selection]);

  /**
   * Places the map draws travel-time rings around: the scored private schools
   * and the mosques chosen for the poi2 score. With no mosques chosen the
   * score uses all of them (hundreds across Japan), too many to ring, so none
   * are; the private schools are few enough to ring all of them.
   */
  const ringCenters = useMemo(() => {
    const mosques = (selection.byParameter.poi2 ?? []).flatMap((id) => catalog.byId.get(id) ?? []);
    return [...scoredPois, ...mosques];
  }, [catalog, selection, scoredPois]);

  /** Walking knobs for the map card's distance list. */
  const walking = useMemo(
    () => ({ speedMPerMin: config.walkSpeedMPerMin, detourFactor: config.detourFactor, includeHoikuen: config.includeHoikuen }),
    [config.walkSpeedMPerMin, config.detourFactor, config.includeHoikuen],
  );

  /** Listings with proximities resolved against the current place selection. */
  const resolved = useMemo(() => resolvePlaces(listings, index, selection), [listings, index, selection]);

  /**
   * Overlay the user's hand-made availability marks. Applied after the
   * proximity work so toggling one ad never rebuilds the distance matrix, and
   * untouched rows keep their identity.
   */
  const withMarks = useMemo(() => overlayAvailability(resolved, availabilityMarks), [resolved, availabilityMarks]);

  /**
   * Show pairs the user confirmed as one home as one listing. Everything
   * downstream (filters, scores, map, table) sees the merged set.
   */
  const available = useMemo(() => mergeConfirmedDuplicates(withMarks, leadOf), [withMarks, leadOf]);

  /**
   * Pairs that may be one home, for the review panel. Found after the first
   * paint, so loading the dashboard never waits for it.
   */
  const [duplicatePairs, setDuplicatePairs] = useState<PossibleDuplicate[] | null>(null);
  /**
   * What went wrong in the work done after the first paint. It runs in a
   * timer, where an exception never reaches the render error boundary: left
   * alone, the duplicates count and the market column would just stay empty.
   */
  const [backgroundFailures, setBackgroundFailures] = useState<Readonly<Record<string, string>>>({});
  const reportBackground = useCallback((task: string, error: unknown | null) => {
    if (error != null) console.error(`${task} failed`, error);
    setBackgroundFailures((current) => {
      if (error == null) {
        if (!(task in current)) return current;
        const { [task]: _cleared, ...rest } = current;
        return rest;
      }
      return { ...current, [task]: error instanceof Error ? error.message : String(error) };
    });
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        setDuplicatePairs(findPossibleDuplicates(listings));
        reportBackground("Finding possible duplicates", null);
      } catch (error) {
        setDuplicatePairs([]);
        reportBackground("Finding possible duplicates", error);
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [listings, reportBackground]);
  /**
   * What similar homes ask, for the "vs market" column and the deal badges.
   * Fitted over every listing held, whatever the filters, and after the first
   * paint like the duplicates: it takes a few hundred milliseconds.
   */
  const [market, setMarket] = useState<ReadonlyMap<string, MarketEstimate>>(NO_MARKET);
  /**
   * Homes confirmed as one are priced as one. Built from the listings rather
   * than from `available`, which changes each time an ad is marked gone.
   */
  const marketBasis = useMemo(() => mergeConfirmedDuplicates(listings, leadOf), [listings, leadOf]);
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        setMarket(estimateMarketRents(marketBasis));
        reportBackground("Estimating market rents", null);
      } catch (error) {
        setMarket(NO_MARKET);
        reportBackground("Estimating market rents", error);
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [marketBasis, reportBackground]);
  /** Every listing by key before any "same" merge: the review panel shows both sides. */
  const unmergedByKey = useMemo(() => new Map(listings.map((listing) => [listingKey(listing), listing])), [listings]);
  /** Cases still to review: unanswered, and not already one home through other answers. */
  const pendingDuplicates = useMemo(
    () => duplicatePairs && groupIntoCases(duplicatePairs.filter((pair) => isPendingPair(pair, resolvedDuplicates))).length,
    [duplicatePairs, resolvedDuplicates],
  );

  /**
   * Apply every score-independent filter before scoring. This avoids doing
   * ten-parameter move-in calculations for hundreds of rows the user has
   * already excluded by city, area, rent, size, status, layout or parking.
   * The decision-mark filter is applied here too, since the marks are user
   * state kept outside the listing data.
   */
  /**
   * The filters as this stage sees them: unchanged while only the minimum
   * score or a travel-time cap moves. Those cut scored rows (`filtered`
   * below), so dragging their sliders must not re-filter and re-score.
   */
  const candidateFilters = useUnchangedExcept(filters, SCORED_STAGE_FILTERS);
  const candidates = useMemo(
    () => filterCandidates(available, candidateFilters, marks),
    // Marks only affect candidates when the decision filter is active. Without
    // this split, changing one row's mark rescored the entire visible market.
    [available, candidateFilters, candidateFilters.markFilter === "all" ? null : marks],
  );
  // The map draws the chosen areas (by default every city the listings are in).
  const mapAreas = useMapAreas(reference.cities, listings);
  // Where each agency store is: rail stations and city names, from the reference catalog.
  const agencyGazetteer = useMemo(() => buildAgencyGazetteer(reference.cities, reference.catalog.inCategory("railStation")
    .map((station) => ({ name: station.name, cityId: typeof station.attributes?.cityId === "string" ? station.attributes.cityId : undefined }))),
  [reference]);

  const scored: ScoredRow[] = useMemo(() => scoreCandidates(candidates, config), [candidates, config]);

  const filtered: ScoredRow[] = useMemo(
    () => meetsMinScore(withinReach(scored, filters), filters.minScore),
    [scored, filters.minScore, filters.poi1MaxMinutes, filters.poi2MaxMinutes, filters.schoolMaxMinutes, filters.kindergartenMaxMinutes],
  );

  /**
   * How far each home moved in the ranking after the last change to the
   * scoring (weights, anchors, places), shown for a few seconds.
   */
  const rankMoves = useRankMovement(filtered, [config, selection]);

  /**
   * When nothing matches, which single filter to clear and what that would
   * bring back. Only computed for the empty case, where it runs the whole
   * filter pipeline once per active filter.
   */
  const relaxHints = useMemo(() => {
    if (filtered.length > 0 || available.length === 0) return NO_HINTS;
    return emptyResultHints(available, filters, marks, config);
  }, [filtered.length, available, filters, marks, config]);

  // Memoised: a fresh element would re-render the memoised table on every hover.
  const noMatches = useMemo(
    () => (
      <NoMatches
        filtersActive={available.length > 0 && activeFilterCount(filters) > 0}
        hints={relaxHints}
        onRelax={updateFilters}
        onResetFilters={resetFilters}
      />
    ),
    [available.length, filters, relaxHints, updateFilters, resetFilters],
  );

  /** The move-in assumptions and parking switch behind every cost figure. */
  const costBasis = useMemo(
    () => ({ moveIn: config.moveIn, includeParking: config.includeParking }),
    [config.moveIn, config.includeParking],
  );

  /** Every listing by key, for the pinned homes. Built once per listing set. */
  const listingsByKey = useMemo(
    () => new Map(available.map((listing) => [listingKey(listing), listing])),
    [available],
  );

  // A pinned home can leave the data (a key-changing rescrape, a removed
  // custom listing). Unpin it, or it would hold a compare slot nobody can see.
  useEffect(() => {
    if (compare.some((key) => !listingsByKey.has(key))) retainCompare(listingsByKey);
  }, [compare, listingsByKey, retainCompare]);

  /**
   * The pinned homes, scored on their own so a comparison survives filters
   * that would hide one of them.
   */
  const compareRows: ScoredRow[] = useMemo(
    () => compare.flatMap((key) => {
      const listing = listingsByKey.get(key);
      return listing ? [{ listing, score: scoreListing(listing, config) }] : [];
    }),
    [compare, listingsByKey, config],
  );

  /** Where each pinned home sits in the current ranking (1 = best). */
  const compareRanks = useMemo(() => {
    const ranks = new Map<string, number>();
    for (const key of compare) {
      const row = filtered.find(({ listing }) => listingKey(listing) === key);
      if (!row) continue;
      ranks.set(key, rankOf(filtered, row.score.total));
    }
    return ranks;
  }, [compare, filtered]);

  /** Lifecycle headline numbers: fresh discoveries and sold stock. */
  const { newCount, soldCount, rentedOutCount, likelyRentedCount } = useMemo(
    () => lifecycleCounts(available, filters.newWithinDays),
    [available, filters.newWithinDays],
  );

  /** UR rooms on offer, for the header (the UR filter may hide them). */
  const urCount = useMemo(() => available.filter(isUrListing).length, [available]);
  /** Each UR estate's advertised rooms, from every listing: the map's estates ignore the filters. */
  const urVacancies = useMemo(() => countUrVacancies(available), [available]);

  /** Decision-mark headline numbers: candidates shortlisted and homes ruled out. */
  const markSummary = useMemo(
    () => summarizeMarks(listings.map((listing) => marks[listingKey(listing)])),
    [listings, marks],
  );

  const copyRanked = useCallback(
    (format: typeof toCsv) => {
      // Export sorting is deferred until the user actually requests it. Keeping
      // a permanently sorted duplicate of 1,600 rows added work to each score change.
      const ranked = [...filtered].sort(byScoreDesc);
      return navigator.clipboard.writeText(format(ranked, marks, notes));
    },
    [filtered, marks, notes],
  );

  /**
   * Which weighted criteria currently fail to separate any listing. Measured
   * over the filtered set, since that is what the ranking is actually made of.
   */
  const diagnoses = useMemo(
    () => diagnoseAll(SCORE_PARAMETERS.map((p) => p.key), filtered, config.weights),
    [filtered, config.weights],
  );

  /** Move a parameter's anchor to a value fitted to the visible data. */
  const fitAnchor = useCallback(
    (key: ScoreParameterKey, suggested: number) => {
      if (isWalkParameter(key)) setWalkZero(key, suggested);
      else update(scalarAnchorPatch(key, suggested));
    },
    [update, setWalkZero],
  );

  /** Fit every flagged parameter at once, in a single config update. */
  const fitAll = useCallback(() => {
    const walkZeroMinutes = { ...config.walkZeroMinutes };
    let patch: Partial<ScoringConfig> = {};
    for (const d of diagnoses) {
      if (d.suggestedAnchor == null) continue;
      if (isWalkParameter(d.key)) walkZeroMinutes[d.key] = d.suggestedAnchor;
      else patch = { ...patch, ...scalarAnchorPatch(d.key, d.suggestedAnchor) };
    }
    update({ ...patch, walkZeroMinutes });
  }, [diagnoses, update, config.walkZeroMinutes]);

  /**
   * The listing currently hovered in either the map or the table (transient).
   * Kept outside React state: it changes with every row or dot the pointer
   * crosses, and only the two rows and the map's hover layer need to redraw.
   */
  const hover = useMemo(createHoverStore, []);
  /** The selected listing (persistent; links the map and table). */
  const [selected, setSelected] = useState<string | null>(null);
  /** A new object for every locate click, including repeated clicks on one row. */
  const [mapCenterTarget, setMapCenterTarget] = useState<{
    key: string;
    lat: number;
    lon: number;
    request: number;
  } | null>(null);

  /** Keys of the listings the filters currently show, for the review panel's "matching" toggle. */
  const visibleKeys = useMemo(() => new Set(filtered.map(({ listing }) => listingKey(listing))), [filtered]);
  const closeDuplicates = useCallback(() => setDuplicatesOpen(false), []);

  const centerMapOn = useCallback((key: string, lat: number, lon: number) => {
    setSelected(key);
    setMapCenterTarget((current) => ({
      key,
      lat,
      lon,
      request: (current?.request ?? 0) + 1,
    }));
  }, []);

  /** What needs a look today: new homes, deals, shortlisted homes that look taken, viewings. */
  const briefing = useMemo(
    () => buildBriefing({ rows: filtered, all: available, marks, notes, market, seenDataAt, newWithinDays: filters.newWithinDays }),
    [filtered, available, marks, notes, market, seenDataAt, filters.newWithinDays],
  );
  const openReview = useCallback((title: string, rows: ScoredRow[]) => setReview({ title, rows }), []);
  /**
   * The reviewed homes as they stand now: the review keeps its own queue, and
   * draws each home from these so a rescore behind it shows at once. A home the
   * filters have since dropped keeps the row it was opened with.
   */
  const reviewRows = useMemo(() => {
    if (!review) return null;
    const current = new Map(filtered.map((row) => [listingKey(row.listing), row]));
    return review.rows.map((row) => current.get(listingKey(row.listing)) ?? row);
  }, [review, filtered]);
  const closeReview = useCallback(() => setReview(null), []);
  const markDataSeen = useCallback(() => setSeenDataAt(briefing.dataAt), [setSeenDataAt, briefing.dataAt]);
  const showListing = useCallback((listing: EnrichedListing) => {
    const key = listingKey(listing);
    if (listing.lat != null && listing.lon != null) centerMapOn(key, listing.lat, listing.lon);
    else setSelected(key);
  }, [centerMapOn]);

  /** A listing merged by a "same" answer is shown as the listing it joined. */
  const locateReviewed = useCallback((key: string, lat: number, lon: number) => {
    const shown = listingsByKey.get(shownKey({ leadOf }, key));
    if (shown?.lat != null && shown.lon != null) centerMapOn(listingKey(shown), shown.lat, shown.lon);
    else centerMapOn(key, lat, lon);
  }, [centerMapOn, listingsByKey, leadOf]);

  /** The pinned home the page should scroll to once Compare shows it. */
  const [compareJump, setCompareJump] = useState<string | null>(null);
  useEffect(() => {
    if (!compareJump || !compare.includes(compareJump)) return;
    document.getElementById("compare")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    setCompareJump(null);
  }, [compareJump, compare]);
  /** A home the filters hide and Compare has no room for is opened on its own. */
  const openHidden = useCallback(
    (listing: EnrichedListing) => openReview("Linked home", [{ listing, score: scoreListing(listing, config) }]),
    [openReview, config],
  );

  useHomeLink({ listingsByKey, leadOf, compare, toggleCompare, visibleKeys, showListing, showInCompare: setCompareJump, openHidden });

  return (
    <>
      <header className={styles.header} inert={drawerOpen ? true : undefined}>
        <h1>Soka Rental Scorer</h1>
        <span className={styles.subtitle}>
          草加市・越谷市・川口市・葛飾区 — weighted 0–100 scoring · nearest private school &amp; nearest mosque
        </span>
        <span className={styles.subtitle}>
          {filtered.length} / {available.length} listings
          {newCount > 0 && ` · ${newCount} new`}
          {soldCount > 0 && ` · ${soldCount} sold`}
          {rentedOutCount > 0 && ` · ${rentedOutCount} rented out${filters.rentedOut === "hide" ? " (hidden)" : ""}`}
          {likelyRentedCount > 0 && ` · ${likelyRentedCount} likely rented${filters.likelyRented === "hide" ? " (hidden)" : ""}`}
          {urCount > 0 && ` · ${urCount} UR${filters.ur === "hide" ? " (hidden)" : ""}`}
          {markSummary.candidates > 0 && ` · ★${markSummary.candidates} shortlisted`}
          {markSummary.ruledOut > 0 && ` · ✕${markSummary.ruledOut} ruled out`}
        </span>
        <button
          type="button"
          className={`secondary ${styles.headerButton}`}
          onClick={() => setDuplicatesOpen((open) => !open)}
          aria-expanded={duplicatesOpen}
          title="Listings that may be the same home on two portals: check and mark them"
        >
          ⧉ Possible duplicates{pendingDuplicates != null && ` · ${pendingDuplicates}`}
        </button>
        <button
          type="button"
          className={`secondary ${styles.headerButton}`}
          onClick={() => setUrRoomsOpen(!urRoomsOpen)}
          aria-pressed={urRoomsOpen}
          title="Every UR room seen open, including the ones let since: watch them and wait"
        >
          UR rooms · open &amp; closed
        </button>
      </header>
      {urRoomsOpen && (
        <Suspense fallback={<p className={styles.loading} role="status">Loading UR rooms…</p>}>
          <UrRoomsPage onBack={() => setUrRoomsOpen(false)} />
        </Suspense>
      )}
      <main className={styles.layout} hidden={urRoomsOpen}>
        <button
          type="button"
          ref={panelToggleRef}
          className={styles.panelToggle}
          onClick={() => setPanelOpen(true)}
          aria-expanded={panelOpen}
          inert={drawerOpen ? true : undefined}
        >
          ⚙ Filters &amp; weights{activeFilterCount(filters) > 0 && ` · ${activeFilterCount(filters)} on`}
        </button>
        {panelOpen && <div className={styles.backdrop} onClick={() => setPanelOpen(false)} />}
        <aside className={`${styles.sidebar} ${panelOpen ? styles.sidebarOpen : ""}`}>
          <button type="button" ref={panelCloseRef} className={`secondary ${styles.panelClose}`} onClick={() => setPanelOpen(false)}>
            Show {filtered.length.toLocaleString("en")} homes
          </button>
          <FilterPanel
            listings={listings}
            cities={reference.cities}
            filters={filters}
            onUpdate={updateFilters}
            onReset={resetFilters}
            marks={marks}
            onClearMarks={clearMarks}
            matchCount={filtered.length}
            agencyGazetteer={agencyGazetteer}
          />
          <WeightPanel
            config={config}
            onSetWeight={setWeight}
            onSetFeatureWeight={setFeatureWeight}
            onSetFeaturePreference={setFeaturePreference}
            onUpdate={update}
            onSetWalkZero={setWalkZero}
            onZeroAllWeights={zeroAllWeights}
            onReset={reset}
            onExportCsv={() => copyRanked(toCsv)}
            onExportMarkdown={() => copyRanked(toMarkdown)}
            diagnoses={diagnoses}
            onFitAnchor={fitAnchor}
            onFitAll={fitAll}
            presets={presets}
            onApplyPreset={applyPreset}
            onSavePreset={(label) => savePreset(config, label)}
            onDeletePreset={deletePreset}
          />
          <PlacePanel
            catalog={catalog}
            selection={selection}
            onToggle={togglePlace}
            onSetPlaces={setPlaces}
            onReset={resetPlaces}
          />
          <AddListingForm catalog={catalog} onAdd={addListing} />
          <BackupPanel />
        </aside>
        <section className={styles.main} inert={drawerOpen ? true : undefined}>
          {saveFailed && (
            <p className={styles.notice} role="alert">
              Your changes are not being saved: this browser's storage is full or blocked. They will be lost when the
              page is closed. Use “Backup” in the side panel to copy or download them.
            </p>
          )}
          {Object.entries(backgroundFailures).map(([task, message]) => (
            <p key={task} className={styles.notice} role="alert">
              {task} failed, so {task.includes("duplicates") ? "no possible duplicates are listed" : "the “vs market” column and the deal badges are empty"}: {message}
            </p>
          ))}
          <BriefingBar
            briefing={briefing}
            seenDataAt={seenDataAt}
            newWithinDays={filters.newWithinDays}
            market={market}
            onReview={openReview}
            onMarkSeen={markDataSeen}
            onShow={showListing}
            onSetMark={setMark}
          />
          <Suspense fallback={<section className={`${styles.card} ${styles.mapLoading}`} role="status">Loading the map…</section>}>
          <MapView
            items={filtered}
            reference={reference}
            scoredPois={scoredPois}
            hover={hover}
            selected={selected}
            onSelect={setSelected}
            centerTarget={mapCenterTarget}
            marks={marks}
            onSetMark={setMark}
            notes={notes}
            compare={compare}
            onToggleCompare={toggleCompare}
            newWithinDays={filters.newWithinDays}
            ringCenters={ringCenters}
            ringMetresPerMinute={travelSpeed(config) / config.detourFactor}
            travelMode={config.travelMode}
            walking={walking}
            areas={mapAreas.areas}
            urVacancies={urVacancies}
            onSetAreas={mapAreas.setAreas}
            onResetAreas={mapAreas.resetAreas}
            language={mapAreas.language}
            onSetLanguage={mapAreas.setLanguage}
          />
          </Suspense>
          <ListingTable
            items={filtered}
            onRemove={removeListing}
            hover={hover}
            selected={selected}
            onSelect={setSelected}
            onCenterMap={centerMapOn}
            marks={marks}
            onSetMark={setMark}
            onMarkAd={markAd}
            costBasis={costBasis}
            notes={notes}
            onSetNote={setNote}
            compare={compare}
            onToggleCompare={toggleCompare}
            rankMoves={rankMoves}
            newWithinDays={filters.newWithinDays}
            market={market}
            emptyState={noMatches}
          />
          {compare.length > 0 && (
            <div id="compare">
              <ComparePanel
                rows={compareRows}
                ranks={compareRanks}
                rankedCount={filtered.length}
                costBasis={costBasis}
                marks={marks}
                notes={notes}
                onRemove={toggleCompare}
                onClear={clearCompare}
                onLocate={centerMapOn}
              />
            </div>
          )}
        </section>
      </main>
      <Suspense fallback={null}>
      {review && reviewRows && (
        <ReviewMode
          title={review.title}
          rows={reviewRows}
          marks={marks}
          onSetMark={setMark}
          notes={notes}
          onSetNote={setNote}
          costBasis={costBasis}
          market={market}
          newWithinDays={filters.newWithinDays}
          onLocate={centerMapOn}
          onClose={closeReview}
        />
      )}
      {duplicatesOpen && (
        <DuplicateReview
          pairs={duplicatePairs}
          listingsByKey={unmergedByKey}
          decisions={duplicateDecisions}
          resolved={resolvedDuplicates}
          visibleKeys={visibleKeys}
          onDecide={decideDuplicates}
          onUndo={undoDuplicates}
          onLocate={locateReviewed}
          onClose={closeDuplicates}
        />
      )}
      </Suspense>
    </>
  );
}

/**
 * `value`, with the identity it had when a field outside `ignored` last
 * changed. The ignored fields of the result may be out of date: it is for
 * code that does not read them.
 */
function useUnchangedExcept<T extends object>(value: T, ignored: ReadonlySet<string>): T {
  const held = useRef(value);
  const before = held.current as Record<string, unknown>;
  const now = value as Record<string, unknown>;
  const changed = [...new Set([...Object.keys(before), ...Object.keys(now)])]
    .some((key) => !ignored.has(key) && !Object.is(before[key], now[key]));
  if (changed) held.current = value;
  return held.current;
}

const HOME_HASH_PREFIX = "#home=";

/**
 * An address ending in #home=<key> opens that home, whatever the filters say.
 * It is pinned to Compare (while there is room) so no filter can hide it.
 * A home the filters show is selected and the map is centred on it; one they
 * hide is shown where it can be seen: in Compare, or on its own when Compare
 * is full. The hash is then cleared, so a reload does not open it again.
 * A key the data does not hold (yet) leaves the hash alone until it loads.
 */
function useHomeLink({ listingsByKey, leadOf, compare, toggleCompare, visibleKeys, showListing, showInCompare, openHidden }: {
  listingsByKey: ReadonlyMap<string, EnrichedListing>;
  leadOf: Parameters<typeof shownKey>[0]["leadOf"];
  compare: readonly string[];
  toggleCompare: (key: string) => void;
  /** The homes the filters currently show. */
  visibleKeys: ReadonlySet<string>;
  showListing: (listing: EnrichedListing) => void;
  showInCompare: (key: string) => void;
  openHidden: (listing: EnrichedListing) => void;
}) {
  useEffect(() => {
    const open = () => {
      const { hash, pathname, search } = window.location;
      if (!hash.startsWith(HOME_HASH_PREFIX)) return;
      let key: string;
      try { key = decodeURIComponent(hash.slice(HOME_HASH_PREFIX.length)); } catch { return; }
      const listing = listingsByKey.get(shownKey({ leadOf }, key));
      if (!listing) return;
      const shown = listingKey(listing);
      const pinned = compare.includes(shown) || compare.length < MAX_COMPARE;
      if (!compare.includes(shown) && pinned) toggleCompare(shown);
      if (visibleKeys.has(shown)) showListing(listing);
      else if (pinned) showInCompare(shown);
      else openHidden(listing);
      window.history.replaceState(null, "", `${pathname}${search}`);
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, [listingsByKey, leadOf, compare, toggleCompare, visibleKeys, showListing, showInCompare, openHidden]);
}

const UR_ROOMS_HASH = "#ur-rooms";

/**
 * The UR rooms page is open while the address ends in #ur-rooms, so it can be
 * linked and the browser's Back button closes it. Closing it returns to the
 * listings where they were scrolled to.
 */
function useUrRoomsView() {
  const read = () => typeof window !== "undefined" && window.location.hash === UR_ROOMS_HASH;
  const [urRoomsOpen, setOpen] = useState(read);
  /** Whether opening pushed a history entry, so closing should go back to it. */
  const pushed = useRef(false);
  const listingsScroll = useRef(0);
  useEffect(() => {
    const sync = () => {
      const open = read();
      if (!open) pushed.current = false;
      setOpen(open);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  useEffect(() => {
    window.scrollTo(0, urRoomsOpen ? 0 : listingsScroll.current);
  }, [urRoomsOpen]);
  const setUrRoomsOpen = useCallback((open: boolean) => {
    if (open) {
      listingsScroll.current = window.scrollY;
      pushed.current = true;
      window.location.hash = UR_ROOMS_HASH;
      setOpen(true);
    } else if (pushed.current) {
      // Back to the entry the button pushed; hashchange then closes the page.
      window.history.back();
    } else {
      // Opened from a link: there is no listings entry behind it to go back to.
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      setOpen(false);
    }
  }, []);
  return { urRoomsOpen, setUrRoomsOpen };
}

type WalkParameterKey = keyof ScoringConfig["walkZeroMinutes"];

/** Distance-based parameters store their anchor inside walkZeroMinutes. */
function isWalkParameter(key: ScoreParameterKey): key is WalkParameterKey {
  return !["rent", "rentPerM2", "moveInCost", "size", "yearBuilt"].includes(key);
}

/** Which top-level config field a non-distance parameter's anchor maps to. */
function scalarAnchorPatch(key: ScoreParameterKey, value: number): Partial<ScoringConfig> {
  switch (key) {
    case "rent":
      return { rentZeroScoreAbove: value };
    case "rentPerM2":
      return { rentPerM2ZeroScoreAbove: value };
    case "moveInCost":
      return { moveInZeroScoreAboveMonths: value };
    case "size":
      return { sizeFullScoreAbove: value };
    default:
      return { buildingAgeZeroAt: value };
  }
}
