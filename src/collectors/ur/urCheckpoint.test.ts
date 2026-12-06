import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UR_CHECKPOINT_MAX_AGE_MS, clearUrCheckpoint, readUrCheckpoint, writeUrCheckpoint } from "./urCheckpoint";
import type { UrSweepCheckpoint } from "./urCollector";

const at = "2026-10-09T05:00:00.000Z";
const checkpoint: UrSweepCheckpoint = { schemaVersion: 1, scope: "soka", capturedAt: at, markers: [], cities: [], calls: 1 };

describe("UR sweep checkpoint", () => {
  let root: string, path: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ur-checkpoint-")); path = join(root, "nested", "ur-sweep.json"); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("is read back by a sweep of the same scope while it is recent", async () => {
    await writeUrCheckpoint(checkpoint, path);
    expect(await readUrCheckpoint("soka", Date.parse(at) + 60_000, path)).toEqual(checkpoint);
    expect(await readUrCheckpoint("soka", Date.parse(at) + UR_CHECKPOINT_MAX_AGE_MS, path)).toEqual(checkpoint);
  });

  it("is not used for another scope, once it is old, or when it is unreadable", async () => {
    await writeUrCheckpoint(checkpoint, path);
    expect(await readUrCheckpoint("koshigaya", Date.parse(at), path)).toBeUndefined();
    expect(await readUrCheckpoint("soka", Date.parse(at) + UR_CHECKPOINT_MAX_AGE_MS + 1, path)).toBeUndefined();
    await writeFile(path, "{ not json");
    expect(await readUrCheckpoint("soka", Date.parse(at), path)).toBeUndefined();
    expect(await readUrCheckpoint("soka", Date.parse(at), join(root, "absent.json"))).toBeUndefined();
  });

  it("is gone once cleared, and clearing an absent one is not an error", async () => {
    await writeUrCheckpoint(checkpoint, path);
    await clearUrCheckpoint(path);
    await clearUrCheckpoint(path);
    expect(await readUrCheckpoint("soka", Date.parse(at), path)).toBeUndefined();
  });
});
