import { randomUUID } from 'node:crypto';
import { buildApp } from '@fena/api/app';
import { apiEnvSchema } from '@fena/api/config';
import {
  createBoss,
  createDb,
  PgBossPublisher,
  seed,
  silentLogger,
  sql,
  type Db,
  type EmailMessage,
  type Mailer,
  type RefundProvider,
} from '@fena/core';
import type { CreatedOrderDto, OrderDto } from '@fena/contracts';
import { createHandlers } from '@fena/worker/handlers';
import { inject } from 'vitest';

type FastifyInstance = Awaited<ReturnType<typeof buildApp>>;

export const ADMIN_KEY = 'test-admin-key-0123456789abcdef';
export const TOKEN_SECRET = 'test-order-token-secret-0123456789abcdef';

export class RecordingMailer implements Mailer {
  sent: EmailMessage[] = [];
  failNext = 0;
  async send(message: EmailMessage): Promise<void> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('SMTP 421 temporary failure (test)');
    }
    this.sent.push(message);
  }
}

export class StubRefundProvider implements RefundProvider {
  calls: string[] = [];
  failNext = 0;
  async refund(req: { idempotencyKey: string }) {
    this.calls.push(req.idempotencyKey);
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('provider unavailable (test)');
    }
    return { providerRef: `ref_${req.idempotencyKey}` };
  }
}

export async function createTestContext(opts: { rateLimit?: boolean } = {}) {
  const url = inject('databaseUrl');
  const dbHandle = createDb(url, { max: 20, applicationName: 'fena-test' });
  const boss = createBoss(url, 'producer');
  await boss.start();
  const config = apiEnvSchema.parse({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: url,
    ORDER_TOKEN_SECRET: TOKEN_SECRET,
    ADMIN_API_KEY: ADMIN_KEY,
    RATE_LIMIT_ENABLED: opts.rateLimit ? 'true' : 'false',
  });
  const app = await buildApp({ config, db: dbHandle.db, boss, logger: false });
  const mailer = new RecordingMailer();
  const refundProvider = new StubRefundProvider();
  const handlers = createHandlers({
    db: dbHandle.db,
    publisher: new PgBossPublisher(boss),
    mailer,
    refundProvider,
    logger: silentLogger,
    appBaseUrl: 'http://localhost:5173',
    tokenSecret: TOKEN_SECRET,
  });

  return {
    db: dbHandle.db,
    app,
    mailer,
    refundProvider,
    handlers,
    async reset() {
      await dbHandle.db.execute(sql`
        truncate order_events, notifications, refunds, payment_attempts, coupon_redemptions,
          order_items, orders, idempotency_keys, discount_coupons, products, customers cascade`);
      await dbHandle.db.execute(sql`delete from pgboss.job`);
      await seed(dbHandle.db);
      mailer.sent = [];
      mailer.failNext = 0;
      refundProvider.calls = [];
      refundProvider.failNext = 0;
    },
    async close() {
      await app.close();
      await boss.stop({ graceful: false });
      await dbHandle.close();
    },
  };
}

export type TestContext = Awaited<ReturnType<typeof createTestContext>>;

export const key = () => `test-${randomUUID()}`;

export const ALICE = 'alice@example.co.uk'; // GB, GBP, coupons WELCOME10, SOFA20 (furniture), OLD50 (expired)
export const BOB = 'bob@example.ie'; // IE, EUR, coupons TECH15 (electronics), SAVE12 (12.5%)

export async function createOrder(
  app: FastifyInstance,
  body: { email: string; items: { productId: string; quantity: number }[]; couponCode?: string },
  idempotencyKey = key(),
) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/orders',
    headers: { 'idempotency-key': idempotencyKey },
    payload: body,
  });
  return { res, body: res.json() as CreatedOrderDto & { code?: string } };
}

export async function pay(app: FastifyInstance, created: CreatedOrderDto, outcome: 'success' | 'failure', idempotencyKey = key()) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/orders/${created.order.id}/payments`,
    headers: { 'idempotency-key': idempotencyKey, 'x-order-token': created.accessToken },
    payload: { outcome },
  });
  return { res, body: res.json() as OrderDto & { code?: string } };
}

export async function refund(app: FastifyInstance, created: CreatedOrderDto, idempotencyKey = key()) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/orders/${created.order.id}/refund`,
    headers: { 'idempotency-key': idempotencyKey, 'x-order-token': created.accessToken },
    payload: {},
  });
  return { res, body: res.json() as OrderDto & { code?: string } };
}

export async function getOrder(app: FastifyInstance, created: CreatedOrderDto): Promise<OrderDto> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1/orders/${created.order.id}`,
    headers: { 'x-order-token': created.accessToken },
  });
  return res.json() as OrderDto;
}

/** Moves an order's deadline into the past, as if 10 minutes had elapsed. */
export async function makeOverdue(db: Db, orderId: string) {
  await db.execute(sql`update orders set expires_at = now() - interval '1 second' where id = ${orderId}`);
}

export async function stockOf(db: Db, productId: string): Promise<number> {
  const r = await db.execute<{ in_stock: number }>(sql`select in_stock from products where id = ${productId}`);
  return r.rows[0]!.in_stock;
}

export async function customerCounts(db: Db, email: string) {
  const r = await db.execute<{ completed: number; abandoned: number }>(
    sql`select completed_orders_count as completed, abandoned_orders_count as abandoned from customers where email = ${email}`,
  );
  return r.rows[0]!;
}

export async function jobs(db: Db, queue: string) {
  const r = await db.execute<{ id: string; data: Record<string, string>; start_after: Date }>(
    sql`select id, data, start_after from pgboss.job where name = ${queue}`,
  );
  return r.rows;
}

/** Builds a pg-boss-like job envelope to invoke a handler directly. */
export function job<T>(data: T) {
  return [{ id: randomUUID(), name: 'test', data, retryCount: 0, heartbeatSeconds: null, signal: new AbortController().signal }] as never;
}
