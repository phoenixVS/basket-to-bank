/** Local/demo only: wipes orders and queued jobs, then re-seeds customers and products. */
import { sql } from 'drizzle-orm';
import { createDb } from './client.ts';
import { seed } from './seed.ts';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set (copy .env.example to .env)');
  process.exit(1);
}
if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to reset a production database');
  process.exit(1);
}
const handle = createDb(url, { max: 1, applicationName: 'fena-reset' });
try {
  await handle.db.execute(sql`
    truncate order_events, notifications, refunds, payment_attempts, coupon_redemptions,
      order_items, orders, idempotency_keys cascade`);
  await handle.db.execute(sql`delete from pgboss.job`);
  await seed(handle.db);
  console.log('Orders cleared and seed data restored');
} finally {
  await handle.close();
}
