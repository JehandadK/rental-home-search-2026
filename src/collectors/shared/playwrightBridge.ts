/**
 * The browser driver for every portal collector: a locally launched Playwright
 * Chromium. Speaks only the four requests the portal browser adapters use
 * (new_tab, navigate, evaluate, close_tab).
 *
 * Headed by default because Nifty and AtHome
 * serve a wait/verification page to headless Chromium; PLAYWRIGHT_HEADLESS=1 opts out.
 * PLAYWRIGHT_USER_DATA_DIR keeps cookies between runs, so a portal's human
 * verification passed once by hand in the headed window is reused. It is never
 * automated or bypassed here. PLAYWRIGHT_CDP_URL attaches to the shared browser
 * (sharedBrowser.ts) instead: the collector opens its own tabs in that one window
 * and profile, and closing it closes only those tabs. playwright-core is resolved from PLAYWRIGHT_CORE_PATH, then node resolution, then a global
 * `playwright-cli` or `playwright-core` install (macOS, Linux and Windows locations).
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { BrowserUnavailableError } from "./browserErrors";

// playwright-core is resolved at runtime (not a project dependency), so type only what is used.
interface Page {
  goto(url: string, options: { waitUntil: "load" | "domcontentloaded" | "commit"; timeout: number }): Promise<{ status(): number; headers?(): Record<string, string> } | null>;
  evaluate(expression: string): Promise<unknown>;
  url(): string;
  close(): Promise<void>;
}
interface BrowserContext { newPage(): Promise<Page>; on?(event: "close", listener: () => void): unknown }
interface Browser { newContext(options: Record<string, unknown>): Promise<BrowserContext>; close(): Promise<void> }
interface AttachedBrowser { contexts(): BrowserContext[]; close(): Promise<void> }
export interface LaunchOptions {
  headless: boolean; executablePath?: string; locale?: string; timezoneId?: string; args?: string[];
  handleSIGINT?: boolean; handleSIGTERM?: boolean; handleSIGHUP?: boolean;
}
interface PlaywrightCore {
  chromium: {
    launch(options: LaunchOptions): Promise<Browser>;
    launchPersistentContext(userDataDir: string, options: LaunchOptions): Promise<BrowserContext & { close(): Promise<void> }>;
    connectOverCDP(endpointURL: string): Promise<AttachedBrowser>;
  };
}

/**
 * Where a globally installed playwright-core may live: `@playwright/cli` brings its own copy.
 * Homebrew (Apple silicon, Intel), the usual Linux prefixes, and npm's global directory on Windows.
 */
export function globalPlaywrightCores(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = platform === "win32"
    ? [env.APPDATA ? join(env.APPDATA, "npm", "node_modules") : undefined]
    : ["/opt/homebrew/lib/node_modules", "/usr/local/lib/node_modules", "/usr/lib/node_modules"];
  return roots.filter((root): root is string => Boolean(root))
    .flatMap((root) => [join(root, "@playwright", "cli", "node_modules", "playwright-core"), join(root, "playwright-core")]);
}

export function loadPlaywright(): PlaywrightCore {
  const load = createRequire(import.meta.url);
  const candidates = [process.env.PLAYWRIGHT_CORE_PATH, "playwright-core", ...globalPlaywrightCores()].filter((path): path is string => Boolean(path));
  for (const path of candidates) {
    try { return load(path); } catch { /* try next */ }
  }
  throw new Error("playwright-core not found. Set PLAYWRIGHT_CORE_PATH, add playwright-core to the project, or install playwright-cli globally.");
}

/** The platform facts `cachedChromium` depends on; injected in tests. */
export interface BrowserCacheHost {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
}

/** Playwright's browser cache: `PLAYWRIGHT_BROWSERS_PATH`, else the per-platform default. */
export function playwrightCacheDir(host: BrowserCacheHost): string | undefined {
  const override = host.env.PLAYWRIGHT_BROWSERS_PATH;
  // "0" means "inside node_modules", which is not a cache this fallback can search.
  if (override) return override === "0" ? undefined : override;
  if (host.platform === "darwin") return join(host.home, "Library", "Caches", "ms-playwright");
  if (host.platform === "win32") return join(host.env.LOCALAPPDATA ?? join(host.home, "AppData", "Local"), "ms-playwright");
  return join(host.env.XDG_CACHE_HOME ?? join(host.home, ".cache"), "ms-playwright");
}

/**
 * Where a Chromium revision keeps its executable, relative to its cache directory. The folder
 * names changed when Playwright moved to Chrome for Testing builds, so both generations are listed.
 */
