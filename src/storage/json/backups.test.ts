import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKUPS_PER_FILE, backupOncePerRun, backupRunId, parseBackupName, readBackupText } from "./backups";
import { backupEvidenceSnapshots } from "./backupEvidence";
import { JsonSourceStore } from "./dataStore";

const LEGACY = "athome-2026-09-28T23-22-05-367Z-17826-0b0e4c0e-5a53-4a1e-9d2b-3f3b8c1d2e4f.json";

describe("backups", () => {
  let root: string, dir: string, file: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "backups-"));
    dir = join(root, "backups");
    file = join(root, "athome.json");
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("takes one gzipped copy per file per run: the state before the run", async () => {
    await writeFile(file, '{"v":1}\n');
    const first = await backupOncePerRun(file, dir, "run-a");
    expect(first).toMatch(/athome-\d{4}-.*-run_run-a\.json\.gz$/);
    await writeFile(file, '{"v":2}\n');
    expect(await backupOncePerRun(file, dir, "run-a")).toBeNull();
    expect(await readdir(dir)).toHaveLength(1);
    expect(await readBackupText(first!)).toBe('{"v":1}\n');

    // The next run copies the state the first run left.
    const second = await backupOncePerRun(file, dir, "run-b");
    expect(await readBackupText(second!)).toBe('{"v":2}\n');
    expect(await readdir(dir)).toHaveLength(2);
  });

  it("recognises a copy another process of the same run took", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "athome-2026-12-04T10-00-00-000Z-run_shared.json.gz"), "");
    await writeFile(file, "{}");
    expect(await backupOncePerRun(file, dir, "shared")).toBeNull();
    // Another file's copy of that run does not stand in for this one.
    const other = join(root, "nifty.json");
    await writeFile(other, "{}");
    expect(await backupOncePerRun(other, dir, "shared")).toMatch(/nifty-.*-run_shared\.json\.gz$/);
  });

  it("has nothing to copy before the file exists", async () => {
    expect(await backupOncePerRun(file, dir, "run-a")).toBeNull();
  });

  it("keeps the newest ten copies of a file, older per-commit copies included, and leaves other files alone", async () => {
    await mkdir(dir, { recursive: true });
    const stamp = (n: number) => `2026-11-${String(n + 1).padStart(2, "0")}T00-00-00-000Z`;
    for (let n = 0; n < BACKUPS_PER_FILE + 2; n++) await writeFile(join(dir, `athome-${stamp(n)}-123-uuid.json`), "{}");
    await writeFile(join(dir, `athome-details-${stamp(0)}-123-uuid.json`), "{}");
    await writeFile(join(dir, "notes.txt"), "");
    await writeFile(file, "{}");
    await backupOncePerRun(file, dir, "run-a");
    const kept = (await readdir(dir)).filter((name) => parseBackupName(name)?.file === "athome").sort();
    expect(kept).toHaveLength(BACKUPS_PER_FILE);
    expect(kept[0]).toContain(stamp(3));
    expect(kept.at(-1)).toMatch(/-run_run-a\.json\.gz$/);
    expect(await readdir(dir)).toEqual(expect.arrayContaining([`athome-details-${stamp(0)}-123-uuid.json`, "notes.txt"]));
  });

  it("names a refresh's stages as one run, and a lone process as its own", () => {
    expect(backupRunId({ REFRESH_RUN_ID: "2026-12-04T10-10-00-000Z-abcd1234" })).toBe("2026-12-04T10-10-00-000Z-abcd1234");
    expect(backupRunId({ REFRESH_RUN_ID: "../odd run" })).toBe("---odd-run");
    expect(backupRunId({})).toMatch(/^manual-.*-\d+$/);
    expect(backupRunId({})).toBe(backupRunId({}));
  });

  it("reads the file and time from both kinds of name", () => {
    expect(parseBackupName(LEGACY)).toEqual({ file: "athome", at: "2026-09-28T23:22:05.367Z" });
    expect(parseBackupName("listings_raw-2026-12-04T10-00-00-000Z-run_x.json.gz")).toEqual({ file: "listings_raw", at: "2026-12-04T10:00:00.000Z" });
    expect(parseBackupName("athome.json")).toBeUndefined();
    expect(parseBackupName("athome-2026-12-04T10-00-00-000Z-run_x.json.gz.123.tmp")).toBeUndefined();
  });

  it("a source store backs a file up once however many commits a run makes", async () => {
    const store = new JsonSourceStore(join(root, "sources"), dir);
    const row = (id: string) => ({ id, source: "athome", url: `https://example.test/${id}`, city: "Soka", name: id, address: "x", rent: 1, layout: "2LDK", sizeM2: 60, builtYear: 2000 });
    const write = async (ids: string[], expectedRevision: string | null) =>
      store.writeSource({ source: "athome", scrapedAt: "2026-12-04T10:00:00.000Z", listings: ids.map(row) as never }, { expectedRevision });
    const first = await write(["a"], null);
    expect(first.backup).toBeNull();
    const second = await write(["a", "b"], first.revision);
    expect(second.backup).toMatch(/\.json\.gz$/);
    const third = await write(["a", "b", "c"], second.revision);
    expect(third.backup).toBeNull();
    expect(await readdir(dir)).toHaveLength(1);
    expect(JSON.parse(await readBackupText(second.backup!)).listings).toHaveLength(1);
  });

  it("replays per-commit and per-run backups alike as property evidence, oldest first", async () => {
    const source = { source: "athome", scrapedAt: "2026-09-28T23:00:00.000Z", count: 0, listings: [] };
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, LEGACY), JSON.stringify(source));
    await writeFile(file, JSON.stringify(source));
    await backupOncePerRun(file, dir, "run-a");
    await writeFile(join(dir, "availability-2026-10-01T00-00-00-000Z-1-u.json"), JSON.stringify({ schemaVersion: 1, records: {} }));
    await writeFile(join(dir, "stray.json"), "{}");
    const snapshots = await backupEvidenceSnapshots(dir);
    expect(snapshots.map((snapshot) => snapshot.label.replace(/Z-.*/, "Z"))).toEqual([
      "backup:athome-2026-09-28T23-22-05-367Z", expect.stringMatching(/^backup:athome-/), "backup:availability-2026-10-01T00-00-00-000Z"]);
    expect(snapshots[0].at).toBe("2026-09-28T23:22:05.367Z");
    expect((await snapshots[0].load()).sources).toHaveLength(1);
    expect((await snapshots[1].load()).sources).toHaveLength(1);
    expect((await snapshots[2].load()).availability).toEqual([]);
    expect(await backupEvidenceSnapshots(join(root, "absent"))).toEqual([]);
  });
});
