import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ALICE, BOB, createOrder, createTestContext, jobs, key, stockOf, type TestContext } from './helpers.ts';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());
beforeEach(() => ctx.reset());

describe('order creation', () => {
  it('creates an order with server-side pricing, reserves stock and schedules expiry in the same transaction', async () => {
    const { res, body } = await createOrder(ctx.app, {
      email: 'Alice@Example.co.uk ', // case/whitespace-insensitive lookup
      items: [
        { productId: 'prd_sofa', quantity: 1 },
        { productId: 'prd_headphones', quantity: 2 },
      ],
      couponCode: 'sofa20',
    });

    expect(res.statusCode).toBe(201);
    expect(body.accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const { order } = body;
    expect(order).toMatchObject({ currency: 'GBP', deliveryCountry: 'GB', paymentStatus: 'pending', status: 'awaiting_payment' });
    expect(order.totals).toEqual({
      subtotalNetMinor: 119700,
      discountMinor: 15980, // 20% of the sofa only (furniture coupon)
      netAfterDiscountMinor: 103720,
      vatRateBps: 2000,
      vatMinor: 20744,
      totalMinor: 124464,
    });
    expect(order.availableActions).toEqual(['pay']);

    const ttlMs = new Date(order.expiresAt).getTime() - new Date(order.createdAt).getTime();
    expect(ttlMs).toBeGreaterThan(599_000);
    expect(ttlMs).toBeLessThan(601_000);

    expect(await stockOf(ctx.db, 'prd_sofa')).toBe(2);
    expect(await stockOf(ctx.db, 'prd_headphones')).toBe(23);

    const expiryJobs = await jobs(ctx.db, 'order-expire');
    expect(expiryJobs).toHaveLength(1);
    expect(expiryJobs[0]!.data.orderId).toBe(order.id);
    expect(Math.abs(new Date(expiryJobs[0]!.start_after).getTime() - new Date(order.expiresAt).getTime())).toBeLessThan(1000);
  });

  it('uses the customer currency and Irish VAT for IE customers', async () => {
    const { body } = await createOrder(ctx.app, { email: BOB, items: [{ productId: 'prd_headphones', quantity: 1 }] });
    expect(body.order.currency).toBe('EUR');
    expect(body.order.totals).toMatchObject({ subtotalNetMinor: 22900, vatRateBps: 2300, vatMinor: 5267, totalMinor: 28167 });
  });

  it('rejects an unknown email and creates nothing', async () => {
    const { res, body } = await createOrder(ctx.app, { email: 'nobody@example.com', items: [{ productId: 'prd_sofa', quantity: 1 }] });
    expect(res.statusCode).toBe(422);
    expect(body.code).toBe('CUSTOMER_NOT_FOUND');
    expect(await stockOf(ctx.db, 'prd_sofa')).toBe(3);
    expect(await jobs(ctx.db, 'order-expire')).toHaveLength(0);
  });

  it('rejects products that have no price in the customer currency', async () => {
    const { res, body } = await createOrder(ctx.app, { email: BOB, items: [{ productId: 'prd_keyboard', quantity: 1 }] });
    expect(res.statusCode).toBe(422);
    expect(body.code).toBe('PRODUCT_NOT_SOLD_IN_CURRENCY');
  });

  it('rejects unknown products', async () => {
    const { body } = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_nope', quantity: 1 }] });
    expect(body.code).toBe('PRODUCT_NOT_FOUND');
  });

  it('rejects insufficient stock and rolls back stock already reserved for other lines', async () => {
    const { res, body } = await createOrder(ctx.app, {
      email: ALICE,
      items: [
        { productId: 'prd_headphones', quantity: 1 },
        { productId: 'prd_monitor', quantity: 1 }, // 0 in stock, backorder not allowed
      ],
    });
    expect(res.statusCode).toBe(409);
    expect(body.code).toBe('OUT_OF_STOCK');
    expect(await stockOf(ctx.db, 'prd_headphones')).toBe(25);
  });

  it('allows backorders for products that permit selling when out of stock', async () => {
    const { res } = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_lamp', quantity: 2 }] });
    expect(res.statusCode).toBe(201);
    expect(await stockOf(ctx.db, 'prd_lamp')).toBe(-2);
  });

  describe('coupons', () => {
    it('rejects expired coupons', async () => {
      const { body } = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_sofa', quantity: 1 }], couponCode: 'OLD50' });
      expect(body.code).toBe('COUPON_EXPIRED');
    });

    it("rejects another customer's coupon", async () => {
      const { body } = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_sofa', quantity: 1 }], couponCode: 'TECH15' });
      expect(body.code).toBe('COUPON_INVALID');
    });

    it('rejects a category coupon when no line matches the category', async () => {
      const { body } = await createOrder(ctx.app, {
        email: ALICE,
        items: [{ productId: 'prd_headphones', quantity: 1 }],
        couponCode: 'SOFA20',
      });
      expect(body.code).toBe('COUPON_NOT_APPLICABLE');
    });

    it('is single-use: reserved by a pending order, so a second order cannot use it', async () => {
      const first = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_sofa', quantity: 1 }], couponCode: 'WELCOME10' });
      expect(first.res.statusCode).toBe(201);
      const second = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }], couponCode: 'WELCOME10' });
      expect(second.res.statusCode).toBe(409);
      expect(second.body.code).toBe('COUPON_ALREADY_USED');
    });
  });

  describe('idempotency', () => {
    it('replays the original response for a retried request instead of creating a second order', async () => {
      const k = key();
      const body = { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] };
      const a = await createOrder(ctx.app, body, k);
      const b = await createOrder(ctx.app, body, k);
      expect(a.res.statusCode).toBe(201);
      expect(b.res.statusCode).toBe(200);
      expect(b.res.headers['idempotent-replayed']).toBe('true');
      expect(b.body.order.id).toBe(a.body.order.id);
      expect(b.body.accessToken).toBe(a.body.accessToken);
      expect(await stockOf(ctx.db, 'prd_oak_desk')).toBe(11);
    });

    it('rejects reuse of a key with a different body', async () => {
      const k = key();
      await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] }, k);
      const b = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 2 }] }, k);
      expect(b.res.statusCode).toBe(422);
      expect(b.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('releases the key when the request fails, so a corrected retry can succeed', async () => {
      const k = key();
      const failed = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_monitor', quantity: 1 }] }, k);
      expect(failed.res.statusCode).toBe(409);
      const ok = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_monitor', quantity: 1 }] }, k);
      expect(ok.res.statusCode).toBe(409); // still out of stock: re-executed, not replayed
      expect(ok.res.headers['idempotent-replayed']).toBeUndefined();
    });
  });

  it('quote prices an order without side effects', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders/quote',
      payload: { email: BOB, items: [{ productId: 'prd_headphones', quantity: 2 }], couponCode: 'TECH15' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().totals).toMatchObject({ subtotalNetMinor: 45800, discountMinor: 6870 });
    expect(await stockOf(ctx.db, 'prd_headphones')).toBe(25);
    expect(await jobs(ctx.db, 'order-expire')).toHaveLength(0);
  });
});
