import { randomUUID } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { StreamMessage } from '../streams/kafka.js';
import { searchNearby } from './nearby.js';

// "Trending near you", built as a small stream-processing job. Product views (from the API) and paid
// orders (from the domain events) flow through Kafka; the trending consumer group counts them into
// five-minute buckets per area, merging a whole fetched batch into one upsert. The API then reads the
// last hour around the shopper, with newer buckets weighing more, and keeps what is in stock nearby.

/** Areas are a 0.1-degree grid, about 11 km: a city district, never a street. */
export const CELL_DEGREES = 0.1;
export const BUCKET_MS = 5 * 60 * 1000;
export const WINDOW_MINUTES = 60;
/** A bucket's weight halves every 30 minutes, so a burst ten minutes ago beats a steady trickle an hour ago. */
export const HALF_LIFE_MINUTES = 30;
/** Fewer signals than this in the window is noise, and would let one shopper's browsing show. */
export const MIN_SIGNALS = 3;
export const WEIGHTS = { view: 1, purchase: 5 } as const;
/** One large order should not decide the shelf on its own. */
const MAX_UNITS_COUNTED = 3;

const round1 = (n: number) => Math.round(n / CELL_DEGREES) * CELL_DEGREES;
export const cellOf = (lat: number, lng: number) => ({ lat: Number(round1(lat).toFixed(1)), lng: Number(round1(lng).toFixed(1)) });
export const bucketStart = (ms: number) => Math.floor(ms / BUCKET_MS) * BUCKET_MS;

/** The anonymous event the API sends when a shopper opens a product: no user, only the area. */
export function productViewEvent(productId: string, lat: number, lng: number, now = Date.now()): StreamMessage {
  const cell = cellOf(lat, lng);
  return {
    key: `${cell.lat},${cell.lng}`,
    value: { eventId: randomUUID(), type: 'product.viewed', productId, cell, at: new Date(now).toISOString() },
  };
}

export interface TrendingSignal {
  cellLat: number;
  cellLng: number;
  bucket: number;
  productId: string;
  score: number;
  /** How many events this is: MIN_SIGNALS counts these, not the weighted score. */
  signals: number;
}

/** Sums signals that share an area, bucket and product, so a batch becomes one row per key. */
export function mergeSignals(signals: TrendingSignal[]): TrendingSignal[] {
  const merged = new Map<string, TrendingSignal>();
  for (const s of signals) {
    const key = `${s.cellLat}|${s.cellLng}|${s.bucket}|${s.productId}`;
    const prev = merged.get(key);
    if (prev) {
      prev.score += s.score;
      prev.signals += s.signals;
    } else merged.set(key, { ...s });
  }
  return [...merged.values()];
}

const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);
const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);

/** A product.viewed value as a signal, or null if it is malformed. */
export function viewSignal(value: Record<string, unknown>, fallbackMs: number): TrendingSignal | null {
  if (value.type !== 'product.viewed' || !isUuid(value.productId)) return null;
  const cell = (value.cell ?? {}) as Record<string, unknown>;
  if (!finite(cell.lat) || !finite(cell.lng) || Math.abs(cell.lat as number) > 90 || Math.abs(cell.lng as number) > 180) return null;
  const at = Date.parse(String(value.at ?? ''));
  const c = cellOf(cell.lat as number, cell.lng as number);
  return { cellLat: c.lat, cellLng: c.lng, bucket: bucketStart(Number.isNaN(at) ? fallbackMs : at), productId: value.productId, score: WEIGHTS.view, signals: 1 };
}

