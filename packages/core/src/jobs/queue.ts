/**
 * Background job infrastructure (pg-boss on PostgreSQL).
 *
 * Jobs are enqueued inside the same database transaction as the business change that causes
 * them (a transactional outbox, without a separate outbox table). If the transaction rolls back,
 * the job disappears with it; if it commits, the job is durable and survives restarts.
 * Delivery is at-least-once, so every handler must be idempotent.
 */
import { sql } from 'drizzle-orm';
import { PgBoss, fromDrizzle, type Queue } from 'pg-boss';
import type { Tx } from '../db/client.ts';

export const QUEUES = {
  orderExpire: 'order-expire',
  orderExpireSweep: 'order-expire-sweep',
  emailSend: 'email-send',
  emailSendDlq: 'email-send-dlq',
  refundProcess: 'refund-process',
  refundProcessDlq: 'refund-process-dlq',
  maintenance: 'maintenance',
} as const;

export interface JobPayloads {
  [QUEUES.orderExpire]: { orderId: string };
  [QUEUES.orderExpireSweep]: Record<string, never>;
  [QUEUES.emailSend]: { notificationId: string };
  [QUEUES.emailSendDlq]: { notificationId: string };
  [QUEUES.refundProcess]: { refundId: string };
  [QUEUES.refundProcessDlq]: { refundId: string };
  [QUEUES.maintenance]: Record<string, never>;
}
export type QueueName = keyof JobPayloads;

/** Queue definitions: retry policy and dead-letter routing. Applied by the migrate step. */
const QUEUE_DEFINITIONS: (Queue & { name: QueueName })[] = [
  // Dead-letter queues must exist before queues that reference them.
  { name: QUEUES.emailSendDlq, retentionSeconds: 14 * 24 * 3600 },
  { name: QUEUES.refundProcessDlq, retentionSeconds: 14 * 24 * 3600 },
  { name: QUEUES.orderExpire, retryLimit: 5, retryDelay: 5, retryBackoff: true },
  // Singleton: at most one queued sweep at a time even with many worker instances.
  { name: QUEUES.orderExpireSweep, policy: 'singleton', retryLimit: 0 },
  {
    // Transient email failures: exponential backoff 10s, 20s, 40s ... capped at 30 min,
    // ~10 attempts over ~2.5h, then the dead-letter queue (nothing is silently lost).
    name: QUEUES.emailSend,
    retryLimit: 10,
    retryDelay: 10,
    retryBackoff: true,
    retryDelayMax: 1800,
    deadLetter: QUEUES.emailSendDlq,
  },
  {
    name: QUEUES.refundProcess,
    retryLimit: 10,
    retryDelay: 15,
    retryBackoff: true,
    retryDelayMax: 3600,
    deadLetter: QUEUES.refundProcessDlq,
  },
  { name: QUEUES.maintenance, policy: 'singleton', retryLimit: 0 },
];

export type BossRole = 'admin' | 'producer' | 'worker';

/**
 * - admin: installs/migrates the pg-boss schema (run from the migrate step, not from app processes).
 * - producer (API): only sends jobs; no maintenance or cron.
 * - worker: processes jobs, runs maintenance and cron scheduling.
 */
export function createBoss(connectionString: string, role: BossRole): PgBoss {
  return new PgBoss({
    connectionString,
    application_name: `fena-pgboss-${role}`,
    max: role === 'worker' ? 10 : 4,
    migrate: role === 'admin',
    supervise: role === 'worker',
    schedule: role === 'worker',
  });
}

export async function ensureQueues(boss: PgBoss): Promise<void> {
  for (const { name, ...options } of QUEUE_DEFINITIONS) {
    if (await boss.getQueue(name)) {
      const { policy: _policy, partition: _partition, ...updatable } = options;
      await boss.updateQueue(name, updatable);
    } else {
      await boss.createQueue(name, options);
    }
  }
}

export interface EnqueueOptions {
  startAfter?: Date;
}

/** Narrow, typed façade over pg-boss so business code never depends on the queue library. */
export interface JobPublisher {
  /** Enqueue as part of the caller's transaction. */
  enqueue<N extends QueueName>(tx: Tx, name: N, data: JobPayloads[N], opts?: EnqueueOptions): Promise<void>;
}

export class PgBossPublisher implements JobPublisher {
  private readonly boss: PgBoss;

  constructor(boss: PgBoss) {
    this.boss = boss;
  }

  async enqueue<N extends QueueName>(tx: Tx, name: N, data: JobPayloads[N], opts: EnqueueOptions = {}): Promise<void> {
    await this.boss.send(name, data as object, {
      db: fromDrizzle(tx, sql),
      ...(opts.startAfter ? { startAfter: opts.startAfter } : {}),
    });
  }
}
