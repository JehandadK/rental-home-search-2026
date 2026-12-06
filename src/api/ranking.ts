/**
 * Rankings in a worker thread, so a request deadline is real.
 *
 * A ranking is synchronous (~225 ms, ~300 ms at worst on the published data),
 * so on the main thread no timer can fire while one runs and nothing can stop
 * it. Here one worker thread holds a copy of the snapshot and runs rankings
 * one at a time; the main thread keeps serving (health, criteria, places,
 * docs) and enforces the deadline:
 *
 * - A ranking that runs longer than `timeoutMs` is stopped: the worker is
 *   terminated, the request answered 504, and a new worker started, which
 *   loads the current snapshot from the main thread's shared bytes.
 * - Rankings wait in a queue while the worker is busy, starting or loading.
 *   One that has not started within `maxWaitMs` (twice the deadline by
 *   default: room for one overrunning ranking ahead of it and a restart) is
 *   answered 503 with Retry-After, and the worker is left alone (the ranking
 *   it runs has its own deadline); so is one that finds `maxQueued` already
 *   waiting. Requests queued behind a stopped or crashed worker keep their
 *   place and run on the new one. So every ranking request is answered
 *   within about three times the deadline.
 * - A worker that crashes (an uncaught error, out of memory, exit) fails only
 *   the ranking it was running (500, logged), and is replaced.
 * - A new worker's first load also runs one untimed ranking, so the code is
 *   warm before a request is timed (a cold thread's first ranking costs ~400
 *   ms against ~280 ms warm; without this, a deadline near the warm cost
 *   would stop every restarted worker's first request in turn).
 * - Loading stays on the main thread (snapshot.ts: single-flight, last good
 *   snapshot kept on failure). The worker is sent each new snapshot's bytes
 *   (a SharedArrayBuffer, not a copy) and builds its own context, dropping
 *   the old one first, so it holds one copy of the data. The ranking cache in
 *   rankHomes.ts is per context, so it lives in the worker and starts empty
 *   after a reload or a restart.
 *
 * If the first worker cannot start at all (no TypeScript loader, a broken
 * entry), rankings fall back to in-process for the life of the process, with
 * a log line saying the deadline is not enforced. A snapshot without shared
 * bytes (assembled in memory, as tests do) is ranked in-process too.
 *
 * The worker runs the TypeScript entry directly: under tsx (`npm run api`) it
 * inherits tsx's loader; anywhere else (Vite's dev server, vitest) it is
 * started with `--import tsx`.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { ApiError, inProcessRanker, runRanking, type Ranker, type RankingInput } from "./service";
import type { Snapshot } from "./snapshot";
import { fromWire, type FromWorker, type ToWorker } from "./rankingWorker";

export const DEFAULT_MAX_QUEUED_RANKINGS = 32;
/** Starting a worker (and loading tsx's transforms) or building a snapshot in it; both take well under a second. */
export const WORKER_START_TIMEOUT_MS = 30_000;
/** After a worker fails to start, wait this long before trying another. */
export const WORKER_RETRY_MS = 1_000;

export const DEFAULT_WORKER_ENTRY = new URL("./rankingWorker.entry.ts", import.meta.url);

export interface WorkerRankerOptions {
  /** How long one ranking may run. */
  timeoutMs: number;
  /** How long one may wait to start; default twice `timeoutMs`. */
  maxWaitMs?: number;
  log?: (line: string) => void;
  /** The worker's entry module; tests swap in one that can stall or crash. */
  entry?: URL;
  maxQueued?: number;
  startTimeoutMs?: number;
}

export interface WorkerRanker extends Ranker {
  prepare(data: Snapshot): void;
  close(): Promise<void>;
  /** For tests and logs: workers started so far and the live one's thread id. */
  stats(): { started: number; threadId: number | null; queued: number; running: boolean };
}

/** tsx's loader for the worker, unless this process already runs under tsx (the worker then inherits it). */
function workerExecArgv(): string[] | undefined {
  if (process.execArgv.some((arg) => /[\\/]tsx[\\/]/.test(arg))) return undefined;
  return ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href];
}

interface Job {
  id: number;
  data: Snapshot;
  input: RankingInput;
  now: Date;
  resolve(body: object): void;
  reject(error: Error): void;
  waitTimer?: ReturnType<typeof setTimeout>;
  runTimer?: ReturnType<typeof setTimeout>;
}

