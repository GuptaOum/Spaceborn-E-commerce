import { and, asc, eq, gt, ilike, inArray, notExists, or, sql, type SQL } from 'drizzle-orm';
import { withActor } from '../db/actor.js';
import { db, ormFor } from '../db/orm.js';
import { pool } from '../db/pool.js';
import { fabJobs, inventory, orderItems, orders, products, serviceListings, storeMessages, stores } from '../db/schema.js';
import { distanceSql } from '../lib/geo.js';
import { HOLDS_STOCK } from '../orders/status.js';

// Data access for the Seller Hub. Routes in routes/vendor.ts validate input and decide what to
// say; everything that touches the database for a vendor's own store lives here.

export const storeFields = {
  id: stores.id,
  name: stores.name,
  phone: stores.phone,
  gstin: stores.gstin,
  addressLine: stores.addressLine,
  city: stores.city,
  pincode: stores.pincode,
  latitude: stores.latitude,
  longitude: stores.longitude,
  deliveryRadiusKm: stores.deliveryRadiusKm,
  prepMinutes: stores.avgPrepMinutes,
  status: stores.status,
  isOnline: stores.isOnline,
  reviewNote: stores.reviewNote,
  createdAt: stores.createdAt,
};

/** Same shape as fabrication's LISTING_COLUMNS, so customer and vendor screens read one format. */
export const listingFields = {
  id: serviceListings.id,
  storeId: serviceListings.storeId,
  kind: serviceListings.kind,
  title: serviceListings.title,
  description: serviceListings.description,
  materials: serviceListings.materials,
  maxXmm: serviceListings.maxXmm,
  maxYmm: serviceListings.maxYmm,
  maxZmm: serviceListings.maxZmm,
  startingPrice: serviceListings.startingPrice,
  turnaroundHours: serviceListings.turnaroundHours,
  status: serviceListings.status,
  reviewNote: serviceListings.reviewNote,
  isActive: serviceListings.isActive,
  createdAt: serviceListings.createdAt,
};

const messageFields = {
  id: storeMessages.id,
  senderRole: storeMessages.senderRole,
  body: storeMessages.body,
  createdAt: storeMessages.createdAt,
};

const productImageUrl = sql<string | null>`case when ${products.imageKey} is not null
  then '/v1/catalog/products/' || ${products.id}::text || '/image' else ${products.imageUrl} end`;

// ---- Store ----------------------------------------------------------------------------------

export async function getOwnStore(ownerId: string) {
  const [store] = await db.select(storeFields).from(stores).where(eq(stores.ownerId, ownerId));
  return store ?? null;
}

export interface StoreApplication {
  name: string;
  phone: string;
  gstin?: string;
  addressLine: string;
  city: string;
  pincode: string;
  latitude: number;
  longitude: number;
  deliveryRadiusKm: number;
}

/** A first application, or a fresh one after a rejection. Returns null when one is already open or approved. */
export async function applyForStore(ownerId: string, a: StoreApplication) {
  const values = {
    name: a.name,
    phone: a.phone,
    gstin: a.gstin ?? null,
    addressLine: a.addressLine,
    city: a.city,
    pincode: a.pincode,
    latitude: a.latitude,
    longitude: a.longitude,
    deliveryRadiusKm: a.deliveryRadiusKm,
  };
  const [store] = await db
    .insert(stores)
    .values({ ownerId, status: 'pending', ...values })
    .onConflictDoUpdate({
      target: stores.ownerId,
      set: { ...values, status: 'pending', reviewNote: null },
      setWhere: eq(stores.status, 'rejected'),
    })
    .returning(storeFields);
  return store ?? null;
}

export async function approvedStoreIdFor(ownerId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: stores.id })
    .from(stores)
    .where(and(eq(stores.ownerId, ownerId), eq(stores.status, 'approved')));
  return row?.id ?? null;
}

