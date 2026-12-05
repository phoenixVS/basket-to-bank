/**
 * Order expiry: unpaid orders become "expired" ORDER_TTL after creation.
 *
 * Triggered by (a) a delayed job enqueued at order creation and (b) a periodic sweeper that
 * catches anything the delayed job missed. Both call expireOrder(), which is idempotent and
 * race-safe: the conditional UPDATE only matches orders that are still unpaid AND past their
 * deadline, so a payment that commits first always wins, and double execution is a no-op.
 */
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { couponRedemptions, customers, orders } from '../db/schema.ts';
import { ORDER_STATUS_FOR, PAYABLE_STATUSES } from '../domain/order-state.ts';
import type { Logger } from '../logger.ts';
import { addOrderEvent } from './events.ts';
import { releaseStock } from './stock.ts';

export async function expireOrder(db: Db, orderId: string, logger: Logger): Promise<boolean> {
  const expired = await db.transaction(async (tx) => {
    const [order] = await tx
      .update(orders)
      .set({ paymentStatus: 'expired', status: ORDER_STATUS_FOR.expired, updatedAt: sql`now()` })
      .where(
        and(
          eq(orders.id, orderId),
          inArray(orders.paymentStatus, [...PAYABLE_STATUSES]),
          lte(orders.expiresAt, sql`now()`),
        ),
      )
      .returning({ id: orders.id, customerId: orders.customerId });
    if (!order) return false;

    await releaseStock(tx, orderId);
    await tx
      .update(couponRedemptions)
      .set({ status: 'released', updatedAt: sql`now()` })
      .where(and(eq(couponRedemptions.orderId, orderId), eq(couponRedemptions.status, 'reserved')));
    await tx
      .update(customers)
      .set({ abandonedOrdersCount: sql`${customers.abandonedOrdersCount} + 1` })
      .where(eq(customers.id, order.customerId));
    await addOrderEvent(tx, orderId, 'order.expired', {});
    return true;
  });
  if (expired) logger.info({ orderId }, 'order expired');
  return expired;
}

/** Safety net for lost/late delayed jobs. Returns the number of orders expired. */
export async function sweepExpiredOrders(db: Db, logger: Logger, batchSize = 200): Promise<number> {
  const due = await db
    .select({ id: orders.id })
    .from(orders)
    .where(and(inArray(orders.paymentStatus, [...PAYABLE_STATUSES]), lte(orders.expiresAt, sql`now()`)))
    .orderBy(asc(orders.expiresAt))
    .limit(batchSize);

  let count = 0;
  for (const { id } of due) {
    if (await expireOrder(db, id, logger)) count++;
  }
  if (count > 0) logger.warn({ count }, 'sweeper expired orders that the delayed job had not handled');
  return count;
}
