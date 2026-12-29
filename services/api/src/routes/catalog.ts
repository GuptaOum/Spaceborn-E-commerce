import { Router, type Request } from 'express';
import { z } from 'zod';
import { currentUser, optionalAuth, requireAuth } from '../auth.js';
import { cacheGet, cacheSet, catalogGeneration } from '../cache.js';
import { and, desc, eq, or, sql } from 'drizzle-orm';
import { withActor } from '../db/actor.js';
import { db, ormFor } from '../db/orm.js';
import { pool } from '../db/pool.js';
import { categories, orderItems, orders, productReviews, products, users } from '../db/schema.js';
import { badRequest, notFound, parse } from '../errors.js';
import { countNearbyStores, NEARBY_CTE, nearbyProduct, searchNearby, shownKm, shownStock, withEta } from '../catalog/nearby.js';
import { pipeImage } from '../catalog/submissions.js';
import { distanceSql } from '../lib/geo.js';
import { storage } from '../storage.js';
import { listCategories, liveSettings } from '../storefront/service.js';
import { LAT_WINDOW, resolveCart } from '../orders/fulfilment.js';
import { etaMinutes, MAX_ITEMS_PER_LINE } from '../orders/pricing.js';
import { latitude, longitude, pagination, uuid } from './schemas.js';
import { productViewEvent, trendingNear } from '../catalog/trending.js';
import { publishInBackground, TOPICS } from '../streams/kafka.js';
import { clientKey, isInternalCall, isLoadTest, limitRequests } from '../lib/guestLimit.js';
import { consume } from '../lib/rateLimit.js';
import { logger } from '../logger.js';

export const catalogRouter = Router();

// Anonymous routes that cost real work per request: a search embeds the query with Bedrock and ranks
// all nearby inventory; browse, product and cart-preview reads each run several nearby queries.
// A load test may skip these limits, except on text search, which pays for an embedding each time.
const isSearch = (req: Request) => Boolean(req.query.q) || (req.query.maxPrice !== undefined && !isLoadTest(req));
const searchLimit = limitRequests(
  [
    { name: 'search1m', seconds: 60, max: 30 },
    { name: 'search1h', seconds: 3600, max: 300 },
  ],
  isSearch,
);
const readLimit = limitRequests([{ name: 'catalog1m', seconds: 60, max: 120 }], (req) => !isLoadTest(req));

// One trending signal per viewer and product every 10 minutes, and at most 60 per viewer an hour, so
// reloading a page (or scripting it) neither floods Kafka nor pads the trending privacy threshold.
async function recordView(req: Parameters<typeof clientKey>[0], productId: string, lat: number, lng: number) {
  if (!isInternalCall(req)) {
    const viewer = clientKey(req);
    const repeat = await consume(`${viewer}:${productId}`, [{ name: 'pview', seconds: 600, max: 1 }]);
    if (!repeat.allowed) return;
    const budget = await consume(viewer, [{ name: 'pviews1h', seconds: 3600, max: 60 }]);
    if (!budget.allowed) return;
  }
  publishInBackground(TOPICS.activity, productViewEvent(productId, lat, lng));
}

catalogRouter.get('/categories', async (_req, res) => {
  const key = `categories:${await catalogGeneration()}`;
  const hit = await cacheGet<{ categories: unknown[] }>(key);
  if (hit) {
    res.json(hit);
    return;
  }
  const rows = await db
    .select({ id: categories.id, name: categories.name, isVisible: categories.isVisible })
    .from(categories)
    .orderBy(categories.sortOrder, categories.name);
  const body = { categories: rows };
  await cacheSet(key, body, 600);
  res.json(body);
});

