import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newPropertyDocument, propertyIdFor } from "../../domain/propertyDocument";
import { JsonPropertyDocumentStore, readPropertyDocuments } from "./propertyDocumentStore";

describe("JSON property document store", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "properties-")); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("writes one file per document, rewrites only changed ones, and never deletes", async () => {
    const store = new JsonPropertyDocumentStore(dir);
    const a = propertyIdFor("ad:suumo|a");
    const b = propertyIdFor("ad:suumo|b");
    await store.transact(({ documents }) => {
      documents.set(a, newPropertyDocument(a, "2026-10-01T00:00:00.000Z"));
      documents.set(b, newPropertyDocument(b, "2026-10-01T00:00:00.000Z"));
    });
    const before = (await stat(join(dir, `${b}.json`))).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.transact(({ documents }) => {
      documents.get(a)!.aliases.push("ad:suumo|a");
      documents.delete(b);
    });
    expect((await stat(join(dir, `${b}.json`))).mtimeMs).toBe(before);
    const reread = await readPropertyDocuments(dir);
    expect([...reread.keys()].sort()).toEqual([a, b].sort());
    expect(reread.get(a)!.aliases).toEqual(["ad:suumo|a"]);
    expect(JSON.parse(await readFile(join(dir, `${a}.json`), "utf8")).propertyId).toBe(a);
  });

  it("writes a document packed and reads back exactly what was stored", async () => {
    const store = new JsonPropertyDocumentStore(dir);
    const id = propertyIdFor("ad:athome|1");
    const doc = newPropertyDocument(id, "2026-10-01T00:00:00.000Z");
    const at = "2026-10-04T06:34:49.603Z";
    doc.ads["athome|1"] = { source: "athome", ids: ["athome-1"], urls: ["https://www.athome.co.jp/chintai/1/"], sightings: [at], firstRecordedAt: at };
    for (const path of ["rent", "sizeM2"]) {
      doc.facts[path] = {
        chosen: 63000,
        chosenFrom: { source: "athome", rule: "latest-evidence", observedAt: at },
        values: [{ value: 63000, source: "athome", adKeys: ["athome|1"], firstObservedAt: at, lastObservedAt: at, firstRecordedAt: at, reportedAt: { "athome|1": at } }],
      };
    }
    const expected = JSON.stringify(doc);
    await store.transact(({ documents }) => { documents.set(id, doc); });

    const text = await readFile(join(dir, `${id}.json`), "utf8");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.trimEnd()).not.toContain("\n");
    expect(text.split("firstObservedAt").length - 1).toBe(1);
    expect(text.length).toBeLessThan(expected.length);
    expect(JSON.stringify((await readPropertyDocuments(dir)).get(id))).toBe(expected);
  });

  it("reads a file in the earlier plain layout, and the next transaction packs it unchanged", async () => {
    const plain = propertyIdFor("ad:suumo|plain");
    const untouched = propertyIdFor("ad:suumo|untouched");
    const doc = { ...newPropertyDocument(plain, "2026-10-01T00:00:00.000Z"), aliases: ["ad:suumo|plain"], laterField: { kept: true } };
    await writeFile(join(dir, `${plain}.json`), `${JSON.stringify(doc, null, 2)}\n`);
    const store = new JsonPropertyDocumentStore(dir);
    await store.transact(({ documents }) => {
      expect(documents.get(plain)).toEqual(doc);
      documents.set(untouched, newPropertyDocument(untouched, "2026-10-01T00:00:00.000Z"));
    });

    expect(JSON.parse(await readFile(join(dir, `${plain}.json`), "utf8")).packed).toBe(1);
    expect(JSON.stringify((await readPropertyDocuments(dir)).get(plain))).toBe(JSON.stringify(doc));

    const before = (await stat(join(dir, `${untouched}.json`))).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.transact(({ documents }) => { documents.get(plain)!.aliases.push("id:suumo-x"); });
    expect((await stat(join(dir, `${untouched}.json`))).mtimeMs).toBe(before);
    expect((await readPropertyDocuments(dir)).get(plain)!.aliases).toEqual(["ad:suumo|plain", "id:suumo-x"]);
  });

  it("refuses a document whose id does not match its file", async () => {
    const id = propertyIdFor("x");
    await writeFile(join(dir, `${id}.json`), JSON.stringify({ ...newPropertyDocument(propertyIdFor("y"), "2026-10-01T00:00:00.000Z") }));
    await expect(readPropertyDocuments(dir)).rejects.toThrow("Unsupported property document");
  });

  it("reads more files than it opens at once, in file-name order, and names the first bad file in that order", async () => {
    // Written plainly, not through a transaction: 200 synced atomic writes are slow on a busy machine.
    const ids = Array.from({ length: 200 }, (_, i) => propertyIdFor(`ad:suumo|${i}`));
    await Promise.all(ids.map((id) => writeFile(join(dir, `${id}.json`), JSON.stringify(newPropertyDocument(id, "2026-10-01T00:00:00.000Z")))));
    const sorted = [...ids].sort();
    expect([...(await readPropertyDocuments(dir)).keys()]).toEqual(sorted);

    // Two bad files: the read fails on the one a one-by-one read would reach first.
    const [first, last] = [sorted[5], sorted[190]];
    for (const id of [last, first]) await writeFile(join(dir, `${id}.json`), JSON.stringify(newPropertyDocument(propertyIdFor("other"), "2026-10-01T00:00:00.000Z")));
    await expect(readPropertyDocuments(dir)).rejects.toThrow(`${first}.json`);
  });

  it("refuses a packed file whose document belongs to another file", async () => {
    const store = new JsonPropertyDocumentStore(dir);
    const id = propertyIdFor("x");
    await store.transact(({ documents }) => { documents.set(id, newPropertyDocument(id, "2026-10-01T00:00:00.000Z")); });
    const text = await readFile(join(dir, `${id}.json`), "utf8");
    await writeFile(join(dir, `${propertyIdFor("y")}.json`), text);
    await expect(readPropertyDocuments(dir)).rejects.toThrow("Unsupported property document");
    await rm(join(dir, `${propertyIdFor("y")}.json`));
    await writeFile(join(dir, `${id}.json`), text.replace(id, propertyIdFor("y")));
    await expect(readPropertyDocuments(dir)).rejects.toThrow("Unsupported property document");
  });
});
