import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const URL_A = "https://www.example-portal.jp/list/";
let dir: string;

/** A fresh module graph stands for a fresh collector process on the same gate file. */
async function collectorProcess(answers: Array<{ httpStatus?: number; retryAfter?: string }>) {
  vi.resetModules();
  const { gated } = await import("./browserBridge");
  const request = vi.fn(async () => ({ tab: { id: 1 }, ...answers.shift() }));
  return { bridge: gated({ connect: async () => undefined, close: () => undefined, request: request as never }), request };
}

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "gated-bridge-")); 
  vi.stubEnv("PORTAL_GATE", "on");
  vi.stubEnv("PORTAL_GATE_PATH", join(dir, "portal-gate.json"));
  vi.stubEnv("PORTAL_MIN_INTERVAL_MS", "0");
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

describe("gated bridge", () => {
  it("sends nothing to a host another process was refused by", async () => {
    const first = await collectorProcess([{ httpStatus: 429, retryAfter: "1800" }]);
    await first.bridge.request("new_tab", { url: URL_A });

    const second = await collectorProcess([{ httpStatus: 200 }]);
    await expect(second.bridge.request("new_tab", { url: URL_A })).rejects.toThrow(/www\.example-portal\.jp is paused until .* after HTTP 429/);
    expect(second.request).not.toHaveBeenCalled();
    // Reading a tab that is already open, and other hosts, are not page loads to the paused host.
    await second.bridge.request("evaluate", { tabId: 1, expression: "1" });
    await second.bridge.request("navigate", { tabId: 1, url: "https://other.example.jp/" });
    expect(second.request).toHaveBeenCalledTimes(2);
  });

  it("lets the refused process carry on, and a normal page there lifts the pause", async () => {
    const first = await collectorProcess([{ httpStatus: 403 }, { httpStatus: 200 }]);
    await first.bridge.request("new_tab", { url: URL_A });
    await first.bridge.request("navigate", { tabId: 1, url: URL_A });

    const second = await collectorProcess([{ httpStatus: 200 }]);
    await second.bridge.request("new_tab", { url: URL_A });
    expect(second.request).toHaveBeenCalledTimes(1);
  });

  it("does not pause for a missing page or a server error", async () => {
    const first = await collectorProcess([{ httpStatus: 404 }, { httpStatus: 500 }, {}]);
    for (let i = 0; i < 3; i++) await first.bridge.request("navigate", { tabId: 1, url: URL_A });
    const second = await collectorProcess([{ httpStatus: 200 }]);
    await second.bridge.request("new_tab", { url: URL_A });
    expect(second.request).toHaveBeenCalledTimes(1);
  });
});
