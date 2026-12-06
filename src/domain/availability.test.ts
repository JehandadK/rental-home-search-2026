import { describe, expect, it } from "vitest";
import { adKey, adAvailability, describeAvailability, isLikelyRented, japanDate, isRentedOut, withAvailability, type AvailabilityMap } from "./availability";
import { EMPTY_FILTERS, matchesListing } from "./filters";
import { lifecycleCounts } from "./lifecycle";
import type { AdAvailability, EnrichedListing } from "./types";

const gone = (checkedAt = "2026-09-30T00:00:00.000Z"): AdAvailability => ({ state: "gone", checkedAt, evidence: "HTTP 404", method: "probe" });
const listed = (checkedAt = "2026-09-30T00:00:00.000Z"): AdAvailability => ({ state: "listed", checkedAt, evidence: "HTTP 200", method: "probe" });

const SUUMO = "https://suumo.jp/chintai/jnc_000109828511/?bc=100526940814";
const ATHOME = "https://www.athome.co.jp/chintai/1132839134/?DOWN=1&BKLISTID=001LPC";

function listing(over: Partial<EnrichedListing> = {}): EnrichedListing {
  return {
    name: "Home", address: "埼玉県草加市金明町1", rent: 80000, layout: "2LDK", sizeM2: 50, builtYear: 2010,
    stationWalkMin: 5, url: SUUMO, source: "suumo", geocoded: false,
    sourceListings: [{ source: "suumo", url: SUUMO }, { source: "athome", url: ATHOME }],
    ...over,
  } as EnrichedListing;
}

describe("adKey", () => {
  it("ignores tracking query strings and hashes", () => {
    expect(adKey("suumo", SUUMO)).toBe("suumo|jnc_000109828511");
    expect(adKey("suumo", "https://suumo.jp/chintai/jnc_000109828511/")).toBe("suumo|jnc_000109828511");
    expect(adKey("athome", ATHOME)).toBe("athome|1132839134");
    expect(adKey("nifty", "https://myhome.nifty.com/rent/saitama/sokashi_ct/detail_63aeb294ac273e7a9de8fb8879eba592/")).toBe("nifty|detail_63aeb294ac273e7a9de8fb8879eba592");
    expect(adKey("roomspot", "https://www.roomspot.net/rent/1139288674810000004421")).toBe("roomspot|1139288674810000004421");
  });
  it("falls back to the URL without its query, then to the id", () => {
    expect(adKey("other", "https://x.example/a?b=1#c")).toBe("other|https://x.example/a");
    expect(adKey("other", null, "77")).toBe("other|77");
  });
});

describe("isLikelyRented", () => {
  const NIFTY = "https://myhome.nifty.com/rent/saitama/sokashi_ct/detail_63aeb294ac273e7a9de8fb8879eba592/";
  it("is every SUUMO and AtHome ad gone, whatever Nifty or RoomSpot still show", () => {
    const stale = listing({ sourceListings: [
      { source: "suumo", url: SUUMO, availability: gone() }, { source: "athome", url: ATHOME, availability: gone() },
      { source: "nifty", url: NIFTY, availability: listed() },
    ] });
    expect(isLikelyRented(stale)).toBe(true);
    expect(isRentedOut(stale)).toBe(false);
  });
  it("needs every SUUMO and AtHome ad gone, and at least one of them", () => {
    expect(isLikelyRented(listing({ sourceListings: [{ source: "suumo", url: SUUMO, availability: gone() }, { source: "athome", url: ATHOME }] }))).toBe(false);
    expect(isLikelyRented(listing({ sourceListings: [{ source: "suumo", url: SUUMO, availability: gone() }, { source: "athome", url: ATHOME, availability: listed() }] }))).toBe(false);
    expect(isLikelyRented(listing({ source: "nifty", url: NIFTY, sourceListings: [{ source: "nifty", url: NIFTY, availability: gone() }] }))).toBe(false);
  });
  it("hides likely-rented homes by default, and shows or keeps only them on request", () => {
    const stale = listing({ sourceListings: [{ source: "suumo", url: SUUMO, availability: gone() }, { source: "nifty", url: NIFTY, availability: listed() }] });
    const live = listing({ sourceListings: [{ source: "suumo", url: SUUMO, availability: listed() }, { source: "nifty", url: NIFTY }] });
    expect(matchesListing(stale, EMPTY_FILTERS)).toBe(false);
    expect(matchesListing(stale, { ...EMPTY_FILTERS, likelyRented: "show" })).toBe(true);
    expect(matchesListing(live, { ...EMPTY_FILTERS, likelyRented: "only" })).toBe(false);
    expect(matchesListing(stale, { ...EMPTY_FILTERS, likelyRented: "only" })).toBe(true);
    expect(lifecycleCounts([stale, live]).likelyRentedCount).toBe(1);
  });
  it("leaves a rented-out home to the rented-out filter", () => {
    const all = listing({ sourceListings: [{ source: "suumo", url: SUUMO, availability: gone() }, { source: "athome", url: ATHOME, availability: gone() }] });
    expect(matchesListing(all, { ...EMPTY_FILTERS, rentedOut: "show" })).toBe(true);
    expect(lifecycleCounts([all])).toMatchObject({ rentedOutCount: 1, likelyRentedCount: 0 });
  });
});

