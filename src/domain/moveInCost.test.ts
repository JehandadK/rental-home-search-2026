import { describe, expect, it } from "vitest";
import {
  parkingMonthlyYen,
  computeMoveInCosts,
  DEFAULT_MOVE_IN_ASSUMPTIONS,
  monthlyExtrasYen,
  monthlyOutlay,
  parkingChargeYen,
  scoredMonthlyCost,
  stayCost,
  sunkCostInMonths,
} from "./moveInCost";
import type { EnrichedListing } from "./types";

const listing = (over: Partial<EnrichedListing> = {}): EnrichedListing => ({
  name: "L",
  address: "埼玉県草加市",
  rent: 100_000,
  layout: "2LDK",
  sizeM2: 50,
  builtYear: 2010,
  stationWalkMin: 8,
  url: null,
  source: "test",
  geocoded: true,
  ...over,
});

describe("computeMoveInCosts", () => {
  it("uses the figures printed on the listing", () => {
    const c = computeMoveInCosts(
      listing({ depositYen: 200_000, keyMoneyYen: 100_000, cleaningFeeYen: 55_000 }),
    );
    expect(c.deposit).toBe(200_000);
    expect(c.keyMoney).toBe(100_000);
    expect(c.cleaningFee).toBe(55_000);
    expect(c.estimated).toEqual({ deposit: false, keyMoney: false, agencyFee: true, guarantorFee: true, cleaningFee: false });
    expect(c.urTerms).toBe(false);
  });

  it("falls back to assumptions and flags them as estimated", () => {
    const c = computeMoveInCosts(listing());
    expect(c.deposit).toBe(100_000); // 1 month
    expect(c.keyMoney).toBe(100_000); // 1 month
    expect(c.cleaningFee).toBe(60_000); // 50㎡ × ¥1,200
    expect(c.estimated.deposit).toBe(true);
    expect(c.estimated.keyMoney).toBe(true);
    expect(c.estimated.cleaningFee).toBe(true);
  });

  it("treats a stated zero as real (礼金ゼロ is a genuine saving)", () => {
    const c = computeMoveInCosts(listing({ keyMoneyYen: 0, depositYen: 0 }));
    expect(c.keyMoney).toBe(0);
    expect(c.estimated.keyMoney).toBe(false);
  });

  it("counts key money, fees and cleaning as fully sunk", () => {
    const c = computeMoveInCosts(
      listing({ depositYen: 0, keyMoneyYen: 100_000, cleaningFeeYen: 50_000 }),
    );
    // 礼金 100k + agency 110k + guarantor 50k + insurance 20k + cleaning 50k
    expect(c.sunkCost).toBe(330_000);
    expect(c.refundable).toBe(0);
  });

  it("treats the deposit as mostly refundable", () => {
    const c = computeMoveInCosts(
      listing({ depositYen: 200_000, keyMoneyYen: 0, cleaningFeeYen: 0 }),
    );
    // 30% of the deposit is lost to 原状回復, 70% comes back.
    expect(c.refundable).toBe(140_000);
    // Sunk = 60k lost deposit + agency 110k + guarantor 50k + insurance 20k.
    expect(c.sunkCost).toBe(240_000);
  });

  it("penalises key money far more than an equal deposit", () => {
    const withKeyMoney = computeMoveInCosts(
      listing({ depositYen: 0, keyMoneyYen: 200_000, cleaningFeeYen: 0 }),
    );
    const withDeposit = computeMoveInCosts(
      listing({ depositYen: 200_000, keyMoneyYen: 0, cleaningFeeYen: 0 }),
    );
    expect(withKeyMoney.totalUpfront).toBe(withDeposit.totalUpfront); // same cash
    expect(withKeyMoney.sunkCost).toBeGreaterThan(withDeposit.sunkCost); // not the same cost
    expect(withKeyMoney.sunkCost - withDeposit.sunkCost).toBe(140_000);
  });

  it("adds up the upfront total", () => {
    const c = computeMoveInCosts(
      listing({ depositYen: 100_000, keyMoneyYen: 100_000, cleaningFeeYen: 50_000 }),
    );
    // 100k + 100k + 110k agency + 50k guarantor + 20k insurance + 50k cleaning
    // + 100k first month
    expect(c.totalUpfront).toBe(530_000);
    expect(c.firstMonthRent).toBe(100_000);
  });

  it("estimates cleaning from floor area with a floor value", () => {
    expect(computeMoveInCosts(listing({ sizeM2: 80 })).cleaningFee).toBe(96_000);
    expect(computeMoveInCosts(listing({ sizeM2: 10 })).cleaningFee).toBe(30_000); // minimum
    expect(computeMoveInCosts(listing({ sizeM2: null })).cleaningFee).toBe(30_000);
  });

  it("honours a fully refundable deposit assumption", () => {
    const c = computeMoveInCosts(listing({ depositYen: 200_000, keyMoneyYen: 0 }), {
      ...DEFAULT_MOVE_IN_ASSUMPTIONS,
      depositLossRate: 0,
    });
    expect(c.refundable).toBe(200_000);
  });
});