export async function updateStoreSettings(
  storeId: string,
  patch: { isOnline?: boolean; deliveryRadiusKm?: number; prepMinutes?: number; phone?: string },
) {
  const set = {
    ...(patch.isOnline !== undefined && { isOnline: patch.isOnline }),
    ...(patch.deliveryRadiusKm !== undefined && { deliveryRadiusKm: patch.deliveryRadiusKm }),
    ...(patch.prepMinutes !== undefined && { avgPrepMinutes: patch.prepMinutes }),
    ...(patch.phone !== undefined && { phone: patch.phone }),
  };
  if (Object.keys(set).length === 0) {
    const [store] = await db.select(storeFields).from(stores).where(eq(stores.id, storeId));
    return store;
  }
  const [store] = await db.update(stores).set(set).where(eq(stores.id, storeId)).returning(storeFields);
  return store;
}

/** Runs a Seller Hub query as the store, so order rows are limited to its own (migration 018). */
const asStore = <T>(storeId: string, fn: (orm: ReturnType<typeof ormFor>) => Promise<T>) =>
  withActor({ role: 'vendor', uid: null, storeId }, (c) => fn(ormFor(c)));

export async function storeSummary(storeId: string) {
  const deliveredToday = sql`${orders.status} = 'delivered' and ${orders.deliveredAt} >= date_trunc('day', now())`;
  const [row] = await asStore(storeId, (db) => db
    .select({
      awaitingAcceptance: sql<number>`count(*) filter (where ${orders.status} = 'placed')`.mapWith(Number),
      inProgress: sql<number>`count(*) filter (where ${inArray(orders.status, ['accepted', 'packing', 'ready_for_pickup', 'out_for_delivery'])})`.mapWith(Number),
      deliveredToday: sql<number>`count(*) filter (where ${deliveredToday})`.mapWith(Number),
      revenueToday: sql<number>`coalesce(sum(${orders.itemsTotal}) filter (where ${deliveredToday}), 0)`.mapWith(Number),
      lowStock: sql<number>`(select count(*) from ${inventory}
        where ${inventory.storeId} = ${storeId} and ${inventory.isListed} and ${inventory.stock} <= 5)`.mapWith(Number),
      fabQuotesPending: sql<number>`(select count(*) from ${fabJobs}
        where ${fabJobs.storeId} = ${storeId} and ${fabJobs.status} = 'submitted')`.mapWith(Number),
      fabInProgress: sql<number>`(select count(*) from ${fabJobs}
        where ${fabJobs.storeId} = ${storeId} and ${fabJobs.status} in ('in_production', 'ready', 'out_for_delivery'))`.mapWith(Number),
    })
    .from(orders)
    .where(eq(orders.storeId, storeId)));
  return row!;
}

// ---- Inventory ------------------------------------------------------------------------------

const matches = (search: string | null): SQL | undefined =>
  search ? or(ilike(products.name, search), ilike(products.sku, search)) : undefined;

/** Units of this row in orders with the given statuses, as a correlated subquery. */
const unitsIn = (statusFilter: SQL) => sql<number>`(select coalesce(sum(${orderItems.quantity}), 0)::int
    from ${orderItems} join ${orders} on ${orders.id} = ${orderItems.orderId}
   where ${orderItems.productId} = ${inventory.productId} and ${orders.storeId} = ${inventory.storeId}
     and ${statusFilter})`;

export async function listInventory(storeId: string, search: string | null, limit: number, offset: number) {
  return asStore(storeId, (db) => db
    .select({
      productId: products.id,
      sku: products.sku,
      name: products.name,
      mrp: products.mrp,
      categoryId: products.categoryId,
      imageUrl: productImageUrl,
      price: inventory.price,
      stock: inventory.stock,
      isListed: inventory.isListed,
      updatedAt: inventory.updatedAt,
      holdKind: inventory.holdKind,
      holdReason: inventory.holdReason,
      unitsSold: unitsIn(sql`${orders.status} not in ('pending_payment', 'cancelled', 'expired')`),
      unitsHeld: unitsIn(sql`${orders.status} = 'pending_payment'`),
    })
    .from(inventory)
    .innerJoin(products, eq(products.id, inventory.productId))
    .where(and(eq(inventory.storeId, storeId), matches(search)))
    .orderBy(asc(inventory.stock), asc(products.name))
    .limit(limit)
    .offset(offset));
}

