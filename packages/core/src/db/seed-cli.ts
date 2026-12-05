import { createDb } from './client.ts';
import { seed } from './seed.ts';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set (copy .env.example to .env)');
  process.exit(1);
}
const handle = createDb(url, { max: 1, applicationName: 'fena-seed' });
try {
  const result = await seed(handle.db);
  console.log(`Seeded ${result.customers} customers and ${result.products} products`);
} finally {
  await handle.close();
}