describe("sunkCostInMonths", () => {
  it("normalises by rent so cheap and expensive flats compare fairly", () => {
    const cheap = listing({ rent: 50_000, depositYen: 0, keyMoneyYen: 50_000 });
    const dear = listing({ rent: 150_000, depositYen: 0, keyMoneyYen: 150_000 });
    const a = sunkCostInMonths(computeMoveInCosts(cheap), cheap.rent);
    const b = sunkCostInMonths(computeMoveInCosts(dear), dear.rent);
    // Both are "1 month key money" deals, so both land in the same ballpark
    // rather than differing by the 3× factor of their raw yen amounts.
    expect(a).toBeGreaterThan(2);
    expect(b).toBeGreaterThan(2);
    expect(a / b).toBeLessThan(1.6);
  });

  it("shows flat fees biting harder on cheap flats", () => {
    // ¥20k insurance and the ¥30k minimum clean are fixed, so as a share of
    // rent they hurt a ¥50k flat far more than a ¥150k one — worth surfacing
    // rather than hiding, since it is a real cost of moving cheap.
    const cheap = listing({ rent: 50_000, sizeM2: 25, depositYen: 0, keyMoneyYen: 0 });
    const dear = listing({ rent: 150_000, sizeM2: 75, depositYen: 0, keyMoneyYen: 0 });
    const a = sunkCostInMonths(computeMoveInCosts(cheap), cheap.rent);
    const b = sunkCostInMonths(computeMoveInCosts(dear), dear.rent);
    expect(a).toBeGreaterThan(b);
  });

  it("returns 0 for a zero rent rather than dividing by zero", () => {
    const c = computeMoveInCosts(listing({ rent: 0 }));
    expect(sunkCostInMonths(c, 0)).toBe(0);
  });
});

describe("nested cost blocks from detail-page imports", () => {
  it("reads figures nested under costs when top-level fields are absent", () => {
    const c = computeMoveInCosts(
      listing({ depositYen: null, keyMoneyYen: null, costs: { depositYen: 85_000, keyMoneyYen: 85_000 } }),
    );
    expect(c.deposit).toBe(85_000);
    expect(c.keyMoney).toBe(85_000);
    expect(c.estimated.deposit).toBe(false);
    expect(c.estimated.keyMoney).toBe(false);
  });

  it("prefers the top-level figure when both are present", () => {
    const c = computeMoveInCosts(
      listing({ depositYen: 100_000, costs: { depositYen: 999_000 } }),
    );
    expect(c.deposit).toBe(100_000);
  });

  it("treats a nested zero as stated, not missing", () => {
    const c = computeMoveInCosts(listing({ costs: { keyMoneyYen: 0 } }));
    expect(c.keyMoney).toBe(0);
    expect(c.estimated.keyMoney).toBe(false);
  });
});

describe("parking costs", () => {
  const withParking = (p: Partial<import("./types").ParkingInfo> | null) =>
    listing({ costs: { parking: p as import("./types").ParkingInfo | null } });

  it("reads the monthly charge from structured parking data", () => {
    expect(parkingMonthlyYen(withParking({ monthlyYen: 7700, available: true }))).toBe(7700);
  });

  it("returns 0 when no space is available (nothing to pay)", () => {
    expect(parkingMonthlyYen(withParking({ monthlyYen: null, available: false }))).toBe(0);
  });

  it("treats free on-site parking as 0, not unknown", () => {
    expect(parkingMonthlyYen(withParking({ monthlyYen: 0, available: true }))).toBe(0);
  });

  it("returns null when the listing says nothing about parking", () => {
    expect(parkingMonthlyYen(listing())).toBeNull();
  });

  it("falls back to a flat parkingYen figure", () => {
    expect(parkingMonthlyYen(listing({ costs: { parkingYen: 9000 } }))).toBe(9000);
  });
});

