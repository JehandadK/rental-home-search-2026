import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RawListing } from "../../domain/types";
import { JsonSourceStore, mergeSourceSnapshots, RevisionConflictError, ShrinkGuardError, type SourceFile } from "./dataStore";

const roots: string[] = [];

async function makeStore(): Promise<JsonSourceStore> {
  const root = await mkdtemp(join(tmpdir(), "rental-source-store-"));
  roots.push(root);
  const sources = join(root, "sources");
  const backups = join(root, "backups");
  await mkdir(sources, { recursive: true });
  await mkdir(backups, { recursive: true });
  return new JsonSourceStore(sources, backups);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const listing = (id: string): RawListing => ({
  id,
  name: `Unit ${id}`,
  address: "埼玉県草加市",
  rent: 80_000,
  layout: "2LDK",
  sizeM2: 50,
  builtYear: 2000,
  stationWalkMin: null,
  url: `https://example.test/${id}`,
  source: "fixture",
});

const source = (listings: RawListing[], scrapedAt: string) => ({
  source: "fixture",
  scrapedAt,
  completeSnapshot: false,
  listings,
});

describe("JSON source-store revision safety", () => {
  it("accepts a create against the absent revision and returns a committed revision", async () => {
    const store = await makeStore();
    const result = await store.writeSource(source([listing("1")], "2026-09-25T00:00:00.000Z"), {
      expectedRevision: null,
    });

    expect(result.previousCount).toBe(0);
    expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
    await expect(store.readSource("fixture")).resolves.toMatchObject({
      revision: result.revision,
      count: 1,
      listings: [{ id: "1" }],
    });
  });

  it("stamps the commit time separately from the capture time, and identical rewrites stay no-ops", async () => {
    const store = await makeStore();
    const capturedAt = "2020-01-01T00:00:00.000Z";
    const first = await store.writeSource(source([listing("1")], capturedAt), { expectedRevision: null });
    const saved = (await store.readSource("fixture"))!;
    expect(saved.scrapedAt).toBe(capturedAt);
    expect(Date.parse(saved.committedAt!)).toBeGreaterThan(Date.parse(capturedAt));
    const bytes = await readFile(store.sourcePath("fixture"), "utf8");
    const again = await store.writeSource(source([listing("1")], capturedAt), { expectedRevision: first.revision });
    expect(again).toMatchObject({ backup: null, revision: first.revision });
    expect(await readFile(store.sourcePath("fixture"), "utf8")).toBe(bytes);
  });

  it("allows only one concurrent writer with the same expected revision", async () => {
    const store = await makeStore();
    const initial = await store.writeSource(source([listing("1")], "initial"), { expectedRevision: null });
    const expectedRevision = initial.revision;

    const outcomes = await Promise.allSettled([
      store.writeSource(source([listing("2")], "writer-a"), { expectedRevision }),
      store.writeSource(source([listing("3")], "writer-b"), { expectedRevision }),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : undefined).toBeInstanceOf(RevisionConflictError);
    const committed = await store.readSource("fixture");
    expect(committed?.listings).toHaveLength(1);
    expect(["2", "3"]).toContain(committed?.listings[0].id);
  });

  it("hashes legacy source files on read and upgrades them on the next write", async () => {
    const store = await makeStore();
    const path = store.sourcePath("fixture");
    const legacy = { ...source([listing("1")], "legacy"), count: 1 };
    await writeFile(path, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");
    const previous = await store.readSource("fixture");
    expect(previous?.revision).toMatch(/^[a-f0-9]{64}$/);

    const result = await store.writeSource(source([listing("1"), listing("2")], "upgraded"), {
      expectedRevision: previous!.revision!,
    });
    expect(result.revision).not.toBe(previous?.revision);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ revision: result.revision });
  });

  it("preserves unknown legacy fields when an older writer updates a source", async () => {
    const store = await makeStore();
    const path = store.sourcePath("fixture");
    const legacy = { ...source([listing("1")], "legacy"), count: 1, sourceSpecificExtension: { retained: true } };
    await writeFile(path, `${JSON.stringify(legacy, null, 2)}\n`, "utf8");
    const previous = await store.readSource("fixture");

    await store.writeSource(source([listing("1"), listing("2")], "updated"), {
      expectedRevision: previous!.revision!,
    });
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ sourceSpecificExtension: { retained: true } });
  });

  it("keeps the source unchanged when the shrink guard rejects a write", async () => {
    const store = await makeStore();
    const initial = await store.writeSource(
      source(Array.from({ length: 4 }, (_, i) => listing(String(i))), "initial"),
      { expectedRevision: null },
    );

    await expect(
      store.writeSource(source([listing("new")], "shrunk"), { expectedRevision: initial.revision }),
    ).rejects.toBeInstanceOf(ShrinkGuardError);
    await expect(store.readSource("fixture")).resolves.toMatchObject({
      revision: initial.revision,
      count: 4,
    });
  });

  it("writes a source file on one line and reads it back unchanged", async () => {
    const store = await makeStore();
    const written = await store.writeSource(source([listing("a"), listing("b")], "2026-12-04T10:00:00.000Z"), { expectedRevision: null });
    const text = await readFile(store.sourcePath("fixture"), "utf8");
    expect(text.trimEnd().split("\n")).toHaveLength(1);
    expect(text).not.toMatch(/\n {2}/);
    const read = (await store.readSource("fixture"))!;
    expect(read.listings.map((row) => row.id)).toEqual(["a", "b"]);
    expect(read.revision).toBe(written.revision);
  });

  it("still reads an indented source file written before, and rewrites it on one line at its next change", async () => {
    const store = await makeStore();
    const first = await store.writeSource(source([listing("a")], "2026-12-04T10:00:00.000Z"), { expectedRevision: null });
    const path = store.sourcePath("fixture");
    await writeFile(path, `${JSON.stringify(JSON.parse(await readFile(path, "utf8")), null, 2)}\n`);
    expect((await store.readSource("fixture"))!.revision).toBe(first.revision);
    // An identical write is a no-op: the file is not rewritten merely to change its formatting.
    await store.writeSource(source([listing("a")], "2026-12-04T10:00:00.000Z"), { expectedRevision: first.revision });
    expect(await readFile(path, "utf8")).toContain("\n  ");
    await store.writeSource(source([listing("a"), listing("b")], "2026-12-04T11:00:00.000Z"), { expectedRevision: first.revision });
    expect((await readFile(path, "utf8")).trimEnd().split("\n")).toHaveLength(1);
  });
});

