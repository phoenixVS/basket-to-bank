/**
 * Orders application service: the use cases behind the HTTP API.
 *
 * Concurrency model: every state change is a single DB transaction using conditional
 * UPDATEs / row locks, so correctness holds with many API instances and no in-memory locks.
 * Time comparisons use the database clock (now()) so instance clock skew cannot matter.
 */
import { randomUUID } from 'node:crypto';
import type { CreatedOrderDto, ListOrdersQuery, OrderDto, OrderListDto, ProductDto, QuoteDto, Currency } from '@fena/contracts';
import { and, eq, gte, inArray, or, sql } from 'drizzle-orm';
import { isUniqueViolation, type Db, type DbOrTx, type Tx } from '../db/client.ts';
import {
  couponRedemptions,
  customers,
  discountCoupons,
  orderItems,
  orders,
  paymentAttempts,
  products,
  refunds,
} from '../db/schema.ts';
import { DomainError, isDomainError } from '../domain/errors.ts';
import { ORDER_STATUS_FOR, PAID_STATUSES, PAYABLE_STATUSES } from '../domain/order-state.ts';
import { priceOrder, type PricingResult } from '../domain/pricing.ts';
import { withIdempotency } from '../idempotency.ts';
import { QUEUES, type JobPublisher } from '../jobs/queue.ts';
import type { Logger } from '../logger.ts';
import { hashRequest, maskEmail, orderAccessToken } from '../security.ts';
import { queueNotification } from '../notifications/notification-service.ts';
import { addOrderEvent } from './events.ts';
import { expireOrder } from './expiry.ts';
import { listOrders, listProducts, loadOrderDto, productPrice } from './order-read.ts';

export interface OrderInput {
  email: string;
  items: { productId: string; quantity: number }[];
  couponCode?: string | undefined;
}

export interface OrdersServiceDeps {
  db: Db;
  publisher: JobPublisher;
  logger: Logger;
  orderTtlSeconds: number;
  tokenSecret: string;
}

interface PreparedOrder {
  customer: typeof customers.$inferSelect;
  coupon: typeof discountCoupons.$inferSelect | null;
  pricing: PricingResult;
}

export class OrdersService {
  private readonly deps: OrdersServiceDeps;

  constructor(deps: OrdersServiceDeps) {
    this.deps = deps;
  }

  listProducts(currency: Currency): Promise<ProductDto[]> {
    return listProducts(this.deps.db, currency);
  }

  getOrder(orderId: string): Promise<OrderDto> {
    return loadOrderDto(this.deps.db, orderId);
  }

  listOrders(query: ListOrdersQuery): Promise<OrderListDto> {
    return listOrders(this.deps.db, query);
  }

  accessTokenFor(orderId: string): string {
    return orderAccessToken(this.deps.tokenSecret, orderId);
  }

  /** Price preview with no side effects. Uses exactly the same rules as order creation. */
  async quote(input: OrderInput): Promise<QuoteDto> {
    const { customer, coupon, pricing } = await this.prepare(this.deps.db, input);
    if (coupon) await this.assertCouponNotInUse(this.deps.db, coupon.id);
    return toQuoteDto(customer, pricing);
  }

