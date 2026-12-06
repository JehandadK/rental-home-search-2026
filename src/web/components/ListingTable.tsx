/**
 * Ranked results table. Click a row to expand the per-parameter score
 * breakdown; click a column header to sort by that parameter's raw value.
 */
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SCORE_PARAMETERS } from "../../domain/scoringConfig";
import { scoreColor, scoreCoverage, sharedGaps, type ListingScore, type ScorePart } from "../../domain/scoring";
import {
  computeMoveInCosts,
  monthlyExtrasYen,
  parkingInfo,
  parkingMonthlyYen,
  stayCost,
  STAY_MONTHS,
  type StayCost,
} from "../../domain/moveInCost";
import { DEFAULT_CONFIG, FEATURE_PARAMETERS, type ScoringConfig } from "../../domain/scoringConfig";
import { ATTRIBUTE_CATEGORY_LABELS } from "../../domain/listingAttributes";
import { listingKey } from "../../domain/listingKey";
import { sourceListings as portalReferences } from "../../domain/listingDedup";
import { isNewListing, isSold, NEW_LISTING_WINDOW_DAYS } from "../../domain/lifecycle";
import { describeAvailability, isLikelyRented, isRentedOut } from "../../domain/availability";
import { isUrListing, sourceLabel, urEstateCodeOf } from "../../domain/ur";
import { urEstateNameEn } from "../../domain/urEstateNames";
import { isRuledOut, LISTING_MARKS, markRank, type ListingMark, type MarkMap } from "../../domain/marks";
import { listingPhotos } from "../../domain/listingPhotos";
import { describeNote, formatViewing, type NoteDraft, type NoteMap } from "../../domain/notes";
import { MAX_COMPARE } from "../../domain/compare";
import { formatMarketDelta, marketVerdict, type MarketEstimate } from "../../domain/marketRent";
import type { ScoredRow } from "../../domain/scoring";
import type { ScoreParameterKey, ScoringCriterionKey, SourceListingReference } from "../../domain/types";
import { decodeHiddenColumns } from "../userState/decoders";
import { USER_STATE_KEYS } from "../userState/store";
import { usePersistentState } from "../userState/UserStateContext";
import { japanDay } from "../lib/dates";
import { useIsHovered, type HoverStore } from "../lib/hoverStore";
import { ListingThumb, PhotoGallery } from "./ListingPhoto";
import { NoteEditor } from "./NoteEditor";
import { InquiryDraft } from "./InquiryDraft";
import styles from "./ListingTable.module.css";
import appStyles from "../App.module.css";

interface Props {
  items: ScoredRow[];
  /** Remove the custom listing shown under this listingKey. */
  onRemove: (key: string) => void;
  /** The home under the pointer, shared with the map; only the rows it names re-render. */
  hover: HoverStore;
  selected: string | null;
  onSelect: (key: string | null) => void;
  onCenterMap: (key: string, lat: number, lon: number) => void;
  /** The user's decision marks, keyed by listingKey. */
  marks: MarkMap;
  onSetMark: (key: string, mark: ListingMark | null) => void;
  /** Record by hand that one portal ad is gone or still listed. */
  onMarkAd?: (ad: SourceListingReference, state: "gone" | "listed") => void;
  /** Move-in assumptions and the parking switch behind the cost columns. */
  costBasis?: CostBasis;
  /** The user's notes, keyed by listingKey; editable in the expanded row. */
  notes?: NoteMap;
  onSetNote?: (key: string, draft: NoteDraft) => void;
  /** Listing keys pinned for side-by-side comparison. */
  compare?: readonly string[];
  onToggleCompare?: (key: string) => void;
  /** Places each listing just moved in the score ranking (+ = up), shown briefly after a weight change. */
  rankMoves?: ReadonlyMap<string, number>;
  /** Days a listing counts as new after it is first seen (the NEW badge). */
  newWithinDays?: number;
  /** What similar homes ask, by listingKey; empty until it has been worked out. */
  market?: ReadonlyMap<string, MarketEstimate>;
  /** Shown in place of the rows when nothing matches, e.g. which filter to relax. */
  emptyState?: ReactNode;
}

export type CostBasis = Pick<ScoringConfig, "moveIn" | "includeParking">;

/** How an ad's source is named in the links: UR's own site is "UR". */

const NO_NOTES: NoteMap = {};
const NO_COMPARE: readonly string[] = [];
const NO_MOVES: ReadonlyMap<string, number> = new Map();
const NO_MARKET: ReadonlyMap<string, MarketEstimate> = new Map();
const CRITERION_LABELS = new Map<string, string>(
  [...SCORE_PARAMETERS, ...FEATURE_PARAMETERS].map(({ key, label }) => [key, label]),
);

type SortKey = "score" | "mark" | "monthly" | "stay" | "market" | ScoreParameterKey;
type ColumnKey =
  | "locate" | "rank" | "photo" | "city" | "mark" | "compare" | "score" | "monthly" | "stay" | "market"
  | ScoreParameterKey | "links";

interface TableColumn {
  key: ColumnKey;
  label: string;
}