/** Active catalog products this store does not stock yet. */
export async function listAddableProducts(storeId: string, search: string | null, limit: number, offset: number) {
  return db
    .select({
      productId: products.id,
      sku: products.sku,
      name: products.name,
      mrp: products.mrp,
      categoryId: products.categoryId,
      imageUrl: productImageUrl,
    })
    .from(products)
    .where(
      and(
        eq(products.isActive, true),
        notExists(
          db
            .select({ one: sql`1` })
            .from(inventory)
            .where(and(eq(inventory.storeId, storeId), eq(inventory.productId, products.id))),
        ),
        matches(search),
      ),
    )
    .orderBy(asc(products.name))
    .limit(limit)
    .offset(offset);
}

export async function activeProductMrp(productId: string): Promise<number | null> {
  const [row] = await db
    .select({ mrp: products.mrp })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.isActive, true)));
  return row?.mrp ?? null;
}

export async function getInventoryRow(storeId: string, productId: string) {
  const [row] = await db
    .select({ stock: inventory.stock, price: inventory.price, holdKind: inventory.holdKind })
    .from(inventory)
    .where(and(eq(inventory.storeId, storeId), eq(inventory.productId, productId)));
  return row ?? null;
}

const inventoryResult = {
  productId: inventory.productId,
  price: inventory.price,
  stock: inventory.stock,
  isListed: inventory.isListed,
};

/**
 * Change an existing row. Stock is either a delta, or an absolute value that only applies while
 * the row still holds `expectedStock`, so a sale in between is never overwritten. Returns null
 * when that guard fails.
 */
export async function updateInventoryRow(
  storeId: string,
  productId: string,
  change: {
    price?: number;
    stock?: number;
    stockDelta?: number;
    expectedStock?: number;
    isListed: boolean | null;
    liftHold: boolean;
    /** The hold the caller decided from. An admin hold placed since then makes this update match nothing. */
    expectedHold: string | null;
  },
) {
  const stock =
    change.stock !== undefined
      ? sql`${change.stock}::int`
      : change.stockDelta !== undefined
        ? sql`greatest(0, ${inventory.stock} + ${change.stockDelta}::int)`
        : undefined;
  const [row] = await db
    .update(inventory)
    .set({
      ...(change.price !== undefined && { price: change.price }),
      ...(stock && { stock }),
      ...(change.isListed !== null && { isListed: change.isListed }),
      ...(change.liftHold && { holdKind: null, holdReason: null, heldAt: null }),
      // Keeps the statement valid when nothing else changes, as the coalesce-everything SQL did.
      updatedAt: sql`${inventory.updatedAt}`,
    })
    .where(
      and(
        eq(inventory.storeId, storeId),
        eq(inventory.productId, productId),
        change.stock !== undefined ? eq(inventory.stock, change.expectedStock!) : undefined,
        sql`${inventory.holdKind} is not distinct from ${change.expectedHold}`,
      ),
    )
    .returning({ ...inventoryResult, holdKind: inventory.holdKind });
  return row ?? null;
}

export async function insertInventoryRow(storeId: string, productId: string, price: number, stock: number, isListed: boolean) {
  const [row] = await db
    .insert(inventory)
    .values({ storeId, productId, price, stock, isListed })
    .onConflictDoUpdate({
      target: [inventory.storeId, inventory.productId],
      set: { price, stock, isListed },
    })
    .returning(inventoryResult);
  return row ?? null;
}

/** Units of this product in the store's open orders, which still count against the row. */
export async function unitsInOpenOrders(storeId: string, productId: string): Promise<number> {
  const [row] = await asStore(storeId, (db) => db
    .select({ n: sql<number>`count(*)::int` })
    .from(orderItems)
    .innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(and(eq(orders.storeId, storeId), eq(orderItems.productId, productId), inArray(orders.status, [...HOLDS_STOCK]))));
  return row?.n ?? 0;
}

