# Technical decisions

Short records of the main decisions: context, choice, and the trade-off accepted.

### 1. PostgreSQL as both database and job queue (pg-boss)
- **Why:** The jobs here (expiry, email, refunds) must be created *atomically* with the business change that causes them. pg-boss can enqueue inside the caller's transaction (`fromDrizzle(tx)`), so it is a transactional outbox with no outbox table, relay process, or second stateful system. It also provides delayed jobs, retries with exponential backoff, dead-letter queues, cluster-wide cron and `SKIP LOCKED` delivery to many workers.
- **Rejected:** BullMQ + Redis. It's good, but it adds Redis and loses transactional enqueue, so we'd need an outbox table + relay anyway.
- **Trade-off:** queue load shares the primary database, and throughput is lower than a dedicated broker. Business code depends only on a `JobPublisher` interface, so moving to SQS/RabbitMQ later is a contained change.

### 2. Drizzle ORM
- Correctness depends on precise SQL: conditional updates (`WHERE payment_status IN (...) AND expires_at > now()`), `FOR UPDATE`, atomic stock decrements, partial unique indexes, check constraints. Drizzle writes these directly and with types. Its migrations are plain reviewable SQL, and there's no code generation or engine binary.
- **Trade-off:** less built-in relation handling than Prisma. Kysely would have been equally valid.

### 3. Concurrency is resolved by the database, not the application
- Every state transition is a conditional `UPDATE` (or a row lock), so with many API/worker instances there are no double payments, double refunds, oversold stock, or a coupon used twice. Stock rows are locked in sorted product-id order, so multi-item orders can't deadlock each other.
- Time checks use the **database clock** (`now()`), which removes clock skew between instances.
- These are covered by integration tests that fire parallel requests against real Postgres.

### 4. Idempotency keys on every money-moving request
- `POST /orders`, `/payments` and `/refund` require an `Idempotency-Key`. The key is claimed first (so concurrent duplicates get 409), and the business change plus "completed" marker commit in the **same transaction**. Retries replay the original result (`Idempotent-Replayed: true`). Reusing a key with a different body is rejected.

### 5. Expiry: delayed job + sweeper + check at payment time
- Delayed job at `expires_at`. A cron sweeper every minute catches anything missed. The payment endpoint also refuses payment after `expires_at` even if no job has run yet, and finalises the expiry on the spot. No dependency on the browser.

### 6. Email: at-least-once with idempotent handler
- A `notifications` row (unique per order+type) is created in the payment transaction. The send job checks the status before sending, so a redelivery after success is a no-op, and it sets a deterministic `Message-ID` so providers can drop rare duplicates (a crash between "sent" and "mark sent"). Exhausted retries go to a DLQ that marks the notification `failed`. Payment status is never touched.

### 7. Access control without accounts: capability tokens
- Customer auth is out of scope, but exposing orders by id would be a textbook IDOR/BOLA. Each order gets `token = HMAC-SHA256(secret, orderId)`, sent in the `X-Order-Token` header and compared in constant time.
  - **Stateless:** nothing to leak from the DB, and an idempotent replay can return the same token.
  - Email links put the token in the **URL fragment** (`#token=`), which is never sent to servers or in `Referer`. The SPA moves it to localStorage and strips it from the URL.
  - Wrong or missing token → **404**, so it doesn't reveal which ids exist.
  - The management list uses an admin API key (stand-in for staff SSO).
- **Trade-off:** rotating the secret revokes all links, and tokens in localStorage are readable by XSS. Mitigations: React escaping, a lint rule banning `dangerouslySetInnerHTML`, and a strict CSP at the CDN.

### 8. Money and tax
- Integer minor units end to end. Coupon percentage stored in basis points. Discount applied per eligible line before VAT. VAT calculated once on the discounted net (invoice-level), rounded half-up. VAT rate, prices and coupon are snapshotted on the order. A DB check constraint enforces `total = net − discount + vat`. Property-based tests check the invariants.

### 9. Runtime and tooling
- **Node 24 LTS with native TypeScript type stripping:** no build step or transpiler for the API/worker. `erasableSyntaxOnly` keeps the code compatible.
- **TypeScript 6.0:** TS 7 (native) is out, but typescript-eslint doesn't support it yet.
- **Fastify 5** for fast HTTP with mature security plugins (helmet, CORS, rate limit) and `inject()` for tests. Requests are validated with **Zod 4** schemas from `@fena/contracts`, shared by API and SPA.
- **pnpm** workspaces with supply-chain guards: `minimumReleaseAge: 1440` (this actually blocked a version of `@fastify/helmet` published hours earlier during development), and install scripts allowed only for `esbuild`.
- **Vitest + Testcontainers:** integration tests run against real PostgreSQL 18, not mocks, because locking and transactions are the point. **Playwright** for E2E on desktop and mobile viewports.
