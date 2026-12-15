import { describe, expect, it } from "vitest";
import { CHINTAI_CITIES, chintaiKeyFromUrl, chintaiListUrl, parseChintaiKey } from "./chintaiSite";

const soka = { kind: "area", code: CHINTAI_CITIES.Soka } as const;

describe("CHINTAI URL builders", () => {
  it("builds list pages with one filter and a page segment only after page 1", () => {
    expect(chintaiListUrl("saitama", soka)).toBe("https://www.chintai.net/saitama/area/11221/list/");
    expect(chintaiListUrl("saitama", soka, { page: 2 })).toBe("https://www.chintai.net/saitama/area/11221/list/page2/");
    expect(chintaiListUrl("saitama", soka, { filter: "2ldk", page: 2 })).toBe("https://www.chintai.net/saitama/area/11221/list/2ldk/page2/");
    expect(chintaiListUrl("saitama", { kind: "ensen", code: "000004645" })).toBe("https://www.chintai.net/saitama/ensen/000004645/list/");
    expect(() => chintaiListUrl("saitama", soka, { page: 0 })).toThrow();
  });
});

describe("CHINTAI ad keys", () => {
  it("splits Able keys and shares the unit across Able stores", () => {
    const keys = ["0000004160000000005365590005", "0000004260000000005365590005", "0000004310000000005365590005"].map(parseChintaiKey);
    expect(keys[0]).toMatchObject({ shopCode: "000000416", propertyCode: "000000000536559", roomCode: "0005" });
    expect(new Set(keys.map((key) => key.ableUnitKey))).toEqual(new Set(["000000000536559-0005"]));
  });

  it("gives other agents' keys no shared unit key", () => {
    expect(parseChintaiKey("C010095320944430006919700001")).toMatchObject({ shopCode: "C01009532", propertyCode: "094443000691970", roomCode: "0001", ableUnitKey: null });
    expect(() => parseChintaiKey("12345")).toThrow();
  });

  it("reads keys from detail URLs, ignoring list tracking queries", () => {
    expect(chintaiKeyFromUrl("/detail/bk-0000004310000000002058000002/?&prefkey=saitama&listingCnt=0000004310000000002058000002&vm=0")).toBe("0000004310000000002058000002");
    expect(chintaiKeyFromUrl("https://www.chintai.net/detail/tn-0000005120000000008132640002/")).toBe("0000005120000000008132640002");
    expect(chintaiKeyFromUrl("https://www.chintai.net/saitama/bld-1282673/")).toBeNull();
  });
});