interface Live {
  thread: Worker;
  state: "starting" | "idle" | "loading" | "busy";
  /** The snapshot the worker holds (or is loading). */
  revision: string | null;
  timer?: ReturnType<typeof setTimeout>;
  /** When it was started, or when its current load was sent, for the log. */
  since: number;
  /** It has run a ranking (its first load warms it), so its code is no longer cold. */
  warm: boolean;
}

export function createWorkerRanker(options: WorkerRankerOptions): WorkerRanker {
  const { timeoutMs, log = () => {} } = options;
  const entry = options.entry ?? DEFAULT_WORKER_ENTRY;
  const maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED_RANKINGS;
  const maxWaitMs = options.maxWaitMs ?? 2 * timeoutMs;
  const startTimeoutMs = options.startTimeoutMs ?? WORKER_START_TIMEOUT_MS;

  let mode: "worker" | "in-process" = "worker";
  let worker: Live | null = null;
  /** Some worker has started, so a later start failure is not a reason to give up on workers. */
  let everStarted = false;
  let started = 0;
  let retryAt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** The newest snapshot seen, which an idle worker loads ahead of the next request. */
  let latest: Snapshot | null = null;
  const queue: Job[] = [];
  let running: Job | null = null;
  let nextId = 1;
  let closed = false;

  const busy = (why: string) => new ApiError(503, "Busy", `${why}; try again shortly`, undefined, { "Retry-After": "1" });

  const spawn = () => {
    let thread: Worker;
    try {
      thread = new Worker(entry, { execArgv: workerExecArgv(), name: "ranking" });
    } catch (error) {
      startFailed(error);
      return;
    }
    started++;
    // The server keeps the process alive, not the worker.
    thread.unref();
    const live: Live = { thread, state: "starting", revision: null, since: Date.now(), warm: false };
    live.timer = setTimeout(() => fail(live, new Error(`did not start within ${startTimeoutMs} ms`)), startTimeoutMs);
    thread.on("message", (message: FromWorker) => onMessage(live, message));
    thread.on("error", (error: Error) => fail(live, error));
    thread.on("exit", (code) => fail(live, new Error(`exited with code ${code}`)));
    worker = live;
  };

  /** Run what is queued here instead: the worker never came up, so there is no deadline. */
  const fallBack = (reason: string) => {
    mode = "in-process";
    log(`ranking worker could not start (${reason}): ranking in-process, so the ${timeoutMs} ms deadline is not enforced`);
    for (const job of queue.splice(0)) {
      clearTimeout(job.waitTimer);
      try {
        job.resolve(runRanking(job.data, job.input, job.now));
      } catch (error) {
        job.reject(error as Error);
      }
    }
  };

  const startFailed = (error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    if (!everStarted) return fallBack(reason);
    log(`ranking worker could not start: ${reason}; retrying in ${WORKER_RETRY_MS} ms`);
    retryAt = Date.now() + WORKER_RETRY_MS;
    pump();
  };

  /** The worker died or hung: drop it, fail the ranking it was running, and start another for the rest. */
  const fail = (live: Live, error: Error) => {
    if (worker !== live) return;
    worker = null;
    clearTimeout(live.timer);
    void live.thread.terminate();
    if (live.state === "starting") return startFailed(error);
    log(`ranking worker failed: ${error.message}${running ? "; failing the ranking it was running" : ""}`);
    const job = running;
    running = null;
    if (job) {
      clearTimeout(job.runTimer);
      job.reject(new Error(`the ranking worker failed: ${error.message}`));
    }
    pump();
  };

  /** A ranking ran past its deadline: stop it the only way there is, by terminating its thread. */
  const overrun = (job: Job) => {
    if (running !== job || !worker) return;
    const live = worker;
    worker = null;
    running = null;
    clearTimeout(live.timer);
    void live.thread.terminate();
    log(`ranking stopped after ${timeoutMs} ms; restarting the ranking worker`);
    job.reject(new ApiError(504, "Ranking timed out",
      `The ranking ran longer than ${timeoutMs} ms and was stopped; narrow the request or try again`));
    pump();
  };

  const onMessage = (live: Live, message: FromWorker) => {
    if (worker !== live) return;
    switch (message.type) {
      case "ready":
        clearTimeout(live.timer);
        live.state = "idle";
        everStarted = true;
        log(`ranking worker ${started} started in ${Date.now() - live.since} ms`);
        break;
      case "loaded":
        clearTimeout(live.timer);
        live.state = "idle";
        log(`ranking worker ${started} holds ${message.dataRevision} (loaded in ${Date.now() - live.since} ms)`);
        break;
      case "loadFailed": {
        // The main thread built this revision from the same bytes, so this is a bug; don't retry it forever.
        clearTimeout(live.timer);
        live.state = "idle";
        live.revision = null;
        log(`ranking worker could not load ${message.dataRevision}: ${message.error}`);
        if (latest?.dataRevision === message.dataRevision) latest = null;
        for (const job of queue.filter((candidate) => candidate.data.dataRevision === message.dataRevision)) {
          queue.splice(queue.indexOf(job), 1);
          clearTimeout(job.waitTimer);
          job.reject(new Error(`the ranking worker could not load ${message.dataRevision}: ${message.error}`));
        }
        break;
      }
      case "result": {
        const job = running;
        if (!job || job.id !== message.id) return;
        clearTimeout(job.runTimer);
        running = null;
        live.state = "idle";
        if (message.ok) job.resolve(message.body);
        else job.reject(fromWire(message.error));
        break;
      }
    }
    pump();
  };

  const send = (live: Live, message: ToWorker) => live.thread.postMessage(message);

  /** Move things along: start a worker, load the snapshot it needs, or hand it the next ranking. */
  const pump = () => {
    if (closed || mode !== "worker") return;
    if (!worker) {
      if (!queue.length && !latest) return;
      const wait = retryAt - Date.now();
      if (wait > 0) {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(pump, wait);
        return;
      }
      spawn();
      return;
    }
    const live = worker;
    if (live.state !== "idle") return;
    const target = queue[0]?.data ?? latest;
    if (!target?.files) return;
    if (live.revision !== target.dataRevision) {
      live.state = "loading";
      live.revision = target.dataRevision;
      live.since = Date.now();
      live.timer = setTimeout(() => fail(live, new Error(`did not load ${target.dataRevision} within ${startTimeoutMs} ms`)), startTimeoutMs);
      send(live, { type: "load", dataRevision: target.dataRevision, loadedAt: target.loadedAt, files: target.files, warm: !live.warm });
      live.warm = true;
      return;
    }
    const job = queue.shift();
    if (!job) return;
    clearTimeout(job.waitTimer);
    running = job;
    live.state = "busy";
    job.runTimer = setTimeout(() => overrun(job), timeoutMs);
    try {
      send(live, { type: "rank", id: job.id, dataRevision: target.dataRevision, input: job.input, now: job.now.toISOString() });
    } catch (error) {
      // Only a body that cannot be cloned; a parsed JSON body always can.
      clearTimeout(job.runTimer);
      running = null;
      live.state = "idle";
      job.reject(error as Error);
      pump();
    }
  };

  return {
    mode: () => mode,

    async rank(data, input, now) {
      if (closed) throw new ApiError(503, "Shutting down", "The server is stopping", undefined, { "Retry-After": "5" });
      if (mode === "in-process" || !data.files) return runRanking(data, input, now);
      if (queue.length >= maxQueued) throw busy(`${queue.length} rankings are already waiting`);
      if (!latest || latest.dataRevision !== data.dataRevision) latest = data;
      return new Promise<object>((resolve, reject) => {
        const job: Job = { id: nextId++, data, input, now, resolve, reject };
        job.waitTimer = setTimeout(() => {
          const at = queue.indexOf(job);
          if (at < 0) return;
          queue.splice(at, 1);
          reject(busy(`The ranking could not start within ${maxWaitMs} ms`));
        }, maxWaitMs);
        queue.push(job);
        pump();
      });
    },

    prepare(data) {
      if (closed || mode !== "worker" || !data.files) return;
      latest = data;
      pump();
    },

    async close() {
      closed = true;
      clearTimeout(retryTimer);
      const stopping = new ApiError(503, "Shutting down", "The server is stopping", undefined, { "Retry-After": "5" });
      for (const job of queue.splice(0)) {
        clearTimeout(job.waitTimer);
        job.reject(stopping);
      }
      if (running) {
        clearTimeout(running.runTimer);
        running.reject(stopping);
        running = null;
      }
      const live = worker;
      worker = null;
      if (live) {
        clearTimeout(live.timer);
        await live.thread.terminate();
      }
    },

    stats: () => ({ started, threadId: worker?.thread.threadId ?? null, queued: queue.length, running: running !== null }),
  };
}

/** The ranker the config asks for: a worker with the deadline, or in-process without one. */
export function rankerFor(config: { rankWorker: boolean; rankTimeoutMs: number }, log: (line: string) => void): Ranker {
  if (!config.rankWorker) {
    log("ranking in-process (API_RANK_WORKER=0): there is no ranking deadline");
    return inProcessRanker;
  }
  return createWorkerRanker({ timeoutMs: config.rankTimeoutMs, log });
}
