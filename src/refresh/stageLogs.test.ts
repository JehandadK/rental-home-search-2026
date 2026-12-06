import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REFRESH_LOG_DIR, detailFrom, ledgerLogPath, openStageLog, pruneStageLogs, stageLogPath } from "./stageLogs";
import { collectorHost, retryDecision } from "./refreshPlan";

describe("refresh stage logs", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "stage-logs-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("keeps the whole output of an attempt, in the order it arrived", async () => {
    const path = stageLogPath("2026-12-04T10-10-00-000Z-abcd1234", "nifty-soka", 2, root);
    expect(path).toBe(join(root, "2026-12-04T10-10-00-000Z-abcd1234", "nifty-soka-2.log"));
    const log = await openStageLog(path, ["stage nifty-soka, attempt 2", "npm run crawl:nifty"]);
    const lines = Array.from({ length: 40 }, (_, n) => `line ${n}\n`);
    for (const line of lines) log.write(line);
    log.write(Buffer.from("the cause, far above the last three lines\n"));
    await log.close("exit code 2 after 12 s");
    const text = await readFile(path, "utf8");
    expect(text).toBe(`# stage nifty-soka, attempt 2\n# npm run crawl:nifty\n\n${lines.join("")}the cause, far above the last three lines\n\n# exit code 2 after 12 s\n`);
  });

  it("is recorded in the ledger relative to the repository, under the ignored log directory", () => {
    expect(ledgerLogPath(stageLogPath("2026-12-04T10-10-00-000Z-abcd1234", "ur", 1))).toBe("data/.refresh-logs/2026-12-04T10-10-00-000Z-abcd1234/ur-1.log");
    expect(stageLogPath("../x", "a/b", 1).startsWith(REFRESH_LOG_DIR)).toBe(true);
  });

  it("keeps the newest runs' logs and nothing that is not a run directory", async () => {
    for (const day of ["01", "02", "03", "04"]) {
      await mkdir(join(root, `2026-12-${day}T00-00-00-000Z-aaaaaaaa`), { recursive: true });
      await writeFile(join(root, `2026-12-${day}T00-00-00-000Z-aaaaaaaa`, "ur-1.log"), "x");
    }
    await mkdir(join(root, "notes"));
    await writeFile(join(root, "README"), "x");
    expect(await pruneStageLogs(2, root)).toEqual(["2026-12-01T00-00-00-000Z-aaaaaaaa", "2026-12-02T00-00-00-000Z-aaaaaaaa"]);
    expect((await readdir(root)).sort()).toEqual(["2026-12-03T00-00-00-000Z-aaaaaaaa", "2026-12-04T00-00-00-000Z-aaaaaaaa", "README", "notes"]);
    expect(await pruneStageLogs(2, join(root, "absent"))).toEqual([]);
  });

  it("summarises a failure as its last three lines", () => {
    expect(detailFrom("a\n\nb\nc\nd\n")).toBe("b c d");
    expect(detailFrom("x".repeat(900))).toHaveLength(500);
  });
});

describe("retrying a failed collector stage", () => {
  const none = new Set<string>();

  it("retries a transient failure once the lane is done", () => {
    expect(retryDecision("roomspot", "RoomSpot capture stopped on page 3: TypeError: Failed to fetch", none)).toEqual({ retry: true });
    expect(retryDecision("ur", "page.evaluate: Target page, context or browser has been closed", none)).toEqual({ retry: true });
    expect(retryDecision("nifty-soka", "Nifty stopped (validated progress retained): Nifty results not ready", none)).toEqual({ retry: true });
    // An unrecognised page once is not a redesign: Nifty Koshigaya, 2026-12-06, loaded on the next try.
    const unrecognised = "Nifty stopped (validated progress retained): Unrecognized nifty results; not evidence of an empty market";
    expect(retryDecision("nifty-koshigaya", unrecognised, none)).toEqual({ retry: true });
    expect(retryDecision("nifty-koshigaya", unrecognised, new Set(["myhome.nifty.com"]))).toEqual({ retry: false, reason: "myhome.nifty.com is paused" });
  });

  it("never retries a stage whose portal is paused or refused", () => {
    expect(retryDecision("suumo", "net::ERR_CONNECTION_RESET", new Set(["suumo.jp"]))).toEqual({ retry: false, reason: "suumo.jp is paused" });
    expect(retryDecision("nifty-koshigaya", "timeout", new Set(["myhome.nifty.com"]))).toMatchObject({ retry: false });
    expect(retryDecision("athome", "AtHome answered HTTP 403", none)).toEqual({ retry: false, reason: "the portal refused" });
    expect(retryDecision("athome", "www.athome.co.jp is paused until 2026-12-04T12:00:00.000Z after HTTP 429; no request was sent.", none)).toMatchObject({ retry: false });
    // Another portal's pause does not hold this one back.
    expect(retryDecision("roomspot", "Failed to fetch", new Set(["suumo.jp"]))).toEqual({ retry: true });
  });

  it("does not repeat a failure that would repeat, or a stage that is not a collector", () => {
    expect(retryDecision("ur", "Refusing to overwrite ur: 3 listings is a 90% drop from 30.", none)).toEqual({ retry: false, reason: "the failure would repeat" });
    expect(retryDecision("nifty-soka", "Nifty stopped: 40 result cards were present but none parsed", none)).toMatchObject({ retry: false });
    expect(retryDecision("detail-enrich", "timeout", none)).toEqual({ retry: false, reason: "not a portal collector" });
    expect(retryDecision("data-build", "boom", none)).toMatchObject({ retry: false });
  });

  it("knows each collector's portal host", () => {
    expect(["suumo", "athome", "roomspot", "ur", "nifty-soka", "enrich"].map(collectorHost))
      .toEqual(["suumo.jp", "www.athome.co.jp", "www.roomspot.net", "www.ur-net.go.jp", "myhome.nifty.com", undefined]);
  });
});
