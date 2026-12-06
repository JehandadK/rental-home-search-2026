import { describe, expect, it } from "vitest";
import { isSameStation, stationKey } from "./japaneseText";

describe("stationKey", () => {
  it("drops the 駅 suffix, bracketed aliases and a leading line name", () => {
    expect(stationKey("獨協大学前駅")).toBe("獨協大学前");
    expect(stationKey("獨協大学前（草加松原）駅")).toBe("獨協大学前");
    expect(stationKey("獨協大学前〈草加松原〉")).toBe("獨協大学前");
    expect(stationKey("東武スカイツリーライン新田（埼玉）駅")).toBe("新田");
    expect(stationKey("武蔵野線越谷レイクタウン駅")).toBe("越谷レイクタウン");
  });

  it("folds ヶ and ケ, but keeps が: 霞ケ関 and 霞が関 are two stations", () => {
    expect(isSameStation("南鳩ヶ谷駅", "南鳩ケ谷")).toBe(true);
    expect(isSameStation("霞ケ関", "霞が関")).toBe(false);
  });

  it("tells different stations apart, and matches nothing to an empty name", () => {
    expect(isSameStation("新田駅", "草加")).toBe(false);
    expect(isSameStation("駅", "")).toBe(false);
  });
});
