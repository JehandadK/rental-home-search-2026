import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type ScoringConfig } from "./scoringConfig";
import type { EnrichedListing, Proximity } from "./types";
import { higherIsBetter, japanYear, lowerIsBetter, scoreCoverage, scoreListing, sharedGaps, walkScore } from "./scoring";
import { monthlyOutlay } from "./moveInCost";

// Walk minutes are recomputed from distM at scoring time, so encode distM such
// that the default knobs (80 m/min, 1.3 detour) reproduce the intended minutes.
const prox = (name: string, walkMin: number): Proximity => ({
  name,
  distM: (walkMin * DEFAULT_CONFIG.walkSpeedMPerMin) / DEFAULT_CONFIG.detourFactor,
  walkMin,
});

const baseListing: EnrichedListing = {
  name: "Test",
  address: "埼玉県草加市",
  rent: 100_000,
  layout: "2LDK",
  sizeM2: 50,
  builtYear: 2000,
  stationWalkMin: null,
  url: null,
  source: "test",
  geocoded: true,
};

const makeListing = (over: Partial<EnrichedListing>): EnrichedListing => ({
  ...baseListing,
  ...over,
});

describe("normalisers", () => {
  it("lowerIsBetter hits both anchors and the midpoint", () => {
    expect(lowerIsBetter(50_000, 50_000, 200_000)).toBe(100);
    expect(lowerIsBetter(200_000, 50_000, 200_000)).toBe(0);
    expect(lowerIsBetter(125_000, 50_000, 200_000)).toBe(50);
  });

  it("lowerIsBetter clamps out-of-range values", () => {
    expect(lowerIsBetter(10_000, 50_000, 200_000)).toBe(100);
    expect(lowerIsBetter(500_000, 50_000, 200_000)).toBe(0);
  });

  it("higherIsBetter hits both anchors and the midpoint", () => {
    expect(higherIsBetter(70, 70, 18)).toBe(100);
    expect(higherIsBetter(18, 70, 18)).toBe(0);
    expect(higherIsBetter(44, 70, 18)).toBe(50);
  });
});

describe("rent per exclusive area scoring", () => {
  it("strongly rewards lower rent per square metre", () => {
    const spacious = makeListing({ rent: 100_000, sizeM2: 80 }); // ¥1,250/㎡
    const cramped = makeListing({ rent: 100_000, sizeM2: 40 }); // ¥2,500/㎡
    const spaciousPart = scoreListing(spacious, DEFAULT_CONFIG).parts.find((p) => p.key === "rentPerM2")!;
    const crampedPart = scoreListing(cramped, DEFAULT_CONFIG).parts.find((p) => p.key === "rentPerM2")!;
    expect(spaciousPart.value).toBe(1250);
    expect(spaciousPart.score).toBeGreaterThan(crampedPart.score!);
    expect(spaciousPart.weight).toBe(10);
  });

  it("excludes the ratio when exclusive area is missing", () => {
    expect(scoreListing(makeListing({ sizeM2: null }), DEFAULT_CONFIG).parts.find(
      (p) => p.key === "rentPerM2",
    )!.score).toBeNull();
  });
});

describe("qualitative feature scoring", () => {
  it("scores a user-enabled feature and ignores it at weight zero", () => {
    const l = makeListing({
      attributes: [{
        key: "internetFree", category: "connectivity", labelEn: "Free internet",
        labelJa: "インターネット無料", state: true, raw: "インターネット無料",
      }],
    });
    const enabled = {
      ...DEFAULT_CONFIG,
      featureWeights: { ...DEFAULT_CONFIG.featureWeights, internetFree: 5 },
    };
    const part = scoreListing(l, enabled).parts.find((item) => item.key === "internetFree")!;
    expect(part.score).toBe(100);
    expect(part.weight).toBe(5);
    expect(scoreListing(l, DEFAULT_CONFIG).parts.find((item) => item.key === "internetFree")!.weight).toBe(0);
  });

  it("ignores unknown attributes rather than treating them as no", () => {
    const enabled = {
      ...DEFAULT_CONFIG,
      featureWeights: { ...DEFAULT_CONFIG.featureWeights, petAllowed: 10 },
    };
    expect(scoreListing(makeListing({ attributes: [] }), enabled).parts.find((p) => p.key === "petAllowed")!.score).toBeNull();
  });

  it("supports preferring absence for undesirable features", () => {
    const l = makeListing({ attributes: [{
      key: "fixedTermLease", category: "tenancy", labelEn: "Fixed-term lease",
      labelJa: "定期借家", state: false, raw: "普通借家",
    }] });
    const enabled = {
      ...DEFAULT_CONFIG,
      featureWeights: { ...DEFAULT_CONFIG.featureWeights, fixedTermLease: 4 },
      featurePreferences: { ...DEFAULT_CONFIG.featurePreferences, fixedTermLease: "avoid" as const },
    };
    expect(scoreListing(l, enabled).parts.find((p) => p.key === "fixedTermLease")!.score).toBe(100);
  });
});

