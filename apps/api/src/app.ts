import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { IDEMPOTENCY_HEADER, ORDER_TOKEN_HEADER } from '@fena/contracts';
import { OrdersService, PgBossPublisher, sql, type Db, type PgBoss } from '@fena/core';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { ApiConfig } from './config.ts';
import { registerErrorHandling } from './plugins/errors.ts';
import { registerOrderRoutes } from './routes/orders.ts';

export interface AppDeps {
  config: ApiConfig;
  db: Db;
  boss: PgBoss;
  logger?: FastifyServerOptions['logger'];
}

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export async function buildApp({ config, db, boss, logger }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: logger ?? {
      level: config.LOG_LEVEL,
      // Never write credentials or capability tokens to logs.
      redact: {
        paths: ['req.headers.authorization', `req.headers["${ORDER_TOKEN_HEADER}"]`, 'req.headers.cookie'],
        censor: '[redacted]',
      },
    },
    bodyLimit: 64 * 1024,
    // Trust exactly N proxy hops (e.g. the load balancer) so rate limits key on the real client IP.
    trustProxy: config.TRUST_PROXY_HOPS > 0 ? (_addr: string, hop: number) => hop < config.TRUST_PROXY_HOPS : false,
    requestIdHeader: 'x-request-id',
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      return typeof incoming === 'string' && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
    },
    routerOptions: { maxParamLength: 100 },
  });

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
    reply.header('cache-control', 'no-store');
  });

  await app.register(helmet, {
    // JSON API: nothing should ever be rendered or framed.
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    hsts: config.NODE_ENV === 'production',
  });

  await app.register(cors, {
    origin: config.CORS_ORIGINS,
    methods: ['GET', 'POST'],
    allowedHeaders: ['content-type', 'authorization', IDEMPOTENCY_HEADER, ORDER_TOKEN_HEADER, 'x-request-id'],
    exposedHeaders: ['x-request-id', 'idempotent-replayed', 'location'],
    credentials: false,
    maxAge: 600,
  });

  if (config.RATE_LIMIT_ENABLED) {
    // In-memory store locally. In production use the Redis store so limits are shared by all instances.
    await app.register(rateLimit, { global: true, max: 300, timeWindow: '1 minute' });
  }

  registerErrorHandling(app);

  const service = new OrdersService({
    db,
    publisher: new PgBossPublisher(boss),
    logger: app.log,
    orderTtlSeconds: config.ORDER_TTL_SECONDS,
    tokenSecret: config.ORDER_TOKEN_SECRET,
  });

  app.get('/healthz', { config: { rateLimit: false } }, async () => ({ status: 'ok' }));
  app.get('/readyz', { config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await db.execute(sql`select 1`);
      return { status: 'ready' };
    } catch {
      return reply.status(503).send({ status: 'unavailable' });
    }
  });

  registerOrderRoutes(app, service, { adminApiKey: config.ADMIN_API_KEY, tokenSecret: config.ORDER_TOKEN_SECRET });
  return app;
}
