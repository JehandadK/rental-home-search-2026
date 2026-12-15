import { describe, expect, it } from "vitest";
import {
  markRank,
  matchesMarkFilter,
  summarizeMarks,
  type ListingMark,
} from "./marks";

describe("matchesMarkFilter", () => {
  const cases: [ListingMark | undefined, boolean, boolean, boolean, boolean, boolean][] = [
    //              all  hideRuledOut  shortlist  unmarked  ruledOut
    ["shortlisted", true, true, true, false, false],
    ["applied", true, true, true, false, false],
    ["taken", true, false, false, false, true],
    ["not-interested", true, false, false, false, true],
    ["no-foreigners", true, false, false, false, true],
    [undefined, true, true, false, true, false],
  ];

  it("shows each mark under the filters that should include it", () => {
    for (const [mark, all, hideRuledOut, shortlist, unmarked, ruledOut] of cases) {
      expect(matchesMarkFilter(mark, "all"), String(mark)).toBe(all);
      expect(matchesMarkFilter(mark, "hideRuledOut"), String(mark)).toBe(hideRuledOut);
      expect(matchesMarkFilter(mark, "shortlist"), String(mark)).toBe(shortlist);
      expect(matchesMarkFilter(mark, "unmarked"), String(mark)).toBe(unmarked);
      expect(matchesMarkFilter(mark, "ruledOut"), String(mark)).toBe(ruledOut);
    }
  });
});

describe("markRank", () => {
  it("orders candidates before undecided before ruled out", () => {
    expect(markRank("shortlisted")).toBeLessThan(markRank(undefined));
    expect(markRank(undefined)).toBeLessThan(markRank("taken"));
    expect(markRank("applied")).toBe(markRank("shortlisted"));
    expect(markRank("no-foreigners")).toBe(markRank("taken"));
  });
});

describe("summarizeMarks", () => {
  it("counts candidates and ruled-out marks, ignoring the undecided", () => {
    expect(
      summarizeMarks(["shortlisted", "applied", "taken", undefined, "no-foreigners"]),
    ).toEqual({ candidates: 2, ruledOut: 2, total: 4 });
    expect(summarizeMarks([])).toEqual({ candidates: 0, ruledOut: 0, total: 0 });
  });
});
