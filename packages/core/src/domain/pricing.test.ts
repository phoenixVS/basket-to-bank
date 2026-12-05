import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { divRoundHalfUp, priceOrder, type PricingInput, type PricingLineInput } from './pricing.ts';

const desk: PricingLineInput = { productId: 'desk', productName: 'Desk', category: 'furniture', unitPriceNetMinor: 34900, quantity: 1 };
const phones: PricingLineInput = { productId: 'phones', productName: 'Phones', category: 'electronics', unitPriceNetMinor: 19900, quantity: 2 };
const lamp: PricingLineInput = { productId: 'lamp', productName: 'Lamp', category: null, unitPriceNetMinor: 2999, quantity: 3 };

const base: PricingInput = { currency: 'GBP', deliveryCountry: 'GB', lines: [desk], coupon: null };

describe('priceOrder', () => {
  it('applies 20% UK VAT on the net amount', () => {
    const r = priceOrder(base);
    expect(r.totals).toEqual({
      subtotalNetMinor: 34900,
      discountMinor: 0,
      netAfterDiscountMinor: 34900,
      vatRateBps: 2000,
      vatMinor: 6980,
      totalMinor: 41880,
    });
  });

  it('applies 23% Irish VAT for IE delivery', () => {
    const r = priceOrder({ ...base, currency: 'EUR', deliveryCountry: 'IE', lines: [{ ...desk, unitPriceNetMinor: 39900 }] });
    expect(r.totals.vatRateBps).toBe(2300);
    expect(r.totals.vatMinor).toBe(9177); // 39900 * 0.23
    expect(r.totals.totalMinor).toBe(49077);
  });

  it('multiplies unit price by quantity', () => {
    const r = priceOrder({ ...base, lines: [phones] });
    expect(r.lines[0]!.lineNetMinor).toBe(39800);
  });

  it('applies a whole-order coupon (category null) to every line, before VAT', () => {
    const r = priceOrder({ ...base, lines: [desk, phones, lamp], coupon: { code: 'WELCOME10', discountBps: 1000, category: null } });
    expect(r.couponEligibleLines).toBe(3);
    // 3490 + 3980 + 900 (8997 * 10% = 899.7 -> 900)
    expect(r.totals.discountMinor).toBe(8370);
    expect(r.totals.netAfterDiscountMinor).toBe(83697 - 8370);
    expect(r.totals.vatMinor).toBe(divRoundHalfUp((83697 - 8370) * 2000, 10000));
  });

  it('applies a category coupon only to lines of that category', () => {
    const r = priceOrder({ ...base, lines: [desk, phones], coupon: { code: 'SOFA20', discountBps: 2000, category: 'furniture' } });
    expect(r.lines.map((l) => l.lineDiscountMinor)).toEqual([6980, 0]);
    expect(r.couponEligibleLines).toBe(1);
  });

  it('reports zero eligible lines when the coupon category does not match', () => {
    const r = priceOrder({ ...base, lines: [phones], coupon: { code: 'SOFA20', discountBps: 2000, category: 'furniture' } });
    expect(r.couponEligibleLines).toBe(0);
    expect(r.totals.discountMinor).toBe(0);
  });

  it('never applies a category coupon to uncategorised products', () => {
    const r = priceOrder({ ...base, lines: [lamp], coupon: { code: 'TECH15', discountBps: 1500, category: 'electronics' } });
    expect(r.couponEligibleLines).toBe(0);
  });

  it('supports fractional percentages (12.5%) with half-up rounding', () => {
    const r = priceOrder({ ...base, lines: [{ ...lamp, quantity: 1 }], coupon: { code: 'SAVE12', discountBps: 1250, category: null } });
    expect(r.totals.discountMinor).toBe(375); // 2999 * 0.125 = 374.875 -> 375
  });

  it('rounds half up', () => {
    expect(divRoundHalfUp(5, 2)).toBe(3);
    expect(divRoundHalfUp(4, 2)).toBe(2);
    expect(divRoundHalfUp(14999, 10000)).toBe(1);
    expect(divRoundHalfUp(15000, 10000)).toBe(2);
  });

  it('rejects invalid input', () => {
    expect(() => priceOrder({ ...base, lines: [] })).toThrow();
    expect(() => priceOrder({ ...base, lines: [{ ...desk, quantity: 0 }] })).toThrow();
    expect(() => priceOrder({ ...base, lines: [{ ...desk, unitPriceNetMinor: 1.5 }] })).toThrow();
    expect(() => priceOrder({ ...base, coupon: { code: 'X', discountBps: 10001, category: null } })).toThrow();
  });

  it('rejects totals that would overflow storage', () => {
    expect(() => priceOrder({ ...base, lines: [{ ...desk, unitPriceNetMinor: 100_000_000, quantity: 100 }] })).toThrow(/maximum/);
  });

  describe('invariants (property-based)', () => {
    const line = fc.record({
      productId: fc.uuid(),
      productName: fc.string(),
      category: fc.constantFrom('furniture' as const, 'electronics' as const, null),
      unitPriceNetMinor: fc.integer({ min: 0, max: 500_000 }),
      quantity: fc.integer({ min: 1, max: 100 }),
    });
    const input = fc.record({
      currency: fc.constantFrom('GBP' as const, 'EUR' as const),
      deliveryCountry: fc.constantFrom('GB' as const, 'IE' as const),
      lines: fc.array(line, { minLength: 1, maxLength: 20 }),
      coupon: fc.option(
        fc.record({
          code: fc.constant('C'),
          discountBps: fc.integer({ min: 1, max: 10000 }),
          category: fc.constantFrom('furniture' as const, 'electronics' as const, null),
        }),
        { nil: null },
      ),
    });

    it('total = net - discount + VAT, all non-negative integers, discount <= net', () => {
      fc.assert(
        fc.property(input, (i) => {
          const { totals, lines } = priceOrder(i);
          for (const v of Object.values(totals)) expect(Number.isSafeInteger(v) && v >= 0).toBe(true);
          expect(totals.totalMinor).toBe(totals.subtotalNetMinor - totals.discountMinor + totals.vatMinor);
          expect(totals.discountMinor).toBeLessThanOrEqual(totals.subtotalNetMinor);
          for (const l of lines) expect(l.lineDiscountMinor).toBeLessThanOrEqual(l.lineNetMinor);
        }),
      );
    });

    it('a coupon never increases the total', () => {
      fc.assert(
        fc.property(input, (i) => {
          const withCoupon = priceOrder(i).totals.totalMinor;
          const without = priceOrder({ ...i, coupon: null }).totals.totalMinor;
          expect(withCoupon).toBeLessThanOrEqual(without);
        }),
      );
    });
  });
});
