/**
 * Refund processing (worker side). The provider call happens outside any DB transaction
 * (never hold locks across network I/O). The provider receives the refund id as its
 * idempotency key, so a retry after a crash cannot refund twice.
 */
import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { orders, refunds } from '../db/schema.ts';
import { ORDER_STATUS_FOR } from '../domain/order-state.ts';
import type { JobPublisher } from '../jobs/queue.ts';
import type { Logger } from '../logger.ts';
import { queueNotification } from '../notifications/notification-service.ts';
import { addOrderEvent } from './events.ts';
import { releaseStock } from './stock.ts';

export interface RefundProvider {
  refund(req: { idempotencyKey: string; orderId: string; amountMinor: number; currency: string }): Promise<{ providerRef: string }>;
}

/** Local simulation of a payment provider's refund API, with optional fault injection. */
export class SimulatedRefundProvider implements RefundProvider {
  private readonly failureRate: number;

  constructor(failureRate = 0) {
    this.failureRate = failureRate;
  }

  async refund(req: { idempotencyKey: string }): Promise<{ providerRef: string }> {
    await new Promise((r) => setTimeout(r, 200));
    if (Math.random() < this.failureRate) throw new Error('Simulated refund provider outage');
    return { providerRef: `sim_rf_${req.idempotencyKey.slice(0, 8)}` };
  }
}

export async function processRefund(
  deps: { db: Db; publisher: JobPublisher; provider: RefundProvider; logger: Logger },
  refundId: string,
): Promise<'completed' | 'already_completed' | 'not_found'> {
  const { db, publisher, provider, logger } = deps;
  const [refund] = await db
    .select({ id: refunds.id, orderId: refunds.orderId, status: refunds.status, amountMinor: refunds.amountMinor, currency: orders.currency })
    .from(refunds)
    .innerJoin(orders, eq(orders.id, refunds.orderId))
    .where(eq(refunds.id, refundId));
  if (!refund) return 'not_found';
  if (refund.status === 'completed') return 'already_completed';

  // Throws on provider failure -> pg-boss retries with backoff, then dead-letters.
  const { providerRef } = await provider.refund({
    idempotencyKey: refund.id,
    orderId: refund.orderId,
    amountMinor: refund.amountMinor,
    currency: refund.currency,
  });

  const completed = await db.transaction(async (tx) => {
    const [done] = await tx
      .update(refunds)
      .set({ status: 'completed', completedAt: sql`now()` })
      .where(and(eq(refunds.id, refundId), eq(refunds.status, 'pending')))
      .returning({ id: refunds.id });
    if (!done) return false;

    await tx
      .update(orders)
      .set({ paymentStatus: 'refunded', status: ORDER_STATUS_FOR.refunded, refundedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(orders.id, refund.orderId), eq(orders.paymentStatus, 'refund_pending')));
    // Assumption: a full refund means the goods are returned / never shipped, so stock is restocked.
    await releaseStock(tx, refund.orderId);
    await addOrderEvent(tx, refund.orderId, 'refund.completed', { providerRef, amountMinor: refund.amountMinor });
    await queueNotification(tx, publisher, refund.orderId, 'refund_confirmation');
    return true;
  });

  if (!completed) return 'already_completed';
  logger.info({ orderId: refund.orderId, refundId }, 'refund completed');
  return 'completed';
}

/** Called from the dead-letter queue: record that automatic processing gave up. */
export async function markRefundStuck(db: Db, refundId: string, logger: Logger): Promise<void> {
  await db.transaction(async (tx) => {
    const [refund] = await tx.select({ orderId: refunds.orderId }).from(refunds).where(eq(refunds.id, refundId));
    if (!refund) return;
    await addOrderEvent(tx, refund.orderId, 'refund.needs_attention', { refundId });
  });
  logger.error({ refundId }, 'refund dead-lettered: manual intervention required');
}
