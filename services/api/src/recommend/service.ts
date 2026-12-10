import type pg from 'pg';
import type { Db } from '../db/pool.js';
import { searchNearby, type NearbyOffer } from '../catalog/nearby.js';
import { priceBand, rank, type Candidate, type PriceStats } from './model.js';

/** Pairs grow with the square of the basket, so very large orders count only their first items. */
const MAX_ITEMS_PER_ORDER = 20;
/** Nearby in-stock products considered per request. */
const CANDIDATE_POOL = 200;
/** Recent purchases used as "bought together" anchors alongside the cart. */
const HISTORY_ANCHORS = 10;

/**
 * Folds one paid order into the recommender's counts. Called by the Kafka consumer inside the same
 * transaction as its inbox row, so a redelivered event is never counted twice.
 */
export async function recordPurchase(c: pg.PoolClient, orderId: string): Promise<boolean> {
  const { rows } = await c.query<{ customer_id: string; product_id: string; category_id: string; unit_price: string }>(
    `select o.customer_id, oi.product_id, p.category_id, oi.unit_price
       from orders o
       join order_items oi on oi.order_id = o.id
       join products p on p.id = oi.product_id
      where o.id = $1
      order by oi.line_total desc
      limit ${MAX_ITEMS_PER_ORDER}`,
    [orderId],
  );
  if (rows.length === 0) return false;
  const customer = rows[0]!.customer_id;
  const products = rows.map((r) => r.product_id);
  const categories = rows.map((r) => r.category_id);
  const logPrices = rows.map((r) => Math.log(Number(r.unit_price)));

  await c.query('update reco_totals set orders = orders + 1 where id');
  await c.query(
    `insert into reco_product_orders (product_id, orders) select unnest($1::uuid[]), 1
     on conflict (product_id) do update set orders = reco_product_orders.orders + 1`,
    [products],
  );
  await c.query(
    `insert into reco_customer_products (customer_id, product_id, purchases, last_purchased_at)
     select $1, unnest($2::uuid[]), 1, now()
     on conflict (customer_id, product_id) do update set
       purchases = reco_customer_products.purchases + 1, last_purchased_at = now()`,
    [customer, products],
  );
  await c.query(
    `insert into reco_customer_categories (customer_id, category_id, purchases)
     select $1, category_id, count(*) from unnest($2::text[]) as t(category_id) group by category_id
     on conflict (customer_id, category_id) do update set
       purchases = reco_customer_categories.purchases + excluded.purchases`,
    [customer, categories],
  );
  await c.query(
    `insert into reco_customer_price (customer_id, n, sum_log, sum_log_sq) values ($1, $2, $3, $4)
     on conflict (customer_id) do update set
       n = reco_customer_price.n + excluded.n,
       sum_log = reco_customer_price.sum_log + excluded.sum_log,
       sum_log_sq = reco_customer_price.sum_log_sq + excluded.sum_log_sq`,
    [customer, logPrices.length, sumOf(logPrices), sumOf(logPrices.map((x) => x * x))],
  );
  if (products.length > 1) {
    await c.query(
      `insert into reco_copurchase (product_a, product_b, orders)
       select a, b, 1 from unnest($1::uuid[]) a cross join unnest($1::uuid[]) b where a <> b
       on conflict (product_a, product_b) do update set orders = reco_copurchase.orders + 1`,
      [products],
    );
  }
  return true;
}

export interface RecommendRequest {
  customerId: string;
  lat: number;
  lng: number;
  /** Product ids in the customer's cart right now; the cart lives in the browser. */
  cart: string[];
  limit: number;
}

export type Recommendation = NearbyOffer & { reason: string };

/**
 * "Recommended for you" and "Buy again" for one customer at one delivery point. Only products a nearby
 * store has in stock are ever returned, the same rule as search.
 */