/** Deletes the row unless an admin hold is on it. Returns whether a row was deleted. */
export async function deleteInventoryRow(storeId: string, productId: string): Promise<boolean> {
  const deleted = await db
    .delete(inventory)
    .where(and(eq(inventory.storeId, storeId), eq(inventory.productId, productId), sql`${inventory.holdKind} is distinct from 'admin'`))
    .returning({ productId: inventory.productId });
  return deleted.length > 0;
}

export async function inventoryRowExists(storeId: string, productId: string): Promise<boolean> {
  return (await getInventoryRow(storeId, productId)) !== null;
}

// ---- Fabrication services -------------------------------------------------------------------

export async function listOwnServices(storeId: string) {
  return db.select(listingFields).from(serviceListings).where(eq(serviceListings.storeId, storeId)).orderBy(asc(serviceListings.kind));
}

export interface ListingInput {
  kind: string;
  title: string;
  description: string;
  materials: string[];
  maxXmm: number;
  maxYmm: number;
  maxZmm: number;
  startingPrice: number;
  turnaroundHours: number;
}

/** Creating or changing an offer always goes back to review. Returns null for a suspended listing. */
export async function upsertService(storeId: string, input: ListingInput) {
  const { kind, ...details } = input;
  const [listing] = await db
    .insert(serviceListings)
    .values({ storeId, kind, status: 'pending', ...details })
    .onConflictDoUpdate({
      target: [serviceListings.storeId, serviceListings.kind],
      set: { ...details, status: 'pending', reviewNote: null },
      setWhere: inArray(serviceListings.status, ['pending', 'approved', 'rejected']),
    })
    .returning(listingFields);
  return listing ?? null;
}

export async function setServiceActive(storeId: string, id: string, isActive: boolean) {
  const [listing] = await db
    .update(serviceListings)
    .set({ isActive })
    .where(and(eq(serviceListings.id, id), eq(serviceListings.storeId, storeId)))
    .returning(listingFields);
  return listing ?? null;
}

// ---- Demand and messages --------------------------------------------------------------------

/** What customers near the shop asked the copilot for and could not get. The distance maths stays in SQL. */
// A query reaches vendors only once this many different people asked for it nearby, so no single
// customer's words are shown to shops.
const DEMAND_MIN_REQUESTERS = 3;

export async function demandNearStore(storeId: string) {
  const [store] = await db
    .select({
      latitude: stores.latitude,
      longitude: stores.longitude,
      radius: sql<number>`${stores.deliveryRadiusKm}::float8`.mapWith(Number),
    })
    .from(stores)
    .where(eq(stores.id, storeId));
  if (!store || store.latitude == null || store.longitude == null) {
    return { signals: [], radiusKm: store?.radius ?? 0, center: null };
  }
  const radiusKm = store.radius || 0;
  const { rows } = await pool.query(
    `select s.query, s.area_label as "areaLabel", s.area_lat::float8 as lat, s.area_lng::float8 as lng, s.misses,
            s.last_seen as "lastSeen", round(d.km::numeric, 1)::float8 as "distanceKm"
       from (select *, area_lat::float8 as latitude, area_lng::float8 as longitude from ai_demand_signals) s
      cross join lateral (select ${distanceSql('$1::float8', '$2::float8')} as km) d
      where s.last_seen >= now() - interval '30 days'
        and s.requesters >= ${DEMAND_MIN_REQUESTERS}
        and d.km <= $3::float8
      order by s.misses desc, s.last_seen desc
      limit 60`,
    [store.latitude, store.longitude, radiusKm],
  );
  return { signals: rows, radiusKm, center: { lat: store.latitude, lng: store.longitude } };
}

export async function listStoreMessages(storeId: string, afterId: number) {
  return db
    .select(messageFields)
    .from(storeMessages)
    .where(and(eq(storeMessages.storeId, storeId), gt(storeMessages.id, afterId)))
    .orderBy(asc(storeMessages.id))
    .limit(100);
}

export async function postStoreMessage(storeId: string, senderRole: 'vendor' | 'admin', senderId: string, body: string) {
  const [message] = await db.insert(storeMessages).values({ storeId, senderRole, senderId, body }).returning(messageFields);
  return message!;
}
