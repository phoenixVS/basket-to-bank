/**
 * Order pricing: a pure function, so it is unit-testable without a database.
 *
 * Rules (documented business assumptions):
 * - All amounts are integer minor units; product prices exclude VAT.
 * - The coupon discount is applied per eligible line, before VAT (UK/IE practice:
 *   VAT is charged on the discounted consideration).
 * - Coupon with category = null applies to every line; otherwise only to lines of that category.
 * - Rounding: half-up, per line for discounts; VAT is calculated once on the discounted
 *   order net (invoice-level rounding).
 */
import type { Category, Country, Currency } from '@fena/contracts';

/** Standard VAT rates in basis points. Snapshotted onto each order at creation. */
export const STANDARD_VAT_BPS: Record<Country, number> = {
  GB: 2000, // 20%
  IE: 2300, // 23%
};

export const BPS_DENOMINATOR = 10_000;

/** Rounds numerator/denominator half-up, for non-negative integers. */
export function divRoundHalfUp(numerator: number, denominator: number): number {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || numerator < 0 || denominator <= 0) {
    throw new RangeError(`divRoundHalfUp expects non-negative safe integers, got ${numerator}/${denominator}`);
  }
  return Math.floor((2 * numerator + denominator) / (2 * denominator));
}

export function applyBps(amountMinor: number, bps: number): number {
  return divRoundHalfUp(amountMinor * bps, BPS_DENOMINATOR);
}

export interface PricingLineInput {
  productId: string;
  productName: string;
  category: Category | null;
  unitPriceNetMinor: number;
  quantity: number;
}

export interface PricingCoupon {
  code: string;
  discountBps: number;
  category: Category | null;
}

export interface PricingInput {
  currency: Currency;
  deliveryCountry: Country;
  lines: PricingLineInput[];
  coupon: PricingCoupon | null;
}

export interface PricedLine extends PricingLineInput {
  lineNetMinor: number;
  lineDiscountMinor: number;
  couponApplies: boolean;
}

export interface PricingResult {
  currency: Currency;
  deliveryCountry: Country;
  lines: PricedLine[];
  coupon: PricingCoupon | null;
  /** Number of lines the coupon applied to; 0 means the coupon is not applicable. */
  couponEligibleLines: number;
  totals: {
    subtotalNetMinor: number;
    discountMinor: number;
    netAfterDiscountMinor: number;
    vatRateBps: number;
    vatMinor: number;
    totalMinor: number;
  };
}

export function couponAppliesTo(coupon: PricingCoupon, category: Category | null): boolean {
  return coupon.category === null || coupon.category === category;
}

export function priceOrder(input: PricingInput): PricingResult {
  if (input.lines.length === 0) throw new RangeError('An order needs at least one line');
  const { coupon } = input;
  if (coupon && (coupon.discountBps <= 0 || coupon.discountBps > BPS_DENOMINATOR)) {
    throw new RangeError('Coupon discount must be within (0, 100]%');
  }

  const lines: PricedLine[] = input.lines.map((line) => {
    if (!Number.isSafeInteger(line.unitPriceNetMinor) || line.unitPriceNetMinor < 0) {
      throw new RangeError(`Invalid unit price for ${line.productId}`);
    }
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
      throw new RangeError(`Invalid quantity for ${line.productId}`);
    }
    const lineNetMinor = line.unitPriceNetMinor * line.quantity;
    const couponApplies = coupon !== null && couponAppliesTo(coupon, line.category);
    const lineDiscountMinor = couponApplies ? applyBps(lineNetMinor, coupon.discountBps) : 0;
    return { ...line, lineNetMinor, lineDiscountMinor, couponApplies };
  });

  const subtotalNetMinor = sum(lines.map((l) => l.lineNetMinor));
  const discountMinor = sum(lines.map((l) => l.lineDiscountMinor));
  const netAfterDiscountMinor = subtotalNetMinor - discountMinor;
  const vatRateBps = STANDARD_VAT_BPS[input.deliveryCountry];
  const vatMinor = applyBps(netAfterDiscountMinor, vatRateBps);
  const totalMinor = netAfterDiscountMinor + vatMinor;

  if (!Number.isSafeInteger(totalMinor) || totalMinor > 2_000_000_000) {
    // Guard against overflow of the int4 columns; such an order is not realistic anyway.
    throw new RangeError('Order total exceeds the supported maximum');
  }

  return {
    currency: input.currency,
    deliveryCountry: input.deliveryCountry,
    lines,
    coupon,
    couponEligibleLines: lines.filter((l) => l.couponApplies).length,
    totals: { subtotalNetMinor, discountMinor, netAfterDiscountMinor, vatRateBps, vatMinor, totalMinor },
  };
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
