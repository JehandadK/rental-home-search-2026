/**
 * The refresh orchestration end to end, with tiny `node -e` child processes in place of the npm stages and a
 * temporary data directory (dataPaths is mocked, so the ledger, lock and logs land there). Nothing here runs a
 * collector or touches a portal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const h = vi.hoisted(() => ({ root: "" }));
vi.mock("../node/dataPaths", async (importOriginal) => {
  const original = await importOriginal<typeof import("../node/dataPaths")>();
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  h.root = mkdtempSync(join(tmpdir(), "refresh-run-"));
  return { ...original, REPO_ROOT: h.root, DATA_DIR: join(h.root, "data"), WEB_PUBLISH_DIR: join(h.root, "public", "data") };
});

import { runRefresh, type RefreshDeps } from "./runRefresh";
import { StageProcesses } from "./stageProcesses";
import { readRefreshLedger, REFRESH_LOCK_PATH, type RefreshRunRecord } from "./refreshLedger";

interface Behavior { exit?: number; out?: string; err?: string }
type Plan = Record<string, Behavior[]>;

const dataDir = () => join(h.root, "data");
const stage = (run: RefreshRunRecord, id: string) => run.stages.find((s) => s.id === id)!;
const until = async (condition: () => boolean, ms = 10_000) => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const node = (code: string) => ({ command: process.execPath, args: ["-e", code] });
const behave = (b: Behavior) =>
  `process.stdout.write(${JSON.stringify(b.out ?? "")});process.stderr.write(${JSON.stringify(b.err ?? "")});process.exitCode=${b.exit ?? 0};`;
/** Blocks the child for `ms` without a timer, so a script can wait inside plain `node -e`. */
const pause = (ms: number) => `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${ms});`;

interface Result {
  code: number;
  calls: string[];
  out: string[];
  err: string[];
  exits: number[];
}

/** Runs one refresh. `plan[stageId]` lists what each attempt of that stage does; the last entry repeats; no entry means success. */
async function refresh(args: string[], plan: Plan = {}, deps: RefreshDeps & { script?: (id: string, attempt: number) => string | undefined } = {}): Promise<Result> {
  const calls: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const exits: number[] = [];
  const attempts: Record<string, number> = {};
  const { script, ...rest } = deps;
  const code = await runRefresh(args, {
    stageCommand: (definition) => {
      calls.push(definition.id);
      const attempt = attempts[definition.id] = (attempts[definition.id] ?? 0) + 1;
      const custom = script?.(definition.id, attempt);
      if (custom !== undefined) return node(custom);
      const behaviors = plan[definition.id] ?? [{}];
      return node(behave(behaviors[Math.min(attempt, behaviors.length) - 1]));
    },
    logger: { log: (...a) => void out.push(a.join(" ")), warn: (...a) => void out.push(a.join(" ")), error: (...a) => void err.push(a.join(" ")) },
    // A fixed CDP URL: no shared browser is opened.
    env: { ...process.env, PLAYWRIGHT_CDP_URL: "http://127.0.0.1:1" },
    pauses: async () => [],
    onSignal: () => undefined,
    exit: (c) => void exits.push(c),
    availabilityPageLoads: () => 5,
    ...rest,
  });
  return { code, calls, out, err, exits };
}

const latestRun = async () => (await readRefreshLedger()).runs.at(-1)!;
const fast = ["--skip-nifty", "--skip-roomspot"];

beforeEach(() => {
  rmSync(h.root, { recursive: true, force: true });
  mkdirSync(join(dataDir(), "sources"), { recursive: true });
  writeFileSync(join(dataDir(), "sources", "_manifest.json"), JSON.stringify({ total: 100, duplicatesDropped: 3, lifecycle: { continued: 90, added: 7, sold: 1, reactivated: 0 } }));
  writeFileSync(join(dataDir(), "listings.json"), "[]");
});
afterEach(() => { rmSync(h.root, { recursive: true, force: true }); });

