import { currentRequestId, runWithRequestId } from './lib/requestContext.js';
import type { Db } from './db/pool.js';

export type OutboxTopic =
  | 'order.placed'
  | 'order.status_changed'
  | 'order.handover_otp'
  | 'refund.requested'
  | 'fab_job.submitted'
  | 'fab_job.analyze'
  | 'fab_job.paid'
  | 'fab_job.status_changed';

export async function enqueue(db: Db, topic: OutboxTopic, payload: Record<string, unknown>) {
  // The request that caused the event travels with it, so the worker's and consumer's logs link back.
  const requestId = currentRequestId();
  const body = requestId && payload.requestId === undefined ? { ...payload, requestId } : payload;
  await db.query('insert into outbox (topic, payload) values ($1, $2)', [topic, JSON.stringify(body)]);
}

/**
 * Runs one side effect of an outbox event at most once across retries, so an event with several
 * steps (an email to the customer, then one to the shop) does not repeat a step that already
 * succeeded when a later one fails. A step that succeeds but cannot be recorded may run again.
 */
export async function oncePerEvent(db: Db, outboxId: number, step: string, fn: () => Promise<void>) {
  const done = await db.query('select 1 from outbox_steps where outbox_id = $1 and step = $2', [outboxId, step]);
  if (done.rowCount) return;
  await fn();
  await db.query('insert into outbox_steps (outbox_id, step) values ($1, $2) on conflict do nothing', [outboxId, step]);
}

export interface OutboxRow {
  id: number;
  topic: string;
  payload: Record<string, unknown>;
  attempts: number;
}

export const MAX_ATTEMPTS = 8;
/** How long a claimed event stays out of reach of other workers while its handler runs. */
export const LEASE_SECONDS = 300;

/**
 * Take the oldest due event and lease it in one statement. The lease (pushing next_attempt_at
 * forward) is committed straight away, so the handler runs with no transaction or row lock held,
 * and a second worker skips the event until the lease runs out.
 */
async function claim(db: Db): Promise<OutboxRow | null> {
  const { rows } = await db.query<OutboxRow>(
    `update outbox set next_attempt_at = now() + make_interval(secs => $1::int)
      where id = (select id from outbox
                   where processed_at is null and failed_at is null and next_attempt_at <= now()
                   order by id
                   limit 1
                   for update skip locked)
      returning id, topic, payload, attempts`,
    [LEASE_SECONDS],
  );
  return rows[0] ?? null;
}

/**
 * Run due events one at a time. Each event is claimed, handled and then marked on its own, so a
 * crash or a failed write repeats at most the one event that was running (once its lease ends),
 * never a whole batch. Handlers must still tolerate a repeat: delivery is at least once.
 */
export async function drainOutbox(
  db: Db,
  handle: (row: OutboxRow) => Promise<void>,
  onError: (row: OutboxRow, err: unknown, giveUp: boolean) => void = () => {},
  batchSize = 20,
): Promise<number> {
  let handled = 0;
  for (; handled < batchSize; handled++) {
    const row = await claim(db);
    if (!row) break;
    try {
      await runWithRequestId(typeof row.payload.requestId === 'string' ? row.payload.requestId : null, () => handle(row));
      await db.query('update outbox set processed_at = now() where id = $1', [row.id]);
    } catch (err) {
      const attempts = row.attempts + 1;
      const giveUp = attempts >= MAX_ATTEMPTS;
      onError(row, err, giveUp);
      await db.query(
        `update outbox set attempts = $2::int, last_error = $3,
                next_attempt_at = now() + make_interval(secs => (power(2::float8, $2::int) * 5)::int),
                failed_at = case when $4 then now() else null end
          where id = $1`,
        [row.id, attempts, String((err as Error)?.message ?? err).slice(0, 1000), giveUp],
      );
    }
  }
  return handled;
}
