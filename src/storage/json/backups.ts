/**
 * Backups of the data files, taken before a file is replaced.
 *
 * One copy per file per run, gzipped: the file as it stood before the run first
 * replaced it. A run is one `npm run refresh` (its stages share `REFRESH_RUN_ID`,
 * a resumed run included) or, outside a refresh, one process. Collectors commit
 * per city and Nifty per page, so a copy per commit kept ten copies of one run's
 * intermediate states and nothing from the run before; a copy per run keeps the
 * last ten runs.
 *
 *   <file>-<UTC time, : and . as ->-run_<run id>.json.gz     written now
 *   <file>-<UTC time, : and . as ->-<pid>-<uuid>.json        written before (one per commit)
 *
 * Both are read by `readBackup`, and both count toward the ten kept per file,
 * so the older uncompressed copies age out as runs go by.
 */
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip, gunzip } from "node:zlib";
import { promisify } from "node:util";

/** Keep this many copies of each file: one per run, so this many runs. */
export const BACKUPS_PER_FILE = 10;

/** The environment variable a refresh sets for its stages, so they share one backup per file. */
export const BACKUP_RUN_ENV = "REFRESH_RUN_ID";

/** `athome-2026-09-28T23-22-05-367Z-…` → file `athome`, taken 2026-09-28T23:22:05.367Z. */
const BACKUP_NAME = /^(.+?)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-.*\.json(\.gz)?$/;

export interface BackupName { file: string; at: string }

/** The data file and time a backup's name states, or undefined for any other file. */
export function parseBackupName(name: string): BackupName | undefined {
  const match = BACKUP_NAME.exec(name);
  if (!match) return undefined;
  const [, file, day, h, m, s, ms] = match;
  return { file, at: `${day}T${h}:${m}:${s}.${ms}Z` };
}

const processRun = `manual-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;

/** This process's run: the refresh it is a stage of, else the process itself. */
export function backupRunId(env: NodeJS.ProcessEnv = process.env): string {
  return (env[BACKUP_RUN_ENV] || processRun).replace(/[^A-Za-z0-9_-]/g, "-");
}

/** Files this process has already established a backup for, as `dir|file|run`. */
const taken = new Set<string>();

/**
 * Copy `path` into `backupDir`, gzipped, unless this run already holds a copy of
 * it; then drop the oldest copies beyond the limit. Returns the new copy's path,
 * or null when nothing was written (no file yet, or this run has its copy).
 */
export async function backupOncePerRun(path: string, backupDir: string, runId = backupRunId()): Promise<string | null> {
  if (!existsSync(path)) return null;
  const file = basename(path, ".json");
  const key = `${backupDir}|${file}|${runId}`;
  if (taken.has(key)) return null;
  await mkdir(backupDir, { recursive: true });
  const suffix = `-run_${runId}.json.gz`;
  const mine = (name: string) => parseBackupName(name)?.file === file;
  const existing = (await readdir(backupDir)).filter(mine);
  if (existing.some((name) => name.endsWith(suffix))) {
    taken.add(key);
    return null;
  }

  const dest = join(backupDir, `${file}-${new Date().toISOString().replace(/[:.]/g, "-")}${suffix}`);
  // Under a temporary name until complete: a half-written copy must not count as this run's backup.
  const partial = `${dest}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await pipeline(createReadStream(path), createGzip(), createWriteStream(partial, { flags: "wx" }));
    await rename(partial, dest);
  } finally {
    await unlink(partial).catch(() => undefined);
  }
  taken.add(key);

  const stale = [...existing, basename(dest)].sort().slice(0, -BACKUPS_PER_FILE);
  for (const name of stale) await unlink(join(backupDir, name)).catch(() => undefined);
  return dest;
}

const gunzipAsync = promisify(gunzip);

/** The JSON text of a backup, gzipped or not. */
export async function readBackupText(path: string): Promise<string> {
  const bytes = await readFile(path);
  return (path.endsWith(".gz") ? await gunzipAsync(bytes) : bytes).toString("utf8");
}
