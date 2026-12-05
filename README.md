# Fena: Orders module

Orders module for an existing e-commerce system (UK & Ireland). Customers can browse products, create orders with coupons and VAT, simulate payments, get a confirmation email, and request full refunds. Unpaid orders expire automatically after 10 minutes, whether or not anyone has the page open.

**Stack:** Node.js 24 + TypeScript · Fastify 5 · PostgreSQL 18 · Drizzle ORM · pg-boss 12 (jobs) · React 19 + Vite + TanStack Query + Tailwind · Vitest + Testcontainers + Playwright.

| Doc | |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Production architecture diagram, component responsibilities, implemented vs simulated |
| [docs/decisions.md](docs/decisions.md) | Key technical decisions and trade-offs |
| [docs/ai-usage.md](docs/ai-usage.md) | How AI was used, with real examples |
| [docs/implementation-plan.md](docs/implementation-plan.md) | The original plan |

---

## Running locally

**Prerequisites:** Node.js ≥ 24.11 (`.nvmrc`), pnpm 10 (`corepack enable`), Docker.

```bash
cp .env.example .env            # then set ORDER_TOKEN_SECRET and ADMIN_API_KEY (commands are in the file)
docker compose up -d            # PostgreSQL 18 + Mailpit (local SMTP inbox)
pnpm install
pnpm db:migrate                 # app schema + pg-boss schema + queue definitions
pnpm db:seed                    # existing customers & products (packages/core/seed-data/*.json)
pnpm dev                        # API :4000, worker, web :5173
```

| URL | What |
|---|---|
| http://localhost:5173 | Shop, checkout, order page, "My orders", Back office |
| http://localhost:8025 | Mailpit: confirmation & refund emails land here |
| http://localhost:4000/healthz · /readyz | API liveness / readiness |

**Try it:** customers are `alice@example.co.uk` (GB/GBP; coupons `WELCOME10`, `SOFA20` furniture-only, `OLD50` expired), `bob@example.ie` (IE/EUR; `TECH15` electronics-only, `SAVE12` 12.5%), `carol@example.ie` (IE but GBP, no coupons), `dan@example.co.uk` (`VIP25`). The back office asks for `ADMIN_API_KEY` from `.env`.

**Demo knobs (env):**
- `ORDER_TTL_SECONDS=60` to watch expiry quickly.
- `EMAIL_FAILURE_RATE=0.5` to watch email retries. The order page shows "retrying (n)".
- `REFUND_FAILURE_RATE=0.5` for refund retries.
- `pnpm db:reset` wipes orders and restores the seed data.

Processes can also run separately: `pnpm dev:api`, `pnpm dev:worker`, `pnpm dev:web`. Run several API or worker instances to see horizontal scaling. Jobs are never processed twice.

## Tests

```bash
pnpm test               # unit + integration (integration starts a throwaway PostgreSQL via Testcontainers; needs Docker)
pnpm test:unit
pnpm test:integration
pnpm test:e2e           # Playwright, desktop + mobile; needs `docker compose up -d && pnpm db:migrate && pnpm db:reset`
pnpm lint && pnpm typecheck
```

The tests concentrate on where this system can lose money or trust. They run against **real PostgreSQL**, not mocks, because locking, transactions and the queue are the point.

| Area | Scenarios |
|---|---|
| Pricing (unit + **property-based**) | GB 20% / IE 23% VAT, GBP/EUR, whole-order vs category coupons, uncategorised products, 12.5% coupons, half-up rounding, overflow guard. Invariants over random orders: `total = net − discount + VAT`, non-negative integers, a coupon never raises the total |
| Order creation | Unknown email (nothing created), product not sold in currency, out of stock with rollback of other lines, backorders, expired / foreign / non-applicable coupons, single-use coupons, idempotent replay, key reuse with a different body |
| **Concurrency** | 10 parallel orders for the last unit → exactly 1 succeeds. Opposite-order multi-item orders don't deadlock. 5 parallel payments → charged once and one email queued. Coupon race → one winner. **Payment racing expiry** → consistent outcome |
| Payments & expiry | Fail then succeed. Counters. Email job created atomically with payment and not created when payment is rejected. Expiry releases stock and coupon. Idempotent expiry. Paid orders never expire. Sweeper catches lost jobs. Payment after deadline rejected and finalised |
| Email & refunds | Email content (incl. HTML escaping of untrusted names). Temporary failures retried without touching the order. No duplicate on redelivery. DLQ marks failed. Refund lifecycle, restock, refund email. Provider outage then retry → exactly-once effect |
| Security | Order id without token → 404. Wrong token → 404. Admin list auth. Keyset pagination. Tampered cursor. Unknown fields / client prices rejected. Malformed input. Missing idempotency key. Body size limit. Security headers. CORS allowlist. Rate limiting |
| E2E | Browse → checkout → failed + successful payment → email in Mailpit → refund → "My orders", on desktop and Pixel 7 viewports |

