import { describe, expect, it } from "vitest";
import type { BrowserBridge } from "../shared/browserBridge";
import { UrApiError, UrBrowser } from "./urBrowser";

const PAGE = "https://www.ur-net.go.jp/chintai/kanto/saitama/area/221.html";
type Evaluate = (tabId: number, expression: string) => unknown | Promise<unknown>;

/** A browser driver that opens tabs and answers in-page calls from `evaluate`; records every request. */
function fakeBridge(evaluate: Evaluate) {
  const requests: string[] = [];
  let tabs = 0;
  const bridge: BrowserBridge = {
    async connect() {},
    close() {},
    async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      requests.push(method === "new_tab" ? `new_tab ${String(params.url)}` : method);
      if (method === "new_tab") return { tab: { id: ++tabs } } as T;
      if (method === "close_tab") return {} as T;
      const expression = String(params.expression);
      // The wait for `ur.api` after a page load.
      if (expression.includes("did not load ur.api")) return { result: { result: { value: true } } } as T;
      try { return { result: { result: { value: await evaluate(Number(params.tabId), expression) } } } as T; }
      catch (error) { return { result: { exceptionDetails: { text: (error as Error).message } } } as T; }
    },
  };
  return { bridge, requests };
}

const CLOSED = "page.evaluate: Target page, context or browser has been closed";

describe("UR browser", () => {
  it("loads the page once more and repeats the call when the tab was closed", async () => {
    const { bridge, requests } = fakeBridge((tabId) => {
      if (tabId === 1) throw new Error(CLOSED);
      return { ok: true, data: [{ id: "x" }] };
    });
    const browser = new UrBrowser(bridge);
    await browser.open(PAGE);
    expect(await browser.call("bukken/detail/detail_room/", [])).toEqual([{ id: "x" }]);
    expect(requests.filter((request) => request.startsWith("new_tab"))).toEqual([`new_tab ${PAGE}`, `new_tab ${PAGE}`]);
  });

  it("reopens only once: a second closed tab fails the call", async () => {
    let closed = true;
    const { bridge, requests } = fakeBridge(() => {
      if (closed) throw new Error(CLOSED);
      return { ok: true, data: null };
    });
    const browser = new UrBrowser(bridge);
    await browser.open(PAGE);
    await expect(browser.call("a/", [])).rejects.toThrow("has been closed");
    expect(requests.filter((request) => request.startsWith("new_tab"))).toHaveLength(2);
    closed = false;
    expect(await browser.call("a/", [])).toBeNull();
    closed = true;
    await expect(browser.call("a/", [])).rejects.toThrow("has been closed");
    expect(requests.filter((request) => request.startsWith("new_tab"))).toHaveLength(2);
  });

  it("does not reopen for a UR failure, and reports its HTTP status", async () => {
    const { bridge, requests } = fakeBridge(() => ({ ok: false, status: 500, error: "error" }));
    const browser = new UrBrowser(bridge);
    await browser.open(PAGE);
    await expect(browser.call("a/", [])).rejects.toMatchObject({ status: 500 });
    expect(requests.filter((request) => request.startsWith("new_tab"))).toHaveLength(1);
  });

  it("reports a call the page never settles as no answer (status 0)", async () => {
    const { bridge } = fakeBridge(() => new Promise(() => undefined));
    const browser = new UrBrowser(bridge, 20);
    await browser.open(PAGE);
    const error: unknown = await browser.call("a/", []).catch((caught) => caught);
    expect(error).toBeInstanceOf(UrApiError);
    expect((error as UrApiError).status).toBe(0);
  });
});