describe("a clean run", () => {
  it("succeeds every stage, the build stages after the collectors, in the order of the plan", async () => {
    const result = await refresh([], {
      "data-build": [{ out: "Discovered 7 new\n" }],
      "web-data": [{ out: "Stage summary: published 100 homes\n" }],
    });
    expect(result.code).toBe(0);
    expect(result.exits).toEqual([]);

    const collectors = ["suumo", "athome", "roomspot", "ur", "nifty-soka", "nifty-koshigaya", "nifty-kawaguchi", "nifty-katsushika", "nifty-noda"];
    const build = ["nifty-import", "detail-enrich", "availability", "journal-compact", "data-build", "enrich", "web-data"];
    expect(result.calls.slice(0, collectors.length).sort()).toEqual([...collectors].sort());
    expect(result.calls.slice(collectors.length)).toEqual(build);
    // Stages that share nifty.json stay in order.
    const niftyOrder = result.calls.filter((id) => id.startsWith("nifty-") && id !== "nifty-import");
    expect(niftyOrder).toEqual(["nifty-soka", "nifty-koshigaya", "nifty-kawaguchi", "nifty-katsushika", "nifty-noda"]);

    const run = await latestRun();
    expect(run.status).toBe("success");
    expect(run.stages.map((s) => s.id).sort()).toEqual([...collectors, ...build, "suumo-parking"].sort());
    expect(run.stages.filter((s) => s.status !== "success").map((s) => [s.id, s.status])).toEqual([["suumo-parking", "skipped"]]);
    expect(run.stages.every((s) => s.status === "skipped" || s.attempts.length === 1)).toBe(true);
    expect(run.invocations).toEqual([expect.objectContaining({ resume: false })]);
    expect(run.beforeTotal).toBe(100);
    // Lines other scripts parse.
    expect(result.out).toContain(`${"Merge/deduplicate".padEnd(20)} 7 new`);
    expect(result.out).toContain(`${"Web payload".padEnd(20)} published 100 homes`);
    expect(stage(run, "data-build").discovered).toBe(7);
    expect(stage(run, "web-data").summary).toBe("published 100 homes");
    expect(run.netUniqueAdded).toBe(7);
    expect(result.out.find((line) => line.startsWith("\nDone: 100 total"))).toContain("3 source duplicates merged");
    expect(result.out.some((line) => /^Running 4 sources in parallel \(max 4\): suumo, athome, roomspot, ur/.test(line)
      || /^Running 5 sources in parallel/.test(line))).toBe(true);
    // The lock is released.
    expect(existsSync(REFRESH_LOCK_PATH)).toBe(false);
  });
});

describe("retrying a failed collector", () => {
  it("retries a recoverable collector once and the run succeeds", async () => {
    const result = await refresh(fast, { suumo: [{ exit: 1, err: "connection reset\n" }, {}] });
    expect(result.calls.filter((id) => id === "suumo")).toHaveLength(2);
    expect(result.out).toContain("SUUMO                retrying once");
    expect(result.code).toBe(0);
    const run = await latestRun();
    expect(run.status).toBe("success");
    expect(stage(run, "suumo").status).toBe("success");
    expect(stage(run, "suumo").attempts.map((a) => a.status)).toEqual(["failed", "success"]);
    // The retry comes after the other collectors, before the build.
    expect(result.calls.lastIndexOf("suumo")).toBeGreaterThan(result.calls.indexOf("ur"));
    expect(result.calls.lastIndexOf("suumo")).toBeLessThan(result.calls.indexOf("detail-enrich"));
  });

  it("does not retry a collector whose portal is paused", async () => {
    const result = await refresh(fast, { suumo: [{ exit: 1, err: "stopped\n" }] }, {
      pauses: async () => [{ host: "suumo.jp", until: "2099-01-01T00:00:00.000Z", reason: "HTTP 429" }],
    });
    expect(result.calls.filter((id) => id === "suumo")).toHaveLength(1);
    expect(result.out).toContain("SUUMO                not retried: suumo.jp is paused");
    expect(result.out.some((line) => line.startsWith("suumo.jp is paused until 2099-01-01"))).toBe(true);
    expect(result.code).toBe(2);
  });

  it("does not retry a refusal", async () => {
    const result = await refresh(fast, { athome: [{ exit: 1, err: "page.goto: HTTP 429 from www.athome.co.jp\n" }] });
    expect(result.calls.filter((id) => id === "athome")).toHaveLength(1);
    expect(result.out).toContain("AtHome               not retried: the portal refused");
    expect(result.code).toBe(2);
  });

  it("does not retry a failure that would repeat", async () => {
    const result = await refresh(fast, { ur: [{ exit: 1, err: "Refusing to overwrite 400 listings with 0\n" }] });
    expect(result.calls.filter((id) => id === "ur")).toHaveLength(1);
    expect(result.out).toContain("UR                   not retried: the failure would repeat");
    expect(result.code).toBe(2);
  });

  it("leaves the run partial after a second failure, still builds, and says what to resume", async () => {
    const result = await refresh(fast, { suumo: [{ exit: 1, err: "first\n" }, { exit: 1, err: "second\n" }] });
    expect(result.calls.filter((id) => id === "suumo")).toHaveLength(2);
    expect(result.calls).toContain("web-data");
    expect(result.code).toBe(2);
    expect(result.out).toContain("Resume needed: SUUMO — run `npm run refresh -- --resume`");
    expect(result.out.some((line) => line.startsWith("\nPartial: 100 total"))).toBe(true);
    const run = await latestRun();
    expect(run.status).toBe("partial");
    expect(stage(run, "suumo")).toMatchObject({ status: "failed", exitCode: 1, detail: "second" });
    expect(stage(run, "suumo").attempts).toHaveLength(2);
  });
});

