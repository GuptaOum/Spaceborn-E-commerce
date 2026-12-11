import { pool, withTransaction } from '../../db/pool.js';
import { recordPurchase } from '../../recommend/service.js';
import { pruneInbox } from '../analytics.js';
import type { MessageGroup } from '../runner.js';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Copies the order events another group already applied into this group's inbox, once, when
 * migration 026 asked for it. The consumer service stops its old task before starting a new one, so
 * by now nothing else is applying purchases. Returns how many events were copied.
 */
export async function seedInbox(groupId: string): Promise<number> {
  return withTransaction(async (c) => {
    const seed = await c.query<{ seed_from: string }>(
      'delete from stream_group_seeds where consumer_group = $1 returning seed_from',
      [groupId],
    );
    const from = seed.rows[0]?.seed_from;
    if (!from) return 0;
    const copied = await c.query(
      `insert into stream_inbox (consumer_group, event_id, processed_at)
       select $1, event_id, processed_at from stream_inbox
        where consumer_group = $2 and event_id like '%.domain-events:%'
       on conflict do nothing`,
      [groupId, from],
    );
    return copied.rowCount ?? 0;
  });
}

/**
 * The Bayesian recommender's counts. A placed order is a paid one, so its items update category
 * taste, price band and bought-together pairs. The inbox makes a redelivered event count once.
 */
export const recommenderGroup: MessageGroup = {
  name: 'recommender',
  groupId: 'spaceborn-recommender',
  topics: ['domain'],
  fromBeginning: true,
  mode: 'message',
  apply: async (c, record) => {
    const data = (record.value.data ?? {}) as Record<string, unknown>;
    if (record.value.type === 'order.placed' && typeof data.orderId === 'string') await recordPurchase(c, data.orderId);
  },
  prepare: () => seedInbox('spaceborn-recommender'),
  maintenance: { everyMs: HOUR_MS, run: () => pruneInbox(pool, 'spaceborn-recommender') },
};
