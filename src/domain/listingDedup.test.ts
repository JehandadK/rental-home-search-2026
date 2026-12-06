import { describe, expect, it } from "vitest";
import type { RawListing } from "./types";
import { deduplicateListings, isNewBuild, isSameProperty, mergeDuplicateListings, roomNumberOf } from "./listingDedup";

const make = (over: Partial<RawListing> = {}): RawListing => ({
  id: "suumo-1",
  name: "ＢＬＥＳＳ草加松原 Ｃ棟",
  address: "埼玉県草加市松江１",
  city: "Soka",
  rent: 110_900,
  layout: "2LDK",
  sizeM2: 72.75,
  builtYear: 2018,
  advertisedStation: "獨協大学前駅",
  stationWalkMin: 9,
  url: "https://suumo.example/1",
  source: "suumo",
  building: { floor: "3階" },
  ...over,
});

describe("cross-source listing deduplication", () => {
  it("matches portal ads when nearly all core values agree", () => {
    const athome = make({
      id: "athome-2",
      name: "ＢＬＥＳＳ草加松原　Ｃ棟",
      address: "埼玉県草加市松江１丁目",
      builtYear: 2019,
      url: "https://athome.example/2",
      source: "athome",
    });
    expect(isSameProperty(make(), athome)).toBe(true);
  });

  it("allows small rent and area noise but rejects important differences", () => {
    expect(isSameProperty(make(), make({ source: "athome", rent: 111_500, sizeM2: 72.8 }))).toBe(true);
    expect(isSameProperty(make(), make({ source: "athome", rent: 118_000 }))).toBe(false);
    expect(isSameProperty(make(), make({ source: "athome", sizeM2: 62 }))).toBe(false);
    expect(isSameProperty(make(), make({ source: "athome", layout: "3LDK" }))).toBe(false);
    expect(isSameProperty(make(), make({ source: "athome", building: { floor: "2階" } }))).toBe(false);
  });

  it("matches the same exact unit when portals label a convertible 2LDK plan as 3K", () => {
    const athome = make({
      id: "athome-6968473236",
      source: "athome",
      name: "原越谷ビル",
      address: "埼玉県越谷市越ヶ谷１丁目",
      rent: 75_000,
      layout: "2LDK",
      sizeM2: 66.7,
      builtYear: 1983,
      advertisedStation: "越谷駅",
      stationWalkMin: 3,
      building: { totalFloors: 3 },
    });
    const suumo = make({
      id: "suumo-原越谷ビル-3K-75000",
      name: "原越谷ビル",
      address: "埼玉県越谷市越ヶ谷１",
      rent: 75_000,
      layout: "3K",
      sizeM2: 66.7,
      builtYear: 1982,
      advertisedStation: "越谷駅",
      stationWalkMin: 3,
      building: { floor: "3階" },
    });

    expect(isSameProperty(athome, suumo)).toBe(true);
    expect(deduplicateListings([athome, suumo])).toHaveLength(1);
    expect(isSameProperty(athome, { ...suumo, name: "別のビル" })).toBe(false);
    expect(isSameProperty(athome, { ...suumo, stationWalkMin: 5 })).toBe(false);
  });

  it("matches the same house when portals label a 3DK plan as 3LDK and choose different stations", () => {
    const athome = make({
      id: "athome-1069992888",
      source: "athome",
      name: "花栗戸建Ⅰ",
      address: "埼玉県草加市花栗１丁目",
      rent: 120_000,
      layout: "3DK",
      sizeM2: 85.28,
      builtYear: 1993,
      advertisedStation: "草加駅",
      stationWalkMin: 20,
      building: { totalFloors: 2 },
    });
    const suumo = make({
      id: "suumo-花栗戸建I-3LDK-120000",
      name: "花栗戸建I",
      address: "埼玉県草加市花栗１",
      rent: 120_000,
      layout: "3LDK",
      sizeM2: 85.28,
      builtYear: 1992,
      advertisedStation: "獨協大学前駅",
      stationWalkMin: 20,
      building: { floor: "1-2階" },
    });

    expect(isSameProperty(athome, suumo)).toBe(true);
    expect(deduplicateListings([athome, suumo])).toHaveLength(1);
    expect(isSameProperty(athome, { ...suumo, stationWalkMin: 21 })).toBe(false);
  });

  it("matches a house SUUMO gives as floors 1-2 and AtHome as floor 1", () => {
    // 2026-11-01: 赤山町４丁目貸家Ⅱ, the same house on four portals, was two homes.
    const athome = make({
      id: "athome-1", source: "athome", name: "赤山町４丁目貸家Ⅱ", address: "埼玉県越谷市赤山町４丁目14-8",
      rent: 135_000, layout: "4LDK", sizeM2: 104.34, builtYear: 1995, stationWalkMin: 13, building: { floor: "1階" },
    });
    const suumo = make({
      name: "赤山町４丁目貸家II", address: "埼玉県越谷市赤山町４",
      rent: 135_000, layout: "4LDK", sizeM2: 104.34, builtYear: 1995, stationWalkMin: 13, building: { floor: "1-2階" },
    });
    expect(isSameProperty(athome, suumo)).toBe(true);
    expect(isSameProperty(suumo, { ...athome, building: { floor: "2階" } })).toBe(true);
    expect(isSameProperty(suumo, { ...athome, building: { floor: "1～3階" } })).toBe(true);
  });

  it("keeps a building's own number when a portal appends the floor after a space", () => {
    // RoomSpot "ピカソ４５ 1階" lost its 45 with the floor and never matched SUUMO "ピカソ４５".
    const suumo = make({ name: "ピカソ４５", address: "埼玉県越谷市東越谷１０", rent: 92_000, layout: "2LDK", sizeM2: 75.15, builtYear: 1999, stationWalkMin: null, building: { floor: "1階" } });
    const roomspot = make({ id: "roomspot-1", source: "roomspot", name: "ピカソ４５ 1階", address: "埼玉県越谷市東越谷１０丁目22-14", rent: 92_000, layout: "2LDK", sizeM2: 75.15, builtYear: 2000, stationWalkMin: null, building: { floor: "1階" } });
    expect(isSameProperty(suumo, roomspot)).toBe(true);
    expect(isSameProperty(make({ name: "ピカソ４６" }), { ...roomspot, name: "ピカソ４５ 1階" })).toBe(false);
  });

  it("still keeps floors apart that a range does not cover", () => {
    const athome = make({ id: "athome-1", source: "athome", building: { floor: "3階" } });
    expect(isSameProperty(make({ building: { floor: "1-2階" } }), athome)).toBe(false);
    expect(isSameProperty(make({ building: { floor: "1階" } }), { ...athome, building: { floor: "2階" } })).toBe(false);
    expect(isSameProperty(make({ building: { floor: "B1階" } }), { ...athome, building: { floor: "1階" } })).toBe(false);
  });

  it("treats a dash floor as unknown, not as a conflict", () => {
    const athome = make({
      id: "athome-2",
      source: "athome",
      name: "リーブルファイン草加稲荷Ⅲ２号棟",
      address: "埼玉県草加市稲荷５丁目",
      builtYear: 2022,
      building: { floor: "1階" },
    });
    const suumo = make({
      name: "リーブルファイン草加稲荷3－2号棟",
      builtYear: 2021,
      building: { floor: "-" },
    });
    expect(isSameProperty(suumo, athome)).toBe(true);
  });

  it("matches when one portal appends the floor or room number to the name", () => {
    const athome = make({
      id: "athome-2",
      source: "athome",
      name: "エスタディオ草加",
      address: "埼玉県草加市西町",
      builtYear: 2022,
      building: undefined,
    });
    const roomspot = make({
      id: "roomspot-3",
      source: "roomspot",
      name: "エスタディオ草加 1階",
      address: "埼玉県草加市 西町291-6",
      builtYear: 2022,
      building: { floor: "1階" },
    });
    expect(isSameProperty(athome, roomspot)).toBe(true);
    expect(deduplicateListings([athome, roomspot])).toHaveLength(1);
  });

  it("matches an unhyphenated full lot address and keeps it when merging", () => {
    const coarse = make({
      name: "フェリーチェ", address: "埼玉県草加市西町", rent: 105_000,
      layout: "2SLDK", sizeM2: 69.4, builtYear: 2012, stationWalkMin: 18,
      building: { floor: "2階" },
    });
    const exact = make({
      id: "nifty-felice", source: "nifty", name: "フェリーチェ",
      address: "埼玉県草加市西町544", rent: 105_000, layout: "2SLDK",
      sizeM2: 69.4, builtYear: 2013, stationWalkMin: 18,
      building: { floor: "2階" },
    });

    expect(isSameProperty(coarse, exact)).toBe(true);
    const [merged] = deduplicateListings([coarse, exact]);
    expect(merged.address).toBe("埼玉県草加市西町544");
    expect(merged.sourceListings?.map((r) => r.id)).toContain("nifty-felice");
  });

  it("still rejects different floors and distant rents", () => {
    const base = make({ name: "エスタディオ草加", address: "埼玉県草加市西町" });
    expect(isSameProperty(base, make({ id: "a2", source: "athome", name: "エスタディオ草加 2階", building: { floor: "2階" } }))).toBe(false);
    expect(isSameProperty(base, make({ id: "a3", source: "athome", name: "エスタディオ草加", rent: 95_000 }))).toBe(false);
  });

  it("orders merged references athome → suumo → nifty", () => {
    const nifty = make({ id: "nifty-1", source: "nifty", url: "https://nifty.example/1" });
    const athome = make({ id: "athome-2", source: "athome", url: "https://athome.example/2", builtYear: 2019 });
    const merged = mergeDuplicateListings(nifty, make());
    const all = mergeDuplicateListings(merged, athome);
    expect(all.source).toBe("athome");
    expect(all.url).toBe("https://athome.example/2");
    expect(all.sourceListings?.map(({ source }) => source)).toEqual(["athome", "suumo", "nifty"]);
  });

  it("keeps every portal's photos when cross-listed ads merge", () => {
    const photo = (url: string, source: string) => ({ url, kind: "photo" as const, source });
    const nifty = make({ id: "nifty-1", source: "nifty", url: "https://nifty.example/1", photos: [photo("https://img.example/n", "nifty"), photo("https://img.example/shared", "nifty")] });
    const athome = make({ id: "athome-2", source: "athome", url: "https://athome.example/2", photos: [photo("https://img.example/a", "athome"), photo("https://img.example/shared", "athome")] });
    expect(mergeDuplicateListings(nifty, athome).photos?.map(({ url }) => url)).toEqual([
      "https://img.example/a", "https://img.example/shared", "https://img.example/n",
    ]);
    expect(mergeDuplicateListings(make(), make({ id: "nifty-1", source: "nifty" }))).not.toHaveProperty("photos");
  });

  it("collapses one portal's repeat ads for the same unit, keeping both links", () => {
    expect(isSameProperty(make(), make({ id: "suumo-2" }))).toBe(false);
    const twin = make({ id: "suumo-2", url: "https://suumo.example/2" });
    const result = deduplicateListings([make(), twin]);
    expect(result).toHaveLength(1);
    expect(result[0].sourceListings?.map(({ url }) => url).sort()).toEqual([
      "https://suumo.example/1",
      "https://suumo.example/2",
    ]);
  });

  it("keeps same-portal ads for different units separate", () => {
    const otherFloor = make({ id: "suumo-2", building: { floor: "2階" } });
    const otherRent = make({ id: "suumo-3", rent: 118_000 });
    expect(deduplicateListings([make(), otherFloor])).toHaveLength(2);
    expect(deduplicateListings([make(), otherRent])).toHaveLength(2);
  });

  it("does not let a floorless ad attach a Yahoo ground-floor unit to a third-floor group", () => {
    const common = {
      name: "グランコート草加", address: "埼玉県草加市稲荷6丁目",
      layout: "3LDK", sizeM2: 70.72, builtYear: 1995, stationWalkMin: null,
    };
    const result = deduplicateListings([
      make({ ...common, id: "athome-building", source: "athome", rent: 87000, building: undefined }),
      make({ ...common, id: "nifty-103", source: "nifty", name: "グランコート草加 103", address: "埼玉県草加市稲荷6丁目16-1", rent: 85000, building: { floor: "1階" } }),
      make({ ...common, id: "nifty-303", source: "nifty", name: "グランコート草加 303", address: "埼玉県草加市稲荷6丁目16-1", rent: 87000, building: { floor: "3階" } }),
      make({ ...common, id: "suumo-103", source: "suumo", rent: 85000, building: { floor: "1階" } }),
      make({ ...common, id: "yahoo-0703661102", source: "yahoo", name: "グランコート草加(グランコートソウカ)", rent: 85000, building: { floor: "1階" } }),
    ]);
    expect(result).toHaveLength(2);
    const ground = result.find((r) => r.building?.floor === "1階")!;
    const third = result.find((r) => r.building?.floor === "3階")!;
    expect(ground.rent).toBe(85000);
    expect(ground.sourceListings?.map((r) => r.id).sort()).toEqual(["nifty-103", "suumo-103", "yahoo-0703661102"]);
    expect(third.sourceListings?.map((r) => r.id).sort()).toEqual(["athome-building", "nifty-303"]);
  });

  it("does not bridge conflicting floors through a same-source floorless ad", () => {
    const result = deduplicateListings([
      make({ id: "suumo-unknown", building: undefined }),
      make({ id: "suumo-third", building: { floor: "3階" } }),
      make({ id: "suumo-first", building: { floor: "1階" } }),
    ]);
    expect(result).toHaveLength(2);
    expect(result.find((r) => r.building?.floor === "1階")?.id).toBe("suumo-first");
  });

  it("folds stale history carrying the same portal detail id after facts were corrected", () => {
    const current = make({
      id: "athome-1126471933",
      source: "athome",
      name: "エステートピアゆうⅠ",
      address: "埼玉県草加市松江６丁目",
      rent: 70_500,
      sizeM2: 73.64,
      builtYear: 1998,
      building: { floor: "1-2階" },
      sourceListings: [
        { source: "athome", id: "athome-1126471933", url: "https://athome.example/current" },
        { source: "suumo", id: "suumo-estate", url: "https://suumo.example/current" },
      ],
    });
    const stale = make({
      id: "suumo-estate",
      name: "エステートピアゆうI",
      address: "埼玉県草加市松江６",
      rent: 70_500,
      sizeM2: 73.64,
      builtYear: 1994,
      building: { floor: "1-2階" },
    });

    const result = deduplicateListings([current, stale]);
    expect(result).toHaveLength(1);
    expect(result[0].sourceListings?.map(({ source }) => source)).toEqual(["athome", "suumo"]);
  });

  it("merges two agencies' SUUMO ads for one room code though their figures differ, keeping both links", () => {
    // SUUMO builds a row id from name, layout and rent; the room is the jnc code in the URL.
    const room = "https://suumo.jp/chintai/jnc_000107987942/";
    const first = make({ id: "suumo-ファミールメゾン-3DK-90000", name: "ファミールメゾン", layout: "3DK", sizeM2: 62, builtYear: 1990, url: `${room}?bc=100521444001` });
    const second = make({ id: "suumo-ファミール・メゾン-3LDK-90000", name: "ファミール・メゾン", layout: "3LDK", sizeM2: 60, builtYear: 1989, url: `${room}?bc=100512987367` });
    const result = deduplicateListings([first, second]);
    expect(result).toHaveLength(1);
    expect(result[0].sourceListings?.map(({ url }) => url).sort()).toEqual([second.url, first.url]);
  });

  it("keeps both SUUMO links when two agencies' ads share a built row id", () => {
    const room = "https://suumo.jp/chintai/jnc_000106582077/";
    const first = make({ id: "suumo-row", sizeM2: 60.79, url: `${room}?bc=100525918398` });
    const second = make({ id: "suumo-row", sizeM2: 60.8, url: `${room}?bc=100518802541` });
    const [merged] = deduplicateListings([first, second]);
    expect(merged.sourceListings).toHaveLength(2);
  });

  it("keeps two SUUMO room codes apart though their built row ids are the same", () => {
    const third = make({ id: "suumo-row", sizeM2: 67.13, building: { floor: "3階" }, url: "https://suumo.jp/chintai/jnc_000110005189/?bc=1" });
    const sixth = make({ id: "suumo-row", sizeM2: 67.4, building: { floor: "6階" }, url: "https://suumo.jp/chintai/jnc_000110005190/?bc=2" });
    expect(deduplicateListings([third, sixth])).toHaveLength(2);
  });

  it("does not let a SUUMO ad without a room code join two room codes through a shared row id", () => {
    const third = make({ id: "suumo-row", sizeM2: 67.13, building: { floor: "3階" }, url: "https://suumo.jp/chintai/jnc_000110005189/?bc=1" });
    const plain = make({ id: "suumo-row", sizeM2: 70, building: undefined, url: "https://suumo.jp/chintai/bc_3/" });
    const sixth = make({ id: "suumo-row", sizeM2: 67.4, building: { floor: "6階" }, url: "https://suumo.jp/chintai/jnc_000110005190/?bc=2" });
    expect(deduplicateListings([third, plain, sixth])).toHaveLength(3);
  });

  describe("a room two agencies measured differently", () => {
    const first = make({ id: "nifty-1", source: "nifty", name: "モア・コンフォート", rent: 157_000, sizeM2: 62.1, builtYear: 2004, building: { floor: "1階" } });
    const other = (over: Partial<RawListing> = {}) =>
      make({ id: "athome-1", source: "athome", name: "モア・コンフォート", rent: 157_000, sizeM2: 62.82, builtYear: 2003, building: { floor: "1階" }, ...over });

    it("matches when the building, the floor and the rent agree exactly", () => {
      expect(isSameProperty(first, other())).toBe(true);
      expect(isSameProperty(first, other({ layout: "3LDK", sizeM2: 60 }))).toBe(false);
      expect(isSameProperty(make({ ...first, layout: "3DK" }), other({ layout: "3LDK" }))).toBe(true);
    });

    it("needs the floor from both ads, the same rent and the same building name", () => {
      expect(isSameProperty(first, other({ building: undefined }))).toBe(false);
      expect(isSameProperty(first, other({ building: { floor: "2階" } }))).toBe(false);
      expect(isSameProperty(first, other({ rent: 157_500 }))).toBe(false);
      expect(isSameProperty(first, other({ name: "モア・コンフォートＢ" }))).toBe(false);
      expect(isSameProperty(first, other({ sizeM2: 66 }))).toBe(false);
    });

    it("leaves a new building's alike rooms apart", () => {
      const year = new Date().getFullYear();
      expect(isSameProperty(make({ ...first, builtYear: year }), other({ builtYear: year }))).toBe(false);
    });
  });

  it("finds a row through any ad in it, not only the ad that leads it", () => {
    // Two agencies' SUUMO ads for one room; Nifty copies the figures of the one that does not lead.
    const room = "https://suumo.jp/chintai/jnc_000110109894/";
    const common = { name: "エステートナカムラ", rent: 72_000, layout: "3DK", builtYear: 1990, building: { floor: "2階" } };
    const result = deduplicateListings([
      make({ ...common, id: "suumo-a", sizeM2: 68, url: `${room}?bc=100533662642` }),
      make({ ...common, id: "suumo-b", sizeM2: 64, url: `${room}?bc=100528634770` }),
      make({ ...common, id: "nifty-1", source: "nifty", sizeM2: 64, builtYear: 1991, url: "https://nifty.example/1" }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].sourceListings).toHaveLength(3);
  });

  it("lets a second agency's ad join through another portal's copy of it at the same rent", () => {
    const common = { name: "グランディール西川口", rent: 130_000, layout: "3DK", builtYear: 1990 };
    const result = deduplicateListings([
      make({ ...common, id: "athome-1", source: "athome", sizeM2: 61.11, building: undefined, url: "https://athome.example/1" }),
      make({ ...common, id: "athome-2", source: "athome", sizeM2: 60.9, building: undefined, url: "https://athome.example/2" }),
      make({ ...common, id: "suumo-1", sizeM2: 61.11, url: "https://suumo.jp/chintai/jnc_000110451420/?bc=1" }),
      make({ ...common, id: "suumo-2", sizeM2: 60.9, url: "https://suumo.jp/chintai/jnc_000110451420/?bc=2" }),
    ]);
    expect(result).toHaveLength(1);
    expect(deduplicateListings([...result]).length).toBe(1);
    // The SUUMO room first, then the two AtHome ads: the same single row.
    const reversed = deduplicateListings([
      make({ ...common, id: "suumo-1", sizeM2: 61.11, url: "https://suumo.jp/chintai/jnc_000110451420/?bc=1" }),
      make({ ...common, id: "suumo-2", sizeM2: 60.9, url: "https://suumo.jp/chintai/jnc_000110451420/?bc=2" }),
      make({ ...common, id: "athome-1", source: "athome", sizeM2: 61.11, building: undefined, url: "https://athome.example/1" }),
      make({ ...common, id: "athome-2", source: "athome", sizeM2: 60.9, building: undefined, url: "https://athome.example/2" }),
    ]);
    expect(reversed).toHaveLength(1);
    expect(reversed[0].sourceListings).toHaveLength(4);
    // At another rent the second AtHome ad may be another room, and stays out.
    const dearer = deduplicateListings([
      make({ ...common, id: "athome-1", source: "athome", sizeM2: 61.11, building: undefined, url: "https://athome.example/1" }),
      make({ ...common, id: "athome-2", source: "athome", rent: 131_000, sizeM2: 60.9, building: undefined, url: "https://athome.example/2" }),
      make({ ...common, id: "suumo-1", sizeM2: 61.11, url: "https://suumo.jp/chintai/jnc_000110451420/?bc=1" }),
      make({ ...common, id: "suumo-2", sizeM2: 60.9, url: "https://suumo.jp/chintai/jnc_000110451420/?bc=2" }),
    ]);
    expect(dearer.map((row) => row.sourceListings?.length ?? 1).sort()).toEqual([1, 3]);
  });

  it("keeps the preferred record, fills missing details and retains every link", () => {
    // athome outranks suumo, so its presentation leads the merged row.
    const suumo = make({ parking: { available: true, monthlyYen: 7_700, location: "onsite", distanceM: null, raw: "敷地内7700円" } });
    const athome = make({
      id: "athome-2",
      source: "athome",
      url: "https://athome.example/2",
      builtYear: 2019,
      depositYen: 0,
      keyMoneyYen: 162_000,
      costs: { adminFeeYen: 2_900 },
      parking: null,
    });
    const merged = mergeDuplicateListings(suumo, athome);

    expect(merged.source).toBe("athome");
    expect(merged.costs?.adminFeeYen).toBe(2_900);
    expect(merged.parking?.monthlyYen).toBe(7_700);
    expect(merged.sourceListings).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "athome", url: "https://athome.example/2" }),
      expect.objectContaining({ source: "suumo", url: "https://suumo.example/1" }),
    ]));
  });
  it("matches UR's whole-square-metre area to a portal's exact one", () => {
    // ＵＲアーバンハイツ南前川 3LDK: SUUMO 79.23 m², UR "79㎡" (cut down, never rounded up).
    const suumo = make({ name: "ＵＲアーバンハイツ南前川", address: "埼玉県川口市南前川２", layout: "3LDK", sizeM2: 79.23, rent: 130_800, builtYear: null });
    const ur = make({ id: "ur-50_2220-000000304", source: "ur", name: "URアーバンハイツ南前川", address: "埼玉県川口市南前川2-17-1",
      layout: "3LDK", sizeM2: 79, rent: 130_800, builtYear: null, url: "https://www.ur-net.go.jp/chintai/kanto/saitama/50_2220_room.html?JKSS=000000304" });
    expect(isSameProperty(suumo, ur)).toBe(true);
    expect(isSameProperty(make({ ...suumo, sizeM2: 80.1 }), ur)).toBe(false);
    expect(isSameProperty(make({ ...suumo, sizeM2: 78.7 }), ur)).toBe(false);
    // Between two portals the tolerance stays 0.2 m².
    expect(isSameProperty(suumo, make({ ...suumo, id: "athome-1", source: "athome", sizeM2: 79 }))).toBe(false);
  });

  it("leads with UR's own ad over a portal copy of it", () => {
    const suumo = make({ name: "ＵＲコンフォール松原" });
    const ur = make({ id: "ur-50_4090-3-201", source: "ur", name: "ＵＲコンフォール松原", url: "https://www.ur-net.go.jp/example" });
    const merged = mergeDuplicateListings(suumo, ur);
    expect(merged.source).toBe("ur");
    expect(merged.sourceListings?.map(({ source }) => source)).toEqual(["ur", "suumo"]);
  });

  it("takes the agency name and its store details from the same ad", () => {
    const store = { name: "ハウスコム埼玉(株)草加店", brand: "ハウスコム", company: "ハウスコム埼玉株式会社", branch: "草加店",
      address: "埼玉県草加市氷川町2120-6", prefecture: "埼玉県", city: "草加市", phone: null, licence: null };
    const suumo = make({ agency: store.name, agencyInfo: store });
    const athome = make({ id: "athome-2", source: "athome", url: "https://athome.example/2", agency: "Other store" });
    const merged = mergeDuplicateListings(suumo, athome);
    expect(merged.source).toBe("athome");
    expect(merged).toMatchObject({ agency: "Other store" });
    expect(merged).not.toHaveProperty("agencyInfo");
    expect(mergeDuplicateListings(suumo, { ...athome, agency: undefined })).toMatchObject({ agency: store.name, agencyInfo: store });
    expect(mergeDuplicateListings(make(), { ...athome, agency: undefined })).not.toHaveProperty("agency");
    // Both ads name the same store: the details either one has are kept.
    expect(mergeDuplicateListings(suumo, { ...athome, agency: store.name })).toMatchObject({ agency: store.name, agencyInfo: store });
  });
});

