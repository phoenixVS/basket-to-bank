/**
 * Database schema. Kept free of relative imports so drizzle-kit can load it standalone.
 *
 * Conventions:
 * - Money is stored as integer minor units (pence / cents), never floats.
 * - Every order stores a snapshot of what was charged (prices, VAT rate, coupon), so later
 *   catalogue or tax changes never rewrite history.
 * - Check constraints enforce invariants in the database as well as in application code.
 */
import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();

// ---------- Existing data (owned by the customer & product modules) ----------

export const customers = pgTable(
  'customers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    deliveryCountry: text('delivery_country').notNull().$type<'GB' | 'IE'>(),
    orderCurrency: text('order_currency').notNull().$type<'GBP' | 'EUR'>(),
    completedOrdersCount: integer('completed_orders_count').notNull().default(0),
    abandonedOrdersCount: integer('abandoned_orders_count').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('customers_email_lower_uq').on(sql`lower(${t.email})`),
    check('customers_country_ck', sql`${t.deliveryCountry} in ('GB','IE')`),
    check('customers_currency_ck', sql`${t.orderCurrency} in ('GBP','EUR')`),
    check('customers_counts_ck', sql`${t.completedOrdersCount} >= 0 and ${t.abandonedOrdersCount} >= 0`),
  ],
);

export const discountCoupons = pgTable(
  'discount_coupons',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    code: text('code').notNull(),
    expired: boolean('expired').notNull().default(false),
    /** Percentage stored as basis points (12.5% -> 1250) to avoid floating point. */
    discountBps: integer('discount_bps').notNull(),
    category: text('category').$type<'furniture' | 'electronics' | null>(),
  },
  (t) => [
    uniqueIndex('discount_coupons_customer_code_uq').on(t.customerId, t.code),
    check('discount_coupons_bps_ck', sql`${t.discountBps} > 0 and ${t.discountBps} <= 10000`),
    check('discount_coupons_category_ck', sql`${t.category} is null or ${t.category} in ('furniture','electronics')`),
  ],
);

export const products = pgTable(
  'products',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    shortDescription: text('short_description').notNull(),
    inStock: integer('in_stock').notNull(),
    allowSellingWhenOutOfStock: boolean('allow_selling_when_out_of_stock').notNull().default(false),
    category: text('category').$type<'furniture' | 'electronics' | null>(),
    priceGbpMinor: integer('price_gbp_minor'),
    priceEurMinor: integer('price_eur_minor'),
    createdAt: createdAt(),
  },
  (t) => [
    check('products_category_ck', sql`${t.category} is null or ${t.category} in ('furniture','electronics')`),
    check('products_prices_ck', sql`coalesce(${t.priceGbpMinor}, 0) >= 0 and coalesce(${t.priceEurMinor}, 0) >= 0`),
    // Stock may only go negative (backorder) for products that allow it.
    check('products_stock_ck', sql`${t.inStock} >= 0 or ${t.allowSellingWhenOutOfStock}`),
  ],
);

// ---------- Orders module ----------

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey(),
    customerId: text('customer_id')
      .notNull()
      .references(() => customers.id),
    currency: text('currency').notNull().$type<'GBP' | 'EUR'>(),
    deliveryCountry: text('delivery_country').notNull().$type<'GB' | 'IE'>(),
    vatRateBps: integer('vat_rate_bps').notNull(),
    subtotalNetMinor: integer('subtotal_net_minor').notNull(),
    discountMinor: integer('discount_minor').notNull(),
    vatMinor: integer('vat_minor').notNull(),
    totalMinor: integer('total_minor').notNull(),
    couponId: uuid('coupon_id').references(() => discountCoupons.id),
    couponCode: text('coupon_code'),
    couponDiscountBps: integer('coupon_discount_bps'),
    couponCategory: text('coupon_category').$type<'furniture' | 'electronics' | null>(),
    status: text('status')
      .notNull()
      .$type<'awaiting_payment' | 'confirmed' | 'cancelled' | 'refunded'>(),
    paymentStatus: text('payment_status')
      .notNull()
      .$type<'pending' | 'failed' | 'paid' | 'expired' | 'refund_pending' | 'refunded'>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('orders_created_at_id_idx').on(t.createdAt.desc(), t.id.desc()),
    index('orders_customer_idx').on(t.customerId),
    // Small partial index used by the expiry sweeper.
    index('orders_unpaid_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.paymentStatus} in ('pending','failed')`),
    check(
      'orders_status_ck',
      sql`${t.status} in ('awaiting_payment','confirmed','cancelled','refunded')`,
    ),
    check(
      'orders_payment_status_ck',
      sql`${t.paymentStatus} in ('pending','failed','paid','expired','refund_pending','refunded')`,
    ),
    check(
      'orders_amounts_ck',
      sql`${t.subtotalNetMinor} >= 0 and ${t.discountMinor} >= 0 and ${t.discountMinor} <= ${t.subtotalNetMinor} and ${t.vatMinor} >= 0 and ${t.totalMinor} = ${t.subtotalNetMinor} - ${t.discountMinor} + ${t.vatMinor}`,
    ),
  ],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    productName: text('product_name').notNull(),
    category: text('category').$type<'furniture' | 'electronics' | null>(),
    unitPriceNetMinor: integer('unit_price_net_minor').notNull(),
    quantity: integer('quantity').notNull(),
    lineNetMinor: integer('line_net_minor').notNull(),
    lineDiscountMinor: integer('line_discount_minor').notNull(),
  },
  (t) => [
    index('order_items_order_idx').on(t.orderId),
    uniqueIndex('order_items_order_product_uq').on(t.orderId, t.productId),
    check('order_items_qty_ck', sql`${t.quantity} > 0`),
  ],
);

export const couponRedemptions = pgTable(
  'coupon_redemptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    couponId: uuid('coupon_id')
      .notNull()
      .references(() => discountCoupons.id),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    status: text('status').notNull().$type<'reserved' | 'redeemed' | 'released'>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('coupon_redemptions_order_uq').on(t.orderId),
    // A coupon can be held by at most one live (reserved or redeemed) order at a time.
    uniqueIndex('coupon_redemptions_active_uq')
      .on(t.couponId)
      .where(sql`${t.status} in ('reserved','redeemed')`),
    check('coupon_redemptions_status_ck', sql`${t.status} in ('reserved','redeemed','released')`),
  ],
);

export const paymentAttempts = pgTable(
  'payment_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    outcome: text('outcome').notNull().$type<'success' | 'failure'>(),
    failureReason: text('failure_reason'),
    createdAt: createdAt(),
  },
  (t) => [index('payment_attempts_order_idx').on(t.orderId)],
);

export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    status: text('status').notNull().$type<'pending' | 'completed'>(),
    amountMinor: integer('amount_minor').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('refunds_order_uq').on(t.orderId)],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    type: text('type').notNull().$type<'order_confirmation' | 'refund_confirmation'>(),
    status: text('status').notNull().$type<'pending' | 'sent' | 'failed'>(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  // One notification of each type per order: makes the send job idempotent.
  (t) => [uniqueIndex('notifications_order_type_uq').on(t.orderId, t.type)],
);

/** Append-only audit trail of everything that happened to an order. */
export const orderEvents = pgTable(
  'order_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id),
    type: text('type').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index('order_events_order_idx').on(t.orderId, t.id)],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    status: text('status').notNull().$type<'processing' | 'completed'>(),
    responseStatus: integer('response_status'),
    resourceId: text('resource_id'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.key] }), index('idempotency_keys_created_idx').on(t.createdAt)],
);
