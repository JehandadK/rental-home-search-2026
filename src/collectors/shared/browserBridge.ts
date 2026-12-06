import { PlaywrightBridge } from "./playwrightBridge";
import { admitPortalLoad, recordPortalLoad, retryAfterSeconds } from "./portalGate";

/** Minimal surface the portal browser adapters need from a browser driver. */
export interface BrowserBridge {
  connect(): Promise<void>;
  request<T>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  close(): void;
}

/**
 * Puts every page load of a driver through the portal gate (portalGate.ts):
 * a paused host is refused before anything is sent, loads to one host are
 * spaced out, and a refusal (HTTP 403/429, a 503 with Retry-After) pauses the
 * host for the collectors that come after.
 */
export function gated(bridge: BrowserBridge): BrowserBridge {
  return {
    connect: () => bridge.connect(),
    close: () => bridge.close(),
    async request<T>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
      if (method !== "new_tab" && method !== "navigate") return bridge.request<T>(method, params, timeoutMs);
      await admitPortalLoad(params.url);
      const result = await bridge.request<T>(method, params, timeoutMs);
      const { httpStatus, retryAfter } = (result ?? {}) as { httpStatus?: number; retryAfter?: string };
      await recordPortalLoad(params.url, httpStatus, retryAfterSeconds(retryAfter));
      return result;
    },
  };
}

/** The headed browser every portal page loads in: a locally launched Playwright Chromium, behind the portal gate. */
export function createBridge(): BrowserBridge {
  return gated(new PlaywrightBridge());
}
