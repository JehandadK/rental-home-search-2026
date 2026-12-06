/**
 * One record per portal host of when it may next be asked for a page, shared
 * by every collector process on this checkout (`.context/portal-gate.json`).
 *
 * It exists so a portal is asked less, never so a refusal is worked around:
 *
 * - Pacing. Page loads to one host are spaced by a minimum interval plus a
 *   random extra, across tabs, stages and processes, so parallel work never
 *   lands on a portal as a burst.
 * - Pauses. When a portal refuses (HTTP 403/429, a 503 naming Retry-After, or a
 *   verification page a collector stopped on), the host is paused: for as long
 *   as Retry-After says (at least ten minutes), else an hour, doubling on each
 *   repeat up to a day. While it lasts every other process is refused before it
 *   sends anything, so a later stage or the next refresh does not walk into the
 *   same block and deepen it.
 *
 * The process that recorded a pause is left to its own adapter's rules (it
 * stops, or waits for a person to pass the check by hand); a later page that
 * loads normally in that process lifts the pause. `npm run portals` shows the
 * pauses and lifts one by hand.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO_ROOT } from "../../node/dataPaths";
import { withFileLock, writeJsonAtomicallyUnlocked } from "../../node/jsonFile";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const PORTAL_GATE_PATH = join(REPO_ROOT, ".context", "portal-gate.json");

export interface PortalHostState {
  /** Earliest time (ms since epoch) the next page load to this host may start. */
  nextAt?: number;
  pausedUntil?: string;
  pausedAt?: string;
  reason?: string;
  /** Consecutive refusals; each doubles the pause. */
  trips?: number;
}
export interface PortalGateState { schemaVersion: 1; hosts: Record<string, PortalHostState> }

/** No request was sent: the host is paused after an earlier refusal. */
export class PortalPausedError extends Error {
  constructor(readonly host: string, readonly until: string, readonly reason: string) {
    super(`${host} is paused until ${until} after ${reason}; no request was sent. \`npm run portals\` shows pauses; \`npm run portals -- --clear ${host}\` lifts this one once the portal answers a person normally.`);
    this.name = "PortalPausedError";
  }
}

export interface PortalGateOptions {
  path?: string;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  random?(): number;
  /** Minimum time between page loads to one host. */
  minIntervalMs?: number;
  /** Up to this much more, at random, on top of the minimum. */
  jitterMs?: number;
}

const empty = (): PortalGateState => ({ schemaVersion: 1, hosts: {} });

/** The host a page load counts against, or undefined for local and non-web URLs. */
export function portalHost(url: unknown): string | undefined {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost")) return undefined;
    return host;
  } catch { return undefined; }
}