/** Turns paid orders into purchase signals at each order's delivery area. */
export async function purchaseSignals(db: Db, orders: { orderId: string; at: number }[]): Promise<TrendingSignal[]> {
  if (orders.length === 0) return [];
  const when = new Map(orders.map((o) => [o.orderId, o.at]));
  const { rows } = await db.query<{ order_id: string; product_id: string; quantity: number; lat: number | null; lng: number | null }>(
    `select i.order_id, i.product_id, i.quantity,
            (o.delivery_address->>'latitude')::float8 as lat, (o.delivery_address->>'longitude')::float8 as lng
       from order_items i join orders o on o.id = i.order_id
      where i.order_id = any($1::uuid[])`,
    [[...when.keys()]],
  );
  const out: TrendingSignal[] = [];
  for (const r of rows) {
    if (r.lat == null || r.lng == null) continue;
    const c = cellOf(r.lat, r.lng);
    out.push({
      cellLat: c.lat,
      cellLng: c.lng,
      bucket: bucketStart(when.get(r.order_id) ?? Date.now()),
      productId: r.product_id,
      score: WEIGHTS.purchase * Math.min(MAX_UNITS_COUNTED, Math.max(1, r.quantity)),
      signals: 1,
    });
  }
  return out;
}

/** Adds the signals to their buckets in one statement; products that no longer exist are skipped. */
export async function addSignals(db: Db, signals: TrendingSignal[]) {
  const rows = mergeSignals(signals);
  if (rows.length === 0) return 0;
  const { rowCount } = await db.query(
    `insert into trending_buckets (cell_lat, cell_lng, bucket_start, product_id, score, signals)
     select u.cell_lat, u.cell_lng, u.bucket_start, u.product_id, u.score, u.signals
       from unnest($1::numeric[], $2::numeric[], $3::timestamptz[], $4::uuid[], $5::int[], $6::int[])
            as u(cell_lat, cell_lng, bucket_start, product_id, score, signals)
      where exists (select 1 from products p where p.id = u.product_id)
     on conflict (cell_lat, cell_lng, bucket_start, product_id)
     do update set score = trending_buckets.score + excluded.score,
                   signals = trending_buckets.signals + excluded.signals`,
    [
      rows.map((r) => r.cellLat),
      rows.map((r) => r.cellLng),
      rows.map((r) => new Date(r.bucket).toISOString()),
      rows.map((r) => r.productId),
      rows.map((r) => r.score),
      rows.map((r) => r.signals),
    ],
  );
  return rowCount ?? 0;
}

/** Buckets older than a few windows can never count again. */
export async function pruneTrending(db: Db, keepHours = 3) {
  const { rowCount } = await db.query(`delete from trending_buckets where bucket_start < now() - make_interval(hours => $1)`, [keepHours]);
  return rowCount ?? 0;
}

/** Products heating up in the shopper's area and the ones around it, in stock nearby, hottest first. */
export async function trendingNear(db: Db, lat: number, lng: number, limit: number) {
  const cell = cellOf(lat, lng);
  const { rows: heat } = await db.query<{ product_id: string; heat: number; signals: number }>(
    `select product_id,
            sum(score * power(0.5, extract(epoch from (now() - bucket_start)) / 60.0 / $4))::float8 as heat,
            sum(signals)::int as signals
       from trending_buckets
      where cell_lat between $1::numeric - $3::numeric and $1::numeric + $3::numeric
        and cell_lng between $2::numeric - $3::numeric and $2::numeric + $3::numeric
        and bucket_start > now() - make_interval(mins => $5)
      group by product_id
     having sum(signals) >= $6
      order by heat desc
      limit 100`,
    [cell.lat, cell.lng, CELL_DEGREES, HALF_LIFE_MINUTES, WINDOW_MINUTES, MIN_SIGNALS],
  );
  if (heat.length === 0) return { trending: [], windowMinutes: WINDOW_MINUTES };
  const { products } = await searchNearby(db, { lat, lng, limit: 200 });
  const nearby = new Map(products.filter((p) => p.stock > 0).map((p) => [p.id as string, p]));
  // Order only: the exact decayed score could be split back into individual views and purchases.
  const trending = heat
    .filter((h) => nearby.has(h.product_id))
    .slice(0, limit)
    .map((h) => nearby.get(h.product_id)!);
  return { trending, windowMinutes: WINDOW_MINUTES };
}