/** Everything the storefront needs to lay itself out: the published look and the visible shelf. */
catalogRouter.get('/storefront', async (_req, res) => {
  const key = `storefront:${await catalogGeneration()}`;
  const hit = await cacheGet<Record<string, unknown>>(key);
  if (hit) {
    res.json(hit);
    return;
  }
  const [{ settings, version }, categories] = await Promise.all([liveSettings(), listCategories(pool, { visibleOnly: true })]);
  const body = {
    settings,
    version: version?.id ?? null,
    categories: categories.map(({ id, name, icon, description }) => ({ id, name, icon, description })),
  };
  await cacheSet(key, body, 300);
  res.json(body);
});

catalogRouter.get('/catalog/products', readLimit, searchLimit, async (req, res) => {
  const q = parse(
    pagination.extend({
      lat: latitude,
      lng: longitude,
      category: z.string().max(60).optional(),
      q: z.string().trim().max(80).optional(),
      maxPrice: z.coerce.number().positive().max(10_000_000).optional(),
    }),
    req.query,
  );
  const rawQuery = q.q?.trim() || null;
  // Search embeddings change per query, so only the plain browse is cached. Stock edits, orders and
  // store changes bump the generation; the TTL is only a backstop. Three decimals is about 110 m,
  // close enough that two customers sharing a page also share the same set of nearby shops.
  const cacheKey = rawQuery || q.maxPrice !== undefined
    ? null
    : `products:${await catalogGeneration()}:${q.lat.toFixed(3)}:${q.lng.toFixed(3)}:${q.category ?? ''}:${q.limit}:${q.offset}`;
  if (cacheKey) {
    const hit = await cacheGet<Record<string, unknown>>(cacheKey);
    if (hit) {
      res.json(hit);
      return;
    }
  }
  const { products, searchMode, correctedQuery } = await searchNearby(pool, {
    lat: q.lat,
    lng: q.lng,
    query: rawQuery,
    category: q.category,
    maxPrice: q.maxPrice,
    limit: q.limit,
    offset: q.offset,
  });
  const nearbyStores = await countNearbyStores(pool, q.lat, q.lng);
  const body = { products, nearbyStores, serviceable: nearbyStores > 0, searchMode, correctedQuery };
  if (cacheKey) await cacheSet(cacheKey, body, 45);
  res.json(body);
});

// What shoppers in this area opened and bought in the last hour, in stock nearby, hottest first.
// Counted by the trending Kafka consumer group; cached briefly per area because it moves slowly.
catalogRouter.get('/catalog/trending', async (req, res) => {
  const q = parse(z.object({ lat: latitude, lng: longitude, limit: z.coerce.number().int().min(1).max(24).default(12) }), req.query);
  const cacheKey = `trending:${await catalogGeneration()}:${q.lat.toFixed(2)}:${q.lng.toFixed(2)}:${q.limit}`;
  const hit = await cacheGet<Record<string, unknown>>(cacheKey);
  if (hit) {
    res.json(hit);
    return;
  }
  const body = await trendingNear(pool, q.lat, q.lng, q.limit);
  await cacheSet(cacheKey, body, 60);
  res.json(body);
});

catalogRouter.get('/catalog/products/:productId/image', async (req, res) => {
  const productId = parse(uuid, req.params.productId);
  const [product] = await db
    .select({ imageKey: products.imageKey })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.isActive, true)));
  if (!product?.imageKey) throw notFound('Image not found');
  pipeImage(res, { key: product.imageKey, stream: await storage.get(product.imageKey) }, 'public');
});

