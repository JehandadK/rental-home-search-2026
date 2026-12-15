import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonSourceStore, ShrinkGuardError, atomicWriteJson } from "../src/storage/json/dataStore";
import { JsonListingRepository } from "../src/storage/json/jsonListingRepository";
import { ListingIngestionService } from "../src/data-layer/ingestion/service";
import { portalPageUrl } from "../src/data-layer/ingestion/contracts";
import { RevisionConflictError } from "../src/data-layer/errors";
import { ATHOME_COLLECTOR, runAthomeScrape } from "./scrape-athome";
import type { PortalCollectorDependencies } from "../src/collectors/shared/portalCollector";
import { parseAthomePage } from "../src/collectors/athome/athome";
import { listCaptureBatch } from "../src/collectors/shared/listCaptureBatch";
import { trackingKey } from "../src/data-layer/lifecycle";
import type { PageCapture } from "../src/collectors/shared/captureStore";
import type { RawListing } from "../src/domain/types";

const oldAt = "2026-09-24T00:00:00.000Z", at = "2026-09-25T00:00:00.000Z";
const cities = ATHOME_COLLECTOR.cities;
const idFor = (city: number, page: number) => (city + 1) * 1000 + page;
function room(id: number, { rent = "6.9", layout = "2DK", parking = true } = {}) {
  return `<div class="p-property"><h2 class="p-property__title--building">テストハイツ${id} 2階建</h2>
<dl><dt><i title="所在地"></i></dt><dd><strong>草加市氷川町${id}</strong></dd></dl>
<dl><dt><i title="交通"></i></dt><dd>東武伊勢崎線 「草加」駅 徒歩8分</dd></dl>
<dl><dt><i title="家"></i></dt><dd>賃貸アパート<br>2階建<br>1991年8月 (築35年)</dd></dl>
<div class="p-property__room--detailbox" data-bukken-no="${id}">
 <div class="p-property__information-price"><b class="p-property__information-rent">${rent}</b>万円<span>3,000円</span></div>
 <div class="p-property__room-keymoney"><p>1.5ヶ月</p><span>なし</span></div>
 <div class="p-property__room-floorplan"><div class="p-property__floor">${layout}</div><span>39.79m²</span></div>
 ${parking ? '<div class="p-property__information-facility"><ul><li>駐車場（近隣含む）</li></ul></div>' : ""}
 <a href="/chintai/${id}/?DOWN=1">詳細を見る</a>
</div></div>`;
}
/** AtHome serves 30 properties per page; a shorter page is the city's last, so pad with one-room (out-of-scope) properties. */
const fullPage = (html: string) => html + Array.from({ length: 29 }, (_, index) => room(900_000 + index, { layout: "1K" })).join("");
function capture(city: number, page: number, html = fullPage(room(idFor(city, page))), capturedAt = at): PageCapture {
  return { schemaVersion: 1, source: "athome", city: cities[city].city, page, capturedAt, httpStatus: 200,
    url: portalPageUrl("athome", cities[city].url, page), html };
}
const cityIndex = (label: string) => cities.findIndex((city) => city.city === label);
const rows = (pages = [1, 2]) => cities.flatMap((_, city) => pages.flatMap((page) => parseAthomePage(capture(city, page).html, cities[city].city)));

