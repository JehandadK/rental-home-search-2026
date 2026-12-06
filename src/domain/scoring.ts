/**
 * The scoring engine. Pure functions: a listing plus a config goes in,
 * a per-parameter breakdown and weighted total come out. No I/O, no React —
 * this module is the testable heart of the tool.
 */
import { FEATURE_PARAMETERS, travelSpeed, type ScoringConfig } from "./scoringConfig";
import type { EnrichedListing, Proximity, ScoringCriterionKey } from "./types";
import { featureState } from "./listingAttributes";
import { estimateWalkMinutes, round1 } from "./geo";
import { isSameStation } from "./japaneseText";
import { computeMoveInCosts, monthlyExtrasYen, scoredMonthlyCost, sunkCostInMonths } from "./moveInCost";

/** One parameter's contribution to the total. */
export interface ScorePart {
  key: ScoringCriterionKey;
  /** The measured value in its natural unit (¥, ㎡, years, minutes). */
  value: number | null;
  /** Normalised 0–100; null when the underlying data is missing. */
  score: number | null;
  weight: number;
  /** Extra context for display, e.g. the name of the nearest place. */
  detail?: string;
}

export interface ListingScore {
  /** Weighted average of available parts, 0–100. Null if nothing is scoreable. */
  total: number | null;
  parts: ScorePart[];
}