catalogRouter.get('/catalog/products/:productId', readLimit, async (req, res) => {
  const productId = parse(uuid, req.params.productId);
  const q = parse(z.object({ lat: latitude, lng: longitude }), req.query);
  const product = await nearbyProduct(pool, q.lat, q.lng, productId);
  if (!product) throw notFound('This product is not available near you');
  // One anonymous "viewed here" signal for Trending near you: the product and a ~11 km area, no
  // user. Sent after the response path, and dropped rather than slowing the page if Kafka is down.
  recordView(req, productId, q.lat, q.lng).catch((err) => logger.warn({ err }, 'product view not recorded'));
  // Anonymous per-shop offers: price, stock and ETA only, so the page can explain a spill-over
  // price without ever naming the shop.
  const offers = await pool.query(
    `with ${NEARBY_CTE}
     select ${shownKm('n.km')} as "distanceKm", i.price, ${shownStock('i.stock')} as stock, n.avg_prep_minutes as "prepMinutes"
       from inventory i join nearby n on n.id = i.store_id
      where i.product_id = $3 and i.is_listed
      order by (i.stock > 0) desc, n.km asc`,
    [q.lat, q.lng, productId],
  );
  res.json({ product, offers: offers.rows.map(withEta) });
});

async function resolveProductDbId(identifier: string): Promise<{ id: string; sku: string; name: string } | null> {
  const fields = { id: products.id, sku: products.sku, name: products.name };
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);
  if (isUuid) {
    const [byId] = await db.select(fields).from(products).where(eq(products.id, identifier)).limit(1);
    if (byId) return byId;
  }
  const [bySku] = await db
    .select(fields)
    .from(products)
    .where(or(eq(products.sku, identifier), eq(sql`lower(${products.sku})`, identifier.toLowerCase())))
    .limit(1);
  return bySku ?? null;
}

/** The customer's most recent delivered order containing this product: only buyers may review it. */
async function latestDeliveredOrder(product: { id: string; sku: string }, customerId: string) {
  const [order] = await withActor({ role: 'customer', uid: customerId }, (c) => ormFor(c)
    .select({ orderNumber: orders.orderNumber })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(
      and(
        or(eq(orderItems.productId, product.id), eq(orderItems.sku, product.sku)),
        eq(orders.customerId, customerId),
        eq(orders.status, 'delivered'),
      ),
    )
    .orderBy(desc(orders.createdAt))
    .limit(1));
  return order ?? null;
}

catalogRouter.get('/catalog/products/:productId/reviews', optionalAuth, async (req, res) => {
  const rawId = String(req.params.productId);
  const resolved = await resolveProductDbId(rawId);
  if (!resolved) {
    return res.json({ reviews: [], canReview: false, hasPurchased: false });
  }

  const rows = await db
    .select({
      id: productReviews.id,
      rating: productReviews.rating,
      title: productReviews.title,
      content: productReviews.content,
      createdAt: productReviews.createdAt,
      authorName: sql<string>`coalesce(${users.fullName}, 'Verified Purchaser')`,
      userId: productReviews.userId,
    })
    .from(productReviews)
    .innerJoin(users, eq(users.id, productReviews.userId))
    .where(eq(productReviews.productId, resolved.id))
    .orderBy(desc(productReviews.createdAt));

  let canReview = false;
  let hasPurchased = false;
  let eligibleOrderNumber: number | null = null;
  let userReview: { rating: number; title: string | null; content: string } | null = null;

  if (req.user) {
    const delivered = await latestDeliveredOrder(resolved, req.user.uid);
    if (delivered) {
      hasPurchased = true;
      canReview = true;
      eligibleOrderNumber = delivered.orderNumber;
    }

    const existing = rows.find((r) => r.userId === req.user?.uid);
    if (existing) {
      userReview = {
        rating: existing.rating,
        title: existing.title,
        content: existing.content,
      };
    }
  }

  res.json({
    reviews: rows.map(({ userId: _uid, ...r }) => r),
    canReview,
    hasPurchased,
    eligibleOrderNumber,
    userReview,
  });
});

