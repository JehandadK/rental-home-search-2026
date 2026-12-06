import { beforeEach, describe, expect, it, vi } from "vitest";
import { NiftyBrowser } from "./niftyBrowser";

const bridge = vi.hoisted(() => ({ connect: vi.fn(), request: vi.fn(), close: vi.fn() }));
vi.mock("../shared/browserBridge", () => ({
  createBridge: () => ({ connect: bridge.connect, request: bridge.request, close: bridge.close }),
}));

const URL_1 = "https://myhome.nifty.com/rent/saitama/sokashi_ct/?sort=regDate-desc";
const notReady = { result: { exceptionDetails: { text: "Error: Nifty results not ready" } } };
const ready = { result: { result: { value: true } } };

/** A tab whose results table appears only after `loadsNeeded` loads; `status` is each load's HTTP status. */
function page(loadsNeeded: number, status: number | undefined = 200, title = "しばらくお待ちください") {
  let loads = 0;
  const methods: string[] = [];
  bridge.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    methods.push(method);
    if (method === "new_tab" || method === "navigate") { loads++; return { tab: { id: 7 }, httpStatus: status }; }
    if (method === "close_tab") return {};
    const expression = String(params.expression);
    if (expression.includes("result-bukken-table")) return loads >= loadsNeeded ? ready : notReady;
    if (expression.includes("document.title")) return { result: { result: { value: { url: "https://myhome.nifty.com/wait", title } } } };
    throw new Error(`unexpected expression ${expression}`);
  });
  return { methods, loads: () => loads };
}

beforeEach(() => { vi.resetAllMocks(); bridge.connect.mockResolvedValue(undefined); });

describe("Nifty browser", () => {
  it("opens the results page once when its table appears", async () => {
    const tab = page(1);
    await new NiftyBrowser().connect(URL_1);
    expect(tab.methods).toEqual(["new_tab", "evaluate"]);
  });

  it("loads the page once more when the results table does not appear", async () => {
    const tab = page(2);
    await new NiftyBrowser().connect(URL_1);
    expect(tab.methods).toEqual(["new_tab", "evaluate", "navigate", "evaluate"]);
    expect(bridge.request.mock.calls[2][1]).toMatchObject({ url: URL_1, tabId: 7 });
  });

  it("after one reload, says what the tab shows: URL, title and HTTP status", async () => {
    const tab = page(3);
    await expect(new NiftyBrowser().connect(URL_1)).rejects.toThrow(
      `Nifty results not ready after one reload: no results table at https://myhome.nifty.com/wait (requested ${URL_1}); title "しばらくお待ちください"; HTTP 200`);
    expect(tab.loads()).toBe(2);
  });

  it("never reloads a page the portal refused", async () => {
    for (const status of [403, 429]) {
      const tab = page(2, status, "Access Denied");
      await expect(new NiftyBrowser().connect(URL_1)).rejects.toThrow(`title "Access Denied"; HTTP ${status}`);
      expect(tab.loads()).toBe(1);
    }
  });

  it("does not reload for a failure other than the missing table", async () => {
    const tab = page(1);
    bridge.request.mockImplementation(async (method: string) => {
      tab.methods.push(method);
      return method === "new_tab" ? { tab: { id: 7 }, httpStatus: 200 } : { result: { exceptionDetails: { text: "Target page, context or browser has been closed" } } };
    });
    await expect(new NiftyBrowser().connect(URL_1)).rejects.toThrow("has been closed");
    expect(tab.methods.filter((method) => method === "navigate")).toEqual([]);
  });
});
