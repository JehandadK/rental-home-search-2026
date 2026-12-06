import { describe, expect, it } from "vitest";
import { japanDay } from "./dates";

describe("japanDay", () => {
  it("gives the day in Japan, not the UTC day", () => {
    // 23:30 UTC on the 5th is 08:30 on the 6th in Japan.
    expect(japanDay("2026-12-05T23:30:00.000Z")).toBe("2026-12-06");
    expect(japanDay("2026-12-05T14:59:59.000Z")).toBe("2026-12-05");
    expect(japanDay("2026-12-05T15:00:00.000Z")).toBe("2026-12-06");
  });

  it("keeps text that is not a timestamp", () => {
    expect(japanDay("unknown")).toBe("unknown");
  });
});
