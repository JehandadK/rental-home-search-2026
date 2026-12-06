/** Headed-browser Nifty collector adapter. */
import { createBridge } from "../shared/browserBridge";
import { isRefusal } from "../shared/portalGate";

interface Tab { id: number; title?: string; url?: string; tabFence?: string; incarnation?: string }
type Loaded = { tab: Tab; httpStatus?: number };

/** Thrown in-page when the results table does not appear in time. */
const NOT_READY = "Nifty results not ready";
/** Wait for required DOM, not analytics/advertisement page-load completion. */
const RESULTS_READY = `(async()=>{const end=Date.now()+20000;while(!document.querySelector('.result-bukken-table')){if(Date.now()>end)throw Error('${NOT_READY}');await new Promise(r=>setTimeout(r,200));}return true;})()`;
const PAGE_STATE = `({url:location.href,title:document.title})`;

export class NiftyBrowser {
  private bridge = createBridge();
  private tab?: Tab;
  private sessionId = `nifty-cli-${process.pid}`;

  /**
   * Opens the results page and waits for its table. When the table does not
   * appear the page is loaded once more (a stalled load is the common cause);
   * if it still does not, the error says what the tab is showing. A response
   * that refuses the client (HTTP 403/429) is never loaded again.
   */
  async connect(url: string): Promise<void> {
    await this.bridge.connect();
    let loaded = await this.bridge.request<Loaded>("new_tab", { url, active: false, wait: false, sessionId: this.sessionId, turn: 1 });
    this.tab = loaded.tab;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.evaluate(RESULTS_READY);
        return;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes(NOT_READY)) throw error;
        const refused = isRefusal(loaded.httpStatus);
        if (attempt === 1 && !refused) {
          // Through the bridge, so the portal gate paces it and a paused host refuses it.
          loaded = await this.bridge.request<Loaded>("navigate", {
            tabId: this.tab.id, tabFence: this.tab.tabFence, incarnation: this.tab.incarnation, url, wait: false, sessionId: this.sessionId,
          });
          this.tab = { ...this.tab, ...loaded.tab };
          continue;
        }
        const state = await this.evaluate<{ url?: string; title?: string }>(PAGE_STATE).catch(() => ({} as { url?: string; title?: string }));
        throw new Error(`${NOT_READY}${refused ? "" : " after one reload"}: no results table at ${state.url ?? url} (requested ${url}); `
          + `title "${(state.title ?? "unknown").slice(0, 120)}"; HTTP ${loaded.httpStatus ?? "status unknown"}`);
      }
    }
  }

  async evaluate<T>(expression: string): Promise<T> {
    if (!this.tab) throw new Error("No owned Nifty CLI tab");
    const result = await this.bridge.request<{ result?: { result?: { value?: T }; exceptionDetails?: { text?: string } } }>("evaluate", {
      tabId: this.tab.id, tabFence: this.tab.tabFence, incarnation: this.tab.incarnation, sessionId: this.sessionId, expression, awaitPromise: true,
    }, 35000);
    if (result.result?.exceptionDetails) throw new Error(result.result.exceptionDetails.text ?? "Nifty page error");
    const value = result.result?.result?.value;
    if (value === undefined) throw new Error("Nifty capture returned no value");
    return value;
  }

  async close(): Promise<void> {
    if (this.tab) await this.bridge.request("close_tab", { tabId: this.tab.id, tabFence: this.tab.tabFence, incarnation: this.tab.incarnation, sessionId: this.sessionId }, 5000).catch(() => undefined);
    this.tab = undefined; this.bridge.close();
  }
}
