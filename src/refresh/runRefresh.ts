/**
 * Resumable, audited refresh of every portal and every derived data artifact.
 *
 *   npm run refresh                    incremental run from saved source state
 *   npm run refresh -- --deep          wider newest-first discovery
 *   npm run refresh -- --resume        continue the latest incomplete run
 *   npm run refresh -- --verbose       stream full collector output
 *   npm run refresh -- --concurrency N cap parallel sources (1 = sequential)
 *   npm run refresh -- --separate-browsers  each collector launches its own browser
 *   npm run refresh -- --availability-limit N  ad pages to load re-checking the top homes (0 = off)
 *
 * Every stage is checkpointed in data/refresh-runs.json. Source collectors
 * remain independently atomic, so a failed portal retains its last successful
 * snapshot. A partial run still rebuilds from the valid snapshots, but exits 2
 * and can be resumed without rerunning already-successful earlier stages.
 *
 * A portal collector that failed is run once more after the others have
 * finished, unless its portal refused or is paused (refreshPlan.ts). Each
 * attempt's full output is kept under data/.refresh-logs/ and its path
 * recorded in the ledger. Stopping the refresh stops its running stages.
 *
 * `scripts/refresh.ts` is the entry point; everything a test must replace (the
 * stage command, the clock, the pause lookup, signals, exit) is a `RefreshDeps` field.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DATA_DIR, MANIFEST_PATH, type BuildManifest } from "../storage/json/dataStore";
import { BACKUP_RUN_ENV } from "../storage/json/backups";
import { REPO_ROOT } from "../node/dataPaths";
import {
  acquireRefreshLock,
  latestResumableRun,
  markInterrupted,
  parseDiscovered,
  parseSummary,
  readRefreshLedger,
  saveRefreshRun,
  type RefreshRunRecord,
  type RefreshStageRecord,
} from "./refreshLedger";
import type { EnrichedListing } from "../domain/types";
import { NETWORK_STAGES, PARALLEL_COLLECTOR_STAGES, collectorGroup, niftyStageId, planRefresh, retryDecision, runLimited, sequentialBatches, stageEnv } from "./refreshPlan";
import { StageProcesses } from "./stageProcesses";
import { detailFrom, ledgerLogPath, openStageLog, pruneStageLogs, stageLogPath } from "./stageLogs";
import { openSharedBrowser, type SharedBrowser } from "../collectors/shared/sharedBrowser";
import { portalGate } from "../collectors/shared/portalGate";
import { TARGET_CITIES } from "../collectors/shared/targetCities";
import { DEFAULT_INCREMENTAL_PAGE_CEILING, positiveInteger } from "../collectors/shared/pageBudget";
import { readWatchConfig } from "../collectors/availability/watchConfig";

const ROOT = REPO_ROOT;

interface StageDefinition {
  id: string;
  label: string;
  args: string[];
  /** Portal failure is recoverable because its last atomic snapshot remains valid. */
  recoverable?: boolean;
  /** Exit codes that mean "output written, with gaps": later stages still run and the run ends partial. */
  recoverableExitCodes?: readonly number[];
  skipped?: boolean;
  env?: Record<string, string>;
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";

/** What a refresh touches outside its own logic. Every field defaults to the real thing (`scripts/refresh.ts` passes none). */
export interface RefreshDeps {
  /** The processes `stop` stops; a test keeps the instance to see what is still running. */
  stageProcesses?: StageProcesses;
  /** The command that runs a stage. Default: `npm <definition.args>`. */
  stageCommand?: (definition: { id: string; label: string; args: string[] }) => { command: string; args: string[] };
  /** Milliseconds since the epoch. */
  now?: () => number;
  logger?: Pick<Console, "log" | "warn" | "error">;
  env?: NodeJS.ProcessEnv;
  /** The hosts the portal gate has paused. */
  pauses?: () => Promise<Array<{ host: string; until: string; reason: string }>>;
  /** Registers the handler of a termination signal. Default: `process.once`. */
  onSignal?: (signal: NodeJS.Signals, handler: () => void) => void;
  /** Ends the process. Default: `process.exit`. */
  exit?: (code: number) => void;
  openBrowser?: () => Promise<SharedBrowser>;
  /** The availability stage's default page-load budget. Default: the watch config's. */
  availabilityPageLoads?: () => number;
}

