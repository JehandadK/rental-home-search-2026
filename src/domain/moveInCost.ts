/**
 * Japanese move-in costs (初期費用) and, more importantly, how much of that
 * money you never see again.
 *
 * What comes back, and what does not:
 *
 *   敷金 shikikin (deposit)   — security. Refunded at move-out MINUS 原状回復
 *                               (restoration) deductions. Normal wear usually
 *                               returns 60–80%; the rest is effectively spent.
 *   礼金 reikin (key money)   — a gift to the landlord. Never returned.
 *   清掃費 cleaning fee       — never returned. Either charged upfront as a
 *                               定額クリーニング費 or taken out of the deposit.
 *   仲介手数料 agency fee     — never returned (≈1 month + tax).
 *   保証会社 guarantor fee    — never returned (≈50–100% of a month).
 *   火災保険 fire insurance   — never returned (≈¥15–20k per 2 years).
 *
 * Scoring therefore penalises **sunk cost**, not headline cash: a ¥200k
 * deposit that mostly comes back is far cheaper than ¥100k of key money.
 *
 * UR賃貸 leases directly: no key money, agency fee or guarantor company, and
 * a two-month deposit. Its own ads state that; for a portal ad of a UR room
 * those terms fill whatever the ad leaves out.
 *
 * Monthly costs follow the same rule as the move-in ones: a figure the ad
 * prints is used as it is, and one it omits is never read as ¥0. The
 * displayed monthly total leaves an unknown parking charge out and is flagged
 * (`StayCost.parkingUnknown`); the score charges an assumed typical price
 * instead (`scoredMonthlyCost`), so an ad that says less never looks cheaper.
 */
import type { EnrichedListing, MoveInCosts, ParkingInfo } from "./types";
import { parseFeeNotes, sumFees, type FeeItem } from "./feeNotes";
import { isUrListing, UR_DEPOSIT_MONTHS } from "./ur";

export interface MoveInAssumptions {
  /** Deposit when the listing does not state one, in months of rent. */
  defaultDepositMonths: number;
  /** Key money when the listing does not state one, in months of rent. */
  defaultKeyMoneyMonths: number;
  /** Agency commission, in months of rent (1 month + 10% tax ≈ 1.1). */
  agencyFeeMonths: number;
  /** Guarantor company's initial fee, in months of rent. */
  guarantorFeeMonths: number;
  /** Fire insurance premium for the contract term, in yen. */
  fireInsuranceYen: number;
  /**
   * Cleaning fee when not stated, in yen per ㎡ (定額クリーニング費 is
   * commonly ¥1,000–1,500/㎡ for a family flat).
   */
  cleaningFeePerM2: number;
  /** Minimum cleaning fee in yen, for very small units. */
  cleaningFeeMinimum: number;
  /**
   * Share of the deposit typically lost to 原状回復 at move-out (0–1).
   * 0.3 means you expect ~70% of the deposit back.
   */
  depositLossRate: number;
  /** Include the first month's rent in the upfront total. */
  includeFirstMonthRent: boolean;
}

export const DEFAULT_MOVE_IN_ASSUMPTIONS: MoveInAssumptions = {
  defaultDepositMonths: 1,
  defaultKeyMoneyMonths: 1,
  agencyFeeMonths: 1.1,
  guarantorFeeMonths: 0.5,
  fireInsuranceYen: 20_000,
  cleaningFeePerM2: 1_200,
  cleaningFeeMinimum: 30_000,
  depositLossRate: 0.3,
  includeFirstMonthRent: true,
};

const round = (n: number) => Math.round(n);

/**
 * Work out the full move-in picture for a listing.
 *
 * Figures printed on the listing are used as-is; anything missing falls back
 * to the assumptions above and is flagged as estimated so the UI can say so.
 */
