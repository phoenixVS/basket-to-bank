/**
 * Expected business failures. The API maps these to RFC 9457 Problem Details;
 * anything that is not a DomainError is treated as an unexpected 500.
 */
export type DomainErrorCode =
  | 'CUSTOMER_NOT_FOUND'
  | 'PRODUCT_NOT_FOUND'
  | 'PRODUCT_NOT_SOLD_IN_CURRENCY'
  | 'OUT_OF_STOCK'
  | 'COUPON_INVALID'
  | 'COUPON_EXPIRED'
  | 'COUPON_ALREADY_USED'
  | 'COUPON_NOT_APPLICABLE'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_EXPIRED'
  | 'ORDER_ALREADY_PAID'
  | 'ORDER_NOT_PAYABLE'
  | 'ORDER_NOT_REFUNDABLE'
  | 'REFUND_ALREADY_REQUESTED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'INVALID_REQUEST';

const HTTP_STATUS: Record<DomainErrorCode, number> = {
  CUSTOMER_NOT_FOUND: 422,
  PRODUCT_NOT_FOUND: 422,
  PRODUCT_NOT_SOLD_IN_CURRENCY: 422,
  OUT_OF_STOCK: 409,
  COUPON_INVALID: 422,
  COUPON_EXPIRED: 422,
  COUPON_ALREADY_USED: 409,
  COUPON_NOT_APPLICABLE: 422,
  ORDER_NOT_FOUND: 404,
  ORDER_EXPIRED: 409,
  ORDER_ALREADY_PAID: 409,
  ORDER_NOT_PAYABLE: 409,
  ORDER_NOT_REFUNDABLE: 409,
  REFUND_ALREADY_REQUESTED: 409,
  IDEMPOTENCY_KEY_REUSED: 422,
  IDEMPOTENCY_IN_PROGRESS: 409,
  INVALID_REQUEST: 400,
};

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: DomainErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = HTTP_STATUS[code];
    this.details = details;
  }
}

export function isDomainError(err: unknown): err is DomainError {
  return err instanceof DomainError;
}
