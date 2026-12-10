import type { ConsumerGroup } from '../runner.js';
import { analyticsGroup } from './analytics.js';
import { recommenderGroup } from './recommender.js';
import { riderTrackingGroup } from './riderTracking.js';
import { sellerAlertsGroup } from './sellerAlerts.js';
import { trendingGroup } from './trending.js';

export const CONSUMER_GROUPS: ConsumerGroup[] = [analyticsGroup, recommenderGroup, sellerAlertsGroup, trendingGroup, riderTrackingGroup];

/** The groups named in a comma-separated list; throws on an unknown name so a typo fails at start-up. */
export function selectGroups(list: string): ConsumerGroup[] {
  const names = [...new Set(list.split(',').map((n) => n.trim()).filter(Boolean))];
  return names.map((name) => {
    const group = CONSUMER_GROUPS.find((g) => g.name === name);
    if (!group) throw new Error(`Unknown consumer group "${name}". Known: ${CONSUMER_GROUPS.map((g) => g.name).join(', ')}`);
    return group;
  });
}
