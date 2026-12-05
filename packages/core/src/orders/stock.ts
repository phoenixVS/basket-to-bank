import { eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client.ts';
import { orderItems, products } from '../db/schema.ts';

/** Returns reserved stock for every line of an order (on expiry or refund). Sorted to avoid deadlocks. */
export async function releaseStock(tx: Tx, orderId: string): Promise<void> {
  const items = await tx
    .select({ productId: orderItems.productId, quantity: orderItems.quantity })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(orderItems.productId);
  for (const item of items) {
    await tx
      .update(products)
      .set({ inStock: sql`${products.inStock} + ${item.quantity}` })
      .where(eq(products.id, item.productId));
  }
}
