/**
 * Worker process: consumes background jobs and runs scheduled tasks, independently of API
 * traffic. Scale it horizontally: pg-boss hands each job to exactly one worker
 * (SELECT ... FOR UPDATE SKIP LOCKED) and cron schedules fire once across all instances.
 */
import {
  createBoss,
  createDb,
  FaultInjectingMailer,
  PgBossPublisher,
  QUEUES,
  SimulatedRefundProvider,
  SmtpMailer,
  type Mailer,
} from '@fena/core';
import { pino } from 'pino';
import { loadWorkerConfig } from './config.ts';
import { createHandlers } from './handlers.ts';

const config = loadWorkerConfig();
const logger = pino({ level: config.LOG_LEVEL, base: { service: 'worker' } });

const dbHandle = createDb(config.DATABASE_URL, { applicationName: 'fena-worker' });
const boss = createBoss(config.DATABASE_URL, 'worker');
boss.on('error', (err) => logger.error({ err }, 'pg-boss error'));

let mailer: Mailer = new SmtpMailer({
  host: config.SMTP_HOST,
  port: config.SMTP_PORT,
  secure: config.SMTP_SECURE,
  from: config.EMAIL_FROM,
  ...(config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASS ?? '' } : {}),
});
if (config.EMAIL_FAILURE_RATE > 0) {
  logger.warn({ rate: config.EMAIL_FAILURE_RATE }, 'email fault injection enabled');
  mailer = new FaultInjectingMailer(mailer, config.EMAIL_FAILURE_RATE);
}

const handlers = createHandlers({
  db: dbHandle.db,
  publisher: new PgBossPublisher(boss),
  mailer,
  refundProvider: new SimulatedRefundProvider(config.REFUND_FAILURE_RATE),
  logger,
  appBaseUrl: config.APP_BASE_URL,
  tokenSecret: config.ORDER_TOKEN_SECRET,
});

await boss.start();

const fast = { pollingIntervalSeconds: 1 };
await boss.work(QUEUES.orderExpire, { ...fast, localConcurrency: 2 }, handlers[QUEUES.orderExpire]);
await boss.work(QUEUES.orderExpireSweep, handlers[QUEUES.orderExpireSweep]);
await boss.work(QUEUES.emailSend, { ...fast, localConcurrency: 4 }, handlers[QUEUES.emailSend]);
await boss.work(QUEUES.emailSendDlq, handlers[QUEUES.emailSendDlq]);
await boss.work(QUEUES.refundProcess, { ...fast, localConcurrency: 2 }, handlers[QUEUES.refundProcess]);
await boss.work(QUEUES.refundProcessDlq, handlers[QUEUES.refundProcessDlq]);
await boss.work(QUEUES.maintenance, handlers[QUEUES.maintenance]);

// Backstop for the per-order delayed expiry job, and hourly housekeeping.
await boss.schedule(QUEUES.orderExpireSweep, config.EXPIRY_SWEEP_CRON);
await boss.schedule(QUEUES.maintenance, '17 * * * *');

logger.info('worker started');

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down: finishing in-flight jobs');
  try {
    await boss.stop({ graceful: true, timeout: 20_000 }); // stop fetching, let active jobs finish
    await dbHandle.close();
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'error during shutdown');
    process.exit(1);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