export function computeMoveInCosts(
  listing: EnrichedListing,
  assumptions: MoveInAssumptions = DEFAULT_MOVE_IN_ASSUMPTIONS,
): MoveInCosts {
  const rent = listing.rent;

  // Sources differ in shape: the SUUMO scraper writes the figures at the top
  // level, while richer detail-page imports nest them under `costs`. Prefer
  // whichever actually states a value so real data always beats an estimate.
  const statedDeposit = firstStated(listing.depositYen, listing.costs?.depositYen);
  const statedKeyMoney = firstStated(listing.keyMoneyYen, listing.costs?.keyMoneyYen);
  // Fee notes can state the cleaning fee (or that none is charged), and
  // itemise the other signing charges.
  const notes = parseFeeNotes(listing.costs?.feeNotes);
  const statedCleaning = firstStated(listing.cleaningFeeYen, listing.costs?.cleaningFeeYen, notes.cleaningYen);
  const otherFeeItems = otherSigningFees(listing);
  const otherFees = sumFees(otherFeeItems);

  const depositStated = statedDeposit != null;
  const keyMoneyStated = statedKeyMoney != null;
  const cleaningStated = statedCleaning != null;
  // A stated 仲介手数料 (0 when the landlord leases directly) replaces the
  // assumed fee. The guarantor company is waived only on UR's terms: portal
  // ads' `guarantorRequired: false` often comes from 保証人不要 (no personal
  // guarantor) next to 保証会社利用必, so it is not trusted to drop the fee.
  const statedAgencyFee = listing.costs?.agencyFeeYen ?? null;
  const agencyStated = statedAgencyFee != null;
  const ur = isUrListing(listing);
  const noGuarantorCompany = ur && listing.costs?.guarantorRequired !== true;

  const deposit = depositStated
    ? statedDeposit
    : ur
      // UR's deposit is months of rent before 共益費, which `rent` includes.
      ? round((rent - (listing.costs?.adminFeeYen ?? 0)) * UR_DEPOSIT_MONTHS)
      : round(rent * assumptions.defaultDepositMonths);
  const keyMoney = keyMoneyStated
    ? statedKeyMoney
    : ur ? 0 : round(rent * assumptions.defaultKeyMoneyMonths);
  const cleaningFee = cleaningStated
    ? statedCleaning
    : estimateCleaningFee(listing.sizeM2, assumptions);

  const agencyFee = agencyStated ? statedAgencyFee : ur ? 0 : round(rent * assumptions.agencyFeeMonths);
  const guarantorFee = noGuarantorCompany ? 0 : round(rent * assumptions.guarantorFeeMonths);
  const fireInsurance = assumptions.fireInsuranceYen;
  const firstMonthRent = assumptions.includeFirstMonthRent ? rent : 0;

  const totalUpfront =
    deposit + keyMoney + agencyFee + guarantorFee + fireInsurance + cleaningFee + otherFees + firstMonthRent;

  // The deposit is the only refundable component, and only partly so:
  // restoration costs are deducted from it on the way out.
  const depositLost = round(deposit * assumptions.depositLossRate);
  const refundable = deposit - depositLost;

  // Money that never comes back. First month's rent buys you a month of
  // housing, so it is excluded — it is not a premium for taking the place.
  const sunkCost =
    keyMoney + agencyFee + guarantorFee + fireInsurance + cleaningFee + otherFees + depositLost;

  return {
    deposit,
    keyMoney,
    agencyFee,
    guarantorFee,
    fireInsurance,
    cleaningFee,
    otherFees,
    otherFeeItems,
    firstMonthRent,
    totalUpfront,
    sunkCost,
    refundable,
    estimated: {
      deposit: !depositStated && !ur,
      keyMoney: !keyMoneyStated && !ur,
      agencyFee: !agencyStated && !ur,
      guarantorFee: !noGuarantorCompany,
      cleaningFee: !cleaningStated,
    },
    urTerms: ur,
  };
}

/**
 * A single recurring extra above this share of the rent is taken for a one-off
 * the ad mislabelled as monthly ("消毒代17050円(月額)" on a ¥78,000 flat:
 * disinfection is always paid at signing; "くらしーど24880円(月額)" on ¥85–96k
 * flats: a support package sold per contract). Legitimate recurring extras in
 * the data total at most ¥5,750 and each is under 7% of the rent (町会費 4,800
 * on 95,000; サイワクラブ会費 3,000; 水道料 4,500 on 110,000; バイク置場
 * 3,300), while the mislabelled ones are 22–29%.
 */
export const MONTHLY_EXTRA_ONE_OFF_RENT_SHARE = 0.1;

/** Label for a stored monthly-extras total moved to the signing fees. */
const MISFILED_MONTHLY_LABEL = "Extras listed as monthly";

interface ExtraCharges {
  /** Signing charges beyond the modelled ones, before the typo filter. */
  signing: readonly FeeItem[];
  /** Recurring charges outside rent that plausibly recur. */
  monthly: readonly FeeItem[];
}

