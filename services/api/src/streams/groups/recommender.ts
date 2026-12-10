import { pool } from '../../db/pool.js';
import { recordPurchase } from '../../recommend/service.js';
import { pruneInbox } from '../analytics.js';
import type { MessageGroup } from '../runner.js';

const HOUR_MS = 60 * 60 * 1000;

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
  maintenance: { everyMs: HOUR_MS, run: () => pruneInbox(pool, 'spaceborn-recommender') },
};