describe("a failing build stage", () => {
  it("stops before the stages after a mandatory failure", async () => {
    const result = await refresh(fast, { "data-build": [{ exit: 1, err: "merge broke\n" }] });
    expect(result.calls.at(-1)).toBe("data-build");
    expect(result.calls).toContain("journal-compact");
    expect(result.calls).not.toContain("enrich");
    expect(result.calls).not.toContain("web-data");
    expect(result.code).toBe(1);
    expect(result.err).toContain("Refresh stopped; resume from the failed stage with `npm run refresh -- --resume`.");
    const run = await latestRun();
    expect(run.status).toBe("failed");
    expect(stage(run, "data-build").status).toBe("failed");
    expect(stage(run, "enrich").status).toBe("pending");
    expect(stage(run, "web-data").status).toBe("pending");
    expect(existsSync(REFRESH_LOCK_PATH)).toBe(false);
  });

  it("publishes the web data after enrich exits 2, and ends partial", async () => {
    const result = await refresh(fast, { enrich: [{ exit: 2, err: "geocoder failed for 4 addresses\n" }] });
    expect(result.calls.slice(-2)).toEqual(["enrich", "web-data"]);
    expect(result.out.some((line) => line.startsWith("Geocode/enrich       INCOMPLETE (output written)"))).toBe(true);
    expect(result.code).toBe(2);
    expect(result.out).toContain("Resume needed: Geocode/enrich — run `npm run refresh -- --resume`");
    const run = await latestRun();
    expect(run.status).toBe("partial");
    expect(stage(run, "enrich")).toMatchObject({ status: "failed", exitCode: 2 });
    expect(stage(run, "web-data").status).toBe("success");
  });

  it("stops after enrich exits with a code other than 2", async () => {
    const result = await refresh(fast, { enrich: [{ exit: 3 }] });
    expect(result.calls).not.toContain("web-data");
    expect(result.code).toBe(1);
  });
});

