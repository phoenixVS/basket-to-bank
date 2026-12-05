/**
 * Idempotency keys for state-changing requests (create order, pay, refund).
 *
 * 1. The key is claimed in its own short transaction ('processing'), so a concurrent duplicate
 *    sees the claim immediately and gets 409 instead of running the operation twice.
 * 2. The operation runs in a transaction that also marks the key 'completed', so the business
 *    change and the stored outcome commit atomically: no window where one exists without the other.
 * 3. If the operation fails, the claim is released so the client can retry.
 * 4. A claim stuck in 'processing' (process crashed before commit) can be taken over after
 *    STALE_CLAIM_SECONDS; that is safe because nothing from that attempt committed.
 * Reusing a key with a different request body is rejected (422).
 */
import { and, eq, sql } from 'drizzle-orm';
import type { Db, Tx } from './db/client.ts';
import { idempotencyKeys } from './db/schema.ts';
import { DomainError } from './domain/errors.ts';

const STALE_CLAIM_SECONDS = 60;

export interface IdempotencyParams {
  scope: string;
  key: string;
  requestHash: string;
}

export interface IdempotentOutcome {
  status: number;
  resourceId: string;
}

export async function withIdempotency(
  db: Db,
  params: IdempotencyParams,
  run: (tx: Tx) => Promise<IdempotentOutcome>,
): Promise<IdempotentOutcome & { replayed: boolean }> {
  const { scope, key, requestHash } = params;
  const where = and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key));

  const claimed = await db
    .insert(idempotencyKeys)
    .values({ scope, key, requestHash, status: 'processing' })
    .onConflictDoNothing()
    .returning({ key: idempotencyKeys.key });

  if (claimed.length === 0) {
    const [existing] = await db.select().from(idempotencyKeys).where(where);
    if (!existing) {
      // Released between our insert and select (the other attempt failed): ask the client to retry.
      throw new DomainError('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is being processed');
    }
    if (existing.requestHash !== requestHash) {
      throw new DomainError('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request');
    }
    if (existing.status === 'completed' && existing.resourceId && existing.responseStatus) {
      return { status: existing.responseStatus, resourceId: existing.resourceId, replayed: true };
    }
    const reclaimed = await db
      .update(idempotencyKeys)
      .set({ createdAt: sql`now()` })
      .where(
        and(
          where,
          eq(idempotencyKeys.status, 'processing'),
          sql`${idempotencyKeys.createdAt} < now() - make_interval(secs => ${STALE_CLAIM_SECONDS})`,
        ),
      )
      .returning({ key: idempotencyKeys.key });
    if (reclaimed.length === 0) {
      throw new DomainError('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is being processed');
    }
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      const result = await run(tx);
      await tx
        .update(idempotencyKeys)
        .set({ status: 'completed', responseStatus: result.status, resourceId: result.resourceId })
        .where(where);
      return result;
    });
    return { ...outcome, replayed: false };
  } catch (err) {
    await db.delete(idempotencyKeys).where(and(where, eq(idempotencyKeys.status, 'processing')));
    throw err;
  }
}

/** Housekeeping: keys only need to outlive client retry windows. */
export async function purgeIdempotencyKeys(db: Db, olderThanHours = 24): Promise<number> {
  const deleted = await db
    .delete(idempotencyKeys)
    .where(sql`${idempotencyKeys.createdAt} < now() - make_interval(hours => ${olderThanHours})`)
    .returning({ key: idempotencyKeys.key });
  return deleted.length;
}
