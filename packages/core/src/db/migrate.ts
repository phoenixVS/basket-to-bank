import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createBoss, ensureQueues } from '../jobs/queue.ts';
import { createDb } from './client.ts';

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

/**
 * Applies application migrations, installs/upgrades the pg-boss schema and declares queues.
 * Runs as a separate deploy step (not on app start), so app processes can use a
 * least-privilege database role in production.
 */
export async function runMigrations(databaseUrl: string): Promise<void> {
  const handle = createDb(databaseUrl, { max: 1, applicationName: 'fena-migrate' });
  try {
    await migrate(handle.db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await handle.close();
  }

  const boss = createBoss(databaseUrl, 'admin');
  boss.on('error', (err) => console.error('pg-boss error during migration', err));
  await boss.start();
  try {
    await ensureQueues(boss);
  } finally {
    await boss.stop({ graceful: false });
  }
}
