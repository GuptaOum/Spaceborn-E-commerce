import type pg from 'pg';
import { claimOnce } from './runner.js';

export interface StreamRecord {
  topic: string;
  partition: number;
  offset: string;
  value: Record<string, unknown>;
}

const day = (iso: unknown) => {
  const d = new Date(typeof iso === 'string' ? iso : Date.now());
  return (Number.isNaN(d.getTime()) ? new Date() : d).toISOString().slice(0, 10);
};

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);

/** Normalised so "ESP32 Cam " and "esp32 cam" count as one unmet need. */
export const normaliseQuery = (q: string) => q.toLowerCase().replace(/[^\p{L}\p{N}.+#-]+/gu, ' ').trim().slice(0, 80);

/**
 * Vendors read these terms, so only things shaped like a product search pass: short, and nothing that
 * looks like contact details, a link or an order or phone number. Part numbers like 18650 or 28byj-48 stay.
 */
export function isDemandTerm(normalised: string): boolean {
  if (normalised.length < 2 || normalised.length > 60) return false;
  if (normalised.split(' ').length > 6) return false;
  if (/\d{7,}/.test(normalised.replace(/[\s.+#-]/g, ''))) return false;
  if (/(^|\s)(https?|www)\b|\.(com|in|net|org|io|co)\b|#\d/.test(normalised)) return false;
  return true;
}

async function applyAiEvent(c: pg.PoolClient, v: Record<string, unknown>) {
  if (v.type !== 'ai.chat.completed') return;
  const mode = v.mode === 'fallback' ? 'fallback' : 'copilot';
  const usage = (v.usage ?? {}) as Record<string, unknown>;
  await c.query(
    `insert into ai_usage_daily (day, mode, chats, answered, input_tokens, output_tokens, latency_ms_total)
     values ($1, $2, 1, $3, $4, $5, $6)
     on conflict (day, mode) do update set
       chats = ai_usage_daily.chats + 1,
       answered = ai_usage_daily.answered + excluded.answered,
       input_tokens = ai_usage_daily.input_tokens + excluded.input_tokens,
       output_tokens = ai_usage_daily.output_tokens + excluded.output_tokens,
       latency_ms_total = ai_usage_daily.latency_ms_total + excluded.latency_ms_total`,
    [day(v.at), mode, v.outcome === 'answered' ? 1 : 0, num(usage.input), num(usage.output), num(v.latencyMs)],
  );
  const area = (v.area ?? {}) as Record<string, unknown>;
  const lat = Number(area.lat);
  const lng = Number(area.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
  const queries = Array.isArray(v.zeroResultQueries) ? v.zeroResultQueries : [];
  const label = typeof area.label === 'string' ? area.label.slice(0, 120) : null;
  // Events from before requester hashing count as one anonymous source, which alone never reaches vendors.
  const requester = typeof v.requester === 'string' && /^[0-9a-f]{16,64}$/.test(v.requester) ? v.requester : 'unknown';
  for (const raw of new Set(queries.filter((q): q is string => typeof q === 'string').map(normaliseQuery))) {
    if (!isDemandTerm(raw)) continue;
    const fresh = await c.query(
      `insert into ai_demand_requesters (query, area_lat, area_lng, requester)
       values ($1, round($2::numeric, 2), round($3::numeric, 2), $4)
       on conflict do nothing`,
      [raw, lat, lng, requester],
    );
    await c.query(
      `insert into ai_demand_signals (query, area_lat, area_lng, area_label, misses, requesters)
       values ($1, round($2::numeric, 2), round($3::numeric, 2), $4, 1, $5)
       on conflict (query, area_lat, area_lng) do update set
         misses = ai_demand_signals.misses + 1,
         requesters = ai_demand_signals.requesters + excluded.requesters,
         last_seen = now(),
         area_label = coalesce(excluded.area_label, ai_demand_signals.area_label)`,
      [raw, lat, lng, label, fresh.rowCount ? 1 : 0],
    );
  }
}

async function applyDomainEvent(c: pg.PoolClient, v: Record<string, unknown>) {
  const data = (v.data ?? {}) as Record<string, unknown>;
  const status = v.type === 'order.placed' ? 'placed' : v.type === 'order.status_changed' && typeof data.to === 'string' ? data.to : null;
  if (!status) return;
  await c.query(
    `insert into order_funnel_daily (day, status, events) values ($1, $2, 1)
     on conflict (day, status) do update set events = order_funnel_daily.events + 1`,
    [day(v.occurredAt), status.slice(0, 40)],
  );
}

/** The analytics group's work for one message: copilot usage, unmet demand and the order funnel. */
export async function applyAnalytics(c: pg.PoolClient, record: StreamRecord, topics: { ai: string; domain: string }) {
  if (record.topic === topics.ai) await applyAiEvent(c, record.value);
  else if (record.topic === topics.domain) await applyDomainEvent(c, record.value);
}

/**
 * Applies one message unless this consumer group already has. The inbox row and the aggregates
 * commit together, so a redelivery after a crash is skipped instead of counted twice.
 */
export async function applyRecord(c: pg.PoolClient, group: string, record: StreamRecord, topics: { ai: string; domain: string }) {
  if (!(await claimOnce(c, group, record))) return false;
  await applyAnalytics(c, record, topics);
  return true;
}

/** Vendors only ever see the last 30 days, so older demand rows and who-asked hashes are dropped. */
export async function pruneDemand(db: pg.Pool, days = 30) {
  const requesters = await db.query(`delete from ai_demand_requesters where seen_at < now() - make_interval(days => $1)`, [days]);
  const signals = await db.query(`delete from ai_demand_signals where last_seen < now() - make_interval(days => $1)`, [days]);
  return (requesters.rowCount ?? 0) + (signals.rowCount ?? 0);
}

/** Kafka keeps a week of history, so inbox rows older than that can no longer be redelivered. */
export async function pruneInbox(db: pg.Pool, group: string, days = 14) {
  const { rowCount } = await db.query(
    `delete from stream_inbox where consumer_group = $1 and processed_at < now() - make_interval(days => $2)`,
    [group, days],
  );
  return rowCount ?? 0;
}
