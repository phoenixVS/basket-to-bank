import type { Tx } from '../db/client.ts';
import { orderEvents } from '../db/schema.ts';

/** Appends to the order's audit trail inside the caller's transaction. */
export async function addOrderEvent(tx: Tx, orderId: string, type: string, data: Record<string, unknown>): Promise<void> {
  await tx.insert(orderEvents).values({ orderId, type, data });
}
