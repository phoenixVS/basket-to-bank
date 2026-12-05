/**
 * Access control. Customer authentication is out of scope for this assessment, so:
 * - Customer order access uses capability tokens (HMAC of the order id) sent in the
 *   X-Order-Token header. Order ids alone grant nothing (prevents IDOR / BOLA).
 * - The management list is "back office" and requires the admin API key, a stand-in
 *   for real staff SSO/RBAC. Admins can access every order.
 * Failed order access returns 404, not 403, so it is not an oracle for which ids exist.
 */
import { ORDER_TOKEN_HEADER } from '@fena/contracts';
import { constantTimeEqual, DomainError, verifyOrderAccessToken } from '@fena/core';
import type { FastifyReply, FastifyRequest } from 'fastify';

export interface AuthConfig {
  adminApiKey: string;
  tokenSecret: string;
}

export function isAdmin(request: FastifyRequest, cfg: AuthConfig): boolean {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  return constantTimeEqual(header.slice('Bearer '.length), cfg.adminApiKey);
}

export function requireAdmin(cfg: AuthConfig) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isAdmin(request, cfg)) {
      return reply
        .status(401)
        .header('www-authenticate', 'Bearer')
        .type('application/problem+json')
        .send({ type: 'https://errors.fena.local/unauthorized', title: 'Authentication required', status: 401, code: 'UNAUTHORIZED' });
    }
  };
}

export function assertOrderAccess(request: FastifyRequest, orderId: string, cfg: AuthConfig): void {
  if (isAdmin(request, cfg)) return;
  const token = request.headers[ORDER_TOKEN_HEADER];
  if (typeof token === 'string' && verifyOrderAccessToken(cfg.tokenSecret, orderId, token)) return;
  throw new DomainError('ORDER_NOT_FOUND', 'Order not found');
}