## Architecture (summary)

```mermaid
flowchart LR
  B[React SPA] -->|/api| API[API instances<br/>Fastify, stateless]
  API -->|business write + job enqueue<br/>in one transaction| PG[(PostgreSQL<br/>data + pg-boss queue)]
  W[Worker instances<br/>pg-boss] -->|SKIP LOCKED jobs| PG
  W -->|SMTP| MAIL[Mailpit / email provider]
  W -->|refund| PSP[Payment provider - simulated]
  W -->|cron every minute| W
```

- **API**: validation, access control, pricing, stock/coupon reservation, payments, refund requests. Stateless and horizontally scalable.
- **Worker**: expiry (a delayed job per order + a sweeper cron as backstop), emails (retries with exponential backoff, then a dead-letter queue), refund processing, housekeeping. Runs independently of API traffic and of the browser.
- **PostgreSQL**: source of truth *and* durable queue, so jobs survive restarts and are committed atomically with the change that caused them.

Full diagram, flows, and the table of implemented, simulated and needed-for-production parts: [docs/architecture.md](docs/architecture.md).

## Business assumptions

The brief leaves these open on purpose. Here is what I decided:

**Customer, currency, tax**
- The order's **currency and delivery country come from the customer record** (`orderCurrency`, `deliveryCountry`), never from the client. A product without a price in that currency can't be bought by that customer.
- **VAT:** standard rate of the delivery country, GB 20% and IE 23% (both current in 2026). The rate is stored on each order.
- **Discounts apply before VAT** (VAT is due on the discounted price). Discount is rounded half-up per line. VAT is calculated once on the discounted order net.
- Email lookup is case-insensitive. Unknown email → generic 422 and nothing is created.

**Coupons**
- **One coupon per order**, and it must belong to the ordering customer and not be `expired`.
- `category: null` applies to all lines. A category coupon applies only to matching lines and is rejected if none match.
- **Coupons are single-use:** reserved by a pending order, consumed on payment, released if the order expires. A refund does *not* give the coupon back.

**Stock**
- **Stock is reserved when the order is created** and released on expiry or refund.
- `allowSellingWhenOutOfStock` lets stock go negative (backorder). Otherwise the order is rejected (409).

**Payments, counters, refunds**
- A **failed payment keeps the order payable** until it expires. Every attempt is recorded.
- The 10 minutes are measured from creation.
- `completedOrdersCount` goes up on payment and `abandonedOrdersCount` on expiry. A refund doesn't change either.
- Refunds are **full only**, for **paid** orders only, processed asynchronously. A refunded order is treated as returned, so its stock is restored.

**Access**
- Customer auth is out of scope. Orders are accessed through a **per-order capability link** (in the confirmation email and saved in the browser). The order list is a **back-office** view behind an admin key.

## Security

- **Access control:** per-order HMAC capability tokens (prevents IDOR/BOLA), compared in constant time. Failed lookups return 404 so ids can't be probed. Email links carry the token in the URL fragment (never sent to servers). Back office behind an admin key. No cookies, so CSRF doesn't apply.
- **Input:** strict Zod schemas (unknown fields rejected, bounded quantities, lengths and array sizes) shared with the frontend. 64 KB body limit. Parameterised SQL only. **Prices are always computed on the server.**
- **Integrity:** idempotency keys on money-moving requests. DB-level concurrency control. Check constraints on money and stock invariants. Append-only `order_events` audit trail.
- **Abuse:** per-IP rate limits (stricter on order creation, quote and payment) to slow email enumeration and brute force.
- **Headers:** helmet with CSP `default-src 'none'` and `frame-ancestors 'none'` on the API, `no-store` caching, strict CORS allowlist, `Referrer-Policy: no-referrer`.
- **Data:** structured logs with authorization and token headers redacted, and emails masked. Job payloads carry ids only (no PII). Error responses use RFC 9457 Problem Details with no stack traces. Email HTML is escaped, and a lint rule bans `dangerouslySetInnerHTML`.
- **Config and supply chain:** env validated at startup (fail fast, secret values never printed). Secrets only in the untracked `.env`. Services bound to `127.0.0.1`. Lockfile committed. pnpm `minimumReleaseAge` and an install-script allowlist. CI runs lint, typecheck, tests, `pnpm audit` and **gitleaks**. Dependabot.

