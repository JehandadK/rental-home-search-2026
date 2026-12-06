/**
 * Where an unfinished UR sweep is kept between runs (`.context/ur-sweep.json`,
 * beside the portal gate's record; never committed).
 *
 * `scrape:ur` writes it as the sweep goes and removes it once every file the
 * sweep feeds has been written, so a sweep that failed at city 40 of 70, or
 * whose writes failed after the sweep, is not asked of UR again from the start.
 * It is only reused by a sweep of the same cities and box, and only while it is
 * recent: its rooms carry the first run's capture time, and an old list of
 * vacancies must not be recorded as a current one.
 */
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { REPO_ROOT } from "../../node/dataPaths";
import { writeJsonAtomically } from "../../node/jsonFile";
import type { UrSweepCheckpoint } from "./urCollector";

export const UR_CHECKPOINT_PATH = join(REPO_ROOT, ".context", "ur-sweep.json");
export const UR_CHECKPOINT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** The saved sweep, when it is of this scope and no older than the limit; an unreadable file is no checkpoint. */
export async function readUrCheckpoint(scope: string, now = Date.now(), path = UR_CHECKPOINT_PATH): Promise<UrSweepCheckpoint | undefined> {
  let saved: UrSweepCheckpoint;
  try { saved = JSON.parse(await readFile(path, "utf8")) as UrSweepCheckpoint; } catch { return undefined; }
  const age = now - Date.parse(saved?.capturedAt);
  const usable = saved?.schemaVersion === 1 && saved.scope === scope && Array.isArray(saved.cities) && Array.isArray(saved.markers)
    && age >= 0 && age <= UR_CHECKPOINT_MAX_AGE_MS;
  return usable ? saved : undefined;
}

export async function writeUrCheckpoint(checkpoint: UrSweepCheckpoint, path = UR_CHECKPOINT_PATH): Promise<void> {
  await writeJsonAtomically(path, checkpoint, { compact: true });
}

export async function clearUrCheckpoint(path = UR_CHECKPOINT_PATH): Promise<void> {
  await unlink(path).catch(() => undefined);
}