/**
 * Split the ad's extra charges into signing and monthly ones. Itemised from
 * the fee notes when they carry any amounts; otherwise the stored
 * `oneOffFeesYen` and `monthlyExtrasYen` totals, which come from another
 * portal's text that this listing no longer holds. A monthly figure above
 * `MONTHLY_EXTRA_ONE_OFF_RENT_SHARE` of the rent moves to the signing side.
 */
function extraCharges(listing: EnrichedListing): ExtraCharges {
  const { rent } = listing;
  const tooBigForMonthly = (yen: number) => rent > 0 && yen > rent * MONTHLY_EXTRA_ONE_OFF_RENT_SHARE;
  const notes = parseFeeNotes(listing.costs?.feeNotes);
  if (notes.hasAmounts) {
    return {
      signing: [...notes.signing, ...notes.monthly.filter(({ yen }) => tooBigForMonthly(yen))],
      monthly: notes.monthly.filter(({ yen }) => !tooBigForMonthly(yen)),
    };
  }
  const oneOff = listing.costs?.oneOffFeesYen;
  const monthly = listing.costs?.monthlyExtrasYen;
  const signing: FeeItem[] = oneOff ? [{ label: "Other one-off fees", yen: oneOff }] : [];
  if (!monthly) return { signing, monthly: [] };
  if (tooBigForMonthly(monthly)) {
    return { signing: [...signing, { label: MISFILED_MONTHLY_LABEL, yen: monthly }], monthly: [] };
  }
  return { signing, monthly: [{ label: "Monthly extras", yen: monthly }] };
}

/**
 * Signing charges beyond the modelled ones (see `extraCharges`), including a
 * "monthly" extra that is really a one-off.
 *
 * A single item costing more than a month's rent is taken for a typo in the
 * ad ("ホームアシスト2416500円" on a ¥62,000 flat) and left out: real ones —
 * key exchange, deodorising, a disaster kit — are a fraction of the rent.
 */
function otherSigningFees(listing: EnrichedListing): readonly FeeItem[] {
  return extraCharges(listing).signing.filter(({ yen }) => listing.rent <= 0 || yen <= listing.rent);
}

/**
 * Recurring monthly charges outside rent: itemised from the fee notes when
 * they carry amounts, else the stored `monthlyExtrasYen`. An item above
 * `MONTHLY_EXTRA_ONE_OFF_RENT_SHARE` of the rent is not counted: it is a
 * one-off mislabelled as monthly and is costed once at signing instead.
 */
export function monthlyExtrasYen(listing: EnrichedListing): number {
  return sumFees(extraCharges(listing).monthly);
}

/** First value that the source actually stated (0 is a real value, null is not). */
function firstStated(...values: (number | null | undefined)[]): number | null {
  for (const v of values) if (v != null) return v;
  return null;
}

/** 定額クリーニング費 scales with floor area; fall back to the minimum. */
function estimateCleaningFee(sizeM2: number | null, assumptions: MoveInAssumptions): number {
  if (sizeM2 == null) return assumptions.cleaningFeeMinimum;
  return Math.max(assumptions.cleaningFeeMinimum, round(sizeM2 * assumptions.cleaningFeePerM2));
}

/**
 * Sunk cost expressed in months of rent — the fairest way to compare a
 * ¥60k flat against a ¥150k one, and what the scorer normalises.
 */
export function sunkCostInMonths(costs: MoveInCosts, rent: number): number {
  return rent > 0 ? costs.sunkCost / rent : 0;
}

/**
 * Monthly parking charge as the ad prints it, in yen — for display.
 *
 * In Saitama a car space is almost always billed separately from rent, so a
 * ¥80,000 flat with ¥8,000 parking really costs ¥88,000 a month if you own a
 * car. Returns 0 when parking is free or the ad says there is no space to pay
 * for, and null when the listing simply does not say. For what a household
 * with a car would pay, use `parkingChargeYen`: no space is not a ¥0 space.
 */
export function parkingMonthlyYen(listing: EnrichedListing): number | null {
  const structured = parkingInfo(listing);
  if (structured) {
    if (!structured.available) return 0; // no space to pay for
    return structured.monthlyYen;
  }
  return listing.costs?.parkingYen ?? null;
}

/**
 * The structured parking record, wherever the pipeline put it. The backfill
 * writes it at the top level; richer detail imports nest it under `costs`.
 */
export function parkingInfo(listing: EnrichedListing): ParkingInfo | null {
  return listing.parking ?? listing.costs?.parking ?? null;
}