const yen = new Intl.NumberFormat("ja-JP");
const PAGE_SIZE = 100;
const TABLE_COLUMNS: readonly TableColumn[] = [
  { key: "locate", label: "Map" },
  { key: "rank", label: "Rank" },
  { key: "photo", label: "Photo" },
  { key: "city", label: "City" },
  { key: "mark", label: "Decision" },
  { key: "compare", label: "Compare" },
  { key: "score", label: "Score" },
  { key: "monthly", label: "Monthly" },
  { key: "stay", label: "2-yr cost" },
  { key: "market", label: "vs market" },
  ...SCORE_PARAMETERS.map(({ key, label }) => ({ key, label })),
  { key: "links", label: "Links" },
];
const COLUMN_KEYS = new Set<ColumnKey>(TABLE_COLUMNS.map(({ key }) => key));
const COMPACT_COLUMNS = new Set<ColumnKey>([
  "locate",
  "photo",
  "city",
  "mark",
  "compare",
  "score",
  "monthly",
  "stay",
  "market",
  "rent",
  "moveInCost",
  "size",
  "station",
  "links",
]);

/** The saved hidden columns; a phone that has never chosen starts with the short set (every column is some 3,400 px of sideways scrolling). */
function decodeHiddenList(raw: unknown): ColumnKey[] {
  if (raw === undefined && isNarrowScreen()) {
    return TABLE_COLUMNS.filter(({ key }) => !COMPACT_COLUMNS.has(key)).map(({ key }) => key);
  }
  return [...decodeHiddenColumns(raw, COLUMN_KEYS)];
}

/** A phone-width window. False where the browser cannot say (tests, server rendering). */
const isNarrowScreen = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 700px)").matches;

/** Format a parameter's raw value for compact table display. */
function formatValue(part: ScorePart | undefined): string {
  if (!part || part.value == null) return "—";
  switch (part.key) {
    case "rent":
      return `¥${yen.format(part.value)}`;
    case "rentPerM2":
      return `¥${yen.format(part.value)}`;
    case "moveInCost":
      return `${part.value}mo`;
    case "size":
      return `${part.value}`;
    case "yearBuilt":
      return `${part.value}y`;
    default:
      return part.value === 1 ? "Yes" : part.value === 0 ? "No" : `${part.value}`;
  }
}

/** Monthly outlay, flagged when parking should count but has no price. */
function formatMonthly(cost: StayCost): string {
  return `¥${yen.format(cost.monthly)}${cost.parkingUnknown ? "*" : ""}`;
}

function monthlyTitle(listing: ScoredRow["listing"], cost: StayCost): string {
  const parts = [`rent ¥${yen.format(listing.rent)} (incl. 管理費)`];
  const extras = monthlyExtrasYen(listing);
  if (extras) parts.push(`extras ¥${yen.format(extras)}`);
  const parking = cost.monthly - listing.rent - extras;
  if (parking > 0) parts.push(`parking ¥${yen.format(parking)}`);
  return parts.join(" + ") + (cost.parkingUnknown ? "\n* parking price not stated, so not included" : "");
}

/** The score pill, hollow when the total skipped weighted criteria it had no data for. */
function ScorePill({ score, ignore }: { score: ListingScore; ignore: ReadonlySet<ScoringCriterionKey> }) {
  const { known, weighted, missing } = scoreCoverage(score, ignore);
  const partial = score.total != null && missing.length > 0;
  const value = score.total != null ? score.total.toFixed(0) : "—";
  const title = score.total == null
    ? "No weighted criterion has data for this home"
    : partial
      ? `Scored on ${known} of ${weighted} weighted criteria. No data for: ${missing.map((key) => CRITERION_LABELS.get(key) ?? key).join(", ")}. `
        + "Missing criteria are left out of the average, not scored 0."
      : `Scored on all ${weighted} weighted criteria`;
  return (
    <span className={styles.scoreCell} title={title}>
      <span
        className={`${styles.pill} ${partial ? styles.pillPartial : ""}`}
        style={partial
          ? { borderColor: scoreColor(score.total), color: scoreColor(score.total) }
          : { background: scoreColor(score.total) }}
        role="img"
        aria-label={partial ? `Score ${value}, from ${known} of ${weighted} criteria` : `Score ${value}`}
      >
        {value}
      </span>
      {partial && <small className={styles.coverage}>{known}/{weighted}</small>}
    </span>
  );
}

/** "↑3" or "↓5" beside the score after a weight change. */
function RankMove({ places }: { places: number }) {
  const up = places > 0;
  return (
    <span
      className={`${styles.rankMove} ${up ? styles.rankUp : styles.rankDown}`}
      title={`${up ? "Up" : "Down"} ${Math.abs(places)} place${Math.abs(places) === 1 ? "" : "s"} after the last scoring change`}
    >
      {up ? "↑" : "↓"}{Math.abs(places)}
    </span>
  );
}

/** The rent against what similar homes ask: "−12%", coloured only when it is a clear gap. */
function MarketCell({ rent, estimate }: { rent: number; estimate: MarketEstimate | undefined }) {
  if (!estimate) return <>—</>;
  const verdict = marketVerdict(estimate);
  const gap = Math.abs(estimate.deltaYen);
  const title = `Asks ¥${yen.format(rent)} · similar homes ask about ¥${yen.format(estimate.expectedRent)}`
    + (gap >= 1000 ? ` (¥${yen.format(gap)} ${estimate.deltaYen < 0 ? "less" : "more"})` : "")
    + (verdict == null ? "\nFew similar homes nearby, so this is a rough guide only" : "");
  const tone = verdict === "deal" ? styles.marketDeal : verdict === "pricey" ? styles.marketPricey : verdict == null ? styles.marketUnsure : "";
  return (
    <span className={tone || undefined} title={title}>
      {verdict == null ? "~" : ""}{formatMarketDelta(estimate.deltaRatio)}
    </span>
  );
}