describe("room numbers in ad names", () => {
  const unit = (id: string, source: string, name: string, over: Partial<RawListing> = {}) =>
    make({ id, source, name, address: "千葉県柏市旭町１", rent: 80_000, layout: "2DK", sizeM2: 45, builtYear: 2005, building: undefined, ...over });

  it("reads the number set off by a space or marked 号室, without leading zeros", () => {
    expect(roomNumberOf("シティハイム柏 103")).toBe("103");
    expect(roomNumberOf("グレースゴンゲン 00301")).toBe("301");
    expect(roomNumberOf("ローズハイツ野田愛宕Ａ ６０２号室")).toBe("602");
    expect(roomNumberOf("エスタディオ草加 203 2階")).toBe("203");
    expect(roomNumberOf("シティハイム柏")).toBeUndefined();
  });

  it("leaves a building's own number alone", () => {
    expect(roomNumberOf("サーラ川口１２８")).toBeUndefined();
    expect(roomNumberOf("パレス・２０００")).toBeUndefined();
    expect(roomNumberOf("ピカソ４５ 1階")).toBeUndefined();
  });

  it("keeps rooms 103 and 203 apart when neither ad states a floor", () => {
    const [first, second] = [unit("nifty-103", "nifty", "シティハイム柏 103"), unit("roomspot-203", "roomspot", "シティハイム柏 203")];
    expect(isSameProperty(first, second)).toBe(false);
    expect(deduplicateListings([first, second])).toHaveLength(2);
    // The same number, however it is padded, is still one room.
    expect(isSameProperty(first, unit("roomspot-103", "roomspot", "シティハイム柏 00103"))).toBe(true);
  });

  it("still merges an ad that names the room with one that does not", () => {
    expect(isSameProperty(unit("nifty-103", "nifty", "シティハイム柏 103"), unit("suumo-1", "suumo", "シティハイム柏"))).toBe(true);
  });

  it("does not let an unnumbered ad bridge two numbered rooms into one row", () => {
    const rows = deduplicateListings([
      unit("nifty-103", "nifty", "シティハイム柏 103"),
      unit("suumo-1", "suumo", "シティハイム柏"),
      unit("roomspot-203", "roomspot", "シティハイム柏 203"),
    ]);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.sourceListings?.length ?? 1).sort()).toEqual([1, 2]);
  });

  it("keeps one portal's two numbered rooms apart", () => {
    expect(deduplicateListings([unit("nifty-a", "nifty", "シティハイム柏 103"), unit("nifty-b", "nifty", "シティハイム柏 203")])).toHaveLength(2);
  });
});

describe("the new-building rule's clock", () => {
  it("reads the year when asked, not when the module loaded", () => {
    const built2025 = make({ builtYear: 2025 });
    expect(isNewBuild(built2025, new Date(2026, 5, 1))).toBe(true);
    expect(isNewBuild(built2025, new Date(2027, 5, 1))).toBe(false);
    expect(isNewBuild(make({ builtYear: null }), new Date(2026, 5, 1))).toBe(false);
  });
});