describe("isRentedOut", () => {
  it("needs every ad gone: one live portal keeps the property available", () => {
    const one = listing({ sourceListings: [{ source: "suumo", url: SUUMO, availability: gone() }, { source: "athome", url: ATHOME }] });
    expect(isRentedOut(one)).toBe(false);
    const live = listing({ sourceListings: [{ source: "suumo", url: SUUMO, availability: gone() }, { source: "athome", url: ATHOME, availability: listed() }] });
    expect(isRentedOut(live)).toBe(false);
    const all = listing({ sourceListings: [{ source: "suumo", url: SUUMO, availability: gone() }, { source: "athome", url: ATHOME, availability: gone() }] });
    expect(isRentedOut(all)).toBe(true);
  });
  it("works for a single-portal listing that was never merged", () => {
    const solo = listing({ sourceListings: undefined });
    expect(isRentedOut(solo)).toBe(false);
    expect(isRentedOut(withAvailability(solo, { [adKey("suumo", SUUMO)]: { ...gone(), source: "suumo", url: SUUMO } }))).toBe(true);
  });
});

describe("withAvailability", () => {
  const records: AvailabilityMap = { [adKey("athome", ATHOME)]: { ...gone(), source: "athome", url: ATHOME } };

  it("overlays only the matching ad and keeps identity when nothing changes", () => {
    const base = listing();
    const out = withAvailability(base, records);
    expect(out.sourceListings!.find((ad) => ad.source === "athome")!.availability?.state).toBe("gone");
    expect(out.sourceListings!.find((ad) => ad.source === "suumo")!.availability).toBeUndefined();
    expect(withAvailability(base, {})).toBe(base);
    const again = withAvailability(out, records);
    expect(again).toBe(out);
  });

  it("the newer check wins, so a later 'listed' undoes an earlier 'gone'", () => {
    const ref = { source: "athome", url: ATHOME, availability: gone("2026-09-01T00:00:00.000Z") };
    const later: AvailabilityMap = { [adKey("athome", ATHOME)]: { ...listed("2026-09-30T00:00:00.000Z"), method: "manual", source: "athome", url: ATHOME } };
    expect(adAvailability(ref, later)?.state).toBe("listed");
    const earlier: AvailabilityMap = { [adKey("athome", ATHOME)]: { ...listed("2026-08-01T00:00:00.000Z"), source: "athome", url: ATHOME } };
    expect(adAvailability(ref, earlier)?.state).toBe("gone");
  });
});