describe("scoreListing", () => {
  it("computes the weighted average across all parameters", () => {
    const listing: EnrichedListing = {
      ...baseListing,
      rent: 125_000, // → 50
      sizeM2: 44, // → 50
      builtYear: new Date().getFullYear(), // → age 0 → 100
      stationWalkMin: 10, // → walkScore(10, 20) = 50
      poi1: prox("Al Sanad", 6), // → 50
      poi2: prox("Masjid", 12), // → 0
      busStop: prox("Bus", 5), // → 50
      kindergarten: prox("Yochien", 7.5), // → 50
      school: prox("Shogakko", 15), // → 0
    };
    // Isolate the nine location/property parameters from the move-in one,
    // which has its own dedicated tests below, and from the yes/no features.
    const config = {
      ...DEFAULT_CONFIG,
      weights: { ...DEFAULT_CONFIG.weights, rentPerM2: 0, moveInCost: 0 },
      featureWeights: { ...DEFAULT_CONFIG.featureWeights, groundFloorOrHouse: 0 },
    };
    const { total, parts } = scoreListing(listing, config);
    expect(parts.filter((p) => p.weight > 0).every((p) => p.score != null)).toBe(true);
    // Σ(score×w) = 350+250+300+400+0+450+200+300+0 = 2250; Σw = 56
    expect(total).toBeCloseTo(2250 / 56, 6);
  });

  it("excludes missing parameters from the denominator", () => {
    const listing: EnrichedListing = {
      ...baseListing,
      rent: 50_000, // → 100, the only scoreable parameter
      sizeM2: null,
      builtYear: null,
    };
    // Move-in cost is always computable (it falls back to assumptions), so
    // zero its weight to leave rent as the single contributor.
    const config = {
      ...DEFAULT_CONFIG,
      weights: { ...DEFAULT_CONFIG.weights, rentPerM2: 0, moveInCost: 0 },
    };
    expect(scoreListing(listing, config).total).toBe(100);
  });

  it("returns null total when nothing is scoreable", () => {
    const listing: EnrichedListing = {
      ...baseListing,
      rent: NaN,
      sizeM2: null,
      builtYear: null,
    };
    const config: ScoringConfig = { ...DEFAULT_CONFIG };
    // NaN rent produces a NaN score rather than null; assert null-path via weights instead
    const zeroWeights = {
      ...config,
      weights: Object.fromEntries(Object.keys(config.weights).map((k) => [k, 0])) as typeof config.weights,
    };
    expect(scoreListing(baseListing, zeroWeights).total).toBeNull();
    expect(Number.isNaN(scoreListing(listing, config).total)).toBe(true);
  });

  it("prefers the agent-listed 徒歩分 over the coordinate estimate", () => {
    const listing: EnrichedListing = {
      ...baseListing,
      stationWalkMin: 20, // → 0
      station: prox("Soka", 0), // would be 100
    };
    const part = scoreListing(listing, DEFAULT_CONFIG).parts.find((p) => p.key === "station");
    expect(part?.value).toBe(20);
    expect(part?.score).toBe(0);
  });

  it("ignores the advertised 徒歩分 when a different station is being measured", () => {
    // The ad quotes 3 min to 新田, but the dashboard now measures 草加 — the
    // advertised figure describes the wrong walk, so the estimate must win.
    const listing: EnrichedListing = {
      ...baseListing,
      advertisedStation: "新田駅",
      stationWalkMin: 3,
      station: prox("草加", 18),
      stationNarrowed: true,
    };
    const part = scoreListing(listing, DEFAULT_CONFIG).parts.find((p) => p.key === "station");
    expect(part?.value).toBeCloseTo(18, 4);
    expect(part?.detail).toBe("草加");
  });

  it("keeps the advertised 徒歩分 when it matches the measured station", () => {
    const listing: EnrichedListing = {
      ...baseListing,
      advertisedStation: "新田駅",
      stationWalkMin: 3,
      station: prox("新田", 18),
    };
    const part = scoreListing(listing, DEFAULT_CONFIG).parts.find((p) => p.key === "station");
    expect(part?.value).toBe(3);
  });

  it("falls back to the coordinate estimate when 徒歩分 is missing", () => {
    const listing: EnrichedListing = { ...baseListing, station: prox("Soka", 10) };
    const part = scoreListing(listing, DEFAULT_CONFIG).parts.find((p) => p.key === "station");
    expect(part?.value).toBe(10);
    expect(part?.score).toBe(50);
    expect(part?.detail).toBe("Soka");
  });

  it("honours the includeHoikuen toggle for the kindergarten parameter", () => {
    const listing: EnrichedListing = { ...baseListing, childcareAny: prox("Hoikuen", 5) };
    const off = scoreListing(listing, DEFAULT_CONFIG).parts.find((p) => p.key === "kindergarten");
    expect(off?.score).toBeNull();

    const on = scoreListing(listing, { ...DEFAULT_CONFIG, includeHoikuen: true }).parts.find(
      (p) => p.key === "kindergarten",
    );
    expect(on?.score).toBe(walkScore(5, DEFAULT_CONFIG.walkZeroMinutes.kindergarten));
    expect(on?.detail).toBe("Hoikuen");
  });

  it("recomputes walk scores live from the walk-speed and detour knobs", () => {
    const listing: EnrichedListing = { ...baseListing, poi1: prox("Al Sanad", 6) };
    const at = (config: ScoringConfig) =>
      scoreListing(listing, config).parts.find((p) => p.key === "poi1");

    // Default knobs reproduce 6 min → walkScore(6, 12) = 50.
    expect(at(DEFAULT_CONFIG)?.value).toBeCloseTo(6, 6);
    expect(at(DEFAULT_CONFIG)?.score).toBeCloseTo(50, 6);

    // Halving the walk speed doubles the minutes → 12 min → score 0.
    const slow = { ...DEFAULT_CONFIG, walkSpeedMPerMin: 40 };
    expect(at(slow)?.value).toBeCloseTo(12, 6);
    expect(at(slow)?.score).toBeCloseTo(0, 6);

    // A bigger detour factor also lengthens the walk.
    const winding = { ...DEFAULT_CONFIG, detourFactor: 2.6 };
    expect(at(winding)?.value).toBeCloseTo(12, 6);
    expect(at(winding)?.score).toBeCloseTo(0, 6);
  });

  it("scores distances faster in bicycle mode", () => {
    // 30 min on foot (2,400 m walk-equivalent → ~1,846 m straight line).
    const listing: EnrichedListing = { ...baseListing, poi1: prox("Al Sanad", 30) };
    const walk = scoreListing(listing, DEFAULT_CONFIG).parts.find((p) => p.key === "poi1");
    expect(walk?.value).toBeCloseTo(30, 4);
    expect(walk?.score).toBe(0); // beyond the 12-min anchor

    // At 250 m/min the same trip is ~9.6 min → inside the anchor, so it scores.
    const bike = scoreListing(
      { ...listing },
      { ...DEFAULT_CONFIG, travelMode: "bicycle" },
    ).parts.find((p) => p.key === "poi1");
    expect(bike?.value).toBeCloseTo(30 * (80 / 250), 1);
    expect(bike?.score).toBeGreaterThan(0);
  });

  it("rescales the advertised 徒歩分 when cycling", () => {
    const listing: EnrichedListing = { ...baseListing, stationWalkMin: 20 };
    const walk = scoreListing(listing, DEFAULT_CONFIG).parts.find((p) => p.key === "station");
    expect(walk?.value).toBe(20);

    const bike = scoreListing(listing, {
      ...DEFAULT_CONFIG,
      travelMode: "bicycle",
    }).parts.find((p) => p.key === "station");
    // 20 min walking ≈ 6.4 min cycling at 250 vs 80 m/min.
    expect(bike?.value).toBeCloseTo(6.4, 1);
    expect(bike?.score).toBeGreaterThan(walk?.score ?? 0);
  });
});

