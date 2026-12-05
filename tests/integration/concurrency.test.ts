/**
 * Races that matter when many customers and several API instances hit the system at once.
 * All of them are resolved by the database (conditional updates, row locks, unique indexes).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ALICE, BOB, createOrder, createTestContext, jobs, makeOverdue, pay, stockOf, type TestContext } from './helpers.ts';
import { QUEUES } from '@fena/core';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());
beforeEach(() => ctx.reset());

describe('concurrency', () => {
  it('never oversells: 10 parallel orders for the last unit -> exactly one succeeds', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        createOrder(ctx.app, { email: i % 2 ? ALICE : BOB, items: [{ productId: 'prd_chair', quantity: 1 }] }),
      ),
    );
    const codes = results.map((r) => r.res.statusCode).sort();
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(9);
    expect(await stockOf(ctx.db, 'prd_chair')).toBe(0);
  });

  it('multi-product orders in opposite order do not deadlock', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        createOrder(ctx.app, {
          email: ALICE,
          items:
            i % 2
              ? [{ productId: 'prd_oak_desk', quantity: 1 }, { productId: 'prd_headphones', quantity: 1 }]
              : [{ productId: 'prd_headphones', quantity: 1 }, { productId: 'prd_oak_desk', quantity: 1 }],
        }),
      ),
    );
    expect(results.every((r) => r.res.statusCode === 201)).toBe(true);
    expect(await stockOf(ctx.db, 'prd_oak_desk')).toBe(2);
    expect(await stockOf(ctx.db, 'prd_headphones')).toBe(15);
  });

  it('double-click / parallel payments with different keys charge exactly once', async () => {
    const { body: created } = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] });
    const results = await Promise.all(Array.from({ length: 5 }, () => pay(ctx.app, created, 'success')));
    const codes = results.map((r) => r.res.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(results.filter((r) => r.body.code === 'ORDER_ALREADY_PAID')).toHaveLength(4);
    // ...and exactly one confirmation email was queued.
    expect(await jobs(ctx.db, QUEUES.emailSend)).toHaveLength(1);
  });

  it('a coupon raced by two orders is granted to only one', async () => {
    const results = await Promise.all(
      ['prd_oak_desk', 'prd_sofa'].map((productId) =>
        createOrder(ctx.app, { email: ALICE, items: [{ productId, quantity: 1 }], couponCode: 'WELCOME10' }),
      ),
    );
    expect(results.map((r) => r.res.statusCode).sort()).toEqual([201, 409]);
  });

  it('payment racing the expiry: exactly one wins and the state stays consistent', async () => {
    const { body: created } = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] });
    await makeOverdue(ctx.db, created.order.id);
    const [payment] = await Promise.all([
      pay(ctx.app, created, 'success'),
      ctx.handlers[QUEUES.orderExpire]([{ data: { orderId: created.order.id } }] as never),
    ]);
    expect(payment.res.statusCode).toBe(409);
    expect(payment.body.code).toBe('ORDER_EXPIRED');
    expect(await stockOf(ctx.db, 'prd_oak_desk')).toBe(12); // released exactly once
  });
});
