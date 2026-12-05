/**
 * Transactional email notifications.
 *
 * - A `notifications` row (unique per order+type) is created in the same transaction as the
 *   event that triggers it, together with a send job. The payment never waits for email.
 * - The send job is retried with exponential backoff on failure and dead-lettered after the
 *   retry budget, at which point the notification is marked 'failed' (visible in the UI/ops).
 * - Sending is at-least-once; the row's status makes re-runs after success a no-op, and the
 *   deterministic Message-ID lets providers/clients drop the rare duplicate.
 */
import { eq, sql } from 'drizzle-orm';
import type { Db, Tx } from '../db/client.ts';
import { notifications } from '../db/schema.ts';
import { QUEUES, type JobPublisher } from '../jobs/queue.ts';
import type { Logger } from '../logger.ts';
import { loadOrderDto } from '../orders/order-read.ts';
import { orderAccessToken } from '../security.ts';
import type { Mailer } from './mailer.ts';
import { renderOrderEmail } from './templates.ts';

export type NotificationType = 'order_confirmation' | 'refund_confirmation';

export async function queueNotification(tx: Tx, publisher: JobPublisher, orderId: string, type: NotificationType): Promise<void> {
  const [notification] = await tx
    .insert(notifications)
    .values({ orderId, type, status: 'pending' })
    .onConflictDoNothing()
    .returning({ id: notifications.id });
  if (notification) await publisher.enqueue(tx, QUEUES.emailSend, { notificationId: notification.id });
}

export interface NotificationDeps {
  db: Db;
  mailer: Mailer;
  logger: Logger;
  appBaseUrl: string;
  tokenSecret: string;
}

export async function sendNotification(deps: NotificationDeps, notificationId: string): Promise<'sent' | 'skipped'> {
  const { db, mailer, logger, appBaseUrl, tokenSecret } = deps;
  const [notification] = await db.select().from(notifications).where(eq(notifications.id, notificationId));
  if (!notification || notification.status === 'sent') return 'skipped';

  const order = await loadOrderDto(db, notification.orderId);
  // The token goes in the URL fragment: fragments are never sent to servers or in Referer headers.
  const orderUrl = `${appBaseUrl}/orders/${order.id}#token=${orderAccessToken(tokenSecret, order.id)}`;
  const message = renderOrderEmail(notification.type, order, orderUrl, `<${notification.id}@notifications.fena.local>`);

  try {
    await mailer.send(message);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await db
      .update(notifications)
      .set({ attempts: sql`${notifications.attempts} + 1`, lastError: error.slice(0, 500), updatedAt: sql`now()` })
      .where(eq(notifications.id, notificationId));
    logger.warn({ notificationId, orderId: order.id, error }, 'email send failed; will retry');
    throw err; // let the queue retry with backoff
  }

  await db
    .update(notifications)
    .set({ status: 'sent', sentAt: sql`now()`, attempts: sql`${notifications.attempts} + 1`, lastError: null, updatedAt: sql`now()` })
    .where(eq(notifications.id, notificationId));
  logger.info({ notificationId, orderId: order.id, type: notification.type }, 'email sent');
  return 'sent';
}

/** Dead-letter handler: retries exhausted. Payment/order status is deliberately untouched. */
export async function markNotificationFailed(db: Db, notificationId: string, logger: Logger): Promise<void> {
  await db
    .update(notifications)
    .set({ status: 'failed', updatedAt: sql`now()` })
    .where(eq(notifications.id, notificationId));
  logger.error({ notificationId }, 'email dead-lettered after exhausting retries');
}