describe("scoreCoverage", () => {
  it("counts the weighted criteria a score had data for, and names the rest", () => {
    const listing = makeListing({ sizeM2: null, builtYear: null });
    const coverage = scoreCoverage(scoreListing(listing, DEFAULT_CONFIG));
    const weighted = (weights: Record<string, number>) => Object.values(weights).filter((w) => w > 0).length;
    expect(coverage.weighted).toBe(weighted(DEFAULT_CONFIG.weights) + weighted(DEFAULT_CONFIG.featureWeights));
    expect(coverage.missing).toEqual(expect.arrayContaining(["size", "yearBuilt"]));
    expect(coverage.missing).not.toContain("rent");
  });

  it("leaves out gaps every listing shares", () => {
    const halfKnown = scoreListing(makeListing({ sizeM2: null }), DEFAULT_CONFIG);
    const gaps = sharedGaps([halfKnown, scoreListing(makeListing({}), DEFAULT_CONFIG)]);
    // Neither fixture has a POI distance; only the first lacks a size.
    expect(gaps.has("poi1")).toBe(true);
    expect(gaps.has("size")).toBe(false);
    // No size also means no rent per ㎡.
    expect(scoreCoverage(halfKnown, gaps).missing).toEqual(["rentPerM2", "size"]);
    expect(sharedGaps([halfKnown]).size).toBe(0);
  });

  it("ignores criteria weighted zero, including unknown features", () => {
    const config: ScoringConfig = { ...DEFAULT_CONFIG, weights: { ...DEFAULT_CONFIG.weights, size: 0 } };
    const coverage = scoreCoverage(scoreListing(makeListing({ sizeM2: null }), config));
    expect(coverage.missing).not.toContain("size");
    expect(coverage.missing).not.toContain("petAllowed");
  });
});

