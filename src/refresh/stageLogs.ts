/**
 * The full output of every stage attempt of a refresh, one file per attempt:
 *
 *   data/.refresh-logs/<run id>/<stage id>-<attempt number>.log
 *
 * The ledger keeps a stage's last lines only; the cause of a failure is usually
 * further up. The ledger records each file's path (relative to the repository).
 * `*.log` is ignored by git. The newest runs' directories are kept.
 */
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { DATA_DIR, REPO_ROOT } from "../node/dataPaths";

export const REFRESH_LOG_DIR = join(DATA_DIR, ".refresh-logs");
export const REFRESH_LOG_RUNS_KEPT = 20;

const safe = (name: string) => name.replace(/[^A-Za-z0-9_.-]/g, "-");
/** A refresh run id starts with its start time, so run directories sort by age. */
const RUN_DIR = /^\d{4}-\d{2}-\d{2}T/;

export function stageLogPath(runId: string, stageId: string, attempt: number, dir = REFRESH_LOG_DIR): string {
  return join(dir, safe(runId), `${safe(stageId)}-${attempt}.log`);
}

/** The path as the ledger records it. */
export const ledgerLogPath = (path: string): string => relative(REPO_ROOT, path).split("\\").join("/");

export interface StageLog {
  path: string;
  write(chunk: Buffer | string): void;
  /** Appends a closing line and resolves once the file is flushed. */
  close(footer: string): Promise<void>;
}

/** Open a stage attempt's log. Output is written as it arrives, so an interrupted stage keeps what it printed. */
export async function openStageLog(path: string, header: readonly string[]): Promise<StageLog> {
  await mkdir(dirname(path), { recursive: true });
  const stream = createWriteStream(path, { flags: "w" });
  // A log that cannot be written must not fail the stage it describes.
  stream.on("error", () => undefined);
  stream.write(header.map((line) => `# ${line}\n`).join("") + "\n");
  return {
    path,
    write: (chunk) => { stream.write(chunk); },
    close: (footer) => new Promise((resolve) => { stream.end(`\n# ${footer}\n`, () => resolve()); stream.once("error", () => resolve()); }),
  };
}

/** Remove the log directories of all but the newest `keep` runs. Returns the run ids removed. */
export async function pruneStageLogs(keep = REFRESH_LOG_RUNS_KEPT, dir = REFRESH_LOG_DIR): Promise<string[]> {
  let runs: string[];
  try { runs = (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && RUN_DIR.test(entry.name)).map((entry) => entry.name).sort(); }
  catch { return []; }
  const stale = runs.slice(0, Math.max(0, runs.length - keep));
  for (const run of stale) await rm(join(dir, run), { recursive: true, force: true });
  return stale;
}

/** The ledger's short reason for a failure: the last three non-empty lines, at most 500 characters. */
export function detailFrom(output: string): string {
  return output.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 500);
}