/**
 * What keeping a car at this home costs each month, or null when the ad does
 * not settle it. Four cases are unknown, and none of them is ¥0:
 *
 *   - the ad says nothing about parking;
 *   - it states a space without a price;
 *   - it states that there is no space: the car then goes to a monthly lot
 *     nearby, at a price the ad does not give;
 *   - it states a charge above the rent, which is a misprint ("近隣420m126000円"
 *     on a ¥83,000 flat, almost certainly 12,600; real charges run ¥550–36,300
 *     on rents of ¥55k and up). Like a missing price, it falls back to the
 *     assumed typical charge in the score. `parkingMonthlyYen` still shows the
 *     figure as printed.
 */
export function parkingChargeYen(listing: EnrichedListing): number | null {
  const structured = parkingInfo(listing);
  if (structured && !structured.available) return null;
  const stated = structured ? structured.monthlyYen : listing.costs?.parkingYen ?? null;
  if (stated != null && listing.rent > 0 && stated > listing.rent) return null;
  return stated;
}

/**
 * Money that leaves the account every month, as far as the ad states it:
 * rent (already including 管理費・共益費), recurring extras the ad lists
 * outside rent (サポート費 …), and parking when the household keeps a car.
 *
 * An unknown parking charge adds nothing here, so this is a lower bound for
 * those homes; `stayCost` flags them (`parkingUnknown`) and the views mark the
 * figure. The score does not use this lower bound: see `scoredMonthlyCost`.
 */
export function monthlyOutlay(listing: EnrichedListing, includeParking: boolean): number {
  const parking = includeParking ? parkingChargeYen(listing) ?? 0 : 0;
  return listing.rent + monthlyExtrasYen(listing) + parking;
}

/** The monthly cost the rent criterion scores, and how parking entered it. */
export interface ScoredMonthlyCost {
  /** Rent, recurring extras and, when parking counts, the stated or assumed charge. */
  yen: number;
  /** The parking charge counted in `yen`; 0 when parking does not count. */
  parkingYen: number;
  /** True when `parkingYen` is the assumption, because the ad gives no price. */
  parkingAssumed: boolean;
}

/**
 * The monthly cost to score. It is the displayed `monthlyOutlay`, except that
 * with parking counted a home whose ad gives no price is charged
 * `parkingIfUnstatedYen` instead of nothing.
 *
 * Why an assumption: about seven ads in ten give no parking price. Scoring
 * those on rent alone made each look cheaper than the same home with its
 * price printed, so saying less ranked higher. Leaving the rent criterion
 * unscored for them would drop the most important criterion for most of the
 * market. A typical local charge treats the unknown as neither free nor
 * dear, the same way an unstated 敷金 or 礼金 is costed above, and the score
 * part says that it was assumed.
 */
export function scoredMonthlyCost(
  listing: EnrichedListing,
  includeParking: boolean,
  parkingIfUnstatedYen: number,
): ScoredMonthlyCost {
  const stated = includeParking ? parkingChargeYen(listing) : 0;
  const parkingYen = stated ?? parkingIfUnstatedYen;
  return {
    yen: listing.rent + monthlyExtrasYen(listing) + parkingYen,
    parkingYen,
    parkingAssumed: stated == null,
  };
}

/** A standard Japanese lease runs two years before 更新. */
export const STAY_MONTHS = 24;

/** What a stay of `months` really costs, as one comparable number. */
export interface StayCost {
  months: number;
  /** Monthly outlay (see `monthlyOutlay`). */
  monthly: number;
  /** Move-in money that never comes back (see `computeMoveInCosts`). */
  sunk: number;
  /** sunk + monthly × months. */
  total: number;
  /**
   * Parking was meant to count but the listing does not say what it costs
   * (no price, or no space on site), so `monthly` and `total` leave it out.
   */
  parkingUnknown: boolean;
}

/**
 * Total cost of living somewhere for `months`: the sunk move-in money plus
 * every monthly payment. The refundable part of the deposit is excluded, and
 * so is 更新料 — it falls due when a two-year lease is renewed, not within it.
 */
export function stayCost(
  listing: EnrichedListing,
  assumptions: MoveInAssumptions,
  includeParking: boolean,
  months: number = STAY_MONTHS,
): StayCost {
  const monthly = monthlyOutlay(listing, includeParking);
  const sunk = computeMoveInCosts(listing, assumptions).sunkCost;
  return {
    months,
    monthly,
    sunk,
    total: sunk + monthly * months,
    parkingUnknown: includeParking && parkingChargeYen(listing) == null,
  };
}