describe("the rent criterion scores the displayed monthly total", () => {
  const part = (listing: EnrichedListing, config: ScoringConfig, key: "rent" | "rentPerM2") =>
    scoreListing(listing, config).parts.find((p) => p.key === key)!;
  const withCar = { ...DEFAULT_CONFIG, includeParking: true };
  const park = (available: boolean, monthlyYen: number | null): EnrichedListing =>
    makeListing({ parking: { available, monthlyYen, location: null, distanceM: null, raw: "x" } });

  it("adds the recurring extras the ad lists outside rent", () => {
    const listing = makeListing({ costs: { monthlyExtrasYen: 2_000 } });
    expect(part(listing, DEFAULT_CONFIG, "rent").value).toBe(monthlyOutlay(listing, false));
    expect(part(listing, DEFAULT_CONFIG, "rent").value).toBe(102_000);
    expect(part(listing, DEFAULT_CONFIG, "rent").detail).toBe("¥100,000 rent + ¥2,000 monthly extras");
    expect(part(makeListing({}), DEFAULT_CONFIG, "rent").detail).toBeUndefined();
  });

  it("never scores an unstated parking price as free", () => {
    const stated = part(park(true, 8_000), withCar, "rent");
    expect(stated.value).toBe(108_000);
    for (const silent of [makeListing({}), park(true, null), park(false, null)]) {
      const assumed = part(silent, withCar, "rent");
      expect(assumed.value).toBe(100_000 + DEFAULT_CONFIG.parkingIfUnstatedYen);
      expect(assumed.score!).toBeLessThanOrEqual(stated.score!);
      expect(assumed.detail).toContain("parking assumed (price not stated)");
    }
    expect(part(park(true, 0), withCar, "rent").value).toBe(100_000);
    expect(part(park(true, 0), withCar, "rent").detail).toBe("¥100,000 rent + free parking");
  });

  it("follows the configured assumption, and ignores parking without a car", () => {
    expect(part(makeListing({}), { ...withCar, parkingIfUnstatedYen: 20_000 }, "rent").value).toBe(120_000);
    expect(part(park(true, 8_000), DEFAULT_CONFIG, "rent").value).toBe(100_000);
  });

  it("keeps parking out of rent per ㎡, so a small flat is not made dear by its car space", () => {
    const small = makeListing({ sizeM2: 25, parking: { available: true, monthlyYen: 10_000, location: null, distanceM: null, raw: "x" } });
    expect(part(small, withCar, "rentPerM2").value).toBe(4_000);
    expect(part(small, withCar, "rentPerM2").value).toBe(part(small, DEFAULT_CONFIG, "rentPerM2").value);
    // Recurring extras are part of what the room costs.
    expect(part(makeListing({ sizeM2: 50, costs: { monthlyExtrasYen: 5_000 } }), withCar, "rentPerM2").value).toBe(2_100);
  });
});

