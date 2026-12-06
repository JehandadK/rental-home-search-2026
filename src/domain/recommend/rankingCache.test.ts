import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaceCatalog } from "../places";
import type { EnrichedListing } from "../types";
import { loadCurrentReferenceModel } from "../../storage/json/currentReference.contract";
import * as pipeline from "./pipeline";
import { compareHomes, createRecommendationContext, explainHome, RANKING_CACHE_MS, RANKING_CACHE_SIZE, rankHomes, type RecommendationContext } from "./rankHomes";
import { decodeRequest } from "./request";

vi.mock("./pipeline", async (original) => {
  const actual = await original<typeof import("./pipeline")>();
  return { ...actual, recommend: vi.fn(actual.recommend) };
});

const make = (id: string, rent: number, layout = "3LDK"): EnrichedListing => ({
  id, name: `Home ${id}`, address: "埼玉県草加市金明町１", city: "Soka", rent, layout, sizeM2: 60,
  builtYear: 2015, stationWalkMin: 8, url: `https://www.athome.co.jp/chintai/${id.slice(7)}/`, source: "athome",
  geocoded: true, lat: 35.8282, lon: 139.8033,
});
const HOMES = [make("athome-1", 150_000), make("athome-2", 70_000), make("athome-3", 110_000), make("athome-4", 60_000, "1K")];

let catalog: PlaceCatalog;
let context: RecommendationContext;
beforeAll(async () => { catalog = (await loadCurrentReferenceModel()).catalog; });
beforeEach(() => {
  context = createRecommendationContext(HOMES, catalog);
  vi.mocked(pipeline.recommend).mockClear();
});

const decoded = (body: unknown) => {
  const result = decodeRequest(body, context.decode);
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.value;
};
const runs = () => vi.mocked(pipeline.recommend).mock.calls.length;

describe("the ranking cache", () => {
  it("runs the pipeline once for an empty result, however many filters could be relaxed", () => {
    const result = rankHomes(context, decoded({ filters: { rentMax: 65_000, layouts: ["3"] }, ranking: { minPartScores: { station: 1 } } }));
    expect(result.results).toEqual([]);
    expect(result.relaxationHints.map((hint) => [hint.id, hint.count])).toEqual([["rent", 3], ["layouts", 1]]);
    expect(runs()).toBe(1);
  });

  it("runs the pipeline once for the pages of a ranking and the homes explained or compared under it", () => {
    const criteria = { preset: "commuter", filters: { layouts: ["3"] } };
    const first = rankHomes(context, decoded({ ...criteria, page: { limit: 1 } }));
    const second = rankHomes(context, decoded({ ...criteria, page: { limit: 1, offset: 1 }, view: "full" }));
    expect(second.results[0].rank).toBe(2);
    expect(second.results[0].key).not.toBe(first.results[0].key);
    expect(explainHome(context, decoded(criteria), first.results[0].key)?.rankAmongRanked).toBe(1);
    expect(compareHomes(context, decoded(criteria), [first.results[0].key, "nope"]).homes).toHaveLength(2);
    expect(runs()).toBe(1);
  });

  it("gives the same answer from the cache as from a fresh run", () => {
    const body = { filters: { rentMax: 50_000, layouts: ["3"] }, state: { excludeKeys: ["athome-2"] } };
    const fresh = rankHomes(context, decoded(body));
    expect(rankHomes(context, decoded(body))).toEqual(fresh);
    expect(rankHomes(createRecommendationContext(HOMES, catalog), decoded(body))).toEqual(fresh);
  });

  it("runs again for different criteria, for another snapshot, and once a kept ranking is a minute old", () => {
    let now = 1_000_000;
    const clock = () => now;
    const body = { filters: { layouts: ["3"] } };
    rankHomes(context, decoded(body), { clock });
    rankHomes(context, decoded({ filters: { layouts: ["1"] } }), { clock });
    expect(runs()).toBe(2);
    rankHomes(createRecommendationContext(HOMES, catalog), decoded(body), { clock });
    expect(runs()).toBe(3);
    now += RANKING_CACHE_MS - 1;
    rankHomes(context, decoded(body), { clock });
    expect(runs()).toBe(3);
    now += 1;
    rankHomes(context, decoded(body), { clock });
    expect(runs()).toBe(4);
  });

  it("reuses a ranking across requests that each name their own moment, as the API does", () => {
    const body = { filters: { rentMax: 90_000 } };
    const at = (ms: number) => ({ now: new Date(Date.parse("2026-12-06T03:00:00Z") + ms) });
    rankHomes(context, decoded(body), at(0));
    rankHomes(context, decoded({ ...body, page: { offset: 1, limit: 1 } }), at(250));
    explainHome(context, decoded(body), "athome-1", at(900));
    expect(runs()).toBe(1);
    // Another moment, a minute on or earlier, is ranked for itself.
    rankHomes(context, decoded(body), at(RANKING_CACHE_MS));
    rankHomes(context, decoded(body), at(-86_400_000));
    expect(runs()).toBe(3);
  });

  it("keeps only the most recently used rankings", () => {
    const body = (rentMax: number) => decoded({ filters: { rentMax } });
    for (let i = 0; i <= RANKING_CACHE_SIZE; i++) rankHomes(context, body(100_000 + i));
    rankHomes(context, body(100_000 + RANKING_CACHE_SIZE));
    expect(runs()).toBe(RANKING_CACHE_SIZE + 1);
    // The first one was pushed out.
    rankHomes(context, body(100_000));
    expect(runs()).toBe(RANKING_CACHE_SIZE + 2);
  });
});
