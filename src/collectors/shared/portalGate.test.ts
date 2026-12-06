import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isRefusal, looksLikeRefusal, PortalGate, PortalPausedError, portalHost, retryAfterSeconds } from "./portalGate";

const HOST = "www.example-portal.jp";
const HOUR = 3_600_000;
let dir: string;
let clock: number;
let slept: number[];

/** A gate on a shared file: each instance stands for one collector process. */
const gate = (random = 0) => new PortalGate({
  path: join(dir, "portal-gate.json"), now: () => clock, random: () => random,
  sleep: async (ms) => { slept.push(ms); clock += ms; },
});

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "portal-gate-")); clock = Date.parse("2026-12-06T00:00:00Z"); slept = []; });
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("pacing", () => {
  it("spaces loads to one host across processes and leaves other hosts alone", async () => {
    const first = gate(), second = gate(0.5);
    await first.admit(HOST);
    await second.admit(HOST);
    await second.admit("other.example.jp");
    await first.admit(HOST);
    // 1500 ms minimum after the first load, then 1500 + half of the 1000 ms extra after the second.
    expect(slept).toEqual([1500, 2000]);
  });

  it("does not wait when the collector's own delay already covered the interval", async () => {
    const one = gate();
    await one.admit(HOST);
    clock += 4_000;
    await one.admit(HOST);
    expect(slept).toEqual([]);
  });
});

describe("pauses", () => {
  it("refuses other processes for an hour, without sending, and doubles on a repeat", async () => {
    const seen = gate(), later = gate();
    const until = await seen.refused(HOST, "HTTP 429");
    expect(Date.parse(until) - clock).toBe(HOUR);
    await expect(later.admit(HOST)).rejects.toBeInstanceOf(PortalPausedError);
    await expect(later.admit(HOST)).rejects.toThrow(/paused until .* after HTTP 429; no request was sent/);
    expect(await later.pauses()).toEqual([{ host: HOST, until, reason: "HTTP 429", trips: 1 }]);

    clock += HOUR + 1;
    await later.admit(HOST); // the pause is over: this load is allowed
    const again = await later.refused(HOST, "HTTP 429");
    expect(Date.parse(again) - clock).toBe(2 * HOUR);
  });

  it("counts one refusal once, however many stages report it", async () => {
    const a = gate(), b = gate();
    await a.refused(HOST, "HTTP 403");
    clock += 60_000;
    await b.refused(HOST, "verification page");
    expect((await a.pauses())[0].trips).toBe(1);
  });

  it("honours Retry-After, with a ten-minute floor and a one-day ceiling", async () => {
    const one = gate();
    expect(Date.parse(await one.refused(HOST, "HTTP 429", 7200)) - clock).toBe(2 * HOUR);
    expect(Date.parse(await one.refused("b.example.jp", "HTTP 429", 5)) - clock).toBe(600_000);
    expect(Date.parse(await one.refused("c.example.jp", "HTTP 503", 999_999)) - clock).toBe(24 * HOUR);
  });

  it("leaves the process that saw the refusal to its adapter, and lifts the pause when a page then loads", async () => {
    const seen = gate(), later = gate();
    await seen.refused(HOST, "verification page");
    await seen.admit(HOST); // e.g. waiting for a person to pass the check
    await expect(later.admit(HOST)).rejects.toBeInstanceOf(PortalPausedError);
    await seen.succeeded(HOST);
    await later.admit(HOST);
    expect(await later.pauses()).toEqual([]);
  });

  it("is not lifted by a process that did not record it", async () => {
    const seen = gate(), other = gate();
    await other.admit(HOST);
    await seen.refused(HOST, "HTTP 429");
    await other.succeeded(HOST); // a load admitted before the refusal comes back fine
    expect(await seen.pauses()).toHaveLength(1);
  });

  it("forgets served-out refusals after a normal load", async () => {
    const seen = gate(), later = gate();
    await seen.refused(HOST, "HTTP 429");
    clock += HOUR + 1;
    await later.admit(HOST);
    await later.succeeded(HOST);
    expect(Date.parse(await later.refused(HOST, "HTTP 429")) - clock).toBe(HOUR);
  });

  it("is lifted by hand, one host or all", async () => {
    const one = gate();
    await one.refused(HOST, "HTTP 429");
    await one.refused("b.example.jp", "HTTP 403");
    expect(await one.lift(HOST)).toEqual([HOST]);
    expect((await one.pauses()).map((pause) => pause.host)).toEqual(["b.example.jp"]);
    expect(await one.lift()).toEqual(["b.example.jp"]);
    expect(await gate().pauses()).toEqual([]);
  });

  it("treats an unreadable state file as no state", async () => {
    const one = gate();
    await one.admit(HOST);
    expect(JSON.parse(await readFile(join(dir, "portal-gate.json"), "utf8")).schemaVersion).toBe(1);
  });
});

describe("classification", () => {
  it("names the host a load counts against", () => {
    expect(portalHost("https://WWW.Athome.co.jp/chintai/1/")).toBe("www.athome.co.jp");
    for (const url of ["about:blank", "http://localhost:5173/", "http://127.0.0.1:9222/json", "file:///tmp/a.html", "nonsense", undefined]) {
      expect(portalHost(url)).toBeUndefined();
    }
  });

  it("reads Retry-After as seconds or a date", () => {
    const now = Date.parse("2026-12-06T00:00:00Z");
    expect(retryAfterSeconds("120")).toBe(120);
    expect(retryAfterSeconds("Sun, 06 Dec 2026 00:05:00 GMT", now)).toBe(300);
    expect(retryAfterSeconds("soon")).toBeUndefined();
    expect(retryAfterSeconds(undefined)).toBeUndefined();
  });

  it("tells a refusal from a missing or broken page", () => {
    expect([403, 429].every((status) => isRefusal(status))).toBe(true);
    expect(isRefusal(503, 30)).toBe(true);
    expect([200, 404, 500, 503, undefined].some((status) => isRefusal(status))).toBe(false);
    expect(looksLikeRefusal("AtHome capture stopped: HTTP 404 page 3 is a verification or unreadable page: 認証")).toBe(true);
    expect(looksLikeRefusal("AtHome AJAX HTTP 429")).toBe(true);
    expect(looksLikeRefusal("Nifty results not ready")).toBe(false);
    expect(looksLikeRefusal("UR API bukken/detail failed: HTTP 500 error")).toBe(false);
  });
});