  async createOrder(input: OrderInput, idempotencyKey: string): Promise<CreatedOrderDto & { replayed: boolean }> {
    const { db, publisher, orderTtlSeconds, logger } = this.deps;
    const outcome = await withIdempotency(
      db,
      { scope: 'POST /orders', key: idempotencyKey, requestHash: hashRequest(input) },
      async (tx) => {
        const { customer, coupon, pricing } = await this.prepare(tx, input);
        await this.reserveStock(tx, pricing);

        const orderId = randomUUID();
        const [order] = await tx
          .insert(orders)
          .values({
            id: orderId,
            customerId: customer.id,
            currency: pricing.currency,
            deliveryCountry: pricing.deliveryCountry,
            vatRateBps: pricing.totals.vatRateBps,
            subtotalNetMinor: pricing.totals.subtotalNetMinor,
            discountMinor: pricing.totals.discountMinor,
            vatMinor: pricing.totals.vatMinor,
            totalMinor: pricing.totals.totalMinor,
            couponId: coupon?.id ?? null,
            couponCode: coupon?.code ?? null,
            couponDiscountBps: coupon?.discountBps ?? null,
            couponCategory: coupon?.category ?? null,
            status: ORDER_STATUS_FOR.pending,
            paymentStatus: 'pending',
            expiresAt: sql`now() + make_interval(secs => ${orderTtlSeconds})`,
          })
          .returning({ id: orders.id, expiresAt: orders.expiresAt });
        if (!order) throw new Error('Order insert returned no row');

        await tx.insert(orderItems).values(
          pricing.lines.map((l) => ({
            orderId,
            productId: l.productId,
            productName: l.productName,
            category: l.category,
            unitPriceNetMinor: l.unitPriceNetMinor,
            quantity: l.quantity,
            lineNetMinor: l.lineNetMinor,
            lineDiscountMinor: l.lineDiscountMinor,
          })),
        );

        if (coupon) await this.reserveCoupon(tx, coupon.id, orderId);

        await addOrderEvent(tx, orderId, 'order.created', {
          totalMinor: pricing.totals.totalMinor,
          currency: pricing.currency,
          coupon: coupon?.code ?? null,
        });

        // Expiry is scheduled durably in the same transaction: it fires even if nobody
        // ever opens the order again, and survives restarts. A periodic sweeper backs it up.
        await publisher.enqueue(tx, QUEUES.orderExpire, { orderId }, { startAfter: order.expiresAt });

        logger.info(
          { orderId, customer: maskEmail(customer.email), totalMinor: pricing.totals.totalMinor },
          'order created',
        );
        return { status: 201, resourceId: orderId };
      },
    );

    const order = await loadOrderDto(db, outcome.resourceId);
    return { order, accessToken: this.accessTokenFor(order.id), replayed: outcome.replayed };
  }

  /** Simulated payment attempt. A failed attempt keeps the order payable until it expires. */
  async pay(
    orderId: string,
    outcome: 'success' | 'failure',
    idempotencyKey: string,
  ): Promise<{ order: OrderDto; replayed: boolean }> {
    const { db, publisher, logger } = this.deps;
    try {
      const result = await withIdempotency(
        db,
        { scope: `POST /orders/${orderId}/payments`, key: idempotencyKey, requestHash: hashRequest({ outcome }) },
        async (tx) => {
          const [order] = await tx
            .select({
              id: orders.id,
              paymentStatus: orders.paymentStatus,
              notYetExpired: sql<boolean>`${orders.expiresAt} > now()`,
              customerId: orders.customerId,
            })
            .from(orders)
            .where(eq(orders.id, orderId))
            .for('update');

          if (!order) throw new DomainError('ORDER_NOT_FOUND', 'Order not found');
          if ((PAID_STATUSES as readonly string[]).includes(order.paymentStatus)) {
            throw new DomainError('ORDER_ALREADY_PAID', 'This order has already been paid');
          }
          if (order.paymentStatus === 'expired' || !order.notYetExpired) {
            throw new DomainError('ORDER_EXPIRED', 'This order has expired and can no longer be paid');
          }
          if (!(PAYABLE_STATUSES as readonly string[]).includes(order.paymentStatus)) {
            throw new DomainError('ORDER_NOT_PAYABLE', 'This order cannot be paid');
          }

          await tx.insert(paymentAttempts).values({
            orderId,
            outcome,
            failureReason: outcome === 'failure' ? 'card_declined (simulated)' : null,
          });

          if (outcome === 'failure') {
            await tx
              .update(orders)
              .set({ paymentStatus: 'failed', status: ORDER_STATUS_FOR.failed, updatedAt: sql`now()` })
              .where(eq(orders.id, orderId));
            await addOrderEvent(tx, orderId, 'payment.failed', { reason: 'card_declined (simulated)' });
            return { status: 200, resourceId: orderId };
          }

          await tx
            .update(orders)
            .set({ paymentStatus: 'paid', status: ORDER_STATUS_FOR.paid, paidAt: sql`now()`, updatedAt: sql`now()` })
            .where(eq(orders.id, orderId));
          await tx
            .update(couponRedemptions)
            .set({ status: 'redeemed', updatedAt: sql`now()` })
            .where(and(eq(couponRedemptions.orderId, orderId), eq(couponRedemptions.status, 'reserved')));
          await tx
            .update(customers)
            .set({ completedOrdersCount: sql`${customers.completedOrdersCount} + 1` })
            .where(eq(customers.id, order.customerId));
          await addOrderEvent(tx, orderId, 'payment.succeeded', {});

          // The email is a separate job committed with the payment: it can never delay or
          // fail the payment, and cannot be lost if the process dies right after commit.
          await queueNotification(tx, publisher, orderId, 'order_confirmation');
          return { status: 200, resourceId: orderId };
        },
      );
      logger.info({ orderId, outcome, replayed: result.replayed }, 'payment attempt processed');
      return { order: await loadOrderDto(db, orderId), replayed: result.replayed };
    } catch (err) {
      // If the order is past its deadline but the expiry job has not run yet, finalise it now
      // so the customer sees a consistent state immediately. Idempotent with the job.
      if (isDomainError(err) && err.code === 'ORDER_EXPIRED') await expireOrder(db, orderId, logger);
      throw err;
    }
  }

