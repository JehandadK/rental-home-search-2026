import { describe, expect, it } from "vitest";
import { planRefresh, runLimited, NETWORK_STAGES, PARALLEL_COLLECTOR_STAGES, collectorGroup, sequentialBatches, stageEnv } from "./refreshPlan";
import { parseSummary } from "./refreshLedger";
import { DEFAULT_INCREMENTAL_PAGE_CEILING, positiveInteger } from "../collectors/shared/pageBudget";
import { addressKey, cachedGeocode, seedGeocodes } from "../collectors/enrichment/geocodeCache";
import { parseDetail } from "../collectors/enrichment/detailEnrichment";
import { applyDetail } from "../data-layer/ingestion/suumoDetailPolicy";
import { restoreObservedLifecycle } from "../storage/json/observations";
import { validateCapture } from "../collectors/shared/captureStore";
import { packListings, unpackListings } from "../domain/webPayload";
import type { RawListing, EnrichedListing } from "../domain/types";
import { trackingKey } from "../data-layer/lifecycle";
import { assertParsedFamilies } from "../collectors/shared/captureValidation";
const base: RawListing = { name: "Home", address: "埼玉県草加市１", source: "suumo", id: "s1", url: "https://suumo.jp/a", rent: 80000, layout: "2LDK", sizeM2: 50, builtYear: 2010, stationWalkMin: 5 };

describe("efficient refresh", () => {
  it("retries failed collectors, not successful independent ones", () => {
    const stages = ["suumo", "athome", "roomspot", "nifty-soka", "nifty-import", "data-build", "enrich", "web-data"].map((id) => ({ id, label: id, status: id === "athome" ? "failed" as const : "success" as const, attempts: [] }));
    expect([...planRefresh(stages, true)]).toEqual(["athome", "data-build", "enrich", "web-data"]);
  });
  it("keeps finished availability checks on resume, and republishes when they rerun", () => {
    const run = (failed: string) => ["suumo", "athome", "detail-enrich", "availability", "data-build", "enrich", "web-data"]
      .map((id) => ({ id, label: id, status: id === failed ? "failed" as const : "success" as const, attempts: [] }));
    expect([...planRefresh(run("athome"), true)]).toEqual(["athome", "detail-enrich", "data-build", "enrich", "web-data"]);
    expect([...planRefresh(run("availability"), true)]).toEqual(["availability", "web-data"]);
    expect(NETWORK_STAGES.has("availability")).toBe(true);
  });
  it("runs SUUMO details and the availability check together, and every other stage alone", () => {
    const item = (id: string) => ({ stage: { id } });
    const ids = (batches: { stage: { id: string } }[][]) => batches.map((batch) => batch.map(({ stage }) => stage.id));
    expect(ids(sequentialBatches(["nifty-import", "detail-enrich", "availability", "journal-compact", "data-build"].map(item))))
      .toEqual([["nifty-import"], ["detail-enrich", "availability"], ["journal-compact"], ["data-build"]]);
    expect(ids(sequentialBatches(["availability", "web-data"].map(item)))).toEqual([["availability"], ["web-data"]]);
  });
  it("takes a stage's own summary line from its output", () => {
    expect(parseSummary("listed  Home\nStage summary: 12 page loads · 9 homes checked\n")).toBe("12 page loads · 9 homes checked");
    expect(parseSummary("Discovered 3 new")).toBeUndefined();
  });
  it("uses a generous safety ceiling so incremental scans reach prior observations", () => {
    expect(DEFAULT_INCREMENTAL_PAGE_CEILING).toBeGreaterThanOrEqual(100);
  });
  it("validates budgets", () => {
    expect(positiveInteger("0", 10, 0)).toBe(0);
    expect(() => positiveInteger("NaN", 10)).toThrow();
    expect(() => positiveInteger("-1", 10)).toThrow();
  });
  it("reuses exact normalized addresses, not nearby-but-different blocks", () => {
    const cache = seedGeocodes([{ ...base, geocoded: true, lat: 35.8, lon: 139.8 }], {});
    expect(cachedGeocode(cache, "埼玉県 草加市1")?.value?.lat).toBe(35.8);
    expect(cachedGeocode(cache, "埼玉県草加市2")).toBeUndefined();
    expect(addressKey("Ａ　１")).toBe("A1");
    cache.bad = { value: null, checkedAt: "2020-01-01" };
    expect(cachedGeocode(cache, "bad")).toBeUndefined();
  });
  it("gets all detail fields in one parse and preserves unknowns", () => {
    const d = parseDetail('<table><tr><th>駐車場</th><td>敷地内6600円</td></tr><tr><th>契約期間</th><td>定期借家2年</td></tr><tr><th>保証会社</th><td>必加入</td></tr></table><ul class="inline_list"><li>都市ガス</li></ul>');
    expect(d.parking?.monthlyYen).toBe(6600);
    expect(d.tenancy?.leaseMonths).toBe(24);
    expect(d.building?.features).toEqual(["都市ガス"]);
    expect(d.costs?.guarantorRequired).toBe(true);
    expect(applyDetail({ ...base, costs: { cleaningFeeYen: 40000 } }, d).costs?.cleaningFeeYen).toBe(40000);
    expect(() => parseDetail('<h1>Human Verification</h1>')).toThrow();
  });
  it("uses observation time from a secondary portal, never build time", () => {
    const prior = { ...base, status: "sold" as const, soldAt: "2026-09-01T00:00:00Z", lastSeenAt: "2026-08-01T00:00:00Z" };
    const secondary = { ...base, id: "a1", source: "athome", url: "https://www.athome.co.jp/chintai/1/" };
    const rows = [{ ...base, sourceListings: [{ source: "athome", id: "a1", url: secondary.url }] }];
    restoreObservedLifecycle(rows, [prior], [{ source: "athome", scrapedAt: "2026-09-07T00:00:00Z", count: 1, completeSnapshot: false, listings: [secondary], provenance: { observedTrackingKeys: [trackingKey(secondary)], observedAtByKey: { [trackingKey(secondary)]: "2026-09-06T00:00:00Z" } } }]);
    expect((rows[0] as RawListing).lastSeenAt).toBe("2026-09-06T00:00:00Z");
    expect((rows[0] as RawListing).status).toBe("active");
  });
  it("does not reactivate sold listings using older capture evidence", () => {
    const prior = { ...base, status: "sold" as const, soldAt: "2026-09-05T00:00:00Z" };
    const rows: RawListing[] = [{ ...base }];
    restoreObservedLifecycle(rows, [prior], [{ source: "suumo", scrapedAt: "2026-09-01T00:00:00Z", completeSnapshot: false, count: 1, listings: [base], provenance: { observedTrackingKeys: [trackingKey(base)] } }]);
    expect(rows[0].status).toBe("sold");
  });
  it("rejects failed/unrecognized captures instead of empty-market claims", () => {
    const c = { schemaVersion: 1 as const, source: "athome" as const, city: "Soka", url: "https://www.athome.co.jp/list/", page: 1, capturedAt: "2026-09-07", httpStatus: 200, html: "Human verification" };
    expect(() => validateCapture(c)).toThrow();
    expect(() => validateCapture({ ...c, html: '<div class="p-property"/>', httpStatus: 403 })).toThrow();
    expect(() => validateCapture({ ...c, html: '<div class="p-property"/>' })).not.toThrow();
  });
  it("rejects silent family parser failures", () => {
    const capture = { schemaVersion: 1 as const, source: "athome" as const, city: "Soka", url: "https://www.athome.co.jp/list/", page: 1, capturedAt: "2026-09-07", httpStatus: 200, html: '<div class="p-property"><span class="p-property__floor">2LDK</span></div>' };
    expect(() => assertParsedFamilies(capture, [])).toThrow();
    expect(() => assertParsedFamilies({ ...capture, html: '<span class="p-property__floor">1K</span>' }, [])).not.toThrow();
  });
  it("dictionary payload is lossless and smaller for repeated features", () => {
    const listings: EnrichedListing[] = Array.from({ length: 10 }, () => ({ ...base, geocoded: false, attributes: [{ key: "cityGas", category: "kitchen", labelEn: "City gas", labelJa: "都市ガス", state: true, raw: "都市ガス" }] }));
    const packed = packListings(listings);
    expect(unpackListings(packed)).toEqual(listings);
    expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(listings).length);
  });
  it("runs collectors concurrently up to the limit and keeps result order", async () => {
    let active = 0, peak = 0;
    const results = await runLimited([1, 2, 3, 4, 5], 3, async (n) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return n * 2;
    });
    expect(results).toEqual([2, 4, 6, 8, 10]);
    expect(peak).toBe(3);
    expect(await runLimited([], 4, async (n: number) => n)).toEqual([]);
  });
});