function chromiumExecutables(platform: NodeJS.Platform, headless: boolean): string[][] {
  if (platform === "darwin") {
    return headless
      ? [["chrome-headless-shell-mac-arm64", "chrome-headless-shell"], ["chrome-headless-shell-mac-x64", "chrome-headless-shell"], ["chrome-mac", "headless_shell"]]
      : [["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
         ["chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
         ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"]];
  }
  if (platform === "win32") {
    return headless
      ? [["chrome-headless-shell-win64", "chrome-headless-shell.exe"], ["chrome-win", "headless_shell.exe"]]
      : [["chrome-win64", "chrome.exe"], ["chrome-win", "chrome.exe"]];
  }
  return headless
    ? [["chrome-headless-shell-linux64", "chrome-headless-shell"], ["chrome-headless-shell-linux-arm64", "chrome-headless-shell"], ["chrome-linux", "headless_shell"]]
    : [["chrome-linux64", "chrome"], ["chrome-linux-arm64", "chrome"], ["chrome-linux", "chrome"]];
}

/**
 * The globally installed playwright-core often wants a newer browser revision
 * than the one already cached. Use PLAYWRIGHT_EXECUTABLE_PATH, else the newest
 * cached Chromium, rather than downloading a browser.
 */
export function cachedChromium(headless: boolean, host: BrowserCacheHost = { platform: process.platform, home: homedir(), env: process.env }): string | undefined {
  const root = playwrightCacheDir(host);
  if (!root || !existsSync(root)) return undefined;
  const prefix = headless ? "chromium_headless_shell-" : "chromium-";
  const dirs = readdirSync(root).filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
    .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
  for (const dir of dirs) {
    const found = chromiumExecutables(host.platform, headless).map((parts) => join(root, dir, ...parts)).find(existsSync);
    if (found) return found;
  }
  return undefined;
}

export class PlaywrightBridge {
  private browser?: Browser;
  private persistent?: BrowserContext & { close(): Promise<void> };
  private attached?: AttachedBrowser;
  private context?: BrowserContext;
  private pages = new Map<number, Page>();
  private nextTabId = 1;

  async connect(): Promise<void> {
    if (this.context) return;
    try { await this.launch(); }
    catch (error) { throw new BrowserUnavailableError(`Playwright Chromium could not be started: ${(error as Error).message}`, { cause: error }); }
  }

  private async launch(): Promise<void> {
    const headless = process.env.PLAYWRIGHT_HEADLESS === "1";
    const { chromium } = loadPlaywright();
    const cdpUrl = process.env.PLAYWRIGHT_CDP_URL;
    if (cdpUrl) {
      const attached = await chromium.connectOverCDP(cdpUrl);
      const [shared] = attached.contexts();
      if (!shared) {
        await attached.close().catch(() => undefined);
        throw new Error(`The shared browser at ${cdpUrl} has no browser context`);
      }
      this.attached = attached;
      this.context = shared;
      return;
    }
    const userDataDir = process.env.PLAYWRIGHT_USER_DATA_DIR;
    const context = { locale: "ja-JP", timezoneId: "Asia/Tokyo" };
    const open = async (executablePath?: string) => {
      if (userDataDir) {
        this.persistent = await chromium.launchPersistentContext(userDataDir, { headless, executablePath, ...context });
        this.context = this.persistent;
      } else {
        this.browser = await chromium.launch({ headless, executablePath });
        this.context = await this.browser.newContext(context);
      }
    };
    try {
      await open(process.env.PLAYWRIGHT_EXECUTABLE_PATH);
    } catch (error) {
      const fallback = process.env.PLAYWRIGHT_EXECUTABLE_PATH ? undefined : cachedChromium(headless);
      if (!fallback) throw error;
      await open(fallback);
    }
  }

  async request<T>(method: string, params: Record<string, unknown>, timeoutMs = 120_000): Promise<T> {
    if (!this.context) throw new Error("Bridge is disconnected");
    const timeout = Number(params.timeoutMs ?? timeoutMs);
    // `wait: "domcontentloaded"` stops once the document is parsed, for pages whose
    // third-party trackers keep the load event from ever firing.
    const waitUntil = params.wait === "domcontentloaded" ? "domcontentloaded" as const : params.wait ? "load" as const : "commit" as const;
    switch (method) {
      case "new_tab": {
        const page = await this.context.newPage();
        const id = this.nextTabId++;
        this.pages.set(id, page);
        let response;
        try {
          response = await page.goto(String(params.url), { waitUntil, timeout });
        } catch (error) {
          // The caller never learns this tab's id, so close it here rather than leave it in a shared window.
          this.pages.delete(id);
          await page.close().catch(() => undefined);
          throw error;
        }
        return { tab: { id, url: page.url() }, httpStatus: response?.status(), retryAfter: response?.headers?.()["retry-after"] } as T;
      }
      case "navigate": {
        const page = this.page(params);
        const response = await page.goto(String(params.url), { waitUntil, timeout });
        return { tab: { id: Number(params.tabId), url: page.url() }, httpStatus: response?.status(), retryAfter: response?.headers?.()["retry-after"] } as T;
      }
      case "evaluate": {
        try {
          const value = await this.page(params).evaluate(String(params.expression));
          return { result: { result: { value } } } as T;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { result: { exceptionDetails: { text: message, exception: { description: message } } } } as T;
        }
      }
      case "close_tab": {
        await this.pages.get(Number(params.tabId))?.close();
        this.pages.delete(Number(params.tabId));
        return {} as T;
      }
      default:
        throw new Error(`PlaywrightBridge does not support ${method}`);
    }
  }

  close(): void {
    // Adapters call close() synchronously at the end of a run.
    if (this.attached) {
      // The shared browser outlives this collector: close only its tabs, then disconnect.
      const attached = this.attached;
      void Promise.all([...this.pages.values()].map((page) => page.close().catch(() => undefined)))
        .then(() => attached.close()).catch(() => undefined);
    } else {
      void (this.persistent ?? this.browser)?.close().catch(() => undefined);
    }
    this.pages.clear();
    this.attached = undefined;
    this.browser = undefined;
    this.persistent = undefined;
    this.context = undefined;
  }

  private page(params: Record<string, unknown>): Page {
    const page = this.pages.get(Number(params.tabId));
    if (!page) throw new Error(`Unknown tab ${String(params.tabId)}`);
    return page;
  }
}