describe("--resume", () => {
  it("reruns only the failed collector and what depends on it", async () => {
    const first = await refresh(fast, { suumo: [{ exit: 1, err: "down\n" }] });
    expect(first.code).toBe(2);
    const runId = (await latestRun()).id;

    const second = await refresh(["--resume", ...fast]);
    expect(second.out).toContain(`Resuming run ${runId} (incremental)`);
    expect(second.calls).toEqual(["suumo", "detail-enrich", "data-build", "enrich", "web-data"]);
    expect(second.code).toBe(0);

    const ledger = await readRefreshLedger();
    expect(ledger.runs).toHaveLength(1);
    const run = ledger.runs[0];
    expect(run.id).toBe(runId);
    expect(run.status).toBe("success");
    expect(run.invocations.map((i) => i.resume)).toEqual([false, true]);
    // Reused stages keep the one attempt they had; the failed one gains a third.
    expect(stage(run, "athome").attempts).toHaveLength(1);
    expect(stage(run, "availability").attempts).toHaveLength(1);
    expect(stage(run, "journal-compact").attempts).toHaveLength(1);
    expect(stage(run, "suumo").attempts.map((a) => a.status)).toEqual(["failed", "failed", "success"]);
    expect(stage(run, "data-build").attempts).toHaveLength(2);
  });

  it("continues from the stage that stopped the run", async () => {
    await refresh(fast, { "data-build": [{ exit: 1 }] });
    const second = await refresh(["--resume", ...fast]);
    expect(second.calls).toEqual(["data-build", "enrich", "web-data"]);
    expect(second.code).toBe(0);
    expect((await latestRun()).status).toBe("success");
  });

  it("refuses when there is nothing to resume", async () => {
    await refresh(fast);
    const result = await refresh(["--resume", ...fast]);
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("There is no incomplete refresh run to resume.");
    expect(result.calls).toEqual([]);
    expect(existsSync(REFRESH_LOCK_PATH)).toBe(false);
  });
});

describe("per-attempt logs", () => {
  it("keeps every attempt's full output and records its path in the ledger", async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const result = await refresh(fast, { suumo: [{ exit: 1, out: lines, err: "boom\n" }, { out: "recovered\n" }] });
    expect(result.code).toBe(0);
    const run = await latestRun();
    const [first, second] = stage(run, "suumo").attempts;
    expect(first.log).toBe(`data/.refresh-logs/${run.id}/suumo-1.log`);
    expect(second.log).toBe(`data/.refresh-logs/${run.id}/suumo-2.log`);
    expect(stage(run, "suumo").log).toBe(second.log);

    const firstLog = readFileSync(join(h.root, first.log!), "utf8");
    expect(firstLog).toContain(`# SUUMO (suumo), attempt 1 of run ${run.id}`);
    expect(firstLog).toContain("line 0\n");
    expect(firstLog).toContain("line 399\n");
    expect(firstLog).toContain("boom");
    expect(firstLog).toMatch(/# exit code 1 after \d+ s, /);
    // The ledger keeps only the tail; the log has the rest.
    expect(first.detail?.length).toBeLessThanOrEqual(500);
    expect(first.detail).not.toContain("line 0 ");
    const secondLog = readFileSync(join(h.root, second.log!), "utf8");
    expect(secondLog).toContain("recovered");
    expect(secondLog).toContain("# exit code 0");
    // The failure line names the log.
    expect(result.out.some((line) => line.startsWith("SUUMO                FAILED (saved snapshot retained)") && line.endsWith(`full output: ${first.log}`))).toBe(true);
  });

  it("writes a log for every stage that ran", async () => {
    await refresh(fast);
    const run = await latestRun();
    for (const s of run.stages.filter((s) => s.status === "success")) {
      expect(existsSync(join(h.root, s.log!))).toBe(true);
    }
    expect(stage(run, "suumo-parking").log).toBeUndefined();
  });
});

