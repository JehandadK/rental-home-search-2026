/**
 * AtHome protects direct scripted requests with browser verification. This
 * adapter uses the headed Playwright browser and AtHome's own public list
 * AJAX endpoint from a real first-party tab. Start at the homepage before
 * navigating to results: opening a list URL in a cold tab can trigger a block.
 * Only public listing HTML leaves the page; cookies/storage remain in the browser.
 */
import { createBridge } from "../shared/browserBridge";
import { reportPortalRecovered } from "../shared/portalGate";
import { readDetailPageExpression, readLoadedDetailPage, type EvaluateResult } from "../shared/detailPage";
import { EndOfResultsError } from "../shared/resultPages";
import { athomeDownloadedCapture } from "./athomeCapture";

interface BrowserTab {
  id: number;
  url: string;
  tabFence?: string;
  incarnation?: string;
  sessionId?: string;
}

/** Returned by the legacy AJAX capture when the page is the modern `.property-card` template instead. */
const MODERN_TEMPLATE = "__athome_modern_template__";
/** Returned by the legacy AJAX capture when AtHome has no results page this far. */
const END_OF_RESULTS = "__athome_end_of_results__";
const HOMEPAGE_URL = "https://www.athome.co.jp/";
const NAVIGATION_TIMEOUT_MS = 30_000;
// Leave time for the browser to return its navigation timeout/error.
const REQUEST_TIMEOUT_MS = NAVIGATION_TIMEOUT_MS + 5_000;

export class AthomeBrowser {
  private bridge = createBridge();
  private tab?: BrowserTab;
  private searchReady = false;
  private modernTemplate = false;
  /** HTTP status of the last navigation, when the driver reports it. */
  private lastStatus?: number;
  private readonly sessionId = `athome-scraper-${process.pid}`;

  async connect(initialUrl: string): Promise<void> {
    if (this.tab) throw new Error("AtHome tab already exists; navigate it or close it before reconnecting");
    this.searchReady = false;
    await this.bridge.connect();
    // Do not open a results URL directly in a fresh tab. Await the homepage
    // document before navigating, and never replay a timed-out navigation.
    // Not the load event: AtHome's trackers (im-apps.net, clarity.ms) can hold
    // it open indefinitely although the page itself has arrived (2026-10-07).
    const created = await this.bridge.request<{ tab: BrowserTab }>("new_tab", {
      url: HOMEPAGE_URL,
      active: false,
      wait: "domcontentloaded",
      timeoutMs: NAVIGATION_TIMEOUT_MS,
      allowRedirects: false,
      sessionId: this.sessionId,
      turn: 1,
    }, REQUEST_TIMEOUT_MS);
    this.tab = created.tab;
    await this.waitForHumanVerification();
    await this.navigate(initialUrl);
  }

  /** Switch city by navigating the same temporary tab. */
  async navigate(url: string): Promise<void> {
    if (!this.tab) return this.connect(url);
    // Invalidate readiness before dispatch: failure must not leave the old
    // city's document eligible for a capture attributed to the new city.
    this.searchReady = false;
    const result = await this.bridge.request<{ tab: BrowserTab; httpStatus?: number }>("navigate", {
      tabId: this.tab.id,
      tabFence: this.tab.tabFence,
      incarnation: this.tab.incarnation,
      url,
      wait: "domcontentloaded",
      timeoutMs: NAVIGATION_TIMEOUT_MS,
      allowRedirects: true,
      sessionId: this.sessionId,
    }, REQUEST_TIMEOUT_MS);
    this.tab = result.tab;
    this.lastStatus = result.httpStatus;
    await this.waitForHumanVerification();
    this.searchReady = true;
  }

  /**
   * Loads one ad's detail page in the warm tab (homepage first on a cold tab) and
   * reads it, for its 掲載不動産会社 block. A verification page still showing after
   * the opt-in passive wait is returned as it is, for the caller to stop on.
   */
  async readDetail(url: string): Promise<{ status?: number; url: string; title: string; html: string }> {
    if (this.tab) await this.navigate(url);
    else await this.connect(url);
    return readLoadedDetailPage(() => this.bridge.request<EvaluateResult>("evaluate", {
      tabId: this.tab!.id, tabFence: this.tab!.tabFence, incarnation: this.tab!.incarnation, sessionId: this.sessionId,
      expression: readDetailPageExpression(url, ".company-info-area"), awaitPromise: true,
    }, REQUEST_TIMEOUT_MS), this.lastStatus);
  }

