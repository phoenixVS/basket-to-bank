import { createBoss, createDb } from '@fena/core';
import { buildApp } from './app.ts';
import { loadApiConfig } from './config.ts';

const config = loadApiConfig();
const dbHandle = createDb(config.DATABASE_URL, { applicationName: 'fena-api' });
const boss = createBoss(config.DATABASE_URL, 'producer');

const app = await buildApp({ config, db: dbHandle.db, boss });
boss.on('error', (err) => app.log.error({ err }, 'pg-boss error'));
await boss.start();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down: draining in-flight requests');
  const force = setTimeout(() => process.exit(1), 15_000);
  force.unref();
  try {
    await app.close(); // stop accepting connections, wait for in-flight requests
    await boss.stop({ graceful: true, timeout: 5_000 });
    await dbHandle.close();
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'error during shutdown');
    process.exit(1);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ host: config.API_HOST, port: config.API_PORT });
