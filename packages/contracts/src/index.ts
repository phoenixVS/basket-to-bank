/**
 * API contracts shared by the backend (request validation) and the frontend
 * (form validation + response typing). Single source of truth for the wire format.
 */
import { z } from 'zod';

// ---------- Enumerations ----------

export const CURRENCIES = ['GBP', 'EUR'] as const;
export type Currency = (typeof CURRENCIES)[number];

export const COUNTRIES = ['GB', 'IE'] as const;
export type Country = (typeof COUNTRIES)[number];

export const CATEGORIES = ['furniture', 'electronics'] as const;
export type Category = (typeof CATEGORIES)[number];

export const PAYMENT_STATUSES = [
  'pending', // awaiting payment, no attempt yet
  'failed', // last attempt failed; still payable until expiry
  'paid',
  'expired', // unpaid for ORDER_TTL after creation
  'refund_pending',
  'refunded',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const ORDER_STATUSES = ['awaiting_payment', 'confirmed', 'cancelled', 'refunded'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_ACTIONS = ['pay', 'refund'] as const;
export type OrderAction = (typeof ORDER_ACTIONS)[number];

export type Availability = 'in_stock' | 'backorder' | 'out_of_stock';

// ---------- Limits ----------

export const LIMITS = {
  maxLines: 50,
  maxQuantityPerLine: 100,
  maxEmailLength: 254,
  maxCouponLength: 64,
  maxPageSize: 100,
} as const;

// ---------- Requests ----------

export const emailSchema = z
  .string()
  .trim()
  .max(LIMITS.maxEmailLength)
  .pipe(z.email({ message: 'Enter a valid email address' }));

const idSchema = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, 'Invalid id');

export const orderItemInputSchema = z.strictObject({
  productId: idSchema,
  quantity: z.number().int().min(1).max(LIMITS.maxQuantityPerLine),
});
export type OrderItemInput = z.infer<typeof orderItemInputSchema>;

export const createOrderRequestSchema = z.strictObject({
  email: emailSchema,
  items: z
    .array(orderItemInputSchema)
    .min(1, 'Add at least one product')
    .max(LIMITS.maxLines)
    .refine(
      (items) => new Set(items.map((i) => i.productId)).size === items.length,
      'Each product may appear only once; adjust the quantity instead',
    ),
  couponCode: z
    .string()
    .trim()
    .max(LIMITS.maxCouponLength)
    .regex(/^[A-Za-z0-9_-]*$/, 'Invalid coupon code')
    .optional()
    .transform((v) => (v ? v.toUpperCase() : undefined)),
});
export type CreateOrderRequest = z.input<typeof createOrderRequestSchema>;

/** Quote uses the same shape as order creation but has no side effects. */
export const quoteRequestSchema = createOrderRequestSchema;
export type QuoteRequest = CreateOrderRequest;

export const paymentRequestSchema = z.strictObject({
  outcome: z.enum(['success', 'failure']),
});
export type PaymentRequest = z.infer<typeof paymentRequestSchema>;

export const listOrdersQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(LIMITS.maxPageSize).default(20),
  cursor: z.string().max(200).optional(),
  paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
});
export type ListOrdersQuery = z.infer<typeof listOrdersQuerySchema>;

export const productsQuerySchema = z.strictObject({
  currency: z.enum(CURRENCIES).default('GBP'),
});

/** Client-generated key that makes retries of state-changing requests safe. */
export const idempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, 'Invalid Idempotency-Key');

export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const ORDER_TOKEN_HEADER = 'x-order-token';

// ---------- Responses ----------

export interface Money {
  amountMinor: number;
  currency: Currency;
}

export interface ProductDto {
  id: string;
  name: string;
  shortDescription: string;
  category: Category | null;
  availability: Availability;
  /** null when the product is not sold in the requested currency */
  priceNetMinor: number | null;
  currency: Currency;
}

export interface PricedLineDto {
  productId: string;
  productName: string;
  category: Category | null;
  unitPriceNetMinor: number;
  quantity: number;
  lineNetMinor: number;
  lineDiscountMinor: number;
  couponApplies: boolean;
}

export interface TotalsDto {
  subtotalNetMinor: number;
  discountMinor: number;
  netAfterDiscountMinor: number;
  vatRateBps: number;
  vatMinor: number;
  totalMinor: number;
}

export interface CouponDto {
  code: string;
  discountPercentage: number;
  category: Category | null;
}

export interface QuoteDto {
  currency: Currency;
  deliveryCountry: Country;
  lines: PricedLineDto[];
  coupon: CouponDto | null;
  totals: TotalsDto;
}

export interface OrderEventDto {
  type: string;
  at: string;
  data: Record<string, unknown>;
}

export interface OrderDto extends QuoteDto {
  id: string;
  createdAt: string;
  expiresAt: string;
  paidAt: string | null;
  refundedAt: string | null;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  customer: { name: string; email: string };
  availableActions: OrderAction[];
  paymentAttempts: { outcome: 'success' | 'failure'; at: string }[];
  refund: { status: 'pending' | 'completed'; amountMinor: number; requestedAt: string; completedAt: string | null } | null;
  notifications: { type: string; status: 'pending' | 'sent' | 'failed'; attempts: number; sentAt: string | null }[];
  events: OrderEventDto[];
  /** Server time when the response was produced, so clients can compute countdowns without clock skew. */
  serverTime: string;
}

export interface CreatedOrderDto {
  order: OrderDto;
  /** Capability token for the customer view. Returned once; only its hash is stored. */
  accessToken: string;
}

export interface OrderSummaryDto {
  id: string;
  createdAt: string;
  customerEmail: string;
  currency: Currency;
  totalMinor: number;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
}

export interface OrderListDto {
  items: OrderSummaryDto[];
  nextCursor: string | null;
}

/** RFC 9457 Problem Details */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  code: string;
  errors?: { path: string; message: string }[];
}

// ---------- Presentation helpers (safe for both sides) ----------

export function formatMoney(amountMinor: number, currency: Currency, locale = 'en-GB'): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(amountMinor / 100);
}