describe("stopping", () => {
  const hangers = ["suumo", "athome", "ur"];
  /** A stage that starts a child of its own, records both pids, and runs until killed. */
  const hang = (id: string) =>
    `const {spawn}=require("child_process"),fs=require("fs");` +
    `const g=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});` +
    `fs.writeFileSync(${JSON.stringify(join(h.root, `${id}.pids`))},process.pid+","+g.pid);setInterval(()=>{},1000);`;

  it.each(["SIGINT", "SIGTERM"] as const)("%s kills the running stages' process groups, checkpoints the run and releases the lock", async (signal) => {
    const processes = new StageProcesses();
    const handlers = new Map<string, () => void>();
    const exits: number[] = [];
    const calls: string[] = [];
    const errors: string[] = [];
    void runRefresh(fast, {
      stageProcesses: processes,
      stageCommand: (definition) => (calls.push(definition.id), node(hangers.includes(definition.id) ? hang(definition.id) : behave({}))),
      logger: { log: () => undefined, warn: () => undefined, error: (...a) => void errors.push(a.join(" ")) },
      env: { ...process.env, PLAYWRIGHT_CDP_URL: "http://127.0.0.1:1" },
      pauses: async () => [],
      onSignal: (name, handler) => void handlers.set(name, handler),
      exit: (c) => void exits.push(c),
      availabilityPageLoads: () => 5,
    });
    await until(() => hangers.every((id) => existsSync(join(h.root, `${id}.pids`))));
    const pids = hangers.flatMap((id) => readFileSync(join(h.root, `${id}.pids`), "utf8").split(",").map(Number));
    expect(pids).toHaveLength(6);
    expect(pids.every(alive)).toBe(true);
    expect(existsSync(REFRESH_LOCK_PATH)).toBe(true);
    expect([...handlers.keys()].sort()).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);

    handlers.get(signal)!();
    await until(() => exits.length > 0);

    expect(exits).toEqual([130]);
    // Both stages' npm-equivalents and their descendants are gone.
    await until(() => pids.every((pid) => !alive(pid)));
    expect(processes.count).toBe(0);
    expect(existsSync(REFRESH_LOCK_PATH)).toBe(false);
    expect(errors.join("\n")).toContain("Stopped 3 running stage(s).");
    expect(errors.join("\n")).toContain(`Refresh interrupted by ${signal}; checkpoint saved.`);

    const run = await latestRun();
    expect(run.status).toBe("interrupted");
    for (const id of hangers) {
      expect(stage(run, id)).toMatchObject({ status: "failed", detail: "Interrupted before the stage reported completion" });
      expect(stage(run, id).attempts[0]).toMatchObject({ status: "failed", exitCode: null });
    }
    // Nothing after the lane started, and a second signal does nothing more.
    expect(calls).not.toContain("detail-enrich");
    handlers.get(signal)!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(exits).toEqual([130]);

    // The checkpoint resumes: every stage the interrupt cut short, and everything after them, runs again.
    const resumed = await refresh(["--resume", ...fast]);
    expect(resumed.code).toBe(0);
    expect(resumed.calls.slice(0, 3).sort()).toEqual([...hangers].sort());
    expect(resumed.calls.slice(3)).toEqual(["detail-enrich", "availability", "journal-compact", "data-build", "enrich", "web-data"]);
    expect((await latestRun()).status).toBe("success");
  });
});

describe("--prepare", () => {
  it("writes a partial checkpoint and runs nothing", async () => {
    const result = await refresh(["--prepare", ...fast]);
    expect(result.calls).toEqual([]);
    expect(result.code).toBe(0);
    expect((await latestRun()).status).toBe("partial");
    expect(result.out).toContain("Checkpoint prepared for native-browser captures; no collectors or builds executed.");
    expect(existsSync(REFRESH_LOCK_PATH)).toBe(false);
  });
});

describe("the refresh lock", () => {
  it("refuses while a live process holds it, and leaves the lock alone", async () => {
    const held = JSON.stringify({ pid: process.pid, startedAt: "2026-01-01T00:00:00.000Z" }) + "\n";
    writeFileSync(REFRESH_LOCK_PATH, held);
    const result = await refresh(fast);
    expect(result.code).toBe(1);
    expect(result.exits).toEqual([1]);
    expect(result.err.join("\n")).toContain(`Refresh already running as PID ${process.pid} since 2026-01-01T00:00:00.000Z`);
    expect(result.calls).toEqual([]);
    expect(readFileSync(REFRESH_LOCK_PATH, "utf8")).toBe(held);
    expect(existsSync(join(dataDir(), "refresh-runs.json"))).toBe(false);
  });

  it("takes over a lock left by a process that has died", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    expect(alive(dead)).toBe(false);
    writeFileSync(REFRESH_LOCK_PATH, JSON.stringify({ pid: dead, startedAt: "2026-01-01T00:00:00.000Z" }) + "\n");
    const result = await refresh(fast);
    expect(result.code).toBe(0);
    expect(result.calls).toContain("web-data");
    expect(existsSync(REFRESH_LOCK_PATH)).toBe(false);
  });

  it("holds the lock for the whole run", async () => {
    let held: boolean | undefined;
    await refresh(fast, {}, { script: (id) => { if (id === "web-data") held = existsSync(REFRESH_LOCK_PATH); return undefined; } });
    expect(held).toBe(true);
  });
});

