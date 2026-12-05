import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_KEY, ALICE, createOrder, createTestContext, key, type TestContext } from './helpers.ts';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(() => ctx.close());
beforeEach(() => ctx.reset());

const newOrder = async () =>
  (await createOrder(ctx.app, { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] })).body;

describe('access control (no customer auth in scope -> capability tokens)', () => {
  it('an order id alone grants nothing (404, not 403: no existence oracle)', async () => {
    const created = await newOrder();
    const noToken = await ctx.app.inject({ method: 'GET', url: `/api/v1/orders/${created.order.id}` });
    expect(noToken.statusCode).toBe(404);

    const other = await newOrder();
    const wrongToken = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/orders/${created.order.id}`,
      headers: { 'x-order-token': other.accessToken },
    });
    expect(wrongToken.statusCode).toBe(404);
  });

  it('actions also require the token', async () => {
    const created = await newOrder();
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/orders/${created.order.id}/payments`,
      headers: { 'idempotency-key': key() },
      payload: { outcome: 'success' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('the management list requires the admin key; admins can open any order', async () => {
    const created = await newOrder();
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/orders' })).statusCode).toBe(401);
    expect(
      (await ctx.app.inject({ method: 'GET', url: '/api/v1/orders', headers: { authorization: 'Bearer wrong-key-wrong-key-wrong' } }))
        .statusCode,
    ).toBe(401);

    const auth = { authorization: `Bearer ${ADMIN_KEY}` };
    const list = await ctx.app.inject({ method: 'GET', url: '/api/v1/orders', headers: auth });
    expect(list.statusCode).toBe(200);
    expect(list.json().items[0].id).toBe(created.order.id);
    expect((await ctx.app.inject({ method: 'GET', url: `/api/v1/orders/${created.order.id}`, headers: auth })).statusCode).toBe(200);
  });

  it('paginates the list with a stable keyset cursor', async () => {
    for (let i = 0; i < 5; i++) await newOrder();
    const auth = { authorization: `Bearer ${ADMIN_KEY}` };
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/api/v1/orders?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const page = (await ctx.app.inject({ method: 'GET', url, headers: auth })).json();
      seen.push(...page.items.map((o: { id: string }) => o.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it('rejects a tampered cursor', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/orders?cursor=not-a-cursor',
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('input handling', () => {
  it('never trusts client-supplied prices: unknown fields are rejected', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: { 'idempotency-key': key() },
      payload: { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1, unitPriceNetMinor: 1 }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json().code).toBe('VALIDATION_FAILED');
  });

  it.each([
    ['zero quantity', { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 0 }] }],
    ['huge quantity', { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1_000_000 }] }],
    ['empty cart', { email: ALICE, items: [] }],
    ['duplicate lines', { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }, { productId: 'prd_oak_desk', quantity: 1 }] }],
    ['bad email', { email: 'not-an-email', items: [{ productId: 'prd_oak_desk', quantity: 1 }] }],
    ['injection-shaped id', { email: ALICE, items: [{ productId: "x' or 1=1 --", quantity: 1 }] }],
  ])('rejects %s', async (_name, payload) => {
    const res = await ctx.app.inject({ method: 'POST', url: '/api/v1/orders', headers: { 'idempotency-key': key() }, payload });
    expect(res.statusCode).toBe(400);
  });

  it('requires an Idempotency-Key on state-changing requests', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      payload: { email: ALICE, items: [{ productId: 'prd_oak_desk', quantity: 1 }] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects oversized bodies', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/orders/quote',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ email: ALICE, items: [], pad: 'x'.repeat(70 * 1024) }),
    });
    expect(res.statusCode).toBe(413);
  });

  it('returns 404 for malformed order ids without querying', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: "/api/v1/orders/1%27%20or%201=1" });
    expect(res.statusCode).toBe(404);
  });

  it('sets security headers and never caches API responses', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/products' });
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('only allows configured CORS origins', async () => {
    const allowed = await ctx.app.inject({ method: 'GET', url: '/api/v1/products', headers: { origin: 'http://localhost:5173' } });
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const denied = await ctx.app.inject({ method: 'GET', url: '/api/v1/products', headers: { origin: 'https://evil.example' } });
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('rate limiting', () => {
  it('throttles order creation per client', async () => {
    const limited = await createTestContext({ rateLimit: true });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 22; i++) {
        const res = await limited.app.inject({
          method: 'POST',
          url: '/api/v1/orders',
          headers: { 'idempotency-key': key() },
          payload: { email: 'nobody@example.com', items: [{ productId: 'prd_oak_desk', quantity: 1 }] },
        });
        codes.push(res.statusCode);
      }
      expect(codes.slice(0, 20).every((c) => c === 422)).toBe(true);
      expect(codes.slice(20)).toEqual([429, 429]);
    } finally {
      await limited.close();
    }
  });
});
