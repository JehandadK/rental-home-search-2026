import { afterEach, describe, expect, it } from "vitest";
import type { EnrichedListing } from "../domain/types";
import { packListings } from "../domain/webPayload";
import { createApiHandler } from "./http/server";
import { handleMcpHttp } from "./mcp/http";
import { createWorkerRanker, rankerFor, type WorkerRanker, type WorkerRankerOptions } from "./ranking";
import { ApiError, createApiService, runRanking, type RankingInput } from "./service";
import { snapshotFromFiles, staticSnapshotSource, type Snapshot } from "./snapshot";

const listing = (id: string, rent: number): EnrichedListing => ({
  id, name: id, address: "埼玉県草加市", city: "Soka", rent, layout: "2LDK", sizeM2: 50, builtYear: 2010,
  stationWalkMin: 5, url: null, source: "athome", geocoded: true, lat: 35.8282, lon: 139.8033,
});

const snapshotOf = (listings: EnrichedListing[], revision = "rev-aaaaaaaaaaaa"): Snapshot => snapshotFromFiles(
  Buffer.from(JSON.stringify(packListings(listings))),
  Buffer.from(JSON.stringify({
    revision,
    cities: { records: [] },
    boundaries: { records: [] },
    places: { records: [{ id: "s1", name: "草加", category: "station", lat: 35.8277, lon: 139.8036 }] },
  })),
  new Date("2026-12-01T00:00:00.000Z"),
);

const NOW = new Date("2026-12-06T00:00:00.000Z");
const FIXTURE = new URL("./rankingWorker.fixture.ts", import.meta.url);
const plain: RankingInput = { op: "recommendations", body: { page: { limit: 2 } } };
const marked = (test: string): RankingInput => ({ op: "recommendations", body: { test, page: { limit: 2 } } });

let ranker: WorkerRanker | undefined;
const lines: string[] = [];
const start = (options: Partial<WorkerRankerOptions> = {}) =>
  (ranker = createWorkerRanker({ timeoutMs: 2_000, entry: FIXTURE, log: (line) => lines.push(line), ...options }));
afterEach(async () => {
  await ranker?.close();
  ranker = undefined;
  lines.length = 0;
});

/** The settled outcome, timed. */
const settle = async (work: Promise<object>) => {
  const started = Date.now();
  try {
    return { ok: true as const, body: (await work) as { dataRevision: string; results: { key: string }[] }, ms: Date.now() - started };
  } catch (error) {
    return { ok: false as const, error: error as Error, ms: Date.now() - started };
  }
};

const status = (error: Error | undefined) => (error instanceof ApiError ? error.status : null);