describe("--concurrency", () => {
  const sources = ["suumo", "athome", "ur"];

  it("--concurrency 1 runs the sources one at a time, in order", async () => {
    const events = join(h.root, "events.log");
    const result = await refresh(["--concurrency", "1", ...fast], {}, {
      script: (id) => sources.includes(id)
        ? `const fs=require("fs");fs.appendFileSync(${JSON.stringify(events)},"${id}:start\\n");${pause(60)}fs.appendFileSync(${JSON.stringify(events)},"${id}:end\\n");`
        : behave({}),
    });
    expect(result.code).toBe(0);
    expect(readFileSync(events, "utf8").trim().split("\n")).toEqual(sources.flatMap((id) => [`${id}:start`, `${id}:end`]));
    expect(result.out.some((line) => line.startsWith("Running "))).toBe(false);
  });

  it("the default runs the sources together", async () => {
    // Each source waits until all three have started; this finishes only if they run at once.
    const dir = join(h.root, "barrier");
    mkdirSync(dir);
    const result = await refresh(fast, {}, {
      script: (id) => sources.includes(id)
        ? `const fs=require("fs");const D=${JSON.stringify(dir)};fs.writeFileSync(D+"/start-${id}","");const t=Date.now();` +
          `while(fs.readdirSync(D).filter(f=>f.startsWith("start-")).length<3&&Date.now()-t<8000){${pause(10)}}` +
          `fs.writeFileSync(D+"/seen-${id}",String(fs.readdirSync(D).filter(f=>f.startsWith("start-")).length));`
        : behave({}),
    });
    expect(result.code).toBe(0);
    expect(sources.map((id) => readFileSync(join(dir, `seen-${id}`), "utf8"))).toEqual(["3", "3", "3"]);
    expect(result.out).toContain("Running 3 sources in parallel (max 4): suumo, athome, ur");
  });
});

describe("--plan", () => {
  const tree = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? tree(join(dir, entry.name)).map((p) => `${entry.name}/${p}`) : [entry.name]).sort();

  it("prints the plan and writes nothing", async () => {
    const before = tree(h.root);
    const result = await refresh(["--plan"]);
    expect(result.code).toBe(0);
    expect(result.exits).toEqual([0]);
    expect(result.calls).toEqual([]);
    expect(result.out[0]).toMatch(/^Offline plan · newest-first until 2 all-known pages \(emergency ceiling \d+\/city\/source\) · <=10 detail pages per portal · <=5 availability page loads$/);
    expect(result.out).toContain("suumo                RUN");
    expect(result.out).toContain("suumo-parking        REUSE / DISABLED");
    expect(result.out).toContain("web-data             RUN");
    expect(tree(h.root)).toEqual(before);
    expect(existsSync(REFRESH_LOCK_PATH)).toBe(false);
  });

  it("--local-only marks the network stages as waiting", async () => {
    const result = await refresh(["--plan", "--local-only"]);
    expect(result.out).toContain("suumo                WAIT (native browser / network collector)");
    expect(result.out).toContain("data-build           RUN");
  });

  it("--resume --plan shows which stages a resume would reuse, still writing nothing", async () => {
    await refresh(fast, { suumo: [{ exit: 1 }] });
    const before = tree(h.root);
    const result = await refresh(["--plan", "--resume", ...fast]);
    expect(result.out).toContain("suumo                RUN");
    expect(result.out).toContain("athome               REUSE / DISABLED");
    expect(result.out).toContain("detail-enrich        RUN");
    expect(tree(h.root)).toEqual(before);
  });

  it("--resume --plan with nothing to resume is an error", async () => {
    await expect(refresh(["--plan", "--resume"])).rejects.toThrow("There is no incomplete refresh run to resume.");
  });
});
