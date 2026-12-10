import { cachePublish } from '../../cache.js';
import { pool } from '../../db/pool.js';
import { logger } from '../../logger.js';
import { sellerAlertFor, storeAlertChannel } from '../../vendor/alerts.js';
import { pruneInbox } from '../analytics.js';
import type { MessageGroup } from '../runner.js';

const HOUR_MS = 60 * 60 * 1000;

/**
 * "New order!" in Seller Hub the moment the order is paid. Live only: it starts at the newest
 * offset and drops anything older than ten minutes, so a restart never replays a pile of old alerts.
 */
export const sellerAlertsGroup: MessageGroup = {
  name: 'seller-alerts',
  groupId: 'spaceborn-seller-alerts',
  topics: ['domain'],
  fromBeginning: false,
  maxAgeMs: 10 * 60 * 1000,
  mode: 'message',
  apply: async (c, record) => {
    const found = await sellerAlertFor(c, record.value);
    if (!found) return;
    const sent = await cachePublish(storeAlertChannel(found.storeId), JSON.stringify(found.alert));
    if (!sent) logger.warn({ storeId: found.storeId }, 'seller alert not sent: Redis is unavailable');
  },
  maintenance: { everyMs: HOUR_MS, run: () => pruneInbox(pool, 'spaceborn-seller-alerts', 1) },
};
