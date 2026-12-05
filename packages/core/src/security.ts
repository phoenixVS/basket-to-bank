import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Order access tokens are capability tokens: HMAC(secret, orderId).
 * - Unguessable without the server secret (protects against IDOR / BOLA on order ids).
 * - Stateless: nothing to store or leak from the database, and an idempotent replay of
 *   "create order" can return the same token.
 * - Rotating ORDER_TOKEN_SECRET revokes all links (documented trade-off).
 */
export function orderAccessToken(secret: string, orderId: string): string {
  return createHmac('sha256', secret).update(`order-access:v1:${orderId}`).digest('base64url');
}

export function verifyOrderAccessToken(secret: string, orderId: string, token: string | undefined): boolean {
  if (!token) return false;
  return constantTimeEqual(orderAccessToken(secret, orderId), token);
}

/** Constant-time comparison that does not leak length (both sides hashed first). */
export function constantTimeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** Stable hash of a request body for idempotency-key reuse detection. */
export function hashRequest(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

/** Masks an email for logs: j***@example.com */
export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}