function stayTitle(cost: StayCost): string {
  return `¥${yen.format(cost.sunk)} sunk move-in + ${cost.months} × ¥${yen.format(cost.monthly)}`
    + (cost.parkingUnknown ? "\n* parking price not stated, so not included" : "");
}

export const ListingTable = memo(function ListingTable({
  items,
  onRemove,
  hover,
  selected,
  onSelect,
  onCenterMap,
  marks,
  onSetMark,
  onMarkAd,
  costBasis = DEFAULT_CONFIG,
  notes = NO_NOTES,
  onSetNote,
  compare = NO_COMPARE,
  onToggleCompare,
  rankMoves = NO_MOVES,
  newWithinDays = NEW_LISTING_WINDOW_DAYS,
  market = NO_MARKET,
  emptyState,
}: Props) {
  const [sortKey, setSortKey] = useState<SortKey>("score");
  const [ascending, setAscending] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Stored as a JSON array of keys (as ever); followed across tabs like the rest
  // of the user state, so two tabs do not overwrite each other's choice.
  const [hiddenList, setHiddenList] = usePersistentState<ColumnKey[]>(USER_STATE_KEYS.hiddenColumns, decodeHiddenList);
  const hiddenColumns = useMemo(() => new Set(hiddenList), [hiddenList]);
  const setHiddenColumns = useCallback(
    (next: Set<ColumnKey> | ((current: Set<ColumnKey>) => Set<ColumnKey>)) =>
      setHiddenList((current) => [...(typeof next === "function" ? next(new Set(current)) : next)]),
    [setHiddenList],
  );
  // Rendering 1,500+ table rows and ~15,000 cells at once dominates browser
  // startup. Render the first useful slice, then opt into more as needed.
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const scrollRef = useRef<HTMLDivElement>(null);
  const { moveIn, includeParking } = costBasis;

  /** Monthly outlay and 2-year cost per listing, for the cost columns and their sort. */
  const stayCosts = useMemo(
    () => new Map(items.map(({ listing }) => [listing, stayCost(listing, moveIn, includeParking)] as const)),
    [items, moveIn, includeParking],
  );

  /** Criteria no listing here has data for; not held against any one row. */
  const marketGaps = useMemo(() => sharedGaps(items.map(({ score }) => score)), [items]);

  const sorted = useMemo(() => {
    const valueOf = ({ listing, score }: ScoredRow): number => {
      if (sortKey === "score") return score.total ?? -1;
      if (sortKey === "mark") return markRank(marks[listingKey(listing)]);
      if (sortKey === "monthly") return stayCosts.get(listing)!.monthly;
      if (sortKey === "stay") return stayCosts.get(listing)!.total;
      // Best deals first; homes with no estimate, or only a rough one, last.
      if (sortKey === "market") {
        const estimate = market.get(listingKey(listing));
        return marketVerdict(estimate) == null ? Number.MAX_SAFE_INTEGER : estimate!.deltaRatio;
      }
      if (sortKey === "rent") return listing.rent;
      if (sortKey === "rentPerM2") return listing.sizeM2 ? listing.rent / listing.sizeM2 : Number.MAX_SAFE_INTEGER;
      if (sortKey === "size") return listing.sizeM2 ?? -1;
      if (sortKey === "yearBuilt") return listing.builtYear ?? -1;
      return score.parts.find((p) => p.key === sortKey)?.value ?? Number.MAX_SAFE_INTEGER;
    };
    return [...items].sort((a, b) => {
      const diff = valueOf(a) - valueOf(b);
      // Grouping by decision keeps the best score on top within each group.
      if (sortKey === "mark" && diff === 0) {
        return (b.score.total ?? -1) - (a.score.total ?? -1);
      }
      return (sortKey === "score" ? -diff : diff) * (ascending ? -1 : 1);
    });
    // Marks and market estimates reorder the rows only when sorting by them:
    // a decision or a late estimate must not reshuffle a table sorted by score.
  }, [items, sortKey, ascending, sortKey === "mark" ? marks : null, sortKey === "monthly" || sortKey === "stay" ? stayCosts : null, sortKey === "market" ? market : null]);

  // Only a *selection* (a click on the map) scrolls the table — and only the
  // table's own container, never the page. Hover never scrolls anything.
  // Each selection scrolls once. The rows change for many unrelated reasons (a
  // mark, a weight, a late market estimate), and none of those may move the
  // table under the reader.
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!selected) {
      scrolledTo.current = null;
      return;
    }
    if (scrolledTo.current === selected) return;
    // A map selection may rank below the rows rendered so far. Expand just
    // far enough to mount it before attempting the scroll.
    const selectedIndex = sorted.findIndex(({ listing }) => listingKey(listing) === selected);
    if (selectedIndex >= visibleCount) {
      setVisibleCount(Math.ceil((selectedIndex + 1) / PAGE_SIZE) * PAGE_SIZE);
      return;
    }
    scrolledTo.current = selected;
    const container = scrollRef.current;
    const row = container?.querySelector<HTMLTableRowElement>("tr[data-selected]");
    if (!row || !container) return;
    const rowTop = row.offsetTop - container.offsetTop;
    const target = rowTop - container.clientHeight / 2 + row.clientHeight / 2;
    container.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
  }, [selected, sorted, visibleCount]);

  // A new sort order starts from its first page. A change to the rows does
  // not: marking an ad gone or moving a weight must not fold away the rows
  // the reader had asked for.
  useEffect(() => setVisibleCount(PAGE_SIZE), [sortKey, ascending]);

  // Hovering a map marker updates this component frequently. Cache the slice
  // so those transient renders reuse the same row array.
  const visible = useMemo(() => sorted.slice(0, visibleCount), [sorted, visibleCount]);
  const now = new Date();
  // React keys that follow a row when the order changes, so an open row (and
  // its note editor) is not remounted by a re-sort. Exact duplicate listings
  // share a listingKey; they get a numbered suffix instead.
  const rowKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return visible.map(({ listing }) => {
      const key = listingKey(listing);
      const count = (seen.get(key) ?? 0) + 1;
      seen.set(key, count);
      return count === 1 ? key : `${key}#${count}`;
    });
  }, [visible]);
  const shows = (key: ColumnKey) => !hiddenColumns.has(key);
  const toggleColumn = (key: ColumnKey) => {
    setHiddenColumns((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const offered = (key: ColumnKey) => key !== "compare" || onToggleCompare != null;
  // Name is always shown.
  const visibleColumnCount = TABLE_COLUMNS.filter(({ key }) => offered(key) && shows(key)).length + 1;

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) setAscending((a) => !a);
    else {
      setSortKey(key);
      setAscending(false);
    }
  };

  const toggleExpanded = useCallback((key: string) => setExpanded((current) => (current === key ? null : key)), []);

  /** A sortable column's heading: a real button, so it takes the keyboard, and says how it is sorted. */
  const sortHeader = (key: SortKey, label: string, title?: string) => {
    // Scores read best first; every other column reads smallest first until reversed.
    const valuesAscending = key === "score" ? ascending : !ascending;
    return (
      <th
        key={key}
        title={title}
        aria-sort={key === sortKey ? (valuesAscending ? "ascending" : "descending") : undefined}
        onClick={() => toggleSort(key)}
      >
        {/* No handler of its own: pressing it is a click on the heading, whose whole cell stays clickable. */}
        <button type="button" className={styles.sortButton}>
          {label}{key === sortKey ? (ascending ? " ▲" : " ▼") : ""}
        </button>
      </th>
    );
  };
  const compareFull = compare.length >= MAX_COMPARE;

  return (
    <section className={appStyles.card}>
      <div className={styles.tableHeading}>
        <h2 className={appStyles.cardTitle}>
          Ranked listings <span className={styles.count}>{items.length} total</span>
        </h2>
        {compare.length > 0 && onToggleCompare && (
          <a className={styles.compareLink} href="#compare" title="Jump to the side-by-side comparison">
            ⇄ Compare {compare.length}
          </a>
        )}
        <details className={styles.columnPicker}>
          <summary>
            Columns <span>{visibleColumnCount}/{TABLE_COLUMNS.filter(({ key }) => offered(key)).length + 1}</span>
          </summary>
          <div className={styles.columnMenu}>
            <div className={styles.columnActions}>
              <button type="button" onClick={() => setHiddenColumns(new Set())}>Show all</button>
              <button
                type="button"
                onClick={() => setHiddenColumns(new Set(TABLE_COLUMNS.filter(({ key }) => !COMPACT_COLUMNS.has(key)).map(({ key }) => key)))}
              >
                Compact
              </button>
            </div>
            <label className={styles.lockedColumn} title="Names are always shown so rows remain identifiable">
              <input type="checkbox" checked disabled />
              Name
            </label>
            {TABLE_COLUMNS.filter(({ key }) => offered(key)).map((column) => (
              <label key={column.key}>
                <input
                  type="checkbox"
                  checked={shows(column.key)}
                  onChange={() => toggleColumn(column.key)}
                />
                {column.label}
              </label>
            ))}
          </div>
        </details>
      </div>
      {items.length === 0 && emptyState}
      <div className={styles.scroll} ref={scrollRef}>
        <table className={styles.table}>
          <thead>
            <tr>
              {shows("locate") && <th className={styles.locateHeader} aria-label="Center on map" />}
              {shows("rank") && <th>#</th>}
              {shows("photo") && <th className={styles.photoCell} aria-label="Photo" />}
              <th className={styles.left}>Name</th>
              {shows("city") && <th>City</th>}
              {shows("mark") && sortHeader("mark", "Decision", "Your decision (shortlist, taken, …) — click to group by it")}
              {shows("compare") && onToggleCompare && (
                <th title={`Pin up to ${MAX_COMPARE} homes to compare side by side`}>Compare</th>
              )}
              {shows("score") && sortHeader("score", "Score")}
              {shows("monthly") && sortHeader(
                "monthly",
                "Monthly",
                `What leaves your account each month: rent incl. 管理費, listed monthly extras${includeParking ? ", and parking" : ""}`,
              )}
              {shows("stay") && sortHeader(
                "stay",
                "2-yr cost",
                `Cost of a ${STAY_MONTHS}-month stay: sunk move-in money + ${STAY_MONTHS} × monthly. Refundable deposit and 更新料 excluded.`,
              )}
              {shows("market") && sortHeader(
                "market",
                "vs market",
                "The asking rent against what similar homes nearby ask (same size, age, station walk and neighbourhood). Click to put the best deals first. An estimate: expand a row to see the homes it is based on.",
              )}
              {SCORE_PARAMETERS.map((meta) => shows(meta.key) && sortHeader(meta.key, meta.label, meta.description))}
              {shows("links") && <th>Links</th>}
            </tr>
          </thead>
          <tbody>
            {visible.map((row, index) => {
              const key = listingKey(row.listing);
              return (
                <ListingRow
                  key={rowKeys[index]}
                  row={row}
                  listingKey={key}
                  index={index}
                  hover={hover}
                  selected={key === selected}
                  expanded={key === expanded}
                  fresh={isNewListing(row.listing, now, newWithinDays)}
                  mark={marks[key]}
                  note={notes[key]}
                  comparing={compare.includes(key)}
                  compareFull={compareFull}
                  cost={stayCosts.get(row.listing)!}
                  estimate={market.get(key)}
                  rankMove={rankMoves.get(key)}
                  hiddenColumns={hiddenColumns}
                  columnCount={visibleColumnCount}
                  marketGaps={marketGaps}
                  newWithinDays={newWithinDays}
                  moveIn={moveIn}
                  onSelect={onSelect}
                  onToggleExpanded={toggleExpanded}
                  onCenterMap={onCenterMap}
                  onSetMark={onSetMark}
                  onMarkAd={onMarkAd}
                  onSetNote={onSetNote}
                  onToggleCompare={onToggleCompare}
                  onRemove={onRemove}
                />
              );
            })}
          </tbody>
        </table>
      </div>
      {visible.length < sorted.length && (
        <button
          type="button"
          className={styles.loadMore}
          onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
        >
          Show next {Math.min(PAGE_SIZE, sorted.length - visible.length)} · {sorted.length - visible.length} remaining
        </button>
      )}
      <p className={styles.sources}>
        Sources: listings SUUMO · geography OpenStreetMap (ODbL) · boundaries and rail stations 国土数値情報 (MLIT: 行政区域 N03, 鉄道 N02) · geocoding GSI Japan.
        Walk minutes are straight-line × detour factor ÷ walk speed, except the station
        time which prefers the agent-listed 徒歩分. Kindergarten column is the nearest
        幼稚園/こども園 unless daycare inclusion is enabled.
      </p>
    </section>
  );
});