  /**
   * Opt-in (ATHOME_VERIFY_WAIT_SECONDS): when AtHome shows its verification page,
   * wait passively, without reloading or sending any further request, for a person
   * to complete it in the headed window. Nothing here solves or bypasses the check.
   */
  private async waitForHumanVerification(): Promise<void> {
    const waitMs = Number(process.env.ATHOME_VERIFY_WAIT_SECONDS ?? 0) * 1000;
    if (!(waitMs > 0) || !this.tab) return;
    const deadline = Date.now() + waitMs;
    let announced = false;
    while (Date.now() < deadline) {
      let title = "";
      try {
        const result = await this.bridge.request<{ result?: { result?: { value?: string } } }>("evaluate", {
          tabId: this.tab.id, tabFence: this.tab.tabFence, incarnation: this.tab.incarnation, sessionId: this.sessionId,
          expression: "document.title", awaitPromise: true,
        }, 10_000);
        title = result.result?.result?.value ?? "";
      } catch { /* the page may be navigating after the check; look again */ }
      if (title && !/認証/.test(title)) {
        // Passed by hand: later stages need not stay away from AtHome.
        if (announced) await reportPortalRecovered(HOMEPAGE_URL);
        return;
      }
      if (!announced) { console.error("AtHome is showing its verification page: complete it in the browser window (waiting)."); announced = true; }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }

  /**
   * Calls AtHome's same endpoint used by its sort and paging controls. The
   * first page form supplies all city/search parameters; only SORT/PAGENO are
   * changed. The returned partial HTML is exactly what AtHome renders.
   */
  async fetchPage(page: number, sort = "33"): Promise<string> {
    if (!this.tab || !this.searchReady) throw new Error("AtHome search navigation has not completed; capture stopped");
    if (this.modernTemplate) return this.fetchModernPage(page, sort);
    const expression = `(async () => {
      const form = document.querySelector('#search-parameter');
      if (!form) {
        if (document.querySelector('.property-card')) return ${JSON.stringify(MODERN_TEMPLATE)};
        throw new Error('AtHome search form not found after navigation (blocked or unsupported page); inspect the homepage before retrying');
      }
      const data = new URLSearchParams(new FormData(form));
      data.set('SORT', ${JSON.stringify(sort)});
      data.set('PAGENO', ${JSON.stringify(String(page))});
      data.set('EVENT', ${JSON.stringify(page === 1 ? "SORT" : "PAGING")});
      data.set('LOGCTL', 'GXNONE');
      const response = await fetch('/chintai/ajax/simplelist/simplelist/', {
        method: 'POST', body: data, credentials: 'include',
        signal: AbortSignal.timeout(20000),
      });
      const html = await response.text();
      // Past the last page AtHome answers 404 or with a results fragment holding no
      // property. A verification page or a whole document (block, error) is not that,
      // and page 1 never may be: an empty first page is not an empty market.
      const pastFirst = ${page > 1};
      const verification = /認証/.test(html);
      if (response.status === 404 && pastFirst && !verification) return ${JSON.stringify(END_OF_RESULTS)};
      if (!response.ok) throw new Error('AtHome AJAX HTTP ' + response.status);

      // Runtime.evaluate responses are bounded. Compact the very large portal
      // HTML in-page to only fields the Node parser needs, and discard 1K/1LDK
      // rooms before crossing the Bridge. This keeps every relevant room from
      // all 30 buildings without response truncation.
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (pastFirst && !verification && !doc.querySelector('.p-property, .property-card') && !/<html|<title/i.test(html)) return ${JSON.stringify(END_OF_RESULTS)};
      const esc = (value) => String(value || '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
      })[char]);
      const text = (root, selector) => root.querySelector(selector)?.textContent?.trim() || '';
      // Portal pictures (lazy URLs live in data-src/data-original) as data-src + alt only.
      const photos = (imgs, className) => imgs.map((img) => [img, img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('src') || ''])
        .filter(([, url]) => url.includes('/image_files/'))
        .map(([img, url]) => '<img class="' + className + '" data-src="' + esc(url) + '" alt="' + esc(img.getAttribute('alt')) + '">').join('');
      const compact = [...doc.querySelectorAll('.p-property')].map((property) => {
        const rooms = [...property.querySelectorAll('.p-property__room--detailbox')].map((room) => {
          const layout = text(room, '.p-property__floor');
          if (!/^\\d+/.test(layout) || Number(layout.match(/^\\d+/)[0]) < 2) return '';
          const money = [...room.querySelector('.p-property__room-keymoney')?.children || []]
            .map((item) => '<p>' + esc(item.textContent?.trim()) + '</p>').join('');
          const facilities = [...room.querySelectorAll('.p-property__information-facility li')]
            .map((item) => '<li class="' + (item.classList.contains('p-property__information-facility_disabled-list')
              ? 'p-property__information-facility_disabled-list' : '') + '">' + esc(item.textContent?.trim()) + '</li>').join('');
          const href = room.querySelector('a[href*="/chintai/"]')?.getAttribute('href') || '';
          return '<div class="p-property__room--detailbox" data-bukken-no="' + esc(room.getAttribute('data-bukken-no')) + '">' +
            '<p class="p-property__information-price"><b class="p-property__information-rent">' +
              esc(text(room, '.p-property__information-rent')) + '</b>万円<span>' +
              esc(text(room, '.p-property__information-price span')) + '</span></p>' +
            '<div class="p-property__room-keymoney">' + money + '</div>' +
            '<div class="p-property__room-floorplan"><div class="p-property__floor">' + esc(layout) +
              '</div><span>' + esc(text(room, '.p-property__room-floorplan span')) + '</span></div>' +
            '<div class="p-property__information-facility"><ul>' + facilities + '</ul></div>' +
            photos([...room.querySelectorAll('img')], 'p-property__room-photo') +
            '<a href="' + esc(href) + '">detail</a></div>';
        }).join('');
        // Keep building structure even on a page containing only small rooms.
        // Zero in-scope rooms is not proof of exhausted pagination.
        const value = (title) => property.querySelector('i[title="' + title + '"]')
          ?.closest('dl')?.querySelector('dd')?.textContent?.trim() || '';
        return '<div class="p-property"><h2 class="p-property__title--building">' +
          esc(text(property, '.p-property__title--building')) + '</h2>' +
          '<dl><i title="所在地"></i><dd>' + esc(value('所在地')) + '</dd></dl>' +
          '<dl><i title="交通"></i><dd>' + esc(value('交通')) + '</dd></dl>' +
          '<dl><i title="家"></i><dd>' + esc(value('家')) + '</dd></dl>' +
          '<div class="p-property__photos">' + photos([...property.querySelectorAll('img')]
            .filter((img) => !img.closest('.p-property__room--detailbox')), '') + '</div>' + rooms + '</div>';
      }).join('');
      return '<html><body>' + compact + '</body></html>';
    })()`;
    // A failed/uncertain capture requires explicit navigation before trying
    // again, rather than repeated evaluations on the same blocked document.
    this.searchReady = false;
    const result = await this.bridge.request<{
      result?: {
        result?: { value?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      };
    }>("evaluate", {
      tabId: this.tab.id,
      tabFence: this.tab.tabFence,
      incarnation: this.tab.incarnation,
      sessionId: this.sessionId,
      expression,
      awaitPromise: true,
    }, REQUEST_TIMEOUT_MS);
    const exception = result.result?.exceptionDetails;
    if (exception) {
      const message = exception.exception?.description ?? exception.text ?? "Page evaluation failed";
      throw new Error(`AtHome capture stopped: ${message.split("\n")[0].slice(0, 300)}`);
    }
    const html = result.result?.result?.value;
    if (html === END_OF_RESULTS) {
      // The AJAX call left the results document as it was.
      this.searchReady = true;
      throw new EndOfResultsError(`AtHome has no results page ${page}`);
    }
    if (html === MODERN_TEMPLATE) {
      this.modernTemplate = true;
      return this.fetchModernPage(page, sort);
    }
    if (!html || !html.includes("p-property")) {
      throw new Error("AtHome browser capture returned no property HTML");
    }
    this.searchReady = true;
    return html;
  }

  /**
   * The modern template has no AJAX form: results are ordinary paged documents
   * (`/list/pageN/?sort=33`). Navigate the warm tab, read the document once and
   * project it offline with the same code used for downloaded pages. A
   * verification page is reported, never retried or worked around.
   */
  private async fetchModernPage(page: number, sort: string): Promise<string> {
    const current = new URL(this.tab!.url);
    const target = new URL(current);
    target.pathname = target.pathname.replace(/list\/(?:page\d+\/)?$/, page > 1 ? `list/page${page}/` : "list/");
    target.searchParams.set("sort", sort);
    if (target.href !== current.href) await this.navigate(target.href);
    // A page past the last one is a 404, unless AtHome is showing its verification page.
    if (page > 1 && this.lastStatus === 404) {
      this.searchReady = false;
      const title = await this.bridge.request<EvaluateResult>("evaluate", {
        tabId: this.tab!.id, tabFence: this.tab!.tabFence, incarnation: this.tab!.incarnation, sessionId: this.sessionId,
        expression: "document.title", awaitPromise: true,
      }, REQUEST_TIMEOUT_MS);
      const text = title.result?.result?.value;
      if (typeof text !== "string" || /認証/.test(text)) throw new Error(`AtHome capture stopped: HTTP 404 page ${page} is a verification or unreadable page: ${text ?? ""}`);
      throw new EndOfResultsError(`AtHome has no results page ${page} (HTTP 404)`);
    }
    this.searchReady = false;
    const result = await this.bridge.request<{
      result?: { result?: { value?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    }>("evaluate", {
      tabId: this.tab!.id, tabFence: this.tab!.tabFence, incarnation: this.tab!.incarnation, sessionId: this.sessionId,
      expression: `(async () => {
        const end = Date.now() + 20000;
        while (!document.querySelector('.property-card')) {
          const verification = /認証/.test(document.title);
          // A finished, ordinary results page ("N ページ目") past the first with no listings is
          // the end of the results, not a block.
          if (!verification && ${page > 1} && document.readyState === 'complete' && Date.now() > end && /\\d+ページ目/.test(document.title)) {
            return ${JSON.stringify(END_OF_RESULTS)};
          }
          if (verification || Date.now() > end) {
            throw new Error('AtHome results not available (verification page or no results): ' + document.title);
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return document.documentElement.outerHTML;
      })()`,
      awaitPromise: true,
    }, REQUEST_TIMEOUT_MS);
    const exception = result.result?.exceptionDetails;
    if (exception) {
      const message = exception.exception?.description ?? exception.text ?? "Page evaluation failed";
      throw new Error(`AtHome capture stopped: ${message.split("\n")[0].slice(0, 300)}`);
    }
    const document = result.result?.result?.value;
    if (document === END_OF_RESULTS) {
      this.searchReady = false;
      throw new EndOfResultsError(`AtHome has no results page ${page} (an ordinary page without listings)`);
    }
    if (!document) throw new Error("AtHome browser capture returned no document");
    // Sent back to another results page (one that has property cards): there is no page this far.
    if (page > 1 && new URL(this.tab!.url).pathname !== target.pathname) {
      throw new EndOfResultsError(`AtHome redirected page ${page} to ${new URL(this.tab!.url).pathname}`);
    }
    const html = athomeDownloadedCapture(document, target.href, new Date().toISOString()).html;
    if (!html.includes("p-property")) throw new Error("AtHome browser capture returned no property HTML");
    this.searchReady = true;
    return html;
  }

  async close(): Promise<void> {
    // Do not make persistence depend on optional UI cleanup. The host's
    // turn/session cleanup owns temporary Agent tabs; closing through CDP can
    // wait for a confirmation and must never stall or lose a completed crawl.
    if (this.tab) await this.bridge.request("close_tab", { tabId: this.tab.id, tabFence: this.tab.tabFence, incarnation: this.tab.incarnation, sessionId: this.sessionId }, 5000).catch(() => undefined);
    this.tab = undefined;
    this.searchReady = false;
    this.modernTemplate = false;
    this.bridge.close();
  }
}
