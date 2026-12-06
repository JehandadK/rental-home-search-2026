import type { RefreshStageRecord } from "./refreshLedger";
import { TARGET_CITY_LABELS } from "../collectors/shared/targetCities";
import { looksLikeRefusal } from "../collectors/shared/portalGate";
import { UR_HOST } from "../collectors/ur/urApi";

/** One Nifty list stage per target city: "nifty-soka", "nifty-katsushika", … */
export const niftyStageId = (cityLabel: string): string => `nifty-${cityLabel.toLowerCase()}`;
export const NIFTY_CITY_STAGES: readonly string[] = TARGET_CITY_LABELS.map(niftyStageId);

/** Only dependencies, not stage order, invalidate successfully completed work. */
export const DEPENDENCIES: Record<string, readonly string[]> = {
  "suumo-parking": ["suumo"],
  "nifty-import": NIFTY_CITY_STAGES,
  "detail-enrich": ["suumo", "athome", "roomspot", "nifty-import"],
  // Compaction rewrites the source files; the build after it keeps `data:status` from calling the build stale.
  "data-build": ["suumo", "suumo-parking", "athome", "roomspot", "ur", "nifty-import", "detail-enrich", "journal-compact"],
  enrich: ["data-build"],
  // The web payload bakes in data/availability.json, so new checks republish it.
  "web-data": ["enrich", "availability"],
};
export const NETWORK_STAGES = new Set(["suumo", "suumo-parking", "athome", "roomspot", "ur", ...NIFTY_CITY_STAGES, "detail-enrich", "availability"]);

export function planRefresh(stages: readonly RefreshStageRecord[], resume: boolean): Set<string> {
  const planned = new Set<string>();
  for (const stage of stages) {
    if (stage.status === "skipped") continue;
    if (!resume || stage.status !== "success" || (DEPENDENCIES[stage.id] ?? []).some((id) => planned.has(id))) {
      planned.add(stage.id);
    }
  }
  return planned;
}

/**
 * Portal collectors read only the portal and write only their own source file,
 * so collectors for different sources can run at the same time. Everything
 * downstream (Nifty import, details, merge, geocode, web payload) depends on
 * their output and stays sequential.
 */
export const PARALLEL_COLLECTOR_STAGES = new Set(["suumo", "athome", "roomspot", "ur", ...NIFTY_CITY_STAGES]);

/**
 * The two portal stages after the collectors. SUUMO details write the SUUMO source file; the
 * availability check reads the last build's listings and writes data/availability.json (under its
 * lock) and the property documents, which `journal-compact` syncs again before the build. Neither
 * reads what the other writes, and the portal gate paces each host across processes, so they run
 * at the same time.
 */
export const PARALLEL_TAIL_STAGES = new Set(["detail-enrich", "availability"]);

/** Split the post-collector stages into runs: adjacent tail stages share a batch, every other stage is alone. */
export function sequentialBatches<T extends { stage: { id: string } }>(items: readonly T[]): T[][] {
  const batches: T[][] = [];
  for (const item of items) {
    const last = batches.at(-1);
    if (last && PARALLEL_TAIL_STAGES.has(item.stage.id) && PARALLEL_TAIL_STAGES.has(last[0].stage.id)) last.push(item);
    else batches.push([item]);
  }
  return batches;
}

/**
 * Stages that write the same source file (the Nifty cities share nifty.json)
 * must not commit at the same time: the store's revision check rejects the loser.
 * They form one group that runs in order; different groups run concurrently.
 */
export const collectorGroup = (stageId: string): string => stageId.startsWith("nifty-") ? "nifty" : stageId;

/** Run `task` over `items` with at most `limit` in flight; results keep input order. */
export async function runLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

/**
 * Chromium allows one instance per user-data directory, so concurrent collectors
 * cannot all launch PLAYWRIGHT_USER_DATA_DIR. With a shared browser
 * (PLAYWRIGHT_CDP_URL) every stage attaches to it and none launches the profile;
 * without one, only AtHome, which needs the session whose verification was passed
 * by hand, gets the profile and every other stage a fresh, non-persistent context.
 */
export const PERSISTENT_PROFILE_STAGE = "athome";

/** Child-process environment for a stage; never mutates `env`. */
export function stageEnv(stageId: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const attached = Boolean(env.PLAYWRIGHT_CDP_URL);
  if ((!attached && stageId === PERSISTENT_PROFILE_STAGE) || env.PLAYWRIGHT_USER_DATA_DIR == null) return env;
  const { PLAYWRIGHT_USER_DATA_DIR: _profile, ...rest } = env;
  return rest;
}

/** The portal host a collector stage loads its pages from, as the portal gate names it. */
export function collectorHost(stageId: string): string | undefined {
  if (stageId.startsWith("nifty-") && NIFTY_CITY_STAGES.includes(stageId)) return "myhome.nifty.com";
  return ({ suumo: "suumo.jp", athome: "www.athome.co.jp", roomspot: "www.roomspot.net", ur: UR_HOST } as Record<string, string>)[stageId];
}

/**
 * A failure that asking again cannot fix, or must not: the portal refused or is paused, a
 * guard stopped a write, or the page no longer parses. The same pages would give the same result.
 *
 * A page the collector did not recognise ("Unrecognized … results; not evidence of an empty
 * market") is not in this list: on 2026-12-06 Nifty answered Koshigaya's first page that way
 * once and normally minutes later. It is asked once more, after the other collectors, through
 * the portal gate; had the portal refused (403/429) the host would be paused and the retry skipped.
 */
const NOT_TRANSIENT = /is paused until|Refusing to overwrite|none parsed|capture identity mismatch|--full requires/i;

/**
 * Whether a failed collector stage is run once more after the parallel lane.
 * Never for a host the portal gate has paused, and never after a refusal: a
 * retry exists for a dropped connection or a closed tab, not to press a portal
 * that said no.
 */
export function retryDecision(stageId: string, output: string, pausedHosts: ReadonlySet<string>): { retry: true } | { retry: false; reason: string } {
  if (!PARALLEL_COLLECTOR_STAGES.has(stageId)) return { retry: false, reason: "not a portal collector" };
  const host = collectorHost(stageId);
  if (host && pausedHosts.has(host)) return { retry: false, reason: `${host} is paused` };
  if (looksLikeRefusal(output)) return { retry: false, reason: "the portal refused" };
  if (NOT_TRANSIENT.test(output)) return { retry: false, reason: "the failure would repeat" };
  return { retry: true };
}