/** Everything one row shows. Plain values and stable callbacks, so a row re-renders only when its own home changes. */
interface RowProps {
  row: ScoredRow;
  listingKey: string;
  index: number;
  hover: HoverStore;
  selected: boolean;
  expanded: boolean;
  fresh: boolean;
  mark: ListingMark | undefined;
  note: NoteMap[string] | undefined;
  comparing: boolean;
  compareFull: boolean;
  cost: StayCost;
  estimate: MarketEstimate | undefined;
  rankMove: number | undefined;
  hiddenColumns: ReadonlySet<ColumnKey>;
  columnCount: number;
  marketGaps: ReadonlySet<ScoringCriterionKey>;
  newWithinDays: number;
  moveIn: CostBasis["moveIn"];
  onSelect: Props["onSelect"];
  onToggleExpanded: (key: string) => void;
  onCenterMap: Props["onCenterMap"];
  onSetMark: Props["onSetMark"];
  onMarkAd: Props["onMarkAd"];
  onSetNote: Props["onSetNote"];
  onToggleCompare: Props["onToggleCompare"];
  onRemove: Props["onRemove"];
}

/**
 * One home's row and, when open, its details. Memoised: the table re-renders
 * for every mark, note and hover, and without this each of those redrew all
 * the rows on screen.
 */