describe("AtHome collector through staged public ingestion (offline)", () => {
  let root: string, store: JsonSourceStore, repository: JsonListingRepository, client: ListingIngestionService, dependencies: PortalCollectorDependencies;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "athome-collector-"));
    store = new JsonSourceStore(join(root, "sources"), join(root, "backups"));
    repository = new JsonListingRepository(store); client = new ListingIngestionService(repository);
    dependencies = { client, settings: { minAreaM2: null }, sleep: vi.fn(async () => {}), log: vi.fn(), close: vi.fn(async () => {}), page: vi.fn(async (meta) => {
      const captured = capture(cityIndex(meta.city), meta.page);
      await atomicWriteJson(join(root, "captures", `${meta.city}-${meta.page}.json`), captured);
      return captured;
    }) };
  });
  afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });
  const seed = (listings: RawListing[] = rows(), provenance: Record<string, unknown> = { listTemplate: "retained" }) =>
    store.writeSource({ source: "athome", scrapedAt: oldAt, completeSnapshot: false, listings, provenance }, { expectedRevision: null });

  it("bootstraps a missing source with a deep crawl and one commit per city", async () => {
    const write = vi.spyOn(repository, "reconcileSource");
    const result = await runAthomeScrape(["--max-pages", "2"], dependencies);
    expect(dependencies.log).toHaveBeenCalledWith("No AtHome snapshot yet; automatically bootstrapping a deep discovery crawl.");
    expect(dependencies.log).toHaveBeenCalledWith("AtHome deep newest-first bootstrap");
    expect(dependencies.page).toHaveBeenCalledTimes(10); expect(write).toHaveBeenCalledTimes(5);
    expect(dependencies.close).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ added: 10, updated: 0, retired: 0, previousCount: 0, currentCount: 10 });
    const saved = (await store.readSource("athome"))!;
    expect(saved.listings).toEqual(rows());
    expect(saved.completeSnapshot).toBe(false); expect(saved.scrapedAt).toBe(at);
    // Each commit's provenance describes its own city; the bootstrap stays deep after the first commit.
    expect(saved.provenance).toMatchObject({ mode: "deep newest-first", pagesFetched: 2, newListings: 2, capturedBy: "scripts/scrape-athome.ts",
      cities: ["noda-city"], newListingIds: rows().filter((row) => row.city === "Noda").map((row) => row.id) });
    expect(dependencies.log).toHaveBeenCalledWith("\nWrote 10 AtHome listings (was 0)");
    expect(dependencies.log).toHaveBeenCalledWith("Next: npm run data:build && npm run enrich && npm run find:new");
  });

  it("does not count or log an empty non-family page as known, and honors the page budget", async () => {
    await seed(rows([2, 3]));
    dependencies.page = vi.fn(async (meta) => meta.page === 1
      ? capture(cityIndex(meta.city), 1, fullPage(room(idFor(cityIndex(meta.city), 1), { layout: "1LDK" }))) : capture(cityIndex(meta.city), meta.page));
    await runAthomeScrape(["--max-pages", "5"], dependencies);
    expect(dependencies.page).toHaveBeenCalledTimes(15);
    expect(dependencies.log).not.toHaveBeenCalledWith(expect.stringContaining("page 1:"));
    expect(dependencies.sleep).toHaveBeenCalledTimes(5);
    expect((await store.readSource("athome"))!.provenance).toMatchObject({ pagesFetched: 3 });

    await rm(join(root, "sources"), { recursive: true }); await seed([]);
    vi.mocked(dependencies.page).mockClear(); vi.mocked(dependencies.sleep).mockClear();
    await runAthomeScrape(["--deep", "--max-pages", "3"], dependencies);
    expect(dependencies.page).toHaveBeenCalledTimes(15); expect(dependencies.sleep).toHaveBeenCalledTimes(10);
    expect((await store.readSource("athome"))!.provenance).toMatchObject({ mode: "deep newest-first" });
  });

  it("rejects --full before any page or session and still cleans up the browser", async () => {
    const begin = vi.spyOn(client, "beginPortalDiscovery");
    await expect(runAthomeScrape(["--full"], dependencies)).rejects.toThrow("verified per-city exhaustion");
    expect(begin).not.toHaveBeenCalled(); expect(dependencies.page).not.toHaveBeenCalled();
    expect(dependencies.close).toHaveBeenCalledTimes(1); expect(await store.listSources()).toEqual([]);
  });

  it("maps a crawl with no family rooms to the legacy message and leaves storage untouched", async () => {
    dependencies.page = vi.fn(async (meta) => capture(cityIndex(meta.city), meta.page, room(idFor(cityIndex(meta.city), meta.page), { layout: "1K" })));
    await expect(runAthomeScrape(["--max-pages", "1"], dependencies)).rejects.toThrow("AtHome crawl returned no usable rooms; existing source left untouched.");
    expect(await store.listSources()).toEqual([]);
  });

  it("does not retry a revision conflict when source state changes during the crawl", async () => {
    await seed(); const originalPage = dependencies.page;
    dependencies.page = async (meta) => {
      if (meta.city === "Soka") {
        const previous = (await store.readSource("athome"))!;
        await store.writeSource({ ...previous, listings: previous.listings.map((listing) => ({ ...listing, rent: 99000 })) }, { expectedRevision: previous.revision! });
      }
      return originalPage(meta);
    };
    const write = vi.spyOn(repository, "reconcileSource"), read = vi.spyOn(repository, "readSource");
    await expect(runAthomeScrape(["--max-pages", "1"], dependencies)).rejects.toBeInstanceOf(RevisionConflictError);
    expect(write).toHaveBeenCalledTimes(1); expect(read).toHaveBeenCalledTimes(1);
    expect((await store.readSource("athome"))!.listings.every((listing) => listing.rent === 99000)).toBe(true);
    expect((await store.readSource("athome"))!.provenance).not.toHaveProperty("ingestionJournal");
  });

  it("retains --force as an explicit shrink-guard override with complete superseded-row archives", async () => {
    const initial = rows([1]);
    const aliases = Array.from({ length: 12 }, (_, index) => ({ ...initial[0], id: `athome-9${index}`, url: `https://www.athome.co.jp/chintai/9${index}/` }));
    await seed([...aliases, ...initial.slice(1)]);
    const bytes = await readFile(store.sourcePath("athome"), "utf8");
    await expect(runAthomeScrape(["--max-pages", "1"], dependencies)).rejects.toBeInstanceOf(ShrinkGuardError);
    expect(await readFile(store.sourcePath("athome"), "utf8")).toBe(bytes);
    expect(await runAthomeScrape(["--max-pages", "1", "--force"], dependencies)).toMatchObject({ retired: 12, currentCount: 5, replayed: false });
    const saved = (await store.readSource("athome"))!;
    expect(saved.archivedListings!.map((entry) => entry.listing)).toEqual(aliases);
    expect(saved.archivedListings!.every((entry) => entry.reason.includes("not evidence of delisting"))).toBe(true);
  });

  it("keeps newer prices over a stale replay and retains historical parking when a template omits it", async () => {
    const [prior] = parseAthomePage(capture(0, 1).html, "Soka");
    await seed([{ ...prior, rent: 80_000, parking: { ...prior.parking!, monthlyYen: 5000 } }], { observedAtByKey: {} });
    const stale = capture(0, 1, room(idFor(0, 1), { rent: "5.0" }), "2026-09-23T00:00:00.000Z");
    const session = await client.beginPortalDiscovery({ source: "athome", deep: true, maxPages: 1, cities: [{ label: "Soka", url: cities[0].url }] });
    session.stagePage(await listCaptureBatch(stale));
    expect(await session.commit()).toMatchObject({ added: 0, updated: 0, ignored: 1 });
    expect((await store.readSource("athome"))!.listings[0].rent).toBe(80_000);

    const later = await client.beginPortalDiscovery({ source: "athome", deep: true, maxPages: 1, cities: [{ label: "Soka", url: cities[0].url }] });
    later.stagePage(await listCaptureBatch(capture(0, 1, room(idFor(0, 1), { rent: "7.0", parking: false }))));
    expect(await later.commit()).toMatchObject({ updated: 1 });
    const [saved] = (await store.readSource("athome"))!.listings;
    expect(saved.rent).toBe(73_000);
    expect(saved.parking).toEqual({ ...prior.parking, monthlyYen: 5000 });
    expect(saved.costs?.parking).toEqual(saved.parking);
  });

  it("updates the same ad in place when only its list URL query changes", async () => {
    const [first, second] = rows([1]);
    const listed = { ...first, url: `${first.url!.split("?")[0]}?DOWN=1&BKLISTID=001&HEYA_NAYOSE_BUKKEN_NO=5` };
    await seed([listed, second]);
    const session = await client.beginPortalDiscovery({ source: "athome", deep: true, maxPages: 1, cities: [{ label: "Soka", url: cities[0].url }] });
    session.stagePage(await listCaptureBatch(capture(0, 1, room(idFor(0, 1), { rent: "7.5" }))));
    expect(await session.commit()).toMatchObject({ updated: 1, retired: 0, currentCount: 2 });
    const saved = (await store.readSource("athome"))!;
    expect(saved.listings.map((listing) => [listing.id, listing.url, listing.rent])).toEqual([[first.id, listed.url, 78_000], [second.id, second.url, second.rent]]);
    expect(saved.archivedListings ?? []).toEqual([]);
  });

  it("does not let an older capture supersede a newer row sharing only a market alias, and never moves evidence backwards", async () => {
    const [prior] = parseAthomePage(capture(0, 1).html, "Soka");
    const sibling = { ...prior, id: "athome-7777", url: "https://www.athome.co.jp/chintai/7777/", name: "別名ハイツ" };
    // The ad's own row is older than the replay; its market-alias sibling is newer.
    await seed([prior, sibling], { observedAtByKey: { [trackingKey(prior)]: "2026-09-23T00:00:00.000Z", [trackingKey(sibling)]: at } });
    const stale = await client.beginPortalDiscovery({ source: "athome", deep: true, maxPages: 1, cities: [{ label: "Soka", url: cities[0].url }] });
    stale.stagePage(await listCaptureBatch(capture(0, 1, room(idFor(0, 1)), oldAt)));
    expect(await stale.commit()).toMatchObject({ added: 0, updated: 0, retired: 0, ignored: 1 });
    expect((await store.readSource("athome"))!.listings).toEqual([prior, sibling]);

    await rm(join(root, "sources"), { recursive: true }); await seed([], {});
    const mixed = await client.beginPortalDiscovery({ source: "athome", deep: true, maxPages: 2, cities: [{ label: "Soka", url: cities[0].url }] });
    mixed.stagePage(await listCaptureBatch(capture(0, 1, room(idFor(0, 1)), at)));
    mixed.stagePage(await listCaptureBatch(capture(0, 2, room(idFor(0, 1)), oldAt))); // older cached copy staged later
    await mixed.commit();
    expect((await store.readSource("athome"))!.provenance!.observedAtByKey).toEqual({ [trackingKey(prior)]: at });
  });
});