/** Retry-After as seconds: a number of seconds or an HTTP date. */
export function retryAfterSeconds(header: string | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

/** A response that tells the client to stay away, as opposed to one page being missing or broken. */
export function isRefusal(status: number | undefined, retryAfter?: number): boolean {
  return status === 403 || status === 429 || (status === 503 && retryAfter !== undefined);
}

export class PortalGate {
  private readonly path: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly minIntervalMs: number;
  private readonly jitterMs: number;
  /** Hosts this process paused: its own adapter decides what happens next. */
  private readonly own = new Set<string>();
  /** Hosts whose record holds something a normal page load should clear. */
  private readonly marked = new Set<string>();

  constructor(options: PortalGateOptions = {}) {
    this.path = options.path ?? PORTAL_GATE_PATH;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.minIntervalMs = options.minIntervalMs ?? 1_500;
    this.jitterMs = options.jitterMs ?? 1_000;
  }

  private async read(): Promise<PortalGateState> {
    try {
      const state = JSON.parse(await readFile(this.path, "utf8")) as PortalGateState;
      return state?.schemaVersion === 1 && state.hosts && typeof state.hosts === "object" ? state : empty();
    } catch { return empty(); }
  }

  private update<T>(change: (state: PortalGateState) => T): Promise<T> {
    return withFileLock(this.path, async () => {
      const state = await this.read();
      const before = JSON.stringify(state);
      const result = change(state);
      if (JSON.stringify(state) !== before) await writeJsonAtomicallyUnlocked(this.path, state);
      return result;
    }, { timeoutMs: 5_000 });
  }

  private paused(host: PortalHostState | undefined): host is PortalHostState & { pausedUntil: string } {
    return Boolean(host?.pausedUntil && Date.parse(host.pausedUntil) > this.now());
  }

  /** Call before a page load: throws for a paused host, else waits for this load's turn. */
  async admit(host: string): Promise<void> {
    const startAt = await this.update((state) => {
      const record = state.hosts[host] ??= {};
      if (this.paused(record) && !this.own.has(host)) throw new PortalPausedError(host, record.pausedUntil, record.reason ?? "a refusal");
      if (record.trips || record.pausedUntil) this.marked.add(host);
      const start = Math.max(this.now(), record.nextAt ?? 0);
      record.nextAt = start + this.minIntervalMs + Math.round(this.random() * this.jitterMs);
      return start;
    });
    const wait = startAt - this.now();
    if (wait > 0) await this.sleep(wait);
  }

  /** The portal refused: pause the host for every other process. */
  async refused(host: string, reason: string, retryAfter?: number): Promise<string> {
    this.own.add(host);
    this.marked.add(host);
    return this.update((state) => {
      const record = state.hosts[host] ??= {};
      // One refusal seen by several stages while the pause runs is still one trip.
      if (!this.paused(record)) record.trips = (record.trips ?? 0) + 1;
      const base = retryAfter !== undefined ? Math.max(retryAfter * 1000, 10 * MINUTE) : HOUR;
      const until = this.now() + Math.min(base * 2 ** ((record.trips ?? 1) - 1), DAY);
      if (!record.pausedUntil || Date.parse(record.pausedUntil) < until) record.pausedUntil = new Date(until).toISOString();
      record.pausedAt = new Date(this.now()).toISOString();
      record.reason = reason.replace(/\s+/g, " ").slice(0, 200);
      return record.pausedUntil;
    });
  }

  /**
   * A page loaded normally. Lifts a pause this process recorded (the check was
   * passed by hand, or the refusal was one page's) and forgets served-out trips.
   */
  async succeeded(host: string): Promise<void> {
    if (!this.marked.has(host)) return;
    await this.update((state) => {
      const record = state.hosts[host];
      if (!record || (this.paused(record) && !this.own.has(host))) return;
      delete record.pausedUntil; delete record.pausedAt; delete record.reason; delete record.trips;
    });
    this.own.delete(host);
    this.marked.delete(host);
  }

  /** Lift a pause by hand; `all` when no host is named. Returns the hosts lifted. */
  async lift(host?: string): Promise<string[]> {
    return this.update((state) => {
      const lifted: string[] = [];
      for (const [name, record] of Object.entries(state.hosts)) {
        if ((host && name !== host) || !(record.pausedUntil || record.trips)) continue;
        delete record.pausedUntil; delete record.pausedAt; delete record.reason; delete record.trips;
        this.own.delete(name);
        lifted.push(name);
      }
      return lifted;
    });
  }

  /** Hosts paused right now. */
  async pauses(): Promise<{ host: string; until: string; reason: string; trips: number }[]> {
    const state = await this.read();
    return Object.entries(state.hosts).filter(([, record]) => this.paused(record))
      .map(([host, record]) => ({ host, until: record.pausedUntil!, reason: record.reason ?? "a refusal", trips: record.trips ?? 1 }));
  }
}

let shared: PortalGate | undefined;
/** `PORTAL_GATE=off` turns the gate off (tests, and a deliberate operator override). */
export const portalGateEnabled = () => process.env.PORTAL_GATE !== "off";

/**
 * This process's gate. `PORTAL_MIN_INTERVAL_MS` overrides the pacing (the random
 * extra is then up to two thirds of it); `PORTAL_GATE_PATH` moves the record.
 */
export function portalGate(): PortalGate {
  const interval = Number(process.env.PORTAL_MIN_INTERVAL_MS);
  const pacing = process.env.PORTAL_MIN_INTERVAL_MS && Number.isFinite(interval) && interval >= 0
    ? { minIntervalMs: interval, jitterMs: Math.round(interval * 2 / 3) } : {};
  return shared ??= new PortalGate({ path: process.env.PORTAL_GATE_PATH || PORTAL_GATE_PATH, ...pacing });
}

let warned = false;
/** The gate's own bookkeeping must never fail a collection: a pause is the only error it raises. */
async function quietly<T>(work: () => Promise<T>): Promise<T | undefined> {
  try { return await work(); }
  catch (error) {
    if (error instanceof PortalPausedError) throw error;
    if (!warned) console.warn(`Portal gate unavailable (${error instanceof Error ? error.message.split("\n")[0] : String(error)}); continuing without shared pacing.`);
    warned = true;
    return undefined;
  }
}

export async function admitPortalLoad(url: unknown): Promise<void> {
  const host = portalGateEnabled() ? portalHost(url) : undefined;
  if (host) await quietly(() => portalGate().admit(host));
}

/** Record the outcome of a page load the gate admitted. */
export async function recordPortalLoad(url: unknown, status: number | undefined, retryAfter?: number): Promise<void> {
  const host = portalGateEnabled() ? portalHost(url) : undefined;
  if (!host || status === undefined) return;
  if (isRefusal(status, retryAfter)) await quietly(() => portalGate().refused(host, `HTTP ${status}`, retryAfter));
  else if (status < 400) await quietly(() => portalGate().succeeded(host));
}

/** A collector stopped on a refusal the browser driver cannot see (a verification page, an in-page request). */
export async function reportPortalRefusal(url: unknown, reason: string): Promise<void> {
  const host = portalGateEnabled() ? portalHost(url) : undefined;
  if (host) await quietly(() => portalGate().refused(host, reason));
}

/** A person passed the portal's check in the headed window. */
export async function reportPortalRecovered(url: unknown): Promise<void> {
  const host = portalGateEnabled() ? portalHost(url) : undefined;
  if (host) await quietly(() => portalGate().succeeded(host));
}

/** Whether an error message names a refusal rather than a missing page or a local failure. */
export function looksLikeRefusal(message: string): boolean {
  return /\bHTTP (403|429)\b|認証|verification page|Security Checkpoint/i.test(message);
}
