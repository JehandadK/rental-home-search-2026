import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RawListing } from "../../domain/types";
import { JsonSourceStore, RevisionConflictError, ShrinkGuardError } from "./dataStore";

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
