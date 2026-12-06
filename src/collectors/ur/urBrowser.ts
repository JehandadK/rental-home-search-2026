/**
 * Headed-browser access to UR's API: one public UR page is loaded, then every
 * call is made from inside it with the page's own `ur.api.ajax` helper, the
 * way the page itself asks for vacancies. Nothing is requested from Node.
 */
import { createBridge, type BrowserBridge } from "../shared/browserBridge";
import type { FormField } from "./urApi";

interface BrowserTab { id: number }
type EvaluateResponse = { result?: { result?: { value?: unknown }; exceptionDetails?: { text?: string } } };

/** An API call that failed in the page (HTTP error, timeout), as opposed to an empty answer. */
export class UrApiError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

export interface UrApi {
  call(endpoint: string, params: readonly FormField[]): Promise<unknown>;
}

/** The tab is gone (closed by hand, crashed, navigated away from under the call), as opposed to UR failing. */
const tabLost = (error: unknown) => error instanceof Error
  && /Target (page, context or browser has been|closed)|Execution context was destroyed|Unknown tab/i.test(error.message);

export class UrBrowser implements UrApi {
  private tab?: BrowserTab;
  private pageUrl?: string;
  private reopened = false;

  /** `callTimeoutMs`: how long one API call may stay unanswered before it counts as "no answer" (status 0). */
  constructor(private readonly bridge: BrowserBridge = createBridge(), private readonly callTimeoutMs = 90_000) {}

  /** Loads a UR page that ships `ur.api` (any city list page does) and waits for it. */
  async open(pageUrl: string): Promise<void> {
    await this.bridge.connect();
    this.pageUrl = pageUrl;
    await this.load(pageUrl);
  }

  private async load(pageUrl: string): Promise<void> {
    const result = await this.bridge.request<{ tab: BrowserTab }>("new_tab", { url: pageUrl, wait: "domcontentloaded", timeoutMs: 60_000 });
    this.tab = result.tab;
    await this.evaluate(`(async () => {
      const deadline = Date.now() + 30000;
      while (!(window.ur && window.ur.api && typeof window.ur.api.ajax === 'function')) {
        if (Date.now() > deadline) throw new Error('UR page did not load ur.api');
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return true;
    })()`);
  }

  async call(endpoint: string, params: readonly FormField[]): Promise<unknown> {
    const expression = `new Promise((resolve) => {
      window.ur.api.ajax(${JSON.stringify(endpoint)}, ${JSON.stringify(params)})
        .done((data) => resolve({ ok: true, data }))
        .fail((xhr, status) => resolve({ ok: false, status: xhr && xhr.status, error: String(status) }));
    })`;
    type Answer = { ok: boolean; data?: unknown; status?: number; error?: string };
    let value: Answer;
    try { value = await this.answer(endpoint, expression) as Answer; } catch (error) {
      // A closed tab loses nothing UR-side: the page is loaded once more (through the portal gate,
      // so a paused host still refuses) and the call repeated. A second loss fails the sweep.
      if (this.reopened || !this.pageUrl || !tabLost(error)) throw error;
      this.reopened = true;
      this.tab = undefined;
      await this.load(this.pageUrl);
      value = await this.answer(endpoint, expression) as Answer;
    }
    if (!value?.ok) throw new UrApiError(`UR API ${endpoint} failed: HTTP ${value?.status ?? "?"} ${value?.error ?? ""}`.trim(), value?.status);
    return value.data ?? null;
  }

  async close(): Promise<void> {
    if (this.tab) await this.bridge.request("close_tab", { tabId: this.tab.id }, 5000).catch(() => undefined);
    this.tab = undefined;
    this.bridge.close();
  }

  /** One in-page call; a call the page never settles is reported as "no answer" rather than hanging the sweep. */
  private async answer(endpoint: string, expression: string): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.evaluate(expression),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new UrApiError(`UR API ${endpoint} gave no answer in ${Math.round(this.callTimeoutMs / 1000)} s`, 0)), this.callTimeoutMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  private async evaluate(expression: string): Promise<unknown> {
    if (!this.tab) throw new Error("UR browser is not open");
    const response = await this.bridge.request<EvaluateResponse>("evaluate", { tabId: this.tab.id, expression, awaitPromise: true }, 90_000);
    const failure = response.result?.exceptionDetails?.text;
    if (failure) throw new UrApiError(failure);
    return response.result?.result?.value;
  }
}
