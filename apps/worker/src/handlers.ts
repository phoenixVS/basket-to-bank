/**
 * Job handlers. Each one is idempotent (jobs are delivered at least once) and delegates to
 * the core module; throwing makes pg-boss retry with the queue's backoff policy.
 */
import {
  expireOrder,
  markNotificationFailed,
  markRefundStuck,
  processRefund,
  purgeIdempotencyKeys,
  QUEUES,
  sendNotification,
  sweepExpiredOrders,
  type Db,
  type Job,
  type JobPayloads,
  type JobPublisher,
  type Logger,
  type Mailer,
  type RefundProvider,
} from '@fena/core';

export interface HandlerDeps {
  db: Db;
  publisher: JobPublisher;
  mailer: Mailer;
  refundProvider: RefundProvider;
  logger: Logger;
  appBaseUrl: string;
  tokenSecret: string;
}

type Handler<N extends keyof JobPayloads> = (jobs: Job<JobPayloads[N]>[]) => Promise<void>;

export function createHandlers(deps: HandlerDeps) {
  const { db, logger } = deps;
  const each =
    <N extends keyof JobPayloads>(fn: (data: JobPayloads[N], job: Job<JobPayloads[N]>) => Promise<unknown>): Handler<N> =>
    async (jobs) => {
      for (const job of jobs) await fn(job.data, job);
    };

  return {
    [QUEUES.orderExpire]: each<typeof QUEUES.orderExpire>((d) => expireOrder(db, d.orderId, logger)),
    [QUEUES.orderExpireSweep]: each<typeof QUEUES.orderExpireSweep>(() => sweepExpiredOrders(db, logger)),
    [QUEUES.emailSend]: each<typeof QUEUES.emailSend>((d) =>
      sendNotification(
        { db, mailer: deps.mailer, logger, appBaseUrl: deps.appBaseUrl, tokenSecret: deps.tokenSecret },
        d.notificationId,
      ),
    ),
    [QUEUES.emailSendDlq]: each<typeof QUEUES.emailSendDlq>((d) => markNotificationFailed(db, d.notificationId, logger)),
    [QUEUES.refundProcess]: each<typeof QUEUES.refundProcess>((d) =>
      processRefund({ db, publisher: deps.publisher, provider: deps.refundProvider, logger }, d.refundId),
    ),
    [QUEUES.refundProcessDlq]: each<typeof QUEUES.refundProcessDlq>((d) => markRefundStuck(db, d.refundId, logger)),
    [QUEUES.maintenance]: each<typeof QUEUES.maintenance>(async () => {
      const purged = await purgeIdempotencyKeys(db);
      if (purged) logger.info({ purged }, 'purged expired idempotency keys');
    }),
  } satisfies { [N in keyof JobPayloads]: Handler<N> };
}