describe("a SUUMO jnc re-posted under a new bc", () => {
  // Records are stored per jnc; once a bc ends, SUUMO shows another room under the same jnc.
  const OLD_BC = "https://suumo.jp/chintai/jnc_000109828511/?bc=100526940814";
  const NEW_BC = "https://suumo.jp/chintai/jnc_000109828511/?bc=100599999999";
  const goneOld: AvailabilityMap = { [adKey("suumo", OLD_BC)]: { ...gone(), source: "suumo", url: OLD_BC } };

  it("a gone record keyed by the jnc still applies to the ad it was recorded for", () => {
    expect(adAvailability({ source: "suumo", url: OLD_BC }, goneOld)?.state).toBe("gone");
    expect(adAvailability({ source: "suumo", url: "https://suumo.jp/chintai/jnc_000109828511/" }, goneOld)?.state).toBe("gone");
  });

  it("does not apply to the re-posted ad, which stays live", () => {
    expect(adAvailability({ source: "suumo", url: NEW_BC }, goneOld)).toBeUndefined();
    const reposted = listing({ sourceListings: [{ source: "suumo", url: NEW_BC }, { source: "athome", url: ATHOME, availability: gone() }] });
    const merged = withAvailability(reposted, goneOld);
    expect(merged).toBe(reposted);
    expect(isRentedOut(merged)).toBe(false);
    expect(isLikelyRented(merged)).toBe(false);
  });

  it("finds this ad's own check in the history when a later check of another bc became the record", () => {
    const records: AvailabilityMap = { [adKey("suumo", NEW_BC)]: {
      ...listed("2026-10-05T00:00:00.000Z"), source: "suumo", url: NEW_BC,
      history: [{ ...gone("2026-09-30T00:00:00.000Z"), url: OLD_BC }],
    } as AvailabilityMap[string] };
    expect(adAvailability({ source: "suumo", url: OLD_BC }, records)?.state).toBe("gone");
    expect(adAvailability({ source: "suumo", url: NEW_BC }, records)?.state).toBe("listed");
  });

  it("applies a browser mark to its own bc only (marks use the same jnc key)", () => {
    const marks: AvailabilityMap = { [adKey("suumo", OLD_BC)]: { ...gone(), method: "manual", evidence: "marked gone by hand", source: "suumo", url: OLD_BC } };
    expect(adAvailability({ source: "suumo", url: OLD_BC }, marks)?.method).toBe("manual");
    expect(adAvailability({ source: "suumo", url: NEW_BC }, marks)).toBeUndefined();
  });

  it("leaves other portals keyed as before", () => {
    const other = "https://www.athome.co.jp/chintai/1132839134/?DOWN=2";
    expect(adAvailability({ source: "athome", url: other }, { [adKey("athome", ATHOME)]: { ...gone(), source: "athome", url: ATHOME } })?.state).toBe("gone");
  });
});

describe("filters and counts", () => {
  const rented = listing({ sourceListings: [{ source: "suumo", url: SUUMO, availability: gone() }, { source: "athome", url: ATHOME, availability: gone() }] });
  it("hides rented-out properties by default, and can show or isolate them", () => {
    expect(matchesListing(rented, EMPTY_FILTERS)).toBe(false);
    expect(matchesListing(rented, { ...EMPTY_FILTERS, rentedOut: "show" })).toBe(true);
    expect(matchesListing(rented, { ...EMPTY_FILTERS, rentedOut: "only" })).toBe(true);
    expect(matchesListing(listing(), { ...EMPTY_FILTERS, rentedOut: "only" })).toBe(false);
    expect(matchesListing(listing(), EMPTY_FILTERS)).toBe(true);
  });
  it("counts them for the header", () => {
    expect(lifecycleCounts([rented, listing()]).rentedOutCount).toBe(1);
  });
});

describe("describeAvailability", () => {
  it("explains the state in plain language", () => {
    expect(describeAvailability(undefined)).toBe("not checked");
    expect(describeAvailability(gone())).toBe("gone · checked 2026-09-30 · HTTP 404");
    expect(describeAvailability({ ...listed(), method: "manual" })).toContain("marked by hand");
  });
});

describe("the day a check was made", () => {
  it("is the calendar day in Japan, not in UTC", () => {
    // 20:30 UTC on 30 September is 05:30 on 1 October in Japan.
    const early: AdAvailability = { ...gone(), checkedAt: "2026-09-30T20:30:00.000Z" };
    expect(japanDate(early.checkedAt)).toBe("2026-10-01");
    expect(describeAvailability(early)).toBe("gone · checked 2026-10-01 · HTTP 404");
    expect(japanDate("2026-09-30T05:00:00.000Z")).toBe("2026-09-30");
    expect(japanDate("2026-09-30")).toBe("2026-09-30");
    expect(japanDate("not a date")).toBe("not a date");
  });
});
