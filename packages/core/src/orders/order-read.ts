/** Read models: map database rows to API DTOs. */
import type {
  Availability,
  Currency,
  ListOrdersQuery,
  OrderDto,
  OrderListDto,
  ProductDto,
} from '@fena/contracts';
import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DbOrTx } from '../db/client.ts';
import {
  customers,
  notifications,
  orderEvents,
  orderItems,
  orders,
  paymentAttempts,
  products,
  refunds,
} from '../db/schema.ts';
import { DomainError } from '../domain/errors.ts';
import { availableActions } from '../domain/order-state.ts';

type ProductRow = typeof products.$inferSelect;

export function productPrice(product: Pick<ProductRow, 'priceGbpMinor' | 'priceEurMinor'>, currency: Currency): number | null {
  return currency === 'GBP' ? product.priceGbpMinor : product.priceEurMinor;
}

export function productAvailability(product: Pick<ProductRow, 'inStock' | 'allowSellingWhenOutOfStock'>): Availability {
  if (product.inStock > 0) return 'in_stock';
  return product.allowSellingWhenOutOfStock ? 'backorder' : 'out_of_stock';
}

export async function listProducts(db: DbOrTx, currency: Currency): Promise<ProductDto[]> {
  const rows = await db.select().from(products).orderBy(asc(products.name));
  return rows.map((p) => ({
    id: p.id,
    name: p.name,
    shortDescription: p.shortDescription,
    category: p.category ?? null,
    availability: productAvailability(p),
    priceNetMinor: productPrice(p, currency),
    currency,
  }));
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export async function loadOrderDto(db: DbOrTx, orderId: string): Promise<OrderDto> {
  const [row] = await db
    .select({
      order: orders,
      customerName: customers.name,
      customerEmail: customers.email,
      notYetExpired: sql<boolean>`${orders.expiresAt} > now()`,
      serverTime: sql<Date>`now()`.mapWith((v: string | Date) => new Date(v)),
    })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(eq(orders.id, orderId));
  if (!row) throw new DomainError('ORDER_NOT_FOUND', 'Order not found');

  const [items, attempts, refundRows, notificationRows, events] = await Promise.all([
    db.select().from(orderItems).where(eq(orderItems.orderId, orderId)).orderBy(asc(orderItems.productName)),
    db.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, orderId)).orderBy(asc(paymentAttempts.createdAt)),
    db.select().from(refunds).where(eq(refunds.orderId, orderId)),
    db.select().from(notifications).where(eq(notifications.orderId, orderId)).orderBy(asc(notifications.createdAt)),
    db.select().from(orderEvents).where(eq(orderEvents.orderId, orderId)).orderBy(asc(orderEvents.id)),
  ]);

  const o = row.order;
  const refund = refundRows[0];
  return {
    id: o.id,
    createdAt: o.createdAt.toISOString(),
    expiresAt: o.expiresAt.toISOString(),
    paidAt: iso(o.paidAt),
    refundedAt: iso(o.refundedAt),
    status: o.status,
    paymentStatus: o.paymentStatus,
    currency: o.currency,
    deliveryCountry: o.deliveryCountry,
    customer: { name: row.customerName, email: row.customerEmail },
    lines: items.map((i) => ({
      productId: i.productId,
      productName: i.productName,
      category: i.category ?? null,
      unitPriceNetMinor: i.unitPriceNetMinor,
      quantity: i.quantity,
      lineNetMinor: i.lineNetMinor,
      lineDiscountMinor: i.lineDiscountMinor,
      couponApplies: i.lineDiscountMinor > 0,
    })),
    coupon:
      o.couponCode && o.couponDiscountBps
        ? { code: o.couponCode, discountPercentage: o.couponDiscountBps / 100, category: o.couponCategory ?? null }
        : null,
    totals: {
      subtotalNetMinor: o.subtotalNetMinor,
      discountMinor: o.discountMinor,
      netAfterDiscountMinor: o.subtotalNetMinor - o.discountMinor,
      vatRateBps: o.vatRateBps,
      vatMinor: o.vatMinor,
      totalMinor: o.totalMinor,
    },
    availableActions: availableActions(o.paymentStatus, row.notYetExpired),
    paymentAttempts: attempts.map((a) => ({ outcome: a.outcome, at: a.createdAt.toISOString() })),
    refund: refund
      ? {
          status: refund.status,
          amountMinor: refund.amountMinor,
          requestedAt: refund.requestedAt.toISOString(),
          completedAt: iso(refund.completedAt),
        }
      : null,
    notifications: notificationRows.map((n) => ({
      type: n.type,
      status: n.status,
      attempts: n.attempts,
      sentAt: iso(n.sentAt),
    })),
    events: events.map((e) => ({ type: e.type, at: e.createdAt.toISOString(), data: e.data })),
    serverTime: row.serverTime.toISOString(),
  };
}

// Keyset pagination. The cursor carries the raw timestamptz text (microsecond precision);
// a JS Date would truncate to milliseconds and skip or repeat rows.
const cursorSchema = z.object({ c: z.string().max(64), i: z.uuid() });

function encodeCursor(createdAtText: string, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAtText, i: id })).toString('base64url');
}

function decodeCursor(cursor: string): { c: string; i: string } {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  } catch {
    throw new DomainError('INVALID_REQUEST', 'Invalid cursor');
  }
}

export async function listOrders(db: DbOrTx, query: ListOrdersQuery): Promise<OrderListDto> {
  const conditions: SQL[] = [];
  if (query.paymentStatus) conditions.push(eq(orders.paymentStatus, query.paymentStatus));
  if (query.cursor) {
    const { c, i } = decodeCursor(query.cursor);
    conditions.push(sql`(${orders.createdAt}, ${orders.id}) < (${c}::timestamptz, ${i}::uuid)`);
  }

  const rows = await db
    .select({
      id: orders.id,
      createdAt: orders.createdAt,
      createdAtText: sql<string>`${orders.createdAt}::text`,
      customerEmail: customers.email,
      currency: orders.currency,
      totalMinor: orders.totalMinor,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
    })
    .from(orders)
    .innerJoin(customers, eq(customers.id, orders.customerId))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(query.limit + 1);

  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map(({ createdAtText: _c, createdAt, ...r }) => ({ ...r, createdAt: createdAt.toISOString() })),
    nextCursor: rows.length > query.limit && last ? encodeCursor(last.createdAtText, last.id) : null,
  };
}
