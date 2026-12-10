import { applyRiderPings, parseRiderPing, type RiderPing } from '../../orders/tracking.js';
import { logger } from '../../logger.js';
import type { BatchGroup } from '../runner.js';

/**
 * Live rider positions. Each fetched batch keeps the newest ping per order, saves it in one update
 * and pushes it to the customers' maps over Redis. Pings older than two minutes are skipped: a
 * restart should show where the rider is now, not replay the whole ride. Runs in its own service
 * (CONSUMER_GROUPS=rider-tracking) and scales up to one task per partition.
 */
export const riderTrackingGroup: BatchGroup = {
  name: 'rider-tracking',
  groupId: 'spaceborn-rider-tracking',
  topics: ['riderLocations'],
  fromBeginning: false,
  maxAgeMs: 2 * 60 * 1000,
  mode: 'batch',
  // Saving is idempotent: an older or repeated ping does not move the stored position.
  dedupe: false,
  applyBatch: async (c, records) => {
    const pings: RiderPing[] = [];
    for (const r of records) {
      const ping = parseRiderPing(r.value);
      if (ping) pings.push(ping);
      else logger.warn({ offset: r.offset, partition: r.partition }, 'malformed rider ping skipped');
    }
    await applyRiderPings(c, pings);
  },
};
