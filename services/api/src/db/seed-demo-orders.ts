import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { priceOrder } from '../orders/pricing.js';
import { recordPurchase } from '../recommend/service.js';
import { pool, withTransaction } from './pool.js';

// Delivered order history for a fresh stack, so "Recommended for you" and "Buy again" have something
// to learn from in a demo. Demo shoppers follow a few buying habits (a robotics builder, a sensor
// tinkerer...), which gives the recommender real co-purchase patterns instead of noise.
//
// Each order is folded into the recommender's counts directly. No outbox event is written, so the
// Kafka consumer never counts it a second time. Safe to run again: orders are keyed by idempotency key.

const SHOPPERS = 24;
const ORDERS_PER_SHOPPER = 5;

/** A buying habit: the categories its baskets come from, most likely first. */
const HABITS: string[][] = [
  ['dev-boards', 'sensors', 'accessories'],
  ['motors', 'power', 'mechanical'],
  ['sensors', 'dev-boards', 'power'],
  ['mechanical', 'motors', 'accessories'],
];

/** Deterministic, so every demo stack gets the same history and the same screenshots. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Offer {
  productId: string;
  categoryId: string;
  name: string;
  sku: string;
  imageUrl: string | null;
  price: number;
}

interface Store {
  id: string;
  lat: number;
  lng: number;
}

async function placeDeliveredOrder(
  c: pg.PoolClient,
  customerId: string,
  key: string,
  store: Store,
  lines: { offer: Offer; quantity: number }[],
  daysAgo: number,
): Promise<boolean> {
  const priced = priceOrder(lines.map((l) => ({ unitPrice: l.offer.price, quantity: l.quantity })), 1.5);
  const at = `now() - make_interval(days => ${daysAgo})`;
  const { rows } = await c.query<{ id: string }>(
    `insert into orders (customer_id, store_id, status, items_total, delivery_fee, platform_fee, grand_total,
                         delivery_address, delivery_lat, delivery_lng, distance_km, eta_minutes, idempotency_key,
                         placed_at, accepted_at, delivered_at, created_at)
     values ($1, $2, 'delivered', $3, $4, $5, $6, $7, $8, $9, 1.5, 18, $10, ${at}, ${at}, ${at}, ${at})
     on conflict (customer_id, idempotency_key) do nothing
     returning id`,
    [customerId, store.id, priced.itemsTotal, priced.deliveryFee, priced.platformFee, priced.grandTotal,
      { line1: 'Demo address', city: 'Demo', pincode: '000000' }, store.lat + 0.004, store.lng + 0.004, key],
  );
  const orderId = rows[0]?.id;
  if (!orderId) return false;
  for (const { offer, quantity } of lines) {
    await c.query(
      `insert into order_items (order_id, product_id, name, sku, image_url, unit_price, quantity, line_total)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [orderId, offer.productId, offer.name, offer.sku, offer.imageUrl, offer.price, quantity, offer.price * quantity],
    );
  }
  await recordPurchase(c, orderId);
  return true;
}

function basket(rand: () => number, habit: string[], byCategory: Map<string, Offer[]>, all: Offer[]) {
  const picked = new Map<string, Offer>();
  const size = 2 + Math.floor(rand() * 3);
  for (let i = 0; i < size; i++) {
    // Mostly the habit's first category, sometimes the next ones, now and then anything at all.
    const roll = rand();
    const category = roll < 0.45 ? habit[0] : roll < 0.75 ? habit[1] : roll < 0.92 ? habit[2] : null;
    const pool_ = (category && byCategory.get(category)) || all;
    // Each habit favours the first few products of a category, so the same pairs recur across shoppers.
    const offer = pool_[Math.floor(rand() ** 2 * Math.min(pool_.length, 6))];
    if (offer) picked.set(offer.productId, offer);
  }
  return [...picked.values()].map((offer) => ({ offer, quantity: 1 + Math.floor(rand() * 2) }));
}

export async function seedDemoOrders(opts: { demoEmail?: string | null } = {}) {
  if (config.isProd && process.env.FORCE_SEED !== 'true') throw new Error('Refusing to seed demo orders in production');

  return withTransaction(async (c) => {
    const { rows: stores } = await c.query<Store>(
      `select id, latitude as lat, longitude as lng from stores
        where owner_id like 'seed-vendor-%' and status = 'approved' order by owner_id`,
    );
    if (stores.length === 0) throw new Error('No demo stores: run the catalog seed first');

    let placed = 0;
    const shoppers: { id: string; habit: number; orders: number }[] = [];
    for (let i = 0; i < SHOPPERS; i++) {
      const id = `seed-shopper-${String(i + 1).padStart(2, '0')}`;
      await c.query(
        `insert into users (id, email, full_name, role) values ($1, $2, $3, 'customer') on conflict (id) do nothing`,
        [id, `${id}@seed.local`, `Demo shopper ${i + 1}`],
      );
      shoppers.push({ id, habit: i % HABITS.length, orders: ORDERS_PER_SHOPPER });
    }
    // The account used in the demo gets a short history of its own, so its shelves are personal.
    if (opts.demoEmail) {
      const { rows } = await c.query<{ id: string }>('select id from users where lower(email) = lower($1)', [opts.demoEmail]);
      if (rows[0]) shoppers.push({ id: rows[0].id, habit: 0, orders: 4 });
      else logger.warn({ email: opts.demoEmail }, 'demo account not found; sign in once on the storefront, then run this again');
    }

    for (const [n, shopper] of shoppers.entries()) {
      const store = stores[n % stores.length]!;
      const { rows: offers } = await c.query<Offer>(
        `select p.id as "productId", p.category_id as "categoryId", p.name, p.sku, p.image_url as "imageUrl", i.price::float as price
           from inventory i join products p on p.id = i.product_id
          where i.store_id = $1 and i.is_listed and p.is_active
          order by p.sku`,
        [store.id],
      );
      if (offers.length === 0) continue;
      const byCategory = new Map<string, Offer[]>();
      for (const o of offers) byCategory.set(o.categoryId, [...(byCategory.get(o.categoryId) ?? []), o]);

      const rand = random(1000 + n);
      for (let k = 0; k < shopper.orders; k++) {
        const lines = basket(rand, HABITS[shopper.habit]!, byCategory, offers);
        if (lines.length === 0) continue;
        if (await placeDeliveredOrder(c, shopper.id, `seed-demo-${k}`, store, lines, 3 + k * 6)) placed++;
      }
    }
    logger.info({ shoppers: shoppers.length, placed }, 'demo orders seeded');
    return placed;
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  seedDemoOrders({ demoEmail: process.env.DEMO_EMAIL || null })
    .then(() => pool.end())
    .catch((err) => {
      logger.error({ err }, 'demo order seed failed');
      process.exit(1);
    });
}