describe("monthlyOutlay", () => {
  const parked = { monthlyYen: 8_000, available: true, location: "onsite" as const, distanceM: null, raw: "敷地内8000円" };

  it("adds recurring extras listed outside rent, and parking only when asked", () => {
    const l = listing({ rent: 80_000, costs: { parking: parked, monthlyExtrasYen: 1_100 } });
    expect(monthlyOutlay(l, false)).toBe(81_100);
    expect(monthlyOutlay(l, true)).toBe(89_100);
  });

  it("is plain rent when the ad lists nothing else", () => {
    expect(monthlyOutlay(listing({ rent: 80_000 }), true)).toBe(80_000);
  });
});

describe("stayCost", () => {
  it("adds two years of monthly payments to the sunk move-in money", () => {
    // Defaults on ¥100k rent, 50㎡: key money 100k + agency 110k + guarantor 50k
    // + insurance 20k + cleaning 60k + 30% of the 100k deposit = ¥370k sunk.
    const cost = stayCost(listing(), DEFAULT_MOVE_IN_ASSUMPTIONS, false);
    expect(cost).toEqual({ months: 24, monthly: 100_000, sunk: 370_000, total: 2_770_000, parkingUnknown: false });
  });

  it("follows the move-in assumptions and the stay length", () => {
    const cost = stayCost(listing({ depositYen: 0, keyMoneyYen: 0, cleaningFeeYen: 0 }),
      { ...DEFAULT_MOVE_IN_ASSUMPTIONS, agencyFeeMonths: 0.55 }, false, 12);
    expect(cost.sunk).toBe(55_000 + 50_000 + 20_000);
    expect(cost.total).toBe(cost.sunk + 12 * 100_000);
  });

  it("flags parking that should count but has no stated price", () => {
    expect(stayCost(listing(), DEFAULT_MOVE_IN_ASSUMPTIONS, true).parkingUnknown).toBe(true);
    expect(stayCost(listing(), DEFAULT_MOVE_IN_ASSUMPTIONS, false).parkingUnknown).toBe(false);
    expect(stayCost(listing({ costs: { parkingYen: 0 } }), DEFAULT_MOVE_IN_ASSUMPTIONS, true).parkingUnknown).toBe(false);
  });
});

describe("fee-note charges", () => {
  const notes = "※退去時クリーニング費用【82500円（税込）】鍵交換費用33000円～(税込)　入居安心サポート（2200円(税込)/月）抗菌施工代16500円(税込)";

  it("adds itemised signing fees to the sunk cost and uses a stated cleaning fee", () => {
    const base = computeMoveInCosts(listing());
    const c = computeMoveInCosts(listing({ costs: { feeNotes: notes, oneOffFeesYen: 320 } }));
    expect(c.otherFeeItems).toEqual([{ label: "鍵交換費用", yen: 33_000 }, { label: "抗菌施工代", yen: 16_500 }]);
    expect(c.otherFees).toBe(49_500);
    expect(c.cleaningFee).toBe(82_500);
    expect(c.estimated.cleaningFee).toBe(false);
    // The garbled stored total (320) is ignored in favour of the itemised text.
    expect(c.sunkCost).toBe(base.sunkCost - base.cleaningFee + 82_500 + 49_500);
    expect(c.totalUpfront).toBe(base.totalUpfront - base.cleaningFee + 82_500 + 49_500);
  });

  it("leaves out a single fee larger than a month's rent as a typo", () => {
    const c = computeMoveInCosts(listing({ rent: 62_000, costs: { feeNotes: "ホームアシスト2416500円(初期)　鍵交換費38500円(初期)" } }));
    expect(c.otherFeeItems).toEqual([{ label: "鍵交換費", yen: 38_500 }]);
  });

  it("falls back to the stored total when the notes carry no amounts", () => {
    const c = computeMoveInCosts(listing({ costs: { feeNotes: "備考：[物件コード]016201-10688c", oneOffFeesYen: 16_500 } }));
    expect(c.otherFees).toBe(16_500);
  });

  it("counts monthly charges from the notes in the monthly outlay", () => {
    expect(monthlyOutlay(listing({ rent: 80_000, costs: { feeNotes: notes, monthlyExtrasYen: 99 } }), false)).toBe(82_200);
  });
});