const ListingRow = memo(function ListingRow({
  row,
  listingKey: key,
  index,
  hover,
  selected: isSelected,
  expanded,
  fresh,
  mark,
  note,
  comparing,
  compareFull,
  cost,
  estimate,
  rankMove,
  hiddenColumns,
  columnCount,
  marketGaps,
  newWithinDays,
  moveIn,
  onSelect,
  onToggleExpanded,
  onCenterMap,
  onSetMark,
  onMarkAd,
  onSetNote,
  onToggleCompare,
  onRemove,
}: RowProps) {
  const { listing, score } = row;
  const isHover = useIsHovered(hover, key);
  const shows = (column: ColumnKey) => !hiddenColumns.has(column);
  const sold = isSold(listing);
  const rentedOut = isRentedOut(listing);
  const likelyRented = !rentedOut && isLikelyRented(listing);
  const ur = isUrListing(listing);
  const ruledOut = isRuledOut(mark);
  // Portal ads ordered by preference (athome → suumo → nifty), all retained.
  const portals = portalReferences(listing);
  const deal = marketVerdict(estimate) === "deal";
  return (
              <Fragment>
                <tr
                  data-selected={isSelected ? "" : undefined}
                  className={`${styles.listing} ${isHover ? styles.hovered : ""} ${
                    isSelected ? styles.selected : ""
                  } ${sold || rentedOut || likelyRented ? styles.sold : ""} ${ruledOut ? styles.ruledOut : ""}`}
                  onMouseEnter={() => hover.set(key)}
                  onMouseLeave={() => hover.set(null)}
                  onClick={() => {
                    onSelect(key);
                    onToggleExpanded(key);
                  }}
                >
                  {shows("locate") && (
                    <td className={styles.locateCell}>
                      {listing.lat != null && listing.lon != null ? (
                        <button
                          type="button"
                          className={styles.locateButton}
                          title="Center local map on this property"
                          aria-label={`Center local map on ${listing.name}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onCenterMap(key, listing.lat!, listing.lon!);
                          }}
                        >
                          ◎
                        </button>
                      ) : (
                        <span className={styles.noLocation} title="This property has no map coordinates">—</span>
                      )}
                    </td>
                  )}
                  {shows("rank") && <td>{index + 1}</td>}
                  {shows("photo") && (
                    <td className={styles.photoCell}>
                      <ListingThumb photos={listingPhotos(listing)} name={listing.name} />
                    </td>
                  )}
                  <td className={`${styles.left} ${styles.name}`} title={listing.address}>
                    {/* A button with no handler of its own: pressing it is a click on the row, so the details open from the keyboard too. */}
                    <button type="button" className={styles.nameButton} aria-expanded={expanded}>
                      {listing.name}
                    </button>
                    {urEstateNameEn(urEstateCodeOf(listing)) && <small className={styles.nameEn}>{urEstateNameEn(urEstateCodeOf(listing))}</small>}
                    {fresh && (
                      <span className={styles.badgeNew} title={`First seen in the last ${newWithinDays} day${newWithinDays === 1 ? "" : "s"}`}>
                        NEW
                      </span>
                    )}
                    {deal && !sold && (
                      <span
                        className={styles.badgeDeal}
                        title={`Asks ¥${yen.format(listing.rent)} where similar homes nearby ask about ¥${yen.format(estimate!.expectedRent)}. An estimate: check the ad for what explains it.`}
                      >
                        DEAL {formatMarketDelta(estimate!.deltaRatio)}
                      </span>
                    )}
                    {sold && (
                      <span
                        className={styles.badgeSold}
                        title={`No longer advertised${listing.soldAt ? ` since ${japanDay(listing.soldAt)}` : ""}`}
                      >
                        SOLD
                      </span>
                    )}
                    {rentedOut && (
                      <span
                        className={styles.badgeRentedOut}
                        title={`Every portal ad is gone:\n${portals.map((ad) => `${ad.source}: ${describeAvailability(ad.availability)}`).join("\n")}`}
                      >
                        RENTED OUT
                      </span>
                    )}
                    {likelyRented && (
                      <span
                        className={styles.badgeLikelyRented}
                        title={`Gone from SUUMO and AtHome, which take an ad down once the home is let:\n${portals.map((ad) => `${ad.source}: ${describeAvailability(ad.availability)}`).join("\n")}`}
                      >
                        LIKELY RENTED
                      </span>
                    )}
                    {ur && (
                      <span
                        className={styles.badgeUr}
                        title="UR賃貸: leased by UR directly — no key money, agency fee, guarantor or renewal fee; deposit 2 months"
                      >
                        UR
                      </span>
                    )}
                    {note && (
                      <span className={styles.badgeNote} title={describeNote(note)}>
                        {note.viewingAt ? `📅 ${formatViewing(note.viewingAt)}` : "📝"}
                      </span>
                    )}
                    {portals.length > 1 && (
                      <span
                        className={styles.badgeMulti}
                        title={`Same room advertised on ${portals.length} portals: ${portals.map(({ source }) => source).join(", ")}`}
                      >
                        ×{portals.length}
                      </span>
                    )}
                    {listing.source === "manual" && (
                      <button
                        type="button"
                        className={styles.remove}
                        title="Remove this custom listing"
                        aria-label={`Remove custom listing ${listing.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (window.confirm(`Remove the custom listing “${listing.name}”? This cannot be undone.`)) onRemove(key);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </td>
                  {shows("city") && (
                    <td className={styles.city}>
                      {listing.city ?? "—"}
                      <small className={styles.source}>
                        {portals.map(({ source }) => sourceLabel(source)).join(" + ")}
                      </small>
                    </td>
                  )}
                  {shows("mark") && <td className={styles.markCell} onClick={(e) => e.stopPropagation()}>
                    <select
                      className={`${styles.markSelect} ${
                        mark ? (ruledOut ? styles.markNegative : styles.markPositive) : ""
                      }`}
                      value={mark ?? ""}
                      onChange={(e) =>
                        onSetMark(key, (e.target.value || null) as ListingMark | null)
                      }
                      title="Your decision about this property"
                    >
                      <option value="">—</option>
                      {LISTING_MARKS.map((meta) => (
                        <option key={meta.key} value={meta.key}>
                          {meta.icon} {meta.label}
                        </option>
                      ))}
                    </select>
                  </td>}
                  {shows("compare") && onToggleCompare && (
                    <td className={styles.compareCell} onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={comparing}
                        disabled={!comparing && compareFull}
                        aria-label={`Compare ${listing.name}`}
                        title={comparing
                          ? "Remove from the comparison"
                          : compareFull
                            ? `The comparison holds ${MAX_COMPARE} homes — remove one first`
                            : "Add to the side-by-side comparison"}
                        onChange={() => onToggleCompare(key)}
                      />
                    </td>
                  )}
                  {shows("score") && (
                    <td className={styles.scoreTd}>
                      <ScorePill score={score} ignore={marketGaps} />
                      {rankMove != null && <RankMove places={rankMove} />}
                    </td>
                  )}
                  {shows("monthly") && <td title={monthlyTitle(listing, cost)}>{formatMonthly(cost)}</td>}
                  {shows("stay") && (
                    <td title={stayTitle(cost)}>¥{yen.format(cost.total)}</td>
                  )}
                  {shows("market") && <td><MarketCell rent={listing.rent} estimate={estimate} /></td>}
                  {SCORE_PARAMETERS.map((meta) => shows(meta.key) && (
                    <td key={meta.key}>
                      {formatValue(score.parts.find((p) => p.key === meta.key))}
                    </td>
                  ))}
                  {shows("links") && <td className={styles.links}>
                    {portals.filter(({ url }) => Boolean(url)).map((reference, linkIndex) => {
                      const gone = reference.availability?.state === "gone";
                      const status = describeAvailability(reference.availability);
                      return (
                        <span key={`${reference.source}-${reference.url}`} className={styles.adLink}>
                          <a
                            className={[linkIndex === 0 && portals.length > 1 ? styles.primaryLink : "", gone ? styles.linkGone : ""].join(" ").trim() || undefined}
                            href={reference.url!}
                            target="_blank"
                            rel="noreferrer"
                            title={`${linkIndex === 0 && portals.length > 1 ? "Preferred portal · " : ""}${reference.source}: ${status}`}
                            onClick={(e) => e.stopPropagation()}
                          >
                            {sourceLabel(reference.source)}
                          </a>
                          {onMarkAd && (
                            <button
                              type="button"
                              className={styles.adToggle}
                              title={gone
                                ? `Marked gone (${status}). Click if it is actually still listed.`
                                : `Opened it and the room is gone? Click to mark ${reference.source} as rented out.`}
                              aria-label={gone ? `Mark ${reference.source} ad as still listed` : `Mark ${reference.source} ad as gone`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onMarkAd(reference, gone ? "listed" : "gone");
                              }}
                            >
                              {gone ? "↺" : "✕"}
                            </button>
                          )}
                        </span>
                      );
                    })}
                    {listing.lat != null && listing.lon != null && (
                      <a
                        href={`https://www.google.com/maps?q=${listing.lat},${listing.lon}`}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                      >
                        map
                      </a>
                    )}
                  </td>}
                </tr>
                {expanded && (
                  <tr className={styles.detail}>
                    <td colSpan={columnCount}>
                      <Breakdown
                        row={row}
                        moveIn={moveIn}
                        estimate={estimate}
                        viewingAt={note?.viewingAt ?? null}
                        notes={onSetNote && (
                          <NoteEditor key={key} note={note} onSave={(draft) => onSetNote(key, draft)} />
                        )}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
  );
});

/** Monthly parking charge — a recurring cost that sits outside rent. */
function ParkingLine({ listing }: { listing: ScoredRow["listing"] }) {
  const parking = parkingInfo(listing);
  const monthly = parkingMonthlyYen(listing);

  if (monthly == null) {
    return (
      <p className={styles.parking}>
        駐車場 parking: <em>{parking?.available ? "available · price not stated" : "not stated"}</em>
      </p>
    );
  }
  if (!parking?.available) {
    return <p className={styles.parking}>駐車場 parking: <strong>none available</strong></p>;
  }

  const where =
    parking.location === "nearby"
      ? `nearby${parking.distanceM ? ` (${parking.distanceM} m away)` : ""}`
      : parking.location === "onsite"
        ? "on site"
        : "";

  return (
    <p className={styles.parking}>
      駐車場 parking:{" "}
      <strong>{monthly === 0 ? "free" : `¥${yen.format(monthly)}/month`}</strong>
      {where && ` · ${where}`}
      {monthly > 0 && (
        <em>
          {" "}— ¥{yen.format(monthly * 12)}/year on top of rent
        </em>
      )}
    </p>
  );
}

/** Per-parameter bars showing exactly why a listing scored what it did. */
function Breakdown({ row, moveIn, estimate, viewingAt, notes }: {
  row: ScoredRow;
  moveIn: CostBasis["moveIn"];
  estimate?: MarketEstimate;
  /** The viewing booked in this home's note, offered as the date in the inquiry draft. */
  viewingAt: string | null;
  notes?: ReactNode;
}) {
  return (
    <div className={styles.detailInner}>
      <div className={styles.detailTop}>
        <PhotoGallery photos={listingPhotos(row.listing)} name={row.listing.name} className={styles.detailGallery} />
        <MoveInBreakdown row={row} moveIn={moveIn} />
      </div>
      {estimate && <MarketCheck listing={row.listing} estimate={estimate} />}
      {notes}
      <InquiryDraft listing={row.listing} viewingAt={viewingAt} />
      <div className={styles.bars}>
      {row.score.parts.map((part) => {
        const meta = [...SCORE_PARAMETERS, ...FEATURE_PARAMETERS].find((m) => m.key === part.key)!;
        return (
          <div key={part.key} className={styles.bar}>
            <div className={styles.barLabel}>
              <span>
                {meta.label}
                {part.detail ? <em> · {part.detail}</em> : null}
              </span>
              <span>
                {formatValue(part)}
                {part.value != null && ["poi1", "poi2", "carAuction", "shop", "station", "busStop", "kindergarten", "school"].includes(part.key)
                  ? " min"
                  : ""}
                {part.key === "moveInCost" ? " sunk" : ""}
                {" → "}
                {part.score != null ? part.score.toFixed(0) : "—"} ×w{part.weight}
              </span>
            </div>
            <div className={styles.track}>
              <div
                className={styles.fill}
                style={{
                  width: `${part.score ?? 0}%`,
                  background: scoreColor(part.score),
                }}
              />
            </div>
          </div>
        );
      })}
      </div>
    </div>
  );
}

/**
 * The asking rent beside what similar homes ask, with the homes that estimate
 * leans on: a number nobody can check is not worth acting on.
 */
function MarketCheck({ listing, estimate }: { listing: ScoredRow["listing"]; estimate: MarketEstimate }) {
  const verdict = marketVerdict(estimate);
  const gap = Math.abs(estimate.deltaYen);
  const headline = verdict === "deal"
    ? `${formatMarketDelta(estimate.deltaRatio)} · ¥${yen.format(gap)} a month under similar homes`
    : verdict === "pricey"
      ? `${formatMarketDelta(estimate.deltaRatio)} · ¥${yen.format(gap)} a month over similar homes`
      : verdict === "fair"
        ? `${formatMarketDelta(estimate.deltaRatio)} · in line with similar homes`
        : "few similar homes nearby · a rough guide only";
  return (
    <div className={styles.market}>
      <div className={styles.moveInHead}>
        <strong>Market check</strong>
        <span>
          asks ¥{yen.format(listing.rent)} · similar homes ask about ¥{yen.format(estimate.expectedRent)} ·{" "}
          <span className={verdict === "deal" ? styles.marketDeal : verdict === "pricey" ? styles.marketPricey : styles.marketUnsure}>
            {headline}
          </span>
        </span>
      </div>
      {estimate.comparables.length > 0 && (
        <ul className={styles.comparables}>
          {estimate.comparables.map((home) => (
            <li key={home.key}>
              <span title={home.name}>{home.name}</span>
              <span>
                ¥{yen.format(home.rent)} · {home.layout ?? "—"} · {home.sizeM2}㎡ · {home.builtYear} ·{" "}
                {home.distanceM < 50 ? "same neighbourhood" : home.distanceM < 1000 ? `${Math.round(home.distanceM / 10) * 10} m away` : `${(home.distanceM / 1000).toFixed(1)} km away`}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className={styles.moveInNote}>
        An estimate from every listing held: floor area, age, station walk, building type and the nearest similar homes.
        Half of all homes ask within 7% of it. A wide gap is worth a look, and worth a question: a fixed-term lease,
        a ground floor or a busy road can explain it.
      </p>
    </div>
  );
}

/**
 * Where the move-in money actually goes, and how much of it you ever see
 * again. 敷金 is largely refundable; 礼金, fees and cleaning are not.
 */
function AttributeSummary({ listing }: { listing: ScoredRow["listing"] }) {
  const attributes = listing.attributes ?? [];
  if (!attributes.length) return null;
  const categories = [...new Set(attributes.map((attribute) => attribute.category))];
  return (
    <details className={styles.attributes}>
      <summary>Property details &amp; features ({attributes.length})</summary>
      {categories.map((category) => (
        <div className={styles.attributeGroup} key={category}>
          <strong>
            {ATTRIBUTE_CATEGORY_LABELS[category].en}
            <small>{ATTRIBUTE_CATEGORY_LABELS[category].ja}</small>
          </strong>
          <div>
            {attributes.filter((attribute) => attribute.category === category).map((attribute) => (
              <span
                key={attribute.key}
                className={attribute.state === false ? styles.attributeNo : undefined}
                title={attribute.raw}
              >
                {attribute.state === false ? "✕ " : attribute.state === true ? "✓ " : ""}
                {attribute.labelEn}
                <small>{attribute.labelJa}</small>
              </span>
            ))}
          </div>
        </div>
      ))}
    </details>
  );
}

function MoveInBreakdown({ row, moveIn }: { row: ScoredRow; moveIn: CostBasis["moveIn"] }) {
  const costs = computeMoveInCosts(row.listing, moveIn);
  const money = (n: number) => `¥${yen.format(n)}`;
  // A charge the ad (or UR's terms) says is not made reads "none", not ¥0.
  const none = costs.urTerms ? "none (UR)" : "none";
  const items: { label: string; value: number; refundable?: boolean; estimated?: boolean; noneLabel?: string }[] = [
    { label: "敷金 deposit", value: costs.deposit, refundable: true, estimated: costs.estimated.deposit },
    { label: "礼金 key money", value: costs.keyMoney, estimated: costs.estimated.keyMoney, noneLabel: none },
    { label: "仲介手数料 agency", value: costs.agencyFee, estimated: costs.estimated.agencyFee, noneLabel: none },
    { label: "保証会社 guarantor", value: costs.guarantorFee, estimated: costs.estimated.guarantorFee, noneLabel: none },
    { label: "火災保険 insurance", value: costs.fireInsurance, estimated: true },
    { label: "清掃費 cleaning", value: costs.cleaningFee, estimated: costs.estimated.cleaningFee },
    ...costs.otherFeeItems.map(({ label, yen }) => ({ label: `${label} · other fee`, value: yen })),
    { label: "First month rent", value: costs.firstMonthRent },
  ];

  return (
    <div className={styles.moveIn}>
      <div className={styles.moveInHead}>
        <strong>Move-in costs</strong>
        <span>
          {money(costs.totalUpfront)} upfront ·{" "}
          <span className={styles.sunk}>{money(costs.sunkCost)} never returned</span> ·{" "}
          <span className={styles.back}>{money(costs.refundable)} expected back</span>
        </span>
      </div>
      <ParkingLine listing={row.listing} />
      <AttributeSummary listing={row.listing} />
      <ul className={styles.moveInList}>
        {items.map((item, index) => (
          <li key={`${index}-${item.label}`} className={item.refundable ? styles.refundableItem : undefined}>
            <span>
              {item.label}
              {item.estimated && <em className={styles.est}> est.</em>}
            </span>
            <span>{item.value === 0 && item.noneLabel ? item.noneLabel : money(item.value)}</span>
          </li>
        ))}
      </ul>
      <p className={styles.moveInNote}>
        敷金 is refundable minus 原状回復 (
        {Math.round(moveIn.depositLossRate * 100)}% assumed lost).
        礼金, fees (including any listed in the ad's notes) and cleaning are never returned. First month’s rent is excluded
        from the sunk total — it buys a month of housing.
      </p>
    </div>
  );
}