## Known limitations

- **No customer accounts.** Capability tokens live in localStorage, so losing the browser data means relying on the email link. Tokens are readable if an XSS bug existed, so a strict CSP at the CDN is required in production.
- **Admin auth is a single static key**, with no roles or per-user audit.
- **The payment simulation is a synchronous endpoint.** A real provider would use a hosted payment page and signed webhooks with reconciliation.
- **The order page polls** every 2 s while the order can still change. SSE or WebSockets would push updates instead.
- **Rate limiting is in-memory per instance.** A shared Redis store is needed when there are many instances.
- **Email:** at-least-once delivery. A crash between sending and recording "sent" can produce a duplicate, mitigated by a deterministic `Message-ID`. There is no admin "resend" action for dead-lettered emails (the DLQ keeps them for 14 days).
- **Business gaps:** no catalogue pagination, no multi-coupon stacking, no partial refunds, no VAT exemptions or reduced rates, no shipping costs.
- **Migrations and pg-boss schema use one DB role** locally. Production should separate a migration role from a least-privilege DML-only app role.

## Production readiness

What I would add before going live:

1. **Identity:** customer accounts (OIDC, or a passwordless magic link to replace the email lookup), staff SSO with RBAC for the back office, and per-user audit of admin actions.
2. **Real payments:** PSP hosted fields or redirect (keeps us out of PCI scope), signed and idempotent webhooks (`payment_intent.succeeded` and similar), daily reconciliation, and an outbound provider idempotency key per attempt.
3. **Infrastructure:**
   - Containerised API and worker (non-root, read-only filesystem, pinned digests), autoscaled separately: API on CPU and latency, workers on queue depth.
   - Managed PostgreSQL with HA, PITR backups and PgBouncer. A read replica for back-office queries.
   - Redis for shared rate limits. CDN for the SPA with a strict CSP. WAF and TLS at the load balancer.
4. **Delivery:**
   - CI/CD with migrations as a separate pre-deploy step using expand-and-contract (backwards-compatible schema changes).
   - Separate DB roles for migrations and the app.
   - Secrets from a secrets manager with rotation. Dual-key verification for `ORDER_TOKEN_SECRET` so rotation doesn't break links.
5. **Observability:**
   - OpenTelemetry traces across API → job → email/PSP.
   - Metrics: order funnel, payment failure rate, queue depth and age, DLQ size, expiry lag, 5xx rate.
   - Alerts on DLQ growth, expiry lag over 2 min, and rising error rates.
   - Dashboards and an on-call runbook covering DLQ redrive and stuck refunds.
6. **Email:** a real provider (SES/Postmark) with SPF/DKIM/DMARC, bounce and complaint webhooks, templated and localised emails.
7. **Compliance and data:** GDPR retention and deletion policy for orders and PII, a data processing agreement with the email provider, and log retention limits.
8. **Scale:**
   - Load-test checkout and payment.
   - Partition or archive old orders, events and jobs.
   - If job volume outgrows Postgres, swap pg-boss for SQS or RabbitMQ behind the existing `JobPublisher` interface. Business code doesn't change.

## Repository layout

```
apps/api         Fastify HTTP API (routes, auth, error mapping, security plugins)
apps/worker      pg-boss consumers + cron (expiry, email, refunds, housekeeping)
apps/web         React SPA (+ Playwright E2E)
packages/contracts  Zod request schemas + DTO types shared by API and SPA
packages/core    Domain + application layer: schema/migrations/seed, pricing, state machine,
                 orders service, expiry, refunds, notifications, idempotency, job queue
tests/integration   API + worker tests against real PostgreSQL (Testcontainers)
docs/            architecture, decisions, AI usage, original plan
```