describe("stated fees and UR terms", () => {
  const assumed = computeMoveInCosts(listing());

  it("honours a stated agency fee", () => {
    const c = computeMoveInCosts(listing({ costs: { agencyFeeYen: 0 } }));
    expect(c.agencyFee).toBe(0);
    expect(c.estimated).toMatchObject({ agencyFee: false, guarantorFee: true });
    expect(c.sunkCost).toBe(assumed.sunkCost - 110_000);
    expect(computeMoveInCosts(listing({ costs: { agencyFeeYen: 55_000 } })).agencyFee).toBe(55_000);
  });

  it("keeps the guarantor company for a portal ad that says 保証人不要 (no personal guarantor)", () => {
    const c = computeMoveInCosts(listing({ costs: { guarantorRequired: false } }));
    expect(c.guarantorFee).toBe(50_000);
    expect(c.sunkCost).toBe(assumed.sunkCost);
  });

  it("uses what UR's own ad states", () => {
    const c = computeMoveInCosts(listing({
      source: "ur",
      name: "コンフォール松原 3-201",
      costs: { depositYen: 190_000, keyMoneyYen: 0, renewalFeeYen: 0, agencyFeeYen: 0, guarantorRequired: false, adminFeeYen: 5_000 },
    }));
    expect(c).toMatchObject({ deposit: 190_000, keyMoney: 0, agencyFee: 0, guarantorFee: 0, urTerms: true });
    expect(c.estimated).toMatchObject({ deposit: false, keyMoney: false, agencyFee: false, guarantorFee: false });
  });

  it("applies UR terms to a portal ad of a UR room that leaves them out", () => {
    const c = computeMoveInCosts(listing({ source: "suumo", name: "ＵＲコンフォール松原", costs: { adminFeeYen: 5_000 } }));
    // Two months of rent before 共益費, no key money, agency fee or guarantor.
    expect(c).toMatchObject({ deposit: 190_000, keyMoney: 0, agencyFee: 0, guarantorFee: 0, urTerms: true });
    expect(c.estimated).toMatchObject({ deposit: false, keyMoney: false, agencyFee: false, guarantorFee: false });
  });

  it("keeps what a UR portal ad does state", () => {
    const c = computeMoveInCosts(listing({ name: "ＵＲコンフォール松原", depositYen: 180_000, costs: { guarantorRequired: true } }));
    expect(c.deposit).toBe(180_000);
    expect(c.guarantorFee).toBe(50_000);
  });

  it("leaves other listings on the assumptions", () => {
    const c = computeMoveInCosts(listing({ name: "URBAN HOUSE" }));
    expect(c).toEqual(assumed);
    expect(c).toMatchObject({ agencyFee: 110_000, guarantorFee: 50_000, urTerms: false });
  });
});

describe("parking a household with a car would pay", () => {
  const park = (available: boolean, monthlyYen: number | null) =>
    listing({ rent: 80_000, parking: { available, monthlyYen, location: null, distanceM: null, raw: "x" } });

  it("is unknown, never ¥0, when the ad gives no price or no space", () => {
    expect(parkingChargeYen(listing())).toBeNull();
    expect(parkingChargeYen(park(true, null))).toBeNull();
    // No space on site: the car goes to a lot elsewhere, at an unstated price.
    expect(parkingChargeYen(park(false, null))).toBeNull();
    expect(parkingChargeYen(park(true, 0))).toBe(0);
    expect(parkingChargeYen(park(true, 7_700))).toBe(7_700);
    expect(parkingChargeYen(listing({ costs: { parkingYen: 9_000 } }))).toBe(9_000);
  });

  it("flags a home with no space as an unknown parking cost", () => {
    const cost = stayCost(park(false, null), DEFAULT_MOVE_IN_ASSUMPTIONS, true);
    expect(cost.parkingUnknown).toBe(true);
    expect(cost.monthly).toBe(80_000);
  });

  it("scores an unstated price at the assumed charge, so saying less is not cheaper", () => {
    const stated = scoredMonthlyCost(park(true, 8_000), true, 8_800);
    expect(stated).toEqual({ yen: 88_000, parkingYen: 8_000, parkingAssumed: false });
    for (const silent of [listing({ rent: 80_000 }), park(true, null), park(false, null)]) {
      const assumed = scoredMonthlyCost(silent, true, 8_800);
      expect(assumed).toEqual({ yen: 88_800, parkingYen: 8_800, parkingAssumed: true });
      expect(assumed.yen).toBeGreaterThanOrEqual(stated.yen);
    }
    expect(scoredMonthlyCost(park(true, 0), true, 8_800).yen).toBe(80_000);
  });

  it("counts no parking at all for a household without a car, and adds the recurring extras", () => {
    expect(scoredMonthlyCost(park(true, 8_000), false, 8_800)).toEqual({ yen: 80_000, parkingYen: 0, parkingAssumed: false });
    const extras = listing({ rent: 80_000, costs: { monthlyExtrasYen: 1_100 } });
    expect(scoredMonthlyCost(extras, false, 8_800).yen).toBe(monthlyOutlay(extras, false));
  });
});

