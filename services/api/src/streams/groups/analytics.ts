import { pool } from '../../db/pool.js';
import { applyAnalytics, pruneDemand, pruneInbox } from '../analytics.js';
import { TOPICS } from '../kafka.js';
import type { MessageGroup } from '../runner.js';

const HOUR_MS = 60 * 60 * 1000;

/** Copilot usage, unmet demand and the order funnel for the admin insights page. */
export const analyticsGroup: MessageGroup = {
  name: 'analytics',
  groupId: 'spaceborn-analytics',
  topics: ['ai', 'domain'],
  fromBeginning: true,
  mode: 'message',
  apply: (c, record) => applyAnalytics(c, record, TOPICS),
  maintenance: { everyMs: HOUR_MS, run: async () => (await pruneInbox(pool, 'spaceborn-analytics')) + (await pruneDemand(pool)) },
};