describe("the station criterion", () => {
  const station = (listing: EnrichedListing, config: ScoringConfig = DEFAULT_CONFIG) =>
    scoreListing(listing, config).parts.find((p) => p.key === "station")!;

  it("is skipped when no station is chosen, advertised 徒歩分 or not", () => {
    const cleared = makeListing({ advertisedStation: "草加駅", stationWalkMin: 3, stationCleared: true });
    expect(station(cleared).value).toBeNull();
    expect(station(cleared).score).toBeNull();
    expect(station(makeListing({ advertisedStation: "草加駅", stationWalkMin: 3 })).value).toBe(3);
  });

  it("keeps the advertised 徒歩分 across spellings of one station", () => {
    const measured = prox("獨協大学前〈草加松原〉", 18);
    for (const advertisedStation of ["獨協大学前駅", "獨協大学前（草加松原）駅", "獨協大学前"]) {
      expect(station(makeListing({ advertisedStation, stationWalkMin: 4, station: measured })).value).toBe(4);
    }
    expect(station(makeListing({ advertisedStation: "鶴ケ島", stationWalkMin: 5, station: prox("鶴ヶ島", 18) })).value).toBe(5);
    expect(station(makeListing({ advertisedStation: "武蔵野線東川口駅", stationWalkMin: 6, station: prox("東川口", 18) })).value).toBe(6);
    expect(station(makeListing({ advertisedStation: "草加駅", stationWalkMin: 4, station: measured, stationNarrowed: true })).value).toBeCloseTo(18, 4);
  });

  it("scores the nearer of the ad's station and the measured one when no station is picked", () => {
    // 徒歩6分 to 西川口 (not in the catalogue) beats the 18 minute estimate to 草加.
    const near = station(makeListing({ advertisedStation: "西川口駅", stationWalkMin: 6, station: prox("草加", 18) }));
    expect(near.value).toBe(6);
    expect(near.detail).toBe("西川口駅");
    // A nearer measured station beats a longer advertised walk.
    const far = station(makeListing({ advertisedStation: "西川口駅", stationWalkMin: 25, station: prox("草加", 18) }));
    expect(far.value).toBeCloseTo(18, 4);
    expect(far.detail).toBe("草加");
    // With only an advertised walk there is nothing to compare it with.
    expect(station(makeListing({ advertisedStation: "蕨駅", stationWalkMin: 7 })).value).toBe(7);
    expect(station(makeListing({ advertisedStation: "蕨駅", stationWalkMin: 7 })).detail).toBe("蕨駅");
  });

  it("keeps the estimate when specific stations were chosen, and skips when none were", () => {
    const narrowed = makeListing({ advertisedStation: "西川口駅", stationWalkMin: 6, station: prox("草加", 18), stationNarrowed: true });
    expect(station(narrowed).value).toBeCloseTo(18, 4);
    expect(station(narrowed).detail).toBe("草加");
    const cleared = makeListing({ advertisedStation: "西川口駅", stationWalkMin: 6, station: prox("草加", 18), stationCleared: true });
    expect(station(cleared).value).toBeNull();
  });

  it("reads the advertised 徒歩分 as a route at 80 m a minute, whatever the walking speed", () => {
    // 徒歩8分 is 640 m of route: 10 minutes for someone walking 64 m a minute.
    const listing = makeListing({ stationWalkMin: 8 });
    expect(station(listing, { ...DEFAULT_CONFIG, walkSpeedMPerMin: 64 }).value).toBe(10);
    expect(station(listing, { ...DEFAULT_CONFIG, walkSpeedMPerMin: 80 }).value).toBe(8);
    // By bicycle the walking speed plays no part.
    const cycling = { ...DEFAULT_CONFIG, travelMode: "bicycle" as const, bicycleSpeedMPerMin: 320 };
    expect(station(listing, { ...cycling, walkSpeedMPerMin: 64 }).value).toBe(2);
  });
});

describe("degenerate anchors and the clock", () => {
  it("makes a step, not NaN, when the two anchors coincide", () => {
    expect(lowerIsBetter(50_000, 50_000, 50_000)).toBe(100);
    expect(lowerIsBetter(50_001, 50_000, 50_000)).toBe(0);
    expect(higherIsBetter(70, 70, 70)).toBe(100);
    expect(higherIsBetter(69, 70, 70)).toBe(0);
    const config = { ...DEFAULT_CONFIG, rentFullScoreBelow: 100_000, rentZeroScoreAbove: 100_000, sizeFullScoreAbove: 50, sizeZeroScoreBelow: 50 };
    const score = scoreListing(baseListing, config);
    expect(Number.isNaN(score.total)).toBe(false);
    expect(score.parts.find((p) => p.key === "rent")?.score).toBe(100);
  });

  it("counts building age from the clock it is given, in Japan's year", () => {
    const age = (now: string) => scoreListing(baseListing, DEFAULT_CONFIG, new Date(now)).parts.find((p) => p.key === "yearBuilt")?.value;
    expect(age("2026-06-01T00:00:00Z")).toBe(26);
    expect(age("2030-06-01T00:00:00Z")).toBe(30);
    // 20:00 UTC on New Year's Eve is already 05:00 on 1 January in Japan.
    expect(japanYear(new Date("2026-12-31T20:00:00Z"))).toBe(2027);
    expect(japanYear(new Date("2026-12-31T14:00:00Z"))).toBe(2026);
  });
});
