import {
  createOrderRequestSchema,
  IDEMPOTENCY_HEADER,
  idempotencyKeySchema,
  listOrdersQuerySchema,
  paymentRequestSchema,
  productsQuerySchema,
  quoteRequestSchema,
} from '@fena/contracts';
import { DomainError, type OrdersService } from '@fena/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertOrderAccess, requireAdmin, type AuthConfig } from '../plugins/auth.ts';

const orderParamsSchema = z.object({ id: z.string() });

function orderIdFrom(request: FastifyRequest): string {
  const { id } = orderParamsSchema.parse(request.params);
  // Non-UUID ids cannot exist: answer 404 without touching the database.
  if (!z.uuid().safeParse(id).success) throw new DomainError('ORDER_NOT_FOUND', 'Order not found');
  return id;
}

function idempotencyKeyFrom(request: FastifyRequest): string {
  const raw = request.headers[IDEMPOTENCY_HEADER];
  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError('INVALID_REQUEST', 'A valid Idempotency-Key header (8-128 chars, [A-Za-z0-9_-]) is required');
  }
  return parsed.data;
}

export function registerOrderRoutes(app: FastifyInstance, service: OrdersService, auth: AuthConfig): void {
  app.get('/api/v1/products', async (request) => {
    const { currency } = productsQuerySchema.parse(request.query);
    return { items: await service.listProducts(currency) };
  });

  app.post('/api/v1/orders/quote', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request) => {
    const input = quoteRequestSchema.parse(request.body);
    return service.quote(input);
  });

  app.post('/api/v1/orders', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    const key = idempotencyKeyFrom(request);
    const input = createOrderRequestSchema.parse(request.body);
    const { replayed, ...created } = await service.createOrder(input, key);
    if (replayed) reply.header('idempotent-replayed', 'true');
    return reply.status(replayed ? 200 : 201).header('location', `/api/v1/orders/${created.order.id}`).send(created);
  });

  app.get('/api/v1/orders', { preHandler: requireAdmin(auth) }, async (request) => {
    const query = listOrdersQuerySchema.parse(request.query);
    return service.listOrders(query);
  });

  app.get('/api/v1/orders/:id', async (request) => {
    const id = orderIdFrom(request);
    assertOrderAccess(request, id, auth);
    return service.getOrder(id);
  });

  app.post(
    '/api/v1/orders/:id/payments',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const id = orderIdFrom(request);
      assertOrderAccess(request, id, auth);
      const key = idempotencyKeyFrom(request);
      const { outcome } = paymentRequestSchema.parse(request.body);
      const { order, replayed } = await service.pay(id, outcome, key);
      if (replayed) reply.header('idempotent-replayed', 'true');
      return order;
    },
  );

  app.post(
    '/api/v1/orders/:id/refund',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const id = orderIdFrom(request);
      assertOrderAccess(request, id, auth);
      const key = idempotencyKeyFrom(request);
      const { order, replayed } = await service.requestRefund(id, key);
      if (replayed) reply.header('idempotent-replayed', 'true');
      return reply.status(202).send(order);
    },
  );
}
