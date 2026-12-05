import { QUEUES } from '@fena/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ALICE,
  createOrder,
  createTestContext,
  customerCounts,
  getOrder,
  job,
  jobs,
  key,
  makeOverdue,
  pay,
  stockOf,
  type TestContext,
} from './helpers.ts';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());
beforeEach(() => ctx.reset());

const orderSofa = () =>
  createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_sofa', quantity: 2 }], couponCode: 'SOFA20' }).then((r) => r.body);

describe('payments', () => {
  it('a failed attempt keeps the order payable; a later success confirms it', async () => {
    const created = await orderSofa();
    const failed = await pay(ctx.app, created, 'failure');
    expect(failed.res.statusCode).toBe(200);
    expect(failed.body).toMatchObject({ paymentStatus: 'failed', status: 'awaiting_payment', availableActions: ['pay'] });

    const ok = await pay(ctx.app, created, 'success');
    expect(ok.body).toMatchObject({ paymentStatus: 'paid', status: 'confirmed', availableActions: ['refund'] });
    expect(ok.body.paidAt).not.toBeNull();
    expect(ok.body.paymentAttempts.map((a) => a.outcome)).toEqual(['failure', 'success']);
    expect(ok.body.events.map((e) => e.type)).toEqual(['order.created', 'payment.failed', 'payment.succeeded']);
  });

  it('on success: updates completed-orders counter and queues the confirmation email atomically', async () => {
    const before = await customerCounts(ctx.db, ALICE);
    const created = await orderSofa();
    await pay(ctx.app, created, 'success');
    expect((await customerCounts(ctx.db, ALICE)).completed).toBe(before.completed + 1);
    const emailJobs = await jobs(ctx.db, QUEUES.emailSend);
    expect(emailJobs).toHaveLength(1);
    const order = await getOrder(ctx.app, created);
    expect(order.notifications).toEqual([{ type: 'order_confirmation', status: 'pending', attempts: 0, sentAt: null }]);
  });

  it('a rejected payment enqueues nothing (job creation rolls back with the transaction)', async () => {
    const created = await orderSofa();
    await pay(ctx.app, created, 'success');
    await pay(ctx.app, created, 'success'); // 409
    expect(await jobs(ctx.db, QUEUES.emailSend)).toHaveLength(1);
  });

  it('replays a retried payment request with the same idempotency key', async () => {
    const created = await orderSofa();
    const k = key();
    const a = await pay(ctx.app, created, 'success', k);
    const b = await pay(ctx.app, created, 'success', k);
    expect(a.res.statusCode).toBe(200);
    expect(b.res.statusCode).toBe(200);
    expect(b.res.headers['idempotent-replayed']).toBe('true');
    expect(b.body.paymentAttempts).toHaveLength(1);
  });
});

describe('expiry (10 minutes, independent of the browser)', () => {
  it('the delayed job expires an unpaid order and releases stock and coupon', async () => {
    const before = await customerCounts(ctx.db, ALICE);
    const created = await orderSofa();
    expect(await stockOf(ctx.db, 'prd_sofa')).toBe(1);

    // Before the deadline the job is a no-op (e.g. clock skew or early delivery).
    await ctx.handlers[QUEUES.orderExpire](job({ orderId: created.order.id }));
    expect((await getOrder(ctx.app, created)).paymentStatus).toBe('pending');

    await makeOverdue(ctx.db, created.order.id);
    await ctx.handlers[QUEUES.orderExpire](job({ orderId: created.order.id }));

    const order = await getOrder(ctx.app, created);
    expect(order).toMatchObject({ paymentStatus: 'expired', status: 'cancelled', availableActions: [] });
    expect(await stockOf(ctx.db, 'prd_sofa')).toBe(3);
    expect((await customerCounts(ctx.db, ALICE)).abandoned).toBe(before.abandoned + 1);

    // Coupon is usable again.
    const again = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }], couponCode: 'SOFA20' });
    expect(again.res.statusCode).toBe(201);
  });

  it('is idempotent: running twice releases stock once', async () => {
    const created = await orderSofa();
    await makeOverdue(ctx.db, created.order.id);
    await ctx.handlers[QUEUES.orderExpire](job({ orderId: created.order.id }));
    await ctx.handlers[QUEUES.orderExpire](job({ orderId: created.order.id }));
    expect(await stockOf(ctx.db, 'prd_sofa')).toBe(3);
  });

  it('never expires a paid order', async () => {
    const created = await orderSofa();
    await pay(ctx.app, created, 'success');
    await makeOverdue(ctx.db, created.order.id);
    await ctx.handlers[QUEUES.orderExpire](job({ orderId: created.order.id }));
    expect((await getOrder(ctx.app, created)).paymentStatus).toBe('paid');
  });

  it('the sweeper catches overdue orders whose delayed job was lost', async () => {
    const a = await orderSofa();
    const b = (await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] })).body;
    await makeOverdue(ctx.db, a.order.id);
    await ctx.handlers[QUEUES.orderExpireSweep](job({}));
    expect((await getOrder(ctx.app, a)).paymentStatus).toBe('expired');
    expect((await getOrder(ctx.app, b)).paymentStatus).toBe('pending');
  });

  it('a payment after the deadline is rejected and finalises the expiry immediately', async () => {
    const created = await orderSofa();
    await makeOverdue(ctx.db, created.order.id);
    // No expiry job has run yet: the order still says "pending" in the database...
    expect((await getOrder(ctx.app, created)).availableActions).toEqual([]);
    const res = await pay(ctx.app, created, 'success');
    expect(res.res.statusCode).toBe(409);
    expect(res.body.code).toBe('ORDER_EXPIRED');
    // ...but the rejected payment expires it right away.
    expect((await getOrder(ctx.app, created)).paymentStatus).toBe('expired');
    expect(await stockOf(ctx.db, 'prd_sofa')).toBe(3);
  });
});
