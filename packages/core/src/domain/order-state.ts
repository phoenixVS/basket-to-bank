/**
 * Order / payment state machine.
 *
 *   pending ──pay ok──▶ paid ──refund──▶ refund_pending ──▶ refunded
 *   pending ──pay fail─▶ failed ──pay ok──▶ paid       (retry allowed until expiry)
 *   pending | failed ──TTL elapsed──▶ expired
 *
 * Transitions are enforced in SQL with conditional UPDATEs (WHERE payment_status IN (...)),
 * so concurrent requests and multiple instances can never apply the same transition twice.
 * This module is the single readable definition used by those queries and by the UI actions.
 */
import type { OrderAction, OrderStatus, PaymentStatus } from '@fena/contracts';

export const PAYABLE_STATUSES = ['pending', 'failed'] as const satisfies readonly PaymentStatus[];
export const REFUNDABLE_STATUSES = ['paid'] as const satisfies readonly PaymentStatus[];
export const PAID_STATUSES = ['paid', 'refund_pending', 'refunded'] as const satisfies readonly PaymentStatus[];

const ALLOWED: Record<PaymentStatus, readonly PaymentStatus[]> = {
  pending: ['failed', 'paid', 'expired'],
  failed: ['failed', 'paid', 'expired'],
  paid: ['refund_pending'],
  refund_pending: ['refunded'],
  expired: [],
  refunded: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return ALLOWED[from].includes(to);
}

/** The order status that accompanies each payment status. */
export const ORDER_STATUS_FOR: Record<PaymentStatus, OrderStatus> = {
  pending: 'awaiting_payment',
  failed: 'awaiting_payment',
  paid: 'confirmed',
  refund_pending: 'confirmed',
  refunded: 'refunded',
  expired: 'cancelled',
};

export function isPayable(status: PaymentStatus): boolean {
  return (PAYABLE_STATUSES as readonly PaymentStatus[]).includes(status);
}

export function availableActions(status: PaymentStatus, notYetExpired: boolean): OrderAction[] {
  const actions: OrderAction[] = [];
  if (isPayable(status) && notYetExpired) actions.push('pay');
  if ((REFUNDABLE_STATUSES as readonly PaymentStatus[]).includes(status)) actions.push('refund');
  return actions;
}