/** A listing paired with its computed score, as ranked, displayed, and exported. */
export interface ScoredRow {
  listing: EnrichedListing;
  score: ListingScore;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/**
 * Map a value onto 0–100 where lower raw values are better. Anchors that
 * leave no range between them (equal, or the wrong way round) make a step at
 * the full-score anchor rather than dividing by zero.
 */
export function lowerIsBetter(value: number, fullAtOrBelow: number, zeroAtOrAbove: number): number {
  if (zeroAtOrAbove <= fullAtOrBelow) return value <= fullAtOrBelow ? 100 : 0;
  return clamp((100 * (zeroAtOrAbove - value)) / (zeroAtOrAbove - fullAtOrBelow), 0, 100);
}

/** Map a value onto 0–100 where higher raw values are better; a step when the anchors leave no range. */
export function higherIsBetter(value: number, fullAtOrAbove: number, zeroAtOrBelow: number): number {
  if (fullAtOrAbove <= zeroAtOrBelow) return value >= fullAtOrAbove ? 100 : 0;
  return clamp((100 * (value - zeroAtOrBelow)) / (fullAtOrAbove - zeroAtOrBelow), 0, 100);
}

/** Walking-time score: 0 minutes → 100, `zeroAtMin` minutes → 0. */
export function walkScore(walkMin: number, zeroAtMin: number): number {
  return lowerIsBetter(walkMin, 0, zeroAtMin);
}

/**
 * Travel minutes for a proximity, recomputed live from its straight-line
 * distance using the config's travel mode, speed and detour knobs. This is
 * what lets the panel's mode/speed/detour controls change the scores without
 * re-running the enrichment pipeline.
 */
function travelMinutesOf(prox: Proximity | undefined, config: ScoringConfig): number | null {
  if (!prox) return null;
  return round1(estimateWalkMinutes(prox.distM, travelSpeed(config), config.detourFactor));
}

/** The calendar year in Japan, where the buildings are, at `now`. */
export const japanYear = (now: Date): number => new Date(now.getTime() + 9 * 3_600_000).getUTCFullYear();

/**
 * 徒歩N分 in a Japanese ad is the route length at 80 m a minute, rounded up
 * (不動産の表示に関する公正競争規約), whoever walks it.
 */
export const ADVERTISED_WALK_M_PER_MIN = 80;

/**
 * The station time and the station it refers to. The agent-listed 徒歩分 (a
 * real measured route) is preferred over the coordinate estimate whenever it
 * describes the station being measured, or the ad names no station.
 *
 * When the ad names a different station, the rule depends on the choice:
 * - narrowed to specific stations: the advertised figure describes a walk the
 *   user did not ask about, so only the estimate to the measured station counts;
 * - not narrowed: the criterion means "minutes to the nearest station", and
 *   both are walks to a real station. The catalogue covers only part of the
 *   region, so the ad's station is often missing from it and the measured one
 *   far away; the shorter of the two is used;
 * - no station chosen at all (cleared): the criterion is off, so null.
 */
function effectiveStationMinutes(
  listing: EnrichedListing,
  config: ScoringConfig,
): { minutes: number | null; name: string | undefined } {
  const measuredName = listing.station?.name;
  if (listing.stationCleared) return { minutes: null, name: measuredName };

  const estimate = travelMinutesOf(listing.station, config);
  // The advertised 徒歩分 is a route length at 80 m a minute. Turn it back
  // into the household's own minutes, on foot or by bicycle, so it is
  // expressed at the same speed as every estimated distance.
  const advertised = listing.stationWalkMin != null
    ? round1((listing.stationWalkMin * ADVERTISED_WALK_M_PER_MIN) / travelSpeed(config))
    : null;
  const advertisedName = listing.advertisedStation ?? undefined;

  // Only distrust the advertised figure when we can *prove* it describes a
  // different station than the one now being measured. If the ad's station
  // is unknown, the measured route is still the best evidence we have.
  const advertisedMismatch =
    advertisedName != null && measuredName != null && !isSameStation(advertisedName, measuredName);

  if (advertised != null && !advertisedMismatch) return { minutes: advertised, name: advertisedName ?? measuredName };
  if (advertised != null && !listing.stationNarrowed && (estimate == null || advertised <= estimate)) {
    return { minutes: advertised, name: advertisedName };
  }
  return { minutes: estimate, name: measuredName };
}

/** Building age in years; null when the construction year is unknown. */
function buildingAge(listing: EnrichedListing, now: Date): number | null {
  return listing.builtYear != null ? japanYear(now) - listing.builtYear : null;
}

/**
 * Score every parameter of one listing. `now` is the clock building age is
 * counted from: pass the request's, so a long-running process does not keep
 * the year it started in.
 */
export function scoreListing(listing: EnrichedListing, config: ScoringConfig, now: Date = new Date()): ListingScore {
  const { weights, walkZeroMinutes: zero } = config;
  const age = buildingAge(listing, now);
  const childcare = config.includeHoikuen ? listing.childcareAny : listing.kindergarten;
  const { minutes: stationMin, name: stationName } = effectiveStationMinutes(listing, config);
  const poi1Min = travelMinutesOf(listing.poi1, config);
  const poi2Min = travelMinutesOf(listing.poi2, config);
  const carAuctionMin = travelMinutesOf(listing.carAuction, config);
  const shopMin = travelMinutesOf(listing.shop, config);
  const busMin = travelMinutesOf(listing.busStop, config);
  const childcareMin = travelMinutesOf(childcare, config);
  const schoolMin = travelMinutesOf(listing.school, config);

  const moveIn = computeMoveInCosts(listing, config.moveIn);
  const sunkMonths = round1(sunkCostInMonths(moveIn, listing.rent));

  // The rent criterion scores the monthly total the views display: rent,
  // the recurring extras outside it and, for a household with a car, parking
  // (assumed when the ad gives no price; see scoredMonthlyCost).
  const cost = scoredMonthlyCost(listing, config.includeParking, config.parkingIfUnstatedYen);
  const monthly = cost.yen;
  const extras = monthlyExtrasYen(listing);
  // Rent per ㎡ prices the floor area, so parking stays out of it: a car space
  // costs the same beside 25㎡ as beside 80㎡, and dividing it by the area made
  // small flats look dear per ㎡. It is counted once, in the rent criterion.
  // The recurring extras are part of what the room itself costs, like 管理費.
  const roomMonthly = listing.rent + extras;
  const rentPerM2 = listing.sizeM2 != null && listing.sizeM2 > 0
    ? Math.round(roomMonthly / listing.sizeM2)
    : null;
  const rentDetail = [
    `¥${listing.rent.toLocaleString()} rent`,
    ...(extras ? [`¥${extras.toLocaleString()} monthly extras`] : []),
    ...(!config.includeParking ? []
      : cost.parkingAssumed ? [`¥${cost.parkingYen.toLocaleString()} parking assumed (price not stated)`]
      : cost.parkingYen ? [`¥${cost.parkingYen.toLocaleString()} parking`]
      : ["free parking"]),
  ];

  const parts: ScorePart[] = [
    {
      key: "rent",
      value: monthly,
      score: lowerIsBetter(monthly, config.rentFullScoreBelow, config.rentZeroScoreAbove),
      weight: weights.rent,
      detail: rentDetail.length > 1 ? rentDetail.join(" + ") : undefined,
    },
    {
      key: "rentPerM2",
      value: rentPerM2,
      score: rentPerM2 != null
        ? lowerIsBetter(
            rentPerM2,
            config.rentPerM2FullScoreBelow,
            config.rentPerM2ZeroScoreAbove,
          )
        : null,
      weight: weights.rentPerM2,
      detail: listing.sizeM2 != null
        ? `¥${roomMonthly.toLocaleString()} ÷ ${listing.sizeM2}㎡ exclusive area`
        : undefined,
    },
    {
      key: "moveInCost",
      value: sunkMonths,
      score: lowerIsBetter(
        sunkMonths,
        config.moveInFullScoreBelowMonths,
        config.moveInZeroScoreAboveMonths,
      ),
      weight: weights.moveInCost,
      detail:
        `¥${moveIn.sunkCost.toLocaleString()} sunk of ` +
        `¥${moveIn.totalUpfront.toLocaleString()} upfront` +
        (moveIn.estimated.keyMoney || moveIn.estimated.deposit ? " (est.)" : ""),
    },
    {
      key: "size",
      value: listing.sizeM2,
      score: listing.sizeM2 != null
        ? higherIsBetter(listing.sizeM2, config.sizeFullScoreAbove, config.sizeZeroScoreBelow)
        : null,
      weight: weights.size,
    },
    {
      key: "yearBuilt",
      value: age,
      score: age != null ? lowerIsBetter(age, 0, config.buildingAgeZeroAt) : null,
      weight: weights.yearBuilt,
    },
    {
      key: "poi1",
      value: poi1Min,
      score: poi1Min != null ? walkScore(poi1Min, zero.poi1) : null,
      weight: weights.poi1,
      detail: listing.poi1?.name,
    },
    {
      key: "poi2",
      value: poi2Min,
      score: poi2Min != null ? walkScore(poi2Min, zero.poi2) : null,
      weight: weights.poi2,
      detail: listing.poi2?.name,
    },
    {
      key: "carAuction",
      value: carAuctionMin,
      score: carAuctionMin != null ? walkScore(carAuctionMin, zero.carAuction) : null,
      weight: weights.carAuction,
      detail: listing.carAuction?.name,
    },
    {
      key: "shop",
      value: shopMin,
      score: shopMin != null ? walkScore(shopMin, zero.shop) : null,
      weight: weights.shop,
      detail: listing.shop?.name,
    },
    {
      key: "station",
      value: stationMin,
      score: stationMin != null ? walkScore(stationMin, zero.station) : null,
      weight: weights.station,
      detail: stationName,
    },
    {
      key: "busStop",
      value: busMin,
      score: busMin != null ? walkScore(busMin, zero.busStop) : null,
      weight: weights.busStop,
      detail: listing.busStop?.name,
    },
    {
      key: "kindergarten",
      value: childcareMin,
      score: childcareMin != null ? walkScore(childcareMin, zero.kindergarten) : null,
      weight: weights.kindergarten,
      detail: childcare?.name,
    },
    {
      key: "school",
      value: schoolMin,
      score: schoolMin != null ? walkScore(schoolMin, zero.school) : null,
      weight: weights.school,
      detail: listing.school?.name,
    },
  ];

  // Qualitative attributes are optional user-controlled criteria. Unknown is
  // deliberately null: a portal's silence must never be interpreted as "no".
  for (const meta of FEATURE_PARAMETERS) {
    const state = featureState(listing, meta.key);
    const preference = config.featurePreferences[meta.key];
    parts.push({
      key: meta.key,
      value: state == null ? null : state ? 1 : 0,
      score: state == null ? null : (state === (preference === "prefer") ? 100 : 0),
      weight: config.featureWeights[meta.key],
      detail: state == null ? "Not stated" : `${state ? "Yes" : "No"} · ${meta.labelJa}`,
    });
  }

  const scoreable = parts.filter(
    (p): p is ScorePart & { score: number } => p.score != null && p.weight > 0,
  );
  const totalWeight = scoreable.reduce((sum, p) => sum + p.weight, 0);
  const total = totalWeight > 0
    ? scoreable.reduce((sum, p) => sum + p.score * p.weight, 0) / totalWeight
    : null;

  return { total, parts };
}

/** How much of a score rests on real data. */
export interface ScoreCoverage {
  /** Weighted criteria the listing has data for. */
  known: number;
  /** Every criterion with a weight above zero. */
  weighted: number;
  /** The weighted criteria with no data, which the total silently skipped. */
  missing: ScoringCriterionKey[];
}

/**
 * A missing value drops its weight from the average rather than scoring 0,
 * so a listing known on 5 of 11 criteria can outrank a fully known one. This
 * says how complete the evidence behind a total is.
 *
 * `ignore` leaves out criteria no listing has data for (a place choice
 * cleared, say): a gap every home shares does not distinguish any of them.
 */
export function scoreCoverage(score: ListingScore, ignore?: ReadonlySet<ScoringCriterionKey>): ScoreCoverage {
  const weighted = score.parts.filter((part) => part.weight > 0 && !ignore?.has(part.key));
  const missing = weighted.filter((part) => part.score == null).map((part) => part.key);
  return { known: weighted.length - missing.length, weighted: weighted.length, missing };
}

/** Weighted criteria that every one of these rows lacks data for. */
export function sharedGaps(scores: readonly ListingScore[]): Set<ScoringCriterionKey> {
  if (scores.length < 2) return new Set();
  const gaps = new Set(scoreCoverage(scores[0]).missing);
  for (const score of scores) {
    if (!gaps.size) break;
    for (const key of gaps) if (score.parts.find((part) => part.key === key)?.score != null) gaps.delete(key);
  }
  return gaps;
}

/** Colour scale for scores: red (poor) → amber → green (excellent). */
export function scoreColor(total: number | null): string {
  if (total == null) return "#9ca3af";
  const hue = clamp(total, 0, 100) * 1.2; // 0=red, 120=green
  return `hsl(${hue}, 70%, 42%)`;
}