describe("persistent Playwright profile under parallel collection", () => {
  const env = { PLAYWRIGHT_HEADLESS: "0", PLAYWRIGHT_USER_DATA_DIR: ".context/athome-profile", PATH: "/bin" };

  it("hands the profile to at most one concurrently running collector", () => {
    // Chromium refuses a second instance on one user-data dir ("profile is already in use").
    const groups = new Set([...PARALLEL_COLLECTOR_STAGES].map(collectorGroup));
    expect(groups.size).toBeGreaterThan(1);
    const holders = [...PARALLEL_COLLECTOR_STAGES].filter((id) => stageEnv(id, env).PLAYWRIGHT_USER_DATA_DIR != null);
    expect(holders).toEqual(["athome"]);
  });
  it("keeps the rest of the environment and never mutates the parent's", () => {
    expect(stageEnv("athome", env)).toEqual(env);
    expect(stageEnv("roomspot", env)).toEqual({ PLAYWRIGHT_HEADLESS: "0", PATH: "/bin" });
    expect(stageEnv("nifty-soka", env)).not.toHaveProperty("PLAYWRIGHT_USER_DATA_DIR");
    expect(env.PLAYWRIGHT_USER_DATA_DIR).toBe(".context/athome-profile");
    expect(stageEnv("suumo", { PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });
  it("lets every collector attach to the shared browser and none launch the profile", () => {
    const shared = { ...env, PLAYWRIGHT_CDP_URL: "http://127.0.0.1:53114" };
    for (const id of PARALLEL_COLLECTOR_STAGES) {
      expect(stageEnv(id, shared)).not.toHaveProperty("PLAYWRIGHT_USER_DATA_DIR");
      expect(stageEnv(id, shared).PLAYWRIGHT_CDP_URL).toBe("http://127.0.0.1:53114");
    }
  });
});