catalogRouter.post('/catalog/products/:productId/reviews', requireAuth, async (req, res) => {
  const rawId = String(req.params.productId);
  const resolved = await resolveProductDbId(rawId);
  if (!resolved) {
    throw badRequest('Product not found in catalog');
  }
  const user = currentUser(req);
  const body = parse(
    z.object({
      rating: z.number().int().min(1).max(5),
      title: z.string().trim().max(200).optional(),
      content: z.string().trim().min(2, 'Review content is required').max(2000),
    }),
    req.body
  );

  // STRICT VERIFICATION: ONLY allow rating if the customer has bought and received the item!
  const delivered = await latestDeliveredOrder(resolved, user.uid);
  if (!delivered) {
    throw badRequest('You can only rate or review items that have been delivered to you in your order history.');
  }

  await db
    .insert(productReviews)
    .values({ productId: resolved.id, userId: user.uid, rating: body.rating, title: body.title || null, content: body.content })
    .onConflictDoUpdate({
      target: [productReviews.productId, productReviews.userId],
      set: {
        rating: sql`excluded.rating`,
        title: sql`excluded.title`,
        content: sql`excluded.content`,
        updatedAt: sql`now()`,
      },
    });

  res.json({ success: true, orderNumber: delivered.orderNumber });
});
// Cart preview: which store would fulfil these items from this location, and what it costs.
catalogRouter.post('/catalog/resolve', readLimit, optionalAuth, async (req, res) => {
  const body = parse(
    z.object({
      lat: latitude,
      lng: longitude,
      items: z.array(z.object({ productId: uuid, quantity: z.number().int().min(1).max(MAX_ITEMS_PER_LINE) })).min(1).max(40),
    }),
    req.body,
  );
  const quantities = new Map<string, number>();
  for (const { productId, quantity } of body.items) quantities.set(productId, (quantities.get(productId) ?? 0) + quantity);
  const resolution = await resolveCart(pool, body.lat, body.lng, quantities);
  const km = (d: number) => Math.ceil(d * 2) / 2;
  // Which shop packs the cart, and where it is, is shown to signed-in shoppers only. A guest sees the
  // split and the timing, so the cart cannot be used to map shops and their stock anonymously.
  const signedIn = Boolean(req.user);
  res.json({
    ...resolution,
    store: resolution.store ? { distanceKm: km(resolution.store.distanceKm), etaMinutes: resolution.store.etaMinutes } : null,
    dispatches: resolution.dispatches.map((d) =>
      signedIn
        ? { ...d, distanceKm: km(d.distanceKm) }
        : { storeName: '', addressLine: '', city: d.city, pincode: '', distanceKm: km(d.distanceKm), etaMinutes: d.etaMinutes, items: d.items },
    ),
  });
});

catalogRouter.get('/stores/nearby', async (req, res) => {
  const q = parse(z.object({ lat: latitude, lng: longitude }), req.query);
  const cacheKey = `nearby:${await catalogGeneration()}:${q.lat.toFixed(3)}:${q.lng.toFixed(3)}`;
  const hit = await cacheGet<Record<string, unknown>>(cacheKey);
  if (hit) {
    res.json(hit);
    return;
  }
  // Service coverage only: how many shops reach this point and how fast. No names or addresses.
  const { rows } = await pool.query(
    `select s.avg_prep_minutes as "prepMinutes", d.km as "distanceKm"
       from stores s
       cross join lateral (select ${distanceSql('$1', '$2')} as km) d
      where s.status = 'approved' and s.is_online
        and s.latitude between $1 - ${LAT_WINDOW} and $1 + ${LAT_WINDOW}
        and d.km <= s.delivery_radius_km
      order by d.km
      limit 10`,
    [q.lat, q.lng],
  );
  const stores = rows.map((s) => ({
    ...s,
    distanceKm: Math.round(s.distanceKm * 10) / 10,
    etaMinutes: etaMinutes(s.prepMinutes, s.distanceKm),
  }));
  const body = { stores, serviceable: stores.length > 0 };
  await cacheSet(cacheKey, body, 45);
  res.json(body);
});

// There is deliberately no per-store shelf endpoint: customers browse one pooled catalog and the
// shop behind a listing is not public. Vendors see their own shelf under /vendor, admins under /admin.