describe("a parking charge above the rent", () => {
  const park = (rent: number, monthlyYen: number) =>
    listing({ rent, parking: { available: true, monthlyYen, location: null, distanceM: 420, raw: "近隣420m126000円" } });

  it("is taken for a misprint: unknown for scoring, still shown as printed", () => {
    const misprint = park(83_000, 126_000);
    expect(parkingChargeYen(misprint)).toBeNull();
    expect(parkingMonthlyYen(misprint)).toBe(126_000);
    const cost = stayCost(misprint, DEFAULT_MOVE_IN_ASSUMPTIONS, true);
    expect(cost.parkingUnknown).toBe(true);
    expect(cost.monthly).toBe(83_000);
    expect(monthlyOutlay(misprint, true)).toBe(83_000);
    expect(scoredMonthlyCost(misprint, true, 8_800)).toEqual({ yen: 91_800, parkingYen: 8_800, parkingAssumed: true });
  });

  it("applies to the nested costs.parkingYen too", () => {
    expect(parkingChargeYen(listing({ rent: 83_000, costs: { parkingYen: 126_000 } }))).toBeNull();
  });

  it("keeps a high but plausible charge", () => {
    const dear = park(213_000, 36_300);
    expect(parkingChargeYen(dear)).toBe(36_300);
    expect(stayCost(dear, DEFAULT_MOVE_IN_ASSUMPTIONS, true).parkingUnknown).toBe(false);
    expect(scoredMonthlyCost(dear, true, 8_800).yen).toBe(249_300);
  });
});

describe("a monthly extra that is really a one-off", () => {
  it("moves a disinfection fee labelled monthly to the signing fees", () => {
    const l = listing({ rent: 78_000, costs: { feeNotes: "備考：消毒代17050円(月額)" } });
    expect(monthlyExtrasYen(l)).toBe(0);
    expect(monthlyOutlay(l, false)).toBe(78_000);
    const c = computeMoveInCosts(l);
    expect(c.otherFeeItems).toEqual([{ label: "消毒代", yen: 17_050 }]);
    expect(c.otherFees).toBe(17_050);
  });

  it("keeps legitimate recurring extras monthly", () => {
    const a = listing({ rent: 95_000, costs: { feeNotes: "町会費:4800円/月" } });
    expect(monthlyExtrasYen(a)).toBe(4_800);
    expect(computeMoveInCosts(a).otherFeeItems).toEqual([]);
    const b = listing({ rent: 89_500, costs: { feeNotes: "サイワクラブ会費 3000円/月、サイワあんしんサポート 2750円/月" } });
    expect(monthlyExtrasYen(b)).toBe(5_750);
    expect(computeMoveInCosts(b).otherFeeItems).toEqual([]);
  });

  it("applies the same threshold to a stored monthly total with no fee notes", () => {
    const l = listing({ rent: 86_000, costs: { monthlyExtrasYen: 24_880 } });
    expect(monthlyExtrasYen(l)).toBe(0);
    expect(monthlyOutlay(l, false)).toBe(86_000);
    expect(computeMoveInCosts(l).otherFeeItems).toEqual([{ label: "Extras listed as monthly", yen: 24_880 }]);
    const small = listing({ rent: 86_000, costs: { monthlyExtrasYen: 1_100 } });
    expect(monthlyExtrasYen(small)).toBe(1_100);
    expect(computeMoveInCosts(small).otherFeeItems).toEqual([]);
  });

  it("still drops a relabelled item that exceeds a month's rent", () => {
    const l = listing({ rent: 60_000, costs: { feeNotes: "消毒代70000円(月額)" } });
    expect(monthlyExtrasYen(l)).toBe(0);
    expect(computeMoveInCosts(l).otherFeeItems).toEqual([]);
  });
});
