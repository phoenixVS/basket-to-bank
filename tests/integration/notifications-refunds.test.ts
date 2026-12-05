import { QUEUES } from '@fena/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ALICE,
  createOrder,
  createTestContext,
  getOrder,
  job,
  jobs,
  pay,
  refund,
  stockOf,
  type TestContext,
} from './helpers.ts';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());
beforeEach(() => ctx.reset());

async function paidOrder() {
  const { body: created } = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 2 }] });
  await pay(ctx.app, created, 'success');
  return created;
}

async function runEmailJobs() {
  for (const j of await jobs(ctx.db, QUEUES.emailSend)) {
    await ctx.handlers[QUEUES.emailSend](job(j.data));
  }
}

describe('order confirmation email', () => {
  it('sends the confirmation with order details and an access link', async () => {
    const created = await paidOrder();
    await runEmailJobs();
    expect(ctx.mailer.sent).toHaveLength(1);
    const mail = ctx.mailer.sent[0]!;
    expect(mail.to).toBe(ALICE);
    expect(mail.subject).toMatch(/^Order confirmation/);
    expect(mail.text).toContain('2 × Oak Writing Desk');
    expect(mail.text).toContain('Total paid: £837.60'); // 69800 + 20% VAT
    expect(mail.text).toContain(`#token=${created.accessToken}`);
    expect((await getOrder(ctx.app, created)).notifications[0]).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('a temporary failure is retried without affecting the paid order', async () => {
    const created = await paidOrder();
    const [emailJob] = await jobs(ctx.db, QUEUES.emailSend);
    ctx.mailer.failNext = 2;

    await expect(ctx.handlers[QUEUES.emailSend](job(emailJob!.data))).rejects.toThrow(/temporary/);
    await expect(ctx.handlers[QUEUES.emailSend](job(emailJob!.data))).rejects.toThrow(/temporary/);
    let order = await getOrder(ctx.app, created);
    expect(order.paymentStatus).toBe('paid');
    expect(order.notifications[0]).toMatchObject({ status: 'pending', attempts: 2 });

    await ctx.handlers[QUEUES.emailSend](job(emailJob!.data)); // pg-boss retry succeeds
    order = await getOrder(ctx.app, created);
    expect(order.notifications[0]).toMatchObject({ status: 'sent', attempts: 3 });
    expect(ctx.mailer.sent).toHaveLength(1);
  });

  it('is idempotent: a redelivered job after success does not send twice', async () => {
    await paidOrder();
    await runEmailJobs();
    await runEmailJobs();
    expect(ctx.mailer.sent).toHaveLength(1);
  });

  it('after retries are exhausted the dead-letter handler marks it failed; the order stays paid', async () => {
    const created = await paidOrder();
    const [emailJob] = await jobs(ctx.db, QUEUES.emailSend);
    await ctx.handlers[QUEUES.emailSendDlq](job(emailJob!.data));
    const order = await getOrder(ctx.app, created);
    expect(order.paymentStatus).toBe('paid');
    expect(order.notifications[0]!.status).toBe('failed');
  });

  it('escapes untrusted data in the HTML body', async () => {
    await ctx.db.execute(
      // Simulates a malicious name stored by the (out of scope) customer module.
      (await import('@fena/core')).sql`update customers set name = '<script>x</script>' where email = ${ALICE}`,
    );
    await paidOrder();
    await runEmailJobs();
    expect(ctx.mailer.sent[0]!.html).not.toContain('<script>');
    expect(ctx.mailer.sent[0]!.html).toContain('&lt;script&gt;');
  });
});

describe('refunds', () => {
  it('full refund: requested -> processed asynchronously -> refunded, stock restored, email queued', async () => {
    const created = await paidOrder();
    expect(await stockOf(ctx.db, 'prd_oak_desk')).toBe(10);

    const requested = await refund(ctx.app, created);
    expect(requested.res.statusCode).toBe(202);
    expect(requested.body).toMatchObject({ paymentStatus: 'refund_pending', availableActions: [] });
    expect(requested.body.refund).toMatchObject({ status: 'pending', amountMinor: created.order.totals.totalMinor });

    const [refundJob] = await jobs(ctx.db, QUEUES.refundProcess);
    await ctx.handlers[QUEUES.refundProcess](job(refundJob!.data));

    const order = await getOrder(ctx.app, created);
    expect(order).toMatchObject({ paymentStatus: 'refunded', status: 'refunded' });
    expect(order.refundedAt).not.toBeNull();
    expect(await stockOf(ctx.db, 'prd_oak_desk')).toBe(12);
    expect(ctx.refundProvider.calls).toEqual([refundJob!.data.refundId]); // refund id = provider idempotency key
    const emailTypes = order.notifications.map((n) => n.type);
    expect(emailTypes).toEqual(['order_confirmation', 'refund_confirmation']);
  });

  it('cannot refund an unpaid order', async () => {
    const { body: created } = await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] });
    const r = await refund(ctx.app, created);
    expect(r.res.statusCode).toBe(409);
    expect(r.body.code).toBe('ORDER_NOT_REFUNDABLE');
  });

  it('a second refund request is rejected', async () => {
    const created = await paidOrder();
    await refund(ctx.app, created);
    const second = await refund(ctx.app, created);
    expect(second.res.statusCode).toBe(409);
    expect(second.body.code).toBe('REFUND_ALREADY_REQUESTED');
    expect(await jobs(ctx.db, QUEUES.refundProcess)).toHaveLength(1);
  });

  it('provider outage: job throws (to be retried), refund stays pending, retry completes exactly once', async () => {
    const created = await paidOrder();
    await refund(ctx.app, created);
    const [refundJob] = await jobs(ctx.db, QUEUES.refundProcess);
    ctx.refundProvider.failNext = 1;

    await expect(ctx.handlers[QUEUES.refundProcess](job(refundJob!.data))).rejects.toThrow();
    expect((await getOrder(ctx.app, created)).paymentStatus).toBe('refund_pending');

    await ctx.handlers[QUEUES.refundProcess](job(refundJob!.data));
    await ctx.handlers[QUEUES.refundProcess](job(refundJob!.data)); // redelivery: no-op
    expect((await getOrder(ctx.app, created)).paymentStatus).toBe('refunded');
    expect(await stockOf(ctx.db, 'prd_oak_desk')).toBe(12);
  });
});