  /** Full refund of a paid order. Processed asynchronously by the worker (simulated provider). */
  async requestRefund(orderId: string, idempotencyKey: string): Promise<{ order: OrderDto; replayed: boolean }> {
    const { db, publisher, logger } = this.deps;
    const result = await withIdempotency(
      db,
      { scope: `POST /orders/${orderId}/refund`, key: idempotencyKey, requestHash: hashRequest({}) },
      async (tx) => {
        const [updated] = await tx
          .update(orders)
          .set({ paymentStatus: 'refund_pending', status: ORDER_STATUS_FOR.refund_pending, updatedAt: sql`now()` })
          .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, 'paid')))
          .returning({ id: orders.id, totalMinor: orders.totalMinor });

        if (!updated) {
          const [existing] = await tx
            .select({ paymentStatus: orders.paymentStatus })
            .from(orders)
            .where(eq(orders.id, orderId));
          if (!existing) throw new DomainError('ORDER_NOT_FOUND', 'Order not found');
          if (existing.paymentStatus === 'refund_pending' || existing.paymentStatus === 'refunded') {
            throw new DomainError('REFUND_ALREADY_REQUESTED', 'A refund has already been requested for this order');
          }
          throw new DomainError('ORDER_NOT_REFUNDABLE', 'Only paid orders can be refunded');
        }