export async function recommend(db: Db, r: RecommendRequest) {
  const { products: nearby } = await searchNearby(db, { lat: r.lat, lng: r.lng, limit: CANDIDATE_POOL });
  const inStock = nearby.filter((p) => p.stock > 0);
  if (inStock.length === 0) return { recommended: [], buyAgain: [] };

  const cart = new Set(r.cart);
  const { rows: history } = await db.query<{ product_id: string; purchases: number }>(
    `select product_id, purchases from reco_customer_products where customer_id = $1
      order by last_purchased_at desc limit 100`,
    [r.customerId],
  );
  const bought = new Map(history.map((h) => [h.product_id, h.purchases]));
  const anchors = [...new Set([...r.cart, ...history.slice(0, HISTORY_ANCHORS).map((h) => h.product_id)])];
  const candidates = inStock.filter((p) => !cart.has(p.id) && !bought.has(p.id));
  const candidateIds = candidates.map((p) => p.id);

  const [own, global, categoryCount, ownPrice, popPrice, totals, orders, pairs] = await Promise.all([
    db.query<{ category_id: string; purchases: number }>(
      'select category_id, purchases from reco_customer_categories where customer_id = $1', [r.customerId]),
    db.query<{ category_id: string; purchases: number }>(
      'select category_id, sum(purchases)::int as purchases from reco_customer_categories group by category_id'),
    db.query<{ n: number }>('select count(*)::int as n from categories'),
    db.query<PriceStats>(
      'select n, sum_log as "sumLog", sum_log_sq as "sumLogSq" from reco_customer_price where customer_id = $1',
      [r.customerId]),
    db.query<PriceStats>(
      `select coalesce(sum(n), 0)::int as n, coalesce(sum(sum_log), 0)::float as "sumLog",
              coalesce(sum(sum_log_sq), 0)::float as "sumLogSq" from reco_customer_price`),
    db.query<{ orders: number }>('select orders from reco_totals'),
    db.query<{ product_id: string; orders: number }>(
      'select product_id, orders from reco_product_orders where product_id = any($1::uuid[])',
      [[...candidateIds, ...anchors]]),
    anchors.length
      ? db.query<{ product_a: string; product_b: string; orders: number }>(
          `select product_a, product_b, orders from reco_copurchase
            where product_a = any($1::uuid[]) and product_b = any($2::uuid[])`,
          [anchors, candidateIds])
      : Promise.resolve({ rows: [] as { product_a: string; product_b: string; orders: number }[] }),
  ]);

  const orderCount = new Map(orders.rows.map((o) => [o.product_id, o.orders]));
  const together = new Map(pairs.rows.map((p) => [`${p.product_a}:${p.product_b}`, p.orders]));
  const input = {
    categories: {
      customer: Object.fromEntries(own.rows.map((x) => [x.category_id, x.purchases])),
      global: Object.fromEntries(global.rows.map((x) => [x.category_id, x.purchases])),
      categoryCount: categoryCount.rows[0]?.n ?? 1,
    },
    band: priceBand(ownPrice.rows[0] ?? { n: 0, sumLog: 0, sumLogSq: 0 }, popPrice.rows[0] ?? { n: 0, sumLog: 0, sumLogSq: 0 }),
    totalOrders: totals.rows[0]?.orders ?? 0,
  };
  const scoring: Candidate[] = candidates.map((p) => ({
    productId: p.id,
    categoryId: String(p.categoryId),
    price: Number(p.price),
    orders: orderCount.get(p.id) ?? 0,
    // Only anchors that were actually bought with something count; an unseen anchor says nothing.
    withAnchors: anchors
      .filter((a) => (orderCount.get(a) ?? 0) > 0)
      .map((a) => ({ together: together.get(`${a}:${p.id}`) ?? 0, anchorOrders: orderCount.get(a) ?? 0 })),
  }));

  const byId = new Map(inStock.map((p) => [p.id, p]));
  const recommended = rank(scoring, input, r.limit).map((s) => ({ ...byId.get(s.productId)!, reason: s.reason }));
  const buyAgain = inStock
    .filter((p) => bought.has(p.id) && !cart.has(p.id))
    .sort((a, b) => (bought.get(b.id) ?? 0) - (bought.get(a.id) ?? 0))
    .slice(0, 6)
    .map((p) => ({ ...p, reason: 'buy_again' }));
  return { recommended, buyAgain };
}

const sumOf = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
