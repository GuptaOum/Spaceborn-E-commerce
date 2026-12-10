import { addSignals, pruneTrending, purchaseSignals, viewSignal, type TrendingSignal } from '../../catalog/trending.js';
import { pool } from '../../db/pool.js';
import { pruneInbox } from '../analytics.js';
import { TOPICS } from '../kafka.js';
import type { BatchGroup } from '../runner.js';

/**
 * Windowed counts for "Trending near you". Reads product views and paid orders, merges the whole
 * fetched batch in memory, then writes one upsert. The inbox keeps a redelivered batch from counting
 * twice. Anything older than the trending window can no longer matter, so it is skipped.
 */
export const trendingGroup: BatchGroup = {
  name: 'trending',
  groupId: 'spaceborn-trending',
  topics: ['activity', 'domain'],
  fromBeginning: true,
  maxAgeMs: 2 * 60 * 60 * 1000,
  mode: 'batch',
  dedupe: true,
  applyBatch: async (c, records) => {
    const signals: TrendingSignal[] = [];
    const paid: { orderId: string; at: number }[] = [];
    for (const r of records) {
      if (r.topic === TOPICS.activity) {
        const s = viewSignal(r.value, r.timestamp);
        if (s) signals.push(s);
      } else if (r.value.type === 'order.placed') {
        const data = (r.value.data ?? {}) as Record<string, unknown>;
        const at = Date.parse(String(r.value.occurredAt ?? ''));
        if (typeof data.orderId === 'string') paid.push({ orderId: data.orderId, at: Number.isNaN(at) ? r.timestamp : at });
      }
    }
    signals.push(...(await purchaseSignals(c, paid)));
    await addSignals(c, signals);
  },
  maintenance: {
    everyMs: 10 * 60 * 1000,
    run: async () => (await pruneTrending(pool)) + (await pruneInbox(pool, 'spaceborn-trending', 1)),
  },
};