/**
 * `buildRaw` deduplicates three times: the captured ads, the previous build,
 * and (for incremental sources) the overlay of the two. The last two run over
 * rows an earlier pass already produced, which looks redundant but is not: a
 * pass can join merged rows that an earlier one kept apart. These pin that.
 */
describe("buildRaw's deduplication passes", () => {
  const BUILT_AT = "2026-12-06T00:00:00.000Z";
  const unit = (overrides: Partial<RawListing>): RawListing => ({
    name: "エステートピア峠",
    address: "埼玉県草加市松江1丁目2-3",
    rent: 70_000,
    layout: "2DK",
    sizeM2: 43.31,
    builtYear: 1990,
    stationWalkMin: 10,
    url: null,
    source: "athome",
    ...overrides,
  });
  const snapshot = (name: string, listings: RawListing[], completeSnapshot: boolean): SourceFile => ({
    source: name, scrapedAt: "2026-12-05T00:00:00.000Z", count: listings.length, completeSnapshot, listings,
  });
  const ref = (source: string, id: string, url: string) => ({ source, id, url });

  it("collapses two rows of the previous build that one SUUMO room joins, so the room is sold once, not twice", () => {
    // Two rows an earlier build kept apart; their SUUMO copies carry one room code.
    // The rents differ, so only the previous-build pass can see they are one room.
    const athome = unit({
      id: "athome-1", url: "https://www.athome.co.jp/chintai/1/", status: "active", firstSeenAt: "2026-11-01T00:00:00.000Z",
      sourceListings: [ref("athome", "athome-1", "https://www.athome.co.jp/chintai/1/"), ref("suumo", "suumo-a", "https://suumo.jp/chintai/jnc_000111/?bc=1")],
    });
    const nifty = unit({
      id: "nifty-1", name: "エステートピア峠 南館", source: "nifty", rent: 90_000, url: "https://myhome.nifty.com/1/", status: "active",
      firstSeenAt: "2026-11-02T00:00:00.000Z",
      sourceListings: [ref("nifty", "nifty-1", "https://myhome.nifty.com/1/"), ref("suumo", "suumo-b", "https://suumo.jp/chintai/jnc_000111/?bc=2")],
    });
    const other = unit({ id: "athome-2", name: "別の建物", address: "埼玉県越谷市大沢3丁目", url: "https://www.athome.co.jp/chintai/2/" });

    const { listings, manifest } = mergeSourceSnapshots([snapshot("athome", [other], true)], [athome, nifty], () => BUILT_AT);

    const sold = listings.filter((row) => row.status === "sold");
    expect(sold).toHaveLength(1);
    expect(sold[0].sourceListings?.map((reference) => reference.id).sort()).toEqual(["athome-1", "nifty-1", "suumo-a", "suumo-b"]);
    expect(listings).toHaveLength(2);
    expect(manifest.total).toBe(2);
  });

  it("folds a carried-forward row into the fresh ad for the same room when a source is incremental", () => {
    // The previous build's nifty row names the room number; the fresh athome ad does not.
    // Their tracking keys differ, so only the overlay pass makes them one row.
    const previous = unit({
      id: "nifty-9", name: "エステートピア峠 103", source: "nifty", url: "https://myhome.nifty.com/9/",
      status: "active", firstSeenAt: "2026-11-01T00:00:00.000Z", lastSeenAt: "2026-11-30T00:00:00.000Z",
    });
    const fresh = unit({ id: "athome-9", url: "https://www.athome.co.jp/chintai/9/" });

    const { listings } = mergeSourceSnapshots([snapshot("athome", [fresh], false)], [previous], () => BUILT_AT);

    expect(listings).toHaveLength(1);
    expect(listings[0]).toMatchObject({ id: "athome-9", status: "active", firstSeenAt: "2026-11-01T00:00:00.000Z" });
    expect(listings[0].sourceListings?.map((reference) => reference.id).sort()).toEqual(["athome-9", "nifty-9"]);
  });
});