/** One refresh, as `npm run refresh -- <args>` runs it. Resolves with the process exit code. */
export async function runRefresh(argv: readonly string[], deps: RefreshDeps = {}): Promise<number> {
  const stageProcesses = deps.stageProcesses ?? new StageProcesses();
  const stageCommand = deps.stageCommand ?? ((definition) => ({ command: npm, args: definition.args }));
  const clock = deps.now ?? Date.now;
  const isoNow = () => new Date(clock()).toISOString();
  const console = deps.logger ?? globalThis.console;
  const env = deps.env ?? process.env;
  const pauses = deps.pauses ?? (() => portalGate().pauses());
  const onSignal = deps.onSignal ?? ((signal, handler) => { process.once(signal, handler); });
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const openBrowser = deps.openBrowser ?? (() => openSharedBrowser());
  let exitCode = 0;

  const requestedDeep = argv.includes("--deep");
  const requestedSkipNifty = argv.includes("--skip-nifty");
  const requestedSkipRoomspot = argv.includes("--skip-roomspot");
  const resume = argv.includes("--resume");
  const verbose = argv.includes("--verbose");
  const planOnly = argv.includes("--plan");
  const prepareOnly = argv.includes("--prepare");
  const localOnly = argv.includes("--local-only");
  // Portal stages share one headed browser and profile (sharedBrowser.ts) unless asked not to.
  const separateBrowsers = argv.includes("--separate-browsers");
  const flag = (name: string) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
  const onlyStage = flag("--only");
  let pageBudget = positiveInteger(flag("--max-pages"), requestedDeep ? 100 : DEFAULT_INCREMENTAL_PAGE_CEILING);
  // Detail pages are always tried (bounded); `--detail-limit 0` turns them off. A
  // detail failure never touches the list data its collector already committed.
  let detailBudget = positiveInteger(flag("--detail-limit"), 10, 0);
  // Re-check the top-scoring homes that are most overdue for one (check:availability --watch), inside
  // this many ad-page loads; `--availability-limit 0` turns the stage off.
  let availabilityBudget = positiveInteger(flag("--availability-limit"), (deps.availabilityPageLoads ?? (() => readWatchConfig().pageLoads))(), 0);
  // `--min-area N` overrides collectors.config.json for every collector this run (0 = any).
  let minArea: number | undefined = flag("--min-area") === undefined ? undefined : Number(flag("--min-area"));
  if (minArea !== undefined && !(Number.isFinite(minArea) && minArea >= 0)) throw new Error(`--min-area needs a number of square metres (0 = any), not ${flag("--min-area")}`);
  const areaArgs = () => (minArea === undefined ? [] : ["--min-area", String(minArea)]);
  // Collectors run concurrently by default; `--concurrency 1` restores one-at-a-time order.
  const concurrency = positiveInteger(flag("--concurrency"), 4);

  function definitions(deep: boolean, skipNifty: boolean, skipRoomspot = false): StageDefinition[] {
    const crawlArgs = (city?: string) => [
      "run", "crawl:nifty", "--",
      ...(city ? ["--city", city] : []),
      "--pages", String(pageBudget), "--merge", ...areaArgs(),
      ...(deep ? ["--deep"] : []),
    ];
    return [
      { id: "suumo", label: "SUUMO", args: ["run", "scrape", "--", "--max-pages", String(pageBudget), ...areaArgs(), ...(deep ? ["--deep"] : [])], recoverable: true },
      // Retained only for compatibility with old checkpoints. Detail enrichment
      // now runs after all list collectors and selects cross-source unique units.
      { id: "suumo-parking", label: "Legacy parking pass", args: [], skipped: true },
      { id: "athome", label: "AtHome", args: ["run", "scrape:athome", "--", "--max-pages", String(pageBudget), "--detail-limit", String(detailBudget), ...areaArgs(), ...(deep ? ["--deep"] : [])], recoverable: true },
      { id: "roomspot", label: "RoomSpot", args: ["run", "scrape:roomspot", "--", "--max-pages", String(pageBudget), "--detail-limit", String(detailBudget), ...areaArgs(), ...(deep ? ["--deep"] : [])], recoverable: true, skipped: skipRoomspot },
      // UR estates and vacancies: one city page, then UR's own API (scrape:ur); also updates the urDanchi places.
      { id: "ur", label: "UR", args: ["run", "scrape:ur"], recoverable: true },
      ...TARGET_CITIES.map((city) => ({ id: niftyStageId(city.label), label: `Nifty ${city.label}`, args: crawlArgs(city.nifty),
        recoverable: true, skipped: skipNifty, env: { NIFTY_BATCH_SIZE: "10" } })),
      { id: "nifty-import", label: "Nifty import", args: ["run", "import:nifty"], recoverable: true, skipped: skipNifty },
      { id: "detail-enrich", label: "SUUMO details", args: ["run", "detail:enrich", "--", "--limit", String(detailBudget)], recoverable: true, skipped: detailBudget === 0 },
      // Reads the last build's listings and writes only data/availability.json and the property documents.
      { id: "availability", label: "Availability", args: ["run", "check:availability", "--", "--watch", "--max-loads", String(availabilityBudget)], recoverable: true, skipped: availabilityBudget === 0 },
      // Drops per-observation evidence from all but each journal's newest batches, after copying it into the
      // property documents (the script syncs them first). Before the build, so the build stays newer than the sources.
      { id: "journal-compact", label: "Journal compaction", args: ["run", "data:journal:compact"], recoverable: true },
      { id: "data-build", label: "Merge/deduplicate", args: ["run", "data:build"] },
      // Exit 2: listings.json is written but the geocoder failed for some addresses; the payload is still published.
      { id: "enrich", label: "Geocode/enrich", args: ["run", "enrich"], recoverableExitCodes: [2] },
      { id: "web-data", label: "Web payload", args: ["run", "data:web"] },
    ];
  }

  async function currentTotal(): Promise<number> {
    try {
      const manifest = JSON.parse(await readFile(MANIFEST_PATH, "utf8")) as BuildManifest;
      return manifest.total;
    } catch {
      return 0;
    }
  }

  function freshRun(defs: StageDefinition[], beforeTotal: number): RefreshRunRecord {
    const now = isoNow();
    return {
      schemaVersion: 1,
      id: `${now.replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`,
      startedAt: now,
      updatedAt: now,
      status: "running",
      mode: requestedDeep ? "deep" : "incremental",
      skipNifty: requestedSkipNifty,
      skipRoomspot: requestedSkipRoomspot,
      limits: { pagesPerCity: pageBudget, detailRequests: detailBudget, availabilityLoads: availabilityBudget, ...(minArea !== undefined ? { minAreaM2: minArea } : {}) },
      invocations: [{ startedAt: now, resume: false }],
      beforeTotal,
      stages: defs.map((stage) => ({
        id: stage.id,
        label: stage.label,
        status: stage.skipped ? "skipped" : "pending",
        detail: stage.skipped ? "Disabled by refresh policy/options" : undefined,
        attempts: [],
      })),
    };
  }

  /** Once the refresh is stopping, a stage neither starts nor reports: `stop` writes the checkpoint and exits. */
  const haltWhenStopping = async () => { if (stageProcesses.stopping) await new Promise<never>(() => undefined); };
  const isRecoverable = (definition: StageDefinition, exitCode: number | null | undefined) =>
    Boolean(definition.recoverable || (exitCode != null && definition.recoverableExitCodes?.includes(exitCode)));

  async function executeStage(
    definition: StageDefinition,
    stage: RefreshStageRecord,
    run: RefreshRunRecord,
  ): Promise<{ ok: boolean; output: string }> {
    await haltWhenStopping();
    const startedAt = isoNow();
    const command = stageCommand(definition);
    // A log that cannot be opened never fails the stage it would describe.
    const log = await openStageLog(stageLogPath(run.id, definition.id, stage.attempts.length + 1), [
      `${definition.label} (${definition.id}), attempt ${stage.attempts.length + 1} of run ${run.id}`,
      `${command.command} ${command.args.join(" ")}`, `started ${startedAt}`,
    ]).catch(() => undefined);
    const logPath = log && ledgerLogPath(log.path);
    const startedMs = clock();
    stage.status = "running";
    stage.startedAt = startedAt;
    stage.completedAt = undefined;
    stage.durationMs = undefined;
    stage.detail = undefined;
    stage.summary = undefined;
    stage.log = logPath;
    stage.attempts.push({ startedAt, completedAt: "", durationMs: 0, exitCode: null, status: "failed", ...(logPath ? { log: logPath } : {}) });
    run.status = "running";
    run.completedAt = undefined;
    run.updatedAt = startedAt;
    await saveRefreshRun(run);

    await haltWhenStopping();
    const child = stageProcesses.spawn(command.command, command.args, {
      cwd: ROOT,
      // Stages attach to the shared browser, or else only AtHome launches the persistent profile.
      // Every stage of a run shares its id, so each data file is backed up once per run (backups.ts).
      env: stageEnv(definition.id, { ...env, ...definition.env, [BACKUP_RUN_ENV]: run.id }),
    });
    let stdout = "", stderr = "";
    // Prefix streamed lines so concurrent collectors stay attributable.
    const stream = (target: NodeJS.WriteStream, chunk: Buffer | string) =>
      target.write(String(chunk).replace(/\n$/, "").split("\n").map((line) => `[${definition.id}] ${line}\n`).join(""));
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      log?.write(chunk);
      if (verbose) stream(process.stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      log?.write(chunk);
      if (verbose) stream(process.stderr, chunk);
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once("error", (error) => {
        stderr += `Unable to start command: ${error.message}`;
        resolve(null);
      });
      child.once("close", resolve);
    });
    const completedAt = isoNow();
    await log?.close(`${code === null ? "ended without an exit code" : `exit code ${code}`} after ${Math.round((clock() - startedMs) / 1000)} s, ${completedAt}`);
    await haltWhenStopping();
    const output = `${stdout}\n${stderr}`;
    const discovered = parseDiscovered(output);
    const summary = parseSummary(stdout);
    const detail = code === 0 ? undefined : detailFrom(stderr || stdout);
    const attempt = stage.attempts.at(-1)!;
    Object.assign(attempt, {
      completedAt,
      durationMs: clock() - startedMs,
      exitCode: code,
      status: code === 0 ? "success" : "failed",
      discovered,
      detail,
      summary,
    });
    Object.assign(stage, {
      status: code === 0 ? "success" : "failed",
      completedAt,
      durationMs: attempt.durationMs,
      exitCode: code,
      discovered,
      detail,
      summary,
    });
    run.updatedAt = completedAt;
    await saveRefreshRun(run);

    if (code === 0) {
      console.log(`${definition.label.padEnd(20)} ${summary ?? (discovered == null ? "OK" : `${discovered} new`)}`);
      return { ok: true, output };
    }
    const kind = definition.recoverable ? "FAILED (saved snapshot retained)" : isRecoverable(definition, code) ? "INCOMPLETE (output written)" : "FAILED";
    console.log(`${definition.label.padEnd(20)} ${kind}${detail ? ` — ${detail.slice(0, 140)}` : ""}${logPath ? ` · full output: ${logPath}` : ""}`);
    return { ok: false, output };
  }

  async function finalize(run: RefreshRunRecord): Promise<void> {
    const manifest = JSON.parse(await readFile(MANIFEST_PATH, "utf8")) as BuildManifest;
    const listings = JSON.parse(await readFile(join(DATA_DIR, "listings.json"), "utf8")) as EnrichedListing[];
    const oneDayAgo = clock() - 24 * 60 * 60 * 1000;
    const recent = listings.filter((listing) =>
      listing.status !== "sold" && listing.firstSeenAt != null && Date.parse(listing.firstSeenAt) >= oneDayAgo,
    );
    const bySource: Record<string, number> = {};
    for (const listing of recent) bySource[listing.source] = (bySource[listing.source] ?? 0) + 1;

    const failed = run.stages.filter((stage) => stage.status !== "success" && stage.status !== "skipped");
    run.afterTotal = manifest.total;
    run.netUniqueAdded = run.stages.find((stage) => stage.id === "data-build")?.attempts
      .filter((attempt) => attempt.status === "success").reduce((sum, attempt) => sum + (attempt.discovered ?? 0), 0)
      ?? Math.max(0, manifest.total - run.beforeTotal);
    run.duplicatesDropped = manifest.duplicatesDropped;
    run.lifecycle = manifest.lifecycle;
    run.recent24h = { total: recent.length, bySource };
    run.completedAt = isoNow();
    run.updatedAt = run.completedAt;
    run.status = failed.length ? "partial" : "success";
    await saveRefreshRun(run);

    const duration = Math.round((Date.parse(run.completedAt) - Date.parse(run.startedAt)) / 1000);
    console.log(
      `\n${run.status === "success" ? "Done" : "Partial"}: ${manifest.total} total · ` +
        `${run.netUniqueAdded} unique added after dedup · ${manifest.duplicatesDropped} source duplicates merged · ` +
        `${recent.length} first seen in past 24h · ${duration}s · run ${run.id}`,
    );
    if (failed.length) {
      console.log(`Resume needed: ${failed.map((stage) => stage.label).join(", ")} — run \`npm run refresh -- --resume\``);
      exitCode = 2;
    }
  }

  // Read-only planning never acquires a lock, edits a checkpoint, or loads a page.
  if (planOnly) {
    const checkpoint = resume ? latestResumableRun(await readRefreshLedger()) : undefined;
    if (resume && !checkpoint) throw new Error("There is no incomplete refresh run to resume.");
    if (checkpoint?.limits && !flag("--max-pages")) pageBudget = checkpoint.limits.pagesPerCity;
    if (checkpoint?.limits && !flag("--detail-limit")) detailBudget = checkpoint.limits.detailRequests;
    if (checkpoint?.limits?.availabilityLoads !== undefined && !flag("--availability-limit")) availabilityBudget = checkpoint.limits.availabilityLoads;
    if (checkpoint?.limits?.minAreaM2 !== undefined && flag("--min-area") === undefined) minArea = checkpoint.limits.minAreaM2;
    const defs = definitions(checkpoint?.mode === "deep" || requestedDeep, checkpoint?.skipNifty ?? requestedSkipNifty, checkpoint ? checkpoint.skipRoomspot ?? false : requestedSkipRoomspot);
    const stages = defs.map((d) => checkpoint?.stages.find((s) => s.id === d.id) ?? {
      id: d.id, label: d.label, status: d.skipped ? "skipped" as const : "pending" as const, attempts: [],
    });
    const planned = planRefresh(stages, resume);
    console.log(`Offline plan · newest-first until 2 all-known pages (emergency ceiling ${pageBudget}/city/source) · <=${detailBudget} detail pages per portal · <=${availabilityBudget} availability page loads`);
    for (const stage of stages) console.log(`${stage.id.padEnd(20)} ${planned.has(stage.id) ? localOnly && NETWORK_STAGES.has(stage.id) ? "WAIT (native browser / network collector)" : "RUN" : "REUSE / DISABLED"}`);
    exit(0);
    return 0;
  }

  let releaseLock: (() => Promise<void>) | undefined;
  try {
    releaseLock = await acquireRefreshLock();
  } catch (error) {
    console.error(`\n${error instanceof Error ? error.message : String(error)}`);
    exit(1);
    return 1;
  }
  let activeRun: RefreshRunRecord | undefined;
  let sharedBrowser: SharedBrowser | undefined;
  const closeSharedBrowser = async () => {
    const browser = sharedBrowser;
    sharedBrowser = undefined;
    if (browser && env.PLAYWRIGHT_CDP_URL === browser.cdpUrl) delete env.PLAYWRIGHT_CDP_URL;
    await browser?.close().catch(() => undefined);
  };
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    // Stages first: a stage left running would go on loading portal pages and writing data
    // after the lock below is released.
    const stopped = await stageProcesses.stopAll(signal as NodeJS.Signals).catch(() => 0);
    if (stopped) console.error(`\nStopped ${stopped} running stage(s).`);
    if (activeRun) {
      markInterrupted(activeRun);
      await saveRefreshRun(activeRun).catch(() => undefined);
    }
    await closeSharedBrowser();
    await releaseLock?.();
    console.error(`\nRefresh interrupted by ${signal}; checkpoint saved. Resume with \`npm run refresh -- --resume\`.`);
    exit(130);
  };
  onSignal("SIGINT", () => void stop("SIGINT"));
  onSignal("SIGTERM", () => void stop("SIGTERM"));
  onSignal("SIGHUP", () => void stop("SIGHUP"));

  try {
    const ledger = await readRefreshLedger();
    for (const oldRun of ledger.runs.filter((item) => item.status === "running")) {
      markInterrupted(oldRun);
      await saveRefreshRun(oldRun);
    }

    if (resume) {
      const checkpoint = latestResumableRun(await readRefreshLedger());
      if (!checkpoint) throw new Error("There is no incomplete refresh run to resume.");
      activeRun = checkpoint;
      if (checkpoint.limits && !flag("--max-pages")) pageBudget = checkpoint.limits.pagesPerCity;
      if (checkpoint.limits && !flag("--detail-limit")) detailBudget = checkpoint.limits.detailRequests;
      if (checkpoint.limits?.availabilityLoads !== undefined && !flag("--availability-limit")) availabilityBudget = checkpoint.limits.availabilityLoads;
      if (checkpoint.limits?.minAreaM2 !== undefined && flag("--min-area") === undefined) minArea = checkpoint.limits.minAreaM2;
      const now = isoNow();
      activeRun.invocations.push({ startedAt: now, resume: true });
      activeRun.updatedAt = now;
      activeRun.status = "running";
      activeRun.completedAt = undefined;
      console.log(`Resuming run ${activeRun.id} (${activeRun.mode})`);
    } else {
      const defs = definitions(requestedDeep, requestedSkipNifty, requestedSkipRoomspot);
      activeRun = freshRun(defs, await currentTotal());
      console.log(`Starting run ${activeRun.id} (${activeRun.mode})`);
    }
    await saveRefreshRun(activeRun);
    await pruneStageLogs().catch(() => undefined);

    if (prepareOnly) {
      activeRun.status = "partial";
      await saveRefreshRun(activeRun);
      console.log("Checkpoint prepared for native-browser captures; no collectors or builds executed.");
    } else {
    const defs = definitions(activeRun.mode === "deep", activeRun.skipNifty, activeRun.skipRoomspot);
    if (onlyStage && !defs.some((d) => d.id === onlyStage)) throw new Error(`Unknown stage: ${onlyStage}`);
    // Match by stable ID: newly added optional stages do not invalidate old runs.
    activeRun.stages = defs.map((d) => activeRun!.stages.find((s) => s.id === d.id) ?? {
      id: d.id, label: d.label, status: d.skipped ? "skipped" : "pending", attempts: [],
    });
    const planned = planRefresh(activeRun.stages, resume);
    let mandatoryFailure = false;
    const queue: Array<{ definition: StageDefinition; stage: RefreshRunRecord["stages"][number] }> = [];
    for (let i = 0; i < defs.length; i++) {
      const definition = defs[i];
      const stage = activeRun.stages[i];
      if (definition.skipped || !planned.has(stage.id) || (onlyStage && stage.id !== onlyStage)) continue;
      if (localOnly && NETWORK_STAGES.has(stage.id)) {
        console.log(`${definition.label.padEnd(20)} deferred (portal collection disabled)`);
        continue;
      }
      queue.push({ definition, stage });
    }
    if (queue.some(({ stage }) => NETWORK_STAGES.has(stage.id))) {
      for (const pause of await pauses()) {
        console.warn(`${pause.host} is paused until ${pause.until} after ${pause.reason}: its stages send nothing and fail fast (\`npm run portals\`).`);
      }
    }
    if (separateBrowsers) delete env.PLAYWRIGHT_CDP_URL;
    else if (!env.PLAYWRIGHT_CDP_URL && queue.some(({ stage }) => NETWORK_STAGES.has(stage.id))) {
      try {
        const browser = await openBrowser();
        sharedBrowser = browser;
        env.PLAYWRIGHT_CDP_URL = browser.cdpUrl;
        // Later stages launch their own browsers rather than attach to a dead one.
        browser.onUnexpectedClose(() => {
          if (env.PLAYWRIGHT_CDP_URL !== browser.cdpUrl) return;
          delete env.PLAYWRIGHT_CDP_URL;
          console.warn("The shared browser closed; the remaining portal stages launch their own browsers.");
        });
        console.log(`Portal pages load in one shared browser (profile ${browser.userDataDir})`);
      } catch (error) {
        console.warn(`Shared browser unavailable (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); each collector launches its own.`);
      }
    }
    // Independent portal collectors first. Sources run concurrently; stages that share a
    // source file (Nifty cities) run in order inside their group. Failures are recoverable.
    const groups = new Map<string, typeof queue>();
    for (const item of queue.filter(({ stage }) => PARALLEL_COLLECTOR_STAGES.has(stage.id))) {
      const key = collectorGroup(item.stage.id);
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    if (groups.size > 1 && concurrency > 1) {
      console.log(`Running ${groups.size} sources in parallel (max ${concurrency}): ${[...groups.keys()].join(", ")}`);
    }
    const outputs = new Map<string, string>();
    await runLimited([...groups.values()], concurrency, async (items) => {
      for (const { definition, stage } of items) outputs.set(stage.id, (await executeStage(definition, stage, activeRun!)).output);
    });
    // One more attempt for each collector that failed, one at a time now that the lane is quiet.
    // The pauses are read before each: a retry that is refused must hold back the same portal's other stages.
    for (const { definition, stage } of [...groups.values()].flat().filter(({ stage }) => stage.status === "failed")) {
      const paused = new Set((await pauses()).map((pause) => pause.host));
      const decision = retryDecision(stage.id, outputs.get(stage.id) ?? "", paused);
      if (!decision.retry) {
        console.log(`${definition.label.padEnd(20)} not retried: ${decision.reason}`);
        continue;
      }
      console.log(`${definition.label.padEnd(20)} retrying once`);
      await executeStage(definition, stage, activeRun);
    }
    const sequential = queue.filter(({ stage }) => !PARALLEL_COLLECTOR_STAGES.has(stage.id));
    // The window closes once the last portal stage is done, not after the local build.
    // SUUMO details and the availability check are adjacent portal stages that run together (a batch of
    // one for every other stage); `--concurrency 1` keeps them one after the other.
    const batches = sequentialBatches(sequential);
    const lastNetwork = batches.map((batch) => batch.some(({ stage }) => NETWORK_STAGES.has(stage.id))).lastIndexOf(true);
    if (lastNetwork < 0) await closeSharedBrowser();
    for (const [index, batch] of batches.entries()) {
      if (batch.length > 1 && concurrency > 1) console.log(`Running ${batch.length} stages in parallel: ${batch.map(({ stage }) => stage.id).join(", ")}`);
      const results = await runLimited(batch, concurrency, ({ definition, stage }) => executeStage(definition, stage, activeRun!));
      if (index === lastNetwork) await closeSharedBrowser();
      if (batch.some(({ definition, stage }, i) => !results[i].ok && !isRecoverable(definition, stage.exitCode))) {
        mandatoryFailure = true;
        break;
      }
    }

    await closeSharedBrowser();

    if (mandatoryFailure) {
      activeRun.status = "failed";
      activeRun.completedAt = isoNow();
      activeRun.updatedAt = activeRun.completedAt;
      await saveRefreshRun(activeRun);
      console.error(`Refresh stopped; resume from the failed stage with \`npm run refresh -- --resume\`.`);
      exitCode = 1;
    } else {
      await finalize(activeRun);
    }
    }
  } catch (error) {
    if (activeRun && activeRun.status === "running") {
      activeRun.status = "failed";
      activeRun.completedAt = isoNow();
      activeRun.updatedAt = activeRun.completedAt;
      await saveRefreshRun(activeRun).catch(() => undefined);
    }
    console.error(`\n${error instanceof Error ? error.message : String(error)}`);
    exitCode = 1;
  } finally {
    await closeSharedBrowser();
    await releaseLock?.();
  }
  return exitCode;
}
