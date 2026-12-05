# Architecture

Target production topology. Locally it runs as one API, one worker, PostgreSQL and Mailpit; the table at the end shows what is implemented, simulated or still needed.

```mermaid
flowchart LR
  B[React SPA] -->|HTTPS /api| LB[Load balancer + WAF]
  LB --> API[API instances<br/>Fastify, stateless]
  API -->|write + enqueue job<br/>in one transaction| PG[(PostgreSQL<br/>data + job queue)]
  W[Worker instances<br/>pg-boss + cron] -->|SKIP LOCKED jobs| PG
  W --> ESP[Email provider]
  W --> PSP[Payment provider]
  PSP -->|signed webhooks| LB
  API -.-> R[(Redis<br/>rate limits)]
  API & W --> OBS[Logs / metrics / traces]
```

| Component | Responsibility |
|---|---|
| **SPA** | Shop, checkout, order page (polls status), back office. Renders the actions the server returns and never computes prices. |
| **API** | Validation, access control, pricing, stock and coupon reservation, payments, refund requests. Each use case is one transaction that also enqueues its follow-up jobs. Stateless, so it scales horizontally. |
| **Worker** | Expiry (a delayed job per order plus a one-minute sweeper), emails and refunds (retry with backoff, then a dead-letter queue). Scales independently and needs neither API traffic nor an open browser. |
| **PostgreSQL** | Source of truth and durable queue. Constraints enforce the money and stock invariants. |

**Key guarantees**
- **Jobs can't be lost or orphaned:** a job commits or rolls back with the change that created it.
- **No double effects across instances:** conditional updates and row locks prevent overselling, double charges and double refunds.
- **Handlers are idempotent:** jobs are delivered at least once, so a redelivered job does nothing new.
- **Payment never waits on email,** and an email failure never changes the order.

## Implemented vs simulated

| Implemented | Simulated | Needed for production |
|---|---|---|
| SPA, API, worker, Postgres schema, job queue with retries, dead-letter queues and cron, idempotency, concurrency control | Payment and refund provider. Email via Mailpit. Customer auth replaced by order capability tokens. Admin key instead of staff auth. | Load balancer/WAF, CDN, Redis, PgBouncer and replicas, secrets manager, observability, real auth and payment provider |
