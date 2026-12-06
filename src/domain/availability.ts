/**
 * Rented-out detection across portals.
 *
 * A property is "rented out" only when EVERY portal ad we know for it has been
 * seen gone (its own "no longer available" page). One live ad keeps it
 * available. This is separate from `sold`, which is inferred from a listing
 * being absent from crawls and is therefore weak evidence.
 *
 * Availability records are keyed per portal ad, so the same room can be gone
 * on one portal and still listed on another.
 */
import { sourceListings } from "./listingDedup";
import type { AdAvailability, RawListing, SourceListingReference } from "./types";

export type { AdAvailability } from "./types";

/** Availability records keyed by {@link adKey}. */
export type AvailabilityMap = Record<string, AdAvailability & { source: string; url: string }>;

/**
 * How the ad id is embedded in each portal's URL. Tracking query strings are
 * ignored; several capture groups are joined with "-" (UR keeps the room in
 * its query string: estate code + JKSS).
 */
const AD_ID_PATTERNS: Record<string, RegExp> = {
  suumo: /\/chintai\/(jnc_\d+)/,
  athome: /\/chintai\/(\d+)\//,
  nifty: /\/(detail_[0-9a-f]+)/,
  roomspot: /\/rent\/(\d+)/,
  yahoo: /\/rent\/detail\/[^/]+\/(\d+)/,
  ur: /\/(\d{2}_\d{3}[0-9a-z])_room\.html\?(?:[^#]*&)?JKSS=(\d+)/,
};

/** Stable identity of one portal ad: `source|id`, else `source|url without query`. */
export function adKey(source: string, url: string | null | undefined, id?: string | null): string {
  if (url) {
    const match = AD_ID_PATTERNS[source]?.exec(url);
    if (match) return `${source}|${match.slice(1).join("-")}`;
    return `${source}|${url.replace(/[?#].*$/, "")}`;
  }
  return `${source}|${id ?? ""}`;
}

/**
 * Row ids that embed the portal's own ad id, as each collector builds them.
 * SUUMO row ids are built from listing content (name, layout, rent) and are
 * neither unique nor stable, so they have no entry.
 */
const ROW_ID_PATTERNS: Record<string, { pattern: RegExp; adId: (match: RegExpExecArray) => string }> = {
  athome: { pattern: /^athome-(\d+)$/, adId: (m) => m[1] },
  nifty: { pattern: /^nifty-([0-9a-f]+)$/, adId: (m) => `detail_${m[1]}` },
  roomspot: { pattern: /^roomspot-(\d+)$/, adId: (m) => m[1] },
  yahoo: { pattern: /^yahoo-(\d+)$/, adId: (m) => m[1] },
  ur: { pattern: /^ur-(\d{2}_\d{3}[0-9a-z]-\d+)$/, adId: (m) => m[1] },
};

/** The ad key a row id stands for, when the id embeds the portal's ad id. */
export function adKeyFromRowId(source: string, id: string | null | undefined): string | undefined {
  const rule = id ? ROW_ID_PATTERNS[source] : undefined;
  const match = rule?.pattern.exec(id!);
  return match ? `${source}|${rule!.adId(match)}` : undefined;
}

/**
 * One advertisement, as finely as the portal distinguishes them. Like
 * {@link adKey}, except:
 *  - a URL-less row with a portal-derived id gets the key its URL would have;
 *  - a SUUMO ad is its `jnc` page plus its `bc` code (SUUMO物件コード): a
 *    re-posted room gets a new `bc`, and an ended `bc` redirects away while
 *    the same `jnc` shows another room, so neither alone identifies an ad.
 */
export function listingAdKey(source: string, url: string | null | undefined, id?: string | null): string {
  if (!url) return adKeyFromRowId(source, id) ?? adKey(source, url, id);
  const bc = source === "suumo" ? /[?&]bc=(\d+)/.exec(url)?.[1] : undefined;
  return bc ? `${adKey(source, url, id)}|bc_${bc}` : adKey(source, url, id);
}

/** The more recent check; on a tie the existing value wins so re-applying records is a no-op. */
const newer = (a?: AdAvailability, b?: AdAvailability): AdAvailability | undefined =>
  !a ? b : !b ? a : Date.parse(b.checkedAt) > Date.parse(a.checkedAt) ? b : a;

const suumoBc = (url: string | null | undefined) => (url ? /[?&]bc=(\d+)/.exec(url)?.[1] : undefined);

/**
 * Whether a check made at `checkedUrl` is about the ad at `adUrl`, both under
 * the same {@link adKey}. Records are stored per `adKey`, which for SUUMO is
 * the `jnc` page alone, but a `jnc` is reused for another room once its `bc`
 * ends (see {@link listingAdKey}). So when both URLs name a `bc` they must name
 * the same one; when either lacks it the two cannot be told apart and the
 * check applies, as it always has.
 */
function checkCoversAd(source: string, adUrl: string | null | undefined, checkedUrl: string | undefined): boolean {
  if (source !== "suumo") return true;
  const adBc = suumoBc(adUrl);
  const checkedBc = suumoBc(checkedUrl);
  return !adBc || !checkedBc || adBc === checkedBc;
}

/** A stored record, optionally with the earlier checks kept beside it (`data/availability.json`). */
type RecordWithHistory = AvailabilityMap[string] & { history?: readonly (AdAvailability & { url?: string })[] };

/**
 * The newest check in `records` that is about this very ad. The record under
 * the ad's {@link adKey} is used when it was made for this ad; otherwise its
 * history may hold an earlier check that was (a SUUMO `jnc` checked under
 * several `bc` codes keeps each check's URL there). A check made for another
 * `bc` of the same `jnc` never applies: that was a different advertisement.
 */
export function recordedAvailability(ref: SourceListingReference, records?: AvailabilityMap): AdAvailability | undefined {
  const record = records?.[adKey(ref.source, ref.url, ref.id)] as RecordWithHistory | undefined;
  if (!record) return undefined;
  const checks = [{ ...record, url: record.url as string | undefined }, ...(record.history ?? [])];
  let best: AdAvailability | undefined;
  for (const check of checks) {
    if (!checkCoversAd(ref.source, ref.url, check.url)) continue;
    best = newer(best, { state: check.state, checkedAt: check.checkedAt, evidence: check.evidence, method: check.method });
  }
  return best;
}

/** The latest known state of one ad, from its own record and an extra map (e.g. manual marks). */
export function adAvailability(ref: SourceListingReference, extra?: AvailabilityMap): AdAvailability | undefined {
  return newer(ref.availability, recordedAvailability(ref, extra));
}

/** True when the listing has ads and every one of them is known to be gone. */
export function isRentedOut(listing: RawListing): boolean {
  const ads = sourceListings(listing);
  return ads.length > 0 && ads.every((ad) => ad.availability?.state === "gone");
}

/**
 * Portals that take an ad down as soon as the home is let. Aggregators such as
 * Nifty and RoomSpot can keep showing a copy for days after.
 */
export const DELISTING_PORTALS: readonly string[] = ["suumo", "athome"];

/**
 * Likely rented: the property had a SUUMO or AtHome ad and every one of them is
 * now gone, even if another portal still shows it. Rented-out properties count too.
 */
export function isLikelyRented(listing: RawListing): boolean {
  const ads = sourceListings(listing).filter((ad) => DELISTING_PORTALS.includes(ad.source));
  return ads.length > 0 && ads.every((ad) => ad.availability?.state === "gone");
}

/**
 * Overlay availability records onto a listing's ads. Returns the same object
 * when nothing changes, so unrelated rows keep their identity in memoised views.
 */
export function withAvailability<T extends RawListing>(listing: T, records: AvailabilityMap): T {
  const ads = sourceListings(listing);
  let changed = false;
  const merged = ads.map((ad) => {
    const availability = adAvailability(ad, records);
    if (availability === ad.availability) return ad;
    changed = true;
    return { ...ad, availability };
  });
  return changed ? { ...listing, sourceListings: merged } : listing;
}

/**
 * The calendar day in Japan of an ISO instant. Checks are stamped in UTC, so
 * one made before 09:00 Japan time carries the previous day's UTC date.
 * Text that is not an instant is returned cut to its date part, as before.
 */
export function japanDate(iso: string): string {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? iso.slice(0, 10) : new Date(time + 9 * 3_600_000).toISOString().slice(0, 10);
}

/** Plain-language summary of one ad for tooltips: "gone on 2026-09-30 (HTTP 404 · …)". */
export function describeAvailability(availability: AdAvailability | undefined): string {
  if (!availability) return "not checked";
  const day = japanDate(availability.checkedAt);
  const how = availability.method === "manual" ? "marked by hand" : "checked";
  return `${availability.state === "gone" ? "gone" : "still listed"} · ${how} ${day}${availability.evidence ? ` · ${availability.evidence}` : ""}`;
}