describe("rankings in a worker thread", () => {
  const data = snapshotOf([listing("a", 90_000), listing("b", 70_000), listing("c", 80_000)]);

  it("give the same answer as ranking in-process, from a copy built from the shared bytes", async () => {
    const worker = start();
    expect(data.files?.listings.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect(await worker.rank(data, plain, NOW)).toEqual(runRanking(data, plain, NOW));
    expect(worker.mode()).toBe("worker");
    expect(worker.stats()).toMatchObject({ started: 1, queued: 0, running: false });
    // A bad request is the worker's answer too, with its fields intact.
    const bad = await settle(worker.rank(data, { op: "recommendations", body: { weights: { stationn: 3 } } }, NOW));
    expect(bad.error).toBeInstanceOf(ApiError);
    expect(bad.error).toMatchObject({ status: 400, errors: [expect.objectContaining({ path: "weights.stationn", didYouMean: "station" })] });
  });

  it("stop a ranking at the deadline with a 504 on time, and the next ranking succeeds on a new worker", async () => {
    const worker = start({ timeoutMs: 500 });
    await worker.rank(data, plain, NOW);
    const first = worker.stats().threadId;
    const stalled = await settle(worker.rank(data, marked("stall"), NOW));
    expect(status(stalled.error)).toBe(504);
    expect(stalled.error?.message).toMatch(/longer than 500 ms and was stopped/);
    expect(stalled.ms).toBeGreaterThanOrEqual(490);
    expect(stalled.ms).toBeLessThan(900);
    expect(lines).toContain("ranking stopped after 500 ms; restarting the ranking worker");
    const next = await settle(worker.rank(data, plain, NOW));
    expect(next.ok).toBe(true);
    expect(worker.stats().started).toBe(2);
    expect(worker.stats().threadId).not.toBe(first);
  });

  it("leave the main thread free while one runs: timers keep firing", async () => {
    const worker = start({ timeoutMs: 600 });
    await worker.rank(data, plain, NOW);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const stalled = await settle(worker.rank(data, marked("stall"), NOW));
    clearInterval(timer);
    expect(status(stalled.error)).toBe(504);
    expect(ticks).toBeGreaterThanOrEqual(15);
  });

  it("run the requests queued behind a stopped worker on its replacement", async () => {
    const worker = start({ timeoutMs: 800 });
    await worker.rank(data, plain, NOW);
    const [stalled, second, third] = await Promise.all([
      settle(worker.rank(data, marked("stall"), NOW)),
      settle(worker.rank(data, plain, NOW)),
      settle(worker.rank(data, { op: "rankings", query: [["page.limit", "1"]] }, NOW)),
    ]);
    expect(status(stalled.error)).toBe(504);
    expect(second).toMatchObject({ ok: true });
    expect(third.ok && third.body.results).toHaveLength(1);
    expect(worker.stats()).toMatchObject({ started: 2, queued: 0, running: false });
  });

  it("answer 503 to a request that cannot start in time, and leave the running ranking alone", async () => {
    const worker = start({ timeoutMs: 2_000, maxWaitMs: 200 });
    await worker.rank(data, plain, NOW);
    const [slow, waiting] = await Promise.all([settle(worker.rank(data, marked("slow:700"), NOW)), settle(worker.rank(data, plain, NOW))]);
    expect(slow.ok).toBe(true);
    expect(status(waiting.error)).toBe(503);
    expect((waiting.error as ApiError).headers["Retry-After"]).toBe("1");
    expect(waiting.ms).toBeLessThan(500);
    expect(worker.stats().started).toBe(1);
  });

  it("refuse a request when too many are waiting", async () => {
    const worker = start({ maxQueued: 1 });
    await worker.rank(data, plain, NOW);
    const results = await Promise.all([marked("slow:300"), plain, plain].map((input) => settle(worker.rank(data, input, NOW))));
    expect(results.map((result) => result.ok || status(result.error))).toEqual([true, true, 503]);
  });

  it("survive a worker that crashes or exits: only the ranking it ran fails, and the next runs on a new one", async () => {
    const worker = start();
    await worker.rank(data, plain, NOW);
    for (const how of ["crash", "exit"]) {
      const failed = await settle(worker.rank(data, marked(how), NOW));
      expect(failed.ok, how).toBe(false);
      expect(failed.error, how).not.toBeInstanceOf(ApiError);
      expect(failed.error?.message, how).toMatch(how === "crash" ? /ranking worker failed: boom in the worker/ : /exited with code 7/);
      expect((await settle(worker.rank(data, plain, NOW))).ok, how).toBe(true);
    }
    expect(worker.stats().started).toBe(3);
    expect(lines.filter((line) => line.startsWith("ranking worker failed"))).toHaveLength(2);
  });

  it("load each new snapshot before ranking it, also one handed over ahead of any request", async () => {
    const worker = start();
    expect((await worker.rank(data, plain, NOW)) as { dataRevision: string }).toMatchObject({ dataRevision: data.dataRevision });
    const next = snapshotOf([listing("d", 60_000), listing("e", 65_000)], "rev-bbbbbbbbbbbb");
    const ranked = await settle(worker.rank(next, plain, NOW));
    expect(ranked.ok && ranked.body.dataRevision).toBe(next.dataRevision);
    expect(ranked.ok && ranked.body.results.map((home) => home.key)).toEqual(["d", "e"]);
    const third = snapshotOf([listing("f", 50_000)], "rev-cccccccccccc");
    worker.prepare(third);
    await expect.poll(() => lines.some((line) => line.includes(`holds ${third.dataRevision}`))).toBe(true);
    expect(((await worker.rank(third, plain, NOW)) as { results: unknown[] }).results).toHaveLength(1);
    expect(worker.stats().started).toBe(1);
  });

  it("fall back to in-process, saying the deadline is off, when the worker cannot start at all", async () => {
    const worker = start({ entry: new URL("./no-such-worker.ts", import.meta.url), timeoutMs: 50 });
    expect(await worker.rank(data, plain, NOW)).toEqual(runRanking(data, plain, NOW));
    expect(worker.mode()).toBe("in-process");
    expect(lines.join("\n")).toMatch(/could not start .*ranking in-process, so the 50 ms deadline is not enforced/);
    // In-process, nothing stops a ranking: the fixture's markers are never seen and the request simply runs.
    expect((await settle(worker.rank(data, { op: "recommendations", body: {} }, NOW))).ok).toBe(true);
  });

  it("rank in-process when the config turns workers off, or for a snapshot with no shared bytes", async () => {
    const logged: string[] = [];
    const off = rankerFor({ rankWorker: false, rankTimeoutMs: 50 }, (line) => logged.push(line));
    expect(off.mode()).toBe("in-process");
    expect(logged[0]).toMatch(/no ranking deadline/);
    expect(await off.rank(data, plain, NOW)).toEqual(runRanking(data, plain, NOW));
    const worker = start();
    const inMemory: Snapshot = { ...data, files: undefined };
    expect(await worker.rank(inMemory, plain, NOW)).toEqual(runRanking(data, plain, NOW));
    expect(worker.stats().started).toBe(0);
  });
});

describe("the ranking deadline through the transports", () => {
  const data = snapshotOf([listing("a", 90_000), listing("b", 70_000)]);
  const service = (worker: WorkerRanker) => createApiService(staticSnapshotSource(data), { ranker: worker, now: () => NOW });

  it("REST answers 504 as a problem, and health answers while the ranking runs", async () => {
    const worker = start({ timeoutMs: 500 });
    const handle = createApiHandler({ service: service(worker), docs: new Map(), rateLimitPerMinute: 0 });
    const ask = (method: string, url: string, body?: unknown) => handle({
      method, url, headers: { host: "localhost", "content-type": "application/json" }, remoteAddress: "127.0.0.1",
      body: async () => Buffer.from(body === undefined ? "" : JSON.stringify(body)),
    });
    expect((await ask("POST", "/v1/recommendations", {})).status).toBe(200);
    const stalled = ask("POST", "/v1/recommendations", { test: "stall" });
    const health = await ask("GET", "/v1/health");
    expect(health.status).toBe(200);
    const answer = await stalled;
    expect(answer.status).toBe(504);
    expect(answer.headers["Content-Type"]).toBe("application/problem+json; charset=utf-8");
    expect(JSON.parse(answer.body.toString())).toMatchObject({ status: 504, title: "Ranking timed out", instance: "/v1/recommendations" });
    expect((await ask("POST", "/v1/recommendations", {})).status).toBe(200);
  });

  it("MCP answers a tool whose ranking overran with HTTP 504", async () => {
    const worker = start({ timeoutMs: 500 });
    const call = (args: object) => handleMcpHttp(service(worker), {
      url: "/v1/mcp",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rank_homes", arguments: args } },
    });
    const started = Date.now();
    const answer = await call({ test: "stall" });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(answer.status).toBe(504);
    expect(JSON.parse(answer.body)).toMatchObject({ error: { code: -32001, message: expect.stringContaining("deadline") } });
    const next = await call({});
    expect(next.status).toBe(200);
    expect(JSON.parse(next.body).result.isError).toBeFalsy();
  });
});