        const [refund] = await tx
          .insert(refunds)
          .values({ orderId, status: 'pending', amountMinor: updated.totalMinor })
          .returning({ id: refunds.id });
        if (!refund) throw new Error('Refund insert returned no row');
        await addOrderEvent(tx, orderId, 'refund.requested', { amountMinor: updated.totalMinor });
        await publisher.enqueue(tx, QUEUES.refundProcess, { refundId: refund.id });
        return { status: 202, resourceId: orderId };
      },
    );
    logger.info({ orderId, replayed: result.replayed }, 'refund requested');
    return { order: await loadOrderDto(db, orderId), replayed: result.replayed };
  }

  // ---------- internals ----------

  private async prepare(db: DbOrTx, input: OrderInput): Promise<PreparedOrder> {
    const email = input.email.trim();
    const [customer] = await db
      .select()
      .from(customers)
      .where(sql`lower(${customers.email}) = lower(${email})`);
    if (!customer) {
      // Generic message: do not reveal more than necessary about accounts.
      throw new DomainError('CUSTOMER_NOT_FOUND', 'We could not find a customer account for this email address');
    }

    const ids = input.items.map((i) => i.productId);
    const productRows = await db.select().from(products).where(inArray(products.id, ids));
    const byId = new Map(productRows.map((p) => [p.id, p]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length) throw new DomainError('PRODUCT_NOT_FOUND', 'Some products do not exist', { productIds: missing });

    const currency = customer.orderCurrency;
    const unpriced = productRows.filter((p) => productPrice(p, currency) === null);
    if (unpriced.length) {
      throw new DomainError('PRODUCT_NOT_SOLD_IN_CURRENCY', `Some products are not available in ${currency}`, {
        productIds: unpriced.map((p) => p.id),
      });
    }

    let coupon: typeof discountCoupons.$inferSelect | null = null;
    if (input.couponCode) {
      const [found] = await db
        .select()
        .from(discountCoupons)
        .where(and(eq(discountCoupons.customerId, customer.id), eq(discountCoupons.code, input.couponCode.toUpperCase())));
      if (!found) throw new DomainError('COUPON_INVALID', 'This coupon code is not valid for your account');
      if (found.expired) throw new DomainError('COUPON_EXPIRED', 'This coupon has expired');
      coupon = found;
    }

    const pricing = priceOrder({
      currency,
      deliveryCountry: customer.deliveryCountry,
      coupon: coupon ? { code: coupon.code, discountBps: coupon.discountBps, category: coupon.category ?? null } : null,
      lines: input.items.map((item) => {
        const p = byId.get(item.productId)!;
        return {
          productId: p.id,
          productName: p.name,
          category: p.category ?? null,
          unitPriceNetMinor: productPrice(p, currency)!,
          quantity: item.quantity,
        };
      }),
    });

    if (coupon && pricing.couponEligibleLines === 0) {
      throw new DomainError('COUPON_NOT_APPLICABLE', `This coupon only applies to ${coupon.category} products`);
    }
    return { customer, coupon, pricing };
  }

  /**
   * Atomic conditional decrement per product, in a fixed (sorted) order so two concurrent
   * multi-product orders can never deadlock on each other's row locks.
   */
  private async reserveStock(tx: Tx, pricing: PricingResult): Promise<void> {
    const lines = [...pricing.lines].sort((a, b) => (a.productId < b.productId ? -1 : 1));
    for (const line of lines) {
      const updated = await tx
        .update(products)
        .set({ inStock: sql`${products.inStock} - ${line.quantity}` })
        .where(
          and(
            eq(products.id, line.productId),
            or(gte(products.inStock, line.quantity), eq(products.allowSellingWhenOutOfStock, true)),
          ),
        )
        .returning({ id: products.id });
      if (updated.length === 0) {
        throw new DomainError('OUT_OF_STOCK', `Not enough stock for "${line.productName}"`, {
          productId: line.productId,
        });
      }
    }
  }

  private async assertCouponNotInUse(db: DbOrTx, couponId: string): Promise<void> {
    const [active] = await db
      .select({ id: couponRedemptions.id })
      .from(couponRedemptions)
      .where(and(eq(couponRedemptions.couponId, couponId), inArray(couponRedemptions.status, ['reserved', 'redeemed'])));
    if (active) throw new DomainError('COUPON_ALREADY_USED', 'This coupon has already been used');
  }

  private async reserveCoupon(tx: Tx, couponId: string, orderId: string): Promise<void> {
    try {
      // Savepoint so a unique violation does not abort the outer transaction state.
      await tx.transaction(async (sp) => {
        await sp.insert(couponRedemptions).values({ couponId, orderId, status: 'reserved' });
      });
    } catch (err) {
      if (isUniqueViolation(err, 'coupon_redemptions_active_uq')) {
        throw new DomainError('COUPON_ALREADY_USED', 'This coupon has already been used');
      }
      throw err;
    }
  }
}

function toQuoteDto(customer: typeof customers.$inferSelect, pricing: PricingResult): QuoteDto {
  return {
    currency: pricing.currency,
    deliveryCountry: customer.deliveryCountry,
    lines: pricing.lines.map((l) => ({
      productId: l.productId,
      productName: l.productName,
      category: l.category,
      unitPriceNetMinor: l.unitPriceNetMinor,
      quantity: l.quantity,
      lineNetMinor: l.lineNetMinor,
      lineDiscountMinor: l.lineDiscountMinor,
      couponApplies: l.couponApplies,
    })),
    coupon: pricing.coupon
      ? { code: pricing.coupon.code, discountPercentage: pricing.coupon.discountBps / 100, category: pricing.coupon.category }
      : null,
    totals: pricing.totals,
  };
}
