import { describe, expect, it } from 'vitest';
import { availableActions, canTransition, ORDER_STATUS_FOR } from './order-state.ts';

describe('order state machine', () => {
  it('allows retrying payment after a failure until expiry', () => {
    expect(canTransition('pending', 'failed')).toBe(true);
    expect(canTransition('failed', 'paid')).toBe(true);
    expect(canTransition('failed', 'expired')).toBe(true);
  });

  it('forbids paying expired or refunded orders and refunding unpaid ones', () => {
    expect(canTransition('expired', 'paid')).toBe(false);
    expect(canTransition('refunded', 'paid')).toBe(false);
    expect(canTransition('pending', 'refund_pending')).toBe(false);
    expect(canTransition('paid', 'expired')).toBe(false);
  });

  it('only offers actions that are valid now', () => {
    expect(availableActions('pending', true)).toEqual(['pay']);
    expect(availableActions('pending', false)).toEqual([]); // past deadline, job not run yet
    expect(availableActions('failed', true)).toEqual(['pay']);
    expect(availableActions('paid', true)).toEqual(['refund']);
    expect(availableActions('refund_pending', true)).toEqual([]);
    expect(availableActions('expired', true)).toEqual([]);
  });

  it('keeps order status in step with payment status', () => {
    expect(ORDER_STATUS_FOR.paid).toBe('confirmed');
    expect(ORDER_STATUS_FOR.expired).toBe('cancelled');
    expect(ORDER_STATUS_FOR.refunded).toBe('refunded');
  });
});
