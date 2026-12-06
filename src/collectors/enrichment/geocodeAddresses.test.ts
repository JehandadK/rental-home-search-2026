import { describe, expect, it } from "vitest";
import { geocodeAddresses } from "./geocodeAddresses";
import type { GeocodeCache } from "./geocodeCache";

const at = "2026-12-04T10:00:00.000Z";
const point = (address: string) => ({ lat: 35.8, lon: 139.8, matched: address });

function run(addresses: string[], cache: GeocodeCache, failures: Record<string, number>) {
  const asked: string[] = [], sleeps: number[] = [];
  let saves = 0;
  const report = geocodeAddresses(addresses, cache, {
    geocode: async (address) => {
      asked.push(address);
      if ((failures[address] ?? 0) > 0) { failures[address]--; throw new Error("HTTP 503"); }
      return address.includes("nowhere") ? null : point(address);
    },
    sleep: async (ms) => { sleeps.push(ms); }, save: async () => { saves++; }, now: () => at,
  });
  return { report, asked, sleeps, saves: () => saves };
}

describe("geocoding addresses for enrich", () => {
  it("asks once per distinct uncached address and caches each answer, a non-match included", async () => {
    const cache: GeocodeCache = { "埼玉県草加市A": { value: point("A"), checkedAt: at } };
    const { report, asked, saves } = run(["埼玉県草加市A", "埼玉県草加市B", "埼玉県 草加市B", "nowhere"], cache, {});
    expect(await report).toEqual({ queried: 2, recovered: 0, failed: [] });
    expect(asked).toEqual(["埼玉県草加市B", "nowhere"]);
    expect(cache["埼玉県草加市B"].value).toEqual(point("埼玉県草加市B"));
    expect(cache.nowhere).toEqual({ value: null, checkedAt: at });
    expect(saves()).toBe(2);
  });

  it("asks once more, after the first pass, about an address the geocoder failed for", async () => {
    const cache: GeocodeCache = {};
    const { report, asked, sleeps } = run(["A", "B", "C"], cache, { B: 1 });
    expect(await report).toEqual({ queried: 3, recovered: 1, failed: [] });
    expect(asked).toEqual(["A", "B", "C", "B"]);
    expect(sleeps).toContain(5_000);
    expect(Object.keys(cache).sort()).toEqual(["A", "B", "C"]);
  });

  it("reports an address that fails twice and never caches the failure", async () => {
    const cache: GeocodeCache = {};
    const { report, asked } = run(["A", "B"], cache, { B: 2 });
    expect(await report).toEqual({ queried: 2, recovered: 0, failed: ["B"] });
    expect(asked).toEqual(["A", "B", "B"]);
    expect(cache.B).toBeUndefined();
  });

  it("asks nothing when every address is cached", async () => {
    const { report, asked, sleeps } = run(["A"], { A: { value: point("A"), checkedAt: at } }, {});
    expect(await report).toEqual({ queried: 0, recovered: 0, failed: [] });
    expect(asked).toEqual([]);
    expect(sleeps).toEqual([]);
  });
});
